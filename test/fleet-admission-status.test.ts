import { readFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, expect, it, vi } from 'vitest';
import { admissionStatus, readFleetStartStatus } from '../src/core/fleet/admission-status.js';
import { cmdFleetAdmission } from '../src/cli/fleet-admission.js';
import { createFleetMemoryApi } from '../src/core/verse/fleet-memory-api.js';
import type { VerseApiContext } from '../src/core/verse/verse-api.js';

const now = 1795350000 * 1000;
const fixture = (name: string) => readFile(new URL(`./fixtures/fleet-admission/${name}.json`, import.meta.url), 'utf8');
/** Local wall-clock stamp in the `%F %T` dialect the dispatcher writes to admission-ctl.json. */
const localStamp = (ms: number): string => {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it.each(['blocked', 'settling', 'open'] as const)('projects the %s fixture and the pacing cap', async state => {
  const text = await fixture(state), report = admissionStatus(text, now);
  expect(report).toMatchObject({ state, startsPerHourCap: 12, settle_s: 300, total_running: 10, max_total_running: 48,
    load1: state === 'blocked' ? 77 : 12, load5: state === 'blocked' ? 60 : 10, owned_load1: 0.7,
    last_admit: state === 'open' ? 1795349400 : 1795349940, ts: 1795350000,
    nextStartSeconds: state === 'open' ? 0 : 240 });
  expect(report.summary).toContain('10 of 48 running');
  expect(report.summary).not.toContain('\n');
  if (state === 'blocked') expect(report.summary).toBe('starts blocked: host busy (load 77, fleet owns 0.7) · pacing window in ~4 min · 10 of 48 running');
  if (state === 'settling') expect(report.summary).toContain('next start in ~4 min');
  if (state === 'open') expect(report.summary).toContain('starts open: guard allows a start');
});

it('keeps missing, stale, future, incomplete and invalid files unknown without echoing content', async () => {
  const text = await fixture('open');
  for (const [input, time] of [[null, now], [text, now + 300_001], [text, now - 1], ['{}', now], ['[]', now], ['PRIVATE', now]] as const) {
    const report = admissionStatus(input, time);
    expect(report.state).toBe('unknown');
    expect(report.startsPerHourCap).toBeNull();
    expect(report.summary).toContain('starts unknown:');
    expect(report.summary).not.toContain('PRIVATE');
  }
  expect(admissionStatus(text, now + 300_001).reason).toContain('older than 5 min');
  expect(admissionStatus(text, now + 300_000).state).toBe('open');
  expect((await readFleetStartStatus({ read: async () => { throw Error('PRIVATE'); } })).reason).toContain('missing or unreadable');
});

it.each(['2026-11-26T02:26:30-0500', '2026-11-26T02:26:30-05:00', '2026-11-26T07:26:30Z',
  '2026-11-26T07:26:30+00:00'])('accepts a zoned launch-guard timestamp %s', async ts => {
  const captured = Date.parse('2026-11-26T07:29:19Z'), written = Date.parse('2026-11-26T07:26:30Z');
  const guard = JSON.parse(await fixture('blocked'));
  const text = JSON.stringify({ ...guard, ts, last_admit: written / 1000 - 60 });
  expect(admissionStatus(text, captured)).toMatchObject({ state: 'blocked', reason: 'host busy', ts: written / 1000 });
  expect(admissionStatus(text, written - 1).reason).toBe('invalid admission timestamp');
  expect(admissionStatus(text, written + 300_001).reason).toBe('admission file older than 5 min');
});

it('reads the dispatcher local wall-clock timestamp as local time', async () => {
  const guard = JSON.parse(await fixture('blocked'));
  const text = JSON.stringify({ ...guard, ts: localStamp(guard.ts * 1000) });
  expect(admissionStatus(text, now)).toMatchObject({ state: 'blocked', reason: 'host busy', ts: guard.ts });
  expect(admissionStatus(text, guard.ts * 1000 - 1).reason).toBe('invalid admission timestamp');
  expect(admissionStatus(text, guard.ts * 1000 + 300_001).reason).toBe('admission file older than 5 min');
  for (const bad of ['2026-11-26T07:26:30', '2026-13-45 99:99:99', '2026-11-26 07:26:30.5']) {
    expect(admissionStatus(JSON.stringify({ ...guard, ts: bad }), now).state).toBe('unknown');
  }
});

it('classifies the guard reason token when it carries detail, and stays blocked on guard waits it cannot name', async () => {
  const open = JSON.parse(await fixture('open'));
  const settling = JSON.parse(await fixture('settling'));
  const overHost = admissionStatus(JSON.stringify({ ...open, why: 'over_host load1=38.3 host_max=36.0 owned=1.7 target=18', load1: 38.28076171875, owned_load1: 1.7149999999999996 }), now);
  expect(overHost).toMatchObject({ state: 'blocked', reason: 'host busy', why: 'over_host' });
  expect(overHost.summary).toContain('host busy (load 38.3, fleet owns 1.7)');
  expect(admissionStatus(JSON.stringify({ ...settling, why: 'settling 240s<300s' }), now))
    .toMatchObject({ state: 'settling', reason: 'waiting between starts', why: 'settling' });
  for (const why of ['over_target load1=38.3 load5=44.5 target=18', 'pressure_2', 'no_free_slot', 'load_unreadable']) {
    expect(admissionStatus(JSON.stringify({ ...open, why }), now))
      .toMatchObject({ state: 'blocked', reason: 'guard reports a wait', why: null });
  }
});

it('does not use a dispatcher load snapshot as a launch-guard verdict', () => {
  const text = JSON.stringify({ ts: '2026-11-26T02:26:30-0500', admit: true, load1: 37.8, load_max: 36, cap: 34,
    running: 3, daemon_tick_age_s: 711 });
  expect(admissionStatus(text, Date.parse('2026-11-26T07:29:19Z'))).toMatchObject({
    state: 'unknown', reason: 'incomplete admission file', total_running: null,
  });
});

it('never treats a positive settle setting alone as waiting, or a full cap as open', async () => {
  const raw = JSON.parse(await fixture('open'));
  expect(admissionStatus(JSON.stringify({ ...raw, total_running: 48 }), now).reason).toBe('running limit reached');
  expect(admissionStatus(JSON.stringify({ ...raw, why: 'PRIVATE' }), now).state).toBe('blocked');
  expect(admissionStatus(JSON.stringify({ ...raw, why: 'PRIVATE' }), now).summary).not.toContain('PRIVATE');
  expect(admissionStatus(JSON.stringify({ ...raw, settle_s: 0 }), now).startsPerHourCap).toBeNull();
  expect(admissionStatus(JSON.stringify({ ...raw, why: 'pool_empty' }), now)).toMatchObject({ state: 'blocked', reason: 'pool empty' });
});

it.each(['blocked', 'settling', 'pool_empty'])('serves the identical %s reason through default CLI, JSON and the GET-only local API', async state => {
  const dir = await mkdtemp(join(tmpdir(), 'admit-panel-'));
  try {
    const path = join(dir, 'guard.json');
    const text = state === 'pool_empty' ? JSON.stringify({ ...JSON.parse(await fixture('open')), why: state }) : await fixture(state);
    await writeFile(path, text);
    vi.stubEnv('ASHLR_ADMISSION_CTL_PATH', path);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdFleetAdmission([], undefined, now)).toBe(1);
    expect(log).toHaveBeenLastCalledWith(admissionStatus(text, now).summary);
    expect(await cmdFleetAdmission(['--json'], undefined, now)).toBe(1);
    const cli = JSON.parse(log.mock.calls.at(-1)![0]);
    let body = '', code = 0;
    const res = { writeHead(status: number) { code = status; }, end(value: string) { body = value; } } as unknown as ServerResponse;
    const api = createFleetMemoryApi({ now: () => now });
    const call = (method: string) => api({} as VerseApiContext, {} as IncomingMessage, res, '/api/verse/fleet/admission', method);
    expect(await call('GET')).toBe(true);
    expect(code).toBe(200);
    expect(JSON.parse(body)).toEqual(cli);
    expect(cli).toEqual(await readFleetStartStatus({ now }));
    expect(await call('POST')).toBe(true);
    expect(code).toBe(405);
    expect(await readFile(path, 'utf8')).toBe(text);
    await rm(path);
    expect(await cmdFleetAdmission(['--json'], undefined, now)).toBe(2);
    expect(JSON.parse(log.mock.calls.at(-1)![0]).state).toBe('unknown');
  } finally { await rm(dir, { recursive: true, force: true }); }
});
