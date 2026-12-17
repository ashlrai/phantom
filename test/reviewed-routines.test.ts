/**
 * reviewed-routines.test.ts — verified runs become pending-review routines that
 * only reach the playbook after explicit approval. Hermetic: HOME → tmp dir.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  approveRoutine, getRoutine, listRoutines, offerRoutineFromRun, promoteRoutineToPlaybook, rejectRoutine,
  ROUTINE_LIMITS, routineIneligibility, routinesPath, routineToPlaybookText, sanitizeRoutineText,
  type CompletedRunSummary,
} from '../src/core/vision/reviewed-routines.js';
import { getEntries } from '../src/core/vision/playbook.js';

const origHome = process.env.HOME;
let tmpHome: string;
beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ashlr-routines-home-'));
  process.env.HOME = tmpHome;
});
afterEach(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
  process.env.HOME = origHome;
});

const run = (over: Partial<CompletedRunSummary> = {}): CompletedRunSummary => ({
  runId: 'run-1', goal: 'Cut a patch release', succeeded: true, verified: true, repo: 'ashlrai/phantom',
  steps: [{ title: 'Bump version', ok: true }, { title: 'Run full suite', ok: true }],
  ...over,
});
const NOW = new Date('2026-12-17T19:00:00Z');

describe('routineIneligibility', () => {
  it.each([
    [{ succeeded: false }, 'run did not succeed'],
    [{ verified: false }, 'run was not verified'],
    [{ steps: [] }, 'run has no steps'],
    [{ steps: [{ title: 'a', ok: true }, { title: 'b', ok: false }] }, 'run has failed steps'],
    [{ runId: '  ' }, 'run has no id'],
    [{ goal: '' }, 'run has no goal'],
  ] as const)('%j → %s', (over, why) => expect(routineIneligibility(run(over as Partial<CompletedRunSummary>))).toBe(why));
  it('accepts a succeeded, verified, all-green run', () => expect(routineIneligibility(run())).toBeNull());
  it('treats truthy-but-not-true verified as unverified', () => {
    expect(routineIneligibility(run({ verified: 'yes' as unknown as boolean }))).toBe('run was not verified');
  });
});

describe('offerRoutineFromRun', () => {
  it('stores ineligible runs nowhere', () => {
    expect(offerRoutineFromRun(run({ verified: false }))).toEqual({ ok: false, reason: 'run was not verified' });
    expect(fs.existsSync(routinesPath())).toBe(false);
  });
  it('stores eligible runs as pending-review, never active', () => {
    const r = offerRoutineFromRun(run(), NOW);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.status).toBe('pending-review');
    expect(r.value.id).toMatch(/^rtn_[0-9a-f]{16}$/);
    expect(r.value.steps).toEqual(['Bump version', 'Run full suite']);
    expect(r.value.createdAt).toBe(NOW.toISOString());
    expect(listRoutines({ status: 'pending-review' })).toHaveLength(1);
    expect(listRoutines({ status: 'approved' })).toHaveLength(0);
    expect(getEntries()).toHaveLength(0);
  });
  it('is idempotent per source run', () => {
    const a = offerRoutineFromRun(run());
    const b = offerRoutineFromRun(run({ goal: 'different' }));
    expect(a.ok && b.ok && a.value.id === b.value.id).toBe(true);
    expect(listRoutines()).toHaveLength(1);
  });
  it('bounds and sanitises everything it stores', () => {
    const r = offerRoutineFromRun(run({
      goal: 'x'.repeat(5_000) + '\u0007',
      steps: Array.from({ length: 50 }, (_, i) => ({ title: 'step ' + i + ' ' + 'y'.repeat(1_000), ok: true })),
    }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.title.length).toBeLessThanOrEqual(ROUTINE_LIMITS.titleChars);
    expect(r.value.steps).toHaveLength(ROUTINE_LIMITS.maxSteps);
    for (const s of r.value.steps) expect(s.length).toBeLessThanOrEqual(ROUTINE_LIMITS.stepChars);
  });
  it('writes the store owner-only', () => {
    offerRoutineFromRun(run());
    if (process.platform !== 'win32') expect(fs.statSync(routinesPath()).mode & 0o777).toBe(0o600);
  });
  it('skips corrupt and wrong-shaped lines on read', () => {
    offerRoutineFromRun(run());
    fs.appendFileSync(routinesPath(), 'not json\n{"id":1}\n');
    expect(listRoutines()).toHaveLength(1);
  });
});

describe('review lifecycle', () => {
  const offered = () => { const r = offerRoutineFromRun(run(), NOW); if (!r.ok) throw new Error(r.reason); return r.value; };

  it('approve requires a reviewer and a pending routine', () => {
    const r = offered();
    expect(approveRoutine(r.id, '   ')).toEqual({ ok: false, reason: 'reviewer is required' });
    expect(approveRoutine('rtn_missing', 'mason')).toEqual({ ok: false, reason: 'routine not found' });
    const ok = approveRoutine(r.id, 'mason', NOW);
    expect(ok.ok && ok.value.status === 'approved' && ok.value.reviewer === 'mason').toBe(true);
    expect(approveRoutine(r.id, 'mason').ok).toBe(false);
    expect(rejectRoutine(r.id, 'mason').ok).toBe(false);
  });
  it('reject records a sanitised reason and blocks promotion', () => {
    const r = offered();
    const rej = rejectRoutine(r.id, 'mason', 'too risky\n' + ['sk', 'abcdefghijklmnopqrstu'].join('-'), NOW);
    expect(rej.ok).toBe(true);
    expect(getRoutine(r.id)?.rejectionReason).toBe('too risky [redacted]');
    expect(promoteRoutineToPlaybook(r.id)).toEqual({ ok: false, reason: 'routine is rejected, expected approved' });
    expect(getEntries()).toHaveLength(0);
  });
  it('pending routines never reach the playbook', () => {
    const r = offered();
    expect(promoteRoutineToPlaybook(r.id)).toEqual({ ok: false, reason: 'routine is pending-review, expected approved' });
    expect(getEntries()).toHaveLength(0);
  });
  it('approved routines promote exactly once into the strategy playbook', () => {
    const r = offered();
    approveRoutine(r.id, 'mason', NOW);
    const p = promoteRoutineToPlaybook(r.id, NOW);
    expect(p.ok).toBe(true);
    const entries = getEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]!.section).toBe('strategy');
    expect(entries[0]!.text).toContain('Reviewed routine (ashlrai/phantom): Cut a patch release');
    expect(getRoutine(r.id)?.status).toBe('promoted');
    expect(promoteRoutineToPlaybook(r.id).ok).toBe(false);
    expect(getEntries()).toHaveLength(1);
  });
});

describe('sanitizeRoutineText / routineToPlaybookText', () => {
  it('strips control/bidi chars, redacts secret-shaped tokens and clips', () => {
    expect(sanitizeRoutineText('a\u0000b\u202ec  d', 50)).toBe('a b c d');
    expect(sanitizeRoutineText('token ghp_' + 'a'.repeat(30), 50)).toBe('token [redacted]');
    expect(sanitizeRoutineText('abcdef', 4)).toBe('abc…');
    expect(sanitizeRoutineText(42, 10)).toBe('');
  });
  it('renders a bounded one-line lesson', () => {
    const text = routineToPlaybookText({ title: 'T', steps: Array.from({ length: 30 }, () => 'z'.repeat(400)) });
    expect(text.length).toBeLessThanOrEqual(ROUTINE_LIMITS.playbookTextChars);
    expect(text).not.toContain('\n');
    expect(routineToPlaybookText({ title: 'Ship', steps: ['a', 'b'] })).toBe('Reviewed routine: Ship — 1) a 2) b');
  });
});
