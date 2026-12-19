import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, expect, it } from 'vitest';
import { handleLaneSupplyApi } from '../src/core/verse/lane-supply-api.js';
import { asLaneSupplyReport, type LaneSupplyReport } from '../src/core/fleet/lane-supply.js';

const REPORT: LaneSupplyReport = {
  schema: 'fleet.lane-supply.v1',
  readOnly: true,
  generatedAt: '2026-12-18T12:00:00Z',
  lanes: [{
    lane: 'work', running: 3, target: 20, freeSlots: 17, queued: 0,
    usedPct: 38, leftPct: 62, resetAt: '2026-12-20T00:00:00Z', hoursToReset: 36,
    verdict: 'idle-with-usage-left', detail: null,
    text: 'work idle: 17 free slots, 62% left',
  }],
  idle: ['work'],
  alarm: 'work idle: 17 free slots, 62% left',
  planner: { state: 'known', lastPassAt: '2026-12-18T11:58:00Z', ageSeconds: 120 },
  autofill: { state: 'ran', items: 2, note: null },
};

async function call(method = 'GET', read: () => Promise<LaneSupplyReport> = async () => REPORT) {
  const req = { method, url: '/api/verse/fleet/lane-supply', headers: {} } as IncomingMessage;
  let status = 0, text = '';
  const res = { writeHead(code: number) { status = code; }, end(body: string) { text = body; } } as unknown as ServerResponse;
  const handled = await handleLaneSupplyApi(req, res, method, read);
  return { handled, status, body: text ? JSON.parse(text) : null };
}

describe('GET /api/verse/fleet/lane-supply', () => {
  it('serves the fleet.lane-supply.v1 report the Leader card parses', async () => {
    const r = await call();
    expect(r.handled).toBe(true);
    expect(r.status).toBe(200);
    expect(r.body).toEqual(REPORT);
    // The browser reader (LaneSupplyLine.tsx) accepts the body only through
    // asLaneSupplyReport — a body that fails it renders nothing.
    expect(asLaneSupplyReport(r.body)).toMatchObject({ schema: 'fleet.lane-supply.v1', idle: ['work'] });
  });

  it('answers 405 for a non-GET method without reading', async () => {
    let calls = 0;
    const r = await call('POST', async () => { calls++; return REPORT; });
    expect(r.handled).toBe(true);
    expect(r.status).toBe(405);
    expect(r.body).toEqual({ error: 'method not allowed' });
    expect(calls).toBe(0);
  });

  it('answers 503 when the supply read fails instead of hiding it behind a 404', async () => {
    const r = await call('GET', async () => { throw new Error('snapshot unreadable'); });
    expect(r.status).toBe(503);
    expect(r.body).toEqual({ error: 'Lane supply could not be read.' });
  });
});
