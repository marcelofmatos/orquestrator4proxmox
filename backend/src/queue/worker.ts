// src/queue/worker.ts
import type { ClusterVm } from '../proxmox/types.js';
import type { CreateVmInput } from '../vms/service.js';
import type { QueueProfile } from './profile.js';
import type { ClaimResult, Job, ReportEvent } from './http-queue.js';
import type { GuestContext } from './guest-context.js';
import { getPath, renderText, type Ctx } from './template.js';
import { checkName, type NameCheck, type NameLookup, type ResolveFn } from './uniqueness.js';
import { buildJobMarker } from './job-marker.js';
import { parseTags } from '../vms/visibility.js';

export interface WorkerDeps {
  queue: { claim(): Promise<ClaimResult | null>; report(event: ReportEvent, ctx: Ctx): Promise<void> };
  vms: NameLookup & {
    create(input: CreateVmInput, opts: { cloneTimeoutMs?: number }): Promise<{ vmid: number; node: string }>;
    configureClone(node: string, vmid: number, input: CreateVmInput): Promise<void>;
    ensureRunning(vm: ClusterVm): Promise<void>;
  };
  /** Tag de cliente do o4p: sem ela (ou sem vm.tag) a VM da retentativa não recebeu a configuração. */
  clientTag: string;
  writeContext(node: string, vmid: number, data: GuestContext): Promise<void>;
  resolve: ResolveFn;
  log(entry: Record<string, unknown>): void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export type Outcome = 'empty' | 'created' | 'failed' | 'deferred';

const RENEW_MARGIN_MS = 60_000;
// Notes de VM no Proxmox aceitam até 8 KiB
const MAX_NOTES_BYTES = 8192;

export class QueueWorker {
  private stopping = false;
  private wake?: () => void;
  private loopDone?: Promise<void>;

  constructor(private readonly p: QueueProfile, private readonly d: WorkerDeps) {}

  start(): void {
    this.loopDone = this.loop();
  }

  /** Para depois do job em andamento (nunca corta um clone). */
  async stop(): Promise<void> {
    this.stopping = true;
    this.wake?.();
    await this.loopDone;
  }

  async tick(): Promise<Outcome> {
    const claimed = await this.d.queue.claim();
    return claimed ? this.process(claimed) : 'empty';
  }

  async process({ job, problem }: ClaimResult): Promise<Outcome> {
    const ctx: Ctx = { job, name: '' };
    let logName: string | undefined; // só o nome já validado vai para o log
    const fail = async (code: string): Promise<Outcome> => {
      this.d.log({ event: 'job_failed', job: job.id, name: logName, code });
      await this.report('failed', { ...ctx, error: { code } }, job.id);
      return 'failed';
    };

    if (problem) return fail(problem);
    const name = renderText(this.p.vm.name, ctx);
    ctx.name = name;
    if (!this.p.vm.name_pattern.test(name)) return fail('invalid_name');
    logName = name;
    if (this.p.vm.reserved_names.includes(name.toLowerCase())) return fail('reserved_name');
    const plan = this.resolvePlan(ctx);
    if (plan === null) return fail('invalid_plan');
    const extra = this.contextValues(job);
    const description = buildJobMarker(job.id, extra);
    if (Buffer.byteLength(description) > MAX_NOTES_BYTES) return fail('invalid_job');

    let check: NameCheck;
    try {
      check = await checkName(name, job.id, this.p.vm.unique_check, this.d.vms, this.d.resolve);
    } catch (e) {
      // DNS ou Proxmox sem resposta: não arrisca. Sem report, o lease vence e o item volta (SPEC R4)
      this.d.log({ event: 'job_deferred', job: job.id, name, reason: (e as Error).message });
      return 'deferred';
    }
    if (check.kind === 'conflict') {
      this.d.log({ event: 'name_conflict', job: job.id, name, where: check.where });
      return fail('name_conflict');
    }
    if (check.kind === 'retry' && check.vm.lock) {
      // VM do próprio job ainda em clone/operação: tenta de novo quando o lease vencer
      this.d.log({ event: 'job_deferred', job: job.id, name, reason: 'vm_locked' });
      return 'deferred';
    }

    const input: CreateVmInput = {
      templateId: this.p.vm.template_id, name, plan, start: true,
      extraTags: [this.p.vm.tag], description,
    };
    let vm: { vmid: number; node: string };
    try {
      if (check.kind === 'retry') {
        // clone que passou da espera ou processo que caiu antes da config: completa (SPEC R4a)
        const tags = parseTags(check.vm.tags);
        if (!tags.includes(this.d.clientTag) || !tags.includes(this.p.vm.tag)) {
          await this.d.vms.configureClone(check.vm.node, check.vm.vmid, input);
        }
        await this.d.vms.ensureRunning(check.vm);
        vm = { vmid: check.vm.vmid, node: check.vm.node };
      } else {
        await this.renewIfNeeded(job, ctx);
        vm = await this.d.vms.create(input, { cloneTimeoutMs: this.p.vm.clone_timeout_s * 1000 });
      }
    } catch (e) {
      this.d.log({ event: 'proxmox_error', job: job.id, name, message: (e as Error).message });
      return fail('proxmox_failed');
    }
    ctx.vm = { id: vm.vmid, node: vm.node, name };
    this.d.log({ event: check.kind === 'retry' ? 'vm_reused' : 'vm_created', job: job.id, name, vmid: vm.vmid, node: vm.node });

    try {
      await this.renewIfNeeded(job, ctx);
      await this.d.writeContext(vm.node, vm.vmid, { id: job.id, client: job.client, lease: job.lease, context: extra });
    } catch (e) {
      this.d.log({ event: 'guest_context_error', job: job.id, name, message: (e as Error).message });
      return fail('guest_context_failed');
    }

    await this.report('created', ctx, job.id);
    this.d.log({ event: 'job_done', job: job.id, name, vmid: vm.vmid });
    return 'created';
  }

  /**
   * Plano fixo ou do pedido (SPEC R2/R3). undefined = perfil sem plano (template decide);
   * null = inválido (vazio ou fora de allowed_plans, que também limita o plano fixo).
   */
  private resolvePlan(ctx: Ctx): string | undefined | null {
    if (this.p.vm.plan === undefined) return undefined;
    const plan = renderText(this.p.vm.plan, ctx);
    if (!plan) return null;
    const allowed = this.p.vm.allowed_plans;
    return allowed.length === 0 || allowed.includes(plan) ? plan : null;
  }

  /** guest_context: caminho → chave = último segmento (result.orderRef → orderRef). Só escalares. */
  private contextValues(job: Job): Record<string, string> {
    const out: Record<string, string> = {};
    for (const path of this.p.guest_context) {
      const v = getPath(job.attrs, path);
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        out[path.split('.').pop() as string] = String(v);
      }
    }
    return out;
  }

  private async report(event: ReportEvent, ctx: Ctx, jobId: string): Promise<void> {
    try {
      await this.d.queue.report(event, ctx);
    } catch (e) {
      this.d.log({ event: 'report_failed', job: jobId, report: event, message: (e as Error).message });
    }
  }

  private async renewIfNeeded(job: Job, ctx: Ctx): Promise<void> {
    const until = job.lease?.until;
    if (!until || !this.p.report.renew) return;
    const left = Date.parse(until) - this.now();
    // validade ilegível (NaN) conta como vencendo
    if (!(left >= RENEW_MARGIN_MS)) await this.report('renew', ctx, job.id);
  }

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  private pause(ms: number): Promise<void> {
    if (this.stopping) return Promise.resolve(); // stop() chegou durante o tick
    if (this.d.sleep) return this.d.sleep(ms);
    return new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      this.wake = () => { clearTimeout(t); resolve(); };
    });
  }

  private async loop(): Promise<void> {
    const base = this.p.poll_interval_s * 1000;
    const max = this.p.backoff_max_s * 1000;
    let delay = base;
    while (!this.stopping) {
      try {
        const out = await this.tick();
        delay = base;
        // só created drena sem esperar: failed em série (fila envenenada, Proxmox fora) não gira quente
        if (out === 'created') continue;
      } catch (e) {
        delay = Math.min(delay * 2, max);
        this.d.log({ event: 'poll_error', message: (e as Error).message, retry_in_s: delay / 1000 });
      }
      await this.pause(delay);
    }
  }
}
