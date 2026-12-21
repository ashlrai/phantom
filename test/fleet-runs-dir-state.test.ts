import { afterEach, describe, expect, it } from 'vitest';
import { cp, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseClaimedTsv, parseDispatchEvents, parseJobsMetrics, readFleetRunsDirState } from '../src/core/fleet/runs-dir-state.js';
const nowMs = Date.parse('2026-10-31T00:30:00Z');
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'fleet-runs-')); dirs.push(dir);
  await cp(fileURLToPath(new URL('./fixtures/runs-dir/', import.meta.url)), dir, { recursive: true });
  await rename(join(dir, 'dispatch-events.txt'), join(dir, 'dispatch-events.log'));
  return dir;
}
const snapshot = (runsDir: string) => readFleetRunsDirState({ runsDir, now: () => nowMs });
describe('dispatchd runs directory', () => {
  it('projects all fixture sources independently', async () => {
    const s = await snapshot(await fixture());
    expect(s.sourceState).toBe('healthy');
    expect(s.lanes).toEqual([{ lane: 'codex-personal', running: 1, target: 2, floor: 1, ceiling: 3, effectiveTarget: 1, queued: 4, held: false, heldReason: null, tokensLastHour: 12350, merged24h: 2, mergeRate24h: 0.5,
      seat: { health: 'unknown', usedPct: null, resetAt: null, observedAt: null, passAt: null, passMs: null, rateLimitedAt: null, failedAt: null } }]);
    expect(s.leader).toEqual({ lane: null, model: null, lastSuccessAt: null });
    expect(s.publishesLastHour).toEqual([{ job: 'RQ-FAKE-1', lane: 'devin', url: 'https://github.com/example/fake/pull/1', at: '2026-10-31T00:03:21Z' }]);
    expect(s.events.map(e => e.kind)).toEqual(['PUBLISHED', 'LAUNCH']);
    expect(s.claimed[0]).toMatchObject({ job: 'RQ-FAKE-1', lane: 'codex-personal', tier: 'frontier' });
    expect(s.switches).toEqual(['HOLD']);
    expect(s.drop).toEqual({ pending: [{ lane: 'codex-personal', file: 'RQ-FAKE-1.md' }], done: 1 });
    expect(s.claudeLane).toBe('down fake maintenance');
    expect(s.diskFreeGb).toBe(123);
  });
  it('returns empty and unknown slices for a missing directory', async () => {
    const s = await snapshot(join(await fixture(), 'absent'));
    expect(s.sourceState).toBe('missing'); expect(s.runsDirPresent).toBe(false);
    for (const key of ['lanes', 'switches', 'publishesLastHour', 'events', 'claimed'] as const) expect(s[key]).toEqual([]);
    for (const key of ['lastTick', 'paused', 'memFreePct', 'diskFreeGb', 'claudeLane'] as const) expect(s[key]).toBeNull();
  });
  it.each([[null, false], ['operator pause', true]] as const)('decodes the owned dispatcher v1 pause representation %s', async (paused, expected) => {
    const dir = await fixture();
    const path = join(dir, 'queue/status.json');
    const original = JSON.parse(await readFile(path, 'utf8'));
    await writeFile(path, JSON.stringify({ ...original, schema: 'dispatchd.status.v1', paused }));
    const s = await snapshot(dir);
    expect(s.sources.status).toBe('healthy'); expect(s.paused).toBe(expected);
    expect(s.lastTick).toBe('2026-10-31T00:30:00Z'); expect(s.lanes).toHaveLength(1);
    expect(s.lanes[0].running).toBe(1); expect(s.lanes[0].target).toBe(2);
    if (paused) expect(JSON.stringify(s)).not.toContain(paused);
  });
  it.each([
    { paused: null }, { schema: 'unknown.status.v1', paused: null },
    { schema: 'dispatchd.status.v1' }, { schema: 'unknown.status.v1', paused: 'held' },
    ...['', ' ', 'x'.repeat(501), 0, [], {}].map(paused => ({ schema: 'dispatchd.status.v1', paused })),
  ])('keeps unknown or malformed pause representations unavailable (%#)', async fields => {
    const dir = await fixture(); const path = join(dir, 'queue/status.json');
    const original = JSON.parse(await readFile(path, 'utf8')); delete original.paused;
    await writeFile(path, JSON.stringify({ ...original, ...fields }));
    const s = await snapshot(dir);
    expect(s.sources.status).toBe('degraded'); expect(s.paused).toBeNull();
    expect(s.lastTick).toBeNull(); expect(s.lanes).toEqual([]);
  });
  it('isolates corrupt status and oversized files', async () => {
    const dir = await fixture(); await writeFile(join(dir, 'queue/status.json'), '{');
    let s = await snapshot(dir);
    expect(s.sourceState).toBe('degraded'); expect(s.sources.status).toBe('degraded');
    expect(s.lanes).toEqual([]); expect(s.publishesLastHour).toHaveLength(1);
    await writeFile(join(dir, 'metrics/jobs.jsonl'), ' '.repeat(8 * 1024 * 1024 + 1));
    s = await snapshot(dir); expect(s.sources.metrics).toBe('degraded'); expect(s.events).toHaveLength(2);
  });
  it('keeps unknown metrics null and marks malformed events degraded', async () => {
    const dir = await fixture();
    await rm(join(dir, 'metrics/jobs.jsonl'));
    await writeFile(join(dir, 'dispatch-events.log'), 'corrupt log row');
    const s = await snapshot(dir);
    expect(s.sources.metrics).toBe('missing'); expect(s.lanes[0].tokensLastHour).toBeNull();
    expect(s.sources.events).toBe('degraded');
    expect(parseDispatchEvents('2026-02-30 00:00:00 LAUNCH invalid')).toEqual([]);
  });
  it('scrubs secrets, paths and prompt suffixes before truncating', () => {
    const text = parseDispatchEvents('2026-10-31 00:00:00 INCIDENT token=fake-secret-value /tmp/private prompt=private words')[0].text;
    expect(text).not.toContain('fake-secret-value'); expect(text).not.toContain('/tmp/private'); expect(text).not.toContain('private words');
  });
  it('validates parser rows, bounds events and orders publishes', () => {
    expect(parseClaimedTsv('bad/job\tcodex-personal\tx\t00:00\t1')).toEqual([]);
    expect(parseDispatchEvents(Array.from({ length: 500 }, (_, i) => `2026-10-31 00:00:00 LAUNCH ${i}`).join('\n'))).toHaveLength(40);
    const row = { event: 'publish', job: 'RQ-FAKE-1', class: 'pr', ts: '2026-10-31T00:20:00Z', url: 'https://evil.example/fake' };
    const result = parseJobsMetrics([JSON.stringify(row), '{', JSON.stringify({ ...row, job: '../bad' })].join('\n'), nowMs);
    const many = Array.from({ length: 60 }, (_, i) => JSON.stringify({ ...row, ts: new Date(nowMs - i * 1000).toISOString() })).reverse().join('\n');
    const ordered = parseJobsMetrics(many, nowMs).publishes;
    expect(ordered).toHaveLength(50); expect(ordered[0].at).toBe(new Date(nowMs).toISOString());
    expect(result.publishes).toEqual([{ job: 'RQ-FAKE-1', lane: null, url: null, at: row.ts }]);
  });
  it('reads finish and publish rows through the jobs-ledger field dialect', () => {
    const finish = { job_id: 'RQ-DIAL-1', type: 'finish', pool: 'codex-personal', timestamp: '2026-10-31T00:20:00Z', tokens_total: 11 };
    const publish = { id: 'RQ-DIAL-2', kind: 'publish', class: 'pr', pr_url: 'https://github.com/example/fake/pull/3', recordedAt: '2026-10-31T00:25:00Z' };
    const result = parseJobsMetrics([JSON.stringify(finish), JSON.stringify(publish)].join('\n'), nowMs);
    expect(result.tokensByLane).toEqual({ 'codex-personal': 11 });
    expect(result.publishes).toEqual([{ job: 'RQ-DIAL-2', lane: null, url: 'https://github.com/example/fake/pull/3', at: '2026-10-31T00:25:00Z' }]);
  });
  it.each([[0, 'fresh', 0], [3_600_001, 'stale', null], [-1, 'future', null]] as const)(
    'reports token activity from the newest event with age %i', async (age, state, tokens) => {
      const dir = await fixture();
      const ts = new Date(nowMs - age).toISOString();
      await writeFile(join(dir, 'metrics/jobs.jsonl'), JSON.stringify({ event: 'finish', job: 'RQ-FAKE-1', lane: 'codex-personal', tokens_total: 0, ts }));
      const s = await snapshot(dir);
      expect(s.metricsFreshness).toMatchObject({ state, observedAt: ts, observedVia: 'event' });
      expect(s.lanes[0].tokensLastHour).toBe(tokens);
    });
  it('reads only complete metrics lines from the last MiB', async () => {
    const dir = await fixture();
    const row = JSON.stringify({ event: 'finish', job: 'RQ-FAKE-1', lane: 'codex-personal', tokens_total: 7, ts: '2026-10-31T00:20:00Z' });
    await writeFile(join(dir, 'metrics/jobs.jsonl'), `${'x'.repeat(1024 * 1024)}\n${row}\n`);
    const s = await snapshot(dir);
    // The complete suffix remains parseable, but the omitted prefix could have
    // contained more current-hour usage. It cannot establish an hourly total.
    expect(parseJobsMetrics(row, nowMs).tokensByLane['codex-personal']).toBe(7);
    expect(s.sources.metrics).toBe('degraded'); expect(s.lanes[0].tokensLastHour).toBeNull();
  });
  it('projects individual recent publications from ledgers larger than the whole-file cap without inventing hourly totals', async () => {
    const dir = await fixture();
    const finish = { event: 'finish', job: 'RQ-FAKE-1', lane: 'codex-personal', tokens_total: 7, ts: '2026-10-31T00:20:00Z' };
    const publication = { event: 'publish', job: 'RQ-FAKE-1', lane: 'codex-personal', class: 'pr', url: 'https://github.com/example/fake/pull/2', ts: finish.ts };
    await writeFile(join(dir, 'metrics/jobs.jsonl'), `${'x'.repeat(9 * 1024 * 1024)}\n${JSON.stringify(finish)}\n${JSON.stringify(publication)}\n`);
    const s = await snapshot(dir);
    expect(s.sources.status).toBe('healthy'); expect(s.sources.metrics).toBe('degraded');
    expect(s.lanes[0].tokensLastHour).toBeNull();
    expect(s.publishesLastHour).toEqual([{ job: publication.job, lane: publication.lane, url: publication.url, at: publication.ts }]);
  });
  it('reads recent event rows from large logs while retaining whole-file metadata bounds', async () => {
    const dir = await fixture();
    await writeFile(join(dir, 'dispatch-events.log'), `${'x'.repeat(9 * 1024 * 1024)}\n2026-10-31 00:20:00 LAUNCH recent\n`);
    let s = await snapshot(dir);
    expect(s.sources.events).toBe('healthy'); expect(s.events).toEqual([{ at: '2026-10-31T00:20:00Z', kind: 'LAUNCH', text: 'recent' }]);
    await writeFile(join(dir, 'dispatch-events.log'), 'x'.repeat(9 * 1024 * 1024));
    s = await snapshot(dir); expect(s.sources.events).toBe('degraded'); expect(s.events).toEqual([]);
    await writeFile(join(dir, 'queue/status.json'), ' '.repeat(8 * 1024 * 1024 + 1));
    s = await snapshot(dir); expect(s.sources.status).toBe('degraded'); expect(s.lanes).toEqual([]);
  });
});
