// Caminhos com pontos e templates {{caminho}} — substituição de texto, SEM avaliar
// código (o perfil é config do operador, mas os valores vêm de uma fila externa).
export type Ctx = Record<string, unknown>;

const WHOLE = /^\{\{\s*([\w.]+)\s*\}\}$/;
const PART = /\{\{\s*([\w.]+)\s*\}\}/g;

export function getPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const key of path.split('.')) {
    if (cur === null || typeof cur !== 'object' || !Object.hasOwn(cur, key)) return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

/** String que é só "{{x}}" mantém o tipo do valor; dentro de texto, vira string. */
function renderString(tpl: string, ctx: Ctx): unknown {
  const whole = WHOLE.exec(tpl);
  if (whole) return getPath(ctx, whole[1]) ?? null;
  return tpl.replace(PART, (_m, p: string) => {
    const v = getPath(ctx, p);
    return v === undefined || v === null ? '' : String(v);
  });
}

export function renderValue(v: unknown, ctx: Ctx): unknown {
  if (typeof v === 'string') return renderString(v, ctx);
  if (Array.isArray(v)) return v.map((x) => renderValue(x, ctx));
  if (v !== null && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, renderValue(x, ctx)]));
  }
  return v;
}

export function renderText(tpl: string, ctx: Ctx): string {
  const r = renderString(tpl, ctx);
  return r === null ? '' : String(r);
}

/** Como renderText, mas cada valor é codificado para URL; valor ausente lança (só o caminho na mensagem). */
export function renderUrl(tpl: string, ctx: Ctx): string {
  return tpl.replace(PART, (_m, p: string) => {
    const v = getPath(ctx, p);
    if (v === undefined || v === null || String(v) === '') throw new Error(`valor ausente na URL: ${p}`);
    const enc = encodeURIComponent(String(v));
    // '.'/'..' viram segmento de navegação mesmo codificados (%2E): o parser de URL os resolve
    if (/^\.+$/.test(enc)) throw new Error(`valor inválido na URL: ${p}`);
    return enc;
  });
}
