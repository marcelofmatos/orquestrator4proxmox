import { describe, it, expect, vi } from 'vitest';
import { VmService } from '../src/vms/service.js';
import { NotFoundError, AppError, ProxmoxError } from '../src/errors.js';

const policy = { clientTag: 'cliente', hiddenTags: ['mgmt', 'infra'] };
const resources = [
  { vmid: 100, name: 'vpn', status: 'running', node: 'n1', tags: 'infra;mgmt', template: 0, type: 'qemu' },
  { vmid: 101, name: 'c1', status: 'running', node: 'n1', tags: 'cliente', template: 0, maxcpu: 4, maxmem: 8, type: 'qemu' },
  { vmid: 998, name: 't', status: 'stopped', node: 'n1', tags: 'template', template: 1, type: 'qemu' },
  { vmid: 997, name: 't-mgmt', status: 'stopped', node: 'n1', tags: 'template;mgmt', template: 1, type: 'qemu' },
];

function fakeClient(over: Partial<Record<string, any>> = {}) {
  return {
    get: vi.fn(async (path: string) => {
      if (path === '/cluster/resources?type=vm') return resources;
      if (path === '/cluster/resources?type=node') return [{ maxcpu: 80, maxmem: 68719476736 }];
      if (path === '/cluster/nextid') return '103';
      if (path.endsWith('/status/current')) return { status: 'running' };
      // config do template 998: carrega os planos (Notes) e o disco de dados (scsi2)
      if (path === '/nodes/n1/qemu/998/config') return {
        cores: 2, memory: '4096',
        scsi2: 'local-zfs:base-998-disk-2,size=80G',
        description: '# Template\n<!-- o4p-plans\npadrao=cores:4,memoryMB:8192,homeGB:80\nextendido=cores:8,memoryMB:16384,homeGB:180\n-->',
      };
      if (path.endsWith('/config')) return { cores: 2, memory: '4096' };
      if (path.includes('/tasks/')) return { status: 'stopped', exitstatus: 'OK' };
      if (path.includes('/tasks?')) return [
        { upid: 'UPID:n1:a', type: 'qmstart', user: 'root@pam', status: 'OK', starttime: 100, endtime: 105 },
        { upid: 'UPID:n1:b', type: 'qmshutdown', user: 'root@pam', status: 'running', starttime: 200 },
      ];
      return {};
    }),
    post: vi.fn(async () => 'UPID:n1:xxxx'),
    put: vi.fn(async () => ({})),
    del: vi.fn(async () => 'UPID:n1:del'),
    ...over,
  };
}

function fakeClientWithConfig(config: Record<string, unknown>) {
  return fakeClient({
    get: vi.fn(async (path: string) => {
      if (path === '/cluster/resources?type=vm') return resources;
      if (path === '/nodes/n1/qemu/101/config') return config;
      return {};
    }),
  });
}

function fakeClientWithStorage(config: Record<string, unknown>, storageStatus: Record<string, unknown>) {
  return fakeClient({
    get: vi.fn(async (path: string) => {
      if (path === '/cluster/resources?type=vm') return resources;
      if (path === '/nodes/n1/qemu/101/config') return config;
      if (path.startsWith('/nodes/n1/storage/')) {
        const storage = path.split('/')[4];
        return storageStatus[storage] ?? {};
      }
      return {};
    }),
  });
}

describe('VmService.listVisible', () => {
  it('lista só VMs cliente', async () => {
    const svc = new VmService(fakeClient() as any, policy, 'local-zfs');
    const vms = await svc.listVisible();
    expect(vms.map((v) => v.vmid)).toEqual([101]);
  });
});

describe('VmService.get', () => {
  it('remove o bloco o4p-plans da description (a VM clonada herda a Notes do template)', async () => {
    const client = fakeClientWithConfig({
      cores: 2, memory: '2048',
      description: '# VM\ntexto normal\n<!-- o4p-plans\npadrao=cores:4,memoryMB:8192,homeGB:80\n-->',
    });
    const svc = new VmService(client as any, policy, 'local-zfs');
    const result = await svc.get(101);
    expect(result.config.description).not.toContain('o4p-plans');
    expect(result.config.description).toContain('texto normal');
  });
});

describe('VmService guard', () => {
  it('lifecycle numa VM de gestão lança NotFound', async () => {
    const svc = new VmService(fakeClient() as any, policy, 'local-zfs');
    await expect(svc.lifecycle(100, 'start')).rejects.toBeInstanceOf(NotFoundError);
  });
  it('lifecycle numa VM cliente chama status/start', async () => {
    const client = fakeClient();
    const svc = new VmService(client as any, policy, 'local-zfs');
    await svc.lifecycle(101, 'start');
    expect(client.post).toHaveBeenCalledWith('/nodes/n1/qemu/101/status/start');
  });
  it('remove numa VM de gestão lança NotFound', async () => {
    const svc = new VmService(fakeClient() as any, policy, 'local-zfs');
    await expect(svc.remove(100)).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('VmService.create', () => {
  it('clona, aplica tag cliente e configura', async () => {
    const client = fakeClient();
    const svc = new VmService(client as any, policy, 'local-zfs');
    const r = await svc.create({ templateId: 998, name: 'novo', cores: 2, memoryMB: 2048, start: false });
    expect(r.vmid).toBe(103);
    expect(client.post).toHaveBeenCalledWith('/nodes/n1/qemu/998/clone',
      expect.objectContaining({ newid: 103, name: 'novo', full: 1, storage: 'local-zfs' }));
    const putArgs = client.put.mock.calls.find((c: any[]) => c[0] === '/nodes/n1/qemu/103/config');
    expect(putArgs[1]).toMatchObject({ tags: 'cliente', cores: 2, sockets: 1, memory: 2048 });
  });
  it('aplica o plano extendido (cores/RAM do plano + resize do scsi2)', async () => {
    const client = fakeClient();
    const svc = new VmService(client as any, policy, 'local-zfs');
    await svc.create({ templateId: 998, name: 'grande', plan: 'extendido', start: false });
    const putCfg = client.put.mock.calls.find((c: any[]) => c[0] === '/nodes/n1/qemu/103/config');
    expect(putCfg[1]).toMatchObject({ tags: 'cliente', cores: 8, sockets: 1, memory: 16384 });
    expect(client.put).toHaveBeenCalledWith('/nodes/n1/qemu/103/resize',
      { disk: 'scsi2', size: '180G' });
  });
  it('plano padrão não redimensiona (homeGB = base do template)', async () => {
    const client = fakeClient();
    const svc = new VmService(client as any, policy, 'local-zfs');
    await svc.create({ templateId: 998, name: 'pequena', plan: 'padrao', start: false });
    const putCfg = client.put.mock.calls.find((c: any[]) => c[0] === '/nodes/n1/qemu/103/config');
    expect(putCfg[1]).toMatchObject({ cores: 4, memory: 8192 });
    expect(client.put.mock.calls.some((c: any[]) => c[0] === '/nodes/n1/qemu/103/resize')).toBe(false);
  });
  it('plano inexistente no template lança NotFound', async () => {
    const svc = new VmService(fakeClient() as any, policy, 'local-zfs');
    await expect(svc.create({ templateId: 998, name: 'x', plan: 'gigante', start: false }))
      .rejects.toBeInstanceOf(NotFoundError);
  });
  it('rejeita clonar de template com tag oculta', async () => {
    const svc = new VmService(fakeClient() as any, policy, 'local-zfs');
    await expect(svc.create({ templateId: 997, name: 'x', start: false })).rejects.toBeInstanceOf(NotFoundError);
  });
  it('rejeita clonar de um id que não é template', async () => {
    const svc = new VmService(fakeClient() as any, policy, 'local-zfs');
    await expect(svc.create({ templateId: 101, name: 'x', start: false })).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('VmService.listTemplates / meta / dashboard', () => {
  it('listTemplates retorna só templates', async () => {
    const svc = new VmService(fakeClient() as any, policy, 'local-zfs');
    expect((await svc.listTemplates()).map((t) => t.vmid)).toEqual([998]);
  });
  it('listTemplates esconde template com tag oculta (mgmt/infra)', async () => {
    const svc = new VmService(fakeClient() as any, policy, 'local-zfs');
    expect((await svc.listTemplates()).map((t) => t.vmid)).not.toContain(997);
  });
  it('listTemplates expõe os planos e NÃO vaza o bloco no description', async () => {
    const svc = new VmService(fakeClient() as any, policy, 'local-zfs');
    const t = (await svc.listTemplates()).find((x) => x.vmid === 998);
    expect(t?.plans).toEqual({
      padrao: { cores: 4, memoryMB: 8192, homeGB: 80 },
      extendido: { cores: 8, memoryMB: 16384, homeGB: 180 },
    });
    expect(t?.description).not.toContain('o4p-plans');
    expect(t?.description).toContain('# Template');
  });
  it('meta retorna nodes distintos e o storage alvo', async () => {
    const svc = new VmService(fakeClient() as any, policy, 'local-zfs');
    expect(await svc.meta()).toEqual({ nodes: ['n1'], storages: ['local-zfs'] });
  });
  it('dashboard conta só VMs cliente', async () => {
    const svc = new VmService(fakeClient() as any, policy, 'local-zfs');
    const d = await svc.dashboard();
    expect(d.total).toBe(1);
    expect(d.running).toBe(1);
    expect(d.stopped).toBe(0);
    expect(d.allocatedVcpu).toBe(4);
    expect(d.totalVcpu).toBe(80);
    expect(d.totalMemMB).toBe(65536);
  });
});

describe('VmService.taskStatus guard', () => {
  it('consulta tarefa de VM cliente (vmid do UPID visível)', async () => {
    const client = fakeClient();
    const svc = new VmService(client as any, policy, 'local-zfs');
    await svc.taskStatus('UPID:n1:0000:0000:0000:qmstart:101:root@pam:');
    expect(client.get).toHaveBeenCalledWith(expect.stringContaining('/nodes/n1/tasks/'));
  });
  it('recusa tarefa cujo vmid do UPID é VM de gestão', async () => {
    const svc = new VmService(fakeClient() as any, policy, 'local-zfs');
    await expect(svc.taskStatus('UPID:n1:0000:0000:0000:qmstart:100:root@pam:'))
      .rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('VmService disks', () => {
  const config = {
    scsi0: 'local-zfs:vm-101-disk-0,size=32G',
    scsi2: 'local-zfs:vm-101-disk-2,size=180G',
    ide2: 'none,media=cdrom',
  };

  it('listDisks lista os discos reais e ignora o cdrom', async () => {
    const client = fakeClientWithConfig(config);
    const svc = new VmService(client as any, policy, 'local-zfs');
    const disks = await svc.listDisks(101);
    expect(disks).toEqual([
      { key: 'scsi0', interface: 'scsi', sizeGB: 32, storage: 'local-zfs' },
      { key: 'scsi2', interface: 'scsi', sizeGB: 180, storage: 'local-zfs' },
    ]);
  });

  it('listDisks ordena por chave (numeric-aware) mesmo com a config fora de ordem', async () => {
    // simula a ordem arbitrária que o Proxmox pode devolver (hash Perl): scsi10 antes
    // de scsi2, e um virtio antes de tudo. Se a implementação apenas reproduzisse a
    // ordem de Object.entries, o teste falharia — aqui ele prova que há um sort real.
    const scrambled = {
      virtio1: 'local-zfs:vm-101-disk-1,size=5G',
      scsi10: 'local-zfs:vm-101-disk-10,size=10G',
      scsi2: 'local-zfs:vm-101-disk-2,size=180G',
      scsi0: 'local-zfs:vm-101-disk-0,size=32G',
      ide2: 'none,media=cdrom',
    };
    const client = fakeClientWithConfig(scrambled);
    const svc = new VmService(client as any, policy, 'local-zfs');
    const disks = await svc.listDisks(101);
    expect(disks.map((d) => d.key)).toEqual(['scsi0', 'scsi2', 'scsi10', 'virtio1']);
  });

  it('listDisks numa VM de gestão lança NotFound', async () => {
    const client = fakeClientWithConfig(config);
    const svc = new VmService(client as any, policy, 'local-zfs');
    await expect(svc.listDisks(100)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('resizeDisk cresce o disco chamando o resize do Proxmox', async () => {
    const client = fakeClientWithConfig(config);
    const svc = new VmService(client as any, policy, 'local-zfs');
    await svc.resizeDisk(101, 'scsi0', 64);
    expect(client.put).toHaveBeenCalledWith('/nodes/n1/qemu/101/resize', { disk: 'scsi0', size: '64G' });
  });

  it('resizeDisk rejeita encolher sem chamar o Proxmox', async () => {
    const client = fakeClientWithConfig(config);
    const svc = new VmService(client as any, policy, 'local-zfs');
    await expect(svc.resizeDisk(101, 'scsi0', 32)).rejects.toBeInstanceOf(AppError);
    expect(client.put).not.toHaveBeenCalled();
  });

  it('resizeDisk num disco inexistente lança NotFound', async () => {
    const client = fakeClientWithConfig(config);
    const svc = new VmService(client as any, policy, 'local-zfs');
    await expect(svc.resizeDisk(101, 'scsi5', 64)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('addDisk anexa no primeiro slot scsiN livre', async () => {
    const client = fakeClientWithConfig(config);
    const svc = new VmService(client as any, policy, 'local-zfs');
    const disk = await svc.addDisk(101, 50);
    expect(disk).toEqual({ key: 'scsi1', interface: 'scsi', sizeGB: 50, storage: 'local-zfs' });
    expect(client.put).toHaveBeenCalledWith('/nodes/n1/qemu/101/config', { scsi1: 'local-zfs:50' });
  });
});

describe('VmService storage status', () => {
  const config = { scsi0: 'local-zfs:vm-101-disk-0,size=32G' };
  const storageStatus = {
    'local-zfs': { total: 500 * 1024 ** 3, used: 230 * 1024 ** 3, avail: 270 * 1024 ** 3 },
  };

  it('diskStorageStatus resolve o storage do disco e converte bytes para GB', async () => {
    const client = fakeClientWithStorage(config, storageStatus);
    const svc = new VmService(client as any, policy, 'local-zfs');
    const status = await svc.diskStorageStatus(101, 'scsi0');
    expect(status).toEqual({ storage: 'local-zfs', totalGB: 500, usedGB: 230, availGB: 270 });
  });

  it('diskStorageStatus num disco inexistente lança NotFound', async () => {
    const client = fakeClientWithStorage(config, storageStatus);
    const svc = new VmService(client as any, policy, 'local-zfs');
    await expect(svc.diskStorageStatus(101, 'scsi5')).rejects.toBeInstanceOf(NotFoundError);
  });

  it('diskStorageStatus numa VM de gestão lança NotFound', async () => {
    const client = fakeClientWithStorage(config, storageStatus);
    const svc = new VmService(client as any, policy, 'local-zfs');
    await expect(svc.diskStorageStatus(100, 'scsi0')).rejects.toBeInstanceOf(NotFoundError);
  });

  it('storageStatus usa o storage-alvo configurado', async () => {
    const client = fakeClientWithStorage(config, storageStatus);
    const svc = new VmService(client as any, policy, 'local-zfs');
    const status = await svc.storageStatus(101);
    expect(status).toEqual({ storage: 'local-zfs', totalGB: 500, usedGB: 230, availGB: 270 });
  });

  it('storageStatus numa VM de gestão lança NotFound', async () => {
    const client = fakeClientWithStorage(config, storageStatus);
    const svc = new VmService(client as any, policy, 'local-zfs');
    await expect(svc.storageStatus(100)).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('VmService.disksUsage', () => {
  // resposta típica do guest agent (get-fsinfo): cada FS traz disk[].serial = …drive-scsiN
  const fsinfo = {
    result: [
      { name: 'sda1', mountpoint: '/', 'total-bytes': 9.2 * 1024 ** 3, 'used-bytes': 4.7 * 1024 ** 3,
        disk: [{ serial: '0QEMU_QEMU_HARDDISK_drive-scsi0' }] },
      { name: 'sdb1', mountpoint: '/var', 'total-bytes': 36 * 1024 ** 3, 'used-bytes': 33 * 1024 ** 3,
        disk: [{ serial: '0QEMU_QEMU_HARDDISK_drive-scsi1' }] },
      // FS que não mapeia a exatamente 1 disco (tmpfs, sem disk) — deve ser ignorado
      { name: 'tmpfs', mountpoint: '/run', 'total-bytes': 1 * 1024 ** 3, 'used-bytes': 0, disk: [] },
    ],
  };

  function fakeClientWithFsinfo(result: unknown) {
    return fakeClient({
      get: vi.fn(async (path: string) => {
        if (path === '/cluster/resources?type=vm') return resources;
        if (path.endsWith('/agent/get-fsinfo')) return result;
        return {};
      }),
    });
  }

  it('agrega o uso por disco a partir do get-fsinfo do guest agent', async () => {
    const svc = new VmService(fakeClientWithFsinfo(fsinfo) as any, policy, 'local-zfs');
    const usage = await svc.disksUsage(101);
    expect(usage.map((u) => u.key)).toEqual(['scsi0', 'scsi1']);
    const varDisk = usage.find((u) => u.key === 'scsi1')!;
    expect(Math.round(varDisk.usedPct)).toBe(92); // 33/36 ≈ 91,7% → o disco que precisa crescer
    expect(varDisk.mounts).toEqual(['/var']);
  });

  it('soma múltiplos filesystems que apontam para o mesmo disco', async () => {
    const twoFsOneDisk = { result: [
      { mountpoint: '/', 'total-bytes': 10 * 1024 ** 3, 'used-bytes': 4 * 1024 ** 3, disk: [{ serial: 'drive-scsi0' }] },
      { mountpoint: '/boot', 'total-bytes': 2 * 1024 ** 3, 'used-bytes': 1 * 1024 ** 3, disk: [{ serial: 'drive-scsi0' }] },
    ] };
    const svc = new VmService(fakeClientWithFsinfo(twoFsOneDisk) as any, policy, 'local-zfs');
    const usage = await svc.disksUsage(101);
    expect(usage).toHaveLength(1);
    expect(usage[0].usedGB).toBeCloseTo(5, 5);
    expect(usage[0].fsTotalGB).toBeCloseTo(12, 5);
  });

  it('retorna [] quando o guest agent não responde (VM parada/sem agent)', async () => {
    const client = fakeClient({
      get: vi.fn(async (path: string) => {
        if (path === '/cluster/resources?type=vm') return resources;
        if (path.endsWith('/agent/get-fsinfo')) throw new Error('QEMU guest agent is not running');
        return {};
      }),
    });
    const svc = new VmService(client as any, policy, 'local-zfs');
    await expect(svc.disksUsage(101)).resolves.toEqual([]);
  });

  it('numa VM de gestão lança NotFound (nem chega a consultar o agent)', async () => {
    const svc = new VmService(fakeClientWithFsinfo(fsinfo) as any, policy, 'local-zfs');
    await expect(svc.disksUsage(100)).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('VmService.growFilesystem', () => {
  function fakeClientGrow(over: {
    config?: Record<string, unknown>;
    fsinfo?: any;
    fsinfoAfter?: any;
    execThrows?: boolean;
    exitcode?: number;
  } = {}) {
    let fsinfoCalls = 0;
    return {
      get: vi.fn(async (path: string) => {
        if (path === '/cluster/resources?type=vm') return resources;
        if (path === '/nodes/n1/qemu/101/config') return over.config ?? { scsi1: 'local-zfs:vm-101-disk-1,size=64G' };
        if (path.endsWith('/agent/get-fsinfo')) {
          if (over.execThrows) throw new Error('VM 101 is not running');
          fsinfoCalls++;
          return fsinfoCalls === 1 ? (over.fsinfo ?? { result: [] }) : (over.fsinfoAfter ?? over.fsinfo ?? { result: [] });
        }
        return {};
      }),
      post: vi.fn(async () => 'UPID'),
      put: vi.fn(async () => ({})),
      del: vi.fn(async () => 'UPID'),
      agentExec: vi.fn(async () => ({ pid: 1 })),
      agentExecStatus: vi.fn(async () => ({ exited: 1, exitcode: over.exitcode ?? 0, 'out-data': 'ok' })),
    };
  }

  const xfsWholeDisk = {
    result: [
      { name: 'sdb', mountpoint: '/var', type: 'xfs', 'used-bytes': 33 * 1024 ** 3, 'total-bytes': 36 * 1024 ** 3,
        disk: [{ serial: '0QEMU_QEMU_HARDDISK_drive-scsi1', dev: '/dev/sdb' }] },
    ],
  };
  const xfsAfter = {
    result: [
      { name: 'sdb', mountpoint: '/var', type: 'xfs', 'used-bytes': 33 * 1024 ** 3, 'total-bytes': 64 * 1024 ** 3,
        disk: [{ serial: '0QEMU_QEMU_HARDDISK_drive-scsi1', dev: '/dev/sdb' }] },
    ],
  };

  it('cresce um XFS de disco inteiro (rescan + xfs_growfs) e reporta antes/depois', async () => {
    const client = fakeClientGrow({ fsinfo: xfsWholeDisk, fsinfoAfter: xfsAfter });
    const svc = new VmService(client as any, policy, 'local-zfs');
    const r = await svc.growFilesystem(101, 'scsi1');
    expect(r.grown).toBe(true);
    expect(r.mountpoint).toBe('/var');
    expect(Math.round(r.afterGB!)).toBe(64);
    expect(client.agentExec).toHaveBeenCalledWith('n1', 101, ['xfs_growfs', '/var']);
    expect(client.agentExec).toHaveBeenCalledWith('n1', 101, ['/bin/sh', '-c', 'echo 1 > /sys/block/sdb/device/rescan']);
  });

  it('recusa disco particionado (name com sufixo de partição)', async () => {
    const partitioned = { result: [
      { name: 'sda1', mountpoint: '/', type: 'xfs', 'used-bytes': 1, 'total-bytes': 2,
        disk: [{ serial: '0QEMU_QEMU_HARDDISK_drive-scsi0', dev: '/dev/sda' }] },
    ] };
    const client = fakeClientGrow({ config: { scsi0: 'local-zfs:vm-101-disk-0,size=10G' }, fsinfo: partitioned });
    const svc = new VmService(client as any, policy, 'local-zfs');
    const r = await svc.growFilesystem(101, 'scsi0');
    expect(r.grown).toBe(false);
    expect(r.reason).toMatch(/particionado|LVM/i);
    expect(client.agentExec).not.toHaveBeenCalled();
  });

  it('devolve grown:false quando o agente não responde (sem lançar)', async () => {
    const client = fakeClientGrow({ execThrows: true });
    const svc = new VmService(client as any, policy, 'local-zfs');
    const r = await svc.growFilesystem(101, 'scsi1');
    expect(r.grown).toBe(false);
    expect(r.reason).toMatch(/agente/i);
  });

  it('disco sem filesystem mapeado → nada a crescer', async () => {
    const client = fakeClientGrow({ fsinfo: { result: [] } });
    const svc = new VmService(client as any, policy, 'local-zfs');
    const r = await svc.growFilesystem(101, 'scsi1');
    expect(r.grown).toBe(false);
    expect(r.reason).toMatch(/nada a crescer/i);
  });

  it('chave inexistente na config → NotFound', async () => {
    const client = fakeClientGrow({ config: { scsi0: 'local-zfs:x,size=10G' } });
    const svc = new VmService(client as any, policy, 'local-zfs');
    await expect(svc.growFilesystem(101, 'scsi5')).rejects.toBeInstanceOf(NotFoundError);
  });

  it('VM de gestão → NotFound', async () => {
    const client = fakeClientGrow({ fsinfo: xfsWholeDisk });
    const svc = new VmService(client as any, policy, 'local-zfs');
    await expect(svc.growFilesystem(100, 'scsi1')).rejects.toBeInstanceOf(NotFoundError);
  });

  it('cresce ext4 de disco inteiro via resize2fs', async () => {
    const ext4 = { result: [
      { name: 'sdb', mountpoint: '/data', type: 'ext4', 'used-bytes': 1 * 1024 ** 3, 'total-bytes': 20 * 1024 ** 3,
        disk: [{ serial: '0QEMU_QEMU_HARDDISK_drive-scsi1', dev: '/dev/sdb' }] },
    ] };
    const client = fakeClientGrow({ fsinfo: ext4 });
    const svc = new VmService(client as any, policy, 'local-zfs');
    const r = await svc.growFilesystem(101, 'scsi1');
    expect(r.grown).toBe(true);
    expect(client.agentExec).toHaveBeenCalledWith('n1', 101, ['resize2fs', '/dev/sdb']);
  });

  it('tipo de filesystem não suportado → grown:false sem exec', async () => {
    const btrfs = { result: [
      { name: 'sdb', mountpoint: '/data', type: 'btrfs', 'used-bytes': 1, 'total-bytes': 2,
        disk: [{ serial: '0QEMU_QEMU_HARDDISK_drive-scsi1', dev: '/dev/sdb' }] },
    ] };
    const client = fakeClientGrow({ fsinfo: btrfs });
    const svc = new VmService(client as any, policy, 'local-zfs');
    const r = await svc.growFilesystem(101, 'scsi1');
    expect(r.grown).toBe(false);
    expect(r.reason).toMatch(/suportado/i);
    expect(client.agentExec).not.toHaveBeenCalled();
  });

  it('grow que falha (exit != 0) → grown:false com o motivo', async () => {
    const client = fakeClientGrow({ fsinfo: xfsWholeDisk, exitcode: 2 });
    const svc = new VmService(client as any, policy, 'local-zfs');
    const r = await svc.growFilesystem(101, 'scsi1');
    expect(r.grown).toBe(false);
    expect(r.reason).toBeTruthy();
  });

  it('mais de um filesystem no mesmo disco → recusa (particionado/LVM)', async () => {
    const multi = { result: [
      { name: 'sdb1', mountpoint: '/a', type: 'xfs', 'used-bytes': 1, 'total-bytes': 2,
        disk: [{ serial: '0QEMU_QEMU_HARDDISK_drive-scsi1', dev: '/dev/sdb' }] },
      { name: 'sdb2', mountpoint: '/b', type: 'xfs', 'used-bytes': 1, 'total-bytes': 2,
        disk: [{ serial: '0QEMU_QEMU_HARDDISK_drive-scsi1', dev: '/dev/sdb' }] },
    ] };
    const client = fakeClientGrow({ fsinfo: multi });
    const svc = new VmService(client as any, policy, 'local-zfs');
    const r = await svc.growFilesystem(101, 'scsi1');
    expect(r.grown).toBe(false);
    expect(r.reason).toMatch(/particionado|LVM/i);
    expect(client.agentExec).not.toHaveBeenCalled();
  });
});

describe('VmService.history', () => {
  it('lê o task log do nó da VM e normaliza (mais recente primeiro)', async () => {
    const client = fakeClient();
    const svc = new VmService(client as any, policy, 'local-zfs');
    const out = await svc.history(101, { limit: 50, start: 0 });
    expect(client.get).toHaveBeenCalledWith('/nodes/n1/tasks?vmid=101&limit=50&start=0');
    expect(out.map((e) => e.upid)).toEqual(['UPID:n1:b', 'UPID:n1:a']);
    expect(out[0]).toMatchObject({ label: 'Desligamento seguro', running: true, ok: false });
    expect(out[1]).toMatchObject({ label: 'Ligou', running: false, ok: true, durationSec: 5 });
  });
  it('barra VM não visível (gestão) com 404', async () => {
    const svc = new VmService(fakeClient() as any, policy, 'local-zfs');
    await expect(svc.history(100, { limit: 50, start: 0 })).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('VmService (apoio ao worker de fila)', () => {
  const extra = [
    { vmid: 120, name: 'ACME', status: 'stopped', node: 'n2', tags: 'cliente', template: 0, type: 'qemu' },
    { vmid: 950, name: 'beta', status: 'stopped', node: 'n3', tags: 'template;mgmt', template: 1, type: 'qemu' },
  ];
  const clientWith = () => fakeClient({
    get: vi.fn(async (path: string) => {
      if (path === '/cluster/resources?type=vm') return [...resources, ...extra];
      if (path === '/nodes/n2/qemu/120/config') return { description: 'notas' };
      if (path === '/nodes/n1/qemu/998/config') return { description: '' };
      if (path === '/cluster/nextid') return '103';
      if (path.includes('/tasks/')) return { status: 'stopped', exitstatus: 'OK' };
      return {};
    }),
  });

  it('findByName ignora maiúsculas e enxerga todos os nós, inclusive templates ocultos', async () => {
    const svc = new VmService(clientWith() as any, policy, 'local-zfs');
    expect((await svc.findByName('acme')).map((v) => v.vmid)).toEqual([120]);
    expect((await svc.findByName('BETA')).map((v) => v.vmid)).toEqual([950]);
    expect(await svc.findByName('nada')).toEqual([]);
  });

  it('getDescription lê as Notes no nó dono', async () => {
    const svc = new VmService(clientWith() as any, policy, 'local-zfs');
    expect(await svc.getDescription(extra[0] as any)).toBe('notas');
  });

  it('ensureRunning liga só se estiver parada', async () => {
    const client = clientWith();
    const svc = new VmService(client as any, policy, 'local-zfs');
    await svc.ensureRunning(extra[0] as any);
    expect(client.post).toHaveBeenCalledWith('/nodes/n2/qemu/120/status/start');
    client.post.mockClear();
    await svc.ensureRunning({ ...extra[0], status: 'running' } as any);
    expect(client.post).not.toHaveBeenCalled();
  });

  it('create aceita tags extras e Notes', async () => {
    const client = clientWith();
    const svc = new VmService(client as any, policy, 'local-zfs');
    await svc.create({ templateId: 998, name: 'acme2', extraTags: ['fila'], description: 'marca', start: false });
    expect(client.put).toHaveBeenCalledWith('/nodes/n1/qemu/103/config',
      expect.objectContaining({ tags: 'cliente;fila', description: 'marca' }));
  });

  it('create grava a description já no clone (VM nunca existe sem a marca do job)', async () => {
    const client = clientWith();
    const svc = new VmService(client as any, policy, 'local-zfs');
    await svc.create({ templateId: 998, name: 'acme2', description: 'marca', start: false });
    expect(client.post).toHaveBeenCalledWith('/nodes/n1/qemu/998/clone',
      { newid: 103, name: 'acme2', full: 1, storage: 'local-zfs', description: 'marca' });
  });

  it('create sem description mantém o corpo do clone como antes', async () => {
    const client = clientWith();
    const svc = new VmService(client as any, policy, 'local-zfs');
    await svc.create({ templateId: 998, name: 'acme3', start: false });
    expect(client.post).toHaveBeenCalledWith('/nodes/n1/qemu/998/clone',
      { newid: 103, name: 'acme3', full: 1, storage: 'local-zfs' });
  });

  it('getDescription devolve undefined quando a Notes não é string', async () => {
    const client = fakeClient({
      get: vi.fn(async (path: string) => (path === '/nodes/n2/qemu/120/config' ? { description: 123 } : {})),
    });
    const svc = new VmService(client as any, policy, 'local-zfs');
    expect(await svc.getDescription(extra[0] as any)).toBeUndefined();
  });

  it('create sem description não envia a propriedade e extraTags vazio mantém só a tag de cliente', async () => {
    const client = clientWith();
    const svc = new VmService(client as any, policy, 'local-zfs');
    await svc.create({ templateId: 998, name: 'acme3', extraTags: [], start: false });
    const payload = (client.put.mock.calls as any[]).find((c) => c[0] === '/nodes/n1/qemu/103/config')![1];
    expect(payload.tags).toBe('cliente');
    expect(payload).not.toHaveProperty('description');
  });
});

describe('VmService.configureClone (retentativa completa a configuração, SPEC R4a)', () => {
  const tplNotes = '<!-- o4p-plans\npadrao=cores:4,memoryMB:8192,homeGB:80\nextendido=cores:8,memoryMB:16384,homeGB:180\n-->';
  const vm120 = { vmid: 120, name: 'acme', status: 'stopped', node: 'n2', tags: '', template: 0, type: 'qemu' };
  const clientFor = (vmScsi2: string) => fakeClient({
    get: vi.fn(async (path: string) => {
      if (path === '/cluster/resources?type=vm') return [...resources, vm120];
      if (path === '/nodes/n1/qemu/998/config') return { scsi2: 'local-zfs:base-998-disk-2,size=80G', description: tplNotes };
      if (path === '/nodes/n2/qemu/120/config') return { scsi2: vmScsi2, description: 'marca' };
      return {};
    }),
  });
  const input = { templateId: 998, name: 'acme', plan: 'extendido', start: true, extraTags: ['fila'], description: 'marca' };

  it('aplica tags, plano e Notes e cresce o disco de dados até o tamanho do plano', async () => {
    const client = clientFor('local-zfs:vm-120-disk-2,size=80G');
    const svc = new VmService(client as any, policy, 'local-zfs');
    await svc.configureClone('n2', 120, input);
    expect(client.put).toHaveBeenCalledWith('/nodes/n2/qemu/120/config',
      { tags: 'cliente;fila', description: 'marca', cores: 8, sockets: 1, memory: 16384 });
    expect(client.put).toHaveBeenCalledWith('/nodes/n2/qemu/120/resize', { disk: 'scsi2', size: '180G' });
    expect(client.post).not.toHaveBeenCalled();
  });

  it('idempotente: disco já no tamanho do plano não é redimensionado de novo', async () => {
    const client = clientFor('local-zfs:vm-120-disk-2,size=180G');
    const svc = new VmService(client as any, policy, 'local-zfs');
    await svc.configureClone('n2', 120, input);
    expect(client.put.mock.calls.some((c: any[]) => c[0] === '/nodes/n2/qemu/120/resize')).toBe(false);
    expect(client.put).toHaveBeenCalledWith('/nodes/n2/qemu/120/config', expect.objectContaining({ tags: 'cliente;fila' }));
  });

  it('plano inexistente no template lança NotFound sem tocar a VM', async () => {
    const client = clientFor('local-zfs:vm-120-disk-2,size=80G');
    const svc = new VmService(client as any, policy, 'local-zfs');
    await expect(svc.configureClone('n2', 120, { ...input, plan: 'gigante' })).rejects.toBeInstanceOf(NotFoundError);
    expect(client.put).not.toHaveBeenCalled();
  });
});

describe('VmService.create: espera do clone configurável', () => {
  it('cloneTimeoutMs curto estoura enquanto a tarefa de clone ainda roda', async () => {
    vi.useFakeTimers();
    try {
      const base = fakeClient();
      const client = fakeClient({
        get: vi.fn(async (path: string) => (path.includes('/tasks/') ? { status: 'running' } : base.get(path))),
      });
      const svc = new VmService(client as any, policy, 'local-zfs');
      const p = svc.create({ templateId: 998, name: 'novo', start: false }, { cloneTimeoutMs: 1000 });
      const check = expect(p).rejects.toThrow('timeout da tarefa');
      await vi.advanceTimersByTimeAsync(3000);
      await check;
      expect(client.put).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('VmService.templatePlans (preflight do worker)', () => {
  it('lê os planos do template ofertável', async () => {
    const svc = new VmService(fakeClient() as any, policy, 'local-zfs');
    expect(Object.keys((await svc.templatePlans(998))!)).toEqual(['padrao', 'extendido']);
  });

  it('template ausente, oculto ou VM comum = null', async () => {
    const svc = new VmService(fakeClient() as any, policy, 'local-zfs');
    expect(await svc.templatePlans(5)).toBeNull();
    expect(await svc.templatePlans(997)).toBeNull();
    expect(await svc.templatePlans(101)).toBeNull();
  });

  it('falha ao ler a config do template propaga (não vira "sem planos")', async () => {
    const base = fakeClient();
    const client = fakeClient({
      get: vi.fn(async (path: string) => {
        if (path === '/nodes/n1/qemu/998/config') throw new ProxmoxError('erro proxmox 500');
        return base.get(path);
      }),
    });
    const svc = new VmService(client as any, policy, 'local-zfs');
    await expect(svc.templatePlans(998)).rejects.toBeInstanceOf(ProxmoxError);
  });
});
