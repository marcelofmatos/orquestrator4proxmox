// src/queue/uniqueness.ts
import { Resolver } from 'node:dns/promises';
import type { ClusterVm } from '../proxmox/types.js';
import type { QueueProfile } from './profile.js';
import { readJobMarkerId } from './job-marker.js';
import { renderText } from './template.js';

export class DnsUnavailableError extends Error {}

/** true = o nome existe; false = NXDOMAIN; lança DnsUnavailableError quando não dá para saber. */
export type ResolveFn = (host: string, server?: string) => Promise<boolean>;

export interface NameLookup {
  findByName(name: string): Promise<ClusterVm[]>;
  getDescription(vm: ClusterVm): Promise<string | undefined>;
}

export type NameCheck =
  | { kind: 'free' }
  | { kind: 'retry'; vm: ClusterVm }
  | { kind: 'conflict'; where: string };

export function makeResolver(timeoutMs = 5000): ResolveFn {
  return async (host, server) => {
    const r = new Resolver({ timeout: timeoutMs, tries: 2 });
    if (server) r.setServers([server]);
    const code = (e: unknown) => (e as NodeJS.ErrnoException).code;
    const unavailable = (c: string | undefined) =>
      new DnsUnavailableError(`DNS indisponível (${c}) ao consultar ${host}`);
    try {
      await r.resolve4(host);
      return true;
    } catch (e) {
      if (code(e) === 'ENOTFOUND') return false;   // NXDOMAIN: livre
      if (code(e) !== 'ENODATA') throw unavailable(code(e));
    }
    // NODATA no A: nome pode existir só com AAAA, ou ser negação compacta (NOERROR/NODATA p/ inexistente)
    try {
      await r.resolve6(host);
      return true;
    } catch (e) {
      if (code(e) === 'ENODATA' || code(e) === 'ENOTFOUND') return false;
      throw unavailable(code(e));
    }
  };
}

export async function checkName(
  name: string,
  jobId: string,
  uc: QueueProfile['vm']['unique_check'],
  vms: NameLookup,
  resolve: ResolveFn,
): Promise<NameCheck> {
  const same = await vms.findByName(name);
  // template nunca é a VM de um job, mesmo com a marca nas Notes (ex.: VM convertida)
  const notGuest = (v: ClusterVm) => v.type !== 'qemu' || v.template === 1;
  if (same.length > 1 || (same.length === 1 && notGuest(same[0]))) return { kind: 'conflict', where: 'proxmox' };
  if (same.length === 1) {
    const owner = readJobMarkerId(await vms.getDescription(same[0]));
    return owner === jobId ? { kind: 'retry', vm: same[0] } : { kind: 'conflict', where: 'proxmox' };
  }
  for (const { server, suffix } of uc.dns) {
    const host = `${name}.${suffix}`;
    if (await resolve(host, server)) return { kind: 'conflict', where: `dns:${host}` };
  }
  for (const tpl of uc.public_hosts) {
    const host = renderText(tpl, { name });
    if (await resolve(host)) return { kind: 'conflict', where: `public:${host}` };
  }
  return { kind: 'free' };
}
