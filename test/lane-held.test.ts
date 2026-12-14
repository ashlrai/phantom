import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { computeLanesHeld, lanesHeldLines, laneHeldReason, LANES_HELD_SCHEMA } from '../src/core/fleet/lane-held.js';
import { readDispatchEventsLogWindow } from '../src/core/fleet/dispatch-events-read.js';
import { cmdLanes } from '../src/cli/lanes.js';

const NOW = new Date(2026, 10, 20, 6, 0, 0).getTime();
/** Event line `min` minutes before NOW, in the log's local-time format. */
function at(min: number, body: string): string {
  const d = new Date(NOW - min * 60_000);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())} ${body}`;
}
const launch = (min: number, id: string, lane = 'zai'): string => at(min, `LAUNCH ${id} phantom ${lane} mid`);
const held = (min: number, id: string): string => at(min, `LAUNCH_DEFERRED ${id} HELD (requeued, backoff 1800s)`);
const run = (lines: string[]) => computeLanesHeld(lines.join('\n'), NOW);

describe('computeLanesHeld', () => {
  it('3 held and 0 finishes is self-held', () => {
    const r = run([launch(50, 'A'), held(48, 'A'), launch(40, 'B'), held(38, 'B'), launch(20, 'C'), held(18, 'C')]);
    expect(r.schema).toBe(LANES_HELD_SCHEMA);
    expect(r.readOnly).toBe(true);
    expect(r.selfHeld).toEqual(['zai']);
    expect(r.lanes).toEqual([{ lane: 'zai', held: 3, finishes: 0, selfHeld: true, reason: 'lane zai holds every launch (3 in 60 min)' }]);
  });
  it('3 held and 1 finish is not self-held', () => {
    const r = run([launch(50, 'A'), held(48, 'A'), launch(40, 'B'), held(38, 'B'), launch(30, 'D'), at(25, 'PUBLISHED D https://x/pr/1'), launch(20, 'C'), held(18, 'C')]);
    expect(r.selfHeld).toEqual([]);
    expect(r.lanes[0]).toMatchObject({ lane: 'zai', held: 3, finishes: 1, selfHeld: false, reason: null });
  });
  it('an empty finish also counts as the lane running', () => {
    const r = run([launch(50, 'A'), held(48, 'A'), launch(40, 'B'), held(38, 'B'), launch(30, 'D'), at(25, 'EMPTY_DONE D'), launch(20, 'C'), held(18, 'C')]);
    expect(r.selfHeld).toEqual([]);
  });
  it('ignores events older than 60 min but still resolves their lane', () => {
    const r = run([launch(200, 'A'), held(61, 'A'), launch(90, 'B'), held(75, 'B'), launch(70, 'C'), held(10, 'C'), held(9, 'B'), held(8, 'A')]);
    expect(r.lanes).toEqual([expect.objectContaining({ held: 3, selfHeld: true })]);
    const old = run([launch(100, 'A'), held(90, 'A'), launch(95, 'B'), held(80, 'B'), launch(90, 'C'), held(70, 'C')]);
    expect(old.lanes).toEqual([]);
    expect(old.selfHeld).toEqual([]);
  });
  it('a finish older than the window does not clear a lane', () => {
    const r = run([launch(200, 'D'), at(120, 'PUBLISHED D https://x/pr/1'), launch(50, 'A'), held(48, 'A'), held(30, 'A'), held(10, 'A')]);
    expect(r.selfHeld).toEqual(['zai']);
  });
  it('skips malformed lines and counts them', () => {
    const r = run([launch(50, 'A'), held(48, 'A'), 'garbage with no timestamp', at(40, 'LAUNCH only-two parts'), at(39, 'LAUNCH_DEFERRED'),
      '2026-13-45 99:99:99 LAUNCH_DEFERRED A HELD', launch(30, 'B'), held(29, 'B'), launch(20, 'C'), held(19, 'C')]);
    expect(r.malformedLines).toBe(3);
    expect(r.lanes[0]).toMatchObject({ held: 3, selfHeld: true });
  });
  it('keeps lanes apart and ignores non-HELD deferrals', () => {
    const r = run([launch(50, 'A'), held(49, 'A'), launch(48, 'B'), held(47, 'B'), launch(46, 'C', 'claude'), held(45, 'C'),
      launch(44, 'E'), at(43, 'LAUNCH_DEFERRED E PAUSED (requeued)')]);
    expect(r.selfHeld).toEqual([]);
    expect(r.lanes.map(l => [l.lane, l.held])).toEqual([['zai', 2], ['claude', 1]]);
  });
  it('an unreadable log is unavailable, not clear', () => {
    const r = computeLanesHeld(null, NOW);
    expect(r).toMatchObject({ source: 'unavailable', lanes: [], selfHeld: [] });
    expect(lanesHeldLines(r)[0]).toMatch(/unreadable/);
  });
  it('plain words', () => {
    expect(laneHeldReason('zai', 6)).toBe('lane zai holds every launch (6 in 60 min)');
    expect(lanesHeldLines(run([]))).toEqual(['No lane has had a held launch in the last 60 min.']);
  });

  it('discloses a truncated event-log tail on the report and in plain words', () => {
    // The bounded read keeps only the newest bytes; a launch older than the
    // retained tail cannot be matched to its lane, so held/finish counts may
    // undercount. The report carries the cut and the lines name it.
    const whole = run([launch(50, 'A'), held(48, 'A'), launch(40, 'B'), held(38, 'B'), launch(20, 'C'), held(18, 'C')]);
    expect(whole.logTruncated).toBe(false);
    expect(lanesHeldLines(whole).some(l => l.includes('may undercount'))).toBe(false);
    const cut = computeLanesHeld([launch(50, 'A'), held(48, 'A'), launch(40, 'B'), held(38, 'B'), launch(20, 'C'), held(18, 'C')].join('\n'), NOW, true);
    expect(cut.logTruncated).toBe(true);
    expect(cut.selfHeld).toEqual(['zai']);
    expect(lanesHeldLines(cut).at(-1)).toMatch(/may undercount/);
    // The unavailable verdict keeps the flag too — a cut tail is still a read.
    expect(computeLanesHeld(null, NOW, true).logTruncated).toBe(true);
  });
});

describe('readDispatchEventsLogWindow', () => {
  it('returns the tail text and marks the cut when the log exceeds the bound', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dispatch-events-'));
    try {
      // Three ~80-byte event lines; a 120-byte bound keeps only the newest
      // complete line(s) and reports the cut.
      const lines = [
        '2026-11-20 05:00:00 LAUNCH RQ-AAA phantom zai mid',
        '2026-11-20 05:30:00 LAUNCH_DEFERRED RQ-AAA HELD (requeued)',
        '2026-11-20 05:50:00 PUBLISHED RQ-AAA https://x/pr/1',
      ];
      await writeFile(join(dir, 'dispatch-events.log'), lines.join('\n') + '\n');
      const whole = await readDispatchEventsLogWindow(dir);
      expect(whole.truncated).toBe(false);
      expect(whole.text).toContain('LAUNCH RQ-AAA');
      const cut = await readDispatchEventsLogWindow(dir, 120);
      expect(cut.truncated).toBe(true);
      expect(cut.text).not.toBeNull();
      expect(cut.text).not.toContain('LAUNCH RQ-AAA');
      // A missing log is absent evidence, not a truncation.
      const missing = await readDispatchEventsLogWindow(join(dir, 'nope'));
      expect(missing).toEqual({ text: null, truncated: false });
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});

describe('phm lanes held', () => {
  it('rejects bad flags', async () => {
    const err = console.error; console.error = () => undefined;
    try { expect(await cmdLanes(['held', '--bogus'])).toBe(2); } finally { console.error = err; }
  });

  it('reads the dispatch-events log under the resolved runs dir, not just the home default', async () => {
    // Regression: `held` called readDispatchEventsLog() with no runs dir, so a
    // relocated runs root (deps.runsDir or ASHLR_RUNS_DIR) reported the log
    // unreadable while every sibling verb read it. The log's timestamps are
    // host-local, so stamp them a few minutes back from the real clock.
    const dir = await mkdtemp(join(tmpdir(), 'lanes-held-'));
    const stamp = (min: number): string => {
      const d = new Date(Date.now() - min * 60_000);
      const p = (n: number): string => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
    };
    try {
      // dispatchd's ev() journal is the runs-ROOT dispatch-events.log; the
      // queue/ namesake is the planner stream and is never read here.
      await writeFile(join(dir, 'dispatch-events.log'), [
        `${stamp(9)} LAUNCH RQ-HLD1A1102X8 phantom heldlane mid`,
        `${stamp(8)} LAUNCH_DEFERRED RQ-HLD1A1102X8 HELD (requeued, backoff 1800s)`,
        `${stamp(7)} LAUNCH RQ-HLD2A1102X8 phantom heldlane mid`,
        `${stamp(6)} LAUNCH_DEFERRED RQ-HLD2A1102X8 HELD (requeued, backoff 1800s)`,
        `${stamp(5)} LAUNCH RQ-HLD3A1102X8 phantom heldlane mid`,
        `${stamp(4)} LAUNCH_DEFERRED RQ-HLD3A1102X8 HELD (requeued, backoff 1800s)`,
      ].join('\n'));
      const lines: string[] = [];
      const out = console.log; console.log = (line?: unknown) => { lines.push(String(line)); };
      try { expect(await cmdLanes(['held'], { runsDir: dir })).toBe(0); }
      finally { console.log = out; }
      expect(lines.join('\n')).toContain('heldlane: lane heldlane holds every launch (3 in 60 min); skipped until a launch there finishes');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('discloses the event-log tail cut under --json and in text', async () => {
    // A dispatch-events.log larger than the injected tail bound keeps only
    // the newest bytes; the held report must say the join may be severed
    // rather than read the retained tail as whole history.
    const dir = await mkdtemp(join(tmpdir(), 'lanes-held-tail-'));
    const stamp = (min: number): string => {
      const d = new Date(Date.now() - min * 60_000);
      const p = (n: number): string => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
    };
    try {
      // Enough event lines that a 160-byte tail cannot hold them all; the
      // oldest LAUNCH lines fall out, severing their lane join.
      const rows = [
        `${stamp(9)} LAUNCH RQ-TAIL111111A phantom heldlane mid`,
        `${stamp(8)} LAUNCH_DEFERRED RQ-TAIL111111A HELD (requeued, backoff 1800s)`,
        `${stamp(7)} LAUNCH RQ-TAIL222222A phantom heldlane mid`,
        `${stamp(6)} LAUNCH_DEFERRED RQ-TAIL222222A HELD (requeued, backoff 1800s)`,
        `${stamp(5)} LAUNCH RQ-TAIL333333A phantom heldlane mid`,
        `${stamp(4)} LAUNCH_DEFERRED RQ-TAIL333333A HELD (requeued, backoff 1800s)`,
        `${stamp(3)} PUBLISHED RQ-TAIL999999Z https://x/pr/9`,
      ];
      await writeFile(join(dir, 'dispatch-events.log'), rows.join('\n') + '\n');
      const jsonLines: string[] = [];
      const out = console.log; console.log = (line?: unknown) => { jsonLines.push(String(line)); };
      try { expect(await cmdLanes(['held', '--json'], { runsDir: dir, dispatchEventsTailBytes: 160 })).toBe(0); }
      finally { console.log = out; }
      const report = JSON.parse(jsonLines.join('\n')) as { logTruncated?: boolean };
      expect(report.logTruncated).toBe(true);
      const textLines: string[] = [];
      console.log = (line?: unknown) => { textLines.push(String(line)); };
      try { expect(await cmdLanes(['held'], { runsDir: dir, dispatchEventsTailBytes: 160 })).toBe(0); }
      finally { console.log = out; }
      expect(textLines.join('\n')).toContain('may undercount');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
