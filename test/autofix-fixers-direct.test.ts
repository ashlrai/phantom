/**
 * Behavior contract for the autofix fixers, driven directly with the in-memory host
 * (the runAutofix suites only reach them through a whole snapshot).
 */
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  fixOutsideLoad, fixReleaseStuckDraft, fixStuckLane, isDispatchdBinary, isSandboxProfileName,
  laneTargetFromSlots, newerReleasePublished, pinnedDrift, reportPinnedHandEdit, tagOf,
} from '../src/core/autofix/fixers.js';
import { createMemoryHost } from '../src/core/autofix/host.js';
import type { LedgerLine, PinnedFile, Proc, ReleaseDraft } from '../src/core/autofix/types.js';

const NOW = new Date('2026-12-21T12:00:00.000Z');
const SHA = 'a'.repeat(40);

const draft = (tag: string, over: Partial<ReleaseDraft> = {}): ReleaseDraft =>
  ({ id: 7, tag, sha: SHA, draft: true, assetCount: 0, createdAtMs: NOW.getTime(), ...over });
const proc = (over: Partial<Proc> = {}): Proc =>
  ({ pid: 4242, ppid: 1, uid: 501, nice: 0, comm: '/usr/bin/some-tool', dispatchdOwned: false, ...over });

describe('tagOf', () => {
  it('finds the first strict semver tag and nothing else', () => {
    expect(tagOf('release v1.2.3 is stuck')).toBe('v1.2.3');
    expect(tagOf('no tag here, only 1.2.3')).toBeNull();
    expect(tagOf('v1.2')).toBeNull();
  });
});

describe('newerReleasePublished', () => {
  it('is true only for a higher published (non-draft) semver', () => {
    const published = (tag: string): ReleaseDraft => draft(tag, { draft: false });
    expect(newerReleasePublished('v1.2.3', [published('v1.2.4')])).toBe(true);
    expect(newerReleasePublished('v1.2.3', [published('v2.0.0')])).toBe(true);
    expect(newerReleasePublished('v1.2.3', [published('v1.2.3'), published('v1.2.2')])).toBe(false);
  });
  it('ignores higher drafts and compares numerically, not lexically', () => {
    expect(newerReleasePublished('v1.2.3', [draft('v9.0.0')])).toBe(false);
    expect(newerReleasePublished('v1.9.0', [draft('v1.10.0', { draft: false })])).toBe(true);
  });
  it('refuses a malformed own tag or a malformed published tag', () => {
    expect(newerReleasePublished('1.2.3', [draft('v9.9.9', { draft: false })])).toBe(false);
    expect(newerReleasePublished('v01.2.3', [draft('v9.9.9', { draft: false })])).toBe(false);
    expect(newerReleasePublished('v1.2.3', [draft('v9.9.9-rc1', { draft: false })])).toBe(false);
  });
});

describe('laneTargetFromSlots', () => {
  const slots = JSON.stringify({ lanes: { claude: { target: 21 }, held: { target: 0 }, bad: { target: -1 } } });
  it('reads a lane target, including an intentional zero', () => {
    expect(laneTargetFromSlots(slots, 'claude')).toBe(21);
    expect(laneTargetFromSlots(slots, 'held')).toBe(0);
  });
  it('also accepts the flat shape without a lanes wrapper', () => {
    expect(laneTargetFromSlots(JSON.stringify({ devin: { target: 6 } }), 'devin')).toBe(6);
  });
  it('answers null for missing, negative, non-integer, malformed or unsafe input', () => {
    expect(laneTargetFromSlots(slots, 'zai')).toBeNull();
    expect(laneTargetFromSlots(slots, 'bad')).toBeNull();
    expect(laneTargetFromSlots(JSON.stringify({ x1: { target: 1.5 } }), 'x1')).toBeNull();
    expect(laneTargetFromSlots('{not json', 'claude')).toBeNull();
    expect(laneTargetFromSlots(null, 'claude')).toBeNull();
    expect(laneTargetFromSlots(slots, '../claude')).toBeNull();
  });
});

describe('isDispatchdBinary / isSandboxProfileName', () => {
  it('matches dispatchd by basename only', () => {
    expect(isDispatchdBinary('/Users/x/.ashlr-runs/bin/dispatchd.py')).toBe(true);
    expect(isDispatchdBinary('DISPATCHD')).toBe(true);
    expect(isDispatchdBinary('/usr/bin/dispatchd-helper')).toBe(false);
  });
  it('treats .sb files and sandbox-profile names as pinned profiles', () => {
    expect(isSandboxProfileName('lane.sb')).toBe(true);
    expect(isSandboxProfileName('my-sandbox-profile.txt')).toBe(true);
    expect(isSandboxProfileName('notes.txt')).toBe(false);
  });
});

describe('fixOutsideLoad', () => {
  const ctx = (dryRun = false, ledger: LedgerLine[] = []) =>
    ({ host: createMemoryHost({ now: NOW }), dryRun, ledger });

  it('does nothing while load is at or under loadPerCpu * ncpu', () => {
    const c = ctx();
    expect(fixOutsideLoad(8, 4, 2, [proc()], c)).toEqual([]);
    expect(c.host.calls).toEqual([]);
  });
  it('does nothing without a usable cpu count', () => {
    expect(fixOutsideLoad(99, 0, 2, [proc()], ctx())).toEqual([]);
  });
  it('renices an ordinary process, a batch daemon harder, and applies', () => {
    const c = ctx();
    const lines = fixOutsideLoad(20, 4, 2, [proc({ pid: 10 }), proc({ pid: 11, comm: '/usr/libexec/mds' })], c);
    expect(c.host.calls).toEqual([
      ['renice', '-n', '15', '-p', '10'],
      ['renice', '-n', '20', '-p', '11'],
    ]);
    expect(lines.map((l) => l.result)).toEqual(['applied', 'applied']);
  });
  it('never touches protected processes (init, dispatchd, kernel, interactive apps)', () => {
    const c = ctx();
    const lines = fixOutsideLoad(50, 2, 2, [
      proc({ pid: 1 }),
      proc({ pid: 20, comm: '/x/dispatchd.py' }),
      proc({ pid: 21, dispatchdOwned: true }),
      proc({ pid: 22, comm: 'kernel_task' }),
      proc({ pid: 23, comm: '/Applications/Slack' }),
      proc({ pid: 24, nice: 15 }),
    ], c);
    expect(lines).toEqual([]);
    expect(c.host.calls).toEqual([]);
  });
  it('plans without executing under dry-run', () => {
    const c = ctx(true);
    const lines = fixOutsideLoad(20, 4, 2, [proc()], c);
    expect(lines.map((l) => l.result)).toEqual(['dry-run']);
    expect(c.host.calls).toEqual([]);
  });
  it('records a failed renice and does not repeat an already-applied one', () => {
    const failing = ctx();
    failing.host.onExec = () => ({ code: 1, stdout: '', stderr: 'nope' });
    expect(fixOutsideLoad(20, 4, 2, [proc()], failing)[0]).toMatchObject({ result: 'failed', after: { code: 1 } });

    const first = ctx();
    const [applied] = fixOutsideLoad(20, 4, 2, [proc()], first);
    const again = ctx(false, [applied!]);
    const [repeat] = fixOutsideLoad(20, 4, 2, [proc()], again);
    expect(repeat!.result).toBe('skipped');
    expect(again.host.calls).toEqual([]);
  });
});

describe('fixReleaseStuckDraft', () => {
  const log = `dispatch ${SHA}\naudit absent for v1.2.3\n`;
  it('kickstarts the release autorun for a stuck draft and nothing more when no audit is missing', () => {
    const host = createMemoryHost({ now: NOW, uid: 501 });
    const lines = fixReleaseStuckDraft(draft('v1.2.3'), 'all quiet', { host, dryRun: false, ledger: [] });
    expect(host.calls).toEqual([['launchctl', 'kickstart', 'gui/501/ai.ashlr.release-autorun']]);
    expect(lines.map((l) => l.action)).toEqual(['kickstart-release-autorun']);
  });
  it('also dispatches the dependency audit when the log names this sha near "audit absent"', () => {
    const host = createMemoryHost({ now: NOW });
    const lines = fixReleaseStuckDraft(draft('v1.2.3'), log, { host, dryRun: false, ledger: [] });
    expect(host.calls[1]).toEqual(['gh', 'workflow', 'run', 'dependency-audit.yml', '--repo', 'ashlrai/phantom', '--ref', 'v1.2.3']);
    expect(lines.map((l) => l.action)).toEqual(['kickstart-release-autorun', 'dispatch-dependency-audit']);
  });
  it('ignores an "audit absent" line that names a different sha', () => {
    const host = createMemoryHost({ now: NOW });
    const lines = fixReleaseStuckDraft(draft('v1.2.3'), `dispatch ${'b'.repeat(40)}\naudit absent\n`, { host, dryRun: false, ledger: [] });
    expect(lines).toHaveLength(1);
  });
  it('plans both actions under dry-run without executing', () => {
    const host = createMemoryHost({ now: NOW });
    const lines = fixReleaseStuckDraft(draft('v1.2.3'), log, { host, dryRun: true, ledger: [] });
    expect(lines.map((l) => l.result)).toEqual(['dry-run', 'dry-run']);
    expect(host.calls).toEqual([]);
  });
  it('does not nudge twice inside the retry window, but nudges again after a full stuck window', () => {
    const first = createMemoryHost({ now: NOW });
    const [kick] = fixReleaseStuckDraft(draft('v1.2.3'), '', { host: first, dryRun: false, ledger: [] });
    const soon = createMemoryHost({ now: new Date(NOW.getTime() + 60_000) });
    const [skipped] = fixReleaseStuckDraft(draft('v1.2.3'), '', { host: soon, dryRun: false, ledger: [kick!] });
    expect(skipped!.result).toBe('skipped');
    expect(soon.calls).toEqual([]);
    const later = createMemoryHost({ now: new Date(NOW.getTime() + 31 * 60_000) });
    fixReleaseStuckDraft(draft('v1.2.3'), '', { host: later, dryRun: false, ledger: [kick!] });
    expect(later.calls).toHaveLength(1);
  });
  it('records a failed kickstart with its exit code', () => {
    const host = createMemoryHost({ now: NOW });
    host.onExec = () => ({ code: 113, stdout: '', stderr: '' });
    const [line] = fixReleaseStuckDraft(draft('v1.2.3'), '', { host, dryRun: false, ledger: [] });
    expect(line).toMatchObject({ result: 'failed', after: { code: 113 } });
  });
});

describe('fixStuckLane', () => {
  const STUCK = 30 * 60_000;
  const lease = (id: string, over: Record<string, unknown> = {}) =>
    ({ id, owner: 'o', expiresAtMs: NOW.getTime() - 1, mtimeMs: NOW.getTime(), manifestPresent: false, ...over });
  const lane = (leases: ReturnType<typeof lease>[]) => ({ lane: 'claude', running: 0, lastProgressAtMs: null, leases });

  it('reaps only expired leases whose batched file exists, then restarts the pool', async () => {
    const host = createMemoryHost({ now: NOW, runsDir: '/runs' });
    const path = join('/runs', 'queue', 'run', 'job-a.batched');
    host.files.set(path, 'x');
    const lines = await fixStuckLane(lane([lease('job-a'), lease('job-b'), lease('live', { expiresAtMs: NOW.getTime() + 60_000 })]),
      { host, dryRun: false, ledger: [] }, STUCK);
    expect(host.files.has(path)).toBe(false);
    expect(lines.map((l) => `${l.target}:${l.result}`)).toEqual(['job-a:applied', 'job-b:skipped', 'claude:applied']);
    expect(host.calls).toEqual([['restart-lane-pool', 'claude']]);
  });
  it('treats a lease with no expiry and no manifest as stale only after the stuck window', async () => {
    const host = createMemoryHost({ now: NOW, runsDir: '/runs' });
    const young = lease('young', { expiresAtMs: null, mtimeMs: NOW.getTime() - 1000 });
    const old = lease('old', { expiresAtMs: null, mtimeMs: NOW.getTime() - STUCK });
    const withManifest = lease('mani', { expiresAtMs: null, mtimeMs: 0, manifestPresent: true });
    const lines = await fixStuckLane(lane([young, old, withManifest]), { host, dryRun: false, ledger: [] }, STUCK);
    expect(lines.filter((l) => l.action === 'reap-stale-lease').map((l) => l.target)).toEqual(['old']);
  });
  it('never builds a path from a lease id that is not a plain token', async () => {
    const host = createMemoryHost({ now: NOW, runsDir: '/runs' });
    host.files.set('/runs/queue/run/../x.batched', 'x');
    const lines = await fixStuckLane(lane([lease('../x')]), { host, dryRun: false, ledger: [] }, STUCK);
    expect(lines.map((l) => l.action)).toEqual(['restart-lane-pool']);
    expect(host.files.size).toBe(1);
  });
  it('is read-only under dry-run', async () => {
    const host = createMemoryHost({ now: NOW, runsDir: '/runs' });
    const path = join('/runs', 'queue', 'run', 'job-a.batched');
    host.files.set(path, 'x');
    const lines = await fixStuckLane(lane([lease('job-a')]), { host, dryRun: true, ledger: [] }, STUCK);
    expect(lines.map((l) => l.result)).toEqual(['dry-run', 'dry-run']);
    expect(host.files.has(path)).toBe(true);
    expect(host.calls).toEqual([]);
  });
  it('reports a restart failure as a scrubbed failed line instead of throwing', async () => {
    const host = createMemoryHost({ now: NOW });
    host.restartLanePool = () => Promise.reject(new Error('boom'));
    const [line] = await fixStuckLane(lane([]), { host, dryRun: false, ledger: [] }, STUCK);
    expect(line).toMatchObject({ result: 'failed', after: { error: 'boom' } });
  });
});

describe('pinnedDrift / reportPinnedHandEdit', () => {
  const file = (over: Partial<PinnedFile> = {}): PinnedFile =>
    ({ name: 'launch.sh', installedPath: '/runs/bin/launch.sh', installedSha256: 'AB'.repeat(32), expectedSha256: 'cd'.repeat(32), ...over });

  it('flags a differing hash on a pinned name or sandbox profile, case-insensitively', () => {
    expect(pinnedDrift(file())).toBe(true);
    expect(pinnedDrift(file({ installedSha256: 'ab'.repeat(32), expectedSha256: 'AB'.repeat(32) }))).toBe(false);
    expect(pinnedDrift(file({ name: 'lane.sb' }))).toBe(true);
  });
  it('is silent for unpinned names and for a missing side', () => {
    expect(pinnedDrift(file({ name: 'random.sh' }))).toBe(false);
    expect(pinnedDrift(file({ installedSha256: null }))).toBe(false);
    expect(pinnedDrift(file({ expectedSha256: null }))).toBe(false);
  });
  it('writes a detect-only report and never touches the pinned file itself', () => {
    const host = createMemoryHost({ now: NOW, runsDir: '/runs' });
    host.files.set('/runs/bin/launch.sh', 'hand edit');
    const line = reportPinnedHandEdit(file(), { host, dryRun: false, ledger: [] });
    expect(line.result).toBe('detect-only');
    expect(host.files.get('/runs/bin/launch.sh')).toBe('hand edit');
    expect(host.writes).toEqual(['/runs/ledger/autofix-security/launch.sh.json']);
    expect(JSON.parse(host.files.get(host.writes[0]!)!)).toMatchObject({ action: 'detect-only', file: 'launch.sh' });
  });
  it('writes nothing under dry-run and reports once per identical drift', () => {
    const dry = createMemoryHost({ now: NOW, runsDir: '/runs' });
    expect(reportPinnedHandEdit(file(), { host: dry, dryRun: true, ledger: [] }).result).toBe('dry-run');
    expect(dry.writes).toEqual([]);

    const host = createMemoryHost({ now: NOW, runsDir: '/runs' });
    const first = reportPinnedHandEdit(file(), { host, dryRun: false, ledger: [] });
    const again = reportPinnedHandEdit(file(), { host, dryRun: false, ledger: [first] });
    expect(again.result).toBe('skipped');
    expect(host.writes).toHaveLength(1);
  });
});
