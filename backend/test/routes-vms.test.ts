import { describe, it, expect, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { signSession } from '../src/auth/session.js';
import { NotFoundError } from '../src/errors.js';

function cfg() {
  return {
    port: 8080,
    proxmox: { url: 'https://pve:8006', tokenId: 't', tokenSecret: 's', tlsInsecure: true,
      clientTag: 'cliente', hiddenTags: ['mgmt', 'infra'], targetStorage: 'local-zfs' },
    ldap: { url: '', baseDn: '', bindDn: '', bindPassword: '', userBase: 'ou=people', userAttr: 'uid', groupBase: 'ou=groups' },
    jwtSecret: 'seg', sessionTtl: '1h',
  };
}
function authCookie() {
  return { o4p_session: signSession({ username: 'alice', groups: [] }, 'seg', '1h') };
}
function fakeVmService() {
  return {
    listVisible: vi.fn(async () => [{ vmid: 101, name: 'c1', status: 'running', node: 'n1', tags: 'cliente' }]),
    get: vi.fn(async (id: number) => { if (id === 100) throw new NotFoundError(); return { vmid: id }; }),
    lifecycle: vi.fn(async () => 'UPID'),
    remove: vi.fn(async () => 'UPID'),
    create: vi.fn(async () => ({ vmid: 103, node: 'n1' })),
    listDisks: vi.fn(async () => [{ key: 'scsi0', interface: 'scsi', sizeGB: 32, storage: 'local-zfs' }]),
    disksUsage: vi.fn(async () => [{ key: 'scsi0', usedGB: 4.7, fsTotalGB: 9.2, usedPct: 51.1, mounts: ['/'] }]),
    addDisk: vi.fn(async () => ({ key: 'scsi1', interface: 'scsi', sizeGB: 50, storage: 'local-zfs' })),
    resizeDisk: vi.fn(async () => undefined),
    storageStatus: vi.fn(async () => ({ storage: 'local-zfs', totalGB: 500, usedGB: 230, availGB: 270 })),
    diskStorageStatus: vi.fn(async () => ({ storage: 'local-zfs', totalGB: 500, usedGB: 230, availGB: 270 })),
    growFilesystem: vi.fn(async () => ({ grown: true, key: 'scsi1', mountpoint: '/var', beforeGB: 36, afterGB: 64 })),
    history: vi.fn(async () => [
      { upid: 'UPID:n1:b', type: 'qmshutdown', label: 'Desligamento seguro', status: 'running',
        running: true, ok: false, user: 'root@pam', starttime: 200, endtime: null, durationSec: null },
    ]),
  };
}

describe('rotas de VM', () => {
  it('exige auth', async () => {
    const app = buildApp(cfg(), { authenticate: vi.fn() as any, vmService: fakeVmService() as any });
    const r = await app.inject({ method: 'GET', url: '/api/vms' });
    expect(r.statusCode).toBe(401);
    await app.close();
  });
  it('lista VMs cliente', async () => {
    const app = buildApp(cfg(), { authenticate: vi.fn() as any, vmService: fakeVmService() as any });
    const r = await app.inject({ method: 'GET', url: '/api/vms', cookies: authCookie() });
    expect(r.statusCode).toBe(200);
    expect(r.json()[0].vmid).toBe(101);
    await app.close();
  });
  it('GET de VM de gestão devolve 404', async () => {
    const app = buildApp(cfg(), { authenticate: vi.fn() as any, vmService: fakeVmService() as any });
    const r = await app.inject({ method: 'GET', url: '/api/vms/100', cookies: authCookie() });
    expect(r.statusCode).toBe(404);
    await app.close();
  });
  it('start chama lifecycle', async () => {
    const svc = fakeVmService();
    const app = buildApp(cfg(), { authenticate: vi.fn() as any, vmService: svc as any });
    const r = await app.inject({ method: 'POST', url: '/api/vms/101/start', cookies: authCookie() });
    expect(r.statusCode).toBe(200);
    expect(svc.lifecycle).toHaveBeenCalledWith(101, 'start');
    await app.close();
  });
  it('cria VM', async () => {
    const svc = fakeVmService();
    const app = buildApp(cfg(), { authenticate: vi.fn() as any, vmService: svc as any });
    const r = await app.inject({ method: 'POST', url: '/api/vms', cookies: authCookie(),
      payload: { templateId: 998, name: 'novo', start: false } });
    expect(r.statusCode).toBe(201);
    expect(r.json().vmid).toBe(103);
    await app.close();
  });
  it('POST /api/vms não repassa extraTags nem description (exclusivos do worker)', async () => {
    const svc = fakeVmService();
    const app = buildApp(cfg(), { authenticate: vi.fn() as any, vmService: svc as any });
    const r = await app.inject({ method: 'POST', url: '/api/vms', cookies: authCookie(),
      payload: { templateId: 998, name: 'novo', start: false, extraTags: ['mgmt'], description: '<!-- o4p-job id=x -->' } });
    expect(r.statusCode).toBe(201);
    const arg = (svc.create.mock.calls as any[])[0][0];
    expect(arg).not.toHaveProperty('extraTags');
    expect(arg).not.toHaveProperty('description');
    await app.close();
  });
  it('rejeita nome não-DNS (maiúscula, espaço ou hífen nas pontas) com 400', async () => {
    const svc = fakeVmService();
    const app = buildApp(cfg(), { authenticate: vi.fn() as any, vmService: svc as any });
    for (const name of ['ClienteX', 'cli ente', '-cliente', 'cliente-']) {
      const r = await app.inject({ method: 'POST', url: '/api/vms', cookies: authCookie(),
        payload: { templateId: 998, name, start: false } });
      expect(r.statusCode, `nome "${name}"`).toBe(400);
    }
    expect(svc.create).not.toHaveBeenCalled();
    await app.close();
  });
  it('rejeita IP estático malicioso (injeção em ipconfig0) com 400', async () => {
    const svc = fakeVmService();
    const app = buildApp(cfg(), { authenticate: vi.fn() as any, vmService: svc as any });
    const r = await app.inject({ method: 'POST', url: '/api/vms', cookies: authCookie(),
      payload: { templateId: 998, name: 'novo', start: false,
        net: { mode: 'static', ip: '1.2.3.4/24,gw=9.9.9.9,foo=bar' } } });
    expect(r.statusCode).toBe(400);
    expect(svc.create).not.toHaveBeenCalled();
    await app.close();
  });

  it('lista discos da VM', async () => {
    const svc = fakeVmService();
    const app = buildApp(cfg(), { authenticate: vi.fn() as any, vmService: svc as any });
    const r = await app.inject({ method: 'GET', url: '/api/vms/101/disks', cookies: authCookie() });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual([{ key: 'scsi0', interface: 'scsi', sizeGB: 32, storage: 'local-zfs' }]);
    await app.close();
  });

  it('anexa disco novo', async () => {
    const svc = fakeVmService();
    const app = buildApp(cfg(), { authenticate: vi.fn() as any, vmService: svc as any });
    const r = await app.inject({ method: 'POST', url: '/api/vms/101/disks', cookies: authCookie(),
      payload: { sizeGB: 50 } });
    expect(r.statusCode).toBe(201);
    expect(svc.addDisk).toHaveBeenCalledWith(101, 50);
    await app.close();
  });

  it('rejeita tamanho inválido ao anexar disco com 400', async () => {
    const svc = fakeVmService();
    const app = buildApp(cfg(), { authenticate: vi.fn() as any, vmService: svc as any });
    const r = await app.inject({ method: 'POST', url: '/api/vms/101/disks', cookies: authCookie(),
      payload: { sizeGB: -5 } });
    expect(r.statusCode).toBe(400);
    expect(svc.addDisk).not.toHaveBeenCalled();
    await app.close();
  });

  it('redimensiona um disco', async () => {
    const svc = fakeVmService();
    const app = buildApp(cfg(), { authenticate: vi.fn() as any, vmService: svc as any });
    const r = await app.inject({ method: 'POST', url: '/api/vms/101/disks/scsi0/resize', cookies: authCookie(),
      payload: { sizeGB: 64 } });
    expect(r.statusCode).toBe(200);
    expect(svc.resizeDisk).toHaveBeenCalledWith(101, 'scsi0', 64);
    await app.close();
  });

  it('rejeita chave de disco inválida no resize com 400', async () => {
    const svc = fakeVmService();
    const app = buildApp(cfg(), { authenticate: vi.fn() as any, vmService: svc as any });
    const r = await app.inject({ method: 'POST', url: '/api/vms/101/disks/not-a-disk/resize', cookies: authCookie(),
      payload: { sizeGB: 64 } });
    expect(r.statusCode).toBe(400);
    expect(svc.resizeDisk).not.toHaveBeenCalled();
    await app.close();
  });

  it('retorna o uso real por disco (guest agent)', async () => {
    const svc = fakeVmService();
    const app = buildApp(cfg(), { authenticate: vi.fn() as any, vmService: svc as any });
    const r = await app.inject({ method: 'GET', url: '/api/vms/101/disks/usage', cookies: authCookie() });
    expect(r.statusCode).toBe(200);
    expect(svc.disksUsage).toHaveBeenCalledWith(101);
    expect(r.json()[0]).toMatchObject({ key: 'scsi0', usedPct: 51.1 });
    await app.close();
  });

  it('retorna o status do storage-alvo da VM', async () => {
    const svc = fakeVmService();
    const app = buildApp(cfg(), { authenticate: vi.fn() as any, vmService: svc as any });
    const r = await app.inject({ method: 'GET', url: '/api/vms/101/storage', cookies: authCookie() });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ storage: 'local-zfs', totalGB: 500, usedGB: 230, availGB: 270 });
    await app.close();
  });

  it('retorna o status do storage de um disco específico', async () => {
    const svc = fakeVmService();
    const app = buildApp(cfg(), { authenticate: vi.fn() as any, vmService: svc as any });
    const r = await app.inject({ method: 'GET', url: '/api/vms/101/disks/scsi0/storage', cookies: authCookie() });
    expect(r.statusCode).toBe(200);
    expect(svc.diskStorageStatus).toHaveBeenCalledWith(101, 'scsi0');
    await app.close();
  });

  it('expande o filesystem de um disco', async () => {
    const svc = fakeVmService();
    const app = buildApp(cfg(), { authenticate: vi.fn() as any, vmService: svc as any });
    const r = await app.inject({ method: 'POST', url: '/api/vms/101/disks/scsi1/grow', cookies: authCookie() });
    expect(r.statusCode).toBe(200);
    expect(svc.growFilesystem).toHaveBeenCalledWith(101, 'scsi1');
    expect(r.json()).toMatchObject({ grown: true, mountpoint: '/var' });
    await app.close();
  });

  it('rejeita chave inválida no grow com 400', async () => {
    const svc = fakeVmService();
    const app = buildApp(cfg(), { authenticate: vi.fn() as any, vmService: svc as any });
    const r = await app.inject({ method: 'POST', url: '/api/vms/101/disks/xpto/grow', cookies: authCookie() });
    expect(r.statusCode).toBe(400);
    expect(svc.growFilesystem).not.toHaveBeenCalled();
    await app.close();
  });

  it('retorna o histórico da VM com limit/start default', async () => {
    const svc = fakeVmService();
    const app = buildApp(cfg(), { authenticate: vi.fn() as any, vmService: svc as any });
    const r = await app.inject({ method: 'GET', url: '/api/vms/101/historico', cookies: authCookie() });
    expect(r.statusCode).toBe(200);
    expect(svc.history).toHaveBeenCalledWith(101, { limit: 50, start: 0 });
    expect(r.json()[0]).toMatchObject({ label: 'Desligamento seguro', running: true });
    await app.close();
  });
  it('repassa limit/start da query', async () => {
    const svc = fakeVmService();
    const app = buildApp(cfg(), { authenticate: vi.fn() as any, vmService: svc as any });
    const r = await app.inject({ method: 'GET', url: '/api/vms/101/historico?limit=25&start=50', cookies: authCookie() });
    expect(r.statusCode).toBe(200);
    expect(svc.history).toHaveBeenCalledWith(101, { limit: 25, start: 50 });
    await app.close();
  });
  it('rejeita limit fora do intervalo com 400', async () => {
    const svc = fakeVmService();
    const app = buildApp(cfg(), { authenticate: vi.fn() as any, vmService: svc as any });
    const r = await app.inject({ method: 'GET', url: '/api/vms/101/historico?limit=999', cookies: authCookie() });
    expect(r.statusCode).toBe(400);
    expect(svc.history).not.toHaveBeenCalled();
    await app.close();
  });
});
