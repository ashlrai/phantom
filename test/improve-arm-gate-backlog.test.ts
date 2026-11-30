import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discoverBacklog } from '../src/core/improve/discover.js';
import {
  armGateBacklogItems,
  armGateEmissions,
  foldArmGateRecords,
  parseArmGateErr,
  parseArmGateLog,
  ARM_GATE_CRASH_MIN,
  ARM_GATE_MIN_SUBJECTS,
  ARM_GATE_PERSIST_VERDICTS,
  ARM_GATE_STUCK_SUBJECTS,
} from '../src/core/improve/arm-gate-backlog.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
  delete process.env.ASHLR_HOME;
  delete process.env.ASHLR_RUNS_DIR;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'improve-arm-gate-')));
  process.env.HOME = home;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(home, { recursive: true, force: true });
});

const REPO = 'ashlrai/phantom';
const NOW = new Date('2026-11-29T12:00:00Z');

const logText = (lines: string[]): string => `${lines.join('\n')}\n`;

const writeLogs = (out: string | string[], err?: string | string[]): { out: string; err: string } => {
  const dir = path.join(home, 'runs', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const outFile = path.join(dir, 'arm-gate-sweep.out.log');
  const errFile = path.join(dir, 'arm-gate-sweep.err.log');
  fs.writeFileSync(outFile, Array.isArray(out) ? logText(out) : out);
  if (err !== undefined) fs.writeFileSync(errFile, Array.isArray(err) ? logText(err) : err);
  return { out: outFile, err: errFile };
};

/** n verdict lines for one subject — one per recorded sweep pass. */
const keeps = (subject: string, verdict: string, n: number): string[] =>
  Array.from({ length: n }, () => `KEEP ${subject} ${verdict}`);

describe('parseArmGateLog', () => {
  it('parses every pinned verdict kind and drops everything else', () => {
    const parsed = parseArmGateLog(logText([
      'not a verdict line',
      'ARMED job-a.json',
      'WOULD_ARM job-b.json',
      'KEEP job-c.json unreadable',
      'KEEP job-d.json PENDING',
      'KEEP job-e.json UNKNOWN',
      'KEEP job-f.json capped',
      'KEEP job-g.json arm-failed',
      'DROP job-h.json malformed',
      'DROP job-i.json expired (leader review)',
      'DROP job-j.json state/head changed or already armed',
      'DROP job-k.json red: Merge Gate, Fast gate (typecheck + affected tests) (leader review)',
      // off-contract variants — counted invalid, never guessed:
      'DROP job-l.json red:',
      'DROP job-m.json bogus reason',
      'KEEP job-n.json SAFE',
      'KEEP job-o.json',
      'ARMED job-p.json extra',
      'WOULD_ARM',
      'DEFERRED job-q until 123',
      'SAFE',
      'RED: Merge Gate',
      'PENDING: Merge Gate',
      'UNKNOWN: check-runs',
      'DROP  spaced.json  malformed',
      '',
    ]));
    expect(parsed.records.map((r) => `${r.kind}:${r.subject}`)).toEqual([
      'armed:job-a.json', 'would-arm:job-b.json',
      'keep-unreadable:job-c.json', 'keep-pending:job-d.json', 'keep-unknown:job-e.json',
      'keep-capped:job-f.json', 'keep-arm-failed:job-g.json',
      'drop-malformed:job-h.json', 'drop-expired:job-i.json', 'drop-moved:job-j.json',
      'drop-red:job-k.json',
    ]);
    const red = parsed.records.find((r) => r.kind === 'drop-red')!;
    expect(red.detail).toBe('Merge Gate, Fast gate (typecheck + affected tests)');
    // Off-contract verdict-shaped lines are invalidRows; plain noise is stray.
    expect(parsed.invalidRows).toBe(6);
    expect(parsed.strayLines).toBe(7);
  });

  it('keeps the red detail bounded and scrubbed', () => {
    const token = `ghp_${'a'.repeat(36)}`;
    const parsed = parseArmGateLog(logText([
      `DROP job-x.json red: ${token}, Merge Gate (leader review)`,
    ]));
    expect(parsed.records).toHaveLength(1);
    expect(parsed.records[0]!.detail).not.toContain(token);
    expect(parsed.records[0]!.detail).toContain('Merge Gate');
  });
});

describe('parseArmGateErr', () => {
  it('counts traceback blocks once and treats the rest as stray', () => {
    const parsed = parseArmGateErr(logText([
      'python3: some warning',
      'Traceback (most recent call last):',
      '  File "/x/arm_gate.py", line 170, in <module>',
      '    sys.exit(main())',
      '  File "/x/arm_gate.py", line 160, in main',
      '    return a.fn(a)',
      'KeyError: \'repo\'',
      '',
      'Traceback (most recent call last):',
      '  File "/x/arm_gate.py", line 42, in gh',
      '    return subprocess.run(["gh", *args], capture_output=True, text=True, timeout=timeout)',
      'TimeoutError: timed out',
      '',
      'another stray line',
      'Traceback (most recent call last):',
      'IndentationError: unexpected indent',
    ]));
    expect(parsed.tracebacks).toBe(3);
    expect(parsed.strayLines).toBe(2);
  });

  it('returns zeros for an empty or noise-only err log', () => {
    expect(parseArmGateErr('')).toEqual({ tracebacks: 0, strayLines: 0 });
    expect(parseArmGateErr('noise\nmore noise\n')).toEqual({ tracebacks: 0, strayLines: 2 });
  });
});

describe('foldArmGateRecords + armGateEmissions', () => {
  it('emits drop cells at the distinct-subject bar and keeps context verdicts out', () => {
    const records = parseArmGateLog(logText([
      'ARMED job-a.json', 'ARMED job-b.json',
      'WOULD_ARM job-c.json',
      'KEEP job-d.json PENDING', 'KEEP job-d.json capped',
      'DROP job-e.json state/head changed or already armed',
      'DROP job-f.json red: Merge Gate (leader review)',
      'DROP job-g.json red: Fast gate (typecheck + affected tests) (leader review)',
      'DROP job-h.json red: Secret scan (diff) (leader review)',
      'DROP job-i.json expired (leader review)',
      'DROP job-j.json expired (leader review)',
      'DROP job-l.json expired (leader review)',
      'DROP job-k.json malformed',
    ])).records;
    const fold = foldArmGateRecords(records);
    const emissions = armGateEmissions(fold, 0, 0);
    // drop-red and drop-expired hit 3 subjects; malformed has 1 (< bar);
    // keep-pending/capped/moved/armed/would-arm never emit.
    expect(emissions.map((e) => e.kind)).toEqual(['drop-red', 'drop-expired']);
    expect(fold.context).toMatchObject({ armed: 2, wouldArm: 1, moved: 1, keepPending: 1, keepCapped: 1, subjects: 12 });
    expect(fold.records).toBe(13); // 13 verdict lines; job-d's two KEEP lines share one subject
  });

  it('keeps a drop cell quiet below the distinct-subject bar even with many verdicts', () => {
    // One record cannot re-drop, but distinct subjects below the bar stay quiet.
    const records = parseArmGateLog(logText([
      'DROP job-a.json red: Merge Gate (leader review)',
      'DROP job-b.json red: Merge Gate (leader review)',
      'DROP job-a.json expired (leader review)', // same subject re-deferred and expired
      'DROP job-a.json malformed',
    ])).records;
    const fold = foldArmGateRecords(records);
    const emissions = armGateEmissions(fold, 0, 0);
    expect(emissions).toEqual([]);
    expect(ARM_GATE_MIN_SUBJECTS).toBe(3);
  });

  it('emits a keep-failure cell when distinct records sit on its newest verdict', () => {
    const lines = [
      ...keeps('job-a.json', 'PENDING', 3),
      ...keeps('job-a.json', 'arm-failed', 2),
      ...keeps('job-b.json', 'UNKNOWN', 4),
      ...keeps('job-b.json', 'unreadable', 2),
      'DROP job-c.json expired (leader review)',
      'DROP job-c.json red: Merge Gate (leader review)',
      ...keeps('job-c.json', 'arm-failed', 3), // lastKind arm-failed again? no — see below
    ];
    // job-c's last verdict is arm-failed (re-deferred after the drops).
    const fold = foldArmGateRecords(parseArmGateLog(logText(lines)).records);
    const emissions = armGateEmissions(fold, 0, 0);
    const kinds = emissions.map((e) => e.kind);
    // job-a and job-c both end on arm-failed → stuck subjects = 2 → emit.
    expect(kinds).toContain('keep-arm-failed');
    // job-b ends on unreadable → only 1 stuck subject, 2 verdicts < persist bar → quiet.
    expect(kinds).not.toContain('keep-unreadable');
    expect(kinds).not.toContain('keep-unknown'); // job-b's newest is unreadable, not UNKNOWN
    const armFailed = emissions.find((e) => e.kind === 'keep-arm-failed')!;
    expect(armFailed.cell!.subjects.size).toBe(2); // job-a + job-c recorded arm-failed
    // Sorted by per-record tally desc: job-c's 3 arm-failed verdicts outrank job-a's 2.
    expect(armFailed.stuckSubjects).toEqual(['job-c.json', 'job-a.json']);
  });

  it('emits a keep-failure cell on single-record persistence alone', () => {
    const lines = keeps('job-lone.json', 'unreadable', ARM_GATE_PERSIST_VERDICTS);
    const fold = foldArmGateRecords(parseArmGateLog(logText(lines)).records);
    const emissions = armGateEmissions(fold, 0, 0);
    expect(emissions.map((e) => e.kind)).toEqual(['keep-unreadable']);
    expect(emissions[0]!.persistMax).toBe(ARM_GATE_PERSIST_VERDICTS);
    expect(emissions[0]!.stuckSubjects).toEqual(['job-lone.json']);
  });

  it('does not emit a keep cell when the record recovered or expired', () => {
    const lines = [
      ...keeps('job-a.json', 'arm-failed', 5),
      'ARMED job-a.json', // recovered: newest verdict is armed
      ...keeps('job-b.json', 'UNKNOWN', 5),
      'DROP job-b.json expired (leader review)', // expired: newest verdict is the drop
    ];
    const fold = foldArmGateRecords(parseArmGateLog(logText(lines)).records);
    const emissions = armGateEmissions(fold, 0, 0);
    expect(emissions).toEqual([]);
  });

  it('emits sweep-crash on recurring tracebacks even with an empty verdict tail', () => {
    const block = [
      'Traceback (most recent call last):',
      '  File "/x/arm_gate.py", line 170, in <module>',
      '    sys.exit(main())',
      'RuntimeError: boom',
      '',
    ];
    const errText = block.join('\n').repeat(ARM_GATE_CRASH_MIN);
    const fold = foldArmGateRecords([]);
    const emissions = armGateEmissions(fold, ARM_GATE_CRASH_MIN, 0);
    expect(emissions.map((e) => e.kind)).toEqual(['sweep-crash']);
    expect(parseArmGateErr(errText).tracebacks).toBe(ARM_GATE_CRASH_MIN);
    expect(armGateEmissions(fold, ARM_GATE_CRASH_MIN - 1, 0)).toEqual([]);
    expect(ARM_GATE_STUCK_SUBJECTS).toBe(2);
  });
});

describe('armGateBacklogItems', () => {
  it('turns recurring red drops into one item quoting records and context', async () => {
    const { out } = writeLogs([
      'DROP job-a.json red: Merge Gate, Fast gate (typecheck + affected tests) (leader review)',
      'DROP job-b.json red: Merge Gate (leader review)',
      'DROP job-c.json red: Secret scan (diff) (leader review)',
      'ARMED job-d.json',
      'KEEP job-e.json PENDING',
    ]);
    const items = await armGateBacklogItems({ repo: REPO, logPath: out });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.id).toMatch(/^arm-gate-drop-red-[0-9a-f]{16}$/);
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 3, repo: REPO, area: 'arm-gate' });
    expect(item.prompt).toContain('arm-gate-sweep.out.log');
    expect(item.prompt).toContain('arm-deferred');
    expect(item.prompt).toContain('3 distinct deferred record(s)');
    expect(item.prompt).toContain("'Merge Gate, Fast gate (typecheck + affected tests)'");
    expect(item.prompt).toContain('1 ARMED verdict(s)');
    expect(item.prompt).toContain('no-change');
  });

  it('emits keep-failure and crash items from their own journals', async () => {
    const { out, err } = writeLogs(
      [...keeps('job-a.json', 'arm-failed', 3), ...keeps('job-b.json', 'arm-failed', 3)],
      'Traceback (most recent call last):\n  File "/x", line 1\nRuntimeError: x\n',
    );
    const items = await armGateBacklogItems({ repo: REPO, logPath: out, errPath: err });
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toMatch(/^arm-gate-keep-arm-failed-[0-9a-f]{16}$/);
    expect(items[0]!.prompt).toContain('gh pr merge --auto');
    // Only one traceback — below the crash bar.
    expect(items.some((i) => i.id.includes('sweep-crash'))).toBe(false);
  });

  it('emits sweep-crash from err.log alone when out.log has no verdicts', async () => {
    const { out, err } = writeLogs('noise only\n', [
      'Traceback (most recent call last):', '  File "/x/arm_gate.py", line 1, in <module>', '    main()', 'KeyError: \'repo\'', '',
      'Traceback (most recent call last):', '  File "/x/arm_gate.py", line 2, in <module>', '    main()', 'KeyError: \'repo\'', '',
      'Traceback (most recent call last):', '  File "/x/arm_gate.py", line 3, in <module>', '    main()', 'KeyError: \'repo\'', '',
    ]);
    const items = await armGateBacklogItems({ repo: REPO, logPath: out, errPath: err });
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toMatch(/^arm-gate-sweep-crash-[0-9a-f]{16}$/);
    expect(items[0]!.prompt).toContain('3 traceback block(s)');
    expect(items[0]!.prompt).toContain('arm-gate-sweep.err.log');
  });

  it('keeps every cell quiet below its bar', async () => {
    const { out } = writeLogs([
      'DROP job-a.json red: Merge Gate (leader review)',
      'DROP job-b.json red: Merge Gate (leader review)',
      ...keeps('job-c.json', 'arm-failed', 2),
      ...keeps('job-d.json', 'UNKNOWN', 2),
      'ARMED job-e.json',
      'KEEP job-f.json PENDING',
    ]);
    expect(await armGateBacklogItems({ repo: REPO, logPath: out })).toEqual([]);
  });

  it('emits only for the fleet repository', async () => {
    const { out } = writeLogs([
      'DROP job-a.json red: Merge Gate (leader review)',
      'DROP job-b.json red: Merge Gate (leader review)',
      'DROP job-c.json red: Merge Gate (leader review)',
    ]);
    expect(await armGateBacklogItems({ repo: 'ashlrai/lexicon', logPath: out })).toEqual([]);
    expect(await armGateBacklogItems({ repo: '', logPath: out })).toEqual([]);
    const items = await armGateBacklogItems({ repo: 'AshlrAI/Phantom', logPath: out });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ repo: 'AshlrAI/Phantom' });
  });

  it('yields nothing for missing journals and pure noise', async () => {
    expect(await armGateBacklogItems({ repo: REPO, logPath: path.join(home, 'no-such.log'), errPath: path.join(home, 'no-err.log') })).toEqual([]);
    const { out } = writeLogs('garbage\nnot a verdict\nARMED-ish line\n');
    expect(await armGateBacklogItems({ repo: REPO, logPath: out })).toEqual([]);
  });

  it('derives stable ids so a refresh re-adds nothing', async () => {
    const lines = [
      'DROP job-a.json red: Merge Gate (leader review)',
      'DROP job-b.json red: Merge Gate (leader review)',
      'DROP job-c.json red: Merge Gate (leader review)',
    ];
    const { out } = writeLogs(lines);
    const first = await armGateBacklogItems({ repo: REPO, logPath: out });
    const second = await armGateBacklogItems({ repo: REPO, logPath: out });
    expect(first).toHaveLength(1);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
  });

  it('reads the default journals under the runs dir logs/', async () => {
    process.env.ASHLR_RUNS_DIR = path.join(home, 'runs');
    writeLogs([
      'DROP job-a.json expired (leader review)',
      'DROP job-b.json expired (leader review)',
      'DROP job-c.json expired (leader review)',
    ]);
    const items = await armGateBacklogItems({ repo: REPO });
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toMatch(/^arm-gate-drop-expired-/);
  });

  it('honours the item limit in emission order', async () => {
    const lines = [
      'Traceback marker is in err, not here',
      'DROP job-a.json red: Merge Gate (leader review)',
      'DROP job-b.json red: Merge Gate (leader review)',
      'DROP job-c.json red: Merge Gate (leader review)',
      'DROP job-d.json expired (leader review)',
      'DROP job-e.json expired (leader review)',
      'DROP job-f.json expired (leader review)',
      'DROP job-g.json malformed',
      'DROP job-h.json malformed',
      'DROP job-i.json malformed',
      ...keeps('job-j.json', 'arm-failed', 3),
      ...keeps('job-k.json', 'arm-failed', 3),
      ...keeps('job-l.json', 'unreadable', ARM_GATE_PERSIST_VERDICTS),
    ];
    const { out, err } = writeLogs(lines, [
      'Traceback (most recent call last):', '  File "/x", line 1', '    main()', 'RuntimeError: x', '',
      'Traceback (most recent call last):', '  File "/x", line 2', '    main()', 'RuntimeError: y', '',
      'Traceback (most recent call last):', '  File "/x", line 3', '    main()', 'RuntimeError: z', '',
    ]);
    const all = await armGateBacklogItems({ repo: REPO, logPath: out, errPath: err });
    // sweep-crash, drop-red, drop-expired, keep-arm-failed, keep-unreadable, drop-malformed = 6
    expect(all.map((i) => i.id.split('-').slice(0, 3).join('-'))).toEqual([
      'arm-gate-sweep', 'arm-gate-drop', 'arm-gate-drop', 'arm-gate-keep', 'arm-gate-keep', 'arm-gate-drop',
    ]);
    const one = await armGateBacklogItems({ repo: REPO, logPath: out, errPath: err, limit: 1 });
    expect(one).toHaveLength(1);
    expect(one[0]!.id).toBe(all[0]!.id);
  });

  it('appends arm-gate items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    try {
      process.env.ASHLR_RUNS_DIR = path.join(home, 'runs');
      writeLogs([
        'DROP job-a.json red: Merge Gate (leader review)',
        'DROP job-b.json red: Merge Gate (leader review)',
        'DROP job-c.json red: Merge Gate (leader review)',
      ]);
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog(REPO, { gh: greenGh });
      const gate = first.items.filter((i) => i.id.startsWith('arm-gate-'));
      expect(gate.length).toBeGreaterThan(0);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(gate)).toBe(gate.length);
      const second = await discoverBacklog(REPO, { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('arm-gate-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('arm-gate-'))).toHaveLength(gate.length);
    } finally {
      vi.useRealTimers();
    }
  });
});
