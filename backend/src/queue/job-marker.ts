// Bloco nas Notes da VM que diz de qual job ela nasceu (idempotência, SPEC R4a/R5).
const BLOCK = /<!-- o4p-job\n([\s\S]*?)-->/;
// encodeURIComponent: nenhum valor externo consegue produzir '-->' nem quebra de linha
const enc = encodeURIComponent;

export function buildJobMarker(id: string, extra: Record<string, string> = {}): string {
  const lines = [`id=${enc(id)}`, ...Object.entries(extra).map(([k, v]) => `${enc(k)}=${enc(v)}`)];
  return `<!-- o4p-job\n${lines.join('\n')}\n-->`;
}

export function readJobMarkerId(description: unknown): string | undefined {
  if (typeof description !== 'string') return undefined;
  const m = BLOCK.exec(description);
  const line = m?.[1].split('\n').map((l) => l.trim()).find((l) => l.startsWith('id='));
  if (line === undefined) return undefined;
  try { return decodeURIComponent(line.slice(3)); } catch { return undefined; }
}
