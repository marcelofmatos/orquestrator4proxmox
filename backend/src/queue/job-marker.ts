// Bloco nas Notes da VM que diz de qual job ela nasceu (idempotência, SPEC R4a/R5).
const BLOCK = /<!-- o4p-job\n([\s\S]*?)-->/;
const clean = (v: string) => v.replace(/[\r\n]/g, ' ').replace(/-->/g, '');

export function buildJobMarker(id: string, extra: Record<string, string> = {}): string {
  const lines = [`id=${clean(id)}`, ...Object.entries(extra).map(([k, v]) => `${clean(k)}=${clean(v)}`)];
  return `<!-- o4p-job\n${lines.join('\n')}\n-->`;
}

export function readJobMarkerId(description: unknown): string | undefined {
  if (typeof description !== 'string') return undefined;
  const m = BLOCK.exec(description);
  return m?.[1].split('\n').find((l) => l.startsWith('id='))?.slice(3);
}
