import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, expect, it } from 'vitest';
import { createFleetWorklogApi, VERSE_FLEET_WORKLOG_PATH } from '../src/core/verse/fleet-worklog-api.js';
import type { WorklogEntry, WorklogReport } from '../src/core/fleet/worklog.js';
import type { VerseApiContext } from '../src/core/verse/verse-api.js';

const PATH = VERSE_FLEET_WORKLOG_PATH;

function entry(over: Partial<WorklogEntry>): WorklogEntry {
  return { job: 'RQ-1', repo: 'phantom', lane: 'work', model: null, kind: 'merged', at: '2026-12-18T01:00:00Z', mergedAt: '2026-12-18T01:00:00Z', openToMergeSeconds: 600, url: 'https://github.com/ashlrai/phantom/pull/42', goal: 'ship it', detail: null, ...over };
}

const REPORT: WorklogReport = {
  schema: 'worklog.v3',
  hours: 24,
  rows: [],
  sources: {
    jobs: { state: 'ok' },
    events: { state: 'unknown', reason: 'No dispatch events log has been written yet.' },
    leader: { state: 'ok' },
  },
  entries: [
    entry({ job: 'RQ-1' }),
    entry({ job: 'RQ-2', kind: 'empty', at: '2026-12-18T02:00:00Z', mergedAt: null, url: null }),
    entry({ job: 'RQ-3', kind: 'failed', at: '2026-12-18T03:00:00Z', mergedAt: null, url: null }),
  ],
  malformedLines: 0,
};

function create(read: (hours: number) => Promise<WorklogReport> = async () => REPORT) {
  const calls: number[] = [];
  const api = createFleetWorklogApi(async (hours) => { calls.push(hours); return read(hours); });
  return { api, calls };
}

async function call(query: string | null, options: { method?: string; path?: string; read?: (hours: number) => Promise<WorklogReport> } = {}) {
  const { api, calls } = create(options.read);
  const req = { method: options.method ?? 'GET', url: query === null ? PATH : `${PATH}${query}`, headers: {} } as IncomingMessage;
  let status = 0, text = '';
  const res = { writeHead(code: number) { status = code; }, end(body: string) { text = body; } } as unknown as ServerResponse;
  const handled = await api({} as VerseApiContext, req, res, options.path ?? PATH, req.method!);
  return { handled, status, body: text ? JSON.parse(text) : null, calls };
}

describe('GET /api/verse/fleet/worklog', () => {
  it('declines every other path without writing a response', async () => {
    const { handled, status } = await call(null, { path: '/api/verse/fleet/worklogs' });
    expect(handled).toBe(false);
    expect(status).toBe(0);
    expect((await call(null, { path: '/api/verse/fleet/worklog/extra' })).handled).toBe(false);
  });

  it('answers 405 for a non-GET method', async () => {
    const r = await call(null, { method: 'POST' });
    expect(r.handled).toBe(true);
    expect(r.status).toBe(405);
    expect(r.body).toEqual({ error: `method not allowed: POST ${PATH}` });
    expect(r.calls).toEqual([]);
  });

  it('serves the fleet.worklog-prs.v1 projection with entries and an unreadable-source marker', async () => {
    const r = await call('?hours=24');
    expect(r.status).toBe(200);
    expect(r.calls).toEqual([24]);
    expect(r.body).toMatchObject({
      schema: 'fleet.worklog-prs.v1', hours: 24, repo: null,
      merged: 1, noPr: 2, malformedLines: 0,
      sources: { jobs: { state: 'ok' }, events: { state: 'unknown' } },
    });
    expect(r.body.prs).toEqual([{ mergedAt: '2026-12-18T01:00:00Z', repo: 'ashlrai/phantom', pr: 42, title: 'ship it', url: 'https://github.com/ashlrai/phantom/pull/42', lane: 'work', model: null, job: 'RQ-1', minutes: 10 }]);
    expect(r.body.hourly).toHaveLength(3);
  });

  it('filters merged PRs to the named repo while no-PR counts follow it', async () => {
    const r = await call('?repo=ashlrai/phantom');
    expect(r.status).toBe(200);
    expect(r.body.repo).toBe('ashlrai/phantom');
    expect(r.body.prs.map((p: { job: string }) => p.job)).toEqual(['RQ-1']);
    const other = await call('?repo=other/repo');
    expect(other.body.merged).toBe(0);
    expect(other.body.noPr).toBe(0);
  });

  it('accepts the older since= spelling and prefers hours= when both are given', async () => {
    expect((await call('?since=48h')).calls).toEqual([48]);
    expect((await call('?hours=6&since=48h')).calls).toEqual([6]);
  });

  it('defaults to a 24-hour window when no parameter is given', async () => {
    expect((await call(null)).calls).toEqual([24]);
  });

  it.each(['0', '-2', 'abc', '169', '999h', ''])('rejects out-of-range or malformed hours=%s with a 400', async (value) => {
    const r = await call(`?hours=${value}`);
    expect(r.status).toBe(400);
    expect(r.body).toEqual({ code: 'VERSE_INVALID', error: 'hours must be 1 to 168, for example 24.' });
    expect(r.calls).toEqual([]);
  });

  it.each(['a/b/c', 'name with spaces', '~root', 'x'.repeat(101)])('rejects a malformed repo=%s with a 400', async (repo) => {
    const r = await call(`?repo=${encodeURIComponent(repo)}`);
    expect(r.status).toBe(400);
    expect(r.body).toEqual({ code: 'VERSE_INVALID', error: 'repo must be a name or owner/name.' });
  });

  it('accepts a dotted repo name like the ledger records but finds nothing for it', async () => {
    const r = await call(`?repo=${encodeURIComponent('../etc')}`);
    expect(r.status).toBe(200);
    expect(r.body.repo).toBe('../etc');
    expect(r.body.prs).toEqual([]);
  });

  it('rejects any parameter outside hours, since and repo with a named 400', async () => {
    const r = await call('?hours=24&bogus=1');
    expect(r.status).toBe(400);
    expect(r.body).toEqual({ code: 'VERSE_INVALID', error: 'unknown parameter: bogus' });
  });

  it('bounds the named unknown parameter to 64 characters', async () => {
    const r = await call(`?${'x'.repeat(200)}=1`);
    expect(r.status).toBe(400);
    expect(r.body.error).toBe(`unknown parameter: ${'x'.repeat(64)}`);
  });

  it('answers 503 VERSE_UNAVAILABLE when the ledger read throws', async () => {
    const r = await call(null, { read: async () => { throw new Error('disk gone'); } });
    expect(r.status).toBe(503);
    expect(r.body).toEqual({ code: 'VERSE_UNAVAILABLE', error: 'The work log could not be read.' });
  });
});
