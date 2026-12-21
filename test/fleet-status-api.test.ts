import { mkdtemp, mkdir, writeFile, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { fleetStatusApi } from '../src/core/fleet/status-api.js';
import { cmdFleetStatusApi } from '../src/cli/fleet-status-api.js';

let root = '';
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); if (root) await rm(root, { recursive: true, force: true }); });
test('projects bounded observations without free text and expires availability', async () => {
  root = await mkdtemp(join(tmpdir(), 'status-api-'));
  await mkdir(join(root, 'queue'));
  await mkdir(join(root, 'leader'));
  await writeFile(join(root, 'leader/PLAN-LOG.md'), '## 2026-01-01 12:00\n**CEO summary**\n- private-journal-text\n');
  const now = Date.parse('2026-01-01T12:00:00Z');
  await writeFile(join(root, 'queue/status.json'), JSON.stringify({ last_tick: '2026-01-01T12:00:00Z', paused: false, mem_free_pct: 50,
    lanes: { work: { running: 1, target: 3, effective_target: 2, queued: 0, held: false, held_reason: '/secret/path' } }, rollup_24h: { by_lane: { work: { merged: 2 } } }, secret: 'private-value' }));
  await writeFile(join(root, 'queue/claimed.tsv'), 'job-1\twork\twork\t12:00\t1767268800\n');
  const report = await fleetStatusApi(root, () => now);
  expect(report.sessions).toEqual([{ job: 'job-1', lane: 'work', tier: 'work', claimedAt: '2026-01-01T12:00:00.000Z' }]);
  expect(report.awareness).toMatchObject({ schema: 'fleet.awareness.v1', queue: { laneQueued: 0 } });
  expect(report.awareness.lanes[0]).toMatchObject({ running: 1, target: 3, effectiveTarget: 2, available: 1 });
  expect(report.lanes[0]).toMatchObject({ running: 1, queued: 0, available: 1, effectiveTarget: 2, merged24h: 2 });
  expect(report.snapshot).toMatchObject({ queueState: 'fresh', running: 1, queued: 0, merged24h: 2 });
  expect(report.queue).toBeNull();
  expect(JSON.stringify(report)).not.toMatch(/private-value|secret\/path|private-journal-text/);
  const expired = await fleetStatusApi(root, () => now + 60_001);
  expect(expired.lanes[0]).toMatchObject({ running: null, queued: null, available: null, merged24h: null });
  expect(expired.snapshot).toMatchObject({ queueState: 'stale', running: null, queued: null, merged24h: null,
    queueObservedAt: '2026-01-01T12:00:00.000Z' });
  expect(expired.telemetry.status).toMatchObject({ state: 'stale', observedAt: '2026-01-01T12:00:00Z', ageMs: 60_001 });
  expect(expired.telemetry.warnings).toContainEqual(expect.objectContaining({ source: 'status', state: 'stale' }));
  const future = await fleetStatusApi(root, () => now - 1);
  expect(future.telemetry.status).toMatchObject({ state: 'future', ageMs: null });
  expect(future.lanes[0]?.running).toBeNull();
});
test('missing sources remain unknown and CLI rejects invalid arguments', async () => {
  root = await mkdtemp(join(tmpdir(), 'status-api-'));
  const report = await fleetStatusApi(root, () => 0);
  expect(report.sessions).toBeNull();
  expect(report.queue).toBeNull();
  expect(report.publishedLastHour).toBeNull();
  expect(report.telemetry.metrics).toMatchObject({ state: 'missing', observedAt: null, ageMs: null });
  expect(report.telemetry.warnings).toContainEqual(expect.objectContaining({ source: 'metrics', state: 'missing' }));
  expect(report.snapshot).toMatchObject({ queueState: 'unavailable', running: null, queued: null, merged24h: null,
    mains: { known: false, guardianState: 'unavailable' } });
  expect(report.snapshot.collectionErrors).toContainEqual({ source: 'queue', code: 'missing' });
  expect(await cmdFleetStatusApi(['--bad'])).toBe(2);
});

test.each([
  { label: 'recent activity without publishes', age: 1_000, state: 'fresh', count: 0 },
  { label: 'hour-window boundary', age: 3_600_000, state: 'fresh', count: 0 },
  { label: 'old events in a newly written file', age: 3_600_001, state: 'stale', count: null },
  { label: 'future event mixed with a recent event', age: -1, state: 'future', count: null },
] as const)('$label reports event freshness and the hourly count', async ({ age, state, count }) => {
  root = await mkdtemp(join(tmpdir(), 'status-api-metrics-'));
  await mkdir(join(root, 'metrics'));
  const now = Date.parse('2026-01-01T12:00:00Z');
  const at = new Date(now - age).toISOString();
  const row = { event: 'launch', job: 'job-1', lane: 'work', ts: at };
  const rows = age < 0 ? [row, { ...row, job: 'job-2', ts: new Date(now - 1_000).toISOString() }] : [row];
  await writeFile(join(root, 'metrics/jobs.jsonl'), rows.map(r => JSON.stringify(r)).join('\n'));
  const report = await fleetStatusApi(root, () => now);
  expect(report.telemetry.metrics).toEqual({ state, observedAt: at, observedVia: 'event', ageMs: age < 0 ? null : age, maxAgeMs: 3_600_000 });
  expect(report.publishedLastHour).toBe(count);
  const warnings = report.telemetry.warnings.filter(w => w.source === 'metrics');
  expect(warnings.map(w => w.state)).toEqual(state === 'fresh' ? [] : [state]);
});

test.each([0, 3_600_001, -1])('empty ledger with file age %i uses its source time', async age => {
  root = await mkdtemp(join(tmpdir(), 'status-api-empty-'));
  await mkdir(join(root, 'metrics'));
  const now = Date.parse('2026-01-01T12:00:00Z');
  const at = new Date(now - age);
  const file = join(root, 'metrics/jobs.jsonl');
  await writeFile(file, '');
  await utimes(file, at, at);
  const report = await fleetStatusApi(root, () => now);
  expect(report.telemetry.metrics).toMatchObject({ state: age === 0 ? 'fresh' : age < 0 ? 'future' : 'stale',
    observedAt: at.toISOString(), observedVia: 'file' });
  expect(report.publishedLastHour).toBe(age === 0 ? 0 : null);
});

test('recent publications remain counted unless ledger evidence is degraded', async () => {
  root = await mkdtemp(join(tmpdir(), 'status-api-publishes-'));
  await mkdir(join(root, 'metrics'));
  const now = Date.parse('2026-01-01T12:00:00Z');
  const ts = new Date(now - 1_000).toISOString();
  const file = join(root, 'metrics/jobs.jsonl');
  const row = JSON.stringify({ event: 'publish', job: 'job-1', lane: 'work', class: 'pr', ts });
  await writeFile(file, row);
  expect((await fleetStatusApi(root, () => now)).publishedLastHour).toBe(1);
  await writeFile(file, `${row}\n{`);
  const report = await fleetStatusApi(root, () => now);
  expect(report.telemetry.metrics).toMatchObject({ state: 'degraded', observedAt: ts });
  expect(report.telemetry.warnings).toContainEqual(expect.objectContaining({ source: 'metrics', state: 'degraded' }));
  expect(report.publishedLastHour).toBeNull();
});

test('CLI exposes the shared collector from the configured runs directory', async () => {
  root = await mkdtemp(join(tmpdir(), 'status-api-cli-'));
  for (const dir of ['queue', 'supervisor']) await mkdir(join(root, dir));
  vi.stubEnv('ASHLR_RUNS_DIR', root);
  const now = new Date(2026, 10, 24, 12).getTime();
  vi.spyOn(Date, 'now').mockReturnValue(now);
  const at = new Date(now).toISOString();
  // A partial lane must not hide healthy lanes or turn unknown counts into zero.
  await writeFile(join(root, 'queue/status.json'), JSON.stringify({ last_tick: at, paused: false, mem_free_pct: 50,
    lanes: { codex: { running: 2, queued: 5, target: 3, held: false }, claude: { running: 0, queued: 'bad' } },
    rollup_24h: { merged: 7, by_lane: { codex: { merged: 7 }, claude: { merged: 0 } } } }));
  const wallTime = '2026-11-24 12:00:00';
  await writeFile(join(root, 'supervisor/status-main-guardian.md'), `# Main guardian status (${wallTime})\n| phantom | master | abcdef1 | green | ${wallTime} | | | |`);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  expect(await cmdFleetStatusApi(['--json'])).toBe(0);
  const report = JSON.parse(log.mock.calls[0]![0] as string);
  expect(report.telemetry).toMatchObject({ status: { state: 'degraded', observedAt: at }, metrics: { state: 'missing', observedAt: null } });
  expect(report.snapshot).toMatchObject({ queueState: 'fresh', running: 2, queued: null, merged24h: 7,
    mains: { known: true, guardianState: 'fresh', green: 1 } });
  expect(report.snapshot.laneActivity).toEqual([
    { lane: 'claude', running: 0, queued: null }, { lane: 'codex', running: 2, queued: 5 },
  ]);
  expect(report.snapshot.lanes).toEqual(expect.arrayContaining([{ lane: 'claude', merged: 0, medianTtmS: null }]));
  expect(report.lanes[0]).toMatchObject({ lane: 'codex', running: null, queued: null, merged24h: null });
});

test('answers usage and runtime failures with the report-schema envelope', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const err = vi.spyOn(console, 'error').mockImplementation(() => {});
  // The verb speaks only --json, so every refusal answers the typed envelope.
  for (const args of [[], ['--bogus'], ['--json', 'extra']]) {
    log.mockClear();
    expect(await cmdFleetStatusApi(args)).toBe(2);
    expect(JSON.parse(String(log.mock.calls[0]![0]))).toEqual({
      schema: 'fleet.status-api.v1', readOnly: true, error: 'Usage: phm fleet status-api --json',
    });
  }
  expect(err).toHaveBeenCalled();
});
