// test/queue-fixtures.ts  (não termina em .test.ts: não roda sozinho)
import { parseProfile, type QueueProfile } from '../src/queue/profile.js';

export const env = { FILA_URL: 'https://fila.exemplo/api', FILA_TOKEN: 'segredo-123' };

export function rawProfile(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    enabled: true,
    http: { url: '${env:FILA_URL}', headers: { Authorization: 'Bearer ${env:FILA_TOKEN}' } },
    claim: {
      body: { action: 'claim' },
      empty_when: 'result == null',
      map: { id: 'result.jobId', client: 'result.cliente', 'lease.id': 'result.leaseId', 'lease.until': 'result.leaseUntil' },
      accept_when: { 'result.stage': 'pago' },
    },
    report: {
      created: { body: { action: 'criada', jobId: '{{job.id}}', vmId: '{{vm.id}}', vmNode: '{{vm.node}}' } },
      failed: { body: { action: 'falhou', jobId: '{{job.id}}', reason: '{{error.code}}' } },
      renew: { body: { action: 'renovar', leaseId: '{{job.lease.id}}' } },
    },
    vm: {
      template_id: 998, plan: 'padrao', tag: 'fila', reserved_names: ['operacao'],
      unique_check: {
        dns: [{ server: '10.0.0.2', suffix: 'site.internal' }],
        public_hosts: ['web.chat.{{name}}.exemplo.com'],
      },
    },
    guest_context: ['result.orderRef'],
    ...over,
  };
}

export function profile(over: Record<string, unknown> = {}): QueueProfile {
  return parseProfile(rawProfile(over), env);
}

export function claimResponse(over: Record<string, unknown> = {}) {
  return {
    result: {
      jobId: 'job-1', cliente: 'acme', leaseId: 'l-1', leaseUntil: '2099-01-01T00:00:00Z',
      stage: 'pago', orderRef: 'ped-9', customerEmail: 'pessoa@exemplo.com', ...over,
    },
  };
}
