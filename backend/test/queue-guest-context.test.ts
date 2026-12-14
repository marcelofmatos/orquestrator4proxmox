// test/queue-guest-context.test.ts
import { describe, it, expect, vi } from 'vitest';
import { readGuestFile, writeGuestContext } from '../src/queue/guest-context.js';
import { ProxmoxError } from '../src/errors.js';

function fakePx(opts: { pingFails?: number; exitcode?: number } = {}) {
  let fails = opts.pingFails ?? 0;
  const calls: string[] = [];
  const px = {
    agentPing: vi.fn(async () => { calls.push('ping'); if (fails-- > 0) throw new Error('agent fora'); return null; }),
    agentExec: vi.fn(async (_n: string, _v: number, argv: string[]) => { calls.push(argv.join(' ')); return { pid: 1 }; }),
    agentExecStatus: vi.fn(async () => ({ exited: 1, exitcode: opts.exitcode ?? 0 })),
    agentFileWrite: vi.fn(async (_n: string, _v: number, file: string) => { calls.push(`write ${file}`); return null; }),
  };
  return { px, calls };
}

const data = { id: 'job-1', client: 'acme', lease: { id: 'l-1' }, context: { orderRef: 'ped-9' } };

describe('writeGuestContext (SPEC R6)', () => {
  it('espera o agent e grava com diretório 0700 e arquivo 0600', async () => {
    const { px, calls } = fakePx({ pingFails: 2 });
    await writeGuestContext(px as any, 'n1', 105, data, { timeoutMs: 1000, pollMs: 0 });
    expect(calls).toEqual([
      'ping', 'ping', 'ping',
      'install -d -m 0700 /etc/o4p',
      'write /etc/o4p/job.json',
      'chmod 0600 /etc/o4p/job.json',
    ]);
    expect(JSON.parse(px.agentFileWrite.mock.calls[0][3] as string)).toEqual(data);
  });

  it('agent que não responde no prazo = erro, nada gravado', async () => {
    const { px } = fakePx({ pingFails: Infinity });
    await expect(writeGuestContext(px as any, 'n1', 105, data, { timeoutMs: 0, pollMs: 0 }))
      .rejects.toBeInstanceOf(ProxmoxError);
    expect(px.agentFileWrite).not.toHaveBeenCalled();
  });

  it('conteúdo acima de 60 KiB = erro claro, nada gravado', async () => {
    const { px } = fakePx();
    const big = { ...data, context: { blob: 'x'.repeat(61 * 1024) } };
    await expect(writeGuestContext(px as any, 'n1', 105, big, { timeoutMs: 1000, pollMs: 0 }))
      .rejects.toThrow(/60 KiB/);
    expect(px.agentFileWrite).not.toHaveBeenCalled();
  });

  it('comando com saída != 0 = erro', async () => {
    const { px } = fakePx({ exitcode: 1 });
    await expect(writeGuestContext(px as any, 'n1', 105, data, { timeoutMs: 1000, pollMs: 0 }))
      .rejects.toBeInstanceOf(ProxmoxError);
    expect(px.agentFileWrite).not.toHaveBeenCalled();
  });

  it('erro final do agent inclui a última causa', async () => {
    const { px } = fakePx({ pingFails: Infinity });
    await expect(writeGuestContext(px as any, 'n1', 105, data, { timeoutMs: 0, pollMs: 0 }))
      .rejects.toThrow(/guest agent não respondeu.*agent fora/);
  });
});

describe('readGuestFile (fase ready)', () => {
  it('devolve o conteúdo lido pelo agent', async () => {
    const px = { agentFileRead: vi.fn(async () => ({ content: 'job-1\n' })) };
    expect(await readGuestFile(px as any, 'n1', 105, '/etc/o4p/ready')).toBe('job-1\n');
    expect(px.agentFileRead).toHaveBeenCalledWith('n1', 105, '/etc/o4p/ready');
  });

  it('erro do agent (arquivo ausente, agent fora) é repassado', async () => {
    const px = { agentFileRead: vi.fn(async () => { throw new ProxmoxError('erro proxmox 500'); }) };
    await expect(readGuestFile(px as any, 'n1', 105, '/etc/o4p/ready')).rejects.toBeInstanceOf(ProxmoxError);
  });
});
