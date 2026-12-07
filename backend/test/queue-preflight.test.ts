// test/queue-preflight.test.ts
import { describe, it, expect, vi } from 'vitest';
import { checkProfileConfig, PreflightConfigError, startWhenReady } from '../src/queue/preflight.js';
import { ProxmoxError } from '../src/errors.js';
import { profile, rawProfile } from './queue-fixtures.js';

const plans = { padrao: { cores: 4, memoryMB: 8192, homeGB: 80 }, estendido: { cores: 8, memoryMB: 16384, homeGB: 180 } };
const okTemplates = [{ vmid: 998, plans }];
// mesmo contrato do VmService.templatePlans: null = template ausente/não ofertável
const byId = (list: Array<{ vmid: number; plans: object }>) => async (id: number) =>
  list.find((t) => t.vmid === id)?.plans ?? null;
const hidden = ['mgmt', 'infra'];

function harness(templatePlans: (id: number) => Promise<object | null>) {
  const logs: Array<[string, string]> = [];
  const delays: number[] = [];
  const start = vi.fn();
  return {
    logs, delays, start,
    opts: {
      start,
      log: (level: 'info' | 'error', msg: string) => { logs.push([level, msg]); },
      sleep: vi.fn(async (ms: number) => { delays.push(ms); }),
    },
    vms: { templatePlans: vi.fn(templatePlans) } as any,
  };
}

describe('checkProfileConfig (sem Proxmox)', () => {
  it('vm.tag entre as tags ocultas = erro de configuração', () => {
    const p = profile({ vm: { ...(rawProfile().vm as object), tag: 'mgmt' } });
    expect(() => checkProfileConfig(p, hidden)).toThrow(PreflightConfigError);
    expect(() => checkProfileConfig(p, hidden)).toThrow(/vm.tag 'mgmt'/);
  });

  it('tag comum passa', () => {
    expect(() => checkProfileConfig(profile(), hidden)).not.toThrow();
  });
});

describe('startWhenReady (checagem com Proxmox, em segundo plano)', () => {
  it('perfil coerente: inicia o worker', async () => {
    const h = harness(byId(okTemplates));
    expect(await startWhenReady(profile(), h.vms, h.opts)).toBe('started');
    expect(h.start).toHaveBeenCalledTimes(1);
  });

  it('Proxmox falha duas vezes e depois responde: espera com backoff e inicia', async () => {
    let n = 0;
    const h = harness(async () => {
      if (n++ < 2) throw new ProxmoxError('erro proxmox 503');
      return plans;
    });
    const p = profile({ poll_interval_s: 30, backoff_max_s: 50 });
    expect(await startWhenReady(p, h.vms, h.opts)).toBe('started');
    expect(h.delays).toEqual([30_000, 50_000]);
    expect(h.start).toHaveBeenCalledTimes(1);
    expect(h.logs).toContainEqual(['info', 'worker de fila aguardando Proxmox: erro proxmox 503']);
  });

  it('erro de rede (não ProxmoxError) também aguarda', async () => {
    let n = 0;
    const h = harness(async () => { if (n++ < 1) throw new TypeError('fetch failed'); return plans; });
    expect(await startWhenReady(profile(), h.vms, h.opts)).toBe('started');
    expect(h.delays).toHaveLength(1);
  });

  it('template não ofertável: loga uma vez, não inicia e não tenta de novo', async () => {
    const h = harness(byId([{ vmid: 901, plans }]));
    expect(await startWhenReady(profile(), h.vms, h.opts)).toBe('config_error');
    expect(h.start).not.toHaveBeenCalled();
    expect(h.vms.templatePlans).toHaveBeenCalledTimes(1);
    expect(h.logs).toEqual([['error', expect.stringMatching(/worker de fila não iniciado: .*vm.template_id 998/)]]);
  });

  it('plano fixo fora do template: erro de configuração', async () => {
    const h = harness(byId(okTemplates));
    const p = profile({ vm: { ...(rawProfile().vm as object), plan: 'gigante' } });
    expect(await startWhenReady(p, h.vms, h.opts)).toBe('config_error');
    expect(h.logs[0][1]).toMatch(/vm.plan 'gigante'/);
  });

  it('plano do pedido: todos os allowed_plans precisam existir no template', async () => {
    const h = harness(byId(okTemplates));
    const ok = profile({ vm: { ...(rawProfile().vm as object), plan: '{{job.attrs.result.plano}}', allowed_plans: ['padrao', 'estendido'] } });
    expect(await startWhenReady(ok, h.vms, h.opts)).toBe('started');
    const bad = profile({ vm: { ...(rawProfile().vm as object), plan: '{{job.attrs.result.plano}}', allowed_plans: ['padrao', 'x'] } });
    expect(await startWhenReady(bad, h.vms, h.opts)).toBe('config_error');
    expect(h.logs.at(-1)![1]).toMatch(/vm.allowed_plans 'x'/);
  });

  it('falha ao ler a config do template (ProxmoxError) aguarda, não vira config_error', async () => {
    let n = 0;
    const h = harness(async () => { if (n++ < 1) throw new ProxmoxError('erro proxmox 500'); return plans; });
    expect(await startWhenReady(profile(), h.vms, h.opts)).toBe('started');
    expect(h.vms.templatePlans).toHaveBeenCalledTimes(2);
  });

  it('abort chegando durante a checagem que passa: não inicia', async () => {
    const ac = new AbortController();
    const h = harness(async () => { ac.abort(); return plans; });
    expect(await startWhenReady(profile(), h.vms, { ...h.opts, signal: ac.signal })).toBe('stopped');
    expect(h.start).not.toHaveBeenCalled();
  });

  it('parada durante a espera: termina sem iniciar o worker', async () => {
    const ac = new AbortController();
    const h = harness(async () => { throw new ProxmoxError('erro proxmox 503'); });
    h.opts.sleep = vi.fn(async () => { ac.abort(); });
    expect(await startWhenReady(profile(), h.vms, { ...h.opts, signal: ac.signal })).toBe('stopped');
    expect(h.start).not.toHaveBeenCalled();
    expect(h.vms.templatePlans).toHaveBeenCalledTimes(1);
  });

  it('sleep padrão é interrompido pelo abort (SIGTERM não espera o intervalo)', async () => {
    vi.useFakeTimers();
    try {
      const ac = new AbortController();
      const h = harness(async () => { throw new ProxmoxError('fora'); });
      const { sleep: _s, ...opts } = h.opts;
      const done = startWhenReady(profile({ poll_interval_s: 3600 }), h.vms, { ...opts, signal: ac.signal });
      await vi.waitFor(() => expect(h.vms.templatePlans).toHaveBeenCalledTimes(1));
      ac.abort();
      expect(await done).toBe('stopped');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
