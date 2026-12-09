import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendRouteShadowEvalPass,
  appendRouteShadowEvalPassError,
  routeShadowEvalPassJournalPath,
  ROUTE_SHADOW_EVAL_PASS_JOURNAL_RELATIVE,
} from '../src/core/improve/route-shadow-eval-pass-journal.js';
import type { ShadowEvalSyncResult } from '../src/core/router/shadow-request-sync.js';

let dir = '';
let journalPath = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-route-shadow-eval-journal-'));
  journalPath = join(dir, 'metrics', 'improve-route-shadow-eval.jsonl');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function pass(over: Partial<ShadowEvalSyncResult> = {}): ShadowEvalSyncResult {
  return {
    state: 'read',
    requests_seen: 14,
    invalid_rows: 0,
    evaluated: 12,
    failed: 0,
    deferred_rows: 0,
    offset: 4096,
    ...over,
  };
}

async function rows(): Promise<Array<Record<string, unknown>>> {
  return (await readFile(journalPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('appendRouteShadowEvalPass', () => {
  it('journals a healthy pass as an ok heartbeat row with tallies and the pass state', async () => {
    appendRouteShadowEvalPass(pass(), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'ok',
      signals: [],
    });
    expect(row!['detail']).toContain('state=read');
    expect(row!['detail']).toContain('seen=14');
    expect(row!['detail']).toContain('eval=12');
    expect(row!['detail']).toContain('off=4096');
  });

  it('journals a missing request journal as a designed absence with no signal', async () => {
    appendRouteShadowEvalPass(pass({
      state: 'missing', requests_seen: 0, evaluated: 0, offset: 0,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('state=missing');
  });

  it('signals an unreadable or non-file request journal but never a missing one', async () => {
    appendRouteShadowEvalPass(pass({ state: 'unreadable', requests_seen: 0, evaluated: 0, offset: 0 }), { journalPath });
    let [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded' });
    expect(row!['signals']).toEqual(['src-requests-unreadable']);

    await rm(journalPath);
    appendRouteShadowEvalPass(pass({ state: 'not-file', requests_seen: 0, evaluated: 0, offset: 0 }), { journalPath });
    [row] = await rows();
    expect(row!['signals']).toEqual(['src-requests-not-file']);
  });

  it('signals per-policy evaluation failures — rows the watermark already passed', async () => {
    appendRouteShadowEvalPass(pass({ failed: 3, evaluated: 9 }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['eval-failures'] });
    expect(row!['detail']).toContain('failed=3');
    expect(row!['detail']).toContain('eval=9');
  });

  it('signals deferred rows and a deferred pass independently', async () => {
    appendRouteShadowEvalPass(pass({ deferred_rows: 37, evaluated: 100 }), { journalPath });
    let [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['deferred-rows'] });
    expect(row!['detail']).toContain('defer=37');

    await rm(journalPath);
    appendRouteShadowEvalPass(pass({
      state: 'deferred', requests_seen: 20, evaluated: 0, deferred_rows: 18, offset: 0,
    }), { journalPath });
    [row] = await rows();
    expect(row!['signals']).toEqual(['evidence-deferred', 'deferred-rows']);
    expect(row!['state']).toBe('degraded');
  });

  it('signals malformed request rows the fold permanently skips', async () => {
    appendRouteShadowEvalPass(pass({ invalid_rows: 5, requests_seen: 19, evaluated: 14 }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['invalid-rows'] });
    expect(row!['detail']).toContain('invalid=5');
  });

  it('combines independent signals in fixed order on one pass', async () => {
    appendRouteShadowEvalPass(pass({
      state: 'deferred', requests_seen: 20, invalid_rows: 2, evaluated: 0,
      failed: 1, deferred_rows: 19, offset: 0,
    }), { journalPath });
    const [row] = await rows();
    expect(row!['signals']).toEqual([
      'evidence-deferred', 'eval-failures', 'deferred-rows', 'invalid-rows',
    ]);
  });

  it('keeps the detail line a compact bounded tally — never a payload', async () => {
    appendRouteShadowEvalPass(pass({
      state: 'deferred', requests_seen: 987654, invalid_rows: 321,
      evaluated: 0, failed: 2, deferred_rows: 654321, offset: 123456789,
    }), { journalPath });
    const [row] = await rows();
    const detail = row!['detail'] as string;
    expect(detail.length).toBeLessThanOrEqual(400);
    expect(detail).toContain('state=deferred');
    expect(detail).toContain('seen=987654');
    expect(detail).toContain('defer=654321');
    expect(detail).toContain('off=123456789');
  });
});

describe('appendRouteShadowEvalPassError', () => {
  it('journals a thrown pass as an error row with pass-error', async () => {
    appendRouteShadowEvalPassError('watermark write blew up: EACCES', { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'error',
      signals: ['pass-error'],
    });
    expect(row!['detail']).toContain('watermark write blew up');
  });

  it('scrubs secret-shaped text out of the error detail', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    appendRouteShadowEvalPassError(`threw saw ${token}`, { journalPath });
    const [row] = await rows();
    expect(row!['detail']).not.toContain(token);
    expect(row!['detail']).toContain('[REDACTED]');
  });
});

describe('routeShadowEvalPassJournalPath', () => {
  it('resolves under the runs dir metrics path', () => {
    expect(routeShadowEvalPassJournalPath('/tmp/runs')).toBe(join('/tmp/runs', ROUTE_SHADOW_EVAL_PASS_JOURNAL_RELATIVE));
  });
});
