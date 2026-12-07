import { describe, it, expect } from 'vitest';
import { getPath, renderValue, renderText, renderUrl } from '../src/queue/template.js';

describe('getPath', () => {
  it('lê caminho com pontos', () => expect(getPath({ a: { b: 1 } }, 'a.b')).toBe(1));
  it('caminho ausente = undefined', () => expect(getPath({ a: null }, 'a.b')).toBeUndefined());
  it('não lê propriedades herdadas', () => expect(getPath({}, 'constructor')).toBeUndefined());
});

describe('renderValue', () => {
  const ctx = { job: { id: 'j1', n: 7, ok: false, nada: null }, vm: { id: 105 } };
  it('valor só com template mantém o tipo', () => {
    expect(renderValue({ a: '{{vm.id}}', b: '{{job.ok}}', c: '{{job.nada}}', d: '{{job.falta}}' }, ctx))
      .toEqual({ a: 105, b: false, c: null, d: null });
  });
  it('template dentro de texto vira string', () => {
    expect(renderValue('vm-{{vm.id}}-{{job.falta}}', ctx)).toBe('vm-105-');
  });
  it('percorre arrays e objetos aninhados', () => {
    expect(renderValue({ l: ['{{job.id}}', { x: '{{job.n}}' }] }, ctx)).toEqual({ l: ['j1', { x: 7 }] });
  });
  it('não avalia expressões', () => {
    expect(renderValue('{{job.id + 1}}', ctx)).toBe('{{job.id + 1}}');
  });
});

describe('valores da fila ficam literais', () => {
  it('{{x}} e $& dentro do valor não são reinterpretados', () => {
    const ctx = { job: { a: '{{x}}', b: '$&' }, x: 'NO' };
    expect(renderText('{{job.a}}|{{job.b}}', ctx)).toBe('{{x}}|$&');
    expect(renderValue({ k: 'p-{{job.a}}-{{job.b}}' }, ctx)).toEqual({ k: 'p-{{x}}-$&' });
  });
  it('getPath não lê __proto__', () => expect(getPath({}, '__proto__')).toBeUndefined());
});

describe('renderText', () => {
  it('sempre devolve string', () => expect(renderText('{{vm.id}}', { vm: { id: 5 } })).toBe('5'));
  it('valor ausente vira vazio', () => expect(renderText('{{x}}', {})).toBe(''));
});

describe('renderUrl', () => {
  it('codifica valores substituídos', () =>
    expect(renderUrl('https://x/{{a}}/f', { a: '../admin?x=1#' })).toBe('https://x/..%2Fadmin%3Fx%3D1%23/f'));
  it('valor ausente ou vazio lança só com o caminho', () => {
    expect(() => renderUrl('https://x/{{job.id}}', {})).toThrow('valor ausente na URL: job.id');
    expect(() => renderUrl('https://x/{{a}}', { a: '' })).toThrow('valor ausente na URL: a');
  });
  it('rejeita valor só de pontos (segmento . ou .. sobreviveria até com %2E)', () => {
    expect(() => renderUrl('https://f.x/a/{{j}}', { j: '..' })).toThrow('valor inválido na URL: j');
    expect(() => renderUrl('https://f.x/a/{{j}}', { j: '.' })).toThrow('valor inválido na URL: j');
    expect(renderUrl('https://f.x/a/{{j}}', { j: 'a..b' })).toBe('https://f.x/a/a..b');
  });
});
