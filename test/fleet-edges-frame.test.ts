/** `phm fleet edges --frame <cli>` and its `ashlr agents edges` alias carry
 * the `fleet.edges.v1` agent-to-agent link read — per-link routing
 * addresses and message counts, never bodies — as one bounded block under
 * BEGIN/END UNTRUSTED AGENT BUS EDGES markers, `--json` carrying it as
 * `framed` beside the full report on both surfaces. Routing labels are
 * agent-authored data, never authenticated identities; fixtures are
 * plainly fake and no body text may appear in output. */
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import { cmdFleetEdges } from '../src/cli/fleet-edges.js';
import { runAgentsCli } from '../src/cli/agents-bus-contract.js';
import { FLEET_EDGES_FRAME_BEGIN, FLEET_EDGES_FRAME_END } from '../src/core/agents/bus-cli-adapters.js';

let root: string;

const post = (id: string, from: string, to: string, at = Date.now()) => appendBusInbox(
  { id, from, to, priority: 'P2', ttl: 9_000_000, body: { text: 'private body' },
    channel: 'bus', channel_ref: id, sender: { agent_id: from, vendor: 'openai', human: false, team: true }, external: false },
  { root, now: () => at });

async function runFleet(args: string[]) {
  const out: string[] = [], err: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((text?: unknown) => { out.push(String(text)); });
  const errSpy = vi.spyOn(console, 'error').mockImplementation((text?: unknown) => { err.push(String(text)); });
  try {
    const code = await cmdFleetEdges(args);
    return { code, out, err };
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
  }
}

async function runAgents(args: string[]) {
  const out: string[] = [], err: string[] = [];
  const code = await runAgentsCli(['edges', '--root', root, ...args],
    line => out.push(line), line => err.push(line));
  return { code, out, err };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fleet-edges-frame-'));
});
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

describe('phm fleet edges --frame', () => {
  it('prints the link read as one bounded block under the AGENT BUS EDGES markers', async () => {
    expect(post('m1', 'agent:atlas', 'agent:nova').status).toBe('posted');
    expect(post('m2', 'agent:atlas', 'agent:nova').status).toBe('posted');
    expect(post('m3', 'agent:bob', 'group:eng:deploy').status).toBe('posted');
    const result = await runFleet(['--root', root, '--frame', 'claude']);
    expect(result.code).toBe(0);
    expect(result.out).toHaveLength(1);
    const frame = result.out[0]!;
    expect(frame.startsWith(FLEET_EDGES_FRAME_BEGIN)).toBe(true);
    expect(frame.endsWith(FLEET_EDGES_FRAME_END)).toBe(true);
    expect(frame).toContain('agent:atlas → agent:nova: 2');
    expect(frame).toContain('agent:bob → group:eng:deploy: 1');
    expect(frame).not.toContain('private body');
  });

  it('carries the block as framed beside the full report under --json', async () => {
    expect(post('m1', 'a', 'b').status).toBe('posted');
    const result = await runFleet(['--root', root, '--json', '--frame', 'grok']);
    expect(result.code).toBe(0);
    const report = JSON.parse(result.out[0]!) as { schema: string; edges: unknown[]; framed: string };
    expect(report.schema).toBe('fleet.edges.v1');
    expect(report.edges).toHaveLength(1);
    expect(report.framed.startsWith(FLEET_EDGES_FRAME_BEGIN)).toBe(true);
    expect(report.framed).toContain('a → b: 1');
    expect(report.framed.endsWith(FLEET_EDGES_FRAME_END)).toBe(true);
  });

  it('honors the shared filters inside the block', async () => {
    expect(post('m1', 'a', 'b').status).toBe('posted');
    expect(post('m2', 'c', 'd').status).toBe('posted');
    const result = await runFleet(['--root', root, '--from', 'a', '--frame', 'devin']);
    expect(result.code).toBe(0);
    const frame = result.out[0]!;
    expect(frame).toContain('a → b: 1');
    expect(frame).not.toContain('c → d');
  });

  it('frames the honest empty and unknown states rather than inventing links', async () => {
    // A verified-empty store (missing bus-inbox) frames its own verdict.
    const missing = await runFleet(['--root', root, '--frame', 'cursor']);
    expect(missing.code).toBe(0);
    expect(missing.out[0]).toContain('Agent message links unknown.');
    expect(missing.out[0]!.startsWith(FLEET_EDGES_FRAME_BEGIN)).toBe(true);
    // An available store holding only non-edge traffic (a leaders-addressed
    // post never projects) frames the honest empty note.
    expect(post('beat', 'a', 'leaders').status).toBe('posted');
    const empty = await runFleet(['--root', root, '--frame', 'cursor']);
    expect(empty.code).toBe(0);
    expect(empty.out[0]).toContain('No live agent messages.');
  });

  it('frames the unavailable state and keeps the nonzero exit', async () => {
    expect(post('m1', 'a', 'b').status).toBe('posted');
    if (process.platform === 'win32') return;
    chmodSync(join(root, 'bus-inbox', 'messages.json'), 0o644);
    const result = await runFleet(['--root', root, '--frame', 'claude']);
    expect(result.code).toBe(1);
    const frame = result.out[0]!;
    expect(frame.startsWith(FLEET_EDGES_FRAME_BEGIN)).toBe(true);
    expect(frame).toContain('Agent message links unknown.');
    expect(frame.endsWith(FLEET_EDGES_FRAME_END)).toBe(true);
  });

  it('notes damaged bus records inside the block', async () => {
    expect(post('m1', 'a', 'b').status).toBe('posted');
    const { readFileSync, writeFileSync } = await import('node:fs');
    const file = join(root, 'bus-inbox', 'messages.json');
    const snapshot = JSON.parse(readFileSync(file, 'utf8')) as { rows: unknown[] };
    snapshot.rows.push({ cursor: 'x', receivedAt: Date.now(), envelope: { id: 'broken' } });
    writeFileSync(file, JSON.stringify(snapshot), { mode: 0o600 });
    const result = await runFleet(['--root', root, '--frame', 'claude']);
    expect(result.code).toBe(0);
    expect(result.out[0]).toContain('Skipped 1 damaged bus record.');
    expect(result.out[0]).toContain('a → b: 1');
  });

  it('rejects a missing, flag-looking, empty, unknown, repeated or equals-form --frame value', async () => {
    expect(post('m1', 'a', 'b').status).toBe('posted');
    for (const bad of [
      ['--root', root, '--frame'],
      ['--root', root, '--frame', '--json'],
      ['--root', root, '--frame=claude'],
      ['--root', root, '--frame', 'bogus'],
      ['--root', root, '--frame', 'claude', '--frame', 'codex'],
    ]) {
      const result = await runFleet(bad);
      expect(result.code, JSON.stringify(bad)).toBe(2);
      expect(result.out).toHaveLength(0);
    }
  });
});

describe('ashlr agents edges --frame', () => {
  it('prints the same bounded block the fleet read frames', async () => {
    expect(post('m1', 'agent:atlas', 'agent:nova').status).toBe('posted');
    const result = await runAgents(['--frame', 'claude']);
    expect(result.code).toBe(0);
    expect(result.out).toHaveLength(1);
    const frame = result.out[0]!;
    expect(frame.startsWith(FLEET_EDGES_FRAME_BEGIN)).toBe(true);
    expect(frame).toContain('agent:atlas → agent:nova: 1');
    expect(frame.endsWith(FLEET_EDGES_FRAME_END)).toBe(true);
    expect(frame).not.toContain('private body');
  });

  it('carries the block as framed beside the full report under --json', async () => {
    expect(post('m1', 'a', 'b').status).toBe('posted');
    const result = await runAgents(['--json', '--frame', 'devin']);
    expect(result.code).toBe(0);
    const report = JSON.parse(result.out[0]!) as { schema: string; framed: string };
    expect(report.schema).toBe('fleet.edges.v1');
    expect(report.framed.startsWith(FLEET_EDGES_FRAME_BEGIN)).toBe(true);
    expect(report.framed).toContain('a → b: 1');
    expect(report.framed.endsWith(FLEET_EDGES_FRAME_END)).toBe(true);
  });

  it('keeps the framed block identical to the fleet read for the same store', async () => {
    expect(post('m1', 'a', 'b').status).toBe('posted');
    expect(post('m2', 'c', 'd').status).toBe('posted');
    const fleet = await runFleet(['--root', root, '--frame', 'cursor']);
    const agents = await runAgents(['--frame', 'cursor']);
    expect(agents.out[0]).toBe(fleet.out[0]);
  });

  it('refuses --frame on the other dispatcher verbs and malformed frame values', async () => {
    expect(post('m1', 'a', 'b').status).toBe('posted');
    // --frame= spelling stays a usage error on this surface exactly as it
    // does on phm fleet edges — the two reads share one argv table.
    for (const bad of [
      ['edges', '--frame=claude'],
      ['edges', '--frame', 'bogus'],
      ['edges', '--frame', 'claude', '--frame', 'codex'],
      ['mesh', 'status', '--frame', 'bogus'],
      ['bus', 'contract', '--frame', 'claude'],
    ]) {
      const out: string[] = [], err: string[] = [];
      const code = await runAgentsCli([...bad, '--root', root], line => out.push(line), line => err.push(line));
      expect(code, JSON.stringify(bad)).toBe(2);
    }
  });
});
