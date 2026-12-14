import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';
import { cmdFleetUnfed } from '../src/cli/fleet-unfed.js';
import { currentUnfed, foldClaimOverrides, foldDecisionOutcomes, foldMarketOverrides, foldReroutes, foldRouteRejections, foldUnfedHistory, readyHints, renderUnfed, unfedExitCode } from '../src/core/fleet/unfed-capacity.js';
import { readUnfedReport } from '../src/core/fleet/unfed-read.js';
import { parseReadyMarketRows, promptSizeHint, readyAdmissionKey, readyMarketLine } from '../src/core/fleet/unfed-market.js';

let dir: string;
const saved = process.env.ASHLR_RUNS_DIR;
const savedDiskEnv = {
  DISKGUARD_FREE_GB: process.env.DISKGUARD_FREE_GB,
  DISK_REUSE_ONLY_GB: process.env.DISK_REUSE_ONLY_GB,
};

beforeEach(() => {
  // Canonical root: on macOS tmpdir() sits under /var -> /private/var, and
  // dispatchd's prompts-prefix check compares the RESOLVED prompt path to
  // the LITERAL runs-root prefix — a symlinked root is its own test below.
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'fleet-unfed-')));
  mkdirSync(join(dir, 'queue'));
  mkdirSync(join(dir, 'metrics'));
  process.env.ASHLR_RUNS_DIR = dir;
  delete process.env.DISKGUARD_FREE_GB;
  delete process.env.DISK_REUSE_ONLY_GB;
});
afterEach(() => {
  vi.restoreAllMocks();
  if (saved === undefined) delete process.env.ASHLR_RUNS_DIR;
  else process.env.ASHLR_RUNS_DIR = saved;
  for (const [key, value] of Object.entries(savedDiskEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

const LANES = {
  'codex-cmp': { running: 1, target: 5, effective_target: 4, held: false, queued: 0 },
  'codex-personal': { running: 2, target: 2, held: false, queued: 3 },
  devin: { running: 0, target: 3, held: true, queued: 0 },
  claude: { running: 0, target: 0, held: false, queued: 0 },
};
const row = (job: string, lane: string) => [job, 'phantom', lane, 'work', `/q/prompts/${job}.md`].join('\t');
const READY = [
  row('RQ-A', 'codex-personal'), row('RQ-B', 'codex-personal'), row('RQ-C', 'codex-personal'),
  row('RQ-D', 'codex-cmp'), ['RQ-PARKED', 'phantom', 'PARKED-DEP.codex-personal', 'work', '/q/p.md'].join('\t'),
  '# comment', '',
].join('\n');
const unfedRow = (ts: number, lanes: Record<string, unknown>) =>
  JSON.stringify({ schema: 'work-market.v1', event: 'unfed_capacity', ts, lanes });
const decisionRow = (job: string, ts: number, override: unknown = { from: 'codex-personal', to: 'claude', reason: 'preferred_lane_fallback' }) =>
  JSON.stringify({ schema: 'work-market.v1', event: 'route_decision', job, ts, chosen_lane: 'claude', preferred_lane: 'codex-personal', override });
const rerouteRow = (job: string, ts: number, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    schema: 'work-market.v1', event: 'queue_reroute', job, ts,
    preferred_lane: 'codex-personal', target_lane: 'codex-cmp',
    deadline_at: new Date((ts + 3600) * 1000).toISOString(), running: 1, target: 4,
    reason_codes: ['resource_plan_under_target', 'expiring_included_quota'],
    ...extra,
  });

async function run(args: string[] = ['--json']) {
  const out = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const code = await cmdFleetUnfed(args);
  return { code, lines: out.mock.calls.map(c => String(c[0])), errors: err.mock.calls.length };
}

describe('readyHints', () => {
  it('counts runnable rows by lane hint and skips parked rows, comments and short rows', () => {
    const hints = readyHints(READY + '\nRQ-SHORT\tphantom\tcodex-cmp');
    expect(hints.waiting).toBe(4);
    expect(Object.fromEntries(hints.byLane)).toEqual({ 'codex-personal': 3, 'codex-cmp': 1 });
  });

  it('skips status-first rows the way countReady does', () => {
    const hints = readyHints(READY + '\n' + [
      'READY\tRQ-F\tclaude\twork\tphantom\t/p/f', // status-first, six cells: was counted invalid
      'DONE\tRQ-G\tclaude\twork\tphantom',        // status-first, five cells: was a phantom valid row
      'CLAIMED\tRQ-H\tcodex-cmp\twork\tphantom',  // status-first on a hinted lane
    ].join('\n'));
    expect(hints.waiting).toBe(4);
    expect(hints.invalid).toBe(0);
    expect(Object.fromEntries(hints.byLane)).toEqual({ 'codex-personal': 3, 'codex-cmp': 1 });
  });
});

describe('readyMarketLine', () => {
  it('returns null for status-first rows — they are not dispatcher jobs', () => {
    expect(readyMarketLine('READY\tRQ-F\tclaude\twork\tphantom\t/p/f')).toBeNull();
    expect(readyMarketLine('DONE\tRQ-G\tclaude\twork\tphantom')).toBeNull();
    expect(readyMarketLine('CLAIMED\tRQ-H\tcodex-cmp\twork\tphantom')).toBeNull();
  });
});

describe('promptSizeHint', () => {
  it('reads the size<= bound off the job envelope line, like dispatchd _size_hint', () => {
    expect(promptSizeHint('RQ-A', 'RQ-A (P1, pool=codex-local, size<=40): do the thing')).toBe(40);
    expect(promptSizeHint('RQ-A', 'RQ-A r2 (size<=70, tier=mid): retry envelope')).toBe(70);
    // A declaration on any line start counts, like dispatchd's multiline search.
    expect(promptSizeHint('RQ-A', 'prose first\nRQ-A (P1, size<=33): mid-file envelope\n')).toBe(33);
    expect(promptSizeHint('RQ-A', 'RQ-A (P1): envelope without a size')).toBe(Infinity);
    expect(promptSizeHint('RQ-A', 'RQ-A (P1, pool=x): no size declared')).toBe(Infinity);
    expect(promptSizeHint('RQ-A', 'a prompt with no envelope line at all')).toBe(Infinity);
    expect(promptSizeHint('RQ-A', '')).toBe(Infinity);
    // The envelope must open the line: an inline mention is not a declaration.
    expect(promptSizeHint('RQ-A', 'note: see RQ-A (size<=5): for details')).toBe(Infinity);
    // A different job's envelope never answers for this one.
    expect(promptSizeHint('RQ-A', 'RQ-B (size<=5): other job')).toBe(Infinity);
  });
});

describe('derived per-job market gates', () => {
  const NOW = 1_800_000_000_000;
  const statusWith = (lanes: Record<string, unknown>) => JSON.stringify({ lanes });
  const resourceLive = (row: Record<string, unknown>) => JSON.stringify({
    schema: 'resource-live.v1',
    readings: [{
      id: 'claude-api', verified: true, class: 'metered-included', unit: 'usd',
      observed_at: new Date(NOW - 60_000).toISOString(), stale_after: new Date(NOW + 3_600_000).toISOString(),
      expires_at: new Date(NOW + 3_600_000).toISOString(), used: 1, limit: 100, ...row,
    }],
  });

  it('replays the promo->metered rewrite: an API lane advertising included reads metered with no live promo', () => {
    const lanes = {
      'claude-api': { running: 0, target: 2, held: false },
      claude: { running: 0, target: 2, held: false },
    };
    const report = currentUnfed(statusWith(lanes), row('RQ-A', 'claude') + '\n', {
      slots: JSON.stringify({ 'claude-api': { cost_class: 'included' } }), nowMs: NOW,
    });
    const api = report.resources.find(r => r.lane === 'claude-api')!;
    expect(api.blocked['metered_api_opt_in_required']).toBe(1);
    expect(api.feedable).toBe(0);
  });

  it('keeps an API lane included while resource-live.json shows an active promo window', () => {
    const lanes = {
      'claude-api': { running: 0, target: 2, held: false },
      claude: { running: 0, target: 2, held: false },
    };
    const report = currentUnfed(statusWith(lanes), row('RQ-A', 'claude') + '\n', {
      slots: JSON.stringify({ 'claude-api': { cost_class: 'included' } }),
      resourceLive: resourceLive({}), nowMs: NOW,
    });
    const api = report.resources.find(r => r.lane === 'claude-api')!;
    expect(api.blocked['metered_api_opt_in_required']).toBeUndefined();
    expect(api.feedable).toBe(1);
  });

  it('expires the promo rewrite once the allowance window goes stale', () => {
    const lanes = {
      'claude-api': { running: 0, target: 2, held: false },
      claude: { running: 0, target: 2, held: false },
    };
    const report = currentUnfed(statusWith(lanes), row('RQ-A', 'claude') + '\n', {
      slots: JSON.stringify({ 'claude-api': { cost_class: 'included' } }),
      resourceLive: resourceLive({ observed_at: new Date(NOW - 901_000).toISOString() }),
      nowMs: NOW,
    });
    const api = report.resources.find(r => r.lane === 'claude-api')!;
    expect(api.blocked['metered_api_opt_in_required']).toBe(1);
  });

  it('excludes active claude-recovery children from claude and metered lanes only', () => {
    const lanes = {
      claude: { running: 0, target: 2, held: false },
      'claude-api': { running: 0, target: 2, held: false },
      'codex-personal': { running: 0, target: 2, held: false },
    };
    const report = currentUnfed(statusWith(lanes), row('RQ-CHILD', 'claude') + '\n', {
      slots: '{}',
      claudeRecoveries: JSON.stringify({ 'RQ-PARENT': { job: 'RQ-CHILD', done: false } }),
      nowMs: NOW,
    });
    const byLane = Object.fromEntries(report.resources.map(r => [r.lane, r]));
    // The row hints claude, so its code lands in that lane's hintedBlocked.
    expect(byLane.claude.hintedBlocked?.['claude_recovery_lane_excluded']).toBe(1);
    expect(byLane['claude-api'].blocked['claude_recovery_lane_excluded']).toBe(1);
    expect(byLane['codex-personal'].blocked['claude_recovery_lane_excluded']).toBeUndefined();
    expect(byLane['codex-personal'].feedable).toBe(1);
  });

  it('lets a done recovery child back onto claude lanes', () => {
    const lanes = { claude: { running: 0, target: 2, held: false } };
    const report = currentUnfed(statusWith(lanes), row('RQ-CHILD', 'claude') + '\n', {
      slots: '{}',
      claudeRecoveries: JSON.stringify({ 'RQ-PARENT': { job: 'RQ-CHILD', done: true } }),
      nowMs: NOW,
    });
    expect(report.resources[0]!.hintedBlocked?.['claude_recovery_lane_excluded']).toBeUndefined();
  });

  it('replays the Devin scope gate: ineligible repo and oversize envelope both reject', () => {
    const lanes = { devin: { running: 0, target: 3, held: false }, claude: { running: 0, target: 2, held: false } };
    const batch = JSON.stringify({
      schema: 'ashlr.batch-sessions.v1',
      devin: { route: true, eligible_repos: ['other-repo'], sm_max_lines: 100, fallback_lanes: ['claude', 'codex-personal'] },
    });
    const report = currentUnfed(statusWith(lanes), row('RQ-A', 'claude') + '\n', {
      slots: '{}', batchSessions: batch, nowMs: NOW,
    });
    const devin = report.resources.find(r => r.lane === 'devin')!;
    expect(devin.blocked['devin_scope_unavailable']).toBe(1);
    expect(devin.feedable).toBe(0);
  });

  it('fires the Devin scope gate for a devin hint while a fallback lane stays open', () => {
    const lanes = {
      devin: { running: 0, target: 3, held: false },
      claude: { running: 0, target: 2, held: false },
    };
    const batch = JSON.stringify({
      schema: 'ashlr.batch-sessions.v1',
      devin: { route: true, eligible_repos: ['other-repo'], sm_max_lines: 100, fallback_lanes: ['claude', 'codex-personal'] },
    });
    const report = currentUnfed(statusWith(lanes), row('RQ-A', 'devin') + '\n', {
      slots: '{}', batchSessions: batch, nowMs: NOW,
    });
    const devin = report.resources.find(r => r.lane === 'devin')!;
    expect(devin.hintedBlocked?.['devin_scope_unavailable']).toBe(1);
  });

  it('keeps a devin-hinted out-of-scope row deferred when every fallback lane is held', () => {
    const lanes = { devin: { running: 0, target: 3, held: false } };
    const batch = JSON.stringify({
      schema: 'ashlr.batch-sessions.v1',
      devin: { route: true, eligible_repos: ['other-repo'], sm_max_lines: 100, fallback_lanes: ['claude'] },
    });
    const report = currentUnfed(statusWith(lanes), row('RQ-A', 'devin') + '\n', {
      slots: JSON.stringify({ claude: { held: true } }), batchSessions: batch, nowMs: NOW,
    });
    const devin = report.resources[0]!;
    expect(devin.hintedBlocked?.['devin_scope_unavailable']).toBeUndefined();
    expect(devin.hintedBlocked?.['deferred_after_selection']).toBe(1);
  });

  it('fires the Devin size bound only on an envelope-declared oversize', () => {
    const lanes = { devin: { running: 0, target: 3, held: false } };
    const batch = JSON.stringify({
      schema: 'ashlr.batch-sessions.v1',
      devin: { route: true, eligible_repos: ['phantom'], sm_max_lines: 100, fallback_lanes: ['claude'] },
    });
    const routerQueue = '- READY RQ-BIG (size<=150):\n- READY RQ-SMALL (size<=40):\n';
    const ready = row('RQ-BIG', 'claude') + '\n' + row('RQ-SMALL', 'claude') + '\n';
    const report = currentUnfed(statusWith(lanes), ready, {
      slots: '{}', batchSessions: batch, routerQueue, nowMs: NOW,
    });
    const devin = report.resources[0]!;
    expect(devin.blocked['devin_scope_unavailable']).toBe(1);
    expect(devin.blocked['deferred_after_selection']).toBe(1);
  });

  it('replays the codex-local scope gate from the envelope size hint', () => {
    const lanes = { 'codex-local': { running: 0, target: 2, held: false }, claude: { running: 0, target: 2, held: false } };
    const routerQueue = '- READY RQ-BIG (size<=100):\n';
    // codex-local serves fast/mid tiers only, and a matching envelope would
    // make a spec-less row lane-open — the hint needs the requirements cell.
    const specRow = ['RQ-BIG', 'phantom', 'codex-local', 'mid', '/q/prompts/RQ-BIG.md',
      JSON.stringify({ preferred_lane: 'codex-local' })].join('\t');
    const report = currentUnfed(statusWith(lanes), specRow + '\n', {
      slots: '{}', routerQueue, nowMs: NOW,
    });
    const local = report.resources.find(r => r.lane === 'codex-local')!;
    expect(local.hintedBlocked?.['local_scope_unavailable']).toBe(1);
  });

  it('keeps the codex-local gate inert without an envelope size declaration', () => {
    const lanes = { 'codex-local': { running: 0, target: 2, held: false }, claude: { running: 0, target: 2, held: false } };
    const midRow = ['RQ-A', 'phantom', 'codex-local', 'mid', '/q/prompts/RQ-A.md'].join('\t');
    const report = currentUnfed(statusWith(lanes), midRow + '\n', {
      slots: '{}', nowMs: NOW,
    });
    const local = report.resources.find(r => r.lane === 'codex-local')!;
    expect(local.hintedBlocked?.['local_scope_unavailable']).toBeUndefined();
    expect(local.hintedBlocked?.['deferred_after_selection']).toBe(1);
  });

  it('replays the codex-local scope gate from a prompt-file size declaration', () => {
    const lanes = { 'codex-local': { running: 0, target: 2, held: false }, claude: { running: 0, target: 2, held: false } };
    const midRow = ['RQ-A', 'phantom', 'codex-local', 'mid', '/q/prompts/RQ-A.md'].join('\t');
    const report = (body: string) => currentUnfed(statusWith(lanes), midRow + '\n', {
      slots: '{}', promptTexts: new Map([['RQ-A', body]]), nowMs: NOW,
    }).resources.find(r => r.lane === 'codex-local')!;
    // dispatchd's _size_hint reads the prompt file when no router-queue
    // envelope shadows it: size<=60 passes the local scope gate, anything
    // else — including no declaration at all — is local_scope_unavailable.
    const small = report('RQ-A (P1, pool=codex-local, size<=40): scoped local work');
    expect(small.hintedBlocked?.['local_scope_unavailable']).toBeUndefined();
    expect(small.hintedBlocked?.['deferred_after_selection']).toBe(1);
    for (const body of ['RQ-A (P1, pool=codex-local, size<=100): too big',
      'RQ-A (P1, pool=codex-local): no size declared', 'plain prompt prose']) {
      const local = report(body);
      expect(local.hintedBlocked?.['local_scope_unavailable']).toBe(1);
      expect(local.hintedBlocked?.['deferred_after_selection']).toBeUndefined();
    }
    // A missing prompt read resolves like dispatchd's: no declaration, unbounded.
    const unread = currentUnfed(statusWith(lanes), midRow + '\n', {
      slots: '{}', promptTexts: new Map([['RQ-A', '']]), nowMs: NOW,
    }).resources.find(r => r.lane === 'codex-local')!;
    expect(unread.hintedBlocked?.['local_scope_unavailable']).toBe(1);
  });

  it('lets a router-queue envelope shadow the prompt-file size declaration', () => {
    const lanes = { 'codex-local': { running: 0, target: 2, held: false }, claude: { running: 0, target: 2, held: false } };
    const specRow = ['RQ-A', 'phantom', 'codex-local', 'mid', '/q/prompts/RQ-A.md',
      JSON.stringify({ preferred_lane: 'codex-local' })].join('\t');
    const routerQueue = '- READY RQ-A (size<=100):\n';
    const report = currentUnfed(statusWith(lanes), specRow + '\n', {
      slots: '{}', routerQueue,
      // The envelope wins over the prompt body in _size_hint: 100 > 60 blocks
      // even though the prompt declares a small size.
      promptTexts: new Map([['RQ-A', 'RQ-A (size<=10): tiny']]), nowMs: NOW,
    });
    const local = report.resources.find(r => r.lane === 'codex-local')!;
    expect(local.hintedBlocked?.['local_scope_unavailable']).toBe(1);
  });

  it('feeds prompt-file sizes into the Devin scope gate', () => {
    const lanes = { devin: { running: 0, target: 3, held: false }, claude: { running: 0, target: 2, held: false } };
    const batch = JSON.stringify({
      schema: 'ashlr.batch-sessions.v1',
      devin: { route: true, eligible_repos: ['phantom'], sm_max_lines: 100, fallback_lanes: ['claude'] },
    });
    const report = (body: string) => currentUnfed(statusWith(lanes), row('RQ-A', 'claude') + '\n', {
      slots: '{}', batchSessions: batch, promptTexts: new Map([['RQ-A', body]]), nowMs: NOW,
    }).resources.find(r => r.lane === 'devin')!;
    // An envelope-less row resolves its size from the prompt file exactly
    // like _size_hint: over sm_max_lines (or undeclared, i.e. unbounded) puts
    // the row out of Devin's scope while a fallback lane stays open.
    expect(report('RQ-A (size<=150): oversize').blocked['devin_scope_unavailable']).toBe(1);
    expect(report('RQ-A (size<=90): fits').blocked['devin_scope_unavailable']).toBeUndefined();
    expect(report('no declaration').blocked['devin_scope_unavailable']).toBe(1);
  });

  it('resolves envelope-less rows through supplied prompt texts only', () => {
    const tsv = [row('RQ-A', 'claude'), row('RQ-B', 'claude')].join('\n') + '\n';
    const { rows } = parseReadyMarketRows(tsv, null,
      new Map([['RQ-A', 'RQ-A (size<=12): declared']]));
    expect(rows.find(r => r.id === 'RQ-A')?.sizeHint).toBe(12);
    // A job the caller never read keeps the unmodelled null, not a guess.
    expect(rows.find(r => r.id === 'RQ-B')?.sizeHint).toBeNull();
  });

  it('replays dispatchd\'s codex-local mid-cap and loopback gates from status admission', () => {
    const lanes = { 'codex-local': { running: 1, target: 4, held: false }, claude: { running: 0, target: 2, held: false } };
    const midRow = ['RQ-A', 'phantom', 'codex-local', 'mid', '/q/prompts/RQ-A.md'].join('\t');
    const fastRow = ['RQ-B', 'phantom', 'codex-local', 'fast', '/q/prompts/RQ-B.md'].join('\t');
    const status = (admission: Record<string, unknown>) => JSON.stringify({ lanes, admission });
    const hinted = (statusJson: string, tsv: string) => currentUnfed(statusJson, tsv + '\n', {
      slots: '{}', nowMs: NOW,
    }).resources.find(r => r.lane === 'codex-local')!.hintedBlocked ?? {};

    // local_mid at local_mid_cap: dispatchd's per-row scope gate names
    // local_scope_unavailable for mid-tier rows only — a fast row still fits.
    const capped = status({ local_mid: 4, local_mid_cap: 4, codex_local_healthy: true });
    expect(hinted(capped, midRow)['local_scope_unavailable']).toBe(1);
    expect(hinted(capped, fastRow)['local_scope_unavailable']).toBeUndefined();
    expect(hinted(capped, fastRow)['deferred_after_selection']).toBe(1);

    // Below the cap the mid row passes the gate entirely.
    const room = status({ local_mid: 3, local_mid_cap: 4, codex_local_healthy: true });
    expect(hinted(room, midRow)['deferred_after_selection']).toBe(1);

    // A failed loopback probe outranks the scope check (dispatchd's elif order).
    const sick = status({ local_mid: 0, local_mid_cap: 4, codex_local_healthy: false });
    expect(hinted(sick, midRow)['local_unhealthy']).toBe(1);
    expect(hinted(sick, midRow)['local_scope_unavailable']).toBeUndefined();

    // An unpublished probe stays unknown: the mid-cap leg still applies —
    // both counts are published evidence — but local_unhealthy never is.
    const unprobed = status({ local_mid: 4, local_mid_cap: 4 });
    expect(hinted(unprobed, midRow)['local_scope_unavailable']).toBe(1);
    expect(hinted(unprobed, midRow)['local_unhealthy']).toBeUndefined();

    // A stale admission block is not this tick's evidence.
    const stale = JSON.stringify({
      lanes, last_tick: '2026-01-01T00:00:00.000Z',
      admission: { ts: '2025-12-31T23:59:00.000Z', local_mid: 9, local_mid_cap: 1, codex_local_healthy: false },
    });
    expect(hinted(stale, midRow)['deferred_after_selection']).toBe(1);
  });

  const specRow = (job: string, lane: string) => [job, 'phantom', lane, 'work', `/q/prompts/${job}.md`,
    JSON.stringify({ preferred_lane: lane })].join('\t');
  const pacingBudget = (lane: string, used: number, resetAt?: number) =>
    JSON.stringify({ [lane]: { weekly_used_pct: used, ...(resetAt === undefined ? {} : { reset_at: resetAt }) } });

  it('replays dispatchd weekly-quota pacing: routine rows defer ahead of the reset window', () => {
    const lanes = { claude: { running: 0, target: 2, held: false }, 'codex-personal': { running: 0, target: 2, held: false } };
    // Half the weekly window remains: elapsed 0.5 paces routine work to 60%.
    const budget = pacingBudget('claude', 70, NOW / 1000 + 3.5 * 86400);
    const report = currentUnfed(statusWith(lanes), specRow('RQ-A', 'claude') + '\n', {
      slots: '{}', budget, nowMs: NOW,
    });
    const claude = report.resources.find(r => r.lane === 'claude')!;
    expect(claude.hintedBlocked?.['quota_pacing']).toBe(1);
    expect(claude.hintedBlocked?.['deferred_after_selection']).toBeUndefined();
    // The unpaced lane still passes the same row through to deferred_after_selection.
    const personal = report.resources.find(r => r.lane === 'codex-personal')!;
    expect(personal.blocked['deferred_after_selection']).toBe(1);
    expect(personal.blocked['quota_pacing']).toBeUndefined();
  });

  it('paces routine work against elapsed+10% and admits inside the window', () => {
    const lanes = { claude: { running: 0, target: 2, held: false }, 'codex-personal': { running: 0, target: 2, held: false } };
    // Six days remain: elapsed ~0.143 paces routine work to ~24.3%.
    const reset = NOW / 1000 + 6 * 86400;
    const report = currentUnfed(statusWith(lanes),
      specRow('RQ-A', 'claude') + '\n' + specRow('RQ-B', 'codex-personal') + '\n', {
        slots: '{}',
        budget: JSON.stringify({
          claude: { weekly_used_pct: 20, reset_at: reset },
          'codex-personal': { weekly_used_pct: 30, reset_at: reset },
        }),
        nowMs: NOW,
      });
    expect(report.resources.find(r => r.lane === 'claude')!.hintedBlocked?.['deferred_after_selection']).toBe(1);
    expect(report.resources.find(r => r.lane === 'claude')!.hintedBlocked?.['quota_pacing']).toBeUndefined();
    expect(report.resources.find(r => r.lane === 'codex-personal')!.hintedBlocked?.['quota_pacing']).toBe(1);
  });

  it('spends the 95% critical reserve only for P0/critical READY lines', () => {
    const lanes = { claude: { running: 0, target: 3, held: false } };
    const budget = pacingBudget('claude', 70, NOW / 1000 + 3.5 * 86400);
    const routerQueue = '- READY RQ-A (P0): urgent fix\n- READY RQ-B (P1): routine work\n';
    const report = currentUnfed(statusWith(lanes),
      specRow('RQ-A', 'claude') + '\n' + specRow('RQ-B', 'claude') + '\n' + specRow('RQ-C', 'claude') + '\n', {
        slots: '{}', budget, routerQueue, nowMs: NOW,
      });
    const claude = report.resources.find(r => r.lane === 'claude')!;
    // RQ-A's P0 envelope marks it urgent: 70% is inside the 95% reserve.
    // RQ-B paces routine; RQ-C has no READY line at all and paces routine.
    expect(claude.hintedBlocked?.['deferred_after_selection']).toBe(1);
    expect(claude.hintedBlocked?.['quota_pacing']).toBe(2);
  });

  it('defers even urgent work past the 95% critical reserve', () => {
    const lanes = { claude: { running: 0, target: 2, held: false } };
    const budget = pacingBudget('claude', 96, NOW / 1000 + 3.5 * 86400);
    const routerQueue = '- READY RQ-A (critical): urgent fix\n';
    const report = currentUnfed(statusWith(lanes), specRow('RQ-A', 'claude') + '\n', {
      slots: '{}', budget, routerQueue, nowMs: NOW,
    });
    const claude = report.resources.find(r => r.lane === 'claude')!;
    expect(claude.hintedBlocked?.['quota_pacing']).toBe(1);
    expect(claude.hintedBlocked?.['deferred_after_selection']).toBeUndefined();
  });

  it('falls back to the 60% routine ceiling when the reset is missing or unusable', () => {
    const lanes = { claude: { running: 0, target: 2, held: false }, 'codex-personal': { running: 0, target: 2, held: false } };
    const cases = [
      pacingBudget('claude', 70),                                  // no reset_at at all
      pacingBudget('claude', 70, NOW / 1000 - 3600),               // reset already past
      pacingBudget('claude', 70, NOW / 1000 + 8 * 86400),          // reset beyond the 7d window
      JSON.stringify({ claude: { weekly_used_pct: 70, reset_at: 'soon' } }), // unparseable reset
    ];
    for (const budget of cases) {
      const report = currentUnfed(statusWith(lanes), specRow('RQ-A', 'claude') + '\n', {
        slots: '{}', budget, nowMs: NOW,
      });
      const claude = report.resources.find(r => r.lane === 'claude')!;
      expect(claude.hintedBlocked?.['quota_pacing']).toBe(1);
      expect(claude.hintedBlocked?.['deferred_after_selection']).toBeUndefined();
    }
    // codex-personal's 55% reading admits under the same fallback on its own lane.
    const personal = currentUnfed(statusWith(lanes), specRow('RQ-A', 'codex-personal') + '\n', {
      slots: '{}', budget: pacingBudget('codex-personal', 55), nowMs: NOW,
    }).resources.find(r => r.lane === 'codex-personal')!;
    expect(personal.hintedBlocked?.['deferred_after_selection']).toBe(1);
  });

  it('never blocks on unknown usage readings, and out-of-domain use still exhausts quota at choose', () => {
    const lanes = { claude: { running: 0, target: 2, held: false } };
    for (const budget of [
      '{}',                                                        // no lane row at all
      JSON.stringify({ claude: {} }),                              // missing weekly_used_pct
      JSON.stringify({ claude: { weekly_used_pct: '70' } }),       // non-numeric
      JSON.stringify({ claude: { weekly_used_pct: true } }),       // boolean is not a reading
    ]) {
      const report = currentUnfed(statusWith(lanes), specRow('RQ-A', 'claude') + '\n', {
        slots: '{}', budget, nowMs: NOW,
      });
      const claude = report.resources.find(r => r.lane === 'claude')!;
      expect(claude.hintedBlocked?.['deferred_after_selection']).toBe(1);
      expect(claude.hintedBlocked?.['quota_pacing']).toBeUndefined();
    }
    // 101% is outside usage_verdict's 0-100 domain — pacing admits — but the
    // remaining-quota projection still reads 0, so the market's own
    // quota_exhausted rejection fires before the pacing gate, like dispatchd.
    const over = currentUnfed(statusWith(lanes), specRow('RQ-A', 'claude') + '\n', {
      slots: '{}', budget: JSON.stringify({ claude: { weekly_used_pct: 101 } }), nowMs: NOW,
    }).resources.find(r => r.lane === 'claude')!;
    expect(over.hintedBlocked?.['quota_exhausted']).toBe(1);
    expect(over.hintedBlocked?.['quota_pacing']).toBeUndefined();
  });
});

describe('currentUnfed', () => {
  it('derives unfed lanes from counts and hints when the dispatcher publishes no block', () => {
    const report = currentUnfed(JSON.stringify({ lanes: LANES }), READY);
    expect(report.source).toBe('derived');
    expect(report.waiting).toBe(4);
    expect(report.unfedLanes).toEqual(['codex-cmp']);
    expect(report.unfedSlots).toBe(3);
    const byLane = Object.fromEntries(report.resources.map(r => [r.lane, r]));
    // The effective target, not the stored one, bounds headroom.
    expect(byLane['codex-cmp']).toEqual({
      lane: 'codex-cmp', running: 1, target: 4, held: false, utilization: 0.25, headroom: 3,
      readyHinted: 1, waitingElsewhere: 3, unfed: true, blocked: {}, hintedBlocked: null, feedable: null,
    });
    expect(byLane['codex-personal']).toMatchObject({ utilization: 1, headroom: 0, unfed: false, waitingElsewhere: 0 });
    // Held and zero-target lanes are never unfed.
    expect(byLane.devin).toMatchObject({ held: true, headroom: 3, unfed: false });
    expect(byLane.claude).toMatchObject({ utilization: null, unfed: false });
  });

  it.each(['derived', 'dispatcher'] as const)('caps %s headroom at the configured target', (source) => {
    const lanes = { a: { running: 2, target: 2, effective_target: 4 } };
    const unfed_capacity = source === 'dispatcher'
      ? { waiting: 1, lanes: { a: { waiting_elsewhere: 1 } } }
      : undefined;
    const report = currentUnfed(JSON.stringify({ lanes, unfed_capacity }), row('RQ-A', 'elsewhere'));

    expect(report).toMatchObject({ source, unfedLanes: [], unfedSlots: 0 });
    expect(report.resources[0]).toMatchObject({ target: 2, headroom: 0, utilization: 1, unfed: false });
  });

  it('rejects a lane whose configured target is missing even when an effective target is present', () => {
    const status = JSON.stringify({ lanes: { a: { running: 0, effective_target: 2 } } });
    expect(() => currentUnfed(status, '')).toThrow('invalid lane');
  });

  it.each([
    { configured: 1, target: 1, headroom: 0 },
    { configured: 3, target: 3, headroom: 2 },
    { configured: 6, target: 4, headroom: 3 },
    { configured: -1, target: 4, headroom: 3 },
    { configured: undefined, target: 4, headroom: 3 },
  ])('bounds derived unfed capacity with slots.json target $configured', ({ configured, target, headroom }) => {
    const slots = JSON.stringify({ 'codex-cmp': { target: configured } });
    const report = currentUnfed(JSON.stringify({ lanes: LANES }), READY, { slots });

    expect(report.unfedSlots).toBe(headroom);
    expect(report.resources.find(r => r.lane === 'codex-cmp')).toMatchObject({
      target, headroom, unfed: headroom > 0,
    });
  });

  it.each([
    { hardCap: 0, target: 0, headroom: 0 },
    { hardCap: 2, target: 2, headroom: 1 },
    { hardCap: 6, target: 3, headroom: 2 },
    { hardCap: -1, target: 3, headroom: 2 },
    { hardCap: 1.5, target: 3, headroom: 2 },
  ])('bounds derived unfed capacity with slots.json hard_cap $hardCap', ({ hardCap, target, headroom }) => {
    const slots = JSON.stringify({ 'codex-cmp': { target: 3, hard_cap: hardCap } });
    const report = currentUnfed(JSON.stringify({ lanes: LANES }), READY, { slots });

    expect(report.unfedSlots).toBe(headroom);
    expect(report.resources.find(r => r.lane === 'codex-cmp')).toMatchObject({
      target, headroom, unfed: headroom > 0,
    });
  });

  it('prefers the dispatcher verdict and keeps only well-formed reason codes', () => {
    const status = JSON.stringify({
      lanes: LANES,
      unfed_capacity: {
        waiting: 2,
        lanes: {
          'codex-cmp': { waiting_elsewhere: 2, blocked: { missing_capability: 2, 'RQ-LEAK text': 1, saturated: -1, lower_rank: 0 } },
          'codex-personal': { waiting_elsewhere: 0, blocked: {} },
        },
      },
    });
    const report = currentUnfed(status, READY, { slots: JSON.stringify({ 'codex-cmp': { target: 0, hard_cap: 0 } }) });
    expect(report.source).toBe('dispatcher');
    expect(report.waiting).toBe(2);
    expect(report.unfedSlots).toBe(2);
    expect(report.resources.find(r => r.lane === 'codex-cmp')?.blocked).toEqual({ missing_capability: 2 });
    // A lane the dispatcher did not report is not guessed at.
    expect(report.resources.find(r => r.lane === 'devin')?.waitingElsewhere).toBe(0);
  });

  it('applies new operator holds to a published summary while retaining tick evidence', () => {
    const status = JSON.stringify({
      lanes: LANES,
      unfed_capacity: {
        waiting: 2,
        lanes: { 'codex-cmp': { waiting_elsewhere: 2, blocked: { missing_capability: 2 } } },
      },
    });
    const report = currentUnfed(status, READY, { hold: '\nclaude\tcodex-cmp\n' });

    expect(report).toMatchObject({ source: 'dispatcher', waiting: 2, unfedLanes: [], unfedSlots: 0 });
    expect(report.resources.find(r => r.lane === 'codex-cmp')).toMatchObject({
      held: true, headroom: 3, unfed: false, waitingElsewhere: 2, blocked: { missing_capability: 2 },
    });
    expect(report.resources.find(r => r.lane === 'devin')).toMatchObject({ held: true });
  });

  it('rejects published lane records the dispatcher could not have written for the tick', () => {
    const lanes = {
      held: { running: 0, target: 2, held: true },
      full: { running: 2, target: 2 },
      shed: { running: 1, target: 2, effective_target: 1 },
      flag: { running: 0, target: 2 },
      free: { running: 0, target: 2 },
    };
    const impossible = { waiting_elsewhere: 2, blocked: { admission_stopped: 2 } };
    const report = currentUnfed(JSON.stringify({
      lanes,
      unfed_capacity: {
        waiting: 2,
        lanes: {
          held: impossible, full: impossible, shed: impossible,
          flag: { unfed: false, waiting_elsewhere: 1, blocked: { global_admission: 1 } },
          free: { unfed: true, waiting_elsewhere: 1, blocked: { provider_backoff: 1 } },
        },
      },
    }), null);
    const byLane = Object.fromEntries(report.resources.map(r => [r.lane, r]));
    // Rejected codes cannot supply a fleet stop; the free lane's own evidence stands.
    expect(report).toMatchObject({ fleetStop: null, unfedLanes: ['free'], unfedSlots: null });
    for (const lane of ['held', 'full', 'shed']) {
      expect(byLane[lane]).toMatchObject({ waitingElsewhere: 0, unfed: false, blocked: {} });
    }
    expect(byLane.flag).toMatchObject({ waitingElsewhere: null, unfed: null, blocked: {} });
    expect(byLane.free).toMatchObject({ waitingElsewhere: 1, unfed: true, blocked: { provider_backoff: 1 } });

    // A tick-consistent record on a held or full lane carries zero and stays usable.
    const zero = currentUnfed(JSON.stringify({
      lanes: { held: lanes.held, free: lanes.free },
      unfed_capacity: {
        waiting: 1,
        lanes: { held: { held: true, unfed: false, waiting_elsewhere: 0, blocked: {} }, free: { waiting_elsewhere: 1 } },
      },
    }), null);
    expect(zero).toMatchObject({ unfedLanes: ['free'], unfedSlots: 1 });
  });

  it('reports nothing unfed when every waiting row is hinted at the idle lane', () => {
    const report = currentUnfed(JSON.stringify({ lanes: { a: { running: 0, target: 2 } } }), row('RQ-A', 'a'));
    expect(report.unfedLanes).toEqual([]);
    expect(report.resources[0]).toMatchObject({ readyHinted: 1, waitingElsewhere: 0 });
  });

  it.each([
    { slots: JSON.stringify({ 'codex-cmp': { held: true } }) },
    { hold: 'codex-cmp', slots: '{}' },
    { hold: 'codex-cmp', slots: 'unreadable' },
  ])('excludes configured holds from derived unfed capacity (%j)', market => {
    const status = JSON.stringify({ lanes: LANES });
    for (const ready of [READY, null]) {
      const report = currentUnfed(status, ready, market);
      expect(report).toMatchObject({ unfedLanes: [], unfedSlots: 0 });
      expect(report.resources.find(r => r.lane === 'codex-cmp')).toMatchObject({
        held: true, headroom: 3, unfed: false, waitingElsewhere: 0, blocked: {},
      });
    }
  });

  it.each([undefined, { waiting_elsewhere: -1 }])(
    'keeps an idle lane unknown when its published count is unavailable (%j)',
    (entry) => {
      const lanes = { a: { running: 0, target: 2 }, b: { running: 0, target: 2 } };
      const unfed_capacity = { waiting: 2, lanes: { a: { waiting_elsewhere: 1 }, b: entry } };
      const report = currentUnfed(JSON.stringify({ lanes, unfed_capacity }), '');
      expect(report).toMatchObject({ waiting: 2, unfedLanes: ['a'], unfedSlots: null });
      expect(report.resources[1]).toMatchObject({ lane: 'b', readyHinted: 0, waitingElsewhere: null, unfed: null });
    },
  );

  it('distinguishes a missing dispatcher total from a measured empty tick', () => {
    const lanes = { a: { running: 0, target: 2 } };
    const ready = row('RQ-A', 'elsewhere');
    const partial = currentUnfed(JSON.stringify({ lanes, unfed_capacity: { lanes: {} } }), ready);
    expect(partial).toMatchObject({ waiting: null, unfedSlots: null });
    expect(partial.resources[0]).toMatchObject({ waitingElsewhere: null, unfed: null });

    const empty = currentUnfed(JSON.stringify({ lanes, unfed_capacity: { waiting: 0, lanes: {} } }), ready);
    expect(empty).toMatchObject({ waiting: 0, unfedSlots: 0 });
    expect(empty.resources[0]).toMatchObject({ waitingElsewhere: 0, unfed: false });
  });

  it('omits impossible blocker counts without losing valid overlapping reasons or unfed capacity', () => {
    const status = JSON.stringify({
      lanes: { a: { running: 0, target: 2 }, b: { running: 0, target: 2 } },
      unfed_capacity: {
        waiting: 3,
        lanes: {
          a: { waiting_elsewhere: 1, blocked: { admission_stopped: 2, missing_capability: 1, tier_unavailable: 1 } },
          b: { waiting_elsewhere: 0, blocked: { global_admission: 1 } },
        },
      },
    });

    const report = currentUnfed(status, null);
    expect(report).toMatchObject({ fleetStop: null, unfedLanes: ['a'], unfedSlots: 1 });
    expect(report.resources.map(lane => lane.blocked)).toEqual([{ missing_capability: 1, tier_unavailable: 1 }, {}]);
  });

  it.each([0, 1])('rejects a published lane count above the tick total of %i', waiting => {
    const lanes = { a: { running: 0, target: 2 } };
    const unfed_capacity = {
      waiting,
      lanes: { a: { waiting_elsewhere: 2, blocked: { missing_capability: 2 } } },
    };
    const report = currentUnfed(JSON.stringify({ lanes, unfed_capacity }), row('RQ-A', 'elsewhere'));
    const expected = waiting === 0 ? 0 : null;

    expect(report).toMatchObject({ waiting, unfedLanes: [], unfedSlots: expected });
    expect(report.resources[0]).toMatchObject({
      readyHinted: 0, waitingElsewhere: expected, unfed: waiting === 0 ? false : null, blocked: {},
    });
  });

  it.each(['derived', 'dispatcher'] as const)('bounds %s unfed slots by the shared waiting count', (source) => {
    const lanes = { a: { running: 0, target: 2 }, b: { running: 0, target: 2 } };
    const entry = { waiting_elsewhere: 1, blocked: { missing_capability: 1 } };
    const unfed_capacity = source === 'dispatcher' ? { waiting: 1, lanes: { a: entry, b: entry } } : undefined;
    const report = currentUnfed(JSON.stringify({ lanes, unfed_capacity }), row('RQ-A', 'elsewhere'));
    expect(report).toMatchObject({ source, waiting: 1, unfedLanes: ['a', 'b'], unfedSlots: 1 });
    expect(report.resources.map(r => r.waitingElsewhere)).toEqual([1, 1]);
  });

  it('rejects malformed status', () => {
    expect(() => currentUnfed('{"lanes":{"a":{"running":"1","target":2}}}', '')).toThrow();
    expect(() => currentUnfed('{"lanes":{"a":{"running":1}}}', '')).toThrow();
    expect(() => currentUnfed('[]', '')).toThrow();
  });
});

describe('foldUnfedHistory', () => {
  const now = 1_800_000_000_000;
  const t = now / 1000;
  it('folds unfed ticks inside the window and skips everything else', () => {
    const text = [
      unfedRow(t - 60, { 'codex-cmp': { unfed: true, headroom: 3, waiting_elsewhere: 2, blocked: { missing_capability: 2 } }, claude: { unfed: false, headroom: 0, waiting_elsewhere: 0 } }),
      unfedRow(t - 120, { 'codex-cmp': { unfed: true, headroom: 1, waiting_elsewhere: 5, blocked: { missing_capability: 4, provider_backoff: 1 } }, devin: { unfed: true, headroom: 2, waiting_elsewhere: 2, blocked: {} } }),
      unfedRow(t - 25 * 3600, { 'codex-cmp': { unfed: true, headroom: 9, waiting_elsewhere: 9 } }),
      unfedRow(t + 3600, { 'codex-cmp': { unfed: true, headroom: 9, waiting_elsewhere: 9 } }),
      JSON.stringify({ schema: 'work-market.v1', event: 'route_decision', job: 'RQ-X', ts: t - 60 }),
      '{"event":"unfed_capacity" broken',
      unfedRow(t - 30, { 'bad lane!': { unfed: true, headroom: 1, waiting_elsewhere: 1 }, ok: { unfed: true, headroom: -1, waiting_elsewhere: 1 } }),
    ].join('\n');
    const history = foldUnfedHistory(text, now, 24);
    expect(history).toMatchObject({ windowHours: 24, available: true, ticks: 2 });
    expect(history.lanes).toEqual([
      { lane: 'codex-cmp', unfedTicks: 2, slotTicks: 3, lastUnfedAt: new Date((t - 60) * 1000).toISOString(), blocked: { missing_capability: 6, provider_backoff: 1 } },
      { lane: 'devin', unfedTicks: 1, slotTicks: 2, lastUnfedAt: new Date((t - 120) * 1000).toISOString(), blocked: {} },
    ]);
  });
  it('uses an inclusive trailing window and excludes even slightly future ticks', () => {
    const lanes = { claude: { unfed: true, headroom: 2, waiting_elsewhere: 1 } };
    const start = t - 3600;
    const text = [start - 1, start, t, t + 1].map(ts => unfedRow(ts, lanes)).join('\n');

    expect(foldUnfedHistory(text, now, 1)).toMatchObject({
      ticks: 2,
      lanes: [{ lane: 'claude', unfedTicks: 2, slotTicks: 2, lastUnfedAt: new Date(now).toISOString() }],
    });
  });

  it('says when there is no history file', () => {
    expect(foldUnfedHistory(null, now, 24)).toEqual({ windowHours: 24, available: false, ticks: 0, lanes: [] });
    expect(foldUnfedHistory('', now, 24)).toEqual({ windowHours: 24, available: true, ticks: 0, lanes: [] });
  });

  it('counts a replayed tick once and uses the last usable snapshot as a whole', () => {
    const codex = { unfed: true, headroom: 3, waiting_elsewhere: 3 };
    const claude = { unfed: true, headroom: 2, waiting_elsewhere: 1, blocked: { missing_capability: 1 } };
    const replay = unfedRow(t, { claude });
    const text = [
      unfedRow(t, { codex }),
      replay,
      unfedRow(t - 60, { codex }),
      replay,
      unfedRow(t, { codex: { ...codex, headroom: 0 } }),
    ].join('\n');

    expect(foldUnfedHistory(text, now, 1)).toMatchObject({
      ticks: 2,
      lanes: [
        { lane: 'codex', unfedTicks: 1, slotTicks: 3, lastUnfedAt: new Date(now - 60_000).toISOString(), blocked: {} },
        { lane: 'claude', unfedTicks: 1, slotTicks: 1, lastUnfedAt: new Date(now).toISOString(), blocked: { missing_capability: 1 } },
      ],
    });
  });

  it('counts only lanes with both spare slots and waiting work', () => {
    const full = { unfed: true, headroom: 0, waiting_elsewhere: 2, blocked: { saturated: 2 } };
    const idle = { unfed: true, headroom: 2, waiting_elsewhere: 0 };
    const starved = { unfed: true, headroom: 2, waiting_elsewhere: 1 };
    const text = [
      unfedRow(t - 60, { codex: starved }),
      unfedRow(t - 30, { codex: full, claude: idle }),
      unfedRow(t, { codex: full, claude: starved }),
    ].join('\n');

    expect(foldUnfedHistory(text, now, 24)).toMatchObject({
      ticks: 2,
      lanes: [
        { lane: 'claude', unfedTicks: 1, slotTicks: 1, lastUnfedAt: new Date(now).toISOString(), blocked: {} },
        { lane: 'codex', unfedTicks: 1, slotTicks: 1, lastUnfedAt: new Date(now - 60_000).toISOString(), blocked: {} },
      ],
    });
  });

  it('excludes contradictory lane evidence without losing valid siblings or earlier replays', () => {
    const lane = { unfed: true, held: false, headroom: 2, running: 1, target: 3, waiting_elsewhere: 2 };
    const tick = (ts: number, waiting: number, lanes: Record<string, unknown>) =>
      JSON.stringify({ schema: 'work-market.v1', event: 'unfed_capacity', ts, waiting, lanes });
    const text = [
      tick(t, 2, {
        codex: { ...lane, held: true },
        devin: { ...lane, waiting_elsewhere: 3 },
        omlx: { ...lane, running: 3 },
        claude: lane,
      }),
      tick(t, 0, { codex: lane }),
      tick(t - 60, 1, { codex: lane }),
    ].join('\n');

    expect(foldUnfedHistory(text, now, 24)).toMatchObject({
      ticks: 1,
      lanes: [{ lane: 'claude', unfedTicks: 1, slotTicks: 2, lastUnfedAt: new Date(now).toISOString() }],
    });
  });
});

describe('foldMarketOverrides', () => {
  const now = 1_800_000_000_000;
  const t = now / 1000;
  it('keeps the latest decision as of the report time across all decision folds', () => {
    const text = [
      decision('RQ-A', t - 24 * 3600),
      decision('RQ-B', t),
      decision('RQ-B', t + 1, { chosen_lane: null, override: null }),
      decision('RQ-C', t + 1),
    ].join('\n');

    expect(foldMarketOverrides(text, now, 24)).toMatchObject({ decided: 2, overridden: 2 });
    expect(foldRouteRejections(text, now, 24)).toMatchObject({ decided: 2, unrouted: 0 });
    expect(foldDecisionOutcomes(text, null, now, 24)).toMatchObject({
      decided: 2, overridden: { decided: 2 }, unrouted: { decided: 0 },
    });
  });

  it('requires recorded lane fields across all decision folds', () => {
    const text = [
      decision('RQ-A', t - 90),
      decision('RQ-A', t - 30, { chosen_lane: undefined }),
      decision('RQ-B', t - 30, { preferred_lane: undefined }),
      decision('RQ-C', t - 30, { chosen_lane: 'invalid lane' }),
      decision('RQ-D', t - 30, { preferred_lane: false }),
      decision('RQ-E', t - 30, { preferred_lane: null, override: null }),
      decision('RQ-F', t - 30, { chosen_lane: null, override: null }),
    ].join('\n');

    expect(foldMarketOverrides(text, now, 24)).toMatchObject({ decided: 3, overridden: 1 });
    expect(foldRouteRejections(text, now, 24)).toMatchObject({ decided: 3, unrouted: 1 });
    expect(foldDecisionOutcomes(text, null, now, 24)).toMatchObject({
      decided: 3, overridden: { decided: 1 }, open: { decided: 1 }, unrouted: { decided: 1 },
    });
  });

  it('uses the last valid journal entry for decisions from the same tick', () => {
    const text = [
      decision('RQ-A', t, {
        chosen_lane: null, preferred_lane: undefined, override: null,
        reason_codes: ['invalid_requirements'],
      }),
      decision('RQ-A', t, {
        rejected_lanes: [{ lane: 'codex-personal', reason_codes: ['saturated'] }],
      }),
      decision('RQ-A', t, { chosen_lane: undefined }),
      decision('RQ-A', t - 1, { chosen_lane: null, override: null }),
    ].join('\n');

    expect(foldMarketOverrides(text, now, 24)).toMatchObject({ decided: 1, overridden: 1 });
    expect(foldRouteRejections(text, now, 24)).toMatchObject({
      decided: 1, unrouted: 0, byReason: { saturated: 1 },
    });
    expect(foldDecisionOutcomes(text, null, now, 24)).toMatchObject({
      decided: 1, overridden: { decided: 1 }, unrouted: { decided: 0 },
    });
  });
  const decision = (job: string, ts: number, extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      schema: 'work-market.v1', event: 'route_decision', job, ts,
      chosen_lane: 'claude', preferred_lane: 'codex-personal',
      override: { from: 'codex-personal', to: 'claude', reason: 'preferred_lane_fallback', preferred_lane_blocked_by: ['saturated'] },
      ...extra,
    });

  it('lets a dispatcher requirements failure supersede an earlier route without guessing a preference', () => {
    const invalid = (job: string) => JSON.stringify({
      schema: 'work-market.v1', event: 'route_decision', job, ts: t - 30,
      chosen_lane: null, rejected_lanes: [], reason_codes: ['invalid_requirements'],
    });
    const text = [
      invalid('RQ-A'),
      decision('RQ-A', t - 90, { rejected_lanes: [{ lane: 'devin', reason_codes: ['saturated'] }] }),
      invalid('RQ-B'),
    ].join('\n');

    expect(foldMarketOverrides(text, now, 24)).toMatchObject({ decided: 2, overridden: 0 });
    expect(foldRouteRejections(text, now, 24)).toMatchObject({ decided: 2, unrouted: 2, lanes: [], byReason: {} });
    expect(foldDecisionOutcomes(text, null, now, 24)).toMatchObject({
      decided: 2, overridden: { decided: 0 }, open: { decided: 0 }, unrouted: { decided: 2 },
    });
  });

  it("collapses route decisions to each job's latest in-window decision", () => {
    const journal = [
      // Same job decided twice: only the latest counts, and it ran on-hint.
      decision('RQ-A', t - 300),
      decision('RQ-A', t - 60, { override: null, chosen_lane: 'codex-personal' }),
      decision('RQ-B', t - 120),
      decision('RQ-B', t - 30, { chosen_lane: 'devin', override: { from: 'codex-personal', to: 'devin', reason: 'resource_fit' } }),
      decision('RQ-C', t - 90, { chosen_lane: null, override: null, reason_codes: ['no_runnable_lane'] }),
      // Out-of-window, future, missing-ts, malformed and non-decision rows never count.
      decision('RQ-D', t - 25 * 3600),
      decision('RQ-E', t + 3600),
      JSON.stringify({ schema: 'work-market.v1', event: 'route_decision', job: 'RQ-F' }),
      '{"event":"route_decision" broken',
      unfedRow(t - 60, {}),
      // Overrides with malformed lane or reason fields are not counted.
      decision('RQ-G', t - 40, { override: { from: 'bad lane!', to: 'claude', reason: 'preferred_lane_fallback' } }),
      decision('RQ-H', t - 40, { override: { from: 'codex-personal', to: 'claude', reason: 'NOT_A_CODE' } }),
    ].join('\n');
    expect(foldMarketOverrides(journal, now, 24)).toEqual({
      available: true,
      decided: 5, // RQ-A, RQ-B, RQ-C, RQ-G, RQ-H
      overridden: 1, // only RQ-B's latest decision left its hint with a valid override
      byReason: { resource_fit: 1 },
      lanes: [{ from: 'codex-personal', to: 'devin', reason: 'resource_fit', jobs: 1 }],
    });
  });

  it('tallies overrides by reason and hinted->chosen lane, largest first', () => {
    const journal = [
      decision('RQ-A', t - 100),
      decision('RQ-B', t - 90),
      decision('RQ-C', t - 80, { chosen_lane: 'devin', override: { from: 'codex-personal', to: 'devin', reason: 'resource_fit' } }),
      decision('RQ-D', t - 70, { preferred_lane: 'claude', chosen_lane: 'codex-cmp', override: { from: 'claude', to: 'codex-cmp', reason: 'preferred_lane_fallback' } }),
    ].join('\n');
    const tally = foldMarketOverrides(journal, now, 24);
    expect(tally.decided).toBe(4);
    expect(tally.overridden).toBe(4);
    expect(tally.byReason).toEqual({ preferred_lane_fallback: 3, resource_fit: 1 });
    expect(tally.lanes).toEqual([
      { from: 'codex-personal', to: 'claude', reason: 'preferred_lane_fallback', jobs: 2 },
      { from: 'claude', to: 'codex-cmp', reason: 'preferred_lane_fallback', jobs: 1 },
      { from: 'codex-personal', to: 'devin', reason: 'resource_fit', jobs: 1 },
    ]);
  });

  it('counts contradictory override records only as decisions and classifies them by recorded lanes', () => {
    const journal = [
      decision('RQ-A', t - 100),
      decision('RQ-A', t - 50, { chosen_lane: 'devin' }),
      decision('RQ-B', t - 50, { preferred_lane: 'devin' }),
      decision('RQ-C', t - 50, { chosen_lane: null }),
      decision('RQ-D', t - 50, { preferred_lane: null, override: { from: null, to: 'claude', reason: 'resource_fit' } }),
      decision('RQ-E', t - 50, { preferred_lane: 'claude', override: { from: 'claude', to: 'claude', reason: 'resource_fit' } }),
    ].join('\n');
    expect(foldMarketOverrides(journal, now, 24)).toEqual({
      available: true, decided: 5, overridden: 0, byReason: {}, lanes: [],
    });
    const outcomes = foldDecisionOutcomes(journal, null, now, 24);
    expect(outcomes.unexplained.decided).toBe(2);
    expect(outcomes.unrouted.decided).toBe(1);
    expect(outcomes.open.decided).toBe(1);
    expect(outcomes.hinted.decided).toBe(1);
    expect(outcomes.overridden.decided).toBe(0);
  });

  it('does not tally a proposed override when global admission clears the chosen lane', () => {
    const journal = [
      decision('RQ-A', t - 120),
      decision('RQ-A', t - 60, { chosen_lane: null, reason_codes: ['healthy_capacity', 'global_admission'] }),
    ].join('\n');
    expect(foldMarketOverrides(journal, now, 24)).toEqual({
      available: true, decided: 1, overridden: 0, byReason: {}, lanes: [],
    });
    expect(foldDecisionOutcomes(journal, '', now, 24)).toMatchObject({
      decided: 1, unrouted: { decided: 1 }, overridden: { decided: 0 },
    });
    expect(foldRouteRejections(journal, now, 24)).toMatchObject({ decided: 1, unrouted: 1 });
  });

  it('says when there is no history file', () => {
    expect(foldMarketOverrides(null, now, 24)).toEqual({ available: false, decided: 0, overridden: 0, byReason: {}, lanes: [] });
    expect(foldMarketOverrides('', now, 24)).toEqual({ available: true, decided: 0, overridden: 0, byReason: {}, lanes: [] });
  });
});

describe('foldClaimOverrides', () => {
  const now = 1_800_000_000_000;
  const iso = (ms: number) => new Date(ms).toISOString();
  // dispatchd stamps jobs.jsonl rows with local time and a %z offset; ISO with Z parses the same way.
  const claim = (job: string, ts: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ event: 'claim', job, repo: 'phantom', lane: 'claude', tier: 'work', ts, ...extra });
  const batchClaim = (job: string, ts: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ event: 'batch_claim', job, batch: 'B-1', repo: 'phantom', lane: 'claude', tier: 'work', ts, ...extra });

  it('includes both report window endpoints and excludes slightly future launches', () => {
    const override = { lane_hint: 'devin', lane_override: 'batch_session' };
    const journal = [
      claim('RQ-A', iso(now - 24 * 3_600_000)),
      batchClaim('RQ-B', iso(now), override),
      batchClaim('RQ-C', iso(now + 1), override),
    ].join('\n');

    expect(foldClaimOverrides(journal, now, 24)).toMatchObject({ claimed: 2, overridden: 1 });
  });

  it('tallies claim launches that left their hinted lane, batch_session included', () => {
    const journal = [
      claim('RQ-A', iso(now - 100_000)),
      claim('RQ-B', iso(now - 90_000), { lane_hint: 'codex-personal', lane_override: 'preferred_lane_fallback' }),
      claim('RQ-B', iso(now - 80_000), { lane_hint: 'codex-personal', lane_override: 'preferred_lane_fallback' }),
      batchClaim('RQ-C', iso(now - 70_000), { lane_hint: 'devin', lane_override: 'batch_session' }),
      batchClaim('RQ-D', iso(now - 60_000), { lane_hint: null, lane_override: 'resource_fit' }),
      claim('RQ-BATCH-1', iso(now - 60_000)),
      // Out-of-window, future, missing-ts, malformed and non-claim rows never count.
      claim('RQ-E', iso(now - 25 * 3_600_000)),
      claim('RQ-F', iso(now + 3_600_000)),
      claim('RQ-G', 'not a date'),
      claim('', iso(now - 50_000), { lane_hint: 'claude', lane_override: 'resource_fit' }),
      claim('RQ-H', iso(now - 50_000), { lane: 'bad lane!', lane_hint: 'claude', lane_override: 'resource_fit' }),
      JSON.stringify({ event: 'finish', job: 'RQ-I', lane: 'claude', ts: iso(now - 40_000), lane_hint: 'devin', lane_override: 'batch_session' }),
      '{"event":"claim" broken',
      // lane_override without a recorded lane_hint, or with a malformed one, cannot name its origin.
      claim('RQ-J', iso(now - 30_000), { lane_override: 'resource_fit' }),
      claim('RQ-K', iso(now - 30_000), { lane_hint: 'bad lane!', lane_override: 'resource_fit' }),
      // An invalid override code is not counted.
      claim('RQ-L', iso(now - 20_000), { lane_hint: 'devin', lane_override: 'NOT_A_CODE' }),
      claim('RQ-M', iso(now - 10_000), { lane_hint: 'claude', lane_override: 'resource_fit' }),
    ].join('\n');
    expect(foldClaimOverrides(journal, now, 24)).toEqual({
      available: true, truncated: false,
      claimed: 9, // RQ-A, RQ-B x2, RQ-C, RQ-D, RQ-J through RQ-M — events, not distinct jobs
      overridden: 4, // RQ-B x2, RQ-C, RQ-D
      unclaimedLaunches: 0, // no `launch` receipts in this journal
      byReason: { preferred_lane_fallback: 2, batch_session: 1, resource_fit: 1 },
      lanes: [
        { from: 'codex-personal', to: 'claude', reason: 'preferred_lane_fallback', claims: 2 },
        { from: null, to: 'claude', reason: 'resource_fit', claims: 1 },
        { from: 'devin', to: 'claude', reason: 'batch_session', claims: 1 },
      ],
    });
  });

  it('reads the dispatchd %z timestamp form', () => {
    const journal = claim('RQ-A', '2026-11-20T14:23:45-0500', { lane_hint: 'devin', lane_override: 'batch_session' });
    const at = Date.parse('2026-11-20T19:23:45.000Z');
    expect(foldClaimOverrides(journal, at + 60_000, 24).overridden).toBe(1);
    expect(foldClaimOverrides(journal, at - 25 * 3_600_000, 24).claimed).toBe(0);
  });

  it('counts reservation-backed overrides only on the matching launch', () => {
    const start = now - 24 * 3_600_000;
    const reserve = (job: string, at: number, hint = 'devin') => claim(job, iso(at), {
      launch_dedupe: true, lane_hint: hint, lane_override: 'preferred_lane_fallback',
    });
    const launch = (job: string, at: number, lane = 'claude') =>
      JSON.stringify({ event: 'launch', job, ts: iso(at), lane });
    const journal = [
      reserve('RQ-A', start - 1),
      launch('RQ-A', start),
      launch('RQ-A', start),
      reserve('RQ-B', start + 1),
      JSON.stringify({ event: 'launch_terminal', job: 'RQ-B', ts: iso(start + 1), reason: 'spawn-failed' }),
      launch('RQ-B', start + 2),
      reserve('RQ-B', start + 3, 'codex-personal'),
      launch('RQ-B', start + 3),
      reserve('RQ-C', start + 4),
      launch('RQ-C', start + 5, 'codex-personal'),
      reserve('RQ-D', now),
      launch('RQ-D', now + 1),
      claim('RQ-E', iso(now), { launched: false, lane_hint: 'devin', lane_override: 'preferred_lane_fallback' }),
    ].join('\n');

    expect(foldClaimOverrides(journal, now, 24)).toMatchObject({
      claimed: 2,
      overridden: 2,
      // Launch receipts with no usable claim pair: RQ-A's second receipt, RQ-B's
      // post-terminal receipt, and RQ-C's lane-mismatched receipt. RQ-D's launch
      // is future-dated and never reaches pairing.
      unclaimedLaunches: 3,
      byReason: { preferred_lane_fallback: 2 },
      lanes: [
        { from: 'codex-personal', to: 'claude', reason: 'preferred_lane_fallback', claims: 1 },
        { from: 'devin', to: 'claude', reason: 'preferred_lane_fallback', claims: 1 },
      ],
    });
  });

  it('counts batch members only when the session launch receipt confirms them', () => {
    const batchClaimLinked = (job: string, batch: string, ts: string, extra: Record<string, unknown> = {}) =>
      JSON.stringify({ event: 'batch_claim', job, batch, repo: 'phantom', lane: 'claude', tier: 'work', ts, ...extra });
    const batchReceipt = (event: string, batch: string, ts: string, extra: Record<string, unknown> = {}) =>
      JSON.stringify({ event, job: batch, repo: 'phantom', lane: 'claude', ts, ...extra });
    const journal = [
      // A launched session: both members count, batch_session overrides included.
      batchClaimLinked('RQ-A', 'RQ-BATCH-1', iso(now - 100_000), { lane_hint: 'devin', lane_override: 'batch_session' }),
      batchClaimLinked('RQ-B', 'RQ-BATCH-1', iso(now - 90_000)),
      batchReceipt('launch', 'RQ-BATCH-1', iso(now - 80_000)),
      // A session that died before launch: launch_terminal releases its members.
      batchClaimLinked('RQ-C', 'RQ-BATCH-2', iso(now - 70_000), { lane_hint: 'devin', lane_override: 'batch_session' }),
      batchReceipt('launch_terminal', 'RQ-BATCH-2', iso(now - 60_000), { reason: 'spawn-failed' }),
      // A released session journals no receipt (route lock busy): members stay uncounted.
      batchClaimLinked('RQ-D', 'RQ-BATCH-3', iso(now - 50_000), { lane_hint: 'devin', lane_override: 'batch_session' }),
      // An RQ-BATCH launch with no pending members stays excluded, and a
      // launched:false receipt confirms nothing.
      batchReceipt('launch', 'RQ-BATCH-9', iso(now - 40_000)),
      batchClaimLinked('RQ-E', 'RQ-BATCH-4', iso(now - 30_000), { lane_hint: 'devin', lane_override: 'batch_session' }),
      batchReceipt('launch', 'RQ-BATCH-4', iso(now - 20_000), { launched: false }),
      // A batch_claim without a session id cannot be confirmed and counts as before.
      batchClaim('RQ-F', iso(now - 10_000), { lane_hint: 'devin', lane_override: 'batch_session' }),
    ].join('\n');

    expect(foldClaimOverrides(journal, now, 24)).toEqual({
      available: true, truncated: false,
      claimed: 3, // RQ-A, RQ-B and the unlinked RQ-F — RQ-C/D/E never launched
      overridden: 2, // RQ-A and RQ-F
      unclaimedLaunches: 0,
      byReason: { batch_session: 2 },
      lanes: [{ from: 'devin', to: 'claude', reason: 'batch_session', claims: 2 }],
    });
  });

  it('counts a released batch member on its next claim, never twice', () => {
    const batchClaimLinked = (job: string, batch: string, ts: string, extra: Record<string, unknown> = {}) =>
      JSON.stringify({ event: 'batch_claim', job, batch, repo: 'phantom', lane: 'claude', tier: 'work', ts, ...extra });
    const journal = [
      // Receiptless release (route lock busy): the member goes back and is
      // re-batched under a new session id, which does launch.
      batchClaimLinked('RQ-A', 'RQ-BATCH-1', iso(now - 100_000), { lane_hint: 'devin', lane_override: 'batch_session' }),
      batchClaimLinked('RQ-A', 'RQ-BATCH-2', iso(now - 90_000), { lane_hint: 'codex-personal', lane_override: 'batch_session' }),
      JSON.stringify({ event: 'launch', job: 'RQ-BATCH-2', repo: 'phantom', lane: 'claude', ts: iso(now - 80_000) }),
      // Two claims under one session id before its launch: the member's
      // newest row supersedes, so the single launch counts once.
      batchClaimLinked('RQ-B', 'RQ-BATCH-3', iso(now - 70_000), { lane_hint: 'devin', lane_override: 'batch_session' }),
      batchClaimLinked('RQ-B', 'RQ-BATCH-3', iso(now - 65_000), { lane_hint: 'gemini', lane_override: 'batch_session' }),
      JSON.stringify({ event: 'launch', job: 'RQ-BATCH-3', repo: 'phantom', lane: 'claude', ts: iso(now - 60_000) }),
      // The member's batch claim dies with its session; a solo dedupe claim
      // and launch then count the job exactly once.
      batchClaimLinked('RQ-C', 'RQ-BATCH-4', iso(now - 30_000), { lane_hint: 'devin', lane_override: 'batch_session' }),
      JSON.stringify({ event: 'launch_terminal', job: 'RQ-BATCH-4', repo: 'phantom', lane: 'claude', ts: iso(now - 25_000), reason: 'launcher-exited' }),
      claim('RQ-C', iso(now - 20_000), { launch_dedupe: true, lane_hint: 'devin', lane_override: 'preferred_lane_fallback' }),
      JSON.stringify({ event: 'launch', job: 'RQ-C', repo: 'phantom', lane: 'claude', ts: iso(now - 10_000) }),
    ].join('\n');

    expect(foldClaimOverrides(journal, now, 24)).toMatchObject({
      claimed: 3, overridden: 3,
      byReason: { batch_session: 2, preferred_lane_fallback: 1 },
      lanes: [
        { from: 'codex-personal', to: 'claude', reason: 'batch_session', claims: 1 },
        { from: 'devin', to: 'claude', reason: 'preferred_lane_fallback', claims: 1 },
        { from: 'gemini', to: 'claude', reason: 'batch_session', claims: 1 },
      ],
    });
  });

  it('applies the report window to the batch launch receipt, not the member claims', () => {
    const batchClaimLinked = (job: string, batch: string, ts: string, extra: Record<string, unknown> = {}) =>
      JSON.stringify({ event: 'batch_claim', job, batch, repo: 'phantom', lane: 'claude', tier: 'work', ts, ...extra });
    const journal = [
      // Member claims just before the window still count when the session
      // launch lands inside it — the same rule dedupe reservations follow.
      batchClaimLinked('RQ-A', 'RQ-BATCH-1', iso(now - 24 * 3_600_000 - 1), { lane_hint: 'devin', lane_override: 'batch_session' }),
      JSON.stringify({ event: 'launch', job: 'RQ-BATCH-1', repo: 'phantom', lane: 'claude', ts: iso(now - 24 * 3_600_000) }),
      // A launch outside the window confirms nothing inside it.
      batchClaimLinked('RQ-B', 'RQ-BATCH-2', iso(now - 30 * 3_600_000), { lane_hint: 'devin', lane_override: 'batch_session' }),
      JSON.stringify({ event: 'launch', job: 'RQ-BATCH-2', repo: 'phantom', lane: 'claude', ts: iso(now - 25 * 3_600_000) }),
    ].join('\n');

    expect(foldClaimOverrides(journal, now, 24)).toMatchObject({ claimed: 1, overridden: 1 });
  });

  it('marks a tail-truncated ledger as a lower bound', () => {
    const journal = claim('RQ-A', iso(now - 1000));
    expect(foldClaimOverrides(journal, now, 24, true)).toMatchObject({ available: true, truncated: true, claimed: 1 });
    expect(foldClaimOverrides(null, now, 24, true)).toEqual({ available: false, truncated: false, claimed: null, overridden: null, unclaimedLaunches: null, byReason: {}, lanes: [] });
    expect(foldClaimOverrides('', now, 24)).toEqual({ available: true, truncated: false, claimed: 0, overridden: 0, unclaimedLaunches: 0, byReason: {}, lanes: [] });
  });

  it('counts launch receipts no claim record covers as unclaimedLaunches', () => {
    const launch = (job: string, at: number, lane = 'claude') =>
      JSON.stringify({ event: 'launch', job, ts: iso(at), lane });
    const journal = [
      // A dispatcher predating claim journaling writes launch receipts only:
      // real launch activity the override fold cannot attribute.
      launch('RQ-A', now - 100_000),
      launch('RQ-B', now - 90_000, 'codex-cmp'),
      // A failed spawn is not a launch; the synthetic batch session receipt is
      // excluded like its claim; out-of-window, future-adjacent and malformed
      // receipts never count.
      JSON.stringify({ event: 'launch_terminal', job: 'RQ-C', ts: iso(now - 80_000), lane: 'claude' }),
      launch('RQ-BATCH-9', now - 70_000),
      launch('RQ-D', now - 25 * 3_600_000),
      JSON.stringify({ event: 'launch', job: 'RQ-E', ts: iso(now - 60_000), lane: 'bad lane!' }),
      // A reservation-confirmed launch counts as claimed, not unclaimed.
      claim('RQ-F', iso(now - 50_000), { launch_dedupe: true }),
      launch('RQ-F', now - 40_000),
    ].join('\n');
    expect(foldClaimOverrides(journal, now, 24)).toMatchObject({
      claimed: 1, overridden: 0, unclaimedLaunches: 2,
    });
  });
});

describe('foldDecisionOutcomes', () => {
  const now = 1_800_000_000_000;
  const t = now / 1000;
  const iso = (ms: number) => new Date(ms).toISOString();
  const decision = (job: string, ts: number, extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      schema: 'work-market.v1', event: 'route_decision', job, ts,
      chosen_lane: 'claude', preferred_lane: 'codex-personal',
      override: { from: 'codex-personal', to: 'claude', reason: 'preferred_lane_fallback' },
      ...extra,
    });
  const outcome = (job: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ event: 'finish', job, phase: 'MERGED', ts: iso(now - 500), ...extra });

  it('joins each decided job to its recorded outcome, grouped by how the hint fared', () => {
    const market = [
      // hinted: chose the declared preferred lane, merged.
      decision('RQ-H', t - 500, { chosen_lane: 'codex-personal', preferred_lane: 'codex-personal', override: null, work_class: 'judgment' }),
      // overridden: left the hint with a recorded reason; merged then reverted.
      decision('RQ-O', t - 400, { work_class: 'standard' }),
      // open: no declared preference; closed without a merge.
      decision('RQ-P', t - 300, { preferred_lane: null, override: null, work_class: 'bulk' }),
      // unrouted: latest decision chose no lane.
      decision('RQ-U', t - 200, { chosen_lane: null, preferred_lane: null, override: null }),
      // unexplained: left a declared preference with no well-formed override record.
      decision('RQ-X', t - 100, { chosen_lane: 'devin', preferred_lane: 'codex-personal', override: null }),
      // decided twice: only the latest in-window decision counts.
      decision('RQ-D', t - 900, { chosen_lane: 'devin', preferred_lane: 'codex-personal', override: { from: 'codex-personal', to: 'devin', reason: 'resource_fit' } }),
      decision('RQ-D', t - 50, { chosen_lane: 'codex-personal', preferred_lane: 'codex-personal', override: null }),
      // Out-of-window and non-decision rows never count.
      decision('RQ-OLD', t - 25 * 3600),
      unfedRow(t - 60, {}),
    ].join('\n');
    const jobs = [
      outcome('RQ-H'),
      outcome('RQ-O', { reverted: true }),
      outcome('RQ-P', { phase: 'CLOSED' }),
      // RQ-U and RQ-X have claim rows but no terminal state: unresolved.
      JSON.stringify({ event: 'claim', job: 'RQ-U', lane: 'claude', ts: iso(now - 400) }),
      JSON.stringify({ event: 'claim', job: 'RQ-X', lane: 'devin', ts: iso(now - 300) }),
      outcome('RQ-D'),
      // A job never decided does not join.
      outcome('RQ-NOPE'),
    ].join('\n');
    const report = foldDecisionOutcomes(market, jobs, now, 24);
    expect(report.available).toBe(true);
    expect(report.jobsAvailable).toBe(true);
    expect(report.jobsTruncated).toBe(false);
    expect(report.decided).toBe(6); // RQ-H, RQ-O, RQ-P, RQ-U, RQ-X, RQ-D
    expect(report.hinted).toEqual({ decided: 2, known: 2, merged: 2, unmerged: 0, reverted: 0, unresolved: 0 });
    expect(report.overridden).toEqual({ decided: 1, known: 1, merged: 1, unmerged: 0, reverted: 1, unresolved: 0 });
    expect(report.open).toEqual({ decided: 1, known: 1, merged: 0, unmerged: 1, reverted: 0, unresolved: 0 });
    expect(report.unrouted).toEqual({ decided: 1, known: 0, merged: 0, unmerged: 0, reverted: 0, unresolved: 1 });
    expect(report.unexplained).toEqual({ decided: 1, known: 0, merged: 0, unmerged: 0, reverted: 0, unresolved: 1 });
    expect(report.byReason).toEqual({ preferred_lane_fallback: 1 });
    expect(report.byClass).toEqual({
      judgment: { decided: 1, known: 1, merged: 1, unmerged: 0, reverted: 0, unresolved: 0 },
      standard: { decided: 1, known: 1, merged: 1, unmerged: 0, reverted: 1, unresolved: 0 },
      bulk: { decided: 1, known: 1, merged: 0, unmerged: 1, reverted: 0, unresolved: 0 },
      unclassified: { decided: 3, known: 1, merged: 1, unmerged: 0, reverted: 0, unresolved: 2 },
    });
  });

  it('keeps unresolved honest when the jobs ledger is absent, empty or truncated', () => {
    const market = decision('RQ-A', t - 100);
    const missing = foldDecisionOutcomes(market, null, now, 24, true);
    expect(missing).toMatchObject({ available: true, jobsAvailable: false, jobsTruncated: false, decided: 1 });
    expect(missing.overridden).toEqual({ decided: 1, known: 0, merged: 0, unmerged: 0, reverted: 0, unresolved: 1 });
    const empty = foldDecisionOutcomes(market, '', now, 24);
    expect(empty.jobsAvailable).toBe(true);
    expect(empty.overridden.unresolved).toBe(1);
    const truncated = foldDecisionOutcomes(market, outcome('RQ-A'), now, 24, true);
    expect(truncated.jobsTruncated).toBe(true);
    expect(truncated.overridden).toMatchObject({ decided: 1, merged: 1 });
  });

  it('uses only merge and revert evidence dated at or before the report time', () => {
    const market = [
      decision('RQ-MERGED', t - 100),
      decision('RQ-FUTURE', t - 100),
      decision('RQ-UNDATED', t - 100),
    ].join('\n');
    const jobs = [
      outcome('RQ-MERGED', { mergedAt: iso(now), reverted: true, revertedAt: iso(now + 1) }),
      outcome('RQ-MERGED', { phase: 'CLOSED', ts: iso(now + 1) }),
      outcome('RQ-FUTURE', { mergedAt: iso(now + 1) }),
      outcome('RQ-UNDATED', { ts: undefined }),
    ].join('\n');

    expect(foldDecisionOutcomes(market, jobs, now, 24).overridden).toEqual({
      decided: 3, known: 1, merged: 1, unmerged: 0, reverted: 0, unresolved: 2,
    });
  });

  it('uses the first parseable verdict stamp while preserving terminal timestamp precedence', () => {
    const market = ['RQ-MERGED', 'RQ-CLOSED', 'RQ-REVERTED', 'RQ-FUTURE']
      .map(job => decision(job, t - 100)).join('\n');
    const jobs = [
      outcome('RQ-MERGED', { mergedAt: 'invalid', ts: iso(now) }),
      outcome('RQ-CLOSED', { phase: 'CLOSED', closedAt: 'invalid', ts: 'invalid', at: iso(now) }),
      outcome('RQ-REVERTED', { reverted: true, reverted_at: 'invalid', revertedAt: iso(now) }),
      outcome('RQ-FUTURE', { mergedAt: iso(now + 1), ts: iso(now) }),
    ].join('\n');

    expect(foldDecisionOutcomes(market, jobs, now, 24).overridden).toEqual({
      decided: 4, known: 3, merged: 2, unmerged: 1, reverted: 1, unresolved: 1,
    });
  });

  it('joins only verdicts dated at or after each job’s latest decision', () => {
    const market = [
      decision('RQ-REQUEUED', t - 200),
      decision('RQ-REQUEUED', t - 100),
      decision('RQ-BOUNDARY', t - 50),
      decision('RQ-LATER', t - 40),
    ].join('\n');
    const jobs = [
      outcome('RQ-REQUEUED', { phase: 'CLOSED', closedAt: iso(now - 100_001) }),
      outcome('RQ-BOUNDARY', { mergedAt: iso(now - 50_000), revertedAt: iso(now - 50_001) }),
      outcome('RQ-LATER', { mergedAt: iso(now - 39_999), revertedAt: iso(now - 39_998) }),
    ].join('\n');

    expect(foldDecisionOutcomes(market, jobs, now, 24).overridden).toEqual({
      decided: 3, known: 2, merged: 2, unmerged: 0, reverted: 1, unresolved: 1,
    });
  });

  it('says when there is no market journal', () => {
    expect(foldDecisionOutcomes(null, outcome('RQ-A'), now, 24)).toMatchObject({
      available: false, jobsAvailable: true, decided: 0,
      hinted: { decided: 0 }, overridden: { decided: 0 }, open: { decided: 0 },
      unrouted: { decided: 0 }, unexplained: { decided: 0 }, byReason: {}, byClass: {},
    });
    expect(foldDecisionOutcomes('', '', now, 24)).toMatchObject({ available: true, jobsAvailable: true, decided: 0 });
  });
});

describe('foldRouteRejections', () => {
  const now = 1_800_000_000_000;
  const t = now / 1000;
  const rejected = (lane: string, ...codes: string[]) => ({ lane, reason_codes: codes });
  const decision = (job: string, ts: number, extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      schema: 'work-market.v1', event: 'route_decision', job, ts,
      chosen_lane: 'claude', preferred_lane: 'codex-personal', override: null,
      ...extra,
    });

  it("collapses to each job's latest decision and tallies rejected lanes by reason", () => {
    const journal = [
      // Same job decided twice: only the latest rejection set counts.
      decision('RQ-A', t - 300, { rejected_lanes: [rejected('devin', 'quota_exhausted')] }),
      decision('RQ-A', t - 60, { rejected_lanes: [rejected('codex-cmp', 'saturated'), rejected('devin', 'quota_exhausted', 'held')] }),
      decision('RQ-B', t - 120, { rejected_lanes: [rejected('codex-cmp', 'missing_capability'), rejected('devin', 'quota_exhausted')] }),
      // An unrouted decision still records why every lane was rejected.
      decision('RQ-C', t - 90, { chosen_lane: null, preferred_lane: null, reason_codes: ['no_runnable_lane'], rejected_lanes: [rejected('codex-cmp', 'held'), rejected('devin', 'provider_backoff')] }),
      // A routed decision with no rejected lanes contributes decided only.
      decision('RQ-D', t - 80, { rejected_lanes: [] }),
      // Out-of-window, future, malformed-ts, broken and non-decision rows never count.
      decision('RQ-OLD', t - 25 * 3600, { rejected_lanes: [rejected('devin', 'quota_exhausted')] }),
      decision('RQ-FUTURE', t + 3600, { rejected_lanes: [rejected('devin', 'quota_exhausted')] }),
      JSON.stringify({ schema: 'work-market.v1', event: 'route_decision', job: 'RQ-NOTS' }),
      '{"event":"route_decision" broken',
      unfedRow(t - 60, {}),
    ].join('\n');
    expect(foldRouteRejections(journal, now, 24)).toEqual({
      available: true,
      decided: 4, // RQ-A (latest), RQ-B, RQ-C, RQ-D
      unrouted: 1, // RQ-C
      lanes: [
        { lane: 'codex-cmp', jobs: 3, reasons: { saturated: 1, missing_capability: 1, held: 1 } },
        { lane: 'devin', jobs: 3, reasons: { quota_exhausted: 2, held: 1, provider_backoff: 1 } },
      ],
      // byReason counts each job once per reason across all its rejected lanes:
      // RQ-A contributes saturated+quota_exhausted+held, RQ-B missing_capability+quota_exhausted,
      // RQ-C held+provider_backoff — so quota_exhausted and held each reach 2.
      byReason: { quota_exhausted: 2, held: 2, saturated: 1, missing_capability: 1, provider_backoff: 1 },
    });
  });

  it('counts a job once per reason however many lanes rejected it for that reason', () => {
    const journal = [
      decision('RQ-A', t - 100, { rejected_lanes: [rejected('codex-cmp', 'quota_exhausted'), rejected('devin', 'quota_exhausted'), rejected('omlx', 'local_opt_in_required')] }),
      decision('RQ-B', t - 90, { rejected_lanes: [rejected('devin', 'quota_exhausted')] }),
    ].join('\n');
    const tally = foldRouteRejections(journal, now, 24);
    expect(tally.byReason).toEqual({ quota_exhausted: 2, local_opt_in_required: 1 });
    expect(tally.lanes).toEqual([
      { lane: 'devin', jobs: 2, reasons: { quota_exhausted: 2 } },
      { lane: 'codex-cmp', jobs: 1, reasons: { quota_exhausted: 1 } },
      { lane: 'omlx', jobs: 1, reasons: { local_opt_in_required: 1 } },
    ]);
  });

  it('counts fleet admission blocks instead of provisional lane rankings', () => {
    const journal = [
      decision('RQ-A', t - 120, { rejected_lanes: [rejected('devin', 'held')] }),
      decision('RQ-A', t - 60, {
        chosen_lane: null,
        reason_codes: ['healthy_capacity', 'global_admission'],
        rejected_lanes: [rejected('codex-cmp', 'saturated'), rejected('devin', 'lower_rank')],
      }),
      decision('RQ-B', t - 60, { chosen_lane: null, reason_codes: ['global_admission'] }),
      decision('RQ-C', t - 60, { rejected_lanes: [rejected('devin', 'held')] }),
    ].join('\n');
    expect(foldRouteRejections(journal, now, 24)).toEqual({
      available: true,
      decided: 3,
      unrouted: 2,
      byReason: { global_admission: 2, held: 1 },
      lanes: [{ lane: 'devin', jobs: 1, reasons: { held: 1 } }],
    });
    const report = {
      ...currentUnfed('{"lanes":{}}', ''),
      marketTruncated: false,
      history: foldUnfedHistory(journal, now, 24),
      overrides: foldMarketOverrides(journal, now, 24),
      claims: foldClaimOverrides(null, now, 24),
      decisionOutcomes: foldDecisionOutcomes(journal, null, now, 24),
      rejections: foldRouteRejections(journal.split('\n')[2]!, now, 24),
      reroutes: foldReroutes(journal, now, 24),
    };
    expect(renderUnfed(report)).toContain(
      'Last 24h: lane rejections across 1 decided job(s), 1 routed nowhere: global_admission 1',
    );
  });

  it('skips malformed rejected_lanes entries and reason codes, never guessing', () => {
    const journal = [
      decision('RQ-A', t - 100, {
        rejected_lanes: [
          'not-an-object',
          { lane: 'bad lane!', reason_codes: ['quota_exhausted'] },
          { lane: 'omlx' },                                  // no reason_codes array
          { lane: 'omlx', reason_codes: 'quota_exhausted' }, // reason_codes not an array
          { lane: 'claude', reason_codes: ['saturated'] }, // contradicts chosen_lane
          { lane: 'omlx', reason_codes: [] },
          { lane: 'codex-cmp', reason_codes: ['NOT_A_CODE'] },
          { lane: 'codex-cmp', reason_codes: ['also bad', 'quota_exhausted'] },
          { lane: 'codex-local', reason_codes: ['NOT_A_CODE'] },
          { lane: 'devin', reason_codes: ['quota_exhausted', 'quota_exhausted'] }, // dup code deduped
          { lane: 'devin', reason_codes: ['saturated'] },    // duplicate lane: first entry wins
        ],
      }),
      // rejected_lanes present but not an array records nothing.
      decision('RQ-B', t - 90, { rejected_lanes: 'quota_exhausted' }),
    ].join('\n');
    expect(foldRouteRejections(journal, now, 24)).toEqual({
      available: true,
      decided: 2,
      unrouted: 0,
      lanes: [
        { lane: 'codex-cmp', jobs: 1, reasons: { quota_exhausted: 1 } },
        { lane: 'devin', jobs: 1, reasons: { quota_exhausted: 1 } },
      ],
      // RQ-A hit quota_exhausted on two lanes but counts once; RQ-B recorded none.
      byReason: { quota_exhausted: 1 },
    });
  });

  it('says when there is no market journal', () => {
    expect(foldRouteRejections(null, now, 24)).toEqual({ available: false, decided: 0, unrouted: 0, lanes: [], byReason: {} });
    expect(foldRouteRejections('', now, 24)).toEqual({ available: true, decided: 0, unrouted: 0, lanes: [], byReason: {} });
  });
});

describe('foldReroutes', () => {
  const now = 1_800_000_000_000;
  const t = now / 1000;
  const reroute = (job: string, ts: number, extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      schema: 'work-market.v1', event: 'queue_reroute', job, ts,
      preferred_lane: 'codex-personal', target_lane: 'codex-cmp',
      deadline_at: '2026-11-28T00:00:00.000Z', running: 1, target: 4,
      reason_codes: ['resource_plan_under_target', 'expiring_included_quota'],
      ...extra,
    });

  it('counts every applied re-hint while collapsing jobs to distinct ids', () => {
    const journal = [
      reroute('RQ-A', t - 300),
      reroute('RQ-A', t - 200), // same job, same route: churn counts as two receipts
      reroute('RQ-B', t - 100, {
        preferred_lane: null, target_lane: 'claude',
        reason_codes: ['resource_plan_under_target', 'expiring_reset_bank'],
      }),
      // Out-of-window, future, broken and non-reroute rows never count.
      reroute('RQ-OLD', t - 25 * 3600),
      reroute('RQ-FUTURE', t + 1),
      '{"event":"queue_reroute" broken',
      unfedRow(t - 60, {}),
      JSON.stringify({ schema: 'work-market.v1', event: 'route_decision', job: 'RQ-D', ts: t - 50 }),
    ].join('\n');
    expect(foldReroutes(journal, now, 24)).toEqual({
      available: true,
      receipts: 3,
      jobs: 2,
      byReason: { expiring_included_quota: 2, expiring_reset_bank: 1 },
      costClassPinned: null,
      lanes: [
        { from: 'codex-personal', to: 'codex-cmp', reason: 'expiring_included_quota', receipts: 2, jobs: 1 },
        { from: null, to: 'claude', reason: 'expiring_reset_bank', receipts: 1, jobs: 1 },
      ],
    });
  });

  it('tracks distinct jobs per route separately from receipt churn', () => {
    const journal = [
      reroute('RQ-A', t - 300),
      reroute('RQ-A', t - 200, { target_lane: 'claude' }), // the same job moved again elsewhere
      reroute('RQ-B', t - 100),
    ].join('\n');
    const tally = foldReroutes(journal, now, 24);
    expect(tally).toMatchObject({ receipts: 3, jobs: 2 });
    expect(tally.lanes).toEqual([
      { from: 'codex-personal', to: 'codex-cmp', reason: 'expiring_included_quota', receipts: 2, jobs: 2 },
      { from: 'codex-personal', to: 'claude', reason: 'expiring_included_quota', receipts: 1, jobs: 1 },
    ]);
  });

  it('skips rows that fail the writer contract, never guessing', () => {
    const journal = [
      reroute('RQ-A', t - 100),
      JSON.stringify({ schema: 'other.v1', event: 'queue_reroute', job: 'RQ-B', ts: t - 90,
        preferred_lane: 'codex-personal', target_lane: 'codex-cmp', deadline_at: '2026-11-28T00:00:00.000Z',
        running: 1, target: 4, reason_codes: ['resource_plan_under_target', 'expiring_included_quota'] }),
      reroute('RQ-C', t - 90, { preferred_lane: undefined }), // key dropped by JSON: not a receipt
      reroute('RQ-D', t - 80, { preferred_lane: 'bad lane!' }),
      reroute('RQ-E', t - 80, { target_lane: 'bad lane!' }),
      reroute('RQ-F', t - 80, { deadline_at: 'not a date' }),
      reroute('RQ-G', t - 80, { running: -1 }),
      reroute('RQ-H', t - 80, { target: 1.5 }),
      reroute('RQ-I', t - 80, { reason_codes: 'expiring_included_quota' }),
      // The marker and an expiring_* code are both required.
      reroute('RQ-J', t - 80, { reason_codes: ['expiring_included_quota'] }),
      reroute('RQ-K', t - 80, { reason_codes: ['resource_plan_under_target'] }),
      reroute('RQ-L', t - 80, { reason_codes: ['resource_plan_under_target', 'not_expiring'] }),
      // Non-code entries are ignored; a valid pair still counts the row.
      reroute('RQ-M', t - 70, { reason_codes: ['resource_plan_under_target', 'BAD CODE', 'expiring_reset_bank'] }),
    ].join('\n');
    expect(foldReroutes(journal, now, 24)).toEqual({
      available: true,
      receipts: 2,
      jobs: 2,
      byReason: { expiring_included_quota: 1, expiring_reset_bank: 1 },
      costClassPinned: null,
      lanes: [
        { from: 'codex-personal', to: 'codex-cmp', reason: 'expiring_included_quota', receipts: 1, jobs: 1 },
        { from: 'codex-personal', to: 'codex-cmp', reason: 'expiring_reset_bank', receipts: 1, jobs: 1 },
      ],
    });
  });

  it('tallies each expiring code a receipt records under its own reason', () => {
    const journal = reroute('RQ-A', t - 100, {
      reason_codes: ['resource_plan_under_target', 'expiring_included_quota', 'expiring_reset_bank'],
    });
    expect(foldReroutes(journal, now, 24)).toEqual({
      available: true, receipts: 1, jobs: 1,
      byReason: { expiring_included_quota: 1, expiring_reset_bank: 1 },
      costClassPinned: null,
      lanes: [
        { from: 'codex-personal', to: 'codex-cmp', reason: 'expiring_included_quota', receipts: 1, jobs: 1 },
        { from: 'codex-personal', to: 'codex-cmp', reason: 'expiring_reset_bank', receipts: 1, jobs: 1 },
      ],
    });
  });

  it('includes both window endpoints and excludes slightly future receipts', () => {
    const journal = [
      reroute('RQ-A', t - 24 * 3600),
      reroute('RQ-B', t - 24 * 3600 - 1),
      reroute('RQ-C', t),
      reroute('RQ-D', t + 0.5),
    ].join('\n');
    expect(foldReroutes(journal, now, 24)).toMatchObject({ receipts: 2, jobs: 2 });
  });

  it('counts re-hints that pinned a metered-permitting cost ceiling, unknown when undisclosed', () => {
    const pin = { max_cost_class_after: 'included' };
    const journal = [
      // Undeclared ceiling (null) and explicit 'metered' both permitted
      // metered lanes before the rewrite — both count as pinned.
      reroute('RQ-A', t - 300, { ...pin, max_cost_class_before: null }),
      reroute('RQ-B', t - 200, { ...pin, max_cost_class_before: 'metered' }),
      // An 'included' ceiling already excluded metered — disclosed but not pinned.
      reroute('RQ-C', t - 100, { ...pin, max_cost_class_before: 'included' }),
      // Pre-disclosure receipts carry neither field: they count as receipts
      // but leave the pin tally to the disclosing rows only.
      reroute('RQ-D', t - 90),
      // Malformed disclosures are ignored, never guessed: a before value
      // outside the market's cost classes, a missing or unknown after.
      reroute('RQ-E', t - 80, { max_cost_class_before: 'bogus', max_cost_class_after: 'included' }),
      reroute('RQ-F', t - 70, { max_cost_class_before: 'metered' }),
      reroute('RQ-G', t - 60, { max_cost_class_before: 'metered', max_cost_class_after: 'bogus' }),
      reroute('RQ-H', t - 50, { max_cost_class_before: 5, max_cost_class_after: 'included' }),
    ].join('\n');
    const tally = foldReroutes(journal, now, 24);
    expect(tally).toMatchObject({ receipts: 8, jobs: 8, costClassPinned: 2 });
    // Every receipt predating the disclosure leaves the tally unknown.
    expect(foldReroutes(reroute('RQ-A', t - 100), now, 24).costClassPinned).toBeNull();
    // Disclosed receipts that pinned nothing still report a real zero.
    expect(foldReroutes(reroute('RQ-A', t - 100, { ...pin, max_cost_class_before: 'included' }), now, 24).costClassPinned).toBe(0);
    const report = {
      ...currentUnfed('{"lanes":{}}', ''),
      marketTruncated: false,
      history: foldUnfedHistory('', now, 24),
      overrides: foldMarketOverrides('', now, 24),
      claims: foldClaimOverrides('', now, 24),
      decisionOutcomes: foldDecisionOutcomes('', '', now, 24),
      rejections: foldRouteRejections('', now, 24),
      reroutes: tally,
    };
    expect(renderUnfed(report).join('\n')).toContain(
      "2 re-hint(s) also pinned max_cost_class to 'included' — those jobs can no longer fall back to metered lanes.",
    );
  });

  it('says when there is no history file', () => {
    expect(foldReroutes(null, now, 24)).toEqual({ available: false, receipts: 0, jobs: 0, byReason: {}, lanes: [], costClassPinned: null });
    expect(foldReroutes('', now, 24)).toEqual({ available: true, receipts: 0, jobs: 0, byReason: {}, lanes: [], costClassPinned: null });
  });
});

describe('prototype-named journal reason codes', () => {
  // MARKET_REASON_CODE admits 'constructor' — the one Object.prototype member
  // matching its shape. Every reason tally must count it as an own numeric
  // key: a plain-object tally that resolves the inherited constructor through
  // `in`/`!== undefined`/`?? 0` reads writes "function Object() { [native
  // code] }1" — a string — into a field fleet.unfed.v1 types as numbers.
  const now = 1_800_000_000_000;
  const t = now / 1000;

  it('foldUnfedHistory tallies a constructor blocked code numerically across ticks', () => {
    const lane = { unfed: true, headroom: 2, waiting_elsewhere: 2, blocked: { constructor: 1, saturated: 1 } };
    const text = [unfedRow(t - 120, { claude: lane }), unfedRow(t - 60, { claude: lane })].join('\n');
    const history = foldUnfedHistory(text, now, 24);
    expect(history.lanes).toEqual([
      { lane: 'claude', unfedTicks: 2, slotTicks: 4, lastUnfedAt: new Date((t - 60) * 1000).toISOString(),
        blocked: { constructor: 2, saturated: 2 } },
    ]);
    expect(typeof history.lanes[0]!.blocked['constructor']).toBe('number');
  });

  it('foldMarketOverrides and foldDecisionOutcomes tally a constructor override reason numerically', () => {
    const decision = JSON.stringify({
      schema: 'work-market.v1', event: 'route_decision', job: 'RQ-A', ts: t - 60,
      chosen_lane: 'claude', preferred_lane: 'codex-personal',
      override: { from: 'codex-personal', to: 'claude', reason: 'constructor' },
    });
    expect(foldMarketOverrides(decision, now, 24)).toEqual({
      available: true, decided: 1, overridden: 1,
      byReason: { constructor: 1 },
      lanes: [{ from: 'codex-personal', to: 'claude', reason: 'constructor', jobs: 1 }],
    });
    expect(foldDecisionOutcomes(decision, null, now, 24).byReason).toEqual({ constructor: 1 });
  });

  it('foldClaimOverrides tallies a constructor lane_override numerically', () => {
    const claim = JSON.stringify({
      event: 'claim', job: 'RQ-B', repo: 'phantom', lane: 'claude', tier: 'work',
      ts: new Date(now - 100_000).toISOString(),
      lane_hint: 'devin', lane_override: 'constructor',
    });
    expect(foldClaimOverrides(claim, now, 24)).toEqual({
      available: true, truncated: false,
      claimed: 1, overridden: 1, unclaimedLaunches: 0,
      byReason: { constructor: 1 },
      lanes: [{ from: 'devin', to: 'claude', reason: 'constructor', claims: 1 }],
    });
  });

  it('foldRouteRejections tallies constructor rejection codes numerically per lane and per job', () => {
    const decision = JSON.stringify({
      schema: 'work-market.v1', event: 'route_decision', job: 'RQ-A', ts: t - 60,
      chosen_lane: 'claude', preferred_lane: 'codex-personal', override: null,
      rejected_lanes: [
        { lane: 'devin', reason_codes: ['constructor', 'quota_exhausted'] },
        { lane: 'codex-cmp', reason_codes: ['constructor'] },
      ],
    });
    expect(foldRouteRejections(decision, now, 24)).toEqual({
      available: true, decided: 1, unrouted: 0,
      lanes: [
        { lane: 'codex-cmp', jobs: 1, reasons: { constructor: 1 } },
        { lane: 'devin', jobs: 1, reasons: { constructor: 1, quota_exhausted: 1 } },
      ],
      // The job counts once per reason across both rejected lanes.
      byReason: { constructor: 1, quota_exhausted: 1 },
    });
  });

  it('currentUnfed tallies a constructor derived code numerically', () => {
    const status = JSON.stringify({ lanes: { claude: { running: 0, target: 2, held: false } } });
    const ready = 'RQ-A\tphantom\tclaude\twork\t/q/prompts/RQ-A.md\n';
    const report = currentUnfed(status, ready, {
      slots: '{}', nowMs: now, emptySkips: new Map([['RQ-A', 'constructor']]),
    });
    const claude = report.resources.find(r => r.lane === 'claude')!;
    expect(claude.hintedBlocked).toEqual({ constructor: 1 });
    expect(typeof claude.hintedBlocked?.['constructor']).toBe('number');
  });
});

describe('phm fleet unfed', () => {
  it('is registered as a fleet verb', async () => {
    const mod = await FLEET_SUBCOMMAND_LOADERS.unfed!();
    expect(mod.cmdFleetUnfed).toBe(cmdFleetUnfed);
  });

  it('prints usage for --help and rejects unknown or out-of-range arguments', async () => {
    const help = await run(['--help']);
    expect(help.code).toBe(0);
    expect(help.lines[0]).toContain('Usage: phm fleet unfed');
    // --help/-h answer wherever they sit in argv — the same contract the
    // contributor-facing fleet verbs keep — so `--json --help` or
    // `--window 24 --help` prints usage instead of a usage-error refusal.
    for (const args of [['--help', '--json'], ['--json', '--help'], ['--window', '24', '--help'], ['-h', '--json']]) {
      const flagged = await run(args);
      expect(flagged.code).toBe(0);
      expect(flagged.lines[0]).toContain('Usage: phm fleet unfed');
      expect(flagged.errors).toBe(0);
      vi.restoreAllMocks();
    }
    for (const args of [['--nope'], ['--window'], ['--window', '0'], ['--window', '169'], ['--window', 'abc'],
      ['--window='], ['--window=0'], ['--window=169'], ['--window=abc'], ['--window=1', '--window=2'], ['--json=x'], ['--json', '--json']]) {
      const bad = await run(args);
      expect(bad.code).toBe(2);
      expect(bad.errors).toBe(1);
      vi.restoreAllMocks();
    }
  });

  it('answers --json usage refusals with the report envelope on stdout', async () => {
    // --json can sit after the flag that fails, so the envelope must read it
    // off raw argv — the same rule fleet supply's work mode follows.
    for (const args of [['--json', '--window', 'abc'], ['--window', '0', '--json'], ['--json', '--nope'], ['--json', '--json']]) {
      const bad = await run(args);
      expect(bad.code).toBe(2);
      expect(JSON.parse(bad.lines[0]!)).toMatchObject({ schema: 'fleet.unfed.v1', readOnly: true, error: expect.stringContaining('Usage: phm fleet unfed') });
      expect(bad.errors).toBe(1);
      vi.restoreAllMocks();
    }
    // Text mode keeps the refusal on stderr and prints nothing to stdout.
    const text = await run(['--window', 'abc']);
    expect(text.code).toBe(2);
    expect(text.lines).toEqual([]);
    expect(text.errors).toBe(1);
  });

  it('exits 2 with a typed error when status.json is missing or malformed', async () => {
    const missing = await run();
    expect(missing.code).toBe(2);
    expect(JSON.parse(missing.lines[0]!)).toMatchObject({ schema: 'fleet.unfed.v1', readOnly: true, error: expect.any(String) });
    vi.restoreAllMocks();
    writeFileSync(join(dir, 'queue', 'status.json'), '{"lanes":[]}');
    expect((await run([])).code).toBe(2);
  });

  it('names the status path and the no-dispatcher case when status.json is absent', async () => {
    const statusPath = join(dir, 'queue', 'status.json');
    const missing = await run();
    expect(missing.code).toBe(2);
    const payload = JSON.parse(missing.lines[0]!);
    expect(payload).toMatchObject({ schema: 'fleet.unfed.v1', readOnly: true });
    expect(payload.error).toContain(statusPath);
    expect(payload.error).toMatch(/no fleet publishing|no dispatcher/i);
    vi.restoreAllMocks();
    const text = await run([]);
    expect(text.code).toBe(2);
    expect(text.lines.join('\n')).toContain(statusPath);
  });

  it('distinguishes a malformed status.json from an absent one', async () => {
    writeFileSync(join(dir, 'queue', 'status.json'), 'not json{');
    const bad = await run();
    expect(bad.code).toBe(2);
    expect(JSON.parse(bad.lines[0]!).error).toContain('not a valid dispatchd status document');
    vi.restoreAllMocks();
    writeFileSync(join(dir, 'queue', 'status.json'), '{"lanes":[]}');
    const wrongShape = await run();
    expect(wrongShape.code).toBe(2);
    expect(JSON.parse(wrongShape.lines[0]!).error).toContain('not a valid dispatchd status document');
  });

  it.each(['missing', 'unreadable'])('preserves unknown queue counts when ready.tsv is %s', async unavailable => {
    writeFileSync(join(dir, 'queue', 'status.json'), JSON.stringify({
      schema: 'dispatchd.status.v1', last_tick: new Date().toISOString(), lanes: LANES,
    }));
    const ready = join(dir, 'queue', 'ready.tsv');
    if (unavailable === 'unreadable') mkdirSync(ready);

    const result = await run();
    expect(result.code).toBe(2);
    expect(JSON.parse(result.lines[0]!)).toMatchObject({
      statusFresh: true, waiting: null, invalidRows: null, unfedSlots: null, unfedLanes: [],
      resources: expect.arrayContaining([
        expect.objectContaining({ lane: 'codex-cmp', headroom: 3, readyHinted: null, waitingElsewhere: null, unfed: null }),
        expect.objectContaining({ lane: 'devin', unfed: false }),
      ]),
    });
    vi.restoreAllMocks();
    expect((await run([])).lines.join('\n')).toContain('Unfed capacity unknown: unknown rows waiting.');

    vi.restoreAllMocks();
    rmSync(ready, { recursive: true, force: true });
    writeFileSync(ready, '');
    const empty = await run();
    expect(JSON.parse(empty.lines[0]!)).toMatchObject({ waiting: 0, invalidRows: 0, unfedSlots: 0 });
  });

  it.each(['missing', 'unreadable'])('reports unknown claim counts through the CLI for a %s jobs ledger', async unavailable => {
    writeFileSync(join(dir, 'queue', 'status.json'), JSON.stringify({
      schema: 'dispatchd.status.v1', last_tick: new Date().toISOString(), lanes: LANES,
    }));
    writeFileSync(join(dir, 'queue', 'ready.tsv'), '');
    const ledger = join(dir, 'metrics', 'jobs.jsonl');
    if (unavailable === 'unreadable') mkdirSync(ledger);

    const json = await run();
    expect(JSON.parse(json.lines[0]!)).toMatchObject({
      claims: { available: false, claimed: null, overridden: null },
    });
    vi.restoreAllMocks();
    expect((await run([])).lines.join('\n')).toContain('claim counts unknown');

    vi.restoreAllMocks();
    if (unavailable === 'unreadable') rmSync(ledger, { recursive: true });
    writeFileSync(ledger, '');
    const empty = await run();
    expect(JSON.parse(empty.lines[0]!)).toMatchObject({
      claims: { available: true, claimed: 0, overridden: 0 },
    });
  });

  it('preserves published unfed counts when ready.tsv is unavailable', () => {
    const report = currentUnfed(JSON.stringify({
      lanes: LANES,
      unfed_capacity: { waiting: 2, lanes: { 'codex-cmp': { waiting_elsewhere: 2 } } },
    }), null);
    expect(report).toMatchObject({
      source: 'dispatcher', waiting: 2, invalidRows: null, unfedSlots: 2, unfedLanes: ['codex-cmp'],
      resources: expect.arrayContaining([
        expect.objectContaining({ lane: 'codex-cmp', readyHinted: null, waitingElsewhere: 2, unfed: true }),
      ]),
    });
  });

  it('reports utilization, unfed lanes and windowed history from the runs directory', async () => {
    writeFileSync(join(dir, 'queue', 'status.json'), JSON.stringify({
      schema: 'dispatchd.status.v1', last_tick: new Date().toISOString(), lanes: LANES,
    }));
    writeFileSync(join(dir, 'queue', 'ready.tsv'), READY);
    const t = Date.now() / 1000;
    writeFileSync(join(dir, 'metrics', 'work-market.jsonl'), [
      unfedRow(t - 600, { 'codex-cmp': { unfed: true, headroom: 2, waiting_elsewhere: 4, blocked: { missing_capability: 4 } } }),
      unfedRow(t - 3 * 3600, { 'codex-cmp': { unfed: true, headroom: 1, waiting_elsewhere: 1, blocked: {} } }),
      decisionRow('RQ-M1', t - 500),
      decisionRow('RQ-M2', t - 400),
      // RQ-M1's latest decision also records the lanes it rejected and why.
      JSON.stringify({ schema: 'work-market.v1', event: 'route_decision', job: 'RQ-M1', ts: t - 100, chosen_lane: 'claude', preferred_lane: 'codex-personal', override: null,
        rejected_lanes: [{ lane: 'codex-cmp', reason_codes: ['saturated'] }, { lane: 'devin', reason_codes: ['quota_exhausted'] }] }),
      // Leader re-hints: RQ-R1 moved twice (churn), RQ-R2 once from an open hint.
      rerouteRow('RQ-R1', t - 500),
      rerouteRow('RQ-R1', t - 200, { preferred_lane: 'claude', target_lane: 'devin' }),
      rerouteRow('RQ-R2', t - 300, {
        preferred_lane: null, target_lane: 'codex-cmp',
        reason_codes: ['resource_plan_under_target', 'expiring_reset_bank'],
      }),
      // Outside the one-hour JSON window but inside the text run's 24h window.
      rerouteRow('RQ-R3', t - 3700),
    ].join('\n') + '\n');
    const claimTs = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();
    writeFileSync(join(dir, 'metrics', 'jobs.jsonl'), [
      JSON.stringify({ event: 'claim', job: 'RQ-J1', repo: 'phantom', lane: 'claude', tier: 'work', ts: claimTs(50_000) }),
      JSON.stringify({ event: 'batch_claim', job: 'RQ-J2', batch: 'B-1', repo: 'phantom', lane: 'claude', tier: 'work', ts: claimTs(40_000), lane_hint: 'devin', lane_override: 'batch_session' }),
      JSON.stringify({ event: 'claim', job: 'RQ-J3', repo: 'phantom', lane: 'codex-cmp', tier: 'work', ts: claimTs(30_000), lane_hint: 'codex-personal', lane_override: 'preferred_lane_fallback' }),
      JSON.stringify({ event: 'claim', job: 'RQ-J4', repo: 'phantom', lane: 'devin', tier: 'work', ts: claimTs(3_700_000) }),
      // Recorded outcomes for the two decided jobs: RQ-M1 merged, RQ-M2 closed unmerged.
      JSON.stringify({ event: 'finish', job: 'RQ-M1', phase: 'MERGED', ts: claimTs(20_000) }),
      JSON.stringify({ event: 'finish', job: 'RQ-M2', phase: 'CLOSED', ts: claimTs(10_000) }),
    ].join('\n') + '\n');
    const json = await run(['--json', '--window', '1']);
    expect(json.code).toBe(1);
    const report = JSON.parse(json.lines[0]!);
    // --window=<hours> is the inline spelling of the same flag; it reports the
    // identical window the separate form does.
    vi.restoreAllMocks();
    const eqJson = await run(['--json', '--window=1']);
    expect(eqJson.code).toBe(json.code);
    expect(JSON.parse(eqJson.lines[0]!).history.windowHours).toBe(1);
    expect(report).toMatchObject({
      schema: 'fleet.unfed.v1', readOnly: true, source: 'derived',
      unfedLanes: ['codex-cmp'], unfedSlots: 3,
      statusAsOf: expect.any(String), statusFresh: true,
    });
    expect(report.marketTruncated).toBe(false);
    expect(report.history).toMatchObject({ windowHours: 1, available: true, ticks: 1 });
    expect(report.history.lanes[0]).toMatchObject({ lane: 'codex-cmp', unfedTicks: 1, slotTicks: 2 });
    // RQ-M1's latest in-window decision ran on-hint; only RQ-M2 counts as overridden.
    expect(report.overrides).toEqual({
      available: true, decided: 2, overridden: 1,
      byReason: { preferred_lane_fallback: 1 },
      lanes: [{ from: 'codex-personal', to: 'claude', reason: 'preferred_lane_fallback', jobs: 1 }],
    });
    // Claims count launch events in the window: RQ-J4 is outside it, RQ-J1 ran on-hint.
    expect(report.claims).toEqual({
      available: true, truncated: false, claimed: 3, overridden: 2, unclaimedLaunches: 0,
      byReason: { batch_session: 1, preferred_lane_fallback: 1 },
      lanes: [
        { from: 'codex-personal', to: 'codex-cmp', reason: 'preferred_lane_fallback', claims: 1 },
        { from: 'devin', to: 'claude', reason: 'batch_session', claims: 1 },
      ],
    });
    // Decision outcomes join the same two decided jobs to their finish rows:
    // RQ-M1's latest decision left its preference with no override record
    // (unexplained) and merged; RQ-M2 recorded an override and closed unmerged.
    expect(report.decisionOutcomes).toEqual({
      available: true, jobsAvailable: true, jobsTruncated: false, decided: 2,
      hinted: { decided: 0, known: 0, merged: 0, unmerged: 0, reverted: 0, unresolved: 0 },
      overridden: { decided: 1, known: 1, merged: 0, unmerged: 1, reverted: 0, unresolved: 0 },
      open: { decided: 0, known: 0, merged: 0, unmerged: 0, reverted: 0, unresolved: 0 },
      unrouted: { decided: 0, known: 0, merged: 0, unmerged: 0, reverted: 0, unresolved: 0 },
      unexplained: { decided: 1, known: 1, merged: 1, unmerged: 0, reverted: 0, unresolved: 0 },
      byReason: { preferred_lane_fallback: 1 },
      byClass: { unclassified: { decided: 2, known: 2, merged: 1, unmerged: 1, reverted: 0, unresolved: 0 } },
    });
    // Only RQ-M1's latest decision recorded rejected_lanes; RQ-M2's did not.
    expect(report.rejections).toEqual({
      available: true, decided: 2, unrouted: 0,
      lanes: [
        { lane: 'codex-cmp', jobs: 1, reasons: { saturated: 1 } },
        { lane: 'devin', jobs: 1, reasons: { quota_exhausted: 1 } },
      ],
      byReason: { saturated: 1, quota_exhausted: 1 },
    });
    // The one-hour window keeps the three recent re-hints and drops RQ-R3.
    expect(report.reroutes).toEqual({
      available: true, receipts: 3, jobs: 2,
      byReason: { expiring_included_quota: 2, expiring_reset_bank: 1 },
      costClassPinned: null,
      lanes: [
        { from: null, to: 'codex-cmp', reason: 'expiring_reset_bank', receipts: 1, jobs: 1 },
        { from: 'claude', to: 'devin', reason: 'expiring_included_quota', receipts: 1, jobs: 1 },
        { from: 'codex-personal', to: 'codex-cmp', reason: 'expiring_included_quota', receipts: 1, jobs: 1 },
      ],
    });
    vi.restoreAllMocks();
    const text = await run([]);
    expect(text.code).toBe(1);
    const body = text.lines.join('\n');
    expect(body).toContain('codex-cmp  1/4 running (25%), 1 hinted here  UNFED: 3 free, 3 rows waiting elsewhere');
    expect(body).toContain('devin  0/3 running (0%), 0 hinted here  HELD');
    expect(body).toContain('Up to 3 unfed slots across codex-cmp; 4 rows waiting.');
    expect(body).toContain('Last 24h: 2 tick(s) left capacity unfed.');
    expect(body).toContain('codex-cmp: 2 tick(s), 3 slot-tick(s) lost (missing_capability 4)');
    expect(body).toContain('Last 24h: 2 job(s) decided, 1 left their hinted lane.');
    expect(body).toContain('override reasons: preferred_lane_fallback 1');
    expect(body).toContain('codex-personal -> claude (preferred_lane_fallback): 1 job(s)');
    // The text run uses the default 24h window, so RQ-J4 (62 min old) counts as a claim too.
    expect(body).toContain('Last 24h: 4 claim(s) launched, 2 left their hinted lane.');
    expect(body).toContain('claim override reasons: batch_session 1, preferred_lane_fallback 1');
    expect(body).toContain('codex-personal -> codex-cmp (preferred_lane_fallback): 1 claim(s)');
    expect(body).toContain('devin -> claude (batch_session): 1 claim(s)');
    expect(body).toContain('Last 24h: outcomes for 2 decided job(s): 1 merged, 1 unmerged, 0 unresolved.');
    expect(body).toContain('overridden: 1 decided, 0 merged, 1 unmerged, 0 unresolved');
    expect(body).toContain('unexplained: 1 decided, 1 merged, 0 unmerged, 0 unresolved');
    // Neither decision row recorded a work_class, so the per-class split
    // lands entirely under 'unclassified' — still printed, never dropped.
    expect(body).toContain('  class unclassified: 2 decided, 1 merged, 1 unmerged, 0 unresolved');
    expect(body).toContain('Last 24h: lane rejections across 2 decided job(s): quota_exhausted 1, saturated 1');
    expect(body).toContain('codex-cmp: 1 job(s) rejected (saturated 1)');
    expect(body).toContain('devin: 1 job(s) rejected (quota_exhausted 1)');
    // The 24h text window also counts RQ-R3: four receipts over three jobs.
    expect(body).toContain('Last 24h: 4 queue re-hint(s) moved 3 job(s) toward expiring-quota lanes.');
    expect(body).toContain('re-hint reasons: expiring_included_quota 3, expiring_reset_bank 1');
    expect(body).toContain('open -> codex-cmp (expiring_reset_bank): 1 re-hint(s)');
    expect(body).toContain('claude -> devin (expiring_included_quota): 1 re-hint(s)');
    expect(body).toContain('codex-personal -> codex-cmp (expiring_included_quota): 2 re-hint(s)');
  });

  it('labels window folds built from a truncated work-market journal', async () => {
    writeFileSync(join(dir, 'queue', 'status.json'), '{"lanes":{}}');
    const market = join(dir, 'metrics', 'work-market.jsonl');
    writeFileSync(market, decisionRow('RQ-OLDER', Date.now() / 1000 - 60) + '\n');
    truncateSync(market, 32 * 1024 * 1024);
    appendFileSync(market, '\n' + decisionRow('RQ-RETAINED', Date.now() / 1000 - 30) + '\n');

    const json = await run();
    expect(JSON.parse(json.lines[0]!)).toMatchObject({
      marketTruncated: true,
      history: { available: true, ticks: 0 },
      overrides: { available: true, decided: 1 },
    });
    vi.restoreAllMocks();
    const text = await run([]);
    expect(text.lines.join('\n')).toContain('Last 24h: work-market journal tail only.');
  });

  it('exits 0 with no unfed capacity and no history file', async () => {
    writeFileSync(join(dir, 'queue', 'status.json'), JSON.stringify({
      schema: 'dispatchd.status.v1', last_tick: new Date().toISOString(),
      lanes: { a: { running: 2, target: 2 } },
    }));
    writeFileSync(join(dir, 'queue', 'ready.tsv'), '');
    const result = await run([]);
    expect(result.code).toBe(0);
    expect(result.lines).toEqual([
      'a  2/2 running (100%), 0 hinted here',
      'No unfed capacity: 0 rows waiting.',
      'Derived from lane counts and ready.tsv hints: this dispatcher does not publish reasons.',
      'Last 24h: no metrics/work-market.jsonl history.',
      'Last 24h: claim counts unknown — metrics/jobs.jsonl is missing or unreadable.',
    ]);
  });

  it('returns an unknown live verdict for stale status and preserves counts in both formats', async () => {
    const staleTick = new Date(Date.now() - 10 * 60_000).toISOString();
    writeFileSync(join(dir, 'queue', 'status.json'), JSON.stringify({
      schema: 'dispatchd.status.v1', last_tick: staleTick, lanes: LANES,
    }));
    writeFileSync(join(dir, 'queue', 'ready.tsv'), READY);
    const json = await run(['--json']);
    expect(json.code).toBe(2);
    const report = JSON.parse(json.lines[0]!);
    expect(report).toMatchObject({ statusAsOf: staleTick, statusFresh: false, unfedLanes: ['codex-cmp'] });
    vi.restoreAllMocks();
    const text = await run([]);
    expect(text.code).toBe(2);
    expect(text.lines.join('\n')).toContain(`Status snapshot is stale: last dispatcher tick ${staleTick}`);
    expect(text.lines.join('\n')).toContain('Up to 3 unfed slots across codex-cmp');
  });

  it.each([
    ['missing', undefined],
    ['future', new Date(Date.now() + 60_000).toISOString()],
  ])('returns an unknown live verdict for a %s tick even with no waiting work', async (_kind, lastTick) => {
    writeFileSync(join(dir, 'queue', 'status.json'), JSON.stringify({
      schema: 'dispatchd.status.v1', last_tick: lastTick, lanes: LANES,
    }));
    writeFileSync(join(dir, 'queue', 'ready.tsv'), '');
    const result = await run();
    expect(result.code).toBe(2);
    expect(JSON.parse(result.lines[0]!)).toMatchObject({ statusFresh: false, unfedSlots: 0 });
  });

  it.each([
    { waiting: 2, lanes: undefined, ready: '', hinted: 0, unfed: null, code: 2 },
    { waiting: 0, lanes: [], ready: row('RQ-A', 'b'), hinted: 1, unfed: false, code: 0 },
  ])('preserves a fresh dispatcher total of $waiting without a usable lane map', async ({
    waiting, lanes, ready, hinted, unfed, code,
  }) => {
    writeFileSync(join(dir, 'queue', 'status.json'), JSON.stringify({
      schema: 'dispatchd.status.v1', last_tick: new Date().toISOString(),
      lanes: { b: { running: 0, target: 2 } },
      unfed_capacity: { waiting, lanes },
    }));
    writeFileSync(join(dir, 'queue', 'ready.tsv'), ready);

    const result = await run();
    expect(result.code).toBe(code);
    expect(JSON.parse(result.lines[0]!)).toMatchObject({
      source: 'dispatcher', statusFresh: true, waiting, unfedLanes: [], invalidRows: 0,
      unfedSlots: waiting === 0 ? 0 : null,
      resources: [{ lane: 'b', readyHinted: hinted, waitingElsewhere: waiting === 0 ? 0 : null, unfed }],
    });
  });

  it('signals a confirmed unfed lane even when the fleet-wide bound is unknown', async () => {
    writeFileSync(join(dir, 'queue', 'status.json'), JSON.stringify({
      schema: 'dispatchd.status.v1', last_tick: new Date().toISOString(),
      lanes: { a: { running: 0, target: 2 }, b: { running: 0, target: 2 } },
      unfed_capacity: { waiting: 2, lanes: { a: { waiting_elsewhere: 1 } } },
    }));
    const result = await run();
    expect(result.code).toBe(1);
    expect(JSON.parse(result.lines[0]!)).toMatchObject({ statusFresh: true, unfedSlots: null, unfedLanes: ['a'] });
  });

  it('reads prompt-file size declarations for envelope-less rows like dispatchd', async () => {
    const promptDir = join(dir, 'queue', 'prompts');
    mkdirSync(promptDir, { recursive: true });
    const promptPath = join(promptDir, 'RQ-A.md');
    writeFileSync(join(dir, 'queue', 'status.json'), JSON.stringify({
      schema: 'dispatchd.status.v1', last_tick: new Date().toISOString(),
      lanes: {
        'codex-local': { running: 0, target: 2, held: false },
        claude: { running: 0, target: 2, held: false },
      },
    }));
    writeFileSync(join(dir, 'queue', 'slots.json'), '{}');
    writeFileSync(join(dir, 'queue', 'ready.tsv'),
      ['RQ-A', 'phantom', 'codex-local', 'mid', promptPath].join('\t') + '\n');
    interface Resource { lane: string; hintedBlocked?: Record<string, number> | null }
    const localOf = (json: string) =>
      (JSON.parse(json) as { resources: Resource[] }).resources.find(r => r.lane === 'codex-local')!;

    // An oversize prompt declaration fires the local scope gate exactly like
    // dispatchd's _size_hint prompt leg.
    writeFileSync(promptPath, 'RQ-A (P1, pool=codex-local, size<=100): too big for local\n');
    expect(localOf((await run(['--json'])).lines[0]!).hintedBlocked?.['local_scope_unavailable']).toBe(1);

    // A small declared size passes the gate.
    vi.restoreAllMocks();
    writeFileSync(promptPath, 'RQ-A (P1, pool=codex-local, size<=40): scoped local work\n');
    const small = localOf((await run(['--json'])).lines[0]!);
    expect(small.hintedBlocked?.['local_scope_unavailable']).toBeUndefined();
    expect(small.hintedBlocked?.['deferred_after_selection']).toBe(1);

    // No prompt file at all resolves like dispatchd's empty read: unbounded,
    // so the scope gate still fires — never a guessed pass.
    vi.restoreAllMocks();
    rmSync(promptPath);
    expect(localOf((await run(['--json'])).lines[0]!).hintedBlocked?.['local_scope_unavailable']).toBe(1);
  });

  it('resolves the prompt body the way dispatchd _size_hint does: own path, canonical, then the runs-root .prompt', async () => {
    const promptDir = join(dir, 'queue', 'prompts');
    mkdirSync(promptDir, { recursive: true });
    writeFileSync(join(dir, 'queue', 'status.json'), JSON.stringify({
      schema: 'dispatchd.status.v1', last_tick: new Date().toISOString(),
      lanes: {
        'codex-local': { running: 0, target: 2, held: false },
        claude: { running: 0, target: 2, held: false },
      },
    }));
    writeFileSync(join(dir, 'queue', 'slots.json'), '{}');
    interface Resource { lane: string; hintedBlocked?: Record<string, number> | null }
    const localOf = (json: string) =>
      (JSON.parse(json) as { resources: Resource[] }).resources.find(r => r.lane === 'codex-local')!;
    const readyRow = (prompt: string) => {
      writeFileSync(join(dir, 'queue', 'ready.tsv'),
        ['RQ-A', 'phantom', 'codex-local', 'mid', prompt].join('\t') + '\n');
    };
    const oversize = 'RQ-A (P1, pool=codex-local, size<=100): too big for local\n';
    const passing = 'RQ-A (P1, pool=codex-local, size<=40): would pass\n';
    const canonical = join(promptDir, 'RQ-A.md');
    const outside = join(dir, 'outside-body.md');

    // The row's own prompt path wins when it realpaths inside queue/prompts —
    // dispatchd reads that file and never the canonical <job>.md beside it.
    // A canonical file carrying a different (passing) size must not leak in.
    const ownPath = join(promptDir, 'custom-body.md');
    writeFileSync(ownPath, oversize);
    writeFileSync(canonical, passing);
    readyRow(ownPath);
    expect(localOf((await run(['--json'])).lines[0]!).hintedBlocked?.['local_scope_unavailable']).toBe(1);

    // A prompt column pointing outside queue/prompts is never read: the
    // canonical prompts/<job>.md serves instead, so its oversize declaration
    // fires even though the outside file would have passed.
    vi.restoreAllMocks();
    writeFileSync(outside, passing);
    writeFileSync(canonical, oversize);
    readyRow(outside);
    expect(localOf((await run(['--json'])).lines[0]!).hintedBlocked?.['local_scope_unavailable']).toBe(1);

    // With the prompt-dir read empty, the runs-root <job>.prompt is the last
    // leg — dispatchd's `rd(a) or rd(b)` treats a missing file like an empty
    // one, so an oversize declaration there still fires the scope gate.
    vi.restoreAllMocks();
    rmSync(canonical);
    writeFileSync(join(dir, 'RQ-A.prompt'), oversize);
    readyRow(outside);
    expect(localOf((await run(['--json'])).lines[0]!).hintedBlocked?.['local_scope_unavailable']).toBe(1);

    // The canonical file beats the .prompt fallback: a passing canonical
    // serves first and the oversize .prompt is never consulted.
    vi.restoreAllMocks();
    writeFileSync(canonical, passing);
    const last = localOf((await run(['--json'])).lines[0]!);
    expect(last.hintedBlocked?.['local_scope_unavailable']).toBeUndefined();
    expect(last.hintedBlocked?.['deferred_after_selection']).toBe(1);
  });

  it('ignores a custom prompt cell when a symlinked runs root breaks dispatchd\'s literal prompts-prefix check', async () => {
    // dispatchd's gate is realpath(prompt).startswith(Q + "/prompts/") — the
    // resolved prompt must still carry the LITERAL prompts prefix. When the
    // runs root crosses a symlink (a linked ~/.ashlr-runs, a symlinked
    // ASHLR_RUNS_DIR), every custom cell fails that check and the dispatcher
    // reads queue/prompts/<job>.md instead; the replay must agree.
    const realRoot = join(dir, 'real-root');
    mkdirSync(join(realRoot, 'queue', 'prompts'), { recursive: true });
    const linkRoot = join(dir, 'link-root');
    symlinkSync(realRoot, linkRoot, 'dir');
    process.env.ASHLR_RUNS_DIR = linkRoot;
    writeFileSync(join(realRoot, 'queue', 'status.json'), JSON.stringify({
      schema: 'dispatchd.status.v1', last_tick: new Date().toISOString(),
      lanes: {
        'codex-local': { running: 0, target: 2, held: false },
        claude: { running: 0, target: 2, held: false },
      },
    }));
    writeFileSync(join(realRoot, 'queue', 'slots.json'), '{}');
    // The cell names the oversize custom prompt through the symlinked root;
    // dispatchd resolves it outside the literal prefix and serves RQ-A.md.
    writeFileSync(join(realRoot, 'queue', 'prompts', 'custom.md'),
      'RQ-A (P1, pool=codex-local, size<=100): too big for local\n');
    writeFileSync(join(realRoot, 'queue', 'prompts', 'RQ-A.md'),
      'RQ-A (P1, pool=codex-local, size<=40): scoped local work\n');
    writeFileSync(join(realRoot, 'queue', 'ready.tsv'),
      ['RQ-A', 'phantom', 'codex-local', 'mid', join(linkRoot, 'queue', 'prompts', 'custom.md')].join('\t') + '\n');
    interface Resource { lane: string; hintedBlocked?: Record<string, number> | null }
    const localOf = (json: string) =>
      (JSON.parse(json) as { resources: Resource[] }).resources.find(r => r.lane === 'codex-local')!;
    const local = localOf((await run(['--json'])).lines[0]!);
    expect(local.hintedBlocked?.['local_scope_unavailable']).toBeUndefined();
    expect(local.hintedBlocked?.['deferred_after_selection']).toBe(1);
  });
});

describe('status freshness', () => {
  const NOW = 1_800_000_000_000;
  const status = (lastTick?: unknown) => JSON.stringify({
    schema: 'dispatchd.status.v1',
    lanes: { a: { running: 0, target: 2 } },
    ...(lastTick === undefined ? {} : { last_tick: lastTick }),
  });
  const render = (report: ReturnType<typeof currentUnfed>) =>
    renderUnfed({ ...report, marketTruncated: false, history: foldUnfedHistory('', 0, 24), overrides: foldMarketOverrides('', 0, 24), claims: foldClaimOverrides('', 0, 24), decisionOutcomes: foldDecisionOutcomes('', '', 0, 24), rejections: foldRouteRejections('', 0, 24), reroutes: foldReroutes('', 0, 24) });

  it('marks a fresh dispatcher tick fresh and reports its timestamp', () => {
    const tick = new Date(NOW - 30_000).toISOString();
    const report = currentUnfed(status(tick), '', { nowMs: NOW });
    expect(report.statusAsOf).toBe(tick);
    expect(report.statusFresh).toBe(true);
    expect(render(report).join('\n')).not.toContain('Status snapshot');
  });

  it('flags stale, future, missing and unverifiable ticks without hiding the counts', () => {
    const stale = new Date(NOW - 121_000).toISOString();
    const old = currentUnfed(status(stale), '', { nowMs: NOW });
    expect(old.statusFresh).toBe(false);
    expect(old.statusAsOf).toBe(stale);
    expect(render(old).join('\n')).toContain(`Status snapshot is stale: last dispatcher tick ${stale}`);
    // Exactly at the two-minute boundary is still fresh.
    expect(currentUnfed(status(new Date(NOW - 120_000).toISOString()), '', { nowMs: NOW }).statusFresh).toBe(true);
    // A future-dated tick proves nothing about freshness.
    expect(currentUnfed(status(new Date(NOW + 60_000).toISOString()), '', { nowMs: NOW }).statusFresh).toBe(false);
    // No readable tick: age unknown, never assumed fresh.
    for (const bad of [status(undefined), status('not a date'), status(1_800_000_000)]) {
      const report = currentUnfed(bad, '', { nowMs: NOW });
      expect(report.statusFresh).toBe(false);
      expect(report.statusAsOf).toBeNull();
    }
    expect(render(currentUnfed(status(undefined), '', { nowMs: NOW })).join('\n'))
      .toContain('Status snapshot age unknown: status.json has no readable last_tick');
    // A file without the dispatcher schema is not a live tick at all.
    const foreign = JSON.stringify({ lanes: { a: { running: 0, target: 2 } }, last_tick: new Date(NOW).toISOString() });
    expect(currentUnfed(foreign, '', { nowMs: NOW }).statusFresh).toBe(false);
  });

  it('leaves freshness unknown when no evaluation clock is supplied', () => {
    const report = currentUnfed(JSON.stringify({ lanes: { a: { running: 0, target: 2 } } }), '');
    expect(report.statusFresh).toBeNull();
    expect(report.statusAsOf).toBeNull();
    expect(render(report).join('\n')).not.toContain('Status snapshot');
  });
});

describe('renderUnfed', () => {
  it('says so when there are no lanes', () => {
    const report = { ...currentUnfed('{"lanes":{}}', ''), marketTruncated: false, history: foldUnfedHistory('', 0, 24), overrides: foldMarketOverrides('', 0, 24), claims: foldClaimOverrides('', 0, 24), decisionOutcomes: foldDecisionOutcomes('', '', 0, 24), rejections: foldRouteRejections('', 0, 24), reroutes: foldReroutes('', 0, 24) };
    expect(renderUnfed(report)).toEqual(['No lanes in queue/status.json.', 'No unfed capacity: 0 rows waiting.',
      'Derived from lane counts and ready.tsv hints: this dispatcher does not publish reasons.', 'Last 24h: no unfed ticks recorded.',
      'Last 24h: no route decisions recorded.', 'Last 24h: no queue re-hints recorded.', 'Last 24h: no claims recorded.']);
  });

  it('marks a lane whose unfed verdict is unknown instead of leaving it blank', () => {
    const report = currentUnfed(JSON.stringify({
      lanes: { a: { running: 0, target: 2 }, b: { running: 2, target: 2 } },
    }), null);
    const text = renderUnfed({ ...report, marketTruncated: false, history: foldUnfedHistory('', 0, 24), overrides: foldMarketOverrides('', 0, 24), claims: foldClaimOverrides('', 0, 24), decisionOutcomes: foldDecisionOutcomes('', '', 0, 24), rejections: foldRouteRejections('', 0, 24), reroutes: foldReroutes('', 0, 24) }).join('\n');
    // Lane a has headroom but no readable queue: its unfed verdict is unknown,
    // which must not render identically to lane b's confirmed-fed state.
    expect(text).toContain('a  0/2 running (0%), unknown hinted here  UNFED?: 2 free, elsewhere rows unknown');
    expect(text).toContain('b  2/2 running (100%), unknown hinted here\n');
  });

  it('reports launch activity the claim fold cannot attribute instead of "no claims"', () => {
    const base = { ...currentUnfed('{"lanes":{}}', ''), marketTruncated: false,
      history: foldUnfedHistory('', 0, 24), overrides: foldMarketOverrides('', 0, 24),
      decisionOutcomes: foldDecisionOutcomes('', '', 0, 24), rejections: foldRouteRejections('', 0, 24), reroutes: foldReroutes('', 0, 24) };
    const at = (ms: number) => new Date(ms).toISOString();
    // Launch receipts only — the shape an older pinned dispatcher's ledger has.
    const bare = foldClaimOverrides([
      JSON.stringify({ event: 'launch', job: 'RQ-A', ts: at(-100_000), lane: 'claude' }),
      JSON.stringify({ event: 'launch', job: 'RQ-B', ts: at(-90_000), lane: 'codex-cmp' }),
    ].join('\n'), 0, 24);
    const text = renderUnfed({ ...base, claims: bare }).join('\n');
    expect(text).toContain('Last 24h: 2 launch(es) recorded without claim detail; whether they left their hinted lane is unknown.');
    expect(text).not.toContain('no claims recorded');
    // Claim-attributed launches keep their line; unattributed receipts get their own.
    const mixed = foldClaimOverrides([
      JSON.stringify({ event: 'claim', job: 'RQ-C', ts: at(-50_000), lane: 'claude', launch_dedupe: true }),
      JSON.stringify({ event: 'launch', job: 'RQ-C', ts: at(-40_000), lane: 'claude' }),
      JSON.stringify({ event: 'launch', job: 'RQ-D', ts: at(-30_000), lane: 'devin' }),
    ].join('\n'), 0, 24);
    const mixedText = renderUnfed({ ...base, claims: mixed }).join('\n');
    expect(mixedText).toContain('Last 24h: 1 claim(s) launched, 0 left their hinted lane.');
    expect(mixedText).toContain('1 further launch(es) carry no claim record; their lane overrides are unknown.');
  });

  it('renders the per-work-class outcome split after the route-group lines', () => {
    const now = 1_800_000_000_000;
    const t = now / 1000;
    const decision = (job: string, ts: number, extra: Record<string, unknown> = {}) =>
      JSON.stringify({
        schema: 'work-market.v1', event: 'route_decision', job, ts,
        chosen_lane: 'claude', preferred_lane: 'codex-personal',
        override: { from: 'codex-personal', to: 'claude', reason: 'preferred_lane_fallback' },
        ...extra,
      });
    const market = [
      decision('RQ-J', t - 500, { chosen_lane: 'claude', preferred_lane: 'claude', override: null, work_class: 'judgment' }),
      decision('RQ-B1', t - 400, { work_class: 'bulk' }),
      decision('RQ-B2', t - 300, { chosen_lane: 'devin', preferred_lane: null, override: null, work_class: 'bulk' }),
      decision('RQ-U', t - 200, { chosen_lane: null, preferred_lane: null, override: null }),
    ].join('\n');
    const jobs = [
      JSON.stringify({ event: 'finish', job: 'RQ-J', phase: 'MERGED', ts: new Date(now - 100).toISOString() }),
      JSON.stringify({ event: 'finish', job: 'RQ-B1', phase: 'MERGED', reverted: true, ts: new Date(now - 90).toISOString() }),
      JSON.stringify({ event: 'finish', job: 'RQ-B2', phase: 'CLOSED', ts: new Date(now - 80).toISOString() }),
    ].join('\n');
    const report = { ...currentUnfed('{"lanes":{}}', ''), marketTruncated: false,
      history: foldUnfedHistory('', 0, 24), overrides: foldMarketOverrides('', 0, 24),
      claims: foldClaimOverrides('', 0, 24), decisionOutcomes: foldDecisionOutcomes(market, jobs, now, 24),
      rejections: foldRouteRejections('', 0, 24), reroutes: foldReroutes('', 0, 24) };
    const text = renderUnfed(report).join('\n');
    expect(text).toContain('Last 24h: outcomes for 4 decided job(s): 2 merged (1 reverted), 1 unmerged, 1 unresolved.');
    // Named classes sort in market order (bulk, standard, judgment) with
    // 'unclassified' last; each line carries the same tally shape the
    // route-group lines use.
    expect(text).toContain('  class bulk: 2 decided, 1 merged, 1 unmerged, 0 unresolved, 1 reverted');
    expect(text).toContain('  class judgment: 1 decided, 1 merged, 0 unmerged, 0 unresolved');
    expect(text).toContain('  class unclassified: 1 decided, 0 merged, 0 unmerged, 1 unresolved');
    const bulk = text.indexOf('  class bulk:');
    const judgment = text.indexOf('  class judgment:');
    const unclassified = text.indexOf('  class unclassified:');
    const unrouted = text.indexOf('  unrouted:');
    expect(unrouted).toBeGreaterThan(-1);
    expect(unrouted).toBeLessThan(bulk);
    expect(bulk).toBeLessThan(judgment);
    expect(judgment).toBeLessThan(unclassified);
    expect(text).not.toContain('  class standard:');
  });
});

describe('derived market reasons', () => {
  const MLANES = {
    'codex-personal': { running: 0, target: 2, held: false },
    cursor: { running: 0, target: 2, held: false },
    'codex-local': { running: 0, target: 1, held: false },
  };
  const mrow = (job: string, lane: string, tier: string, req?: string) =>
    [job, 'phantom', lane, tier, `/q/prompts/${job}.md`, ...(req === undefined ? [] : [req])].join('\t');
  const SLOTS = JSON.stringify({ 'codex-personal': {}, cursor: { tiers: ['fast', 'work'] }, 'codex-local': {} });
  const READY2 = [
    mrow('RQ-F1', 'claude', 'frontier'), mrow('RQ-F2', 'claude', 'fast'),
    mrow('RQ-F3', 'claude', 'work', '{"preferred_lane":"codex-local"}'),
    mrow('RQ-F4', 'claude', 'mid', '{"needs":["secrets:MISSING"]}'),
  ].join('\n');

  it('leaves eligibility unknown for a slots entry the dispatcher could not read', () => {
    const slots = JSON.stringify({ 'codex-personal': {}, cursor: null, 'codex-local': 'broken' });
    const report = currentUnfed(JSON.stringify({ lanes: MLANES }), READY2, { slots, hold: 'codex-local' });
    const byLane = Object.fromEntries(report.resources.map(r => [r.lane, r]));

    expect(report.derivedReasons).toBe(true);
    // A missing entry gets dispatchd's defaults; codex-personal is present and still derived.
    expect(byLane['codex-personal']?.blocked).toMatchObject({ missing_capability: 1 });
    expect(byLane.cursor).toMatchObject({
      unfed: true, waitingElsewhere: 4, blocked: {}, hintedBlocked: null, feedable: null,
    });
    // The operator hold still reaches a lane without a market view.
    expect(byLane['codex-local']).toMatchObject({ held: true, unfed: false, blocked: {} });

    const stopped = currentUnfed(JSON.stringify({ lanes: MLANES, paused: true }), READY2, { slots });
    expect(stopped.fleetStop).toBe('admission_stopped');
    expect(stopped.resources.find(r => r.lane === 'cursor')?.blocked).toEqual({ admission_stopped: 4 });
  });

  it("recomputes blocked reason codes from the dispatcher inputs", () => {
    const report = currentUnfed(JSON.stringify({ lanes: MLANES }), READY2, { slots: SLOTS });
    expect(report.source).toBe('derived');
    expect(report.derivedReasons).toBe(true);
    const byLane = Object.fromEntries(report.resources.map(r => [r.lane, r]));
    // cursor serves only fast/work and has no cost class: frontier rows are tier_unavailable,
    // every row pays cost_class_unknown, the codex-local pin is local_execution_required,
    // and the secrets need is missing_capability.
    expect(byLane.cursor!.blocked).toEqual({
      tier_unavailable: 2, cost_class_unknown: 4, local_execution_required: 1, missing_capability: 1,
    });
    // codex-personal is a builtin with all tiers: only the pinned and secrets rows are truly blocked.
    expect(byLane['codex-personal']!.blocked).toEqual({
      local_execution_required: 1, missing_capability: 1, deferred_after_selection: 2,
    });
    // codex-local is a local lane: open rows need local_opt_in_required.
    expect(byLane['codex-local']!.blocked).toEqual({
      local_opt_in_required: 3, tier_unavailable: 1, missing_capability: 1,
    });
  });

  it('counts feedable waiting rows per unfed lane and rolls them up', () => {
    const report = currentUnfed(JSON.stringify({ lanes: MLANES }), READY2, { slots: SLOTS });
    const byLane = Object.fromEntries(report.resources.map(r => [r.lane, r]));
    // feedable is the deferred_after_selection blocked count: rows the lane
    // does not reject. cursor rejects every row (cost_class_unknown),
    // codex-local every open row (local_opt_in_required); only
    // codex-personal leaves two rows eligible on paper.
    expect(byLane['codex-personal']!.feedable).toBe(2);
    expect(byLane.cursor!.feedable).toBe(0);
    expect(byLane['codex-local']!.feedable).toBe(0);
    // unfedSlots bounds headroom; feedableSlots bounds the subset that can
    // actually take a waiting row — here only codex-personal's two slots.
    expect(report).toMatchObject({
      unfedLanes: ['codex-local', 'codex-personal', 'cursor'],
      unfedSlots: 4, feedableLanes: ['codex-personal'], feedableSlots: 2,
    });
  });

  it('names dispatchd\'s empty-gate declines and never counts them feedable', () => {
    // RQ-F1's newest jobs.jsonl skipped_empty verdict is the dispatcher's own
    // dead-supply record: the row still sits in ready.tsv between restock
    // re-mints, but the gate already declined it on every lane.
    const report = currentUnfed(JSON.stringify({ lanes: MLANES }), READY2, {
      slots: SLOTS, emptySkips: new Map([['RQ-F1', 'task_empty_repeat_24h']]),
    });
    const byLane = Object.fromEntries(report.resources.map(r => [r.lane, r]));
    // codex-personal loses RQ-F1's deferred_after_selection slot to the
    // recorded decline; RQ-F2 still defers.
    expect(byLane['codex-personal']!.blocked).toEqual({
      local_execution_required: 1, missing_capability: 1,
      deferred_after_selection: 1, task_empty_repeat_24h: 1,
    });
    expect(byLane['codex-personal']!.feedable).toBe(1);
    // The decline reports beside genuine rejections on lanes that refuse
    // the row anyway — dead supply is named, not hidden.
    expect(byLane.cursor!.blocked).toMatchObject({
      tier_unavailable: 2, cost_class_unknown: 4, task_empty_repeat_24h: 1,
    });
    expect(byLane['codex-local']!.blocked).toMatchObject({
      local_opt_in_required: 3, tier_unavailable: 1, task_empty_repeat_24h: 1,
    });
    expect(report).toMatchObject({ feedableLanes: ['codex-personal'], feedableSlots: 1 });
    // A verdict for a job ready.tsv does not carry changes nothing.
    const absent = currentUnfed(JSON.stringify({ lanes: MLANES }), READY2, {
      slots: SLOTS, emptySkips: new Map([['RQ-OTHER', 'task_empty_repeat_24h']]),
    });
    expect(absent.resources.find(r => r.lane === 'codex-personal')!.feedable).toBe(2);
  });

  it('keeps feedable unknown when no market view evaluated the rows', () => {
    // slots.json absent: reasons stay unknown, so "does not reject" cannot
    // be told from "never checked" — feedable is null, never an invented 0.
    const report = currentUnfed(JSON.stringify({ lanes: MLANES }), READY2, { slots: 'not json' });
    expect(report.derivedReasons).toBe(false);
    expect(report.resources.every(r => r.feedable === null)).toBe(true);
    expect(report).toMatchObject({ unfedLanes: ['codex-local', 'codex-personal', 'cursor'], feedableSlots: null });
    // A fleet stop stamps one code per row instead of eligibility: the
    // dispatcher's own accounting records no feedable row, matching the
    // published path's deferred_after_selection-free blocked map.
    const stopped = currentUnfed(JSON.stringify({ lanes: MLANES, paused: 'hold' }), READY2, { slots: SLOTS });
    expect(stopped.fleetStop).toBe('admission_stopped');
    expect(stopped.resources.find(r => r.lane === 'codex-personal')).toMatchObject({
      feedable: 0, blocked: { admission_stopped: 4 },
    });
    expect(stopped).toMatchObject({ feedableLanes: [], feedableSlots: 0 });
  });

  it('reads feedable from published blocked codes and stays unknown without them', () => {
    const lanes = {
      a: { running: 0, target: 2, held: false },
      b: { running: 0, target: 2, held: false },
      c: { running: 0, target: 2, held: false },
    };
    const unfed_capacity = {
      waiting: 2,
      lanes: {
        a: { waiting_elsewhere: 2, blocked: { deferred_after_selection: 1, quota_exhausted: 1 } },
        b: { waiting_elsewhere: 2, blocked: { quota_exhausted: 2 } },
        // No blocked map at all: the dispatcher recorded counts but no
        // per-row eligibility, so feedable is unknown — never a zero.
        c: { waiting_elsewhere: 2 },
      },
    };
    const report = currentUnfed(JSON.stringify({ lanes, unfed_capacity }), '');
    const byLane = Object.fromEntries(report.resources.map(r => [r.lane, r]));
    expect(byLane.a).toMatchObject({ feedable: 1, unfed: true });
    expect(byLane.b).toMatchObject({ feedable: 0, unfed: true });
    expect(byLane.c).toMatchObject({ feedable: null, unfed: true });
    expect(report).toMatchObject({ unfedLanes: ['a', 'b', 'c'], feedableLanes: ['a'], feedableSlots: null });
    // With every lane's blocked map present the fleet bound resolves.
    const full = currentUnfed(JSON.stringify({
      lanes,
      unfed_capacity: {
        waiting: 2,
        lanes: {
          a: { waiting_elsewhere: 2, blocked: { deferred_after_selection: 1, quota_exhausted: 1 } },
          b: { waiting_elsewhere: 2, blocked: { deferred_after_selection: 2 } },
          c: { waiting_elsewhere: 2, blocked: { quota_exhausted: 2 } },
        },
      },
    }), '');
    expect(full).toMatchObject({ feedableLanes: ['a', 'b'], feedableSlots: 2 });
  });

  const fullReport = (report: ReturnType<typeof currentUnfed>) => ({
    ...report, marketTruncated: false, history: foldUnfedHistory('', 0, 24),
    overrides: foldMarketOverrides('', 0, 24), claims: foldClaimOverrides('', 0, 24),
    decisionOutcomes: foldDecisionOutcomes('', '', 0, 24), rejections: foldRouteRejections('', 0, 24),
    reroutes: foldReroutes('', 0, 24),
  });

  it('prints per-lane feedable counts and the fleet feedable bound', () => {
    const report = currentUnfed(JSON.stringify({ lanes: MLANES }), READY2, { slots: SLOTS });
    const text = renderUnfed(fullReport(report)).join('\n');
    expect(text).toContain('codex-personal  0/2 running (0%), 0 hinted here  UNFED: 2 free, 4 rows waiting elsewhere (deferred_after_selection 2, local_execution_required 1, missing_capability 1), 2 feedable');
    expect(text).toContain('cursor  0/2 running (0%), 0 hinted here  UNFED: 2 free, 4 rows waiting elsewhere (cost_class_unknown 4, tier_unavailable 2, local_execution_required 1), 0 feedable');
    expect(text).toContain('Up to 4 unfed slots across codex-local, codex-personal, cursor; 4 rows waiting. Up to 2 feedable slots across codex-personal.');
  });

  it('says when unfed lanes reject every row waiting elsewhere', () => {
    const report = currentUnfed(JSON.stringify({
      lanes: { a: { running: 0, target: 2, held: false } },
      unfed_capacity: { waiting: 2, lanes: { a: { waiting_elsewhere: 2, blocked: { quota_exhausted: 2 } } } },
    }), '');
    const text = renderUnfed(fullReport(report)).join('\n');
    expect(text).toContain('a  0/2 running (0%), 0 hinted here  UNFED: 2 free, 2 rows waiting elsewhere (quota_exhausted 2), 0 feedable');
    expect(text).toContain('Up to 2 unfed slots across a; 2 rows waiting. Unfed lanes reject every row waiting elsewhere.');
  });

  it('does not claim lane rejection when a fleet stop kept the rows from running', () => {
    const report = currentUnfed(JSON.stringify({
      lanes: { a: { running: 0, target: 2, held: false } }, paused: 'hold',
    }), row('RQ-A', 'b'));
    expect(report).toMatchObject({ fleetStop: 'admission_stopped', feedableSlots: 0 });
    const text = renderUnfed(fullReport(report)).join('\n');
    expect(text).toContain('Up to 1 unfed slot across a; 1 rows waiting.');
    expect(text).not.toContain('reject every row');
  });

  it('keeps reasons unknown when slots.json is absent or unparsable', () => {
    for (const market of [undefined, { slots: null }, { slots: 'not json' }]) {
      const report = currentUnfed(JSON.stringify({ lanes: MLANES }), READY2, market);
      expect(report.derivedReasons).toBe(false);
      expect(report.resources.every(r => Object.keys(r.blocked).length === 0)).toBe(true);
    }
  });

  it('uses the first valid row per job for derived waiting and blocker counts', () => {
    const ready = [
      mrow('RQ-DUP', 'codex-personal', 'work', '{broken'),
      mrow('RQ-DUP', 'claude', 'work', '{"needs":["browser"]}'),
      mrow('RQ-DUP', 'claude', 'work'),
      mrow('RQ-DUP', 'codex-personal', 'work'),
    ].join('\n');
    const report = currentUnfed(JSON.stringify({ lanes: MLANES }), ready, { slots: SLOTS });
    expect(report).toMatchObject({ waiting: 1, invalidRows: 1, unfedSlots: 1 });
    const lane = report.resources.find(r => r.lane === 'codex-personal');
    expect(lane).toMatchObject({ readyHinted: 0, waitingElsewhere: 1 });
    expect(lane?.blocked).toEqual({ missing_capability: 1 });
  });

  it('requires explicit metered opt-in for API lanes with a known metered cost class', () => {
    const ready = [
      mrow('RQ-DEFAULT', 'claude', 'work'),
      mrow('RQ-INCLUDED', 'claude', 'work', '{"max_cost_class":"included"}'),
      mrow('RQ-METERED', 'claude', 'work', '{"max_cost_class":"metered"}'),
    ].join('\n');
    const lanes = {
      'claude-api': { running: 0, target: 2, held: false },
      'openai-api': { running: 0, target: 2, held: false },
    };
    const report = currentUnfed(JSON.stringify({ lanes }), ready, {
      slots: JSON.stringify({
        'claude-api': {},
        'openai-api': { cost_class: 'metered', tiers: ['work'] },
      }),
    });
    expect(report.resources.map(({ lane, blocked }) => [lane, blocked])).toEqual([
      ['claude-api', { metered_api_opt_in_required: 2, cost_class_exceeded: 1, deferred_after_selection: 1 }],
      ['openai-api', { metered_api_opt_in_required: 2, cost_class_exceeded: 1, deferred_after_selection: 1 }],
    ]);
  });

  it('keeps one unavailable verdict when a metered API lane also advertises bad capabilities', () => {
    const ready = [mrow('RQ-OPEN', 'claude', 'work')].join('\n');
    const report = currentUnfed(JSON.stringify({
      lanes: { 'openai-api': { running: 0, target: 2, held: false } },
    }), ready, {
      slots: JSON.stringify({
        'openai-api': { cost_class: 'metered', tiers: ['work'], capabilities: ['Bad_Cap'] },
      }),
    });
    // lane_view's invalid_capability_advertisement is overwritten by the
    // dispatcher's metered-API gate, so choose records one unavailable code.
    expect(report.resources.map(({ lane, blocked }) => [lane, blocked])).toEqual([
      ['openai-api', { metered_api_opt_in_required: 1 }],
    ]);
  });

  it('marks a proven-unhealthy omlx lane local_unhealthy, overwriting invalid capabilities', () => {
    const lanes = {
      omlx: { running: 0, target: 2, held: false, healthy: false },
      // A healthy flag on a non-local lane is not the dispatcher's omlx gate.
      claude: { running: 0, target: 2, held: false, healthy: false },
    };
    const ready = [
      mrow('RQ-A', 'claude', 'mid'),
      mrow('RQ-B', 'claude', 'mid', '{"preferred_lane":"omlx"}'),
    ].join('\n');
    const report = currentUnfed(JSON.stringify({ lanes }), ready, {
      slots: JSON.stringify({ omlx: { capabilities: ['Bad_Cap'] }, claude: {} }),
    });
    const byLane = Object.fromEntries(report.resources.map(r => [r.lane, r]));
    // dispatchd writes local_unhealthy after lane_view's
    // invalid_capability_advertisement, so the lane records one unavailable
    // code — never both — plus the ordinary local opt-in rejection.
    expect(byLane.omlx!.blocked).toEqual({ local_opt_in_required: 1, local_unhealthy: 1 });
    expect(byLane.omlx!.unfed).toBe(true);
    expect(byLane.claude!.blocked).toEqual({ local_execution_required: 1 });
  });

  it('keeps omlx eligible when its published health is true, absent or unreadable', () => {
    for (const healthy of [true, 'yes'] as const) {
      const report = currentUnfed(JSON.stringify({
        lanes: { omlx: { running: 0, target: 2, held: false, healthy } },
      }), mrow('RQ-A', 'claude', 'mid'), { slots: JSON.stringify({ omlx: {}, claude: {} }) });
      expect(report.resources.find(r => r.lane === 'omlx')!.blocked).toEqual({ local_opt_in_required: 1 });
    }
    const report = currentUnfed(JSON.stringify({
      lanes: { omlx: { running: 0, target: 2, held: false } },
    }), mrow('RQ-A', 'claude', 'mid'), { slots: JSON.stringify({ omlx: {}, claude: {} }) });
    expect(report.resources.find(r => r.lane === 'omlx')!.blocked).toEqual({ local_opt_in_required: 1 });
  });

  it('does not recompute reasons when the dispatcher published its verdict', () => {
    const status = JSON.stringify({
      lanes: MLANES,
      unfed_capacity: { waiting: 1, lanes: { 'codex-personal': { waiting_elsewhere: 1, blocked: { saturated: 1 } } } },
    });
    const hinted = mrow('RQ-HINTED', 'codex-personal', 'work');
    const report = currentUnfed(status, [READY2, hinted, hinted].join('\n'), { slots: SLOTS, hold: 'codex-personal' });
    expect(report.source).toBe('dispatcher');
    expect(report.derivedReasons).toBe(false);
    expect(report.resources.find(r => r.lane === 'codex-personal')).toMatchObject({
      held: true, unfed: false, readyHinted: 1, waitingElsewhere: 1, blocked: { saturated: 1 },
      hintedBlocked: null,
    });
  });

  it("reports each lane's own hinted-row verdicts as hintedBlocked", () => {
    // Rows hinting a lane answer "why did my hinted work not run here"; the
    // same rows keep feeding every other lane's waiting-elsewhere blocked map.
    const ready = [
      mrow('RQ-P1', 'codex-personal', 'work'),
      mrow('RQ-P2', 'codex-personal', 'frontier'),
      mrow('RQ-P3', 'codex-personal', 'mid', '{"needs":["browser"]}'),
      mrow('RQ-C1', 'cursor', 'work'),
      mrow('RQ-C2', 'cursor', 'frontier'),
      mrow('RQ-X1', 'claude', 'work'),
    ].join('\n');
    const report = currentUnfed(JSON.stringify({ lanes: MLANES }), ready, { slots: SLOTS });
    const byLane = Object.fromEntries(report.resources.map(r => [r.lane, r]));
    // codex-personal serves every tier at included cost: its hinted rows are
    // eligible on paper (deferred_after_selection) except the browser need.
    expect(byLane['codex-personal']!.hintedBlocked).toEqual({
      deferred_after_selection: 2, missing_capability: 1,
    });
    // The same three codex-personal rows are elsewhere work for cursor, which
    // rejects them on cost class (and tier for the frontier/mid rows).
    expect(byLane.cursor!.hintedBlocked).toEqual({ cost_class_unknown: 2, tier_unavailable: 1 });
    expect(byLane.cursor!.blocked).toEqual({
      cost_class_unknown: 4, tier_unavailable: 2, missing_capability: 1,
    });
    // codex-local's only hinted row (none here) stays an empty evaluated map;
    // feedable still reads only the elsewhere blocked codes.
    expect(byLane['codex-local']!.hintedBlocked).toEqual({});
    expect(byLane['codex-personal']!.feedable).toBe(3);
  });

  it('stamps the fleet stop on hinted rows exactly as blocked stamps elsewhere rows', () => {
    const ready = [
      mrow('RQ-P1', 'codex-personal', 'work'),
      mrow('RQ-P2', 'codex-personal', 'work'),
      mrow('RQ-X1', 'claude', 'work'),
    ].join('\n');
    const report = currentUnfed(JSON.stringify({ lanes: MLANES, paused: 'hold' }), ready, { slots: SLOTS });
    expect(report.fleetStop).toBe('admission_stopped');
    const lane = report.resources.find(r => r.lane === 'codex-personal')!;
    expect(lane).toMatchObject({
      readyHinted: 2, waitingElsewhere: 1, blocked: { admission_stopped: 1 },
      hintedBlocked: { admission_stopped: 2 },
    });
    // A lane with no hinted rows records the evaluated empty map, not a stop count.
    expect(report.resources.find(r => r.lane === 'cursor')!.hintedBlocked).toEqual({});
  });

  it('keeps hintedBlocked unknown when the lane evaluation never ran', () => {
    const ready = mrow('RQ-P1', 'codex-personal', 'work');
    // No market view: reasons stay unknown, so hinted rows are not evaluated.
    const noView = currentUnfed(JSON.stringify({ lanes: MLANES }), ready, { slots: 'not json' });
    expect(noView.resources.find(r => r.lane === 'codex-personal')!.hintedBlocked).toBeNull();
    // A published dispatcher verdict is authoritative; no derived hinted pass runs.
    const published = currentUnfed(JSON.stringify({
      lanes: MLANES,
      unfed_capacity: { waiting: 1, lanes: { 'codex-personal': { waiting_elsewhere: 1, blocked: {} } } },
    }), ready, { slots: SLOTS });
    expect(published.resources.find(r => r.lane === 'codex-personal')!.hintedBlocked).toBeNull();
    // A held lane cannot be unfed, so its hinted rows are never evaluated.
    const held = currentUnfed(JSON.stringify({
      lanes: { 'codex-personal': { running: 0, target: 2, held: true } },
    }), ready, { slots: SLOTS });
    expect(held.resources[0]!.hintedBlocked).toBeNull();
  });

  it('prints hinted-row reason codes beside the hinted count', () => {
    const ready = [
      mrow('RQ-P1', 'codex-personal', 'work'),
      mrow('RQ-P2', 'codex-personal', 'work', '{"needs":["browser"]}'),
      mrow('RQ-X1', 'claude', 'work'),
    ].join('\n');
    const report = currentUnfed(JSON.stringify({ lanes: MLANES }), ready, { slots: SLOTS });
    const text = renderUnfed(fullReport(report)).join('\n');
    expect(text).toContain('codex-personal  0/2 running (0%), 2 hinted here (deferred_after_selection 1, missing_capability 1)');
    expect(text).toContain('cursor  0/2 running (0%), 0 hinted here  UNFED:');
  });

  it('serves every repo when the slots repos allowlist is absent or null', () => {
    // work_market.lane_view guards on `slot.get("repos") is not None`: an absent
    // or explicit-null advertisement is no allowlist. A present value still restricts.
    const ready = [mrow('RQ-OPEN', 'codex-personal', 'work')].join('\n');
    const lanes = { claude: { running: 0, target: 2, held: false } };
    const codes = (repos: unknown) => currentUnfed(JSON.stringify({ lanes }), ready, {
      slots: JSON.stringify({ claude: { repos } }),
    }).resources.map(({ lane, blocked }) => [lane, blocked]);
    expect(codes(undefined)).toEqual([['claude', { deferred_after_selection: 1 }]]);
    expect(codes(null)).toEqual([['claude', { deferred_after_selection: 1 }]]);
    expect(codes([])).toEqual([['claude', { repo_unserved: 1 }]]);
    expect(codes(['other-repo'])).toEqual([['claude', { repo_unserved: 1 }]]);
  });

  it('names disk-guarded waiting rows disk_guarded and never feedable', () => {
    // RQ-F1/RQ-F2 are the two rows codex-personal leaves eligible on paper;
    // the dispatcher's disk mark held them before market selection, so they
    // record the observed gate instead of deferred_after_selection.
    const report = currentUnfed(JSON.stringify({ lanes: MLANES }), READY2, { slots: SLOTS },
      new Set(['RQ-F1', 'RQ-F2']));
    const byLane = Object.fromEntries(report.resources.map(r => [r.lane, r]));
    expect(byLane['codex-personal']!.blocked).toEqual({
      disk_guarded: 2, local_execution_required: 1, missing_capability: 1,
    });
    expect(byLane['codex-personal']!.feedable).toBe(0);
    // A guarded row the lane would reject anyway keeps its rejection codes
    // and still records the observed mark beside them.
    expect(byLane.cursor!.blocked).toEqual({
      tier_unavailable: 2, cost_class_unknown: 4, local_execution_required: 1,
      missing_capability: 1, disk_guarded: 2,
    });
    expect(byLane['codex-local']!.blocked).toEqual({
      local_opt_in_required: 3, tier_unavailable: 1, missing_capability: 1, disk_guarded: 2,
    });
    expect(report).toMatchObject({ diskGuardedRows: 2, feedableLanes: [], feedableSlots: 0 });
  });

  it('keeps feedable for unguarded eligible rows when only rejected rows are disk-held', () => {
    // RQ-F3 is market-rejected everywhere it waits elsewhere (pinned to
    // codex-local); guarding it adds disk_guarded beside the rejections but
    // leaves the two eligible rows feedable.
    const report = currentUnfed(JSON.stringify({ lanes: MLANES }), READY2, { slots: SLOTS },
      new Set(['RQ-F3']));
    const byLane = Object.fromEntries(report.resources.map(r => [r.lane, r]));
    expect(byLane['codex-personal']!.blocked).toEqual({
      deferred_after_selection: 2, local_execution_required: 1, missing_capability: 1, disk_guarded: 1,
    });
    expect(byLane['codex-personal']!.feedable).toBe(2);
    // RQ-F3 is hinted to codex-local, so it is not waiting-elsewhere there
    // and its mark never enters that lane's blocked tally.
    expect(byLane['codex-local']!.blocked).toEqual({
      local_opt_in_required: 3, tier_unavailable: 1, missing_capability: 1,
    });
    expect(report).toMatchObject({ diskGuardedRows: 1, feedableLanes: ['codex-personal'], feedableSlots: 2 });
  });

  it('keeps diskGuardedRows unknown without a queue/run listing', () => {
    for (const guarded of [undefined, null]) {
      const report = currentUnfed(JSON.stringify({ lanes: MLANES }), READY2, { slots: SLOTS }, guarded);
      expect(report.diskGuardedRows).toBeNull();
      expect(report.resources.every(r => !('disk_guarded' in r.blocked))).toBe(true);
    }
    const listed = currentUnfed(JSON.stringify({ lanes: MLANES }), READY2, { slots: SLOTS }, new Set());
    expect(listed.diskGuardedRows).toBe(0);
    expect(listed.resources.every(r => !('disk_guarded' in r.blocked))).toBe(true);
  });

  it('weighs carried marks against the measured disk gate', () => {
    // reuseOnly false: the volume recovered after the marks were written, so
    // they are stale leftovers — ordinary market codes, feedable again, and
    // no disk_guarded code on any lane. diskGuardedRows still totals the
    // carried marks and diskGate carries the verdict that makes them stale.
    const staleGate = { freeGb: 250, reuseOnlyBelowGb: 100, reuseOnly: false as const };
    const stale = currentUnfed(JSON.stringify({ lanes: MLANES }), READY2, { slots: SLOTS },
      new Set(['RQ-F1', 'RQ-F2']), staleGate);
    const staleByLane = Object.fromEntries(stale.resources.map(r => [r.lane, r]));
    expect(staleByLane['codex-personal']!.blocked).toEqual({
      deferred_after_selection: 2, local_execution_required: 1, missing_capability: 1,
    });
    expect(staleByLane['codex-personal']!.feedable).toBe(2);
    expect(stale.resources.every(r => !('disk_guarded' in r.blocked))).toBe(true);
    expect(stale).toMatchObject({ diskGuardedRows: 2, diskGate: staleGate, feedableSlots: 2 });
    // A live gate keeps the marks as evidence; an unmeasured one does too —
    // the same fail-closed read dispatchd applies when its statvfs fails.
    for (const diskGate of [
      { freeGb: 40, reuseOnlyBelowGb: 100, reuseOnly: true as const },
      { freeGb: null, reuseOnlyBelowGb: null, reuseOnly: null },
    ]) {
      const report = currentUnfed(JSON.stringify({ lanes: MLANES }), READY2, { slots: SLOTS },
        new Set(['RQ-F1', 'RQ-F2']), diskGate);
      expect(report.resources.find(r => r.lane === 'codex-personal')!.blocked).toEqual({
        disk_guarded: 2, local_execution_required: 1, missing_capability: 1,
      });
      expect(report.resources.find(r => r.lane === 'codex-personal')!.feedable).toBe(0);
    }
  });

  it('weighs carried marks against dispatchd\'s published disk_free_gb when status.json carries it', () => {
    // dispatchd froze disk_free_gb at process start and publishes it on the
    // admission block — the figure its reuse-only verdict derives from.
    // The live reading can disagree with that frozen verdict in both
    // directions; the published sample is the evidence the marks answer to.
    const status = (freeGb: number) => JSON.stringify({
      lanes: MLANES, admission: { disk_free_gb: freeGb },
    });
    // Published low while the live volume reads recovered: dispatchd still
    // defers — the marks are live and the rows record disk_guarded.
    const liveMarks = currentUnfed(status(40), READY2, { slots: SLOTS },
      new Set(['RQ-F1', 'RQ-F2']),
      { freeGb: 250, reuseOnlyBelowGb: 100, reuseOnly: false });
    expect(liveMarks.resources.find(r => r.lane === 'codex-personal')!.blocked).toEqual({
      disk_guarded: 2, local_execution_required: 1, missing_capability: 1,
    });
    expect(liveMarks.resources.find(r => r.lane === 'codex-personal')!.feedable).toBe(0);
    expect(liveMarks).toMatchObject({
      diskGuardedRows: 2, feedableSlots: 0,
      diskGate: { freeGb: 40, reuseOnlyBelowGb: 100, reuseOnly: true },
    });
    // Published high while the live volume reads low: dispatchd is not
    // disk-gating — the marks are stale leftovers and the rows feedable.
    const staleMarks = currentUnfed(status(250), READY2, { slots: SLOTS },
      new Set(['RQ-F1', 'RQ-F2']),
      { freeGb: 40, reuseOnlyBelowGb: 100, reuseOnly: true });
    expect(staleMarks.resources.find(r => r.lane === 'codex-personal')!.blocked).toEqual({
      deferred_after_selection: 2, local_execution_required: 1, missing_capability: 1,
    });
    expect(staleMarks.resources.find(r => r.lane === 'codex-personal')!.feedable).toBe(2);
    expect(staleMarks.resources.every(r => !('disk_guarded' in r.blocked))).toBe(true);
    expect(staleMarks).toMatchObject({
      diskGuardedRows: 2, feedableSlots: 2,
      diskGate: { freeGb: 250, reuseOnlyBelowGb: 100, reuseOnly: false },
    });
  });

  it('falls back to the live disk reading when the admission block carries no usable disk_free_gb', () => {
    const liveGate = { freeGb: 250, reuseOnlyBelowGb: 100, reuseOnly: false as const };
    for (const admission of [{}, { disk_free_gb: 'lots' }, 'not-a-record', null]) {
      const report = currentUnfed(JSON.stringify({ lanes: MLANES, admission }), READY2, { slots: SLOTS },
        new Set(['RQ-F1', 'RQ-F2']), liveGate);
      expect(report.resources.find(r => r.lane === 'codex-personal')!.feedable).toBe(2);
      expect(report.resources.every(r => !('disk_guarded' in r.blocked))).toBe(true);
      expect(report.diskGate).toEqual(liveGate);
    }
  });

  it('drops the disk-guarded qualifier when every carried mark is stale', () => {
    // cursor rejects every waiting row, so feedableSlots is 0 either way;
    // only live marks earn the "or disk-guarded" qualifier on the unfed line.
    const status = JSON.stringify({ lanes: { cursor: { running: 0, target: 2, held: false } } });
    const live = fullReport(currentUnfed(status, READY2, { slots: SLOTS }, new Set(['RQ-F1']),
      { freeGb: 40, reuseOnlyBelowGb: 100, reuseOnly: true }));
    const stale = fullReport(currentUnfed(status, READY2, { slots: SLOTS }, new Set(['RQ-F1']),
      { freeGb: 250, reuseOnlyBelowGb: 100, reuseOnly: false }));
    expect(renderUnfed(live).join('\n')).toContain('lane-rejected or disk-guarded');
    expect(renderUnfed(stale).join('\n')).toContain('Unfed lanes reject every row waiting elsewhere.');
  });

  it('prints the disk-guard footer and the qualified unfed line', () => {
    const report = currentUnfed(JSON.stringify({ lanes: MLANES }), READY2, { slots: SLOTS },
      new Set(['RQ-F1', 'RQ-F2']));
    const text = renderUnfed(fullReport(report)).join('\n');
    expect(text).toContain('codex-personal  0/2 running (0%), 0 hinted here  UNFED: 2 free, 4 rows waiting elsewhere (disk_guarded 2, local_execution_required 1, missing_capability 1), 0 feedable');
    expect(text).toContain('Up to 4 unfed slots across codex-local, codex-personal, cursor; 4 rows waiting. Every row waiting elsewhere is lane-rejected or disk-guarded.');
    expect(text).toContain('Disk guard: 2 waiting row(s) carry queue/run/*.diskguard — dispatchd\'s disk reuse-only gate deferred them before market selection; the mark clears when the job launches.');
  });

  it('reads disk-guard marks from queue/run through the CLI', async () => {
    writeFileSync(join(dir, 'queue', 'status.json'), JSON.stringify({
      schema: 'dispatchd.status.v1', last_tick: new Date().toISOString(), lanes: MLANES,
    }));
    writeFileSync(join(dir, 'queue', 'ready.tsv'), READY2);
    writeFileSync(join(dir, 'queue', 'slots.json'), SLOTS);
    mkdirSync(join(dir, 'queue', 'run'));
    writeFileSync(join(dir, 'queue', 'run', 'RQ-F1.diskguard'), '');
    writeFileSync(join(dir, 'queue', 'run', 'RQ-F3.diskguard'), '');
    // A mark for a job with no waiting ready row is not counted.
    writeFileSync(join(dir, 'queue', 'run', 'RQ-GONE.diskguard'), '');
    // Pin the reuse-only gate live through dispatchd's own test seam: the
    // host's real free space must not decide whether the marks count.
    writeFileSync(join(dir, 'DISKGUARD_TEST'), '');
    process.env.DISKGUARD_FREE_GB = '50';
    const report = JSON.parse((await run()).lines[0]!);
    expect(report.diskGuardedRows).toBe(2);
    expect(report.diskGate).toEqual({ freeGb: 50, reuseOnlyBelowGb: 100, reuseOnly: true });
    const cp = report.resources.find((r: any) => r.lane === 'codex-personal');
    expect(cp.blocked).toMatchObject({ disk_guarded: 2, deferred_after_selection: 1 });
    expect(cp.feedable).toBe(1);
    vi.restoreAllMocks();
    expect((await run([])).lines.join('\n')).toContain('Disk guard: 2 waiting row(s) carry queue/run/*.diskguard');
  });

  it('treats disk-guard marks as stale leftovers once the volume reads above the reuse-only threshold', async () => {
    writeFileSync(join(dir, 'queue', 'status.json'), JSON.stringify({
      schema: 'dispatchd.status.v1', last_tick: new Date().toISOString(), lanes: MLANES,
    }));
    writeFileSync(join(dir, 'queue', 'ready.tsv'), READY2);
    writeFileSync(join(dir, 'queue', 'slots.json'), SLOTS);
    mkdirSync(join(dir, 'queue', 'run'));
    writeFileSync(join(dir, 'queue', 'run', 'RQ-F1.diskguard'), '');
    writeFileSync(join(dir, 'queue', 'run', 'RQ-F3.diskguard'), '');
    // The volume recovered after the marks were written: the gate is off, so
    // the marks are stale and the rows record their ordinary market codes.
    writeFileSync(join(dir, 'DISKGUARD_TEST'), '');
    process.env.DISKGUARD_FREE_GB = '250';
    const report = JSON.parse((await run()).lines[0]!);
    expect(report.diskGuardedRows).toBe(2);
    expect(report.diskGate).toEqual({ freeGb: 250, reuseOnlyBelowGb: 100, reuseOnly: false });
    const cp = report.resources.find((r: any) => r.lane === 'codex-personal');
    // RQ-F1/RQ-F2 record their ordinary deferred_after_selection again and
    // RQ-F3 keeps only its market rejection — no disk_guarded codes anywhere.
    expect(cp.blocked).toEqual({
      deferred_after_selection: 2, local_execution_required: 1, missing_capability: 1,
    });
    expect(cp.feedable).toBe(2);
    vi.restoreAllMocks();
    const text = (await run([])).lines.join('\n');
    expect(text).toContain('stale leftovers, not a live block');
    expect(text).toContain('reads 250.0 GB free, reuse-only below 100 GB');
  });

  it('honors the DISK_REUSE_ONLY_GB threshold when weighing stale marks', async () => {
    writeFileSync(join(dir, 'queue', 'status.json'), JSON.stringify({
      schema: 'dispatchd.status.v1', last_tick: new Date().toISOString(), lanes: MLANES,
    }));
    writeFileSync(join(dir, 'queue', 'ready.tsv'), READY2);
    writeFileSync(join(dir, 'queue', 'slots.json'), SLOTS);
    mkdirSync(join(dir, 'queue', 'run'));
    writeFileSync(join(dir, 'queue', 'run', 'RQ-F1.diskguard'), '');
    writeFileSync(join(dir, 'DISKGUARD_TEST'), '');
    // 250 GB is above the default 100 GB threshold but below an operator's
    // raised 300 GB one — the marks stay live evidence either way dispatchd
    // itself would read the gate.
    process.env.DISKGUARD_FREE_GB = '250';
    process.env.DISK_REUSE_ONLY_GB = '300';
    const report = JSON.parse((await run()).lines[0]!);
    expect(report.diskGate).toEqual({ freeGb: 250, reuseOnlyBelowGb: 300, reuseOnly: true });
    const cp = report.resources.find((r: any) => r.lane === 'codex-personal');
    expect(cp.blocked).toMatchObject({ disk_guarded: 1 });
  });

  it('weighs marks against dispatchd\'s published disk_free_gb over the live seam', async () => {
    // dispatchd froze its disk_free_gb at process start and republishes it
    // on every admission block — the figure its reuse-only verdict derives
    // from. The live statvfs seam reads the recovered volume, but the
    // daemon's frozen verdict still holds the marks.
    writeFileSync(join(dir, 'queue', 'status.json'), JSON.stringify({
      schema: 'dispatchd.status.v1', last_tick: new Date().toISOString(), lanes: MLANES,
      admission: { disk_free_gb: 40 },
    }));
    writeFileSync(join(dir, 'queue', 'ready.tsv'), READY2);
    writeFileSync(join(dir, 'queue', 'slots.json'), SLOTS);
    mkdirSync(join(dir, 'queue', 'run'));
    writeFileSync(join(dir, 'queue', 'run', 'RQ-F1.diskguard'), '');
    writeFileSync(join(dir, 'queue', 'run', 'RQ-F3.diskguard'), '');
    writeFileSync(join(dir, 'DISKGUARD_TEST'), '');
    process.env.DISKGUARD_FREE_GB = '250';
    const report = JSON.parse((await run()).lines[0]!);
    // The published sample — not the live 250 GB read — is the gate verdict.
    expect(report.diskGate).toEqual({ freeGb: 40, reuseOnlyBelowGb: 100, reuseOnly: true });
    const cp = report.resources.find((r: any) => r.lane === 'codex-personal');
    expect(cp.blocked).toMatchObject({ disk_guarded: 2, deferred_after_selection: 1 });
    expect(cp.feedable).toBe(1);
    // The mirror case: a published high figure over a live-low seam leaves
    // the marks stale even though the volume reads below threshold now.
    writeFileSync(join(dir, 'queue', 'status.json'), JSON.stringify({
      schema: 'dispatchd.status.v1', last_tick: new Date().toISOString(), lanes: MLANES,
      admission: { disk_free_gb: 5000 },
    }));
    process.env.DISKGUARD_FREE_GB = '50';
    const stale = JSON.parse((await run()).lines[0]!);
    expect(stale.diskGate).toEqual({ freeGb: 5000, reuseOnlyBelowGb: 100, reuseOnly: false });
    expect(stale.resources.find((r: any) => r.lane === 'codex-personal').blocked).toEqual({
      deferred_after_selection: 2, local_execution_required: 1, missing_capability: 1,
    });
    expect(stale.resources.find((r: any) => r.lane === 'codex-personal').feedable).toBe(2);
  });

  it('keeps diskGuardedRows unknown through the CLI when queue/run cannot be listed', async () => {
    writeFileSync(join(dir, 'queue', 'status.json'), JSON.stringify({
      schema: 'dispatchd.status.v1', last_tick: new Date().toISOString(), lanes: MLANES,
    }));
    writeFileSync(join(dir, 'queue', 'ready.tsv'), READY2);
    writeFileSync(join(dir, 'queue', 'slots.json'), SLOTS);
    // A plain file where the run directory should be: readdir fails ENOTDIR.
    writeFileSync(join(dir, 'queue', 'run'), 'not a directory');
    const report = JSON.parse((await run()).lines[0]!);
    expect(report.diskGuardedRows).toBeNull();
    expect(report.resources.every((r: any) => !('disk_guarded' in r.blocked))).toBe(true);
  });
});

describe('ready row validation', () => {
  const VLANES = {
    a: { running: 0, target: 2, held: false },
    b: { running: 0, target: 2, held: false },
  };
  const vrow = (job: string, lane: string, tier = 'work', req?: string, repo = 'phantom') =>
    [job, repo, lane, tier, `/q/prompts/${job}.md`, ...(req === undefined ? [] : [req])].join('\t');

  it('rejects rows the dispatcher drops before the market sees them', () => {
    const ready = [
      vrow('RQ-OK', 'a'),
      vrow('RQ-BADKEY', 'a', 'work', '{"preferred_lane":"a","bogus":1}'),
      vrow('RQ-BADPREF', 'a', 'work', '{"preferred_lane":"NOT_A_LANE"}'),
      vrow('RQ-BADNEEDS', 'a', 'work', '{"needs":"git"}'),
      vrow('RQ-BADNEEDSCAP', 'a', 'work', '{"needs":["git","Bad_Cap"]}'),
      vrow('RQ-BADTIERORD', 'a', 'work', '{"min_tier":"work","max_tier":"fast"}'),
      vrow('RQ-BADREPO', 'other', 'a', 'work', '{"repo":"phantom"}'),
      vrow('RQ-NULLSPEC', 'a', 'work', 'null'),
      vrow('RQ-ARRSPEC', 'a', 'work', '[1,2]'),
      vrow('RQ BAD JOB', 'a'),
      vrow('RQ-BADTIER', 'a', 'bogus-tier'),
      vrow('RQ-BADREPOP', 'a', 'work', undefined, 'a/b'),
      vrow('RQ-BADLANECOL', 'NOT_A_LANE'),
      'RQ-SHORT\ta\tb',
    ].join('\n');
    const hints = readyHints(ready);
    expect(hints.waiting).toBe(1);
    expect(hints.invalid).toBe(12);
    expect(Object.fromEntries(hints.byLane)).toEqual({ a: 1 });
    const report = currentUnfed(JSON.stringify({ lanes: VLANES }), ready);
    expect(report.waiting).toBe(1);
    expect(report.invalidRows).toBe(12);
    // Only the valid row waits, hinted at a: b still sees one row elsewhere.
    expect(report.resources.find(r => r.lane === 'b')).toMatchObject({ waitingElsewhere: 1, unfed: true });
    expect(report.resources.find(r => r.lane === 'a')).toMatchObject({ readyHinted: 1, waitingElsewhere: 0, unfed: false });
  });

  it('rejects inherited names in closed tier, cost and data-class fields', () => {
    const ready = [
      vrow('RQ-TIER', 'a', 'constructor'),
      vrow('RQ-MIN', 'a', 'work', '{"min_tier":"toString"}'),
      vrow('RQ-MAX', 'a', 'work', '{"max_tier":"valueOf"}'),
      vrow('RQ-COST', 'a', 'work', '{"max_cost_class":"__proto__"}'),
      vrow('RQ-DATA', 'a', 'work', '{"data_class":"hasOwnProperty"}'),
    ].join('\n');
    const report = currentUnfed(JSON.stringify({ lanes: VLANES }), ready);
    expect(report).toMatchObject({ waiting: 0, invalidRows: 5, unfedLanes: [] });
  });

  it('resolves spec-less rows from the router-queue.md envelope like the dispatcher', () => {
    const routerQueue = [
      '- READY RQ-ENV (P1, pool=codex-personal, needs=git|secrets:DEPLOY_KEY, tier=mid): do the thing',
      '- CLAIMED 03:17 dispatchd worker RQ-ENV2 (lane=claude, exclusive=true, impact=2): other',
      '- READY RQ-SPEC (P1, pool=claude): conflicting envelope the spec column overrides',
    ].join('\n');
    const ready = [
      vrow('RQ-ENV', 'codex-cmp'),
      vrow('RQ-ENV2', 'codex-cmp'),
      vrow('RQ-PLAIN', 'codex-cmp'),
      vrow('RQ-SPEC', 'codex-cmp', 'work', '{"preferred_lane":"devin"}'),
    ].join('\n');
    const hints = readyHints(ready, routerQueue);
    expect(hints.waiting).toBe(4);
    expect(hints.invalid).toBe(0);
    // pool=/lane= attrs beat the lane column; an embedded spec column beats the envelope.
    expect(hints.rows[0]).toMatchObject({ hint: 'codex-personal', needs: ['git', 'secrets:DEPLOY_KEY'] });
    expect(hints.rows[1]).toMatchObject({ hint: 'claude' });
    expect(hints.rows[2]).toMatchObject({ hint: 'codex-cmp', needs: [] });
    expect(hints.rows[3]).toMatchObject({ hint: 'devin' });
  });

  it('rejects a row whose envelope fails validation', () => {
    const routerQueue = '- READY RQ-BADENV (P1, pool=codex-cmp, exclusive=maybe): x';
    const hints = readyHints(vrow('RQ-BADENV', 'codex-cmp'), routerQueue);
    expect(hints.waiting).toBe(0);
    expect(hints.invalid).toBe(1);
  });

  it('lets the envelope replace a bad lane cell, while a bare bad lane cell still rejects', () => {
    // dispatchd's routed pass resolves the `(attrs)` envelope before launch
    // and writes the spec into the requirements cell, so the lane column is
    // never consulted for an enveloped row — a bad lane cell cannot reject
    // it. With no envelope the requirements fallback still applies: the lane
    // column defaults to preferred_lane and must be a lane id or empty.
    const routerQueue = [
      '- READY RQ-BADLANE (P1, pool=codex-cmp): valid envelope',
      '- READY RQ-OPENLANE (P1, pool=claude): envelope supplies the hint',
    ].join('\n');
    const ready = [
      vrow('RQ-BADLANE', 'NOT_A_LANE'),
      vrow('RQ-OPENLANE', ''),
      vrow('RQ-NOENV', 'NOT_A_LANE'),
      'RQ-RAWOPEN\tphantom\t\twork\t/q/prompts/RQ-RAWOPEN.md',
    ].join('\n');
    const hints = readyHints(ready, routerQueue);
    expect(hints.waiting).toBe(3);
    expect(hints.invalid).toBe(1);
    // The envelope's pool= hint applies past the bad lane cell; an empty lane
    // cell with no envelope stays open.
    expect(hints.rows[0]).toMatchObject({ hint: 'codex-cmp' });
    expect(hints.rows[1]).toMatchObject({ hint: 'claude' });
    expect(hints.rows[2]).toMatchObject({ hint: null });
  });

  it('keeps the row repo through the envelope like the dispatcher re-parse', () => {
    const routerQueue = '- READY RQ-ENV (P1): open envelope row';
    const ready = vrow('RQ-ENV', 'codex-personal');
    const hints = readyHints(ready, routerQueue);
    expect(hints.rows[0]).toMatchObject({ hint: null, repo: 'phantom' });
    // repo_unserved is scored by the real repo: served on codex-personal's allowlist,
    // blocked on claude's — never reported for every envelope row at once.
    const lanes = {
      'codex-personal': { running: 0, target: 1, held: false },
      claude: { running: 0, target: 1, held: false },
    };
    const slots = JSON.stringify({ 'codex-personal': { repos: ['phantom'] }, claude: { repos: ['other-repo'] } });
    const report = currentUnfed(JSON.stringify({ lanes }), ready, { slots, routerQueue });
    const byLane = Object.fromEntries(report.resources.map(r => [r.lane, r]));
    expect(byLane['codex-personal']!.blocked).toEqual({ deferred_after_selection: 1 });
    expect(byLane.claude!.blocked).toEqual({ repo_unserved: 1 });
  });

  it('counts the first JID+tier-valid row per job by raw lane when admission stopped', () => {
    const status = JSON.stringify({ lanes: VLANES, paused: 'hold' });
    const ready = [
      vrow('RQ-OK', 'a'),
      vrow('RQ-BADSPEC', 'a', 'work', '{"bogus":1}'),
      vrow('RQ-BADSPEC', 'b'),
      vrow('RQ-BADTIER', 'a', 'bogus-tier'),
    ].join('\n');
    const report = currentUnfed(status, ready);
    expect(report.fleetStop).toBe('admission_stopped');
    // The stopped _waiting never parses requirements: the bad spec still waits,
    // hinted by its raw lane column; the bad tier row does not.
    expect(report.waiting).toBe(2);
    expect(report.invalidRows).toBe(2);
    expect(report.resources.find(r => r.lane === 'a')).toMatchObject({ readyHinted: 2, waitingElsewhere: 0, unfed: false });
    expect(report.resources.find(r => r.lane === 'b')).toMatchObject({ waitingElsewhere: 2, unfed: true, blocked: { admission_stopped: 2 } });
  });
});

describe('candidate admission', () => {
  const ALANES = {
    a: { running: 0, target: 2, held: false },
    b: { running: 0, target: 2, held: false },
  };
  const arow = (job: string, repo = 'phantom', prompt = `/q/prompts/${job}.md`, lane = 'a') =>
    [job, repo, lane, 'work', prompt].join('\t');

  it('counts dispatchd candidate-gate rejections as invalid rows when verdicts are supplied', () => {
    const admission = new Map([
      [readyAdmissionKey('ghost', '/q/prompts/RQ-NOREPO.md'), 'repo_missing' as const],
      [readyAdmissionKey('phantom', '/q/prompts/RQ-NOPROMPT.md'), 'prompt_missing' as const],
      [readyAdmissionKey('phantom', '/elsewhere/RQ-OUT.md'), 'prompt_outside_prompts' as const],
    ]);
    const ready = [
      arow('RQ-OK'),
      arow('RQ-NOREPO', 'ghost'),
      arow('RQ-NOPROMPT'),
      arow('RQ-OUT', 'phantom', '/elsewhere/RQ-OUT.md'),
      [arow('RQ-BADSPEC'), '{"bogus":1}'].join('\t'),
    ].join('\n');
    const report = currentUnfed(JSON.stringify({ lanes: ALANES }), ready, { admission });
    // Three gate rejections plus the spec-invalid row; only RQ-OK waits.
    expect(report.waiting).toBe(1);
    expect(report.invalidRows).toBe(4);
    const hints = readyHints(ready, null, null, admission);
    expect(hints.waiting).toBe(1);
    expect(hints.invalid).toBe(4);
    // The same rows without verdicts keep the gate unmodelled: all but the
    // spec-invalid row wait, exactly like before.
    const unmodelled = currentUnfed(JSON.stringify({ lanes: ALANES }), ready);
    expect(unmodelled.waiting).toBe(4);
    expect(unmodelled.invalidRows).toBe(1);
  });

  it('keeps gate-rejected rows in the stopped waiting set like dispatchd', () => {
    // An admission-stopped tick never ran dispatchd's candidate gate either:
    // its _waiting counts every JID+tier-valid row by raw lane, gate verdicts
    // or not — while invalidRows still names what the market could not take.
    const admission = new Map([[readyAdmissionKey('ghost', '/q/prompts/RQ-NOREPO.md'), 'repo_missing' as const]]);
    const status = JSON.stringify({ lanes: ALANES, paused: 'hold' });
    const ready = [arow('RQ-OK'), arow('RQ-NOREPO', 'ghost')].join('\n');
    const report = currentUnfed(status, ready, { admission });
    expect(report.fleetStop).toBe('admission_stopped');
    expect(report.waiting).toBe(2);
    expect(report.invalidRows).toBe(1);
  });

  it('reads the live gate end to end: repo clone and prompt file decide invalidRows', async () => {
    // dispatchd's host signature is ~/Projects/ashlrai; create it under the
    // worker home and remove it again so sibling tests stay unmodelled.
    const projects = join(homedir(), 'Projects');
    mkdirSync(join(projects, 'ashlrai', 'phantom'), { recursive: true });
    try {
      // The literal prompts-prefix check compares realpath output, so the
      // runs root must be canonical (macOS tmpdir crosses /var -> /private/var).
      const root = realpathSync(dir);
      const prompts = join(root, 'queue', 'prompts');
      mkdirSync(prompts, { recursive: true });
      const okPrompt = join(prompts, 'RQ-OK.md');
      writeFileSync(okPrompt, 'task');
      const savedRuns = process.env.ASHLR_RUNS_DIR;
      process.env.ASHLR_RUNS_DIR = root;
      try {
        writeFileSync(join(root, 'queue', 'status.json'), JSON.stringify({
          schema: 'dispatchd.status.v1', last_tick: new Date().toISOString(), lanes: LANES,
        }));
        writeFileSync(join(root, 'queue', 'ready.tsv'), [
          [ 'RQ-OK', 'phantom', 'codex-personal', 'work', okPrompt ].join('\t'),
          [ 'RQ-NOREPO', 'ghost', 'codex-personal', 'work', okPrompt ].join('\t'),
          [ 'RQ-NOPROMPT', 'phantom', 'codex-personal', 'work', join(prompts, 'gone.md') ].join('\t'),
          [ 'RQ-OUTSIDE', 'phantom', 'codex-personal', 'work', join(root, 'queue', 'outside.md') ].join('\t'),
        ].join('\n'));
        const { code, lines } = await run();
        // Exit 1: the one admitted row still waits on a full lane — unfed.
        expect(code).toBe(1);
        const report = JSON.parse(lines.at(-1)!);
        expect(report.invalidRows).toBe(3);
        expect(report.waiting).toBe(1);
      } finally {
        if (savedRuns === undefined) delete process.env.ASHLR_RUNS_DIR;
        else process.env.ASHLR_RUNS_DIR = savedRuns;
      }
    } finally {
      rmSync(projects, { recursive: true, force: true });
    }
  });
});

describe('fleet stop verdicts', () => {
  const STOP_LANES = { a: { running: 0, target: 2, held: false }, b: { running: 1, target: 1, held: false } };
  const TWO_WAITING = [row('RQ-A', 'b'), row('RQ-B', 'b')].join('\n');

  it.each([{ running: 1 }, { target: 3 }, { headroom: 1 }, { held: true }])(
    'withholds published lane demand and blockers when the lane contradicts its status tick (%j)',
    conflict => {
      const entry = { running: 0, target: 2, headroom: 2, held: false,
        waiting_elsewhere: 2, blocked: { global_admission: 2 } };
      const report = currentUnfed(JSON.stringify({
        lanes: { ...STOP_LANES, a: { ...STOP_LANES.a, target: 3, effective_target: 2 } },
        unfed_capacity: { waiting: 2, lanes: { a: { ...entry, ...conflict } } },
      }), TWO_WAITING);
      expect(report).toMatchObject({ waiting: 2, unfedSlots: null, unfedLanes: [], fleetStop: null });
      expect(report.resources.find(r => r.lane === 'a')).toMatchObject({
        target: 2, headroom: 2, waitingElsewhere: null, unfed: null, blocked: {},
      });
      const matching = currentUnfed(JSON.stringify({
        lanes: { ...STOP_LANES, a: { ...STOP_LANES.a, target: 3, effective_target: 2 } },
        unfed_capacity: { waiting: 2, lanes: { a: entry } },
      }), TWO_WAITING);
      expect(matching).toMatchObject({ unfedSlots: 2, unfedLanes: ['a'], fleetStop: 'global_admission' });
    },
  );

  it('reports admission_stopped from a pause marker or a tripped admission gate', () => {
    for (const extra of [
      { paused: 'maintenance window' },
      { admission: { gate_reason: 'loadavg 8.0 > 4.0 (2 x ncpu)', admit: false, decision: 'stop' } },
    ]) {
      const report = currentUnfed(JSON.stringify({ lanes: STOP_LANES, ...extra }), TWO_WAITING);
      expect(report.source).toBe('derived');
      expect(report.fleetStop).toBe('admission_stopped');
      expect(report.resources.find(r => r.lane === 'a')!.blocked).toEqual({ admission_stopped: 2 });
      expect(report.resources.find(r => r.lane === 'b')!.blocked).toEqual({});
    }
  });

  it('reports global_admission when the fleet cap or launch budget was spent', () => {
    for (const extra of [
      { admission: { running: 4, cap: 4, claim_limit: 8, admit: false, decision: 'stop' } },
      { admission: { running: 1, cap: 9, claim_limit: 8, admit: false, decision: 'stop' }, launched_this_tick: ['RQ-1', 'RQ-2', 'RQ-3', 'RQ-4', 'RQ-5', 'RQ-6', 'RQ-7', 'RQ-8'] },
      { admission: { admit: false, decision: 'stop' } },
    ]) {
      const report = currentUnfed(JSON.stringify({ lanes: STOP_LANES, ...extra }), TWO_WAITING);
      expect(report.fleetStop).toBe('global_admission');
      expect(report.resources.find(r => r.lane === 'a')!.blocked).toEqual({ global_admission: 2 });
    }
  });

  it('leaves per-lane derivation alone when the tick admitted work', () => {
    const status = JSON.stringify({
      lanes: STOP_LANES,
      admission: { running: 1, cap: 9, claim_limit: 8, admit: true, decision: 'admit', gate_reason: null },
      launched_this_tick: ['RQ-1'],
    });
    const report = currentUnfed(status, TWO_WAITING);
    expect(report.fleetStop).toBeNull();
    expect(report.resources.find(r => r.lane === 'a')!.blocked).toEqual({});
  });

  it.each([
    { admit: true, decision: 'stop' },
    { admit: false, decision: 'admit', gate_reason: 'load guard' },
    { admit: 'false', decision: 'stop' },
    { admit: false, decision: 'unknown' },
  ])('discards malformed or contradictory embedded admission evidence (%j)', admission => {
    const status = JSON.stringify({ lanes: STOP_LANES, admission });
    const ready = [TWO_WAITING, `${row('RQ-INVALID', 'b')}\t{broken`].join('\n');
    const report = currentUnfed(status, ready);
    expect(report).toMatchObject({ fleetStop: null, waiting: 2, invalidRows: 1 });
    expect(report.resources.find(r => r.lane === 'a')?.blocked).toEqual({});
  });

  it('uses timestamped admission evidence only from the status tick', () => {
    const tick = '2026-11-26T10:00:00-0500';
    const ready = [TWO_WAITING, `${row('RQ-INVALID', 'b')}\t{broken`].join('\n');
    const reportAt = (ts: string) => currentUnfed(JSON.stringify({
      last_tick: tick,
      lanes: STOP_LANES,
      admission: { ts, gate_reason: 'load guard', admit: false },
    }), ready);

    expect(reportAt(tick)).toMatchObject({ fleetStop: 'admission_stopped', waiting: 3 });
    for (const ts of ['2026-11-26T09:59:59-0500', '2026-11-26T10:00:01-0500']) {
      const report = reportAt(ts);
      expect(report).toMatchObject({ fleetStop: null, waiting: 2, invalidRows: 1 });
      expect(report.resources.find(r => r.lane === 'a')?.blocked).toEqual({});
    }
  });

  it.each([
    { ts: '2026-11-26T09:59:59-0500', running: 4, cap: 4 },
    { admit: true, decision: 'stop' },
  ])('reads the stop code back from published reasons with unusable embedded evidence (%j)', admission => {
    const status = JSON.stringify({
      lanes: STOP_LANES,
      last_tick: '2026-11-26T10:00:00-0500',
      admission,
      unfed_capacity: {
        waiting: 2,
        lanes: {
          a: { waiting_elsewhere: 2, blocked: { admission_stopped: 2 } },
          b: { waiting_elsewhere: 0, blocked: {} },
        },
      },
    });
    const report = currentUnfed(status, TWO_WAITING);
    expect(report.source).toBe('dispatcher');
    expect(report.fleetStop).toBe('admission_stopped');
  });

  it.each([
    [{ paused: 'maintenance' }, 'admission_stopped'],
    [{ admission: { gate_reason: 'load guard' } }, 'admission_stopped'],
    [{ admission: { running: 1, cap: 1 } }, 'global_admission'],
    [{ admission: { claim_limit: 1 }, launched_this_tick: ['RQ-1'] }, 'global_admission'],
  ])('honors the fleet stop with published lane data and no blocked rows (%j)', (extra, stop) => {
    const report = currentUnfed(JSON.stringify({
      lanes: STOP_LANES,
      ...extra,
      unfed_capacity: {
        waiting: 0,
        lanes: { a: { waiting_elsewhere: 0, blocked: {} } },
      },
    }), '');
    expect(report).toMatchObject({ source: 'dispatcher', fleetStop: stop, unfedLanes: [] });
  });

  it('lets a published admission stop outrank a status-level spent cap', () => {
    const published = (blocked: Record<string, number>) => ({
      waiting: 2,
      lanes: { a: { waiting_elsewhere: 2, blocked }, b: { waiting_elsewhere: 0, blocked: {} } },
    });
    const raised = currentUnfed(JSON.stringify({
      lanes: STOP_LANES,
      admission: { running: 1, cap: 1, reason: 'cap spent' },
      unfed_capacity: published({ admission_stopped: 2 }),
    }), TWO_WAITING);
    // status.json's reason describes the cap, not the gate the lanes recorded.
    expect(raised).toMatchObject({ source: 'dispatcher', fleetStop: 'admission_stopped', fleetStopWhy: null });

    const kept = currentUnfed(JSON.stringify({
      lanes: STOP_LANES,
      paused: 'maintenance window',
      unfed_capacity: published({ global_admission: 2 }),
    }), TWO_WAITING);
    expect(kept).toMatchObject({ fleetStop: 'admission_stopped', fleetStopWhy: 'pause file: maintenance window' });
  });

  it('prints the fleet stop line in text output', async () => {
    writeFileSync(join(dir, 'queue', 'status.json'), JSON.stringify({
      schema: 'dispatchd.status.v1', last_tick: new Date().toISOString(), lanes: STOP_LANES, paused: 'hold',
    }));
    writeFileSync(join(dir, 'queue', 'ready.tsv'), TWO_WAITING);
    const result = await run([]);
    expect(result.code).toBe(1);
    expect(result.lines).toContain('a  0/2 running (0%), 0 hinted here  UNFED: 2 free, 2 rows waiting elsewhere (admission_stopped 2), 0 feedable');
    expect(result.lines.join('\n')).toContain('Fleet admission stopped (pause file: hold)');
    expect(result.lines.join('\n')).toContain('status.json admission verdict');
  });

  it('names the PAUSE file reasons and timestamp the tick recorded', () => {
    const report = currentUnfed(JSON.stringify({
      lanes: STOP_LANES, paused: '2026-11-28 13:16:18 disk=14G',
    }), TWO_WAITING);
    expect(report.fleetStop).toBe('admission_stopped');
    expect(report.fleetStopWhy).toBe(
      `pause file: disk=14G, since ${new Date('2026-11-28 13:16:18').toISOString()}`);
    const bare = currentUnfed(JSON.stringify({ lanes: STOP_LANES, paused: 'maintenance window' }), TWO_WAITING);
    expect(bare.fleetStopWhy).toBe('pause file: maintenance window');
    const flagOnly = currentUnfed(JSON.stringify({ lanes: STOP_LANES, paused: true }), TWO_WAITING);
    expect(flagOnly.fleetStopWhy).toBe('pause file on');
  });

  it('names the admission gate reasons and joined admission reason', () => {
    const gated = currentUnfed(JSON.stringify({
      lanes: STOP_LANES,
      admission: { gate_reason: 'disk_free 12GB < 20GB; loadavg 8.0 > 4.0 (2 x ncpu)', admit: false, decision: 'stop' },
    }), TWO_WAITING);
    expect(gated.fleetStop).toBe('admission_stopped');
    expect(gated.fleetStopWhy).toBe('admission gate: disk_free 12GB < 20GB; loadavg 8.0 > 4.0 (2 x ncpu)');
    const capped = currentUnfed(JSON.stringify({
      lanes: STOP_LANES,
      admission: { running: 9, cap: 9, reason: 'at_cap running 9 >= cap 9', admit: false, decision: 'stop' },
    }), TWO_WAITING);
    expect(capped.fleetStop).toBe('global_admission');
    expect(capped.fleetStopWhy).toBe('at_cap running 9 >= cap 9');
  });

  it('composes cap and launch-budget detail when the dispatcher kept no reason string', () => {
    const budget = currentUnfed(JSON.stringify({
      lanes: STOP_LANES,
      admission: { running: 1, cap: 9, claim_limit: 8, admit: true, decision: 'admit' },
      launched_this_tick: ['RQ-1', 'RQ-2', 'RQ-3', 'RQ-4', 'RQ-5', 'RQ-6', 'RQ-7', 'RQ-8'],
    }), TWO_WAITING);
    expect(budget.fleetStop).toBe('global_admission');
    expect(budget.fleetStopWhy).toBe('launch budget spent: 8 launches reached claim_limit 8');
    const capped = currentUnfed(JSON.stringify({
      lanes: STOP_LANES,
      admission: { running: 9, cap: 9, admit: true, decision: 'admit' },
    }), TWO_WAITING);
    expect(capped.fleetStop).toBe('global_admission');
    expect(capped.fleetStopWhy).toBe('fleet cap reached: running 9 >= cap 9');
  });

  it('keeps fleetStopWhy null when no stop was recorded or the stop kept no detail', () => {
    const admitted = currentUnfed(JSON.stringify({
      lanes: STOP_LANES,
      admission: { running: 1, cap: 9, claim_limit: 8, admit: true, decision: 'admit', gate_reason: null },
      launched_this_tick: ['RQ-1'],
    }), TWO_WAITING);
    expect(admitted).toMatchObject({ fleetStop: null, fleetStopWhy: null });
    // A foreign-tick admission block supplies no reason detail even when
    // published blocked codes still carry the fleet stop.
    const foreign = currentUnfed(JSON.stringify({
      lanes: STOP_LANES,
      last_tick: '2026-11-26T10:00:00-0500',
      admission: { ts: '2026-11-26T09:00:00-0500', gate_reason: 'load guard', admit: false, decision: 'stop' },
      unfed_capacity: { waiting: 2, lanes: { a: { waiting_elsewhere: 2, blocked: { admission_stopped: 2 } } } },
    }), TWO_WAITING);
    expect(foreign).toMatchObject({ source: 'dispatcher', fleetStop: 'admission_stopped', fleetStopWhy: null });
    // With no recorded detail the text render keeps its generic wording.
    const full = { ...foreign, marketTruncated: false, history: foldUnfedHistory('', 0, 24),
      overrides: foldMarketOverrides('', 0, 24), claims: foldClaimOverrides('', 0, 24),
      decisionOutcomes: foldDecisionOutcomes('', '', 0, 24), rejections: foldRouteRejections('', 0, 24),
      reroutes: foldReroutes('', 0, 24) };
    expect(renderUnfed(full).join('\n')).toContain('Fleet admission stopped (pause, disk guard or load gate)');
  });

  it('names the desktop update interlock when published codes stop the market unexplained', () => {
    const status = JSON.stringify({
      lanes: STOP_LANES,
      unfed_capacity: {
        waiting: 2,
        lanes: {
          a: { waiting_elsewhere: 2, blocked: { admission_stopped: 2 } },
          b: { waiting_elsewhere: 0, blocked: {} },
        },
      },
    });
    // dispatchd's held sentinel is the only market skip status.json cannot
    // record, so a held probe names the unexplained stop.
    expect(currentUnfed(status, TWO_WAITING, { desktopInterlock: true }))
      .toMatchObject({ fleetStop: 'admission_stopped', fleetStopWhy: 'desktop update interlock held' });
    // A released or unprobed sentinel leaves the stop unexplained.
    expect(currentUnfed(status, TWO_WAITING, { desktopInterlock: false }))
      .toMatchObject({ fleetStop: 'admission_stopped', fleetStopWhy: null });
    expect(currentUnfed(status, TWO_WAITING))
      .toMatchObject({ fleetStop: 'admission_stopped', fleetStopWhy: null });
  });

  it('keeps recorded stop reasons ahead of the interlock and never labels a spent budget', () => {
    const published = (blocked: Record<string, number>) => ({
      waiting: 2,
      lanes: { a: { waiting_elsewhere: 2, blocked }, b: { waiting_elsewhere: 0, blocked: {} } },
    });
    const paused = currentUnfed(JSON.stringify({
      lanes: STOP_LANES,
      paused: 'maintenance window',
      unfed_capacity: published({ admission_stopped: 2 }),
    }), TWO_WAITING, { desktopInterlock: true });
    expect(paused).toMatchObject({ fleetStop: 'admission_stopped', fleetStopWhy: 'pause file: maintenance window' });
    const spent = currentUnfed(JSON.stringify({
      lanes: STOP_LANES,
      admission: { running: 2, cap: 2, reason: 'at_cap running 2 >= cap 2' },
      unfed_capacity: published({ global_admission: 2 }),
    }), TWO_WAITING, { desktopInterlock: true });
    expect(spent).toMatchObject({ fleetStop: 'global_admission', fleetStopWhy: 'at_cap running 2 >= cap 2' });
  });

  it('reads the held sentinel end to end through the shared unfed read', async () => {
    // dispatchd's held sentinel is ~/.ashlr/DESKTOP_UPDATE_STOP. A private
    // home keeps that probe off the worker home other suites share.
    const home = mkdtempSync(join(tmpdir(), 'fleet-unfed-interlock-'));
    const sentinel = join(home, '.ashlr', 'DESKTOP_UPDATE_STOP');
    mkdirSync(dirname(sentinel), { recursive: true });
    writeFileSync(sentinel, '{}');
    try {
      writeFileSync(join(dir, 'queue', 'status.json'), JSON.stringify({
        schema: 'dispatchd.status.v1', last_tick: new Date().toISOString(), lanes: STOP_LANES,
        unfed_capacity: {
          waiting: 2,
          lanes: {
            a: { waiting_elsewhere: 2, blocked: { admission_stopped: 2 } },
            b: { waiting_elsewhere: 0, blocked: {} },
          },
        },
      }));
      writeFileSync(join(dir, 'queue', 'ready.tsv'), TWO_WAITING);
      const report = await readUnfedReport({ runsDir: dir, interlockHome: home, now: () => Date.now() });
      expect(unfedExitCode(report)).toBe(1);
      expect(renderUnfed(report).join('\n')).toContain('Fleet admission stopped (desktop update interlock held)');
      expect(report).toMatchObject({ fleetStop: 'admission_stopped', fleetStopWhy: 'desktop update interlock held' });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('bounds fleet-stop reason text to one plain line', () => {
    const report = currentUnfed(JSON.stringify({
      lanes: STOP_LANES,
      admission: { gate_reason: `loadavg ${'9'.repeat(400)}\nsecond line`, admit: false, decision: 'stop' },
    }), TWO_WAITING);
    expect(report.fleetStopWhy).not.toBeNull();
    expect(report.fleetStopWhy).toContain('admission gate: loadavg');
    expect(report.fleetStopWhy).not.toContain('\n');
    expect(report.fleetStopWhy!.length).toBeLessThanOrEqual(400);
  });

  it('prints the recorded fleet-stop reason in text output', async () => {
    writeFileSync(join(dir, 'queue', 'status.json'), JSON.stringify({
      schema: 'dispatchd.status.v1', last_tick: new Date().toISOString(), lanes: STOP_LANES,
      paused: '2026-11-28 13:16:18 disk=14G',
    }));
    writeFileSync(join(dir, 'queue', 'ready.tsv'), TWO_WAITING);
    const result = await run([]);
    expect(result.code).toBe(1);
    expect(result.lines.join('\n')).toContain('Fleet admission stopped (pause file: disk=14G, since ');
    expect(result.lines.join('\n')).toContain('the market was not evaluated this tick.');
  });
});
