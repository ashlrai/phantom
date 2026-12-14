import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ATTENTION_REPORT_WINDOW,
  attentionReportBacklogItems,
  foldAttentionReportEvidence,
  summarizeAttentionReport,
  type AttentionReportSummary,
} from '../src/core/improve/attention-report-backlog.js';
import type { AttentionEvalReport } from '../src/core/eval/attention.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const NOW = new Date('2026-11-28T12:00:00.000Z');
const NOW_MS = NOW.getTime();
const DAY = 24 * 60 * 60 * 1000;
const iso = (msAgo: number): string => new Date(NOW_MS - msAgo).toISOString();

/** One saved AttentionEvalReport carrying the fields the fold reads; overrides patch any field. */
const report = (generatedAtMsAgo: number, over: Record<string, unknown> = {}): AttentionEvalReport => ({
  schemaVersion: 1,
  id: `attention-${(NOW_MS - generatedAtMsAgo).toString(36)}`,
  generatedAt: iso(generatedAtMsAgo),
  window: '7d',
  eventCount: 40,
  repoAttention: {
    verdict: 'balanced',
    topRepoShare: 0.5,
    activeRepos: 4,
    topRepos: [{ repoLabel: 'phantom' }],
  },
  dataQuality: { warnings: [] },
  ...over,
} as unknown as AttentionEvalReport);

describe('summarizeAttentionReport', () => {
  it('extracts the fold-relevant fields and nulls malformed deep values', () => {
    const s = summarizeAttentionReport(report(DAY, {
      repoAttention: { verdict: 'concentrated', topRepoShare: 0.81234, activeRepos: 2, topRepos: [{ repoLabel: '  other\nrepo  ' }] },
      dataQuality: { warnings: ['no-events', 'no-events', 'no-production-attempts', 42, ''] },
      eventCount: 17,
      window: '30d',
    }));
    expect(s).not.toBeNull();
    expect(s).toMatchObject({
      verdict: 'concentrated',
      topRepoShare: 0.812,
      activeRepos: 2,
      topRepoLabel: 'other repo',
      eventCount: 17,
      window: '30d',
      warnings: ['no-events', 'no-production-attempts'],
    });
    expect(s!.atMs).toBe(NOW_MS - DAY);
  });

  it('returns null on an unparseable generatedAt and tolerates absent sections', () => {
    expect(summarizeAttentionReport(report(0, { generatedAt: 'not-a-date' }))).toBeNull();
    const bare = summarizeAttentionReport({ schemaVersion: 1, id: 'x', generatedAt: iso(DAY) } as unknown as AttentionEvalReport);
    expect(bare).toMatchObject({ verdict: null, topRepoShare: null, activeRepos: null, warnings: [], eventCount: null });
  });
});

describe('foldAttentionReportEvidence', () => {
  const summary = (atMsAgo: number, over: Partial<AttentionReportSummary> = {}): AttentionReportSummary => ({
    atMs: NOW_MS - atMsAgo,
    reportId: `attention-${(NOW_MS - atMsAgo).toString(36)}`,
    window: '7d',
    eventCount: 40,
    verdict: 'balanced',
    topRepoShare: 0.5,
    activeRepos: 4,
    topRepoLabel: 'phantom',
    warnings: [],
    ...over,
  });

  it('excludes skewed reports and counts the retained window', () => {
    const { evidence } = foldAttentionReportEvidence([
      summary(10 * DAY, { verdict: 'concentrated' }),
      summary(-DAY), // negative age = stamped one day in the future → past skew tolerance
      summary(5 * DAY),
    ], { nowMs: NOW_MS });
    expect(evidence.skewedReports).toBe(1);
    expect(evidence.reports).toBe(3);
    expect(evidence.retained).toBe(2);
    expect(evidence.lastReport?.atMs).toBe(NOW_MS - 5 * DAY);
  });

  it('measures the trailing concentrated streak ending at the newest report', () => {
    const { evidence } = foldAttentionReportEvidence([
      summary(6 * DAY, { verdict: 'concentrated' }),
      summary(4 * DAY, { verdict: 'concentrated' }),
      summary(2 * DAY, { verdict: 'balanced' }),
      summary(DAY, { verdict: 'concentrated' }),
      summary(0, { verdict: 'concentrated' }),
    ], { nowMs: NOW_MS });
    expect(evidence.concentratedStreak).toBe(2);
    expect(evidence.lastReport?.verdict).toBe('concentrated');
  });

  it('requires same-code warning recurrence on an earlier retained report', () => {
    const recurring = foldAttentionReportEvidence([
      summary(3 * DAY, { warnings: ['no-events'] }),
      summary(DAY, { warnings: ['no-events', 'no-production-attempts'] }),
    ], { nowMs: NOW_MS });
    expect(recurring.evidence.recurringWarnings).toEqual(['no-events']);
    expect(recurring.evidence.warningReports).toBe(2);

    const rotated = foldAttentionReportEvidence([
      summary(3 * DAY, { warnings: ['no-events'] }),
      summary(DAY, { warnings: ['no-production-attempts'] }),
    ], { nowMs: NOW_MS });
    expect(rotated.evidence.recurringWarnings).toEqual([]);
    expect(rotated.evidence.warningReports).toBe(2);
  });

  it('caps the retained window at ATTENTION_REPORT_WINDOW newest reports', () => {
    const many = Array.from({ length: ATTENTION_REPORT_WINDOW + 4 }, (_, i) =>
      summary((ATTENTION_REPORT_WINDOW + 4 - i) * DAY, { verdict: i === ATTENTION_REPORT_WINDOW + 3 ? 'concentrated' : 'balanced' }));
    const { evidence } = foldAttentionReportEvidence(many, { nowMs: NOW_MS });
    expect(evidence.retained).toBe(ATTENTION_REPORT_WINDOW);
    expect(evidence.lastReport?.verdict).toBe('concentrated');
    expect(evidence.concentratedStreak).toBe(1);
  });
});

describe('attentionReportBacklogItems', () => {
  let root: string;
  let saved: { HOME?: string; ASHLR_HOME?: string };

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME };
    delete process.env.ASHLR_HOME;
    root = await mkdtemp(join(tmpdir(), 'attention-report-backlog-'));
    process.env.HOME = root;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  /** Write saved reports the way saveAttentionReport would. */
  async function store(name: string, reports: unknown[]): Promise<string> {
    const dir = join(root, 'eval', 'attention', 'reports');
    await mkdir(dir, { recursive: true });
    for (const [i, r] of reports.entries()) {
      const rec = r as { id?: string };
      await writeFile(join(dir, `${name}-${i}-${rec.id ?? i}.json`), `${JSON.stringify(r, null, 2)}\n`);
    }
    return dir;
  }
  const opts = (repo = 'ashlrai/phantom') => ({ repo, evalRoot: root, now: NOW });

  it('emits the concentrated item on the newest report\'s own verdict', async () => {
    await store('r', [
      report(6 * DAY, { repoAttention: { verdict: 'concentrated', topRepoShare: 0.9, activeRepos: 2, topRepos: [{ repoLabel: 'phantom' }] } }),
      report(2 * DAY, { repoAttention: { verdict: 'concentrated', topRepoShare: 0.8, activeRepos: 1, topRepos: [{ repoLabel: 'phantom' }] } }),
      report(DAY, { repoAttention: { verdict: 'concentrated', topRepoShare: 0.95, activeRepos: 1, topRepos: [{ repoLabel: 'phantom' }] } }),
    ]);
    const items = await attentionReportBacklogItems(opts());
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ id: 'attention-report-concentrated', priority: 3, repo: 'ashlrai/phantom', area: 'attention-eval' });
    expect(item!.prompt).toContain('concentrated');
    expect(item!.prompt).toContain('3 of the last 3 saved reports agree');
    expect(item!.prompt).toContain('eval attention');
    expect(item!.prompt).toContain('no-change');
  });

  it('emits nothing when the newest report recovered or the store is empty', async () => {
    await store('r', [
      report(6 * DAY, { repoAttention: { verdict: 'concentrated', topRepoShare: 0.9 } }),
      report(DAY, { repoAttention: { verdict: 'balanced', topRepoShare: 0.4 } }),
    ]);
    expect(await attentionReportBacklogItems(opts())).toEqual([]);

    const empty = await mkdtemp(join(tmpdir(), 'attention-empty-'));
    try {
      expect(await attentionReportBacklogItems({ repo: 'ashlrai/phantom', evalRoot: empty, now: NOW })).toEqual([]);
    } finally {
      await rm(empty, { recursive: true, force: true });
    }
  });

  it('emits the warnings item only on same-code recurrence across saved reports', async () => {
    // Same code on newest + one earlier report → fires.
    await store('r', [
      report(5 * DAY, { dataQuality: { warnings: ['no-context-summary-events'] } }),
      report(3 * DAY, { dataQuality: { warnings: ['no-context-summary-events'] } }),
      report(DAY, { dataQuality: { warnings: ['no-context-summary-events', 'no-events'] } }),
    ]);
    const items = await attentionReportBacklogItems(opts());
    expect(items.map((i) => i.id)).toEqual(['attention-report-warnings']);
    expect(items[0]!.prompt).toContain('`no-context-summary-events`');
    expect(items[0]!.prompt).toContain('no-events — zero agent-action events');

    // Warnings only on the newest report → no earlier recurrence → silent.
    const solo = await mkdtemp(join(tmpdir(), 'attention-solo-'));
    try {
      const dir = join(solo, 'eval', 'attention', 'reports');
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'a.json'), JSON.stringify(report(DAY, { dataQuality: { warnings: ['no-events'] } })));
      await writeFile(join(dir, 'b.json'), JSON.stringify(report(2 * DAY)));
      expect(await attentionReportBacklogItems({ repo: 'ashlrai/phantom', evalRoot: solo, now: NOW })).toEqual([]);
    } finally {
      await rm(solo, { recursive: true, force: true });
    }
  });

  it('emits both items when the newest report shows both axes', async () => {
    await store('r', [
      report(4 * DAY, {
        repoAttention: { verdict: 'concentrated', topRepoShare: 0.9 },
        dataQuality: { warnings: ['no-events'] },
      }),
      report(DAY, {
        repoAttention: { verdict: 'concentrated', topRepoShare: 0.85 },
        dataQuality: { warnings: ['no-events'] },
      }),
    ]);
    const items = await attentionReportBacklogItems(opts());
    expect(items.map((i) => i.id).sort()).toEqual(['attention-report-concentrated', 'attention-report-warnings']);
    expect(items.every((i) => validBacklogItem(i) !== null)).toBe(true);
  });

  it('ignores skewed reports when picking the newest anchor', async () => {
    await store('r', [
      report(3 * DAY, { repoAttention: { verdict: 'concentrated', topRepoShare: 0.9 } }),
      report(-2 * DAY, { repoAttention: { verdict: 'balanced' } }), // future → skewed
    ]);
    // The skewed "newest" is excluded; the real newest is concentrated → fires.
    const items = await attentionReportBacklogItems(opts());
    expect(items.map((i) => i.id)).toEqual(['attention-report-concentrated']);
    expect(items[0]!.prompt).toContain('skew');
  });

  it('emits nothing on missing, malformed-only, foreign-repo or non-phantom evidence', async () => {
    const empty = await mkdtemp(join(tmpdir(), 'attention-none-'));
    try {
      expect(await attentionReportBacklogItems({ repo: 'ashlrai/phantom', evalRoot: empty, now: NOW })).toEqual([]);
    } finally {
      await rm(empty, { recursive: true, force: true });
    }

    // A malformed file beside a valid quiet report: skipped, no items.
    await store('r', [report(2 * DAY)]);
    const dir = join(root, 'eval', 'attention', 'reports');
    await writeFile(join(dir, 'broken.json'), '{not json');
    await writeFile(join(dir, 'off-schema.json'), JSON.stringify({ hello: 1 }));
    expect(await attentionReportBacklogItems(opts())).toEqual([]);

    // A newer concentrated report lands on top → fires for phantom only.
    await store('c', [report(DAY, { repoAttention: { verdict: 'concentrated', topRepoShare: 0.9 } })]);
    expect(await attentionReportBacklogItems(opts('ashlrai/other'))).toEqual([]);
    expect(await attentionReportBacklogItems(opts('AshlrAI/Phantom'))).toHaveLength(1);
    expect(await attentionReportBacklogItems({ repo: '', evalRoot: root, now: NOW })).toEqual([]);
  });

  it('honors the limit and derives stable ids', async () => {
    await store('r', [
      report(4 * DAY, {
        repoAttention: { verdict: 'concentrated', topRepoShare: 0.9 },
        dataQuality: { warnings: ['no-events'] },
      }),
      report(DAY, {
        repoAttention: { verdict: 'concentrated', topRepoShare: 0.85 },
        dataQuality: { warnings: ['no-events'] },
      }),
    ]);
    const first = await attentionReportBacklogItems(opts());
    const second = await attentionReportBacklogItems(opts());
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(await attentionReportBacklogItems({ ...opts(), limit: 1 })).toHaveLength(1);
  });

  it('appends attention-report items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const home = root;
      const dir = join(home, '.ashlr', 'eval', 'attention', 'reports');
      await mkdir(dir, { recursive: true });
      // discoverBacklog resolves the eval root via ASHLR_HOME else ~/.ashlr;
      // HOME is the temp root, ASHLR_HOME deleted in beforeEach.
      const savedReport = report(DAY, { repoAttention: { verdict: 'concentrated', topRepoShare: 0.9, activeRepos: 1 } });
      await writeFile(join(dir, `${savedReport.id}.json`), JSON.stringify(savedReport));
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      const attentionItems = first.items.filter((i) => i.id.startsWith('attention-report-'));
      expect(attentionItems.map((i) => i.id)).toEqual(['attention-report-concentrated']);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(attentionItems)).toBe(1);
      const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('attention-report-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('attention-report-'))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
