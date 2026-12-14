import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { z } from 'zod';

type Env = Record<string, string | undefined>;
const ENV_REF = /\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g;
const DEFAULT_NAME_PATTERN = '^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$';

/** Segredos ficam fora do arquivo: ${env:NOME} é trocado na carga. */
function expandEnv(v: unknown, env: Env): unknown {
  if (typeof v === 'string') {
    return v.replace(ENV_REF, (_m, name: string) => {
      const val = env[name];
      if (val === undefined || val === '') throw new Error(`perfil de fila: variável de ambiente ausente: ${name}`);
      return val;
    });
  }
  if (Array.isArray(v)) return v.map((x) => expandEnv(x, env));
  if (v !== null && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, expandEnv(x, env)]));
  }
  return v;
}

/** "caminho == valor"; o valor é JSON (null, número, "texto") ou texto puro. */
const condition = z.string().regex(/^[\w.]+\s*==\s*.+$/, 'use "caminho == valor"').transform((s) => {
  const i = s.indexOf('==');
  const raw = s.slice(i + 2).trim();
  let value: unknown;
  try { value = JSON.parse(raw); } catch { value = raw; }
  return { path: s.slice(0, i).trim(), value };
});

const request = z.object({
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH']).default('POST'),
  url: z.string().optional(),
  body: z.unknown().optional(),
});

const schema = z.object({
  enabled: z.boolean().default(false),
  poll_interval_s: z.number().int().positive().default(30),
  backoff_max_s: z.number().int().positive().default(600),
  http: z.object({
    url: z.string().url(),
    headers: z.record(z.string()).default({}),
    timeout_s: z.number().positive().default(30),
  }),
  claim: request.extend({
    empty_when: condition,
    map: z.object({
      id: z.string().min(1),
      client: z.string().min(1),
      'lease.id': z.string().optional(),
      'lease.until': z.string().optional(),
    }),
    accept_when: z.record(z.unknown()).default({}),
    // mesmo formato de accept_when; vazio = fase ready desligada
    ready_when: z.record(z.unknown()).default({}),
  }),
  report: z.object({
    cloning: request.optional(),
    created: request.optional(),
    failed: request.optional(),
    renew: request.optional(),
    ready: request.optional(),
  }).default({}),
  vm: z.object({
    template_id: z.number().int().positive(),
    // fixo ("padrao") ou do pedido ("{{job.attrs.result.plano}}"), SPEC §3/R3
    plan: z.string().optional(),
    allowed_plans: z.array(z.string()).default([]),
    tag: z.string().regex(/^[a-z0-9-]+$/).default('fila'),
    name: z.string().default('{{job.client}}'),
    name_pattern: z.string().default(DEFAULT_NAME_PATTERN)
      .refine((s) => { try { new RegExp(s); return true; } catch { return false; } }, 'regex inválida')
      .transform((s) => new RegExp(s)),
    reserved_names: z.array(z.string()).default([]).transform((a) => a.map((s) => s.toLowerCase())),
    guest_agent_timeout_s: z.number().int().positive().default(300),
    // clone completo de disco grande passa fácil dos 120 s da rota HTTP
    clone_timeout_s: z.number().int().positive().default(900),
    // o Ansible grava aqui o id do job quando o onboarding termina
    ready_marker: z.string().refine((s) => s.startsWith('/'), 'use um caminho absoluto').default('/etc/o4p/ready'),
    unique_check: z.object({
      dns: z.array(z.object({ server: z.string().ip(), suffix: z.string().min(1) })).default([]),
      public_hosts: z.array(z.string()).default([]),
    }).default({}),
  }),
  guest_context: z.array(z.string()).default([]),
}).superRefine((p, ctx) => {
  // a chave no job.json é o último segmento do caminho: dois caminhos com o mesmo fim se sobrescreveriam
  const seen = new Set<string>();
  for (const path of p.guest_context) {
    const key = path.split('.').pop() as string;
    if (seen.has(key)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['guest_context'], message: `chave '${key}' repetida` });
    }
    seen.add(key);
  }
  if (Object.keys(p.claim.ready_when).length > 0 && !p.report.ready) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['report', 'ready'], message: 'obrigatório quando claim.ready_when está definido' });
  }
  // plano vindo do pedido só dentro de uma lista fechada (SPEC R2, T22)
  if (p.vm.plan?.includes('{{') && p.vm.allowed_plans.length === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['vm', 'allowed_plans'],
      message: 'obrigatório quando vm.plan vem do pedido ({{…}})',
    });
  }
});

export type QueueProfile = z.infer<typeof schema>;

/** Mensagens do zod podem ecoar o valor recebido (já com segredos expandidos): nunca repassá-las. */
function issueText(i: z.ZodIssue): string {
  switch (i.code) {
    case 'custom': return i.message;
    case 'invalid_type': return `esperado ${i.expected}`;
    case 'invalid_enum_value': return `valor inválido (esperado: ${i.options.join(', ')})`;
    case 'invalid_string': return `formato inválido (${String(i.validation)})`;
    default: return i.code;
  }
}

export function parseProfile(raw: unknown, env: Env): QueueProfile {
  const r = schema.safeParse(expandEnv(raw, env));
  if (!r.success) {
    const msg = r.error.issues.map((i) => `${i.path.join('.')}: ${issueText(i)}`).join('; ');
    throw new Error(`perfil de fila inválido: ${msg}`);
  }
  return r.data;
}

/** null = worker desligado (sem arquivo ou enabled != true). Inválido + ligado = lança. */
export function loadProfile(file: string | undefined, env: Env = process.env): QueueProfile | null {
  if (!file) return null;
  const text = readFileSync(file, 'utf8');
  let raw: Record<string, unknown> | null;
  try {
    raw = parse(text) as Record<string, unknown> | null;
  } catch (e) {
    // o texto do erro do parser inclui a linha-fonte, que pode conter segredo colado
    const line = (e as { linePos?: Array<{ line: number }> }).linePos?.[0]?.line;
    throw new Error(`perfil de fila: YAML inválido em ${file}${line ? ` (linha ${line})` : ''}`);
  }
  if (!raw || raw.enabled !== true) return null;
  return parseProfile(raw, env);
}
