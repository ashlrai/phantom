/**
 * `ashlr fleet leader-network` — the fleet spelling of
 * `phm comms leader-network`, the filtered read of the leader network's
 * durable route/digest ledger (`<runs>/leader/network-state.json`). Both
 * spellings run the one `runCommsLeaderNetworkCli` parse-and-render over
 * the same `readCommsLeaderNetwork` projection the `fleet_leader_network`
 * and `ashlr_comms_leader_network` MCP tools serve, so the surfaces can
 * never disagree: same flags, same filters, same JSON result, same
 * --frame block, same exit codes (0 read, 1 an unreadable or unsafe state
 * file, 2 usage).
 *
 * Invariants:
 *   - registered under the fleet naming convention
 *   - --help/-h anywhere prints usage on stdout and exits 0
 *   - requests and away-digest receipts list newest-first with their
 *     delivery legs and reply outcome; filters narrow honestly and
 *     matched/omitted report the true filtered totals
 *   - an unreadable or unsafe state file is unavailable — never an
 *     invented empty or complete ledger
 *   - a verified-absent state file is the honest empty read
 *   - the JSON result and human lines are byte-identical to the comms
 *     spelling's for the same ledger
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { cmdCommsLeaderNetwork } from '../src/cli/comms-leader-network.js';
import { cmdFleetLeaderNetwork } from '../src/cli/fleet-leader-network.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import { LEADER_NETWORK_FRAME_BEGIN, LEADER_NETWORK_FRAME_END } from '../src/core/agents/bus-cli-adapters.js';
import type { CommsLeaderNetworkResult } from '../src/core/comms/leader-network-mcp.js';

// Fixture times sit relative to the real clock: --since/--before resolve
// against Date.now() at read time, so a fixed calendar date would fall
// outside every relative window.
const NOW = Date.now();
const KEY_A = 'a'.repeat(64);
const KEY_B = 'b'.repeat(64);
const KEY_C = 'c'.repeat(64);
/** The read emits route/digest keys as `sha256:`-prefixed digests. */
const sha = (key: string) => `sha256:${key}`;

let runsDir: string;
let prevRunsDir: string | undefined;

beforeEach(() => {
  prevRunsDir = process.env.ASHLR_RUNS_DIR;
  runsDir = mkdtempSync(join(tmpdir(), 'fleet-leader-network-'));
  process.env.ASHLR_RUNS_DIR = runsDir;
});

afterEach(() => {
  vi.restoreAllMocks();
  if (prevRunsDir === undefined) delete process.env.ASHLR_RUNS_DIR;
  else process.env.ASHLR_RUNS_DIR = prevRunsDir;
  rmSync(runsDir, { recursive: true, force: true });
});

const leaderDir = (): string => join(runsDir, 'leader');
const stateFile = (): string => join(leaderDir(), 'network-state.json');
function writeState(state: unknown): void {
  mkdirSync(leaderDir(), { recursive: true, mode: 0o700 });
  writeFileSync(stateFile(), typeof state === 'string' ? state : JSON.stringify(state), { mode: 0o600 });
}

/** A route shaped like the writer's own record — recipient id, channel ref
 * and fingerprint are writer-private and must never surface in a row. */
const route = (over: Record<string, unknown> = {}) => ({
  channel: 'telegram',
  recipient: '+15550001111',
  channelRef: 'private-channel-ref-123',
  receivedAt: NOW - 3_600_000,
  inbox: true,
  bus: true,
  fingerprint: 'f'.repeat(64),
  message: {
    id: 'env-1', from: 'mason', to: 'leader', channel: 'telegram',
    channel_ref: 'private-channel-ref-123', priority: 'P0', ttl: 86_400_000,
    body: { kind: 'message', text: 'fake owner request' },
  },
  ...over,
});
const digestReceipt = (over: Record<string, unknown> = {}) => ({
  at: NOW - 7_200_000, sent: false, attempted: true,
  envelope: {
    id: 'env-digest', from: 'leader', to: 'mason', channel: 'telegram', priority: 'P2', ttl: 86_400_000,
    body: { kind: 'leader-away-digest', day: '2026-11-06', text: 'fake digest' },
  },
  ...over,
});
const state = (routes: Record<string, unknown>, digests: Record<string, unknown> = {}) => ({
  version: 1, startedAt: NOW - 86_400_000, lastMasonAt: null,
  inboxRetryCursor: 0, routes, digests,
});

/** A populated ledger: two requests on telegram/leader (one citing a job,
 * one already replied) and one on slack/an-agent, plus one away digest. */
function populated(): void {
  writeState(state({
    [KEY_A]: route({
      message: {
        id: 'env-1', from: 'mason', to: 'leader', channel: 'telegram',
        body: { kind: 'work.post', jobId: 'RQ-LEADER-9', text: 'Deploy the fix please' },
      },
    }),
    [KEY_B]: route({
      receivedAt: NOW - 1_800_000, channel: 'slack', inbox: false, bus: true,
      message: {
        id: 'env-2', from: 'mason', to: 'worker-7', channel: 'slack',
        body: { kind: 'message', text: 'status update' },
      },
      reply: { text: 'fake reply', fingerprint: 'e'.repeat(64), at: NOW - 900_000, recorded: true, published: true, delivered: true, attempted: true },
    }),
  }, {
    [KEY_C]: digestReceipt(),
  }));
}

async function run(args: string[], deps: Parameters<typeof cmdFleetLeaderNetwork>[1] = {}): Promise<{ code: number; out: string[]; err: string[] }> {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});
  const code = await cmdFleetLeaderNetwork(args, deps);
  return { code, out: log.mock.calls.map((c) => String(c[0])), err: err.mock.calls.map((c) => String(c[0])) };
}

async function runJson(args: string[]): Promise<{ code: number; body: any }> {
  const { code, out } = await run([...args, '--json']);
  return { code, body: JSON.parse(out.at(-1)!) };
}

/** Run the comms spelling capturing exactly its own stdout lines — the
 * parity oracle the fleet read must match byte for byte. */
async function runComms(args: string[]): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(String(a[0])); });
  const code = await cmdCommsLeaderNetwork(args);
  spy.mockRestore();
  return { code, lines };
}

describe('fleet leader-network', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('leader-network')).toEqual({
      module: './fleet-leader-network.js', exportName: 'cmdFleetLeaderNetwork' });
  });

  it('prints fleet usage for --help/-h anywhere and exits 0', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdFleetLeaderNetwork(['--help'])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet leader-network');
    log.mockClear();
    // --help anywhere is the fleet pre-scan — mixed with real flags it still
    // prints usage rather than a parse error.
    expect(await cmdFleetLeaderNetwork(['--channel', 'telegram', '--json', '-h'])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet leader-network');
  });

  it('lists every recorded route and digest newest-first with delivery legs and reply outcome', async () => {
    populated();
    const { code, body } = await runJson([]);
    expect(code).toBe(0);
    expect(body.sourceState).toBe('ok');
    expect(body.matched).toEqual({ requests: 2, digests: 1 });
    expect(body.omitted).toEqual({ requests: 0, digests: 0 });
    // Newest request first: the slack route (receivedAt NOW-1.8M) precedes
    // the telegram route (NOW-3.6M); keys emit as sha256: digests.
    expect(body.requests.map((r: { requestId: string }) => r.requestId)).toEqual([sha(KEY_B), sha(KEY_A)]);
    expect(body.requests[0].channel).toBe('slack');
    expect(body.requests[0].to).toBe('worker-7');
    expect(body.requests[0].reply.delivered).toBe(true);
    expect(body.requests[1].jobIds).toEqual(['RQ-LEADER-9']);
    expect(body.requests[1].text).toBe('Deploy the fix please');
    expect(body.digests.map((d: { key: string }) => d.key)).toEqual([sha(KEY_C)]);
    // Writer-private fields never surface.
    expect(JSON.stringify(body)).not.toContain('private-channel-ref-123');
    expect(JSON.stringify(body)).not.toContain('+15550001111');
  });

  it('applies the identical filter grammar — exact matches, the window, the needle and the page cap', async () => {
    populated();
    expect((await runJson(['--channel', 'slack'])).body.matched).toEqual({ requests: 1, digests: 0 });
    expect((await runJson(['--to', 'leader'])).body.matched.requests).toBe(1);
    expect((await runJson(['--job', 'RQ-LEADER-9'])).body.requests[0].requestId).toBe(sha(KEY_A));
    expect((await runJson(['--contains', 'DEPLOY   THE'])).body.matched.requests).toBe(1);
    // --since/--before resolve against the real clock, so the window edges
    // sit well clear of the fixture rows' offsets from `now`.
    expect((await runJson(['--since', '2h'])).body.matched.requests).toBe(2);
    expect((await runJson(['--since', '45m'])).body.matched.requests).toBe(1);
    expect((await runJson(['--before', new Date(NOW - 2_000_000).toISOString()])).body.matched.requests).toBe(1);
    const capped = await runJson(['--limit', '1']);
    expect(capped.body.matched.requests).toBe(2);
    expect(capped.body.omitted.requests).toBe(1);
    expect(capped.body.requests).toHaveLength(1);
  });

  it('emits the identical JSON result and human lines as the comms spelling for the same ledger', async () => {
    populated();
    for (const args of [[], ['--channel', 'slack'], ['--contains', 'status'], ['--limit', '1'], ['--job', 'RQ-LEADER-9']]) {
      const fleetJson = await run([...args, '--json']);
      const commsJson = await runComms([...args, '--json']);
      expect(fleetJson.code).toBe(commsJson.code);
      // generatedAt stamps each read's own clock — normalize it away; every
      // other field must be identical across the two spellings.
      const fleetBody = JSON.parse(fleetJson.out.at(-1)!);
      const commsBody = JSON.parse(commsJson.lines.at(-1)!);
      fleetBody.generatedAt = null; commsBody.generatedAt = null;
      expect(fleetBody).toEqual(commsBody);
      const fleetText = await run(args);
      const commsText = await runComms(args);
      expect(fleetText.code).toBe(commsText.code);
      expect(fleetText.out).toEqual(commsText.lines);
    }
  });

  it('prints the route and digest rows in the human view', async () => {
    populated();
    const { code, out } = await run([]);
    expect(code).toBe(0);
    const text = out.join('\n');
    expect(text).toContain('telegram -> leader');
    expect(text).toContain('inbox bus  unanswered  jobs:RQ-LEADER-9');
    expect(text).toContain('slack -> worker-7');
    expect(text).toContain('no-inbox bus  replied');
    expect(text).toContain('digest telegram 2026-11-06  unconfirmed');
  });

  it('frames the same rows under the UNTRUSTED LEADER NETWORK markers', async () => {
    populated();
    const { code, out } = await run(['--frame', 'claude']);
    expect(code).toBe(0);
    const framed = out.at(-1)!;
    expect(framed).toContain(LEADER_NETWORK_FRAME_BEGIN);
    expect(framed).toContain(LEADER_NETWORK_FRAME_END);
    // The frame carries the scrubbed request text the plain audit list omits.
    expect(framed).toContain('Deploy the fix please');
    expect(framed).toContain('source=ok');
    const { body } = await runJson(['--frame', 'codex']);
    expect(body.framed).toContain(LEADER_NETWORK_FRAME_BEGIN);
  });

  it('reports an unreadable or unsafe state file as unavailable — never an invented ledger', async () => {
    writeState('not-json{');
    const { code, err } = await run([]);
    expect(code).toBe(1);
    expect(err.at(-1)).toContain('unavailable');
    const { code: jsonCode, err: jsonErr } = await run(['--json']);
    expect(jsonCode).toBe(1);
    expect(JSON.parse(jsonErr.at(-1)!)).toEqual({ error: 'leader-network-unavailable' });
    // --frame on an unavailable read is the same error, never a framed
    // invented ledger.
    const { code: frameCode } = await run(['--frame', 'devin']);
    expect(frameCode).toBe(1);
  });

  it('reports a verified-absent state file as the honest empty read', async () => {
    const { code, out } = await run([]);
    expect(code).toBe(0);
    expect(out.at(-1)).toBe('No leader network state recorded yet.');
    const { body } = await runJson([]);
    expect(body.sourceState).toBe('missing');
    expect(body.matched).toEqual({ requests: 0, digests: 0 });
  });

  it('honors the deps read seam for tests', async () => {
    // No fixture state: the real read reports the verified-absent file.
    const { body } = await runJson([]);
    expect(body.sourceState).toBe('missing');
    const canned: CommsLeaderNetworkResult = {
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      generatedAt: new Date(NOW).toISOString(), sourceState: 'ok',
      requests: [], digests: [],
      matched: { requests: 0, digests: 0 }, omitted: { requests: 0, digests: 0 },
    };
    const read = vi.fn((): CommsLeaderNetworkResult => canned);
    const { code: seamCode, out } = await run([], { read });
    expect(seamCode).toBe(0);
    expect(out.at(-1)).toBe('No leader network routes match.');
    expect(read).toHaveBeenCalledOnce();
  });

  it('refuses bad usage with exit 2 — caller roots and paths stay refused', async () => {
    populated();
    for (const args of [
      ['--bogus'],
      ['--channel'],
      ['--channel', 'Bad Channel'],
      ['--to'],
      ['--job', '--json'],
      ['--since', 'not-a-time'],
      ['--before', '--channel'],
      ['--contains'],
      ['--limit', '0'],
      ['--limit', '201'],
      ['--limit', 'abc'],
      ['--frame'],
      ['--frame', 'bogus'],
      ['--frame', '--json'],
      ['positional'],
      ['--root', '/tmp'],
      ['--runs-dir', '/tmp'],
      ['--limit=2'],
    ]) {
      const { code, err } = await run(args);
      expect(code, `args: ${args.join(' ')}`).toBe(2);
      expect(err.length, `args: ${args.join(' ')}`).toBeGreaterThan(0);
    }
  });
});
