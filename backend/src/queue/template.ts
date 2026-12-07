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
  return r === undefined || r === null ? '' : String(r);
}
