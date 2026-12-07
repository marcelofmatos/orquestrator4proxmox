// test/queue-uniqueness.test.ts
import { describe, it, expect, vi } from 'vitest';
import { checkName, DnsUnavailableError } from '../src/queue/uniqueness.js';
import { buildJobMarker } from '../src/queue/job-marker.js';
import { profile } from './queue-fixtures.js';

const uc = profile().vm.unique_check;
const vm = { vmid: 120, name: 'acme', node: 'n2', status: 'running', type: 'qemu' };

function lookup(found: object[] = [], description: unknown = '') {
  return { findByName: vi.fn(async () => found), getDescription: vi.fn(async () => description) } as any;
}

describe('checkName (SPEC R4)', () => {
  it('nome livre consulta cada par de DNS no seu servidor e os nomes públicos no DNS do sistema', async () => {
    const resolve = vi.fn(async () => false);
    expect(await checkName('acme', 'job-1', uc, lookup(), resolve)).toEqual({ kind: 'free' });
    expect(resolve.mock.calls).toEqual([
      ['acme.site.internal', '10.0.0.2'],
      ['web.chat.acme.exemplo.com'],
    ]);
  });

  it('mesma VM do mesmo job = retentativa, sem consultar DNS (T9)', async () => {
    const resolve = vi.fn(async () => true);
    const r = await checkName('acme', 'job-1', uc, lookup([vm], buildJobMarker('job-1')), resolve);
    expect(r).toEqual({ kind: 'retry', vm });
    expect(resolve).not.toHaveBeenCalled();
  });

  it('mesmo nome de outro job = conflito (T10)', async () => {
    const r = await checkName('acme', 'job-1', uc, lookup([vm], buildJobMarker('job-2')), vi.fn());
    expect(r).toEqual({ kind: 'conflict', where: 'proxmox' });
  });

  it('mesmo nome sem marca = conflito (T10)', async () => {
    expect((await checkName('acme', 'job-1', uc, lookup([vm], '# manual'), vi.fn())).kind).toBe('conflict');
  });

  it('template com a marca do mesmo job = conflito, nunca retentativa', async () => {
    const tpl = { ...vm, template: 1 };
    const r = await checkName('acme', 'job-1', uc, lookup([tpl], buildJobMarker('job-1')), vi.fn());
    expect(r).toEqual({ kind: 'conflict', where: 'proxmox' });
  });

  it('guest que não é qemu (lxc) = conflito, sem ler Notes', async () => {
    const l = lookup([{ ...vm, type: 'lxc' }], buildJobMarker('job-1'));
    expect(await checkName('acme', 'job-1', uc, l, vi.fn())).toEqual({ kind: 'conflict', where: 'proxmox' });
    expect(l.getDescription).not.toHaveBeenCalled();
  });

  it('duas VMs com o nome = conflito', async () => {
    expect((await checkName('acme', 'job-1', uc, lookup([vm, vm]), vi.fn())).kind).toBe('conflict');
  });

  it('resolve no DNS interno = conflito (T11)', async () => {
    const resolve = vi.fn(async (host: string) => host === 'acme.site.internal');
    expect(await checkName('acme', 'job-1', uc, lookup(), resolve))
      .toEqual({ kind: 'conflict', where: 'dns:acme.site.internal' });
  });

  it('resolve no público = conflito (T11)', async () => {
    const resolve = vi.fn(async (host: string) => host.startsWith('web.chat.'));
    expect(await checkName('acme', 'job-1', uc, lookup(), resolve))
      .toEqual({ kind: 'conflict', where: 'public:web.chat.acme.exemplo.com' });
  });

  it('DNS indisponível propaga o erro (T12)', async () => {
    const resolve = vi.fn(async () => { throw new DnsUnavailableError('timeout'); });
    await expect(checkName('acme', 'job-1', uc, lookup(), resolve)).rejects.toBeInstanceOf(DnsUnavailableError);
  });
});
