import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  foldPublishJudgeCells,
  parsePublishJudgeReceipt,
  publishJudgeBacklogItems,
  publishJudgeKindOf,
  PUBLISH_JUDGE_MIN_DAYS,
  PUBLISH_JUDGE_MIN_ROWS,
  type PublishJudgeRecord,
} from '../src/core/improve/publish-judge-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const DAY = 86_400_000;
const NOW_MS = Date.parse('2026-12-01T12:00:00.000Z');
const NOW = new Date(NOW_MS);

let home: string;
let saved: Record<string, string | undefined>;
beforeEach(async () => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
  delete process.env.ASHLR_HOME;
  delete process.env.ASHLR_RUNS_DIR;
  home = await mkdtemp(join(tmpdir(), 'improve-publish-judge-'));
  process.env.HOME = home;
});
afterEach(async () => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  vi.restoreAllMocks();
  await rm(home, { recursive: true, force: true });
});

/** A <job>.publish receipt `ageMs` old carrying the given body lines (JUDGE/NOTE/RESULT included by the caller). */
async function receipt(dir: string, name: string, body: string, ageMs = 3_600_000): Promise<void> {
  const path = join(dir, `${name}.publish`);
  await writeFile(path, body);
  const at = new Date(NOW_MS - ageMs);
  await utimes(path, at, at);
}

/** A judged receipt in publish.sh's real tail shape: verdict, skipped NOTE for non-pass, terminal RESULT PR. */
function judgedBody(job: string, verdict: string, conf: string, reasons: string, repo = 'phantom', pr = '910'): string {
  const note = verdict === 'pass' ? '' : 'NOTE AUTO_MERGE skipped judge (leader review)\n';
  return [
    'publish noise',
    `JUDGE ${verdict} conf=${conf} ${reasons}`,
    note.trimEnd(),
    `RESULT PR https://github.com/ashlrai/${repo}/pull/${pr} SENS=[]`,
    '',
  ].filter((line) => line !== '').join('\n') + '\n';
}

const rec = (job: string, atMs: number, fields: Partial<PublishJudgeRecord> = {}): PublishJudgeRecord => ({
  job, atMs, repo: 'ashlrai/phantom', verdict: null, conf: null, reasons: '', judgeSkipped: false, ...fields,
});

describe('parsePublishJudgeReceipt', () => {
  it('parses a pass verdict with its repo and no skipped note', () => {
    const parsed = parsePublishJudgeReceipt(judgedBody('RQ-P1', 'pass', '0.95', 'clean diff', 'phantom', '911'));
    expect(parsed).toMatchObject({ verdict: 'pass', conf: 0.95, reasons: 'clean diff', repo: 'ashlrai/phantom', judgeSkipped: false });
  });

  it('parses fail and leader-review verdicts with the skipped note', () => {
    const fail = parsePublishJudgeReceipt(judgedBody('RQ-F1', 'fail', '0.91', 'missing tests; breaks contract'));
    expect(fail).toMatchObject({ verdict: 'fail', conf: 0.91, reasons: 'missing tests; breaks contract', judgeSkipped: true });
    const borderline = parsePublishJudgeReceipt(judgedBody('RQ-L1', 'leader-review', '0.55', 'thin evidence'));
    expect(borderline).toMatchObject({ verdict: 'leader-review', conf: 0.55, judgeSkipped: true });
  });

  it('keeps the last JUDGE and RESULT lines when a receipt carries several', () => {
    const text = [
      'JUDGE fail conf=0.90 first verdict',
      'JUDGE pass conf=0.97 retried verdict',
      'NOTE AUTO_MERGE skipped judge (leader review)',
      'RESULT PR https://github.com/ashlrai/lexicon/pull/1 SENS=[]',
      'RESULT PR https://github.com/ashlrai/phantom/pull/912 SENS=[]',
      '',
    ].join('\n');
    const parsed = parsePublishJudgeReceipt(text);
    expect(parsed.verdict).toBe('pass');
    expect(parsed.conf).toBe(0.97);
    expect(parsed.reasons).toBe('retried verdict');
    expect(parsed.repo).toBe('ashlrai/phantom');
    expect(parsed.judgeSkipped).toBe(true);
  });

  it('ignores malformed verdict lines and receipts with no judge evidence', () => {
    const parsed = parsePublishJudgeReceipt('JUDGE maybe conf=0.9 x\nRESULT ABORT secret-shape\n');
    expect(parsed).toMatchObject({ verdict: null, conf: null, repo: null, judgeSkipped: false });
  });
});

describe('publishJudgeKindOf', () => {
  it('classifies confident fails as rejected and non-infra leader-reviews as borderline', () => {
    expect(publishJudgeKindOf(rec('J1', NOW_MS, { verdict: 'fail', conf: 0.9, reasons: 'diff breaks the contract' }))).toBe('rejected');
    expect(publishJudgeKindOf(rec('J2', NOW_MS, { verdict: 'leader-review', conf: 0.55, reasons: 'thin evidence' }))).toBe('borderline');
  });

  it('classifies confidence-0 verdicts with the gate vocabulary as infra under either label', () => {
    for (const verdict of ['fail', 'leader-review'] as const) {
      expect(publishJudgeKindOf(rec('J3', NOW_MS, { verdict, conf: 0, reasons: 'judge unavailable: TimeoutExpired' }))).toBe('infra');
      expect(publishJudgeKindOf(rec('J4', NOW_MS, { verdict, conf: 0, reasons: 'unparseable judge output' }))).toBe('infra');
      expect(publishJudgeKindOf(rec('J5', NOW_MS, { verdict, conf: 0, reasons: 'no done-contract available' }))).toBe('infra');
      expect(publishJudgeKindOf(rec('J6', NOW_MS, { verdict, conf: 0, reasons: 'judge exit 2' }))).toBe('infra');
    }
  });

  it('keeps a confidence-0 verdict with substantive reasons borderline, and pass healthy', () => {
    expect(publishJudgeKindOf(rec('J7', NOW_MS, { verdict: 'leader-review', conf: 0, reasons: 'diff lacks tests' }))).toBe('borderline');
    expect(publishJudgeKindOf(rec('J8', NOW_MS, { verdict: 'pass', conf: 0.99, reasons: 'ok' }))).toBeNull();
  });

  it('classifies the skipped NOTE without a verdict as crash and judge-less receipts as nothing', () => {
    expect(publishJudgeKindOf(rec('J9', NOW_MS, { judgeSkipped: true }))).toBe('crash');
    expect(publishJudgeKindOf(rec('J10', NOW_MS, {}))).toBeNull();
  });
});

describe('foldPublishJudgeCells', () => {
  it('emits per-repo cells only at the rows-across-days bars and windows records honestly', () => {
    const day1 = NOW_MS - 3 * DAY;
    const day2 = NOW_MS - DAY;
    const records = [
      rec('RQ-A', day1, { verdict: 'fail', conf: 0.9, reasons: 'x' }),
      rec('RQ-B', day2, { verdict: 'fail', conf: 0.9, reasons: 'x' }),
      rec('RQ-C', day2, { verdict: 'fail', conf: 0.9, reasons: 'x' }),
      rec('RQ-D', NOW_MS - 30 * DAY, { verdict: 'fail', conf: 0.9, reasons: 'x' }), // outside window
      rec('RQ-E', day2, { verdict: 'pass', conf: 0.99, reasons: 'ok' }),
      rec('RQ-F', day2, { verdict: 'leader-review', conf: 0, reasons: 'judge unavailable: TimeoutExpired' }),
      rec('RQ-G', day2, { verdict: 'leader-review', conf: 0, reasons: 'judge unavailable: TimeoutExpired' }),
      rec('RQ-K', day1, { verdict: 'fail', conf: 0, reasons: 'unparseable judge output' }),
      rec('RQ-H', NOW_MS + 120_000, { verdict: 'fail', conf: 0.9, reasons: 'x' }), // past skew
      rec('RQ-I', day1, { repo: null, judgeSkipped: true }),
      rec('RQ-J', day2, {}),
    ];
    const { cells, coverage } = foldPublishJudgeCells(records, NOW_MS, 7 * DAY);
    expect(cells.map((c) => `${c.repo}:${c.kind}`)).toEqual(['ashlrai/phantom:infra', 'ashlrai/phantom:rejected']);
    const rejected = cells.find((c) => c.kind === 'rejected')!;
    expect(rejected.rows).toBe(PUBLISH_JUDGE_MIN_ROWS);
    expect(rejected.days.size).toBe(PUBLISH_JUDGE_MIN_DAYS);
    expect(rejected.jobs.size).toBe(3);
    const infra = cells.find((c) => c.kind === 'infra')!;
    expect(infra.rows).toBe(PUBLISH_JUDGE_MIN_ROWS);
    expect(coverage.read).toBe(9);
    expect(coverage.judged).toBe(7);
    expect(coverage.pass).toBe(1);
    expect(coverage.fail).toBe(4);
    expect(coverage.leaderReview).toBe(2);
    expect(coverage.rejected).toBe(3);
    expect(coverage.infra).toBe(3);
    expect(coverage.crash).toBe(1);
    expect(coverage.noJudge).toBe(1);
    expect(coverage.repoUnknown).toBe(1);
  });

  it('suppresses cells below the rows or days bars', () => {
    const sameDay = NOW_MS - DAY;
    const oneDay = [
      rec('RQ-A', sameDay, { verdict: 'fail', conf: 0.9, reasons: 'x' }),
      rec('RQ-B', sameDay, { verdict: 'fail', conf: 0.9, reasons: 'x' }),
      rec('RQ-C', sameDay, { verdict: 'fail', conf: 0.9, reasons: 'x' }),
      rec('RQ-D', sameDay, { verdict: 'fail', conf: 0.9, reasons: 'x' }),
    ];
    expect(foldPublishJudgeCells(oneDay, NOW_MS, 7 * DAY).cells).toEqual([]);
    const twoRows = [
      rec('RQ-A', NOW_MS - 3 * DAY, { verdict: 'fail', conf: 0.9, reasons: 'x' }),
      rec('RQ-B', NOW_MS - DAY, { verdict: 'fail', conf: 0.9, reasons: 'x' }),
    ];
    expect(foldPublishJudgeCells(twoRows, NOW_MS, 7 * DAY).cells).toEqual([]);
  });
});

describe('publishJudgeBacklogItems', () => {
  const opts = (dir: string) => ({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });

  it('returns nothing for a missing runs dir, a non-fleet repo, or judge-less receipts', async () => {
    expect(await publishJudgeBacklogItems(opts(join(home, 'no-such-dir')))).toEqual([]);
    const dir = join(home, 'runs-empty');
    await mkdir(dir, { recursive: true });
    await receipt(dir, 'RQ-OLD', 'RESULT ABORT no-wt\n', 3_600_000);
    await receipt(dir, 'RQ-PASS', judgedBody('RQ-PASS', 'pass', '0.97', 'clean', 'phantom', '920'), 3_600_000);
    expect(await publishJudgeBacklogItems({ ...opts(dir), repo: 'ashlrai/lexicon' })).toEqual([]);
    expect(await publishJudgeBacklogItems(opts(dir))).toEqual([]);
  });

  it('emits an infra item when the judge keeps failing before verdict across days', async () => {
    const dir = join(home, 'runs-infra');
    await mkdir(dir, { recursive: true });
    for (const [i, age] of [[0, 3 * DAY], [1, 2 * DAY], [2, DAY]] as const) {
      await receipt(dir, `RQ-INFRA-${i}`, judgedBody(`RQ-INFRA-${i}`, 'leader-review', '0.00', 'judge unavailable: TimeoutExpired', 'phantom', `${930 + i}`), age);
    }
    const items = await publishJudgeBacklogItems(opts(dir));
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'publish-judge' });
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item!.id).toMatch(/^publish-judge-[0-9a-f]{16}$/);
    expect(item!.title).toContain('failing before verdict');
    expect(item!.prompt).toContain('ashlrai/phantom');
    expect(item!.prompt).toContain('RQ-INFRA-0');
    expect(item!.prompt).toContain('no-change');
  });

  it('emits rejected, borderline and crash items per recorded repo', async () => {
    const dir = join(home, 'runs-kinds');
    await mkdir(dir, { recursive: true });
    // Three confident rejects on phantom across two days.
    for (const [i, age] of [[0, 3 * DAY], [1, 2 * DAY], [2, DAY]] as const) {
      await receipt(dir, `RQ-REJ-${i}`, judgedBody(`RQ-REJ-${i}`, 'fail', '0.92', 'missing tests; unsafe refactor', 'phantom', `${940 + i}`), age);
    }
    // Three borderline verdicts on lexicon across two days.
    for (const [i, age] of [[0, 3 * DAY], [1, DAY], [2, DAY]] as const) {
      await receipt(dir, `RQ-BOR-${i}`, judgedBody(`RQ-BOR-${i}`, 'leader-review', '0.61', 'thin evidence', 'lexicon', `${950 + i}`), age);
    }
    // Three judge crashes on phantom (NOTE, no JUDGE line).
    for (const [i, age] of [[0, 3 * DAY], [1, 2 * DAY], [2, DAY]] as const) {
      await receipt(dir, `RQ-CRASH-${i}`, [
        'publish noise',
        'NOTE AUTO_MERGE skipped judge (leader review)',
        `RESULT PR https://github.com/ashlrai/phantom/pull/${960 + i} SENS=[]`,
        '',
      ].join('\n'), age);
    }
    const items = await publishJudgeBacklogItems(opts(dir));
    expect(items).toHaveLength(3);
    // Gate-health kinds rank before work-quality kinds: crash, then rejected, then borderline.
    expect(items[0]!.title).toContain('dying before verdict');
    expect(items[1]!.title).toContain('fresh-context judge');
    expect(items[2]!.title).toContain('leader-review');
    const titles = items.map((i) => i.title).join(' | ');
    expect(titles).toContain('dying before verdict');
    expect(titles).toContain('failing the fresh-context judge');
    expect(titles).toContain('leader-review');
    const crash = items.find((i) => i.title.includes('dying'))!;
    expect(crash.prompt).toContain('RQ-CRASH-0');
    const borderline = items.find((i) => i.title.includes('leader-review'))!;
    expect(borderline.prompt).toContain('ashlrai/lexicon');
    expect(borderline.prompt).toContain('RQ-BOR-0');
    const rejected = items.find((i) => i.title.includes('fresh-context judge'))!;
    expect(rejected.prompt).toContain('done-contract');
    expect(items.every((i) => validBacklogItem(i) !== null)).toBe(true);
  });

  it('folds .publish.prev-<epoch> archives as earlier-attempt verdicts', async () => {
    const dir = join(home, 'runs-prev');
    await mkdir(dir, { recursive: true });
    for (const [i, age] of [[0, 3 * DAY], [1, 2 * DAY], [2, DAY]] as const) {
      const job = `RQ-PREV-${i}`;
      const path = join(dir, `${job}.publish.prev-1700000000`);
      await writeFile(path, judgedBody(job, 'fail', '0.90', 'contract violation', 'phantom', `${970 + i}`));
      const at = new Date(NOW_MS - age);
      await utimes(path, at, at);
    }
    const items = await publishJudgeBacklogItems(opts(dir));
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('fresh-context judge');
    expect(items[0]!.prompt).toContain('RQ-PREV-0');
  });

  it('stays silent below the recurring bars and counts pass verdicts as coverage', async () => {
    const dir = join(home, 'runs-quiet');
    await mkdir(dir, { recursive: true });
    // Two fails on one day — below MIN_ROWS and MIN_DAYS.
    await receipt(dir, 'RQ-Q1', judgedBody('RQ-Q1', 'fail', '0.90', 'x', 'phantom', '980'), DAY);
    await receipt(dir, 'RQ-Q2', judgedBody('RQ-Q2', 'fail', '0.90', 'x', 'phantom', '981'), DAY);
    // Passes are coverage, never cells — five of them changes nothing.
    for (let i = 0; i < 5; i++) {
      await receipt(dir, `RQ-PASS-${i}`, judgedBody(`RQ-PASS-${i}`, 'pass', '0.99', 'ok', 'phantom', `${990 + i}`), i * 3_600_000);
    }
    expect(await publishJudgeBacklogItems(opts(dir))).toEqual([]);
  });

  it('emits stable ids and dedupes through discovery refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW_MS);
    try {
      const runs = join(home, '.ashlr-runs');
      await mkdir(runs, { recursive: true });
      for (const [i, age] of [[0, 3 * DAY], [1, 2 * DAY], [2, DAY]] as const) {
        await writeFile(join(runs, `RQ-DISC-${i}.publish`), judgedBody(`RQ-DISC-${i}`, 'fail', '0.91', 'unsafe change', 'phantom', `${995 + i}`));
        const at = new Date(NOW_MS - age);
        await utimes(join(runs, `RQ-DISC-${i}.publish`), at, at);
      }
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      const judgeItems = first.items.filter((i) => i.id.startsWith('publish-judge-'));
      expect(judgeItems.length).toBeGreaterThanOrEqual(1);
      expect(judgeItems.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(judgeItems)).toBe(judgeItems.length);
      const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('publish-judge-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('publish-judge-'))).toHaveLength(judgeItems.length);
    } finally {
      vi.useRealTimers();
    }
  });
});
