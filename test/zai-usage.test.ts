import { describe, expect, it } from 'vitest';
import { readZaiUsage, ZAI_USAGE_SOURCE } from '../src/core/usage/zai-usage.js';

const MTIME = Date.parse('2026-11-09T06:00:00.000Z');
const deps = (body: string | Error) => ({
  runsDir: '/fixture/runs',
  readText: async (path: string) => {
    expect(path).toBe('/fixture/runs/queue/resources.json');
    if (body instanceof Error) throw body;
    return body;
  },
  mtimeMs: async () => MTIME,
  now: () => MTIME,
});

describe('readZaiUsage', () => {
  it('projects the zai row of resources.json as a percent reading', async () => {
    const body = JSON.stringify({ zai: { used_frac: 0.375, reset_at: '2026-11-09T11:00:00Z' }, claude: { used_frac: 0.9 } });
    expect(await readZaiUsage(deps(body))).toEqual({
      used: 37.5, limit: 100, unit: 'percent', resetsAt: '2026-11-09T11:00:00.000Z',
      source: ZAI_USAGE_SOURCE, asOf: '2026-11-09T06:00:00.000Z',
    });
  });

  it('accepts the lanes wrapper and epoch-second resets, and caps used at the window', async () => {
    const body = JSON.stringify({ lanes: { zai: { used_frac: 1.4, reset_at: 1_794_300_000 } } });
    expect(await readZaiUsage(deps(body))).toMatchObject({ used: 100, resetsAt: new Date(1_794_300_000_000).toISOString() });
  });

  it.each([
    ['no zai row', JSON.stringify({ claude: { used_frac: 0.1 } })],
    ['no used_frac', JSON.stringify({ zai: { reset_at: '2026-11-09T11:00:00Z' } })],
    ['negative used_frac', JSON.stringify({ zai: { used_frac: -1 } })],
    ['string used_frac', JSON.stringify({ zai: { used_frac: '0.5' } })],
    ['non-object file', '[]'],
    ['bad json', '{nope'],
  ])('reads %s as no reading, never 0%', async (_name, body) => {
    expect(await readZaiUsage(deps(body))).toBeNull();
  });

  it('reads a missing file as no reading', async () => {
    expect(await readZaiUsage(deps(Object.assign(new Error('x'), { code: 'ENOENT' })))).toBeNull();
  });

  it('reads the published reset_epoch and preserves the actual lane observation time', async () => {
    const observed = '2026-11-09T05:45:00.000Z';
    const reset = Date.parse('2026-11-09T11:00:00.000Z') / 1000;
    const body = JSON.stringify({ zai: { used_frac: 0.375, reset_epoch: reset, observed_at: observed } });
    expect(await readZaiUsage(deps(body))).toMatchObject({
      used: 37.5, resetsAt: '2026-11-09T11:00:00.000Z', asOf: observed,
    });
  });

  it('does not revive a stale lane when another lane rewrites the shared file', async () => {
    const body = JSON.stringify({ zai: { used_frac: 0, observed_at: '2026-11-09T04:00:00Z',
      reset_epoch: Date.parse('2026-11-09T11:00:00Z') / 1000 } });
    expect(await readZaiUsage(deps(body))).toBeNull();
  });

  it('refuses an elapsed window and a malformed or future lane observation', async () => {
    for (const row of [
      { reset_epoch: MTIME / 1000 },
      { observed_at: 'invalid' },
      { observed_at: '2026-11-09T06:01:00Z' },
    ]) {
      expect(await readZaiUsage(deps(JSON.stringify({ zai: { used_frac: 0.5, ...row } })))).toBeNull();
    }
  });

  it('keeps a null reset when reset_at is unusable', async () => {
    const body = JSON.stringify({ zai: { used_frac: 0.5, reset_at: 'soon' } });
    expect(await readZaiUsage(deps(body))).toMatchObject({ used: 50, resetsAt: null });
  });
});
