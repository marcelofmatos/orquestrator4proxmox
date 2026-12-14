import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fstatic from '@fastify/static';
import { loadConfig } from './config.js';
import { buildApp } from './app.js';
import { ProxmoxClient } from './proxmox/client.js';
import { VmService } from './vms/service.js';
import { authenticate as ldapAuthenticate, defaultDeps } from './auth/ldap.js';
import { registerConsoleRoutes } from './routes/console.js';
import { loadProfile } from './queue/profile.js';
import { HttpQueue } from './queue/http-queue.js';
import { QueueWorker } from './queue/worker.js';
import { makeResolver } from './queue/uniqueness.js';
import { readGuestFile, writeGuestContext } from './queue/guest-context.js';
import { checkProfileConfig, startWhenReady } from './queue/preflight.js';

const appVersion = process.env.APP_VERSION ?? 'dev';
// primeira linha do log, antes de config e serviços externos: identifica a versão mesmo se o boot falhar
console.log(`orquestrator4proxmox ${appVersion} iniciando`);

const cfg = loadConfig();
// perfil inválido com enabled: true derruba o boot (SPEC T2): fila parada em silêncio é pior
const queueProfile = loadProfile(cfg.queueProfileFile);
if (cfg.queueProfileFile && !queueProfile) {
  console.log(`worker de fila desligado: ${cfg.queueProfileFile} sem enabled: true`);
}
const px = new ProxmoxClient(cfg.proxmox);
const vmService = new VmService(px, { clientTag: cfg.proxmox.clientTag, hiddenTags: cfg.proxmox.hiddenTags }, cfg.proxmox.targetStorage);
const ldapDeps = defaultDeps(cfg.ldap);

const app = buildApp(cfg, {
  authenticate: (u, p) => ldapAuthenticate(ldapDeps, u, p),
  vmService,
});

// console websocket (fora do buildApp por precisar do plugin ws)
await registerConsoleRoutes(app, cfg, px, vmService);

// servir o frontend estático (dist do build)
const frontendDir = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '../../frontend/dist');
app.register(fstatic, { root: frontendDir, wildcard: false });
app.setNotFoundHandler((req, reply) => {
  if (req.url.startsWith('/api')) return reply.code(404).send({ error: 'não encontrado' });
  return reply.sendFile('index.html', frontendDir);
});

function startQueueWorker(profile: NonNullable<typeof queueProfile>) {
  try {
    checkProfileConfig(profile, cfg.proxmox.hiddenTags);
  } catch (e) {
    // mesmo fail-fast do perfil inválido: erro de configuração, sem depender do Proxmox
    console.error(`worker de fila não iniciado: ${(e as Error).message}`);
    process.exit(1);
  }
  let worker: QueueWorker | undefined;
  // Proxmox fora na partida não derruba o painel: o worker espera em segundo plano
  const waiting = new AbortController();
  const ready = startWhenReady(profile, vmService, {
    signal: waiting.signal,
    log: (level, msg) => (level === 'error' ? console.error(msg) : console.log(msg)),
    start: () => {
      worker = new QueueWorker(profile, {
        queue: new HttpQueue(profile),
        vms: vmService,
        writeContext: (node, vmid, data) =>
          writeGuestContext(px, node, vmid, data, { timeoutMs: profile.vm.guest_agent_timeout_s * 1000 }),
        readGuestFile: (node, vmid, file) => readGuestFile(px, node, vmid, file),
        resolve: makeResolver(),
        log: (entry) => console.log(JSON.stringify({ ts: new Date().toISOString(), component: 'queue-worker', ...entry })),
      });
      worker.start();
      console.log(`worker de fila ativo: template ${profile.vm.template_id}, intervalo ${profile.poll_interval_s}s`);
    },
  });
  return async () => {
    waiting.abort();
    await ready;
    await worker?.stop();
  };
}

// sempre registrado: no container o Node é PID 1 e, sem handler, o kernel ignora o SIGTERM
// (o Docker esperaria todo o stop_grace_period para mandar SIGKILL)
let stopQueueWorker: (() => Promise<void>) | undefined;
let closing = false;
const shutdown = async () => {
  if (closing) return;
  closing = true;
  await stopQueueWorker?.();
  await app.close();
  process.exit(0);
};
const onSignal = () => { shutdown().catch((e) => { console.error(e); process.exit(1); }); };
process.once('SIGTERM', onSignal);
process.once('SIGINT', onSignal);

app.listen({ host: '0.0.0.0', port: cfg.port })
  .then(() => {
    console.log(`orquestrator4proxmox v${appVersion} escutando em :${cfg.port}`);
    if (queueProfile && !closing) stopQueueWorker = startQueueWorker(queueProfile);
  })
  .catch((e) => { console.error(e); process.exit(1); });
