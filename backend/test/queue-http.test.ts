import { describe, it, expect, vi } from 'vitest';
import { HttpQueue, QueueError } from '../src/queue/http-queue.js';
import { profile, rawProfile, claimResponse } from './queue-fixtures.js';

function fakeFetch(responses: Array<{ status?: number; body: unknown }>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fn = vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const r = responses.shift() ?? { status: 200, body: { result: null } };
    const text = typeof r.body === 'string' ? r.body : JSON.stringify(r.body);
    return new Response(text, { status: r.status ?? 200 });
  });
  return { fn: fn as unknown as typeof fetch, calls };
}

describe('HttpQueue.claim', () => {
  it('envia método, cabeçalhos e corpo do perfil', async () => {
    const f = fakeFetch([{ body: { result: null } }]);
    await new HttpQueue(profile(), f.fn).claim();
    const { url, init } = f.calls[0];
    expect(url).toBe('https://fila.exemplo/api');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer segredo-123');
    expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/json');
    expect(init.body).toBe('{"action":"claim"}');
  });

  it('fila vazia devolve null (T3)', async () => {
    const f = fakeFetch([{ body: { result: null } }]);
    expect(await new HttpQueue(profile(), f.fn).claim()).toBeNull();
  });

  it('mapeia a resposta para o Job', async () => {
    const resp = claimResponse();
    const f = fakeFetch([{ body: resp }]);
    expect(await new HttpQueue(profile(), f.fn).claim()).toEqual({
      job: { id: 'job-1', client: 'acme', lease: { id: 'l-1', until: '2099-01-01T00:00:00Z' }, attrs: resp },
      phase: 'create',
    });
  });

  it('sem client = invalid_job (T5)', async () => {
    const f = fakeFetch([{ body: claimResponse({ cliente: null }) }]);
    expect((await new HttpQueue(profile(), f.fn).claim())?.problem).toBe('invalid_job');
  });

  it('accept_when que não bate = not_accepted (T8)', async () => {
    const f = fakeFetch([{ body: claimResponse({ stage: 'aguardando' }) }]);
    expect((await new HttpQueue(profile(), f.fn).claim())?.problem).toBe('not_accepted');
  });

  describe('fase ready (R2)', () => {
    const readyProfile = () => {
      const raw = rawProfile();
      return profile({
        claim: { ...(raw.claim as object), ready_when: { 'result.stage': 'vm_clonada' } },
        report: { ...(raw.report as object), ready: { body: { command: 'ambiente_ok' } } },
      });
    };

    it('accept_when casa = fase create', async () => {
      const f = fakeFetch([{ body: claimResponse() }]);
      expect(await new HttpQueue(readyProfile(), f.fn).claim()).toEqual(expect.objectContaining({ phase: 'create' }));
    });

    it('ready_when casa = fase ready', async () => {
      const f = fakeFetch([{ body: claimResponse({ stage: 'vm_clonada' }) }]);
      expect(await new HttpQueue(readyProfile(), f.fn).claim()).toEqual(expect.objectContaining({ phase: 'ready' }));
    });

    it('nenhum casa = not_accepted', async () => {
      const f = fakeFetch([{ body: claimResponse({ stage: 'aguardando' }) }]);
      expect((await new HttpQueue(readyProfile(), f.fn).claim())?.problem).toBe('not_accepted');
    });

    it('job inválido continua invalid_job mesmo casando ready_when', async () => {
      const f = fakeFetch([{ body: claimResponse({ stage: 'vm_clonada', cliente: null }) }]);
      expect((await new HttpQueue(readyProfile(), f.fn).claim())?.problem).toBe('invalid_job');
    });

    it('sem ready_when, vm_clonada continua not_accepted (perfil antigo)', async () => {
      const f = fakeFetch([{ body: claimResponse({ stage: 'vm_clonada' }) }]);
      expect((await new HttpQueue(profile(), f.fn).claim())?.problem).toBe('not_accepted');
    });
  });

  it('HTTP != 2xx lança QueueError', async () => {
    const f = fakeFetch([{ status: 500, body: 'erro' }]);
    await expect(new HttpQueue(profile(), f.fn).claim()).rejects.toBeInstanceOf(QueueError);
  });

  it('JSON inválido lança QueueError', async () => {
    const f = fakeFetch([{ body: '<html>' }]);
    await expect(new HttpQueue(profile(), f.fn).claim()).rejects.toBeInstanceOf(QueueError);
  });
});

describe('HttpQueue endurecimento', () => {
  it('erro de rede não vaza a mensagem original', async () => {
    const fn = (async () => { throw new Error('Bearer segredo-123 inválido'); }) as unknown as typeof fetch;
    const e = await new HttpQueue(profile(), fn).claim().catch((x) => x);
    expect(e).toBeInstanceOf(QueueError);
    expect(e.message).not.toContain('segredo-123');
  });

  it('redirect não é seguido: vira QueueError genérico', async () => {
    // fetch real com redirect: 'error' rejeita com TypeError; sem isso seguiria para outro host
    const fn = vi.fn(async (_url: string, init: RequestInit) => {
      if (init.redirect === 'error') throw new TypeError('fetch failed');
      return new Response(JSON.stringify(claimResponse()), { status: 200 });
    }) as unknown as typeof fetch;
    await expect(new HttpQueue(profile(), fn).claim()).rejects.toThrow(new QueueError('fila inacessível: erro de rede'));
  });

  it('falha ao ler o corpo vira QueueError genérico', async () => {
    const fn = (async () => ({ ok: true, status: 200, text: async () => { throw new Error('segredo-123'); } })) as unknown as typeof fetch;
    const e = await new HttpQueue(profile(), fn).claim().catch((x) => x);
    expect(e).toBeInstanceOf(QueueError);
    expect(e.message).not.toContain('segredo-123');
  });

  it('HTTP != 2xx não lê o corpo', async () => {
    let read = false;
    const fn = (async () => ({ ok: false, status: 502, body: { cancel: async () => {} }, text: async () => { read = true; return 'x'; } })) as unknown as typeof fetch;
    await expect(new HttpQueue(profile(), fn).claim()).rejects.toThrow('fila respondeu HTTP 502');
    expect(read).toBe(false);
  });

  it('id numérico vira texto', async () => {
    const f = fakeFetch([{ body: claimResponse({ jobId: 123 }) }]);
    expect((await new HttpQueue(profile(), f.fn).claim())?.job.id).toBe('123');
  });

  it('só leaseUntil presente', async () => {
    const f = fakeFetch([{ body: claimResponse({ leaseId: null }) }]);
    expect((await new HttpQueue(profile(), f.fn).claim())?.job.lease).toEqual({ id: undefined, until: '2099-01-01T00:00:00Z' });
  });

  it('id vazio ou só espaços = invalid_job', async () => {
    for (const jobId of ['', '   ']) {
      const f = fakeFetch([{ body: claimResponse({ jobId }) }]);
      expect((await new HttpQueue(profile(), f.fn).claim())?.problem).toBe('invalid_job');
    }
  });

  it('corpo vazio = null = fila vazia', async () => {
    const f = fakeFetch([{ body: '' }]);
    expect(await new HttpQueue(profile(), f.fn).claim()).toBeNull();
  });

  it('renew renderiza o lease', async () => {
    const f = fakeFetch([{ body: {} }]);
    await new HttpQueue(profile(), f.fn).report('renew', { job: { lease: { id: 'l-1' } } });
    expect(JSON.parse(f.calls[0].init.body as string)).toEqual({ action: 'renovar', leaseId: 'l-1' });
  });

  it('valores do job não alteram caminho/consulta da URL', async () => {
    const f = fakeFetch([{ body: {} }]);
    const p = profile({ report: { failed: { url: 'https://fila.exemplo/falhas/{{job.id}}', body: {} } } });
    await new HttpQueue(p, f.fn).report('failed', { job: { id: '../admin?x=1' } });
    expect(f.calls[0].url).toBe('https://fila.exemplo/falhas/..%2Fadmin%3Fx%3D1');
  });

  it('valor ausente na URL = QueueError', async () => {
    const f = fakeFetch([]);
    const p = profile({ report: { failed: { url: 'https://fila.exemplo/falhas/{{job.id}}', body: {} } } });
    await expect(new HttpQueue(p, f.fn).report('failed', {})).rejects.toThrow('url do report incompleta');
  });
});

describe('HttpQueue.report', () => {
  it('renderiza o corpo do evento', async () => {
    const f = fakeFetch([{ body: {} }]);
    await new HttpQueue(profile(), f.fn).report('created', { job: { id: 'job-1' }, vm: { id: 105, node: 'n1' } });
    expect(JSON.parse(f.calls[0].init.body as string)).toEqual({ action: 'criada', jobId: 'job-1', vmId: 105, vmNode: 'n1' });
  });

  it('evento cloning configurado no perfil, com event.id no corpo', async () => {
    const f = fakeFetch([{ body: {} }]);
    const p = profile({ report: { cloning: { body: { command: 'begin_clone', jobId: '{{job.id}}', eventId: '{{event.id}}' } } } });
    await new HttpQueue(p, f.fn).report('cloning', { job: { id: 'job-1' }, event: { id: 'ev-1' } });
    expect(JSON.parse(f.calls[0].init.body as string)).toEqual({ command: 'begin_clone', jobId: 'job-1', eventId: 'ev-1' });
  });

  it('evento sem config não chama a fila (T16)', async () => {
    const f = fakeFetch([]);
    await new HttpQueue(profile({ report: {} }), f.fn).report('created', {});
    expect(f.calls).toHaveLength(0);
  });

  it('usa a url própria do evento quando definida', async () => {
    const f = fakeFetch([{ body: {} }]);
    const p = profile({ report: { failed: { url: 'https://fila.exemplo/falhas/{{job.id}}', body: {} } } });
    await new HttpQueue(p, f.fn).report('failed', { job: { id: 'job-1' } });
    expect(f.calls[0].url).toBe('https://fila.exemplo/falhas/job-1');
  });
});

it('perfil de exemplo também aceita claim via GET sem corpo', async () => {
  const f = fakeFetch([{ body: { result: null } }]);
  const claim = { ...(rawProfile().claim as object), method: 'GET', body: undefined };
  await new HttpQueue(profile({ claim }), f.fn).claim();
  expect(f.calls[0].init.method).toBe('GET');
  expect(f.calls[0].init.body).toBeUndefined();
});
