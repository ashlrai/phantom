import { beforeEach, describe, expect, it, vi } from 'vitest';
import { formatSkillList, listSkills, SKILL_LIST_TEXT_CAP } from '../src/core/fleet/skill-list.js';
import { cmdSkills } from '../src/cli/skills.js';
import { readSkillCardCorpus } from '../src/core/fleet/skill-records.js';
import { readSkillTrajectoryOutcomes } from '../src/core/fleet/skill-outcomes.js';
import { readSkillJobsEvidence } from '../src/core/fleet/skill-jobs-evidence.js';
import type { SkillJobsEvidenceRead } from '../src/core/fleet/skill-jobs-evidence.js';
import type { SkillNudgeJob } from '../src/core/fleet/skill-nudge.js';
import type { TrajectorySkillOutcomeSummary } from '../src/core/autonomy/trajectory-records.js';
import type { SkillCard } from '../src/core/types.js';

vi.mock('../src/core/fleet/skill-records.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/fleet/skill-records.js')>();
  return { ...actual, readSkillCardCorpus: vi.fn() };
});
vi.mock('../src/core/fleet/skill-outcomes.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/fleet/skill-outcomes.js')>();
  return { ...actual, readSkillTrajectoryOutcomes: vi.fn(() => null) };
});
vi.mock('../src/core/fleet/skill-jobs-evidence.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/fleet/skill-jobs-evidence.js')>();
  return {
    ...actual,
    readSkillJobsEvidence: vi.fn(async (): Promise<SkillJobsEvidenceRead> =>
      ({ state: 'missing', truncated: false, jobsById: new Map() })),
  };
});

const digest = 'a'.repeat(64);
const otherDigest = 'b'.repeat(64);

const card = (skillId: string, extra: Partial<SkillCard> = {}): SkillCard => ({
  schemaVersion: 1, skillId, revision: 1, ts: '2026-01-01T00:00:00.000Z', name: skillId, summary: 'does a thing',
  status: 'verified', source: 'verified-proposal', contentHash: digest, ...extra,
});
let cards: SkillCard[];
let invalidRows: number;
beforeEach(() => {
  cards = [];
  invalidRows = 0;
  vi.mocked(readSkillCardCorpus).mockImplementation(() => ({ cards, sourceState: 'healthy', sourcePresent: true,
    filesScanned: 1, unreadableFiles: 0, invalidRows, bytesScanned: 0, limitExceeded: false }));
  vi.mocked(readSkillTrajectoryOutcomes).mockReturnValue(null);
  vi.mocked(readSkillJobsEvidence).mockResolvedValue({ state: 'missing', truncated: false, jobsById: new Map() });
});

const nudgeJob = (id: string, extra: Partial<SkillNudgeJob> = {}): SkillNudgeJob =>
  ({ id, lane: 'codex', ...extra });
const jobsRead = (jobs: SkillNudgeJob[], extra: Partial<SkillJobsEvidenceRead> = {}): SkillJobsEvidenceRead => ({
  state: 'read', truncated: false,
  jobsById: new Map(jobs.map(j => [j.id, j])),
  ...extra,
});

async function run(args: string[]): Promise<{ code: number; out: string }> {
  let out = '';
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => { out += String(chunk); return true; });
  try { return { code: await cmdSkills(args), out }; } finally { spy.mockRestore(); }
}

describe('listSkills', () => {
  it('keeps only the newest revision per skill, newest first', () => {
    cards = [card('a', { revision: 1, name: 'old' }), card('a', { revision: 2, name: 'new', ts: '2026-02-01T00:00:00.000Z' }),
      card('b', { ts: '2026-03-01T00:00:00.000Z' })];
    const report = listSkills();
    expect(report).toMatchObject({ total: 2, matched: 2, returned: 2, corpus: 'healthy', invalidRows: 0 });
    expect(report.skills.map((s) => [s.skillId, s.name])).toEqual([['b', 'b'], ['a', 'new']]);
  });

  it('reports unknown instead of guessing and scrubs and caps text', () => {
    cards = [card('a', { summary: `token=ghp_${'a'.repeat(36)} ${'x'.repeat(500)}` })];
    const [s] = listSkills().skills;
    expect(s).toMatchObject({ evidenceCount: 'unknown', proposalId: 'unknown', attestationPresent: false, verificationPassed: false });
    expect(s!.summary).not.toContain('ghp_');
    expect(s!.summary.length).toBeLessThanOrEqual(SKILL_LIST_TEXT_CAP);
  });

  it('filters by status and limits, counting before the limit', () => {
    cards = [card('a'), card('b', { status: 'revoked' }), card('c')];
    expect(listSkills({ status: 'verified', limit: 1 })).toMatchObject({ matched: 2, returned: 1, total: 3 });
  });

  it('degrades to an empty unknown report when the corpus read throws', () => {
    vi.mocked(readSkillCardCorpus).mockImplementation(() => { throw new Error('boom'); });
    expect(listSkills()).toMatchObject({ total: 0, corpus: 'degraded', invalidRows: 'unknown', skills: [] });
    expect(formatSkillList(listSkills())).toContain('No skills yet');
  });
});

describe('listSkills outcomes join', () => {
  const outcomes: TrajectorySkillOutcomeSummary = {
    skills: 2,
    selections: 4,
    perSkill: [
      { skillId: 'a', skillRevision: 2, skillContentHash: digest, selections: 3, outcomes: { merged: 2, failed: 1 }, realized: { reverted: 1 } },
      { skillId: 'b', skillRevision: 1, skillContentHash: digest, selections: 1, outcomes: { rejected: 1 } },
    ],
  };

  it('joins outcome tallies to the exact skill revision only', () => {
    cards = [card('a', { revision: 1 }), card('a', { revision: 2, ts: '2026-02-01T00:00:00.000Z' }), card('b')];
    const report = listSkills({ skillOutcomes: outcomes });
    expect(report.outcomeState).toBe('observed');
    const a = report.skills.find((s) => s.skillId === 'a')!;
    const b = report.skills.find((s) => s.skillId === 'b')!;
    expect(a.outcomes).toMatchObject({ selections: 3, outcomes: { merged: 2, failed: 1 }, realized: { reverted: 1 } });
    expect(b.outcomes).toMatchObject({ selections: 1, outcomes: { rejected: 1 } });
  });

  it('leaves outcomes absent when only an older revision was observed', () => {
    cards = [card('a', { revision: 1 }), card('a', { revision: 3, ts: '2026-02-01T00:00:00.000Z' })];
    const report = listSkills({ skillOutcomes: { skills: 1, selections: 1, perSkill: [
      { skillId: 'a', skillRevision: 1, skillContentHash: digest, selections: 1, outcomes: { merged: 1 } },
    ] } });
    expect(report.outcomeState).toBe('observed');
    expect(report.skills[0]!.outcomes).toBeUndefined();
  });

  it.each([undefined, otherDigest])('omits tallies with an unbound digest (%s)', (skillContentHash) => {
    cards = [card('a', { revision: 2 }), card('b')];
    const report = listSkills({ skillOutcomes: {
      ...outcomes,
      perSkill: [{ ...outcomes.perSkill[0]!, skillContentHash }, outcomes.perSkill[1]!],
    } });
    expect(report.skills.find((s) => s.skillId === 'a')?.outcomes).toBeUndefined();
    expect(report.skills.find((s) => s.skillId === 'b')?.outcomes).toBeDefined();
  });

  it('omits tallies when the displayed card lacks a recorded digest', () => {
    cards = [card('a', { revision: 2, contentHash: undefined })];
    expect(listSkills({ skillOutcomes: outcomes }).skills[0]?.outcomes).toBeUndefined();
  });

  it.each([
    { contentHash: otherDigest },
    { status: 'revoked' as const },
  ])('omits tallies when the newest revision has conflicting records (%o)', (conflict) => {
    cards = [card('a', { revision: 2 }), card('a', { revision: 2, ts: '2025-12-31T00:00:00.000Z', ...conflict })];
    expect(listSkills({ skillOutcomes: outcomes, status: 'verified' }).skills[0]?.outcomes).toBeUndefined();
  });

  it('joins tallies when a conflict affects only a superseded revision', () => {
    cards = [card('a'), card('a', { contentHash: otherDigest }), card('a', { revision: 2 })];
    expect(listSkills({ skillOutcomes: outcomes }).skills[0]?.outcomes).toMatchObject({ selections: 3 });
  });

  it('omits card tallies when the corpus is degraded', () => {
    const read = vi.mocked(readSkillCardCorpus);
    const corpus = read();
    read.mockReturnValue({ ...corpus, sourceState: 'degraded', cards: [card('a', { revision: 2 })] });
    const report = listSkills({ skillOutcomes: outcomes });
    expect(report).toMatchObject({ corpus: 'degraded', outcomeState: 'observed' });
    expect(report.skills[0]?.outcomes).toBeUndefined();
  });

  it('marks withheld when outcomes were requested but unpublished', () => {
    cards = [card('a')];
    const report = listSkills({ skillOutcomes: null });
    expect(report.outcomeState).toBe('withheld');
    expect(report.skills[0]!.outcomes).toBeUndefined();
    expect(formatSkillList(report)).toContain('withheld');
  });

  it('omits outcomeState entirely when outcomes were not requested', () => {
    cards = [card('a')];
    expect(listSkills().outcomeState).toBeUndefined();
    expect(listSkills({ skillOutcomes: outcomes }).outcomeState).toBe('observed');
  });

  it('renders per-skill tallies in plain text', () => {
    cards = [card('a')];
    const report = listSkills({ skillOutcomes: { skills: 1, selections: 2, perSkill: [
      { skillId: 'a', skillRevision: 1, skillContentHash: digest, selections: 2, outcomes: { merged: 1, failed: 1 }, realized: { reverted: 1 } },
    ] } });
    const text = formatSkillList(report);
    expect(text).toContain('outcomes: 2 trajectories (failed 1, merged 1); realized reverted 1');
  });
});

describe('listSkills jobs join', () => {
  it('joins jobs-ledger tallies onto the card\'s recorded sourceJobIds', () => {
    cards = [
      card('skill.nudge.a', {
        status: 'candidate', source: 'imported',
        sourceJobIds: ['RQ-HELD', 'RQ-REVERTED', 'RQ-FAILED', 'RQ-PENDING', 'RQ-UNSEEN'],
      }),
      card('skill.proposal.b'),
    ];
    const report = listSkills({
      jobsEvidence: jobsRead([
        nudgeJob('RQ-HELD', { outcome: 'merged' }),
        nudgeJob('RQ-REVERTED', { outcome: 'merged', reverted: true }),
        nudgeJob('RQ-FAILED', { outcome: 'failed' }),
        nudgeJob('RQ-PENDING'),
      ]),
    });
    expect(report.jobsLedger).toEqual({ state: 'read', truncated: false });
    const a = report.skills.find((s) => s.skillId === 'skill.nudge.a')!;
    expect(a.jobs).toEqual({
      cited: 5, resolved: 3, held: 1, reverted: 1, brokeMaster: 0,
      failed: 1, empty: 0, cancelled: 0, pending: 1, unseen: 1,
    });
    expect(report.skills.find((s) => s.skillId === 'skill.proposal.b')!.jobs).toBeUndefined();
  });

  it('reports jobsLedger health without tallies when the ledger was not read', () => {
    cards = [card('a', { sourceJobIds: ['RQ-A'] })];
    const report = listSkills({ jobsEvidence: { state: 'missing', truncated: false, jobsById: new Map() } });
    expect(report.jobsLedger).toEqual({ state: 'missing', truncated: false });
    expect(report.skills[0]!.jobs).toBeUndefined();
    expect(formatSkillList(report)).toContain('Job evidence unavailable (jobs ledger missing)');
  });

  it('marks a truncated tail in text and keeps jobsLedger absent without the option', () => {
    cards = [card('a', { sourceJobIds: ['RQ-A'] })];
    const truncated = listSkills({ jobsEvidence: jobsRead([nudgeJob('RQ-A', { outcome: 'merged' })], { truncated: true }) });
    expect(formatSkillList(truncated)).toContain('tail truncated');
    expect(listSkills().jobsLedger).toBeUndefined();
    expect(listSkills().skills[0]!.jobs).toBeUndefined();
  });

  it('renders the per-card jobs line in plain text', () => {
    cards = [card('a', { sourceJobIds: ['RQ-A', 'RQ-B'] })];
    const text = formatSkillList(listSkills({
      jobsEvidence: jobsRead([nudgeJob('RQ-A', { outcome: 'merged' }), nudgeJob('RQ-B', { outcome: 'failed' })]),
    }));
    expect(text).toContain('jobs: 2 cited, 2 resolved (held 1, reverted 0, broke-master 0, failed 1, empty 0, cancelled 0), 0 pending, 0 unseen');
  });
});

describe('skills list CLI', () => {
  it('prints parseable JSON and exits 0, also when empty', async () => {
    const empty = await run(['list', '--json']);
    expect(empty.code).toBe(0);
    expect(JSON.parse(empty.out)).toMatchObject({ schemaVersion: 1, total: 0, skills: [] });
    cards = [card('a')];
    expect(JSON.parse((await run(['list', '--json', '--status', 'verified', '--limit', '5'])).out).skills).toHaveLength(1);
  });

  it('prints plain text without --json', async () => {
    cards = [card('a')];
    expect((await run(['list'])).out).toContain('verified');
  });

  it('joins trajectory outcomes with --outcomes', async () => {
    cards = [card('a')];
    vi.mocked(readSkillTrajectoryOutcomes).mockReturnValue({
      skills: 1, selections: 2,
      perSkill: [{ skillId: 'a', skillRevision: 1, skillContentHash: digest, selections: 2, outcomes: { merged: 2 } }],
    });
    const { code, out } = await run(['list', '--outcomes', '--json']);
    expect(code).toBe(0);
    const report = JSON.parse(out);
    expect(report.outcomeState).toBe('observed');
    expect(report.skills[0].outcomes).toMatchObject({ selections: 2, outcomes: { merged: 2 } });
    expect(readSkillTrajectoryOutcomes).toHaveBeenCalledTimes(1);
  });

  it('reports withheld when --outcomes finds no publishable tallies', async () => {
    cards = [card('a')];
    const { code, out } = await run(['list', '--outcomes', '--json']);
    expect(code).toBe(0);
    const report = JSON.parse(out);
    expect(report.outcomeState).toBe('withheld');
    expect(report.skills[0].outcomes).toBeUndefined();
  });

  it('leaves outcomeState absent without --outcomes', async () => {
    cards = [card('a')];
    const report = JSON.parse((await run(['list', '--json'])).out);
    expect(report.outcomeState).toBeUndefined();
    expect(readSkillTrajectoryOutcomes).not.toHaveBeenCalled();
  });

  it('joins jobs evidence with --jobs and reports the ledger state', async () => {
    cards = [card('a', { sourceJobIds: ['RQ-A'] })];
    vi.mocked(readSkillJobsEvidence).mockResolvedValue(jobsRead([nudgeJob('RQ-A', { outcome: 'merged' })]));
    const { code, out } = await run(['list', '--jobs', '--json']);
    expect(code).toBe(0);
    const report = JSON.parse(out);
    expect(report.jobsLedger).toEqual({ state: 'read', truncated: false });
    expect(report.skills[0].jobs).toMatchObject({ cited: 1, resolved: 1, held: 1 });
    expect(readSkillJobsEvidence).toHaveBeenCalledTimes(1);
    expect(readSkillJobsEvidence).toHaveBeenCalledWith({});
  });

  it('forwards --runs-dir to the jobs evidence read', async () => {
    const { code } = await run(['list', '--jobs', '--runs-dir', '/tmp/phantom-runs', '--json']);
    expect(code).toBe(0);
    expect(readSkillJobsEvidence).toHaveBeenCalledWith({ runsDir: '/tmp/phantom-runs' });
  });

  it('leaves jobsLedger absent without --jobs', async () => {
    cards = [card('a', { sourceJobIds: ['RQ-A'] })];
    const report = JSON.parse((await run(['list', '--json'])).out);
    expect(report.jobsLedger).toBeUndefined();
    expect(report.skills[0].jobs).toBeUndefined();
    expect(readSkillJobsEvidence).not.toHaveBeenCalled();
  });

  it.each([
    [['list', '--bogus']], [['list', '--status', 'nope']], [['list', '--limit', '0']], [['list', '--limit', '201']],
    [['list', '--limit']], [['list', '--json', '--json']], [['list', 'extra']], [['list', '--help']],
    [['list', '--outcomes', '--outcomes']], [['list', '--all', '--outcomes']],
    [['list', '--jobs', '--jobs']], [['list', '--runs-dir']], [['list', '--runs-dir', 'relative/dir']],
    [['list', '--runs-dir', '/tmp/x', '--runs-dir', '/tmp/y']], [['list', '--all', '--jobs']],
    [['list', '--all', '--runs-dir', '/tmp/x']],
  ])('refuses bad usage %j with exit 2', async (args) => {
    const { code } = await run(args);
    expect(code).toBe(2);
  });
});
