import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { stringify } from 'yaml';
import { parseProfile, loadProfile } from '../src/queue/profile.js';
import { env, rawProfile, profile } from './queue-fixtures.js';

function tmpFile(content: string) {
  const f = path.join(mkdtempSync(path.join(tmpdir(), 'o4p-')), 'perfil.yaml');
  writeFileSync(f, content);
  return f;
}

describe('parseProfile', () => {
  it('expande ${env:} e aplica defaults', () => {
    const p = profile();
    expect(p.http.url).toBe('https://fila.exemplo/api');
    expect(p.http.headers.Authorization).toBe('Bearer segredo-123');
    expect(p.poll_interval_s).toBe(30);
    expect(p.backoff_max_s).toBe(600);
    expect(p.http.timeout_s).toBe(30);
    expect(p.claim.method).toBe('POST');
    expect(p.claim.empty_when).toEqual({ path: 'result', value: null });
    expect(p.vm.name).toBe('{{job.client}}');
    expect(p.vm.name_pattern.test('acme')).toBe(true);
    expect(p.vm.name_pattern.test('Acme')).toBe(false);
    expect(p.vm.guest_agent_timeout_s).toBe(300);
    expect(p.vm.clone_timeout_s).toBe(900);
  });

  it('empty_when aceita valor string em JSON', () => {
    const p = profile({ claim: { ...(rawProfile().claim as object), empty_when: 'result.status == "vazio"' } });
    expect(p.claim.empty_when).toEqual({ path: 'result.status', value: 'vazio' });
  });

  it('nomes reservados ficam em minúsculas', () => {
    const p = profile({ vm: { ...(rawProfile().vm as object), reserved_names: ['Operacao'] } });
    expect(p.vm.reserved_names).toEqual(['operacao']);
  });

  it('variável de ambiente ausente derruba com o nome dela', () => {
    expect(() => parseProfile(rawProfile(), { FILA_URL: 'https://x' })).toThrow(/FILA_TOKEN/);
  });

  it('chave inválida derruba dizendo qual', () => {
    expect(() => profile({ vm: { ...(rawProfile().vm as object), template_id: 'x' } })).toThrow(/vm\.template_id/);
  });

  it('map sem client derruba', () => {
    const claim = rawProfile().claim as Record<string, unknown>;
    expect(() => profile({ claim: { ...claim, map: { id: 'result.jobId' } } })).toThrow(/claim\.map\.client/);
  });

  it('plano do pedido sem allowed_plans derruba (T22)', () => {
    const vm = { ...(rawProfile().vm as object), plan: '{{job.attrs.result.plano}}' };
    expect(() => profile({ vm })).toThrow(/vm\.allowed_plans/);
  });

  it('plano do pedido com allowed_plans é aceito; plano fixo não exige lista', () => {
    const vm = { ...(rawProfile().vm as object), plan: '{{job.attrs.result.plano}}', allowed_plans: ['padrao', 'estendido'] };
    expect(profile({ vm }).vm.allowed_plans).toEqual(['padrao', 'estendido']);
    expect(profile().vm.allowed_plans).toEqual([]);
  });
});

describe('parseProfile — fase ready (ambiente_ok)', () => {
  const ready = { body: { command: 'ambiente_ok', leaseId: '{{job.lease.id}}', eventId: '{{event.id}}' } };

  it('sem os campos novos: fase desligada e marca no caminho padrão', () => {
    const p = profile();
    expect(p.claim.ready_when).toEqual({});
    expect(p.report.ready).toBeUndefined();
    expect(p.vm.ready_marker).toBe('/etc/o4p/ready');
  });

  it('aceita ready_when, report.ready e ready_marker', () => {
    const raw = rawProfile();
    const p = profile({
      claim: { ...(raw.claim as object), ready_when: { 'result.stage': 'vm_clonada' } },
      report: { ...(raw.report as object), ready },
      vm: { ...(raw.vm as object), ready_marker: '/var/lib/o4p/pronto' },
    });
    expect(p.claim.ready_when).toEqual({ 'result.stage': 'vm_clonada' });
    expect(p.report.ready).toMatchObject({ method: 'POST', body: ready.body });
    expect(p.vm.ready_marker).toBe('/var/lib/o4p/pronto');
  });

  it('ready_when sem report.ready derruba', () => {
    const claim = { ...(rawProfile().claim as object), ready_when: { 'result.stage': 'vm_clonada' } };
    expect(() => profile({ claim })).toThrow(/report\.ready/);
  });

  it('ready_marker relativo derruba', () => {
    const vm = { ...(rawProfile().vm as object), ready_marker: 'etc/o4p/ready' };
    expect(() => profile({ vm })).toThrow(/vm\.ready_marker/);
  });
});

describe('parseProfile — robustez', () => {
  it('url inválida diz o formato sem ecoar o valor', () => {
    const http = { ...(rawProfile().http as object), url: 'nao-url' };
    expect(() => profile({ http })).toThrow(/http\.url: formato inválido \(url\)/);
  });
  it('erro de validação não vaza segredo expandido', () => {
    const claim = { ...(rawProfile().claim as object), method: 'Bearer ${env:FILA_TOKEN}' };
    let msg = '';
    try { profile({ claim }); } catch (e) { msg = (e as Error).message; }
    expect(msg).toMatch(/claim\.method/);
    expect(msg).not.toContain('segredo-123');
  });
  it('guest_context com último segmento repetido derruba nomeando a chave', () => {
    expect(() => profile({ guest_context: ['result.orderRef', 'meta.orderRef'] }))
      .toThrow(/guest_context.*orderRef/);
  });

  it('name_pattern inválido vira erro de perfil', () => {
    expect(() => profile({ vm: { ...(rawProfile().vm as object), name_pattern: '(' } }))
      .toThrow(/perfil de fila inválido: vm\.name_pattern: regex inválida/);
  });
  it('variável de ambiente vazia conta como ausente', () => {
    expect(() => parseProfile(rawProfile(), { FILA_URL: 'https://x', FILA_TOKEN: '' })).toThrow(/FILA_TOKEN/);
  });
  it('empty_when sem == é rejeitado', () => {
    const claim = { ...(rawProfile().claim as object), empty_when: 'result' };
    expect(() => profile({ claim })).toThrow(/claim\.empty_when/);
  });
});

describe('loadProfile (SPEC T1/T2)', () => {
  it('arquivo inexistente mostra ENOENT, não "YAML inválido"', () => {
    expect(() => loadProfile('/nao/existe.yaml', env)).toThrow(/ENOENT/);
    expect(() => loadProfile('/nao/existe.yaml', env)).not.toThrow(/YAML inválido/);
  });
  it('YAML quebrado não vaza o texto da fonte', () => {
    const f = tmpFile('token: ghp_SEGREDOXYZ\n  : [quebrado\n');
    let msg = '';
    try { loadProfile(f, env); } catch (e) { msg = (e as Error).message; }
    expect(msg).toMatch(/YAML inválido/);
    expect(msg).not.toContain('ghp_SEGREDOXYZ');
  });
  it('sem arquivo configurado = worker desligado', () => {
    expect(loadProfile(undefined, env)).toBeNull();
  });
  it('enabled false = desligado, mesmo sem as variáveis', () => {
    expect(loadProfile(tmpFile(stringify({ ...rawProfile(), enabled: false })), {})).toBeNull();
  });
  it('arquivo válido = perfil', () => {
    expect(loadProfile(tmpFile(stringify(rawProfile())), env)?.vm.template_id).toBe(998);
  });
  it('arquivo inválido com enabled true derruba', () => {
    expect(() => loadProfile(tmpFile(stringify({ enabled: true })), env)).toThrow(/perfil de fila inválido/);
  });
});
