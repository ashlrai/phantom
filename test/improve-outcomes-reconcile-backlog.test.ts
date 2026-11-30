import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discoverBacklog } from '../src/core/improve/discover.js';
import {
  outcomesReconcileBacklogItems,
  foldOutcomesLog,
  parseOutcomesLog,
  outcomesEmissions,
  OUTCOMES_CRASH_MIN,
  OUTCOMES_ERROR_MIN_RUNS,
  OUTCOMES_UNAVAILABLE_MIN,
} from '../src/core/improve/outcomes-reconcile-backlog.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
  delete process.env.ASHLR_HOME;
  delete process.env.ASHLR_RUNS_DIR;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'improve-outcomes-reconcile-')));
  process.env.HOME = home;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(home, { recursive: true, force: true });
});

const REPO = 'ashlrai/phantom';
const NOW = new Date('2026-11-29T12:00:00Z');

const logText = (lines: string[]): string => `${lines.join('\n')}\n`;

const writeLog = (content: string | string[]): string => {
  const dir = path.join(home, 'runs', 'metrics');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'outcomes.log');
  fs.writeFileSync(file, Array.isArray(content) ? logText(content) : content);
  return file;
};

const summary = (appended: number, errors: number): string => `{"appended": ${appended}, "errors": ${errors}}`;
const ERR_LINE = 'PR reconciliation failed; retry on the next run';
const UNAVAIL_LINE = 'Cannot reconcile: ledger unavailable or malformed';

describe('parseOutcomesLog', () => {
  it('parses summaries, error lines, refusals and tracebacks; drops the rest', () => {
    const parsed = parseOutcomesLog(logText([
      'noise from the wrapper',
      summary(3, 0),
      ERR_LINE,
      ERR_LINE,
      summary(1, 2),
      UNAVAIL_LINE,
      'Traceback (most recent call last):',
      '  File "/x/metrics-outcomes", line 120, in <module>',
      '    sys.exit(main())',
      'KeyError: \'job\'',
      '',
      summary(0, 0),
      // off-contract summary-shaped lines — invalid, never guessed:
      '{"appended": "2", "errors": 0}',
      '{"appended": 1, "errors": 0, "extra": 1}',
      '{"appended": -1, "errors": 0}',
      '{"errors": 0}',
      '{not json',
      '[1,2]',
      '"just a string"',
      '',
    ]));
    expect(parsed.runs).toEqual([{ appended: 3, errors: 0 }, { appended: 1, errors: 2 }, { appended: 0, errors: 0 }]);
    expect(parsed.errorLines).toBe(2);
    expect(parsed.unavailable).toBe(1);
    expect(parsed.tracebacks).toBe(1);
    // Five '{'-prefixed off-contract lines plus '[1,2]' does not start
    // with '{' — it is stray, as are the quoted string and noise.
    expect(parsed.invalidRows).toBe(5);
    expect(parsed.strayLines).toBe(3);
  });

  it('accepts compact and reordered summary JSON — the contract is the shape', () => {
    const parsed = parseOutcomesLog(logText([
      '{"appended":2,"errors":1}',
      '{ "errors" : 0 , "appended" : 4 }',
    ]));
    expect(parsed.runs).toEqual([{ appended: 2, errors: 1 }, { appended: 4, errors: 0 }]);
    expect(parsed.invalidRows).toBe(0);
  });

  it('skips traceback frame lines until the blank line', () => {
    const parsed = parseOutcomesLog(logText([
      'Traceback (most recent call last):',
      '  File "/x", line 1, in <module>',
      UNAVAIL_LINE, // a literal inside a block is a frame, never a refusal
      ERR_LINE,
      '',
      UNAVAIL_LINE,
    ]));
    expect(parsed.tracebacks).toBe(1);
    expect(parsed.unavailable).toBe(1);
    expect(parsed.errorLines).toBe(0);
  });

  it('returns zeros for empty or noise-only content', () => {
    expect(parseOutcomesLog('')).toEqual({ runs: [], errorLines: 0, unavailable: 0, tracebacks: 0, invalidRows: 0, strayLines: 0 });
    expect(parseOutcomesLog('noise\nmore\n')).toMatchObject({ runs: [], strayLines: 2 });
  });
});

describe('foldOutcomesLog + outcomesEmissions', () => {
  it('counts error runs, healthy runs and totals from the summaries', () => {
    const parsed = parseOutcomesLog(logText([
      summary(4, 0), summary(2, 3), summary(0, 1), summary(5, 0), summary(1, 2),
      ERR_LINE, ERR_LINE, ERR_LINE, ERR_LINE, ERR_LINE, ERR_LINE,
    ]));
    const fold = foldOutcomesLog(parsed);
    expect(fold).toMatchObject({
      runs: 5, healthyRuns: 2, errorRuns: 3,
      totalAppended: 12, totalErrors: 6, maxRunErrors: 3,
      errorLines: 6, unavailable: 0, tracebacks: 0,
    });
    expect(outcomesEmissions(fold)).toEqual(['errors']);
  });

  it('emits crash and unavailable at their own bars, worst first', () => {
    const lines: string[] = [];
    for (let i = 0; i < OUTCOMES_CRASH_MIN; i += 1) {
      lines.push('Traceback (most recent call last):', '  File "/x", line 1', '    main()', 'RuntimeError: x', '');
    }
    for (let i = 0; i < OUTCOMES_UNAVAILABLE_MIN; i += 1) lines.push(UNAVAIL_LINE);
    for (let i = 0; i < OUTCOMES_ERROR_MIN_RUNS; i += 1) lines.push(summary(0, 1));
    const fold = foldOutcomesLog(parseOutcomesLog(logText(lines)));
    expect(outcomesEmissions(fold)).toEqual(['crash', 'unavailable', 'errors']);
  });

  it('keeps every cell quiet below its bar', () => {
    const fold = foldOutcomesLog(parseOutcomesLog(logText([
      summary(2, 0), summary(1, 0),
      summary(0, 1), summary(0, 1), // two error runs < OUTCOMES_ERROR_MIN_RUNS
      UNAVAIL_LINE,                  // one refusal < OUTCOMES_UNAVAILABLE_MIN
      'Traceback (most recent call last):', '  File "/x", line 1', '    main()', 'RuntimeError: x', '', // one crash < OUTCOMES_CRASH_MIN
      ERR_LINE,
    ])));
    expect(outcomesEmissions(fold)).toEqual([]);
    expect(OUTCOMES_ERROR_MIN_RUNS).toBe(3);
    expect(OUTCOMES_UNAVAILABLE_MIN).toBe(2);
    expect(OUTCOMES_CRASH_MIN).toBe(2);
  });

  it('does not emit on error lines alone — only summary runs count', () => {
    // A crashed pass can print failure lines yet never reach a summary;
    // the errors cell keys on recorded runs, the crash cell on blocks.
    const fold = foldOutcomesLog(parseOutcomesLog(logText([
      ERR_LINE, ERR_LINE, ERR_LINE, ERR_LINE, ERR_LINE,
      summary(3, 0), summary(2, 0),
    ])));
    expect(fold.errorRuns).toBe(0);
    expect(outcomesEmissions(fold)).toEqual([]);
  });
});

describe('outcomesReconcileBacklogItems', () => {
  it('turns recurring error-reporting runs into one item quoting the tallies', async () => {
    const file = writeLog([
      summary(4, 0),
      ERR_LINE, ERR_LINE,
      summary(1, 2),
      ERR_LINE,
      summary(0, 1),
      ERR_LINE,
      summary(2, 1),
      ERR_LINE,
      summary(3, 0),
    ]);
    const items = await outcomesReconcileBacklogItems({ repo: REPO, logPath: file });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.id).toMatch(/^outcomes-reconcile-errors-[0-9a-f]{16}$/);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 3, repo: REPO, area: 'outcomes-reconcile' });
    expect(item.prompt).toContain('metrics/outcomes.log');
    expect(item.prompt).toContain('metrics-outcomes');
    expect(item.prompt).toContain('jobs.jsonl');
    expect(item.prompt).toContain('3 of 5 completed pass(es) reported errors');
    expect(item.prompt).toContain('4 failed lookup(s) in summaries');
    expect(item.prompt).toContain('worst single pass 2');
    expect(item.prompt).toContain('5 completed pass(es)');
    expect(item.prompt).toContain('10 outcome row(s) appended');
    expect(item.prompt).toContain('no-change');
  });

  it('emits unavailable and crash items from their own evidence', async () => {
    const file = writeLog([
      UNAVAIL_LINE,
      'Traceback (most recent call last):', '  File "/x/metrics-outcomes", line 90, in reconcile', '    rows = records(path.read_text())', 'ValueError: ledger line 3 must be an object', '',
      UNAVAIL_LINE,
      'Traceback (most recent call last):', '  File "/x/metrics-outcomes", line 95, in reconcile', '    fcntl.flock(lock, fcntl.LOCK_EX)', 'OSError: bad fd', '',
      summary(2, 0),
    ]);
    const items = await outcomesReconcileBacklogItems({ repo: REPO, logPath: file });
    expect(items.map((i) => i.id)).toEqual([
      expect.stringMatching(/^outcomes-reconcile-crash-[0-9a-f]{16}$/),
      expect.stringMatching(/^outcomes-reconcile-unavailable-[0-9a-f]{16}$/),
    ]);
    expect(items[0]!.prompt).toContain('2 crashed pass(es)');
    expect(items[1]!.prompt).toContain('2 whole-pass refusal(s)');
    expect(items[1]!.prompt).toContain('jobs.jsonl');
  });

  it('keeps every cell quiet below its bar', async () => {
    const file = writeLog([
      summary(2, 0), summary(1, 0),
      summary(0, 1), summary(0, 1),
      UNAVAIL_LINE,
      'Traceback (most recent call last):', '  File "/x", line 1', '    main()', 'RuntimeError: x', '',
      ERR_LINE, ERR_LINE,
    ]);
    expect(await outcomesReconcileBacklogItems({ repo: REPO, logPath: file })).toEqual([]);
  });

  it('emits only for the fleet repository', async () => {
    const file = writeLog([
      summary(0, 1), summary(0, 1), summary(0, 1),
      UNAVAIL_LINE, UNAVAIL_LINE,
    ]);
    expect(await outcomesReconcileBacklogItems({ repo: 'ashlrai/lexicon', logPath: file })).toEqual([]);
    expect(await outcomesReconcileBacklogItems({ repo: '', logPath: file })).toEqual([]);
    const items = await outcomesReconcileBacklogItems({ repo: 'AshlrAI/Phantom', logPath: file });
    // errors (3 runs) + unavailable (2 lines) both emit for the fleet repo.
    expect(items).toHaveLength(2);
    expect(items.every((i) => i.repo === 'AshlrAI/Phantom')).toBe(true);
  });

  it('yields nothing for a missing journal and pure noise', async () => {
    expect(await outcomesReconcileBacklogItems({ repo: REPO, logPath: path.join(home, 'no-such.log') })).toEqual([]);
    const file = writeLog('garbage\n{"foo": 1}\nPR reconciliation failed; retry on the next run\n');
    // One error line and no summaries/refusals/tracebacks: nothing emits.
    expect(await outcomesReconcileBacklogItems({ repo: REPO, logPath: file })).toEqual([]);
  });

  it('derives stable ids so a refresh re-adds nothing', async () => {
    const file = writeLog([summary(0, 1), summary(0, 1), summary(0, 1)]);
    const first = await outcomesReconcileBacklogItems({ repo: REPO, logPath: file });
    const second = await outcomesReconcileBacklogItems({ repo: REPO, logPath: file });
    expect(first).toHaveLength(1);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
  });

  it('reads the default journal under the runs dir metrics/', async () => {
    process.env.ASHLR_RUNS_DIR = path.join(home, 'runs');
    writeLog([UNAVAIL_LINE, UNAVAIL_LINE]);
    const items = await outcomesReconcileBacklogItems({ repo: REPO });
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toMatch(/^outcomes-reconcile-unavailable-/);
  });

  it('appends outcomes-reconcile items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    try {
      process.env.ASHLR_RUNS_DIR = path.join(home, 'runs');
      writeLog([summary(0, 1), summary(0, 1), summary(0, 1)]);
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog(REPO, { gh: greenGh });
      const ours = first.items.filter((i) => i.id.startsWith('outcomes-reconcile-'));
      expect(ours.length).toBeGreaterThan(0);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(ours)).toBe(ours.length);
      const second = await discoverBacklog(REPO, { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('outcomes-reconcile-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('outcomes-reconcile-'))).toHaveLength(ours.length);
    } finally {
      vi.useRealTimers();
    }
  });
});
