import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SKILL_JOBS_MAX_ITEMS,
  skillJobsBacklogItems,
} from '../src/core/improve/skill-jobs-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import {
  appendUserBacklogItems,
  readUserBacklogItems,
  validBacklogItem,
} from '../src/core/cloud/backlog.js';
import { recordSkillCard, type SkillCardCorpusReadResult } from '../src/core/fleet/skill-records.js';
import type { SkillJobsEvidenceRead } from '../src/core/fleet/skill-jobs-evidence.js';
import type { SkillNudgeJob } from '../src/core/fleet/skill-nudge.js';
import type { SkillCard } from '../src/core/types.js';

vi.mock('../src/core/improve/skill-jobs-backlog.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/improve/skill-jobs-backlog.js')>();
  return { ...actual, skillJobsBacklogItems: vi.fn(actual.skillJobsBacklogItems) };
});

const realFeed = (await vi.importActual<typeof import('../src/core/improve/skill-jobs-backlog.js')>(
  '../src/core/improve/skill-jobs-backlog.js',
)).skillJobsBacklogItems;
const feedMock = vi.mocked(skillJobsBacklogItems);

const REPO = 'ashlrai/phantom';

function card(overrides: Partial<SkillCard> = {}): SkillCard {
  return {
    schemaVersion: 1,
    skillId: 'skill.nudge.abc123',
    revision: 1,
    ts: '2026-07-10T12:00:00.000Z',
    name: 'Draft recovery workflow',
    summary: 'codex-local: recover from timeout',
    status: 'candidate',
    source: 'imported',
    trigger: 'codex-local: recover from timeout',
    steps: ['Inspect the structured failure classification for codex-local.'],
    sourceJobIds: ['job-merge-1', 'job-fail-1', 'job-fail-2'],
    tags: ['skill-nudge', 'shadow'],
    verification: { passed: false },
    ...overrides,
  };
}

function corpus(
  cards: SkillCard[],
  sourceState: SkillCardCorpusReadResult['sourceState'] = 'healthy',
): SkillCardCorpusReadResult {
  return {
    cards,
    sourceState,
    sourcePresent: sourceState !== 'missing',
    filesScanned: cards.length,
    unreadableFiles: 0,
    invalidRows: 0,
    bytesScanned: 0,
    limitExceeded: false,
  };
}

function job(
  id: string,
  outcome: SkillNudgeJob['outcome'],
  marks: { reverted?: boolean; brokeMaster?: boolean } = {},
): SkillNudgeJob {
  return { id, lane: 'codex-local', outcome, ...marks };
}

function jobsEvidence(
  jobs: SkillNudgeJob[],
  overrides: Partial<SkillJobsEvidenceRead> = {},
): SkillJobsEvidenceRead {
  return {
    state: 'read',
    truncated: false,
    jobsById: new Map(jobs.map((row) => [row.id, row])),
    ...overrides,
  };
}

/** The collapsed-evidence fixture: two drafting failures plus a merge that later reverted. */
function collapsedJobs(): SkillNudgeJob[] {
  return [
    job('job-fail-1', 'failed'),
    job('job-fail-2', 'failed'),
    job('job-merge-1', 'merged', { reverted: true }),
  ];
}

let previousAshlrHome: string | undefined;
let home: string;

beforeEach(() => {
  feedMock.mockReset();
  feedMock.mockImplementation(realFeed);
  previousAshlrHome = process.env.ASHLR_HOME;
  home = mkdtempSync(join(tmpdir(), 'ashlr-skill-jobs-backlog-'));
  process.env.ASHLR_HOME = home;
});

afterEach(() => {
  if (previousAshlrHome === undefined) delete process.env.ASHLR_HOME;
  else process.env.ASHLR_HOME = previousAshlrHome;
  rmSync(home, { recursive: true, force: true });
});

describe('skillJobsBacklogItems', () => {
  it('emits one valid item when every cited merge reverted and none holds', async () => {
    const items = await skillJobsBacklogItems({
      repo: REPO,
      corpus: corpus([card()]),
      jobsEvidence: jobsEvidence(collapsedJobs()),
    });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item.id).toMatch(/^skill-jobs-[0-9a-f]{16}$/);
    expect(item.title).toContain('Draft recovery workflow');
    expect(item.title).toContain('rev 1');
    expect(item.area).toBe('skill-jobs');
    expect(item.priority).toBe(3);
    expect(item.repo).toBe(REPO);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.prompt).toContain('skill.nudge.abc123');
    expect(item.prompt).toContain('revision 1');
    expect(item.prompt).toContain('held 0, reverted 1');
    expect(item.prompt).toContain('failed 2');
    expect(item.prompt).toContain('pending 0, unseen 0');
    expect(item.prompt).toContain('codex-local: recover from timeout');
    expect(item.prompt).toContain('no-change');
    expect(item.prompt).toContain('~/.ashlr/skills/cards');
    expect(item.prompt).toContain('phm skills list --jobs');
  });

  it('emits when every cited merge broke master with no recorded revert', async () => {
    const items = await skillJobsBacklogItems({
      repo: REPO,
      corpus: corpus([card()]),
      jobsEvidence: jobsEvidence([
        job('job-fail-1', 'failed'),
        job('job-fail-2', 'failed'),
        job('job-merge-1', 'merged', { brokeMaster: true }),
      ]),
    });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item.title).toContain('Draft recovery workflow');
    expect(item.title).toContain('rev 1');
    expect(item.title).toContain('master breakage');
    expect(item.title).not.toContain('revert');
    expect(item.prompt).toContain('held 0, reverted 0, broke-master 1');
    expect(item.prompt).toContain('recorded master breakage');
    expect(item.prompt).toContain('red-master');
    expect(validBacklogItem(item)).not.toBeNull();
  });

  it('stays quiet while any cited merge still holds', async () => {
    const items = await skillJobsBacklogItems({
      repo: REPO,
      corpus: corpus([card({
        sourceJobIds: ['job-merge-1', 'job-merge-2', 'job-fail-1'],
      })]),
      jobsEvidence: jobsEvidence([
        job('job-fail-1', 'failed'),
        job('job-merge-1', 'merged', { reverted: true }),
        job('job-merge-2', 'merged'),
      ]),
    });
    expect(items).toEqual([]);
  });

  it('stays quiet when cited merges reverted but a held merge stands beside them', async () => {
    const items = await skillJobsBacklogItems({
      repo: REPO,
      corpus: corpus([card({
        sourceJobIds: ['job-merge-1', 'job-merge-2', 'job-merge-3'],
      })]),
      jobsEvidence: jobsEvidence([
        job('job-merge-1', 'merged', { reverted: true }),
        job('job-merge-2', 'merged', { reverted: true }),
        job('job-merge-3', 'merged'),
      ]),
    });
    expect(items).toEqual([]);
  });

  it('stays quiet when no cited merge recorded a revert', async () => {
    const items = await skillJobsBacklogItems({
      repo: REPO,
      corpus: corpus([card()]),
      jobsEvidence: jobsEvidence([
        job('job-fail-1', 'failed'),
        job('job-fail-2', 'failed'),
        job('job-merge-1', 'merged'),
      ]),
    });
    expect(items).toEqual([]);
  });

  it('counts pending and unseen coverage without treating it as adverse', async () => {
    // The only resolved merge reverted, but a second cited merge is still
    // pending its observation window and one id aged out of the tail —
    // both stay quoted coverage, and the item still names the collapse.
    const items = await skillJobsBacklogItems({
      repo: REPO,
      corpus: corpus([card({
        sourceJobIds: ['job-merge-1', 'job-merge-pending', 'job-aged-out'],
      })]),
      jobsEvidence: jobsEvidence([
        job('job-merge-1', 'merged', { reverted: true }),
        job('job-merge-pending', undefined),
      ]),
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('pending 1');
    expect(items[0]!.prompt).toContain('unseen 1');
    expect(items[0]!.prompt).toContain('held 0, reverted 1');
  });

  it('marks the prompt when the jobs tail was truncated', async () => {
    const items = await skillJobsBacklogItems({
      repo: REPO,
      corpus: corpus([card()]),
      jobsEvidence: jobsEvidence(collapsedJobs(), { truncated: true }),
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('truncated');
    expect(items[0]!.prompt).toContain('retained newest bytes');
  });

  it('withholds on non-read jobs evidence and on degraded or missing corpora', async () => {
    const corpusCards = corpus([card()]);
    for (const state of ['missing', 'unreadable', 'not-file'] as const) {
      const evidence: SkillJobsEvidenceRead = { state, truncated: false, jobsById: new Map() };
      expect(await skillJobsBacklogItems({ repo: REPO, corpus: corpusCards, jobsEvidence: evidence })).toEqual([]);
    }
    const good = jobsEvidence(collapsedJobs());
    expect(await skillJobsBacklogItems({ repo: REPO, corpus: corpus([card()], 'degraded'), jobsEvidence: good })).toEqual([]);
    expect(await skillJobsBacklogItems({ repo: REPO, corpus: corpus([], 'missing'), jobsEvidence: good })).toEqual([]);
  });

  it('joins only the newest card revision and only live statuses', async () => {
    const superseded = card({ revision: 1, ts: '2026-07-09T12:00:00.000Z' });
    const newest = card({ revision: 2, ts: '2026-07-10T12:00:00.000Z' });
    // Revision 2 recorded no source jobs, so revision 1's collapsed evidence is superseded.
    expect(await skillJobsBacklogItems({
      repo: REPO,
      corpus: corpus([superseded, { ...newest, sourceJobIds: undefined }]),
      jobsEvidence: jobsEvidence(collapsedJobs()),
    })).toEqual([]);
    // Withdrawn states are already handled; candidate and verified are live.
    for (const status of ['deprecated', 'revoked'] as const) {
      expect(await skillJobsBacklogItems({
        repo: REPO,
        corpus: corpus([card({ status })]),
        jobsEvidence: jobsEvidence(collapsedJobs()),
      })).toEqual([]);
    }
    for (const status of ['candidate', 'verified'] as const) {
      const items = await skillJobsBacklogItems({
        repo: REPO,
        corpus: corpus([card({ status })]),
        jobsEvidence: jobsEvidence(collapsedJobs()),
      });
      expect(items).toHaveLength(1);
    }
    // Cards that recorded no sourceJobIds never join a tally.
    expect(await skillJobsBacklogItems({
      repo: REPO,
      corpus: corpus([card({ sourceJobIds: undefined })]),
      jobsEvidence: jobsEvidence(collapsedJobs()),
    })).toEqual([]);
    expect(await skillJobsBacklogItems({
      repo: REPO,
      corpus: corpus([card({ sourceJobIds: [] })]),
      jobsEvidence: jobsEvidence(collapsedJobs()),
    })).toEqual([]);
  });

  it('emits per live card and orders by recorded collapse evidence', async () => {
    const cards = [
      card({ skillId: 'skill.nudge.one', name: 'One', sourceJobIds: ['m1'], revision: 1 }),
      card({ skillId: 'skill.nudge.two', name: 'Two', sourceJobIds: ['m2', 'm3', 'm4'], revision: 2 }),
      card({ skillId: 'skill.nudge.three', name: 'Three', sourceJobIds: ['m5'], revision: 1 }),
    ];
    const evidence = jobsEvidence([
      job('m1', 'merged', { reverted: true }),
      job('m2', 'merged', { reverted: true }),
      job('m3', 'merged', { reverted: true }),
      job('m4', 'merged', { reverted: true }),
      job('m5', 'merged', { reverted: true }),
    ]);
    const items = await skillJobsBacklogItems({ repo: REPO, corpus: corpus(cards), jobsEvidence: evidence });
    expect(items).toHaveLength(3);
    // Two reverts most, then one-revert cards by resolved count then skill id.
    expect(items.map((item) => item.title)).toEqual([
      expect.stringContaining('Two'),
      expect.stringContaining('One'),
      expect.stringContaining('Three'),
    ]);
    const limited = await skillJobsBacklogItems({ repo: REPO, corpus: corpus(cards), jobsEvidence: evidence, limit: 2 });
    expect(limited).toHaveLength(2);
    expect(limited.map((item) => item.id)).toEqual(items.slice(0, 2).map((item) => item.id));
    expect(SKILL_JOBS_MAX_ITEMS).toBeGreaterThan(0);
  });

  it('gates on the fleet repository', async () => {
    const opts = { corpus: corpus([card()]), jobsEvidence: jobsEvidence(collapsedJobs()) };
    expect(await skillJobsBacklogItems({ ...opts, repo: 'ashlrai/other-repo' })).toEqual([]);
    expect(await skillJobsBacklogItems({ ...opts, repo: 'another-owner/phantom' })).toEqual([]);
    const bare = await skillJobsBacklogItems({ ...opts, repo: 'phantom' });
    expect(bare).toHaveLength(1);
    expect(bare.every((item) => item.repo === undefined)).toBe(true);
    const mixed = await skillJobsBacklogItems({ ...opts, repo: ' AshlrAI/Phantom ' });
    expect(mixed).toHaveLength(1);
    expect(mixed[0]!.repo).toBe(' AshlrAI/Phantom '.trim());
  });

  it('derives stable ids so a refresh re-adds nothing', async () => {
    const opts = { repo: REPO, corpus: corpus([card()]), jobsEvidence: jobsEvidence(collapsedJobs()) };
    const first = await skillJobsBacklogItems(opts);
    const second = await skillJobsBacklogItems(opts);
    expect(second.map((item) => item.id)).toEqual(first.map((item) => item.id));
    // Shifted tallies on the same revision keep the same id — no twin items.
    const shifted = await skillJobsBacklogItems({
      ...opts,
      jobsEvidence: jobsEvidence([
        ...collapsedJobs(),
        job('job-fail-3', 'failed'),
      ]),
      corpus: corpus([card({ sourceJobIds: ['job-merge-1', 'job-fail-1', 'job-fail-2', 'job-fail-3'] })]),
    });
    expect(shifted.map((item) => item.id)).toEqual(first.map((item) => item.id));
  });

  it('scrubs secret-shaped card names out of titles and prompts', async () => {
    const secretName = `Recover ghp_${'a'.repeat(36)} workflow`;
    const items = await skillJobsBacklogItems({
      repo: REPO,
      corpus: corpus([card({ name: secretName })]),
      jobsEvidence: jobsEvidence(collapsedJobs()),
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.title).not.toContain('ghp_');
    expect(items[0]!.prompt).not.toContain('ghp_');
    expect(items[0]!.title + items[0]!.prompt).toContain('[REDACTED]');
  });

  it('reads the real card corpus under ASHLR_HOME', async () => {
    recordSkillCard([
      card({ skillId: 'skill.live', revision: 1, name: 'Live draft' }),
      card({ skillId: 'skill.live', revision: 2, ts: '2026-07-12T12:00:00.000Z', name: 'Live draft v2' }),
      card({ skillId: 'skill.old', revision: 1, name: 'Old draft' }),
    ]);
    const evidence = jobsEvidence([
      job('job-merge-1', 'merged', { reverted: true }),
      job('job-fail-1', 'failed'),
      job('job-fail-2', 'failed'),
    ]);
    const items = await skillJobsBacklogItems({ repo: REPO, jobsEvidence: evidence });
    // Both live revisions cite the same collapsed set through their own ids.
    expect(items).toHaveLength(2);
    expect(items.map((item) => item.title)).toEqual([
      expect.stringContaining('Live draft v2'),
      expect.stringContaining('Old draft'),
    ]);
  });
});

describe('discoverBacklog wiring [improve-skill-jobs-backlog]', () => {
  const greenGh = async (args: string[]) => {
    const path = args[4] ?? '';
    if (path === 'repos/ashlrai/phantom') {
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
    }
    return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
  };

  it('appends feed items through discovery and dedupes on refresh', async () => {
    const sentinel = {
      id: 'skill-jobs-deadbeefdeadbeef',
      title: 'Learned skill sentinel rev 1 cites no held merges — 1 recorded merge revert',
      prompt: 'Sentinel prompt naming the jobs-ledger skill evidence.',
      area: 'skill-jobs',
      priority: 3 as const,
      repo: REPO,
    };
    feedMock.mockResolvedValueOnce([sentinel]);
    const first = await discoverBacklog(REPO, { gh: greenGh });
    expect(feedMock).toHaveBeenCalledWith({ repo: REPO });
    const skillItems = first.items.filter((item) => item.id === sentinel.id);
    expect(skillItems).toHaveLength(1);
    expect(first.items.every((item) => validBacklogItem(item) !== null)).toBe(true);
    expect(appendUserBacklogItems(skillItems)).toBe(1);
    feedMock.mockResolvedValueOnce([sentinel]);
    const second = await discoverBacklog(REPO, { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((item) => item.id === sentinel.id))).toBe(0);
    expect(readUserBacklogItems().filter((item) => item.id === sentinel.id)).toHaveLength(1);
  });
});
