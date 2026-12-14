// src/queue/guest-context.ts
import type { ProxmoxClient } from '../proxmox/client.js';
import { execInGuest } from '../vms/guest-exec.js';
import { ProxmoxError } from '../errors.js';

export interface GuestContext {
  id: string;
  client: string;
  lease?: { id?: string; until?: string };
  context: Record<string, string>;
}

const MAX_CONTENT_BYTES = 60 * 1024;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitAgent(px: ProxmoxClient, node: string, vmid: number, timeoutMs: number, pollMs: number) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let last: unknown;
    try { await px.agentPing(node, vmid); return; } catch (e) { last = e; }
    if (Date.now() >= deadline) {
      throw new ProxmoxError(`guest agent não respondeu: ${last instanceof Error ? last.message : String(last)}`);
    }
    await sleep(pollMs);
  }
}

async function run(px: ProxmoxClient, node: string, vmid: number, argv: string[]) {
  const r = await execInGuest(px, node, vmid, argv);
  if (r.exitcode !== 0) throw new ProxmoxError(`falhou no guest: ${argv[0]}`, r.errData.slice(0, 200));
}

/** Grava /etc/o4p/job.json (dir 0700, arquivo 0600) para o Ansible confirmar à fila (SPEC R6). */
export async function writeGuestContext(
  px: ProxmoxClient, node: string, vmid: number, data: GuestContext,
  opts: { timeoutMs: number; pollMs?: number },
): Promise<void> {
  const content = `${JSON.stringify(data, null, 2)}\n`;
  if (Buffer.byteLength(content) > MAX_CONTENT_BYTES) {
    throw new ProxmoxError('contexto do job excede 60 KiB (limite do guest agent)');
  }
  await waitAgent(px, node, vmid, opts.timeoutMs, opts.pollMs ?? 5000);
  await run(px, node, vmid, ['install', '-d', '-m', '0700', '/etc/o4p']);
  await px.agentFileWrite(node, vmid, '/etc/o4p/job.json', content);
  await run(px, node, vmid, ['chmod', '0600', '/etc/o4p/job.json']);
}

/** Conteúdo de um arquivo do guest (fase ready lê a marca do Ansible). */
export async function readGuestFile(px: ProxmoxClient, node: string, vmid: number, file: string): Promise<string> {
  return (await px.agentFileRead(node, vmid, file)).content;
}
