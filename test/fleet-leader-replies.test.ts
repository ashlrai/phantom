import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetLeaderReplies } from '../src/cli/fleet-leader-replies.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';

/**
 * `phm fleet leader-replies`: the fleet-CLI spelling of the ranked
 * "what the leader last told Mason" read — the same
 * `readCommsLeaderReplies` projection `phm leader replies`, the
 * isolated fleet server's `fleet_leader_replies` and the native
 * gateway's `ashlr_comms_leader_replies` serve through the one shared
 * `src/core/comms/leader-replies-mcp.ts` adapter, so the surfaces can
 * never disagree. The plan-log path stays server-owned — tests retarget
 * it through the `planLog` dep seam the MCP handlers never pass — and
 * `replies sync`/`--file` stay on `phm leader replies`. Hermetic:
 * PHANTOM_PLAN_LOG/ASHLR_RUNS_DIR are stubbed and journals are fixture
 * files under a mkdtemp root — never the real home, config or runs
 * dir.
 */

const MARK = '**Reply for Mason** (for OUTBOXFALLBACK to copy):';
const pass = (time: string, reply: string) =>
  `## 2026-11-17 ~${time} ET (leader on fake-host)\n- checked the queue\n${MARK} ${reply}\n`;

let dir: string;
let plan: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'fleet-leader-replies-')));
  mkdirSync(join(dir, 'leader'), { recursive: true });
  plan = join(dir, 'leader', 'PLAN-LOG.md');
  vi.stubEnv('PHANTOM_PLAN_LOG', '');
  vi.stubEnv('ASHLR_RUNS_DIR', join(dir, 'unused'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const output = () => vi.spyOn(console, 'log').mockImplementation(() => undefined);
const lastJson = (log: ReturnType<typeof output>): any =>
  JSON.parse(String(log.mock.calls.at(-1)?.[0]));

describe('fleet leader-replies', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('leader-replies')).toEqual({
      module: './fleet-leader-replies.js', exportName: 'cmdFleetLeaderReplies' });
    expect(FLEET_SUBCOMMAND_LOADERS['leader-replies']).toBeTypeOf('function');
  });

  it('prints usage on --help and exits 0', async () => {
    const log = output();
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await cmdFleetLeaderReplies(['--help'])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet leader-replies');
    expect(err).not.toHaveBeenCalled();
  });

  it('serves the merged replies digest and dated entries the MCP read reports', async () => {
    writeFileSync(plan, pass('09:00', '"Queue is moving."') + pass('10:00', '"Main is green."'));
    writeFileSync(join(dir, 'leader', 'MASON-OUTBOX.md'),
      '## 2026-11-17T16:00:00Z\nOutbox only.\n## 2026-11-17T13:00:00Z\nQueue is moving.\n');
    const log = output();
    expect(await cmdFleetLeaderReplies(['--json'], { planLog: plan, now: Date.parse('2026-11-18T00:00:00Z') })).toBe(0);
    const result = lastJson(log);
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      schema: 'leader.replies.v1', version: 1, sourceState: 'healthy' });
    expect(result.generatedAt).toBe('2026-11-18T00:00:00.000Z');
    // The outbox copy dedupes against the plan-log reply on identical text;
    // the outbox-only reply joins the merged digest but never `entries`,
    // which stays the dated plan-log set `replies sync` posts under.
    expect(result.replies.map((r: { text: string; source: string }) => [r.text, r.source])).toEqual([
      ['Outbox only.', 'outbox'],
      ['Main is green.', 'plan-log'],
      ['Queue is moving.', 'plan-log'],
    ]);
    expect(result.entries.map((e: { at: string; text: string }) => [e.at, e.text])).toEqual([
      ['2026-11-17 10:00', 'Main is green.'],
      ['2026-11-17 09:00', 'Queue is moving.'],
    ]);
    expect(result.entries[0].id).toMatch(/^plan-[0-9a-f]{16}$/);
  });

  it('prints the same entry lines `phm leader replies` shows, newest first', async () => {
    writeFileSync(plan, pass('09:00', '"Queue is moving."') + pass('10:00', '"Main is green."'));
    const log = output();
    expect(await cmdFleetLeaderReplies([], { planLog: plan })).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toBe(
      '2026-11-17 10:00  Main is green.\n2026-11-17 09:00  Queue is moving.');
  });

  it('keeps a proven-missing plan log a clean read with its reason', async () => {
    const log = output();
    expect(await cmdFleetLeaderReplies(['--json'], { planLog: plan })).toBe(0);
    const result = lastJson(log);
    expect(result).toMatchObject({ sourceState: 'missing', replies: [], entries: [] });
    expect(result.reason).toContain(`No PLAN-LOG file at ${plan}`);
    // The human read prints the same reason line the comms spelling shows.
    log.mockClear();
    expect(await cmdFleetLeaderReplies([], { planLog: plan })).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('No PLAN-LOG file at');
  });

  it('answers unavailable — never an invented reply list — when the read throws', async () => {
    const log = output();
    expect(await cmdFleetLeaderReplies(['--json'], {
      planLog: plan,
      read: async () => { throw new Error('journal blew up'); },
    })).toBe(1);
    expect(lastJson(log)).toMatchObject({
      schemaVersion: 1, status: 'unavailable', reason: 'leader-replies-unreadable' });
    log.mockClear();
    expect(await cmdFleetLeaderReplies([], {
      planLog: plan,
      read: async () => { throw new Error('journal blew up'); },
    })).toBe(1);
    expect(String(log.mock.calls.at(-1)?.[0])).toBe('unavailable: leader-replies-unreadable');
  });

  it('exits 1 on sourceState unknown — a directory where the plan log belongs', async () => {
    const log = output();
    expect(await cmdFleetLeaderReplies(['--json'], { planLog: join(dir, 'leader') })).toBe(1);
    expect(lastJson(log)).toMatchObject({ sourceState: 'unknown', replies: [], entries: [] });
    expect(lastJson(log).reason).toContain('Could not read the PLAN-LOG');
  });

  it('applies --contains/--since/--before through the shared parser and reports filtered', async () => {
    writeFileSync(plan,
      pass('09:00', '"Queue is moving."') + pass('10:00', '"Main is green."') + pass('11:00', '"Queue is moving again."'));
    const log = output();
    expect(await cmdFleetLeaderReplies(['--json', '--contains', 'queue', '--limit', '1'], { planLog: plan })).toBe(0);
    const result = lastJson(log);
    expect(result.replies.map((r: { text: string }) => r.text)).toEqual(['Queue is moving again.']);
    expect(result.filtered).toEqual({
      replies: { matched: 2, omitted: 1 },
      entries: { matched: 2, omitted: 1 },
    });
    log.mockClear();
    expect(await cmdFleetLeaderReplies(['--json', '--since', '2026-11-17T14:30:00Z'], { planLog: plan })).toBe(0);
    const windowed = lastJson(log);
    // 14:30Z is 10:30 ET — the 10:00 and 11:00 replies' recorded times are
    // inside; the 09:00 reply is not.
    expect(windowed.replies.map((r: { text: string }) => r.text)).toEqual(['Queue is moving again.', 'Main is green.']);
    expect(windowed.filtered.replies).toEqual({ matched: 2, omitted: 0 });
  });

  it('frames the read as one bounded untrusted block under the OWNER THREAD markers', async () => {
    writeFileSync(plan, pass('09:00', '"Queue is moving."'));
    const log = output();
    expect(await cmdFleetLeaderReplies(['--frame', 'claude'], { planLog: plan })).toBe(0);
    const framed = String(log.mock.calls.at(-1)?.[0]);
    expect(framed).toContain('BEGIN UNTRUSTED OWNER THREAD');
    expect(framed).toContain('Queue is moving.');
    expect(framed).toContain('END UNTRUSTED OWNER THREAD');
    // --json carries the same block as `framed` beside the full document.
    expect(await cmdFleetLeaderReplies(['--json', '--frame', 'codex'], { planLog: plan })).toBe(0);
    const result = lastJson(log);
    expect(result.schema).toBe('leader.replies.v1');
    expect(result.framed).toContain('BEGIN UNTRUSTED OWNER THREAD');
  });

  it('rejects malformed argv as usage — never a dropped argument', async () => {
    const log = output();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const argv of [
      ['sync'], ['--file', plan], ['--root', '/tmp'], ['--bogus'],
      ['--limit'], ['--limit', '0'], ['--limit', '201'], ['--limit', '1000'], ['--limit', 'abc'],
      ['--limit', '1', '--limit', '2'],
      ['--contains'], ['--contains', '--json'], ['--contains', '   '], ['--contains', 'x'.repeat(513)],
      ['--since', 'not-a-time'], ['--before'],
      ['--frame'], ['--frame', 'gemini'], ['--frame', 'claude', '--frame', 'codex'],
      ['extra'],
    ]) {
      expect(await cmdFleetLeaderReplies(argv, { planLog: plan })).toBe(2);
    }
    // --json answers the standard read-only refusal envelope on stdout.
    expect(await cmdFleetLeaderReplies(['--bogus', '--json'], { planLog: plan })).toBe(2);
    expect(lastJson(log)).toMatchObject({
      schemaVersion: 1, command: 'leader-replies', readOnly: true,
      error: { code: 'usage' } });
  });
});
