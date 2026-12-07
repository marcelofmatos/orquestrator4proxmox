// test/server-shutdown.test.ts
// Sobe o server.ts de verdade (sem perfil de fila) e confere a saída do processo.
// No container o Node é PID 1: sem handler de SIGTERM o kernel ignora o sinal e o Docker
// espera todo o stop_grace_period. Fora do PID 1 a falta de handler aparece como morte por sinal.
import { describe, it, expect } from 'vitest';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const backendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
}

function startServer(port: number) {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    PORT: String(port),
    APP_VERSION: '9.9.9',
    PROXMOX_URL: 'https://127.0.0.1:1/',
    PROXMOX_TOKEN_ID: 'teste@pve!t',
    PROXMOX_TOKEN_SECRET: 'x',
    LDAP_URL: 'ldap://127.0.0.1:1',
    LDAP_BASE_DN: 'dc=teste',
    LDAP_BIND_DN: 'uid=admin,dc=teste',
    LDAP_BIND_PASSWORD: 'x',
    JWT_SECRET: 'x',
  };
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], { cwd: backendDir, env });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const listening = new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`servidor não subiu:\n${out}`)), 20000);
    child.stdout.on('data', () => { if (out.includes('escutando')) { clearTimeout(t); resolve(); } });
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    child.once('exit', (code, signal) => resolve({ code, signal })));
  return { child, listening, exited, output: () => out };
}

describe('server.ts sem perfil de fila', () => {
  it('SIGTERM encerra com exit 0, sem depender do sinal padrão', async () => {
    const s = startServer(await freePort());
    await s.listening;
    s.child.kill('SIGTERM');
    const r = await Promise.race([
      s.exited,
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('não encerrou em 5 s')), 5000)),
    ]);
    expect(r).toEqual({ code: 0, signal: null });
  }, 30000);

  it('a versão é a primeira linha do log', async () => {
    const s = startServer(await freePort());
    await s.listening;
    s.child.kill('SIGKILL');
    await s.exited;
    expect(s.output().split('\n')[0]).toBe('orquestrator4proxmox 9.9.9 iniciando');
  }, 30000);
});
