import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  REVIEW_FINDINGS_MIN_RESOLVED,
  reviewFindingsBacklogItems,
  scanReviewFindingsRows,
  type ReviewFindingsItemsOptions,
} from '../src/core/improve/review-findings-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const J = (o: Record<string, unknown>): string => JSON.stringify(o);

/**
 * A jobs.jsonl outcome row in the shape the outcome fold resolves:
 * phase MERGED holds merged:true, phase CLOSED resolves merged:false,
 * VERIFIED leaves merged:null (unknown, never a resolved verdict).
 */
const event = (job: string, phase: string | null, extra: Record<string, unknown> = {}): string =>
  J({ job, lane: 'codex', model: 'synthetic-model', tier: 'work', work_class: 'judgment', ...(phase ? { phase } : {}), ...extra });
const mergedRows = (n: number, prefix = 'm'): string[] =>
  Array.from({ length: n }, (_, i) => event(`${prefix}-${i}`, 'MERGED'));
const closedRows = (n: number, prefix = 'c'): string[] =>
  Array.from({ length: n }, (_, i) => event(`${prefix}-${i}`, 'CLOSED'));
const unknownRows = (n: number, prefix = 'u'): string[] =>
  Array.from({ length: n }, (_, i) => event(`${prefix}-${i}`, 'VERIFIED'));

describe('reviewFindingsBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'review-findings-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  async function runsDir(name: string, ledger?: string[]): Promise<string> {
    const dir = join(home, name);
    await mkdir(join(dir, 'metrics'), { recursive: true });
    if (ledger !== undefined) await writeFile(join(dir, 'metrics', 'jobs.jsonl'), ledger.join('\n') + '\n');
    return dir;
  }
  const opts = (dir: string, extra: Partial<ReviewFindingsItemsOptions> = {}): ReviewFindingsItemsOptions => ({
    repo: 'ashlrai/phantom', runsDir: dir, ashlarDir: join(home, 'ashlr'), authorityEvidence: [], ...extra,
  });

  it('emits one item when a material resolved-verdict cohort joins no findings', async () => {
    const dir = await runsDir('runs-dead', [
      ...mergedRows(20),
      ...closedRows(10),
      // merged:null outcomes are unknown evidence — they neither resolve
      // the cohort nor carry findings.
      ...unknownRows(20),
    ]);
    const items = await reviewFindingsBacklogItems(opts(dir));
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'router-outcomes' });
    expect(item.id).toMatch(/^fleet-review-findings-[0-9a-f]{16}$/);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.title).toContain('review_findings');
    expect(item.prompt).toContain('30 job(s) with a recorded merge verdict');
    expect(item.prompt).toContain('review_findings:null');
    expect(item.prompt).toContain('review_findings_known');
    expect(item.prompt).toContain('no producer writes the field at all');
    expect(item.prompt).toContain('phm router outcomes --json');
    expect(item.prompt).toContain('phm fleet router-weights --json');
    expect(item.prompt).toContain('no-change');
  });

  it('names rejected producer rows when payloads exist but none is contract-shaped', async () => {
    const dir = await runsDir('runs-badshape', [
      ...mergedRows(20),
      // Producer-shaped rows whose counts fail the fold's contract:
      // payloadRows counts them, validRows does not, and none joins.
      ...Array.from({ length: 3 }, (_, i) => event(`bad-${i}`, null, {
        review_findings: { fixed: 'many', rejected: 0, ignored: 0 },
      })),
      ...Array.from({ length: 2 }, (_, i) => event(`badf-${i}`, null, {
        review_findings: { fixed: 1.5, rejected: 0, ignored: 0 },
      })),
    ]);
    const scan = await scanReviewFindingsRows(dir);
    expect(scan).toEqual({ payloadRows: 5, validRows: 0, truncated: false });
    const items = await reviewFindingsBacklogItems(opts(dir));
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('5 retained row(s) carry a review_findings payload but none is contract-shaped');
    expect(items[0]!.prompt).not.toContain('no producer writes the field at all');
  });

  it('names unjoined contract rows when valid payloads fail the fold join rules', async () => {
    const dir = await runsDir('runs-unjoined', [
      // Verdicts carry timestamps and PR claims; each findings row is
      // contract-valid and names the standing PR but is dated after the
      // verdict — the fold's verdict-time rule skips every one.
      ...Array.from({ length: 20 }, (_, i) => event(`v-${i}`, 'MERGED', {
        mergedAt: '2026-11-01T00:00:00Z',
        pr_url: `https://github.com/o/r/pull/${i + 1}`,
      })),
      ...Array.from({ length: 4 }, (_, i) => event(`v-${i}`, null, {
        ts: '2026-11-02T00:00:00Z',
        pr_url: `https://github.com/o/r/pull/${i + 1}`,
        review_findings: { fixed: 2, rejected: 1, ignored: 0 },
      })),
    ]);
    const scan = await scanReviewFindingsRows(dir);
    expect(scan).toEqual({ payloadRows: 4, validRows: 4, truncated: false });
    const items = await reviewFindingsBacklogItems(opts(dir));
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('4 retained row(s) carry a contract-shaped review_findings payload yet none joined an outcome');
  });

  it('emits nothing below the resolved-verdict floor or when findings joined', async () => {
    // One short of the floor: a quiet window is not a dead channel.
    const small = await runsDir('runs-small', [
      ...mergedRows(REVIEW_FINDINGS_MIN_RESOLVED - 1),
    ]);
    expect(await reviewFindingsBacklogItems(opts(small))).toEqual([]);

    // A material cohort where even one outcome joined findings means the
    // channel is captured — the "no evidence" claim would be false.
    const captured = await runsDir('runs-captured', [
      ...mergedRows(20),
      // A lone legacy findings row with no verdict joins under the fold's
      // job-only rule — one captured outcome retires the item.
      J({ job: 'F1', review_findings: { fixed: 1, rejected: 0, ignored: 0 } }),
    ]);
    expect(await reviewFindingsBacklogItems(opts(captured))).toEqual([]);
  });

  it('emits nothing for a missing or unreadable ledger or another repository', async () => {
    const empty = await runsDir('runs-empty');
    expect(await reviewFindingsBacklogItems(opts(empty))).toEqual([]);
    expect(await reviewFindingsBacklogItems(opts(join(home, 'no-such')))).toEqual([]);
    // A directory where the ledger should be is 'not-file', never 'read'.
    const notFile = join(home, 'runs-notfile');
    await mkdir(join(notFile, 'metrics', 'jobs.jsonl'), { recursive: true });
    expect(await reviewFindingsBacklogItems(opts(notFile))).toEqual([]);

    const dir = await runsDir('runs-repo', mergedRows(20));
    expect(await reviewFindingsBacklogItems(opts(dir, { repo: 'ashlrai/other' }))).toEqual([]);
    expect(await reviewFindingsBacklogItems(opts(dir, { repo: 'AshlrAI/Phantom' }))).toHaveLength(1);
  });

  it('keeps the item id stable across refreshes while the channel stays uncaptured', async () => {
    const dir = await runsDir('runs-stable', mergedRows(20));
    const o = opts(dir);
    const first = await reviewFindingsBacklogItems(o);
    const second = await reviewFindingsBacklogItems(o);
    expect(first.map((i) => i.id)).toEqual(second.map((i) => i.id));
    expect(first).toHaveLength(1);
    expect(REVIEW_FINDINGS_MIN_RESOLVED).toBe(20);
  });

  it('appends the item through discovery and dedupes on refresh', async () => {
    const runs = join(home, '.ashlr-runs');
    await mkdir(join(runs, 'metrics'), { recursive: true });
    await writeFile(join(runs, 'metrics', 'jobs.jsonl'), mergedRows(20).join('\n') + '\n');
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    const findingsItems = first.items.filter((i) => i.id.startsWith('fleet-review-findings-'));
    expect(findingsItems).toHaveLength(1);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(findingsItems)).toBe(1);
    const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-review-findings-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-review-findings-'))).toHaveLength(1);
  });
});
