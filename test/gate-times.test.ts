import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  GATE_TIMES_SYNC_SCHEMA,
  planGateTimes,
  recordedGatePrs,
  syncGateTimes,
} from '../src/core/drive/gate-times.js';
import { parseGateTimesText } from '../src/core/improve/merge-bisect-backlog.js';

let dir: string;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gate-times-')));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const NOW = Date.parse('2026-11-23T12:00:00Z');
const iso = (ms: number): string => new Date(ms).toISOString();
const MIN = 60_000;

const ev = (repo: string, pr: number, type: string, atMs: number | null, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ repo, pr, type, ...(atMs === null ? {} : { at: iso(atMs) }), ...extra });

const write = (name: string, lines: readonly string[]): string => {
  const p = path.join(dir, name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, `${lines.join('\n')}\n`);
  return p;
};

describe('planGateTimes', () => {
  it('pairs a hub PR\'s queued → checks_passed span into one candidate', () => {
    const queued = NOW - 10 * MIN;
    const passed = NOW - 4 * MIN;
    const plan = planGateTimes([
      ev('ashlrai/phantom', 42, 'queued', queued),
      ev('ashlrai/phantom', 42, 'checks_passed', passed),
      ev('ashlrai/phantom', 42, 'merged', NOW - MIN),
    ].join('\n'), NOW);
    expect(plan.candidates).toEqual([{ pr: 42, queuedMs: queued, checksPassedMs: passed, seconds: 360 }]);
    expect(plan.unpairedPrs).toBe(0);
    expect(plan.eventsRows).toBe(3);
    expect(plan.invalidEventRows).toBe(0);
  });

  it('accepts the pre-rename hub label and ignores other approved repos', () => {
    const plan = planGateTimes([
      ev('ashlrai/ashlr-hub', 7, 'queued', NOW - 5 * MIN),
      ev('ashlrai/ashlr-hub', 7, 'checks_passed', NOW - 4 * MIN),
      ev('ashlrai/lexicon', 7, 'queued', NOW - 5 * MIN),
      ev('ashlrai/lexicon', 7, 'checks_passed', NOW - 4 * MIN),
      ev('ashlrai/phantom-secrets', 9, 'queued', NOW - 5 * MIN),
      ev('ashlrai/phantom-secrets', 9, 'checks_passed', NOW - 4 * MIN),
    ].join('\n'), NOW);
    expect(plan.candidates.map((c) => c.pr)).toEqual([7]);
    expect(plan.eventsRows).toBe(6);
  });

  it('pairs boundaries across the rename: both hub labels share one PR namespace', () => {
    const plan = planGateTimes([
      ev('ashlrai/phantom', 77, 'queued', NOW - 10 * MIN),
      ev('ashlrai/ashlr-hub', 77, 'checks_passed', NOW - 4 * MIN),
    ].join('\n'), NOW);
    expect(plan.candidates).toHaveLength(1);
    expect(plan.candidates[0]).toMatchObject({ pr: 77, seconds: 360 });
  });

  it('produces no candidate without both boundaries, or when checks passed before queueing', () => {
    const plan = planGateTimes([
      ev('ashlrai/phantom', 1, 'queued', NOW - 5 * MIN),
      ev('ashlrai/phantom', 2, 'checks_passed', NOW - 4 * MIN),
      ev('ashlrai/phantom', 3, 'checks_passed', NOW - 6 * MIN),
      ev('ashlrai/phantom', 3, 'queued', NOW - 5 * MIN),
    ].join('\n'), NOW);
    expect(plan.candidates).toEqual([]);
    expect(plan.unpairedPrs).toBe(3);
  });

  it('keeps the first recorded boundary when duplicate rows exist', () => {
    const first = NOW - 10 * MIN;
    const replay = NOW - 9 * MIN;
    const plan = planGateTimes([
      ev('ashlrai/phantom', 5, 'queued', first),
      ev('ashlrai/phantom', 5, 'queued', replay),
      ev('ashlrai/phantom', 5, 'checks_passed', NOW - MIN),
    ].join('\n'), NOW);
    expect(plan.candidates).toHaveLength(1);
    expect(plan.candidates[0]!.queuedMs).toBe(first);
    expect(plan.candidates[0]!.seconds).toBe((NOW - MIN - first) / 1000);
  });

  it('ignores events stamped after now and untimed state rows', () => {
    const plan = planGateTimes([
      ev('ashlrai/phantom', 8, 'queued', NOW + MIN),
      ev('ashlrai/phantom', 8, 'checks_passed', NOW - MIN),
      ev('ashlrai/phantom', 9, 'auto_merge_enabled', null),
      ev('ashlrai/phantom', 10, 'merged', null),
      ev('ashlrai/phantom', 11, 'queued', NOW - 2 * MIN),
      ev('ashlrai/phantom', 11, 'checks_passed', NOW - MIN),
    ].join('\n'), NOW);
    expect(plan.candidates.map((c) => c.pr)).toEqual([11]);
    expect(plan.eventsRows).toBe(6);
  });

  it('counts malformed lines without folding them', () => {
    const plan = planGateTimes([
      'not json',
      JSON.stringify({ repo: 'ashlrai/phantom', pr: 1, type: 'queued' }),
      JSON.stringify({ repo: 'ashlrai/phantom', pr: 'x', type: 'queued', at: iso(NOW) }),
      JSON.stringify({ repo: 'ashlrai/phantom', pr: 2, type: 'bogus', at: iso(NOW) }),
      JSON.stringify({ repo: 'ashlrai/phantom', pr: 3, type: 'blocked', at: iso(NOW) }),
      ev('ashlrai/phantom', 4, 'queued', NOW - MIN),
    ].join('\n'), NOW);
    expect(plan.eventsRows).toBe(1);
    expect(plan.invalidEventRows).toBe(5);
    expect(plan.candidates).toEqual([]);
    expect(plan.unpairedPrs).toBe(1);
  });
});

describe('recordedGatePrs', () => {
  it('collects recorded PR numbers and ignores non-rows', () => {
    const prs = recordedGatePrs([
      JSON.stringify({ et: '2026-11-23 07:00:00 EST', pr: 42, seconds: 360 }),
      'garbage',
      JSON.stringify({ pr: 'x' }),
      JSON.stringify({ et: 'x', pr: -1, seconds: 1 }),
      JSON.stringify({ pr: 0 }),
    ].join('\n'));
    expect([...prs].sort()).toEqual([0, 42]);
  });
});

describe('syncGateTimes', () => {
  const events = (rows: readonly string[]): string => write('metrics/merge-events.jsonl', rows);

  it('reports an empty ok result when the events journal is missing', async () => {
    const result = await syncGateTimes({ eventsPath: path.join(dir, 'metrics', 'merge-events.jsonl'), now: NOW });
    expect(result).toMatchObject({
      schema: GATE_TIMES_SYNC_SCHEMA, ok: true, applied: true,
      events: 'missing', gateTimes: 'missing', appended: 0, wouldAppend: 0,
    });
    expect(fs.existsSync(path.join(dir, 'metrics', 'gate-times.jsonl'))).toBe(false);
  });

  it('appends one contract row per unrecorded hub gate beside the events ledger', async () => {
    const queued = NOW - 10 * MIN;
    const passed = NOW - 4 * MIN;
    const eventsPath = events([
      ev('ashlrai/phantom', 42, 'queued', queued),
      ev('ashlrai/phantom', 42, 'checks_passed', passed),
      ev('ashlrai/locus', 42, 'queued', queued),
      ev('ashlrai/locus', 42, 'checks_passed', passed),
    ]);
    const result = await syncGateTimes({ eventsPath, now: NOW });
    expect(result).toMatchObject({ ok: true, events: 'read', gateTimes: 'missing', candidates: 1, appended: 1, wouldAppend: 1 });
    const gatePath = path.join(dir, 'metrics', 'gate-times.jsonl');
    const parsed = parseGateTimesText(fs.readFileSync(gatePath, 'utf8'));
    expect(parsed.invalidRows).toBe(0);
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.rows[0]).toMatchObject({ pr: 42, seconds: 360 });
    expect(parsed.rows[0]!.atMs).toBe(passed);
  });

  it('is idempotent: a second fold records nothing new', async () => {
    const eventsPath = events([
      ev('ashlrai/phantom', 42, 'queued', NOW - 10 * MIN),
      ev('ashlrai/phantom', 42, 'checks_passed', NOW - 4 * MIN),
    ]);
    await syncGateTimes({ eventsPath, now: NOW });
    const second = await syncGateTimes({ eventsPath, now: NOW });
    expect(second).toMatchObject({ ok: true, candidates: 1, alreadyRecorded: 1, appended: 0, wouldAppend: 0 });
    const lines = fs.readFileSync(path.join(dir, 'metrics', 'gate-times.jsonl'), 'utf8').trim().split('\n');
    expect(lines).toHaveLength(1);
  });

  it('skips PRs the journal already records and honors a custom gate-times path', async () => {
    const eventsPath = events([
      ev('ashlrai/phantom', 1, 'queued', NOW - 10 * MIN),
      ev('ashlrai/phantom', 1, 'checks_passed', NOW - 5 * MIN),
      ev('ashlrai/phantom', 2, 'queued', NOW - 8 * MIN),
      ev('ashlrai/phantom', 2, 'checks_passed', NOW - 4 * MIN),
    ]);
    const custom = write('elsewhere/gates.jsonl', [
      JSON.stringify({ et: '2026-11-23 06:00:00 EST', pr: 1, seconds: 60 }),
    ]);
    const result = await syncGateTimes({ eventsPath, gateTimesPath: custom, now: NOW });
    expect(result).toMatchObject({ ok: true, candidates: 2, alreadyRecorded: 1, appended: 1 });
    const parsed = parseGateTimesText(fs.readFileSync(custom, 'utf8'));
    expect(parsed.rows.map((r) => r.pr)).toEqual([1, 2]);
  });

  it('previews without writing under apply:false', async () => {
    const eventsPath = events([
      ev('ashlrai/phantom', 42, 'queued', NOW - 10 * MIN),
      ev('ashlrai/phantom', 42, 'checks_passed', NOW - 4 * MIN),
    ]);
    const result = await syncGateTimes({ eventsPath, now: NOW, apply: false });
    expect(result).toMatchObject({ ok: true, applied: false, candidates: 1, appended: 0, wouldAppend: 1 });
    expect(fs.existsSync(path.join(dir, 'metrics', 'gate-times.jsonl'))).toBe(false);
  });

  it('refuses to append when the gate-times journal cannot be read honestly', async () => {
    const eventsPath = events([
      ev('ashlrai/phantom', 42, 'queued', NOW - 10 * MIN),
      ev('ashlrai/phantom', 42, 'checks_passed', NOW - 4 * MIN),
    ]);
    const blocked = path.join(dir, 'metrics', 'gate-times.jsonl');
    fs.mkdirSync(blocked, { recursive: true });
    const result = await syncGateTimes({ eventsPath, now: NOW });
    expect(result).toMatchObject({ ok: false, reason: 'gate-times-unreadable', gateTimes: 'not-file', appended: 0 });
  });

  it('reports unreadable events without appending', async () => {
    const eventsPath = path.join(dir, 'metrics', 'merge-events.jsonl');
    fs.mkdirSync(eventsPath, { recursive: true });
    const result = await syncGateTimes({ eventsPath, now: NOW });
    expect(result).toMatchObject({ ok: false, reason: 'events-unreadable', events: 'not-file' });
  });
});
