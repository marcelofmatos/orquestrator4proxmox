// test/queue-preflight.test.ts
import { describe, it, expect, vi } from 'vitest';
import { checkProfileConfig, PreflightConfigError, startWhenReady } from '../src/queue/preflight.js';
import { ProxmoxError } from '../src/errors.js';
import { profile, rawProfile } from './queue-fixtures.js';

const plans = { padrao: { cores: 4, memoryMB: 8192, homeGB: 80 } };
const okTemplates = [{ vmid: 998, plans }];
const hidden = ['mgmt', 'infra'];

function harness(listTemplates: () => Promise<Array<{ vmid: number; plans: object }>>) {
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
    vms: { listTemplates: vi.fn(listTemplates) } as any,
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
    const h = harness(async () => okTemplates);
    expect(await startWhenReady(profile(), h.vms, h.opts)).toBe('started');
    expect(h.start).toHaveBeenCalledTimes(1);
  });

  it('Proxmox falha duas vezes e depois responde: espera com backoff e inicia', async () => {
    let n = 0;
    const h = harness(async () => {
      if (n++ < 2) throw new ProxmoxError('erro proxmox 503');
      return okTemplates;
    });
    const p = profile({ poll_interval_s: 30, backoff_max_s: 50 });
    expect(await startWhenReady(p, h.vms, h.opts)).toBe('started');
    expect(h.delays).toEqual([30_000, 50_000]);
    expect(h.start).toHaveBeenCalledTimes(1);
    expect(h.logs).toContainEqual(['info', 'worker de fila aguardando Proxmox: erro proxmox 503']);
  });

  it('erro de rede (não ProxmoxError) também aguarda', async () => {
    let n = 0;
    const h = harness(async () => { if (n++ < 1) throw new TypeError('fetch failed'); return okTemplates; });
    expect(await startWhenReady(profile(), h.vms, h.opts)).toBe('started');
    expect(h.delays).toHaveLength(1);
  });

  it('template não ofertável: loga uma vez, não inicia e não tenta de novo', async () => {
    const h = harness(async () => [{ vmid: 901, plans }]);
    expect(await startWhenReady(profile(), h.vms, h.opts)).toBe('config_error');
    expect(h.start).not.toHaveBeenCalled();
    expect(h.vms.listTemplates).toHaveBeenCalledTimes(1);
    expect(h.logs).toEqual([['error', expect.stringMatching(/worker de fila não iniciado: .*vm.template_id 998/)]]);
  });

  it('plano fixo fora do template: erro de configuração', async () => {
    const h = harness(async () => okTemplates);
    const p = profile({ vm: { ...(rawProfile().vm as object), plan: 'gigante' } });
    expect(await startWhenReady(p, h.vms, h.opts)).toBe('config_error');
    expect(h.logs[0][1]).toMatch(/vm.plan 'gigante'/);
  });

  it('plano do pedido ({{…}}) não é checado', async () => {
    const h = harness(async () => okTemplates);
    const p = profile({ vm: { ...(rawProfile().vm as object), plan: '{{job.attrs.result.plano}}', allowed_plans: ['x'] } });
    expect(await startWhenReady(p, h.vms, h.opts)).toBe('started');
  });

  it('parada durante a espera: termina sem iniciar o worker', async () => {
    const ac = new AbortController();
    const h = harness(async () => { throw new ProxmoxError('erro proxmox 503'); });
    h.opts.sleep = vi.fn(async () => { ac.abort(); });
    expect(await startWhenReady(profile(), h.vms, { ...h.opts, signal: ac.signal })).toBe('stopped');
    expect(h.start).not.toHaveBeenCalled();
    expect(h.vms.listTemplates).toHaveBeenCalledTimes(1);
  });

  it('sleep padrão é interrompido pelo abort (SIGTERM não espera o intervalo)', async () => {
    vi.useFakeTimers();
    try {
      const ac = new AbortController();
      const h = harness(async () => { throw new ProxmoxError('fora'); });
      const { sleep: _s, ...opts } = h.opts;
      const done = startWhenReady(profile({ poll_interval_s: 3600 }), h.vms, { ...opts, signal: ac.signal });
      await vi.waitFor(() => expect(h.vms.listTemplates).toHaveBeenCalledTimes(1));
      ac.abort();
      expect(await done).toBe('stopped');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
