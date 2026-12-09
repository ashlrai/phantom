import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { proofOutcomeBacklogItems } from '../src/core/improve/proof-outcome-backlog.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';
import { recordPostMergeObservation } from '../src/core/fleet/post-merge-observations.js';
import type { EvalObservationRow } from '../src/core/fleet/eval-report.js';
import { proofHash, serializeProofEnvelope, type ProofEnvelope, type ProofReview } from '../src/core/fleet/proof-envelope.js';

let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
  delete process.env.ASHLR_HOME;
  delete process.env.ASHLR_RUNS_DIR;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'improve-proof-outcome-')));
  process.env.HOME = home;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(home, { recursive: true, force: true });
});

const NOW = new Date('2026-11-24T12:00:00Z');
const daysAgo = (days: number): string => new Date(NOW.getTime() - days * 86_400_000).toISOString();
const sha = (n: number): string => n.toString(16).padStart(40, '0');

let jobSeq = 0;
/**
 * One fleet job's ledger rows for a merged PR plus the job id and url the
 * proof fixtures key on: a launch carrying the lane/tier/repo routing
 * labels, a publish binding the PR url to the job, and the MERGED outcome
 * row carrying the merge commit the observation ledger keys on.
 */
const mergeJob = (
  prRepo: string,
  prNumber: number,
  mergeCommit: string,
  mergedDaysAgo: number,
): { job: string; url: string; rows: Record<string, unknown>[] } => {
  const job = `RQ-PO-${++jobSeq}`;
  const url = `https://github.com/${prRepo}/pull/${prNumber}`;
  return {
    job,
    url,
    rows: [
      { event: 'launch', job, repo: prRepo.split('/')[1], lane: 'devin', tier: 'work', ts: daysAgo(mergedDaysAgo + 1) },
      { event: 'publish', job, url, ts: daysAgo(mergedDaysAgo) },
      { event: 'outcome', job, url, state: 'MERGED', mergedAt: daysAgo(mergedDaysAgo), mergeCommit, ts: daysAgo(mergedDaysAgo) },
    ],
  };
};

const ledger = (rows: Record<string, unknown>[]): string => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

const obs = (rows: EvalObservationRow[]) => ({ sourceState: 'healthy' as const, rows });
const adverse = (commit: number, outcome: EvalObservationRow['outcome'], confidence: EvalObservationRow['confidence'] = 'deterministic'): EvalObservationRow =>
  ({ mergeCommit: sha(commit), outcome, confidence });

const envelope = (): ProofEnvelope => ({
  schema: 'fleet.proof.v1', claims: [], evidence: [],
  verification: [{ cmd: 'npm test', exitCode: 0, summary: 'ok' }],
  diffStats: { files: 2, added: 10, removed: 1 }, riskTier: 'low', reviewerChecklist: ['check'],
});
const ENVELOPE_TEXT = serializeProofEnvelope(envelope());

let resultsDir = '';
/** A digest-bound publish record plus its proof envelope, the shape publish.sh + `fleet proof capture` leave behind. */
const writeProof = (job: string, text: string = ENVELOPE_TEXT, digest?: string): void => {
  fs.writeFileSync(path.join(resultsDir, `${job}.proof.json`), text);
  fs.writeFileSync(path.join(resultsDir, `${job}.publish`), `PROOF ${job}.proof.json sha256:${digest ?? proofHash(text)}\nRESULT PR https://github.com/ashlrai/phantom/pull/1\n`);
};
/** A publish record with no PROOF marker — the pre-capture or bypassed-capture shape. */
const writeBarePublish = (job: string): void => {
  fs.writeFileSync(path.join(resultsDir, `${job}.publish`), 'RESULT PR https://github.com/ashlrai/phantom/pull/1\n');
};

/** proofVerify fixture: the named jobs verify clean, everything else flags. */
const verifyFor = (...verifiedJobs: string[]) => {
  const set = new Set(verifiedJobs);
  return (publishPath: string): ProofReview => {
    const ok = [...set].some((job) => publishPath.endsWith(`${job}.publish`));
    return { schema: 'fleet.proof-review.v1', ok, checklist: [], flags: ok ? [] : ['Verification 0: missing or mismatched tool receipt/output'] };
  };
};

/** gh-shaped merged-PR export rows giving the named urls 'stable' durability once their window elapsed. */
const prsExport = (urls: { url: string; number: number; mergedAt: string }[]): string =>
  JSON.stringify(urls.map((u) => ({ url: u.url, number: u.number, state: 'MERGED', mergedAt: u.mergedAt })));

beforeEach(() => {
  jobSeq = 0;
  resultsDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'proof-results-')));
});
afterEach(() => {
  fs.rmSync(resultsDir, { recursive: true, force: true });
});

describe('proofOutcomeBacklogItems', () => {
  it('turns recurring verified-proof misses into a valid priority-3 backlog item', async () => {
    const rows: Record<string, unknown>[] = [];
    const observations: EvalObservationRow[] = [];
    const jobs: { job: string; url: string }[] = [];
    for (const [i, outcome] of (['reverted', 'regressed', 'followed-up'] as const).entries()) {
      const commit = sha(100 + i);
      const m = mergeJob('ashlrai/phantom', 501 + i, commit, 5 + i);
      rows.push(...m.rows);
      observations.push(adverse(100 + i, outcome));
      jobs.push(m);
      writeProof(m.job);
    }
    const items = await proofOutcomeBacklogItems({
      repo: 'ashlrai/phantom', runsDir: resultsDir, resultsDir, jobsText: ledger(rows),
      observations: obs(observations), proofVerify: verifyFor(...jobs.map((j) => j.job)), now: NOW,
    });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.id).toMatch(/^proof-outcome-miss-[0-9a-f]{12}$/);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'proof-outcomes' });
    expect(item.title).toContain('Proof verdicts');
    expect(item.prompt).toContain('3 merged pull request(s)');
    expect(item.prompt).toContain('wrong prediction');
    expect(item.prompt).toContain('verified → reverted');
    expect(item.prompt).toContain('phm fleet proof outcomes');
    expect(item.prompt).toContain('no-change');
    expect(item.prompt).toContain('/pull/501');
  });

  it('turns recurring needs-review proofs preceding stable merges into a miss item', async () => {
    const rows: Record<string, unknown>[] = [];
    const jobs: { job: string; url: string }[] = [];
    const prs: { url: string; number: number; mergedAt: string }[] = [];
    for (let i = 0; i < 3; i++) {
      const commit = sha(200 + i);
      const m = mergeJob('ashlrai/phantom', 511 + i, commit, 5 + i);
      rows.push(...m.rows);
      jobs.push(m);
      writeProof(m.job);
      prs.push({ url: m.url, number: 511 + i, mergedAt: daysAgo(5 + i) });
    }
    const items = await proofOutcomeBacklogItems({
      repo: 'ashlrai/phantom', runsDir: resultsDir, resultsDir, jobsText: ledger(rows),
      observations: obs([]), prsText: prsExport(prs),
      proofVerify: verifyFor(), now: NOW, // nothing verifies: every proof lands needs-review
    });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.id).toMatch(/^proof-outcome-miss-[0-9a-f]{12}$/);
    expect(item.prompt).toContain('needs-review → stable');
    expect(item.prompt).toContain('3 merged pull request(s)');
  });

  it('turns recurring unreadable publish records into a valid backlog item', async () => {
    const rows: Record<string, unknown>[] = [];
    for (let i = 0; i < 3; i++) {
      const m = mergeJob('ashlrai/phantom', 521 + i, sha(300 + i), 5 + i);
      rows.push(...m.rows);
      writeBarePublish(m.job); // .publish exists, no PROOF marker
    }
    const items = await proofOutcomeBacklogItems({
      repo: 'ashlrai/phantom', runsDir: resultsDir, resultsDir, jobsText: ledger(rows),
      observations: obs([]), now: NOW,
    });
    const cell = items.filter((i) => i.id.startsWith('proof-outcome-unreadable-'));
    expect(cell).toHaveLength(1);
    const item = cell[0]!;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'proof-outcomes' });
    expect(item.title).toContain('proof validation');
    expect(item.prompt).toContain('3 merged pull request(s)');
    expect(item.prompt).toContain('unreadable → unobserved');
    expect(item.prompt).toContain('proof-capture');
    expect(item.prompt).toContain('no-change');
  });

  it('turns recurring merged jobs with no publish record into a valid backlog item', async () => {
    const rows: Record<string, unknown>[] = [];
    for (let i = 0; i < 3; i++) {
      const m = mergeJob('ashlrai/phantom', 531 + i, sha(400 + i), 5 + i);
      rows.push(...m.rows); // deliberately no .publish written
    }
    const items = await proofOutcomeBacklogItems({
      repo: 'ashlrai/phantom', runsDir: resultsDir, resultsDir, jobsText: ledger(rows),
      observations: obs([]), now: NOW,
    });
    const cell = items.filter((i) => i.id.startsWith('proof-outcome-absent-'));
    expect(cell).toHaveLength(1);
    const item = cell[0]!;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.title).toContain('publish records');
    expect(item.prompt).toContain('3 merged pull request(s)');
    expect(item.prompt).toContain('absent → unobserved');
    expect(item.prompt).toContain('.publish record');
    expect(item.prompt).toContain('no-change');
    expect(item.prompt).toContain('/pull/531');
  });

  it('emits nothing below the recurring bar or with clean evidence', async () => {
    const rows: Record<string, unknown>[] = [];
    for (let i = 0; i < 2; i++) {
      const m = mergeJob('ashlrai/phantom', 541 + i, sha(500 + i), 5 + i);
      rows.push(...m.rows);
      writeBarePublish(m.job);
    }
    const below = await proofOutcomeBacklogItems({
      repo: 'ashlrai/phantom', runsDir: resultsDir, resultsDir, jobsText: ledger(rows),
      observations: obs([]), now: NOW,
    });
    expect(below).toEqual([]);
    // A digest-bound proof that verifies and precedes an adverse merge is a miss;
    // the same proof preceding a pending merge predicts nothing.
    jobSeq = 0;
    const cleanRows: Record<string, unknown>[] = [];
    const cleanJob = mergeJob('ashlrai/phantom', 551, sha(600), 1);
    cleanRows.push(...cleanJob.rows);
    writeProof(cleanJob.job);
    const clean = await proofOutcomeBacklogItems({
      repo: 'ashlrai/phantom', runsDir: resultsDir, resultsDir, jobsText: ledger(cleanRows),
      observations: obs([]), proofVerify: verifyFor(cleanJob.job), now: NOW,
    });
    expect(clean).toEqual([]);
  });

  it('emits nothing for degraded observations, a missing jobs ledger or a missing results dir', async () => {
    const rows: Record<string, unknown>[] = [];
    for (let i = 0; i < 3; i++) {
      const m = mergeJob('ashlrai/phantom', 561 + i, sha(700 + i), 5 + i);
      rows.push(...m.rows);
    }
    const degraded = await proofOutcomeBacklogItems({
      repo: 'ashlrai/phantom', runsDir: resultsDir, resultsDir, jobsText: ledger(rows),
      observations: { sourceState: 'degraded', rows: [] }, now: NOW,
    });
    expect(degraded).toEqual([]);
    const missingJobs = await proofOutcomeBacklogItems({
      repo: 'ashlrai/phantom', runsDir: path.join(home, 'no-such-runs'),
      resultsDir, observations: obs([]), now: NOW,
    });
    expect(missingJobs).toEqual([]);
    const missingResults = await proofOutcomeBacklogItems({
      repo: 'ashlrai/phantom', runsDir: resultsDir,
      resultsDir: path.join(home, 'no-such-results'), jobsText: ledger(rows),
      observations: obs([]), now: NOW,
    });
    expect(missingResults).toEqual([]);
  });

  it('scopes cells to merges into the target repository only', async () => {
    const rows: Record<string, unknown>[] = [];
    for (let i = 0; i < 3; i++) {
      const m = mergeJob('ashlrai/locus', 571 + i, sha(800 + i), 5 + i);
      rows.push(...m.rows); // no .publish: absent cell on locus merges
    }
    const phantom = await proofOutcomeBacklogItems({
      repo: 'ashlrai/phantom', runsDir: resultsDir, resultsDir, jobsText: ledger(rows),
      observations: obs([]), now: NOW,
    });
    expect(phantom).toEqual([]);
    const locus = await proofOutcomeBacklogItems({
      repo: 'ashlrai/locus', runsDir: resultsDir, resultsDir, jobsText: ledger(rows),
      observations: obs([]), now: NOW,
    });
    expect(locus).toHaveLength(1);
    expect(locus[0]).toMatchObject({ repo: 'ashlrai/locus', area: 'proof-outcomes' });
    expect(locus[0]!.id).not.toBe(phantom[0]?.id);
    expect(await proofOutcomeBacklogItems({
      repo: 'other-owner/phantom', runsDir: resultsDir, resultsDir, jobsText: ledger(rows),
      observations: obs([]), now: NOW,
    })).toEqual([]);
  });

  it('reads jobs.jsonl and .publish records from the runs dir when nothing is injected', async () => {
    const runsDir = path.join(home, 'runs');
    fs.mkdirSync(path.join(runsDir, 'metrics'), { recursive: true });
    const rows: Record<string, unknown>[] = [];
    for (let i = 0; i < 3; i++) {
      const m = mergeJob('ashlrai/phantom', 581 + i, sha(900 + i), 5 + i);
      rows.push(...m.rows); // no .publish under runsDir: absent cell
    }
    fs.writeFileSync(path.join(runsDir, 'metrics', 'jobs.jsonl'), ledger(rows));
    const items = await proofOutcomeBacklogItems({ repo: 'ashlrai/phantom', runsDir, observations: obs([]), now: NOW });
    expect(items.filter((i) => i.id.startsWith('proof-outcome-absent-'))).toHaveLength(1);
  });

  it('derives stable ids so a refresh re-adds nothing and honours the limit', async () => {
    const rows: Record<string, unknown>[] = [];
    for (let i = 0; i < 6; i++) {
      const m = mergeJob('ashlrai/phantom', 591 + i, sha(950 + i), 5 + i);
      rows.push(...m.rows);
      if (i < 3) writeBarePublish(m.job); // 3 unreadable + 3 absent: two cells
    }
    const first = await proofOutcomeBacklogItems({
      repo: 'ashlrai/phantom', runsDir: resultsDir, resultsDir, jobsText: ledger(rows),
      observations: obs([]), now: NOW,
    });
    const second = await proofOutcomeBacklogItems({
      repo: 'ashlrai/phantom', runsDir: resultsDir, resultsDir, jobsText: ledger(rows),
      observations: obs([]), now: NOW,
    });
    expect(first).toHaveLength(2);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    const one = await proofOutcomeBacklogItems({
      repo: 'ashlrai/phantom', runsDir: resultsDir, resultsDir, jobsText: ledger(rows),
      observations: obs([]), now: NOW, limit: 1,
    });
    expect(one).toHaveLength(1);
    expect(one[0]!.id).toBe(first[0]!.id);
  });

  it('appends proof-outcome items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    try {
      const runsDir = path.join(home, 'runs');
      fs.mkdirSync(path.join(runsDir, 'metrics'), { recursive: true });
      const rows: Record<string, unknown>[] = [];
      const commits: string[] = [];
      for (const [i, outcome] of (['reverted', 'regressed', 'followed-up'] as const).entries()) {
        const commit = sha(1000 + i);
        commits.push(commit);
        const m = mergeJob('ashlrai/phantom', 601 + i, commit, 5 + i);
        rows.push(...m.rows);
        // No .publish under runsDir: the absent cell fires on all three.
        const recorded = recordPostMergeObservation({
          observedAt: daysAgo(2),
          outcome,
          basis: outcome === 'reverted' ? 'git-revert-reference' : 'bisect-first-bad',
          confidence: 'deterministic',
          repo: path.join(home, 'phantom'),
          proposalId: `proposal-po-${i}`,
          mergeCommit: commit,
          observedHead: sha(1100 + i),
        });
        expect(recorded.recorded).toBe(1);
      }
      fs.writeFileSync(path.join(runsDir, 'metrics', 'jobs.jsonl'), ledger(rows));
      process.env.ASHLR_RUNS_DIR = runsDir;
      process.env.ASHLR_HOME = path.join(home, '.ashlr-e2e');
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      const proof = first.items.filter((i) => i.id.startsWith('proof-outcome-'));
      expect(proof.length).toBeGreaterThan(0);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(proof)).toBe(proof.length);
      const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('proof-outcome-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('proof-outcome-'))).toHaveLength(proof.length);
      expect(commits).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });
});
