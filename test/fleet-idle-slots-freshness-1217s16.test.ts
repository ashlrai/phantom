import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetIdleSlots } from '../src/cli/fleet-idle-slots.js';

const now = new Date(2026, 10, 3, 12).getTime();
const tick = (time: string, run: object = { work: 1 }) =>
  `2026-11-03 ${time} tick run=${JSON.stringify(run)} q=1 launched=0 reap=0 pause=False`;
const dirs: string[] = [];
async function fixture(lines: string[]) {
  const dir = await mkdtemp(join(tmpdir(), 'idle-slots-fresh-'));
  dirs.push(dir);
  await mkdir(join(dir, 'queue'));
  await writeFile(join(dir, 'dispatchd.log'), lines.join('\n'));
  await writeFile(join(dir, 'queue', 'slots.json'), JSON.stringify({ work: { target: 4 }, last_change_by: 'x' }));
  return dir;
}
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(dirs.splice(0).map(d => rm(d, { recursive: true, force: true }))); });

/** Spy on both console channels; each cmd call writes at most one stdout line. */
function capture() {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});
  return {
    log, err,
    json: (index = -1) => JSON.parse(log.mock.calls.at(index)![0] as string),
    text: (index = -1) => log.mock.calls.at(index)![0] as string,
  };
}

describe('fleet idle-slots --max-age-seconds', () => {
  it('accepts fresh tick evidence and reports the newest tick and its age', async () => {
    const runsDir = await fixture([tick('11:58:00'), tick('11:59:30', { work: 2 })]);
    const c = capture();
    expect(await cmdFleetIdleSlots(['--json', '--max-age-seconds', '120'], { runsDir, now })).toBe(0);
    const r = c.json();
    expect(r).toMatchObject({ schema: 'fleet.idle-slots.v1', maxAgeSeconds: 120, latestTickFresh: true });
    expect(r.latestTickAt).toBe(new Date(2026, 10, 3, 11, 59, 30).toISOString());
    expect(r.latestTickAgeSeconds).toBe(30);
    expect(r.ticks).toBe(2);
  });
  it('accepts evidence exactly at the age budget', async () => {
    const runsDir = await fixture([tick('11:55:00')]);
    const c = capture();
    // The = spelling takes the same flag; the boundary itself is acceptable.
    expect(await cmdFleetIdleSlots(['--json', '--max-age-seconds=300'], { runsDir, now })).toBe(0);
    const r = c.json();
    expect(r.latestTickAgeSeconds).toBe(300);
    expect(r.latestTickFresh).toBe(true);
  });
  it('fails closed on a stale tick while still printing the JSON report and a text explanation', async () => {
    const runsDir = await fixture([tick('11:00:00'), tick('11:30:00')]);
    const c = capture();
    expect(await cmdFleetIdleSlots(['--json', '--max-age-seconds', '300'], { runsDir, now })).toBe(2);
    const r = c.json();
    expect(r.latestTickAt).toBe(new Date(2026, 10, 3, 11, 30).toISOString());
    expect(r.latestTickAgeSeconds).toBe(1800);
    expect(r.latestTickFresh).toBe(false);
    expect(r.ticks).toBe(2); // the aggregation report is still printed in full
    c.log.mockClear();
    expect(await cmdFleetIdleSlots(['--max-age-seconds', '300'], { runsDir, now })).toBe(2);
    expect(c.text()).toContain('Freshness unmet');
    expect(c.text()).toContain('1800s old');
    expect(c.text()).toContain('not current dispatcher evidence');
  });
  it('treats a log with no valid tick as unknown freshness — never age zero', async () => {
    const runsDir = await fixture([
      'dispatchd noise, not a tick line',
      '2026-02-30 11:59:30 tick run={"work":1} q=1 launched=0', // impossible date: localTimestamp is NaN
      '2026-11-03 11:59:30 tick run={bad} q=1 launched=0',     // malformed run JSON
      '2026-11-03 11:59:40 not a tick run={"work":1} q=1 launched=0',
    ]);
    const c = capture();
    expect(await cmdFleetIdleSlots(['--json', '--max-age-seconds', '60'], { runsDir, now })).toBe(2);
    const r = c.json();
    expect(r.latestTickAt).toBeNull();
    expect(r.latestTickAgeSeconds).toBeNull();
    expect(r.latestTickFresh).toBe(false);
    expect(r.maxAgeSeconds).toBe(60);
    c.log.mockClear();
    expect(await cmdFleetIdleSlots(['--max-age-seconds', '60'], { runsDir, now })).toBe(2);
    expect(c.text()).toContain('no valid dispatcher tick');
  });
  it('does not let future-only ticks prove freshness', async () => {
    const runsDir = await fixture([tick('12:30:00'), tick('13:00:00')]);
    const c = capture();
    expect(await cmdFleetIdleSlots(['--json', '--max-age-seconds', '120'], { runsDir, now })).toBe(2);
    const r = c.json();
    expect(r.ticks).toBe(0);
    expect(r.latestTickAt).toBeNull();
    expect(r.latestTickAgeSeconds).toBeNull();
    expect(r.latestTickFresh).toBe(false);
    // Without the budget the same log still exits 0: future ticks are simply
    // outside the aggregation window and freshness stays honestly unknown.
    c.log.mockClear();
    expect(await cmdFleetIdleSlots(['--json'], { runsDir, now })).toBe(0);
    const plain = c.json();
    expect(plain.latestTickAt).toBeNull();
    expect(plain.latestTickAgeSeconds).toBeNull();
    expect(plain.maxAgeSeconds).toBeNull();
    expect(plain.latestTickFresh).toBeNull();
  });
  it('judges freshness on the newest tick even outside the hours window', async () => {
    const runsDir = await fixture([tick('09:00:00')]); // 3h old: outside the default 2h window
    const c = capture();
    expect(await cmdFleetIdleSlots(['--json', '--max-age-seconds', '600'], { runsDir, now })).toBe(2);
    const r = c.json();
    expect(r.ticks).toBe(0);
    expect(r.latestTickAt).toBe(new Date(2026, 10, 3, 9, 0).toISOString());
    expect(r.latestTickAgeSeconds).toBe(10800);
    expect(r.latestTickFresh).toBe(false);
  });
  it('accepts a zero budget only for a tick exactly at the clock', async () => {
    const runsDir = await fixture([tick('12:00:00')]);
    const c = capture();
    expect(await cmdFleetIdleSlots(['--json', '--max-age-seconds', '0'], { runsDir, now })).toBe(0);
    const r = c.json();
    expect(r.latestTickAgeSeconds).toBe(0);
    expect(r.latestTickFresh).toBe(true);
  });
  it('does not let file mtime certify freshness — only parsed tick records count', async () => {
    const runsDir = await fixture([tick('11:00:00')]);
    const fresh = new Date(now);
    await utimes(join(runsDir, 'dispatchd.log'), fresh, fresh);
    const c = capture();
    expect(await cmdFleetIdleSlots(['--json', '--max-age-seconds', '300'], { runsDir, now })).toBe(2);
    const r = c.json();
    expect(r.latestTickAgeSeconds).toBe(3600);
    expect(r.latestTickFresh).toBe(false);
  });
  it('accepts both flag spellings and rejects duplicate, missing, overflow and malformed values before reading', async () => {
    const runsDir = await fixture([tick('11:59:00')]);
    const c = capture();
    expect(await cmdFleetIdleSlots(['--max-age-seconds', '60'], { runsDir, now })).toBe(0);
    expect(c.text()).toContain('within the 60s budget');
    expect(c.text()).toContain('does not prove a task started');
    c.log.mockClear();
    expect(await cmdFleetIdleSlots(['--json', '--max-age-seconds=60'], { runsDir, now })).toBe(0);
    expect(c.json().latestTickFresh).toBe(true);
    // Every refusal below answers the usage envelope, not the dispatchd.log
    // failure a missing runs root would produce — proof parsing precedes reads.
    const missing = join(runsDir, 'absent');
    const overflow = '9'.repeat(400); // regex-valid digits that overflow to Infinity
    for (const bad of [
      ['--max-age-seconds'], ['--max-age-seconds', 'x'], ['--max-age-seconds', '-1'],
      ['--max-age-seconds', '1e999'], ['--max-age-seconds', overflow], ['--max-age-seconds='],
      ['--max-age-seconds==60'], ['--max-age-seconds', '60', '--max-age-seconds=30'],
      ['--max-age-seconds', '--json'], ['--max-age-seconds', '60', '--max-age-seconds', '30'],
    ]) {
      c.log.mockClear();
      expect(await cmdFleetIdleSlots([...bad, '--json'], { runsDir: missing, now })).toBe(2);
      expect(c.json().error).toContain('Usage: phm fleet idle-slots');
    }
  });
  it('leaves default behavior unchanged when the flag is omitted', async () => {
    const runsDir = await fixture([tick('11:59:00')]);
    const c = capture();
    expect(await cmdFleetIdleSlots(['--json'], { runsDir, now })).toBe(0);
    const r = c.json();
    expect(r).toMatchObject({
      schema: 'fleet.idle-slots.v1', hours: 2, ticks: 1,
      maxAgeSeconds: null, latestTickFresh: null,
    });
    expect(r.latestTickAt).toBe(new Date(2026, 10, 3, 11, 59).toISOString());
    expect(r.latestTickAgeSeconds).toBe(60);
    c.log.mockClear();
    expect(await cmdFleetIdleSlots([], { runsDir, now })).toBe(0);
    expect(c.text()).toContain('Idle slots over the last 2 hours (1 ticks):');
    expect(c.text()).not.toContain('Freshness');
  });
});
