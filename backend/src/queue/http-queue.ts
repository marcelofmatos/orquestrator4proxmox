import type { QueueProfile } from './profile.js';
import { getPath, renderUrl, renderValue, type Ctx } from './template.js';

export interface Job {
  id: string;
  client: string;
  lease?: { id?: string; until?: string };
  attrs: unknown;
}
export type JobProblem = 'invalid_job' | 'not_accepted';
export type Phase = 'create' | 'ready';
/** Sem phase = create. */
export interface ClaimResult { job: Job; problem?: JobProblem; phase?: Phase }
export type ReportEvent = 'cloning' | 'created' | 'failed' | 'renew' | 'ready';
type Request = { method: string; url?: string; body?: unknown };

export class QueueError extends Error {}

const text = (v: unknown): string | undefined =>
  (typeof v === 'string' || typeof v === 'number') && String(v).trim() !== '' ? String(v).trim() : undefined;

export class HttpQueue {
  constructor(private readonly p: QueueProfile, private readonly fetchFn: typeof fetch = fetch) {}

  private async send(req: Request, ctx: Ctx): Promise<unknown> {
    let url = this.p.http.url;
    if (req.url) {
      try { url = renderUrl(req.url, ctx); } catch { throw new QueueError('url do report incompleta'); }
    }
    const hasBody = req.body !== undefined && req.method !== 'GET';
    let raw: string;
    try {
      const res = await this.fetchFn(url, {
        method: req.method,
        headers: { 'Content-Type': 'application/json', ...this.p.http.headers },
        body: hasBody ? JSON.stringify(renderValue(req.body, ctx)) : undefined,
        signal: AbortSignal.timeout(this.p.http.timeout_s * 1000),
        // redirect levaria o token para outro destino: vira erro genérico
        redirect: 'error',
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new QueueError(`fila respondeu HTTP ${res.status}`);
      }
      raw = await res.text();
    } catch (e) {
      // a mensagem original pode conter cabeçalhos/URL com credenciais: nunca repassar
      if (e instanceof QueueError) throw e;
      throw new QueueError(`fila inacessível: ${(e as Error).name === 'TimeoutError' ? 'timeout' : 'erro de rede'}`);
    }
    try { return raw ? JSON.parse(raw) : null; } catch { throw new QueueError('fila respondeu JSON inválido'); }
  }

  async claim(): Promise<ClaimResult | null> {
    const resp = await this.send(this.p.claim, {});
    const { path, value } = this.p.claim.empty_when;
    if ((getPath(resp, path) ?? null) === value) return null;

    const m = this.p.claim.map;
    const leaseId = m['lease.id'] ? text(getPath(resp, m['lease.id'])) : undefined;
    const leaseUntil = m['lease.until'] ? text(getPath(resp, m['lease.until'])) : undefined;
    const job: Job = {
      id: text(getPath(resp, m.id)) ?? '',
      client: text(getPath(resp, m.client)) ?? '',
      lease: leaseId || leaseUntil ? { id: leaseId, until: leaseUntil } : undefined,
      attrs: resp,
    };
    if (!job.id || !job.client) return { job, problem: 'invalid_job' };
    const matches = (when: Record<string, unknown>) => Object.entries(when).every(([k, v]) => getPath(resp, k) === v);
    if (matches(this.p.claim.accept_when)) return { job, phase: 'create' };
    const ready = this.p.claim.ready_when;
    if (Object.keys(ready).length > 0 && matches(ready)) return { job, phase: 'ready' };
    return { job, problem: 'not_accepted' };
  }

  async report(event: ReportEvent, ctx: Ctx): Promise<void> {
    const req = this.p.report[event];
    if (!req) return;
    await this.send(req, ctx);
  }
}
