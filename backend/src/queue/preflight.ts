// src/queue/preflight.ts
import type { QueueProfile } from './profile.js';

export interface TemplateLister {
  listTemplates(): Promise<Array<{ vmid: number; plans: Record<string, unknown> }>>;
}

/** Perfil coerente com o Proxmox antes de iniciar o worker: senão cada pedido falharia em produção. */
export async function preflight(p: QueueProfile, vms: TemplateLister, hiddenTags: string[]): Promise<void> {
  if (hiddenTags.includes(p.vm.tag)) {
    throw new Error(`perfil de fila: vm.tag '${p.vm.tag}' é tag oculta do o4p (a VM sumiria do painel)`);
  }
  const tpl = (await vms.listTemplates()).find((t) => t.vmid === p.vm.template_id);
  if (!tpl) throw new Error(`perfil de fila: vm.template_id ${p.vm.template_id} não é um template ofertável`);
  const plan = p.vm.plan;
  if (plan !== undefined && !plan.includes('{{') && !Object.hasOwn(tpl.plans, plan)) {
    throw new Error(`perfil de fila: vm.plan '${plan}' não existe no template ${p.vm.template_id}`);
  }
}
