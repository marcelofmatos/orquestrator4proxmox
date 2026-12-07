// src/queue/preflight.ts
import type { QueueProfile } from './profile.js';

export interface TemplateLister {
  listTemplates(): Promise<Array<{ vmid: number; plans: Record<string, unknown> }>>;
}

/** Perfil incoerente com o ambiente: tentar de novo não resolve, só corrigir o perfil. */
export class PreflightConfigError extends Error {}

/** Checagens que não dependem do Proxmox: falha = fail-fast, como perfil inválido. */
export function checkProfileConfig(p: QueueProfile, hiddenTags: string[]): void {
  if (hiddenTags.includes(p.vm.tag)) {
    throw new PreflightConfigError(`perfil de fila: vm.tag '${p.vm.tag}' é tag oculta do o4p (a VM sumiria do painel)`);
  }
}

async function checkTemplate(p: QueueProfile, vms: TemplateLister): Promise<void> {
  const tpl = (await vms.listTemplates()).find((t) => t.vmid === p.vm.template_id);
  if (!tpl) throw new PreflightConfigError(`perfil de fila: vm.template_id ${p.vm.template_id} não é um template ofertável`);
  const plan = p.vm.plan;
  if (plan !== undefined && !plan.includes('{{') && !Object.hasOwn(tpl.plans, plan)) {
    throw new PreflightConfigError(`perfil de fila: vm.plan '${plan}' não existe no template ${p.vm.template_id}`);
  }
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => { clearTimeout(t); signal?.removeEventListener('abort', done); resolve(); };
    const t = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

export interface StartWhenReadyOpts {
  start(): void;
  log(level: 'info' | 'error', msg: string): void;
  /** abort = desligamento: sai da espera sem iniciar o worker. */
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/**
 * Confere template e plano no Proxmox e só então inicia o worker. Proxmox fora não derruba o
 * painel: tenta de novo com o backoff do worker. Proxmox respondendo com perfil incoerente:
 * loga uma vez e desiste (o operador corrige o perfil e reinicia).
 */
export async function startWhenReady(
  p: QueueProfile, vms: TemplateLister, o: StartWhenReadyOpts,
): Promise<'started' | 'config_error' | 'stopped'> {
  const sleep = o.sleep ?? abortableSleep;
  const max = p.backoff_max_s * 1000;
  let delay = p.poll_interval_s * 1000;
  while (!o.signal?.aborted) {
    try {
      await checkTemplate(p, vms);
    } catch (e) {
      if (e instanceof PreflightConfigError) {
        o.log('error', `worker de fila não iniciado: ${e.message}`);
        return 'config_error';
      }
      o.log('info', `worker de fila aguardando Proxmox: ${(e as Error).message}`);
      await sleep(delay, o.signal);
      delay = Math.min(delay * 2, max);
      continue;
    }
    o.start();
    return 'started';
  }
  return 'stopped';
}
