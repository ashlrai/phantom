import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendSkillNudgePass,
  appendSkillNudgePassError,
  skillNudgePassJournalPath,
  SKILL_NUDGE_PASS_JOURNAL_RELATIVE,
} from '../src/core/improve/skill-nudge-pass-journal.js';
import { SKILL_NUDGE_SOURCE_NAMES, type SkillNudgeSourceName, type SkillNudgeSourceRead } from '../src/core/fleet/skill-nudge-sources.js';
import type { SkillNudgeSyncResult } from '../src/core/fleet/skill-nudge.js';

let dir = '';
let journalPath = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-skill-nudge-journal-'));
  journalPath = join(dir, 'metrics', 'improve-skill-nudge.jsonl');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Every source reporting a clean read — the healthy-pass baseline. */
function allRead(): Record<SkillNudgeSourceName, SkillNudgeSourceRead> {
  return Object.fromEntries(
    SKILL_NUDGE_SOURCE_NAMES.map((name) => [name, { state: 'read' as const, truncated: false }]),
  ) as Record<SkillNudgeSourceName, SkillNudgeSourceRead>;
}

function sources(over: Partial<Record<SkillNudgeSourceName, SkillNudgeSourceRead>> = {}): Partial<Record<SkillNudgeSourceName, SkillNudgeSourceRead>> {
  return { ...allRead(), ...over };
}

function pass(over: Partial<SkillNudgeSyncResult> = {}): SkillNudgeSyncResult {
  return {
    state: 'read',
    jobsPath: join(dir, 'metrics', 'jobs.jsonl'),
    truncated: false,
    folded: 12,
    candidates: 1,
    sources: allRead(),
    ...over,
  };
}

async function rows(): Promise<Array<Record<string, unknown>>> {
  return (await readFile(journalPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('appendSkillNudgePass', () => {
  it('journals a healthy pass as an ok heartbeat row with tallies and source states', async () => {
    appendSkillNudgePass(pass(), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'ok',
      signals: [],
    });
    expect(row!['detail']).toContain('state=read');
    expect(row!['detail']).toContain('folded=12');
    expect(row!['detail']).toContain('candidates=1');
    expect(row!['detail']).toContain('jobs:read');
    expect(row!['detail']).toContain('stuckJobs:read');
  });

  it('marks a truncated tail read in the detail without signalling it', async () => {
    appendSkillNudgePass(pass({
      truncated: true,
      sources: sources({ jobs: { state: 'read', truncated: true } }),
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('truncated=true');
    expect(row!['detail']).toContain('jobs:read+T');
  });

  it('signals every non-read state on the jobs ledger', async () => {
    for (const state of ['missing', 'unreadable', 'not-file'] as const) {
      await rm(journalPath, { force: true });
      appendSkillNudgePass(pass({
        state,
        sources: { jobs: { state, truncated: false } },
      }), { journalPath });
      const [row] = await rows();
      expect(row).toMatchObject({ state: 'degraded' });
      expect(row!['signals']).toEqual([`src-jobs-${state}`]);
    }
    // 'too-large' is nominally reachable through the result's wider
    // LedgerReadState — the per-source map cannot express it, and the
    // signal still classifies off the sync's own state field.
    await rm(journalPath, { force: true });
    appendSkillNudgePass(pass({ state: 'too-large', sources: undefined }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['src-jobs-too-large'] });
  });

  it('signals unreadable and not-file on termination sources but never their missing state', async () => {
    appendSkillNudgePass(pass({
      sources: sources({
        dispatchEvents: { state: 'unreadable', truncated: false },
        jobStops: { state: 'not-file', truncated: false },
        // Designed absences: the reaper never fired, dispatchd never wrote a verdict.
        stuckJobs: { state: 'missing', truncated: false },
      }),
    }), { journalPath });
    const [row] = await rows();
    expect(row!['signals']).toEqual(['src-dispatchEvents-unreadable', 'src-jobStops-not-file']);
    // The missing termination journal still journals its state in detail.
    expect(row!['detail']).toContain('stuckJobs:missing');
  });

  it('signals empty-fold only when no termination source sits in an adverse state', async () => {
    appendSkillNudgePass(pass({
      folded: 0, candidates: 0,
      sources: allRead(),
    }), { journalPath });
    let [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['empty-fold'] });

    // A 'missing' termination journal is a designed absence — it cannot
    // hide synthesized rows, so the empty-fold verdict still stands.
    await rm(journalPath);
    appendSkillNudgePass(pass({
      folded: 0, candidates: 0,
      sources: sources({ stuckJobs: { state: 'missing', truncated: false } }),
    }), { journalPath });
    [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['empty-fold'] });

    // An adverse termination state could hide kill/ghost evidence —
    // src-* carries it instead of empty-fold.
    await rm(journalPath);
    appendSkillNudgePass(pass({
      folded: 0, candidates: 0,
      sources: sources({ dispatchEvents: { state: 'unreadable', truncated: false } }),
    }), { journalPath });
    [row] = await rows();
    expect(row!['signals']).toEqual(['src-dispatchEvents-unreadable']);

    // A pass that never reached the fold (no sources reported) is
    // unknown, not an empty fold.
    await rm(journalPath);
    appendSkillNudgePass(pass({
      folded: 0, candidates: 0,
      sources: undefined,
    }), { journalPath });
    [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('src=unreported');
  });

  it('journals a reported error as an error row without zeroed tallies', async () => {
    appendSkillNudgePass(pass({
      state: 'error',
      error: 'corpus exploded: nope',
      folded: 0, candidates: 0,
      sources: undefined,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'error', signals: ['pass-error'] });
    expect(row!['detail']).toContain('corpus exploded');
    // The zeroed tallies are untrusted — they must not print as measured.
    expect(row!['detail']).not.toContain('folded=0');
  });

  it('scrubs and caps the detail line', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    appendSkillNudgePass(pass({
      state: 'error',
      error: `saw ${token}`,
      sources: undefined,
    }), { journalPath });
    const [row] = await rows();
    expect(row!['detail']).not.toContain(token);
    expect(row!['detail']).toContain('[REDACTED]');
  });
});

describe('appendSkillNudgePassError', () => {
  it('journals a thrown pass as an error row with pass-error', async () => {
    appendSkillNudgePassError('module blew up: nope', { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'error',
      signals: ['pass-error'],
    });
    expect(row!['detail']).toContain('module blew up');
  });
});

describe('skillNudgePassJournalPath', () => {
  it('resolves under the runs dir metrics path', () => {
    expect(skillNudgePassJournalPath('/tmp/runs')).toBe(join('/tmp/runs', SKILL_NUDGE_PASS_JOURNAL_RELATIVE));
  });
});
