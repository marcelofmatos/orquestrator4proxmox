import { describe, it, expect } from 'vitest';
import { buildJobMarker, readJobMarkerId } from '../src/queue/job-marker.js';

describe('job marker', () => {
  it('ida e volta do id', () => {
    const notes = `# VM\n${buildJobMarker('job-1', { orderRef: 'ped-9' })}\n`;
    expect(notes).toContain('orderRef=ped-9');
    expect(readJobMarkerId(notes)).toBe('job-1');
  });
  it('sem bloco ou sem description = undefined', () => {
    expect(readJobMarkerId('# só texto')).toBeUndefined();
    expect(readJobMarkerId(undefined)).toBeUndefined();
  });
  it('valores não quebram o bloco', () => {
    const notes = buildJobMarker('a\nb-->c', { x: 'y\n-->' });
    expect(notes.match(/-->/g)).toHaveLength(1);
    expect(readJobMarkerId(notes)).toBe('a\nb-->c');
  });
  it.each(['job-1--->->', 'a\nb-->c', 'x\nid=forjado'])('ida e volta exata: %j', (x) => {
    const m = buildJobMarker(x, { k: x });
    expect(readJobMarkerId(m)).toBe(x);
    expect(m.match(/-->/g)).toHaveLength(1);
    expect(m.split('\n').filter((l) => l.startsWith('id='))).toHaveLength(1);
  });
});
