/** `phm fleet bus-hops --frame <cli>` carries the bounded hop audit — the
 * newest validated cross-agent send attempts with agent-authored message
 * ids and from/to routing labels — as one bounded block under its own
 * UNTRUSTED AGENT BUS HOPS markers, `--json` carrying it as `framed`
 * beside the full report. A hop label is printable routing data, never an
 * authenticated identity or proof of delivery; fixtures are plainly fake
 * and no token may appear in output. */
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendBusHop } from '../src/core/fleet/bus-hoplog.js';
import { cmdFleetBusHops } from '../src/cli/fleet-bus-hops.js';
import { BUS_HOPS_FRAME_BEGIN, BUS_HOPS_FRAME_END } from '../src/core/agents/bus-cli-adapters.js';

let root: string, hopFile: string;

const hop = (id: string, from: string, to: string, extra: Record<string, unknown> = {}) =>
  ({ id, from, to, inputTokens: null, outputTokens: null, ...extra });

function post(value: Parameters<typeof appendBusHop>[0]): void {
  expect(appendBusHop(value, hopFile)).toBe(true);
}

async function run(args: string[]) {
  const out: string[] = [], err: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((text?: unknown) => { out.push(String(text)); });
  const errSpy = vi.spyOn(console, 'error').mockImplementation((text?: unknown) => { err.push(String(text)); });
  try {
    const code = await cmdFleetBusHops(args);
    return { code, out, err };
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fleet-bus-hops-frame-'));
  mkdirSync(join(root, 'bus'), { mode: 0o700 });
  hopFile = join(root, 'bus', 'hops.jsonl');
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe('phm fleet bus-hops --frame', () => {
  it('prints the hop audit as one bounded block under the BUS HOPS markers', async () => {
    post(hop('hop-a', 'codex-cmp', 'RQ-EVENTD', { inputTokens: 3, outputTokens: 4 }));
    post(hop('hop-b', 'claude', 'group:eng:deploy'));
    const result = await run(['--root', root, '--frame', 'claude']);
    expect(result.code).toBe(0);
    expect(result.out).toHaveLength(1);
    const frame = result.out[0]!;
    expect(frame.startsWith(BUS_HOPS_FRAME_BEGIN)).toBe(true);
    expect(frame.endsWith(BUS_HOPS_FRAME_END)).toBe(true);
    expect(frame).toContain('"id": "hop-b"');
    expect(frame).toContain('"from": "claude"');
    expect(frame).toContain('"to": "group:eng:deploy"');
    expect(frame).toContain('"inputTokens": null');
    expect(frame).toContain('"sourceState": "ok"');
    expect(frame).toContain('"matched": 2');
    expect(frame).toContain('"returnedHops": 2');
  });

  it('carries the block as framed beside the full report under --json', async () => {
    post(hop('hop-a', 'codex-cmp', 'RQ-EVENTD', { inputTokens: 3 }));
    const result = await run(['--root', root, '--json', '--frame', 'grok']);
    expect(result.code).toBe(0);
    const report = JSON.parse(result.out[0]!) as { hops: unknown[]; framed: string };
    expect(report.hops).toHaveLength(1);
    expect(report.framed.startsWith(BUS_HOPS_FRAME_BEGIN)).toBe(true);
    expect(report.framed).toContain('"id": "hop-a"');
    expect(report.framed).toContain('"matched": 1');
    expect(report.framed.endsWith(BUS_HOPS_FRAME_END)).toBe(true);
  });

  it('accepts --frame=<cli> and honors the shared filters inside the block', async () => {
    post(hop('hop-a', 'codex-cmp', 'RQ-EVENTD'));
    post(hop('hop-b', 'claude', 'RQ-EVENTD'));
    const result = await run(['--root', root, '--from', 'claude', '--frame=devin']);
    expect(result.code).toBe(0);
    const frame = result.out[0]!;
    expect(frame.startsWith(BUS_HOPS_FRAME_BEGIN)).toBe(true);
    expect(frame).toContain('"id": "hop-b"');
    expect(frame).not.toContain('hop-a');
    expect(frame).toContain('"matched": 1');
  });

  it('frames the honest missing state rather than inventing rows', async () => {
    const result = await run(['--root', root, '--frame', 'cursor']);
    expect(result.code).toBe(0);
    const frame = result.out[0]!;
    expect(frame.startsWith(BUS_HOPS_FRAME_BEGIN)).toBe(true);
    expect(frame).toContain('"sourceState": "missing"');
    expect(frame).toContain('"hops": null');
    expect(frame.endsWith(BUS_HOPS_FRAME_END)).toBe(true);
  });

  it('frames the unreadable state and keeps the nonzero exit', async () => {
    post(hop('hop-1', 'a', 'b'));
    if (process.platform === 'win32') return;
    chmodSync(hopFile, 0o644);
    const result = await run(['--root', root, '--frame', 'claude']);
    expect(result.code).toBe(1);
    const frame = result.out[0]!;
    expect(frame.startsWith(BUS_HOPS_FRAME_BEGIN)).toBe(true);
    expect(frame).toContain('"sourceState": "unreadable"');
    expect(frame.endsWith(BUS_HOPS_FRAME_END)).toBe(true);
  });

  it('rejects a missing, flag-looking, empty, unknown or repeated --frame value', async () => {
    post(hop('hop-a', 'a', 'b'));
    for (const bad of [
      ['--root', root, '--frame'],
      ['--root', root, '--frame', '--json'],
      ['--root', root, '--frame='],
      ['--root', root, '--frame', 'bogus'],
      ['--root', root, '--frame', 'claude', '--frame', 'codex'],
      ['--root', root, '--frame', 'claude', '--frame=codex'],
    ]) {
      const result = await run(bad);
      expect(result.code, JSON.stringify(bad)).toBe(2);
      expect(result.out).toHaveLength(0);
    }
  });
});
