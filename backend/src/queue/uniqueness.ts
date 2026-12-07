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
    try {
      await r.resolve4(host);
      return true;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ENOTFOUND') return false;   // NXDOMAIN: livre
      if (code === 'ENODATA') return true;      // nome existe, só não tem A: conflito
      throw new DnsUnavailableError(`DNS indisponível (${code}) ao consultar ${host}`);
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
  if (same.length > 1 || (same.length === 1 && same[0].type !== 'qemu')) return { kind: 'conflict', where: 'proxmox' };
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
