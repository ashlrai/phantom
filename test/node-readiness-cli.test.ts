import { describe, expect, it } from 'vitest';

import { cmdNodeReadiness, formatNodeReadinessText } from '../src/cli/node-readiness.js';
import { cmdNode } from '../src/cli/node.js';
import { buildNodeReadiness, type NodeReadinessSnapshot } from '../src/core/resources/node-readiness.js';

function snap(over: Partial<Parameters<typeof buildNodeReadiness>[0]> = {}): NodeReadinessSnapshot {
  return buildNodeReadiness({ nodeId: 'mbp', now: new Date('2026-12-17T19:00:00Z'), cliChecks: [], ...over });
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, log: (l: string) => out.push(l), error: (l: string) => err.push(l) };
}

describe('phm node readiness', () => {
  it('--json prints a read-only envelope with the snapshot and never writes', async () => {
    const c = capture();
    let writes = 0;
    const s = snap();
    const code = await cmdNodeReadiness(['--json'], { collect: async () => s, write: () => { writes++; return '/x'; }, ...c });
    const body = JSON.parse(c.out.join('')) as { command: string; readOnly: boolean; readiness: NodeReadinessSnapshot; written?: unknown };
    expect(body.command).toBe('node readiness');
    expect(body.readOnly).toBe(true);
    expect(body.readiness.schema).toBe('phantom.node-readiness');
    expect(body).not.toHaveProperty('written');
    expect(writes).toBe(0);
    expect(code).toBe(s.status === 'blocked' ? 1 : 0);
  });

  it('--write persists the snapshot and reports the path', async () => {
    const c = capture();
    const seen: NodeReadinessSnapshot[] = [];
    const s = snap();
    await cmdNodeReadiness(['--write', '--json'], { collect: async () => s, write: (x) => { seen.push(x); return '/tmp/readiness.json'; }, ...c });
    const body = JSON.parse(c.out.join('')) as { readOnly: boolean; written: string };
    expect(seen).toEqual([s]);
    expect(body.readOnly).toBe(false);
    expect(body.written).toBe('/tmp/readiness.json');
  });

  it('a failed write exits 1', async () => {
    const c = capture();
    const code = await cmdNodeReadiness(['--write'], { collect: async () => snap(), write: () => null, ...c });
    expect(code).toBe(1);
    expect(c.out.join('\n')).toContain('Could not write');
  });

  it('rejects unknown flags with exit 2 and a usage envelope', async () => {
    const c = capture();
    const code = await cmdNodeReadiness(['--bogus', '--json'], { collect: async () => snap(), write: () => null, ...c });
    expect(code).toBe(2);
    const body = JSON.parse(c.out.join('')) as { error: { code: string } };
    expect(body.error.code).toBe('usage');
  });

  it('text output names status, capacity and blockers, and highlights stalled lanes only', () => {
    const s = { ...snap(), laneTriage: [
      { id: 'codex', state: 'guardrail-stall' as const, path: 'heuristic' },
      { id: 'claude', state: 'healthy' as const, path: 'heuristic' },
    ] };
    const text = formatNodeReadinessText(s);
    expect(text).toMatch(/^Node readiness: (READY|DEGRADED|BLOCKED)/);
    expect(text).toContain('Capacity:');
    expect(text).toContain('Lane codex: guardrail-stall');
    expect(text).not.toContain('Lane claude');
  });

  it('phm node readiness --help prints the scoped usage', async () => {
    const lines: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => { lines.push(a.join(' ')); };
    try {
      expect(await cmdNode(['readiness', '--help'])).toBe(0);
    } finally { console.log = orig; }
    expect(lines.join('\n')).toContain('phm node readiness [--json] [--write]');
  });
});
