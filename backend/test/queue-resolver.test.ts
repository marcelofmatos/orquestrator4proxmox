import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({ r4: vi.fn(), r6: vi.fn(), setServers: vi.fn() }));
vi.mock('node:dns/promises', () => ({
  Resolver: class { resolve4 = h.r4; resolve6 = h.r6; setServers = h.setServers; },
}));

import { makeResolver, DnsUnavailableError } from '../src/queue/uniqueness.js';

const err = (code: string) => Object.assign(new Error(code), { code });

beforeEach(() => { h.r4.mockReset(); h.r6.mockReset(); h.setServers.mockReset(); });

describe('makeResolver', () => {
  it('ENOTFOUND = livre', async () => {
    h.r4.mockRejectedValue(err('ENOTFOUND'));
    expect(await makeResolver()('a.x')).toBe(false);
  });
  it('resolve4 ok = ocupado (mesmo vazio)', async () => {
    h.r4.mockResolvedValue([]);
    expect(await makeResolver()('a.x')).toBe(true);
  });
  it('ENODATA + resolve6 ok = ocupado', async () => {
    h.r4.mockRejectedValue(err('ENODATA')); h.r6.mockResolvedValue(['::1']);
    expect(await makeResolver()('a.x')).toBe(true);
  });
  it('ENODATA + resolve6 ENODATA = livre (compact denial)', async () => {
    h.r4.mockRejectedValue(err('ENODATA')); h.r6.mockRejectedValue(err('ENODATA'));
    expect(await makeResolver()('a.x')).toBe(false);
  });
  it('ENODATA + resolve6 ENOTFOUND = livre', async () => {
    h.r4.mockRejectedValue(err('ENODATA')); h.r6.mockRejectedValue(err('ENOTFOUND'));
    expect(await makeResolver()('a.x')).toBe(false);
  });
  it.each(['ETIMEOUT', 'ESERVFAIL', 'ECONNREFUSED'])('%s no resolve4 = indisponível', async (code) => {
    h.r4.mockRejectedValue(err(code));
    await expect(makeResolver()('a.x')).rejects.toBeInstanceOf(DnsUnavailableError);
  });
  it('ENODATA + resolve6 ETIMEOUT = indisponível', async () => {
    h.r4.mockRejectedValue(err('ENODATA')); h.r6.mockRejectedValue(err('ETIMEOUT'));
    await expect(makeResolver()('a.x')).rejects.toBeInstanceOf(DnsUnavailableError);
  });
  it('usa o servidor do par; sem servidor não chama setServers', async () => {
    h.r4.mockRejectedValue(err('ENOTFOUND'));
    const r = makeResolver();
    await r('a.x', '10.0.0.2');
    expect(h.setServers).toHaveBeenCalledWith(['10.0.0.2']);
    h.setServers.mockClear();
    await r('a.x');
    expect(h.setServers).not.toHaveBeenCalled();
  });
});
