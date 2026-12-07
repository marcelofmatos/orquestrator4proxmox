import type { QueueProfile } from './profile.js';
import { getPath, renderText, renderValue, type Ctx } from './template.js';

export interface Job {
  id: string;
  client: string;
  lease?: { id?: string; until?: string };
  attrs: unknown;
}
export type JobProblem = 'invalid_job' | 'not_accepted';
export interface ClaimResult { job: Job; problem?: JobProblem }
export type ReportEvent = 'created' | 'failed' | 'renew';
type Request = { method: string; url?: string; body?: unknown };

export class QueueError extends Error {}

const text = (v: unknown): string | undefined =>
  (typeof v === 'string' || typeof v === 'number') && String(v) !== '' ? String(v) : undefined;

export class HttpQueue {
  constructor(private readonly p: QueueProfile, private readonly fetchFn: typeof fetch = fetch) {}

  private async send(req: Request, ctx: Ctx): Promise<unknown> {
    const url = req.url ? renderText(req.url, ctx) : this.p.http.url;
    const hasBody = req.body !== undefined && req.method !== 'GET';
    let res: Response;
    try {
      res = await this.fetchFn(url, {
        method: req.method,
        headers: { 'Content-Type': 'application/json', ...this.p.http.headers },
        body: hasBody ? JSON.stringify(renderValue(req.body, ctx)) : undefined,
        signal: AbortSignal.timeout(this.p.http.timeout_s * 1000),
      });
    } catch (e) {
      throw new QueueError(`fila inacessível: ${(e as Error).message}`);
    }
    const raw = await res.text();
    if (!res.ok) throw new QueueError(`fila respondeu HTTP ${res.status}`);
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
    const accepted = Object.entries(this.p.claim.accept_when).every(([k, v]) => getPath(resp, k) === v);
    return { job, problem: accepted ? undefined : 'not_accepted' };
  }

  async report(event: ReportEvent, ctx: Ctx): Promise<void> {
    const req = this.p.report[event];
    if (!req) return;
    await this.send(req, ctx);
  }
}
