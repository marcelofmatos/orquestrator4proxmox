// test/queue-worker.test.ts
import { describe, it, expect, vi } from 'vitest';
import { QueueWorker, type WorkerDeps } from '../src/queue/worker.js';
import { HttpQueue, type Job } from '../src/queue/http-queue.js';
import { DnsUnavailableError } from '../src/queue/uniqueness.js';
import { buildJobMarker } from '../src/queue/job-marker.js';
import { parseProfile } from '../src/queue/profile.js';
import { env, profile, rawProfile, claimResponse } from './queue-fixtures.js';

const NOW = Date.parse('2026-12-07T12:00:00Z');

function deps(over: Partial<WorkerDeps> = {}) {
  const logs: Record<string, unknown>[] = [];
  const reports: Array<{ event: string; ctx: any }> = [];
  const d: WorkerDeps = {
    queue: {
      claim: vi.fn(async () => null),
      report: vi.fn(async (event, ctx) => { reports.push({ event, ctx: structuredClone(ctx) }); }),
    },
    vms: {
      findByName: vi.fn(async () => []),
      getDescription: vi.fn(async () => ''),
      create: vi.fn(async () => ({ vmid: 105, node: 'n1' })),
      ensureRunning: vi.fn(async () => {}),
      configureClone: vi.fn(async () => {}),
    },
    writeContext: vi.fn(async () => {}),
    resolve: vi.fn(async () => false),
    log: (e) => { logs.push(e); },
    now: () => NOW,
    ...over,
  };
  return { d, logs, reports };
}

const job = (over: Partial<Job> = {}): Job => ({
  id: 'job-1', client: 'acme', lease: { id: 'l-1', until: '2099-01-01T00:00:00Z' }, attrs: claimResponse(), ...over,
});

describe('QueueWorker.process', () => {
  it('nome livre: clona, grava contexto e reporta created (T4)', async () => {
    const { d, reports } = deps();
    expect(await new QueueWorker(profile(), d).process({ job: job() })).toBe('created');
    expect(d.vms.create).toHaveBeenCalledWith({
      templateId: 998, name: 'acme', plan: 'padrao', start: true, extraTags: ['fila'],
      description: buildJobMarker('job-1', { orderRef: 'ped-9' }),
    }, { cloneTimeoutMs: 900_000 });
    expect(d.writeContext).toHaveBeenCalledWith('n1', 105, {
      id: 'job-1', client: 'acme', lease: { id: 'l-1', until: '2099-01-01T00:00:00Z' }, context: { orderRef: 'ped-9' },
    });
    expect(reports.map((r) => r.event)).toEqual(['cloning', 'created']);
    expect(reports[1].ctx.vm).toEqual({ id: 105, node: 'n1', name: 'acme' });
  });

  it.each([
    ['invalid_job', { problem: 'invalid_job' as const }],
    ['not_accepted', { problem: 'not_accepted' as const }],
  ])('problema do claim (%s) reporta failed sem tocar o Proxmox (T5/T8)', async (code, extra) => {
    const { d, reports } = deps();
    expect(await new QueueWorker(profile(), d).process({ job: job(), ...extra })).toBe('failed');
    expect(reports[0]).toMatchObject({ event: 'failed', ctx: { error: { code } } });
    expect(d.vms.findByName).not.toHaveBeenCalled();
  });

  it.each([
    ['Acme_1', 'invalid_name'],
    ['operacao', 'reserved_name'],
  ])('nome %s = %s (T6/T7)', async (client, code) => {
    const { d, reports } = deps();
    expect(await new QueueWorker(profile(), d).process({ job: job({ client }) })).toBe('failed');
    expect(reports[0].ctx.error.code).toBe(code);
    expect(d.vms.findByName).not.toHaveBeenCalled();
  });

  it('clone novo: reporta cloning antes de pedir o clone, com o nome já validado', async () => {
    const { d, reports } = deps();
    expect(await new QueueWorker(profile(), d).process({ job: job() })).toBe('created');
    expect(reports.map((r) => r.event)).toEqual(['cloning', 'created']);
    expect(reports[0].ctx).toMatchObject({ job: { id: 'job-1', lease: { id: 'l-1' } }, name: 'acme' });
    expect(reports[0].ctx.vm).toBeUndefined();
    const report = d.queue.report as ReturnType<typeof vi.fn>;
    const create = d.vms.create as ReturnType<typeof vi.fn>;
    expect(report.mock.invocationCallOrder[0]).toBeLessThan(create.mock.invocationCallOrder[0]);
  });

  it('cada report leva um event.id UUID próprio', async () => {
    const { d, reports } = deps();
    await new QueueWorker(profile(), d).process({ job: job() });
    const ids = reports.map((r) => r.ctx.event?.id);
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('retentativa não reporta cloning (a VM já existe)', async () => {
    const vm = { vmid: 120, name: 'acme', node: 'n2', status: 'running', type: 'qemu', tags: 'cliente;fila' };
    const { d, reports } = deps();
    d.vms.findByName = vi.fn(async () => [vm]);
    d.vms.getDescription = vi.fn(async () => buildJobMarker('job-1'));
    expect(await new QueueWorker(profile(), d).process({ job: job() })).toBe('created');
    expect(reports.map((r) => r.event)).toEqual(['created']);
  });

  it('retentativa do mesmo job: liga a VM existente, sem clonar (T9)', async () => {
    const vm = { vmid: 120, name: 'acme', node: 'n2', status: 'stopped', type: 'qemu' };
    const { d, reports } = deps();
    d.vms.findByName = vi.fn(async () => [vm]);
    d.vms.getDescription = vi.fn(async () => buildJobMarker('job-1'));
    expect(await new QueueWorker(profile(), d).process({ job: job() })).toBe('created');
    expect(d.vms.ensureRunning).toHaveBeenCalledWith(vm);
    expect(d.vms.create).not.toHaveBeenCalled();
    expect(d.writeContext).toHaveBeenCalledWith('n2', 120, expect.anything());
    expect(reports[0].ctx.vm).toEqual({ id: 120, node: 'n2', name: 'acme' });
  });

  it('retentativa de VM clonada sem a configuração (sem tag de cliente): configura antes de ligar (R4a)', async () => {
    const vm = { vmid: 120, name: 'acme', node: 'n2', status: 'stopped', type: 'qemu', tags: 'fila' };
    const { d } = deps();
    d.vms.findByName = vi.fn(async () => [vm]);
    d.vms.getDescription = vi.fn(async () => buildJobMarker('job-1'));
    expect(await new QueueWorker(profile(), d).process({ job: job() })).toBe('created');
    expect(d.vms.configureClone).toHaveBeenCalledWith('n2', 120, {
      templateId: 998, name: 'acme', plan: 'padrao', start: true, extraTags: ['fila'],
      description: buildJobMarker('job-1', { orderRef: 'ped-9' }),
    });
    const conf = (d.vms.configureClone as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0];
    const ensure = (d.vms.ensureRunning as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0];
    expect(conf).toBeLessThan(ensure);
    expect(d.vms.create).not.toHaveBeenCalled();
  });

  it('retentativa de VM clonada sem a tag do perfil: configura também', async () => {
    const vm = { vmid: 120, name: 'acme', node: 'n2', status: 'stopped', type: 'qemu', tags: 'cliente' };
    const { d } = deps();
    d.vms.findByName = vi.fn(async () => [vm]);
    d.vms.getDescription = vi.fn(async () => buildJobMarker('job-1'));
    await new QueueWorker(profile(), d).process({ job: job() });
    expect(d.vms.configureClone).toHaveBeenCalledTimes(1);
  });

  it('retentativa com tags completas também reconfigura (queda entre a config e o resize; é idempotente)', async () => {
    const vm = { vmid: 120, name: 'acme', node: 'n2', status: 'stopped', type: 'qemu', tags: 'cliente;fila' };
    const { d } = deps();
    d.vms.findByName = vi.fn(async () => [vm]);
    d.vms.getDescription = vi.fn(async () => buildJobMarker('job-1'));
    expect(await new QueueWorker(profile(), d).process({ job: job() })).toBe('created');
    expect(d.vms.configureClone).toHaveBeenCalledTimes(1);
    expect(d.vms.ensureRunning).toHaveBeenCalledWith(vm);
  });

  it('retentativa: falha ao configurar = proxmox_failed sem ligar a VM', async () => {
    const vm = { vmid: 120, name: 'acme', node: 'n2', status: 'stopped', type: 'qemu', tags: '' };
    const { d, reports } = deps();
    d.vms.findByName = vi.fn(async () => [vm]);
    d.vms.getDescription = vi.fn(async () => buildJobMarker('job-1'));
    d.vms.configureClone = vi.fn(async () => { throw new Error('config'); });
    expect(await new QueueWorker(profile(), d).process({ job: job() })).toBe('failed');
    expect(reports[0].ctx.error.code).toBe('proxmox_failed');
    expect(d.vms.ensureRunning).not.toHaveBeenCalled();
  });

  it('clone_timeout_s do perfil chega ao create', async () => {
    const { d } = deps();
    const p = profile({ vm: { ...(rawProfile().vm as object), clone_timeout_s: 60 } });
    await new QueueWorker(p, d).process({ job: job() });
    expect(d.vms.create).toHaveBeenCalledWith(expect.anything(), { cloneTimeoutMs: 60_000 });
  });

  it('retentativa com a VM ainda travada (clone em andamento) adia sem report nem ensureRunning', async () => {
    const vm = { vmid: 120, name: 'acme', node: 'n2', status: 'stopped', type: 'qemu', lock: 'clone' };
    const { d, reports, logs } = deps();
    d.vms.findByName = vi.fn(async () => [vm]);
    d.vms.getDescription = vi.fn(async () => buildJobMarker('job-1'));
    expect(await new QueueWorker(profile(), d).process({ job: job() })).toBe('deferred');
    expect(reports).toEqual([]);
    expect(d.vms.ensureRunning).not.toHaveBeenCalled();
    expect(d.writeContext).not.toHaveBeenCalled();
    expect(logs).toContainEqual({ event: 'job_deferred', job: 'job-1', name: 'acme', reason: 'vm_locked' });
  });

  it('retentativa: não renova antes de ligar a VM (só antes do contexto)', async () => {
    const vm = { vmid: 120, name: 'acme', node: 'n2', status: 'stopped', type: 'qemu' };
    const { d } = deps();
    d.vms.findByName = vi.fn(async () => [vm]);
    d.vms.getDescription = vi.fn(async () => buildJobMarker('job-1'));
    const soon = new Date(NOW + 30_000).toISOString();
    await new QueueWorker(profile(), d).process({ job: job({ lease: { id: 'l-1', until: soon } }) });
    const report = d.queue.report as ReturnType<typeof vi.fn>;
    const ensure = d.vms.ensureRunning as ReturnType<typeof vi.fn>;
    const renewOrder = report.mock.calls.map((c, i) => [c[0], report.mock.invocationCallOrder[i]] as const)
      .filter(([ev]) => ev === 'renew').map(([, o]) => o);
    expect(renewOrder).toHaveLength(1);
    expect(renewOrder[0]).toBeGreaterThan(ensure.mock.invocationCallOrder[0]);
  });

  it('erro do Proxmox na checagem do nome adia e loga a mensagem, sem report', async () => {
    const { d, reports, logs } = deps();
    d.vms.findByName = vi.fn(async () => { throw new Error('erro proxmox 500'); });
    expect(await new QueueWorker(profile(), d).process({ job: job() })).toBe('deferred');
    expect(reports).toEqual([]);
    expect(d.vms.create).not.toHaveBeenCalled();
    expect(logs).toContainEqual({ event: 'job_deferred', job: 'job-1', name: 'acme', reason: 'erro proxmox 500' });
  });

  it('invalid_name não leva o texto bruto do cliente a nenhum log', async () => {
    const { d, logs } = deps();
    await new QueueWorker(profile(), d).process({ job: job({ client: 'Pessoa@Exemplo.com' }) });
    expect(logs.find((l) => l.event === 'job_failed')).toMatchObject({ code: 'invalid_name', name: undefined });
    expect(JSON.stringify(logs)).not.toContain('Pessoa@Exemplo.com');
  });

  it('nome de outra máquina = name_conflict (T10/T11)', async () => {
    const { d, reports } = deps({ resolve: vi.fn(async () => true) });
    expect(await new QueueWorker(profile(), d).process({ job: job() })).toBe('failed');
    expect(reports[0].ctx.error.code).toBe('name_conflict');
    expect(d.vms.create).not.toHaveBeenCalled();
  });

  it('DNS indisponível adia: sem report e sem clone (T12)', async () => {
    const { d, reports } = deps({ resolve: vi.fn(async () => { throw new DnsUnavailableError('timeout'); }) });
    expect(await new QueueWorker(profile(), d).process({ job: job() })).toBe('deferred');
    expect(reports).toEqual([]);
    expect(d.vms.create).not.toHaveBeenCalled();
  });

  it('clone falhou = proxmox_failed (T13)', async () => {
    const { d, reports } = deps();
    d.vms.create = vi.fn(async () => { throw new Error('clone'); });
    expect(await new QueueWorker(profile(), d).process({ job: job() })).toBe('failed');
    expect(reports.map((r) => r.event)).toEqual(['cloning', 'failed']);
    expect(reports[1].ctx.error.code).toBe('proxmox_failed');
  });

  it('contexto falhou = guest_context_failed e a VM fica (T14)', async () => {
    const { d, reports } = deps({ writeContext: vi.fn(async () => { throw new Error('agent'); }) });
    expect(await new QueueWorker(profile(), d).process({ job: job() })).toBe('failed');
    expect(reports.map((r) => r.event)).toEqual(['cloning', 'failed']);
    expect(reports[1].ctx.error.code).toBe('guest_context_failed');
    expect(d.vms.create).toHaveBeenCalled();
  });

  it('valor não escalar do guest_context fica de fora (nunca "[object Object]")', async () => {
    const { d } = deps();
    const j = job({ attrs: claimResponse({ orderRef: { a: 1 } }) });
    expect(await new QueueWorker(profile(), d).process({ job: j })).toBe('created');
    expect(d.writeContext).toHaveBeenCalledWith('n1', 105, expect.objectContaining({ context: {} }));
    expect(d.vms.create).toHaveBeenCalledWith(
      expect.objectContaining({ description: buildJobMarker('job-1', {}) }), expect.anything());
  });

  it('retentativa: ensureRunning falhou = proxmox_failed', async () => {
    const vm = { vmid: 120, name: 'acme', node: 'n2', status: 'stopped', type: 'qemu', tags: 'cliente;fila' };
    const { d, reports } = deps();
    d.vms.findByName = vi.fn(async () => [vm]);
    d.vms.getDescription = vi.fn(async () => buildJobMarker('job-1'));
    d.vms.ensureRunning = vi.fn(async () => { throw new Error('start'); });
    expect(await new QueueWorker(profile(), d).process({ job: job() })).toBe('failed');
    expect(reports[0].ctx.error.code).toBe('proxmox_failed');
    expect(d.writeContext).not.toHaveBeenCalled();
  });

  it('Notes acima de 8 KiB = invalid_job sem tocar o Proxmox', async () => {
    const { d, reports } = deps();
    const j = job({ attrs: claimResponse({ orderRef: 'x'.repeat(9000) }) });
    expect(await new QueueWorker(profile(), d).process({ job: j })).toBe('failed');
    expect(reports[0].ctx.error.code).toBe('invalid_job');
    expect(d.vms.findByName).not.toHaveBeenCalled();
    expect(d.vms.create).not.toHaveBeenCalled();
  });

  it('falha ao reportar não desfaz nada (R7)', async () => {
    const { d, logs } = deps();
    d.queue.report = vi.fn(async () => { throw new Error('fila fora'); });
    expect(await new QueueWorker(profile(), d).process({ job: job() })).toBe('created');
    expect(logs).toContainEqual({ event: 'report_failed', job: 'job-1', report: 'created', message: 'fila fora' });
  });

  it('lease perto do fim com renew configurado: renova antes do clone (T17)', async () => {
    const { d, reports } = deps();
    const soon = new Date(NOW + 30_000).toISOString();
    await new QueueWorker(profile(), d).process({ job: job({ lease: { id: 'l-1', until: soon } }) });
    expect(reports[0].event).toBe('renew');
  });

  it('lease com validade ilegível conta como vencendo: renova', async () => {
    const { d, reports } = deps();
    await new QueueWorker(profile(), d).process({ job: job({ lease: { id: 'l-1', until: 'amanhã' } }) });
    expect(reports[0].event).toBe('renew');
  });

  it('sem renew no perfil não tenta renovar', async () => {
    const { d, reports } = deps();
    const raw = rawProfile();
    const p = parseProfile({ ...raw, report: { created: (raw.report as any).created } }, env);
    const soon = new Date(NOW + 30_000).toISOString();
    await new QueueWorker(p, d).process({ job: job({ lease: { id: 'l-1', until: soon } }) });
    expect(reports.map((r) => r.event)).not.toContain('renew');
  });

  describe('plano vindo do pedido (T20/T21)', () => {
    const planoDoPedido = () => profile({
      vm: { ...(rawProfile().vm as object), plan: '{{job.attrs.result.plano}}', allowed_plans: ['padrao', 'estendido'] },
    });

    it('plano da lista: clona com ele (T20)', async () => {
      const { d } = deps();
      const j = job({ attrs: claimResponse({ plano: 'estendido' }) });
      expect(await new QueueWorker(planoDoPedido(), d).process({ job: j })).toBe('created');
      expect(d.vms.create).toHaveBeenCalledWith(expect.objectContaining({ plan: 'estendido' }), expect.anything());
    });

    it.each([['premium'], [undefined]])('plano %s = invalid_plan sem tocar o Proxmox (T21)', async (plano) => {
      const { d, reports } = deps();
      const j = job({ attrs: claimResponse({ plano }) });
      expect(await new QueueWorker(planoDoPedido(), d).process({ job: j })).toBe('failed');
      expect(reports[0].ctx.error.code).toBe('invalid_plan');
      expect(d.vms.findByName).not.toHaveBeenCalled();
    });

    it('lista também limita o plano fixo', async () => {
      const { d, reports } = deps();
      const p = profile({ vm: { ...(rawProfile().vm as object), plan: 'padrao', allowed_plans: ['estendido'] } });
      expect(await new QueueWorker(p, d).process({ job: job() })).toBe('failed');
      expect(reports[0].ctx.error.code).toBe('invalid_plan');
    });
  });
});

describe('QueueWorker com HttpQueue real (genericidade e logs)', () => {
  function fetchSeq(bodies: unknown[]) {
    const calls: Array<{ url: string; body?: string }> = [];
    const fn = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, body: init.body as string | undefined });
      return new Response(JSON.stringify(bodies.shift() ?? {}), { status: 200 });
    });
    return { fn: fn as unknown as typeof fetch, calls };
  }

  it('segundo perfil com outros nomes de campo funciona sem mudar código (T18)', async () => {
    const outro = parseProfile({
      enabled: true,
      http: { url: 'https://outra.fila/v2/itens', headers: { 'X-Api-Key': '${env:FILA_TOKEN}' } },
      claim: {
        method: 'GET',
        empty_when: 'data == null',
        map: { id: 'data.pedido.codigo', client: 'data.pedido.empresa' },
      },
      report: { created: { url: 'https://outra.fila/v2/itens/{{job.id}}/pronto', body: { maquina: '{{vm.name}}' } } },
      vm: { template_id: 902, tag: 'externo' },
    }, env);
    const f = fetchSeq([{ data: { pedido: { codigo: 77, empresa: 'beta' } } }, {}]);
    const { d } = deps();
    d.queue = new HttpQueue(outro, f.fn);
    expect(await new QueueWorker(outro, d).tick()).toBe('created');
    expect(d.vms.create).toHaveBeenCalledWith(expect.objectContaining({ templateId: 902, name: 'beta', extraTags: ['externo'] }), expect.anything());
    expect(f.calls[1]).toEqual({ url: 'https://outra.fila/v2/itens/77/pronto', body: '{"maquina":"beta"}' });
  });

  it('logs não carregam token nem e-mail (T19)', async () => {
    const f = fetchSeq([claimResponse(), {}]);
    const { d, logs } = deps({ resolve: vi.fn(async () => true) });
    d.queue = new HttpQueue(profile(), f.fn);
    await new QueueWorker(profile(), d).tick();
    const all = JSON.stringify(logs);
    expect(all).not.toContain('segredo-123');
    expect(all).not.toContain('pessoa@exemplo.com');
  });
});

describe('QueueWorker laço (T3/T15)', () => {
  it('backoff dobra até o teto e volta ao intervalo no sucesso', async () => {
    const delays: number[] = [];
    const { d } = deps();
    let n = 0;
    d.queue.claim = vi.fn(async () => { if (n++ < 3) throw new Error('fora'); return null; });
    let finish!: () => void;
    const finished = new Promise<void>((r) => { finish = r; });
    const w = new QueueWorker(profile({ poll_interval_s: 30, backoff_max_s: 100 }), {
      ...d,
      // na 4ª pausa pede a parada: o laço sai ao voltar da pausa
      sleep: async (ms) => { delays.push(ms); if (delays.length === 4) { void w.stop(); finish(); } },
    });
    w.start();
    await finished;
    await w.stop();
    expect(delays).toEqual([60_000, 100_000, 100_000, 30_000]);
  });

  it('após failed espera o intervalo base (fila envenenada não gira quente)', async () => {
    const delays: number[] = [];
    const { d } = deps();
    let calls = 0;
    let finish!: () => void;
    const finished = new Promise<void>((r) => { finish = r; });
    let w!: QueueWorker;
    d.queue.claim = vi.fn(async () => {
      // trava de segurança: sem pausa o laço nunca cederia
      if (++calls > 5) { void w.stop(); finish(); }
      return { job: job(), problem: 'invalid_job' as const };
    });
    w = new QueueWorker(profile({ poll_interval_s: 30 }), {
      ...d,
      sleep: async (ms) => { delays.push(ms); if (delays.length === 2) { void w.stop(); finish(); } },
    });
    w.start();
    await finished;
    await w.stop();
    expect(delays).toEqual([30_000, 30_000]);
  });

  it('após created busca o próximo sem pausa (drena a fila)', async () => {
    const { d } = deps();
    let calls = 0;
    d.queue.claim = vi.fn(async () => (++calls === 1 ? { job: job() } : null));
    let claimsAtFirstSleep = -1;
    let finish!: () => void;
    const finished = new Promise<void>((r) => { finish = r; });
    const w = new QueueWorker(profile(), {
      ...d,
      sleep: async () => { claimsAtFirstSleep = calls; void w.stop(); finish(); },
    });
    w.start();
    await finished;
    await w.stop();
    expect(claimsAtFirstSleep).toBe(2);
  });

  it('erro inesperado dentro do process vira poll_error e o laço continua', async () => {
    const { d, logs } = deps();
    let calls = 0;
    let finish!: () => void;
    const finished = new Promise<void>((r) => { finish = r; });
    let w!: QueueWorker;
    d.queue.claim = vi.fn(async () => {
      if (++calls === 2) { void w.stop(); finish(); return null; }
      return { job: job() };
    });
    d.writeContext = vi.fn(async () => {});
    const log = d.log;
    let thrown = false;
    w = new QueueWorker(profile(), {
      ...d,
      // falha fora dos try internos: o log da etapa vm_created lança uma vez
      log: (e) => { if (e.event === 'vm_created' && !thrown) { thrown = true; throw new Error('inesperado'); } log(e); },
      sleep: async () => {},
    });
    w.start();
    await finished;
    await w.stop();
    expect(calls).toBe(2);
    expect(logs).toContainEqual(expect.objectContaining({ event: 'poll_error', message: 'inesperado' }));
  });

  it('stop() interrompe a pausa do intervalo sem esperar o poll', async () => {
    vi.useFakeTimers();
    try {
      const { d } = deps();
      const w = new QueueWorker(profile({ poll_interval_s: 3600 }), d);
      w.start();
      await vi.waitFor(() => expect(d.queue.claim).toHaveBeenCalledTimes(1));
      await w.stop();
      expect(vi.getTimerCount()).toBe(0);
      expect(d.queue.claim).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
