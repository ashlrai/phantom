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
  journalPath = join(dir, 'metrics', 'improve-route-shadow-eval-sync.jsonl');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function pass(over: Partial<ShadowEvalSyncResult> = {}): ShadowEvalSyncResult {
  return {
    state: 'read',
    requests_seen: 12,
    invalid_rows: 0,
    evaluated: 24,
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
  it('journals a healthy pass as an ok heartbeat row with tallies', async () => {
    appendRouteShadowEvalPass(pass(), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'ok',
      signals: [],
    });
    expect(row!['detail']).toContain('state=read');
    expect(row!['detail']).toContain('requests=12');
    expect(row!['detail']).toContain('evaluated=24');
    expect(row!['detail']).toContain('failed=0');
    expect(row!['detail']).toContain('deferred=0');
  });

  it('journals a missing request journal as a designed-absence heartbeat', async () => {
    appendRouteShadowEvalPass(pass({
      state: 'missing', requests_seen: 0, invalid_rows: 0, evaluated: 0, failed: 0, deferred_rows: 0, offset: 0,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('state=missing');
  });

  it('signals unreadable and not-file on the request journal', async () => {
    for (const state of ['unreadable', 'not-file'] as const) {
      await rm(journalPath, { force: true });
      appendRouteShadowEvalPass(pass({
        state,
        requests_seen: 0, invalid_rows: 0, evaluated: 0, failed: 0, deferred_rows: 0, offset: 0,
      }), { journalPath });
      const [row] = await rows();
      expect(row).toMatchObject({ state: 'degraded' });
      expect(row!['signals']).toEqual([`src-requests-${state}`]);
      expect(row!['detail']).toContain(`state=${state}`);
    }
  });

  it('signals evidence-deferred when the evidence bundle read failed with rows pending', async () => {
    appendRouteShadowEvalPass(pass({
      state: 'deferred', evaluated: 0, deferred_rows: 4,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['evidence-deferred'] });
    // The deferral is named once — deferred_rows must not double-signal.
    expect(row!['signals']).not.toContain('deferred-rows');
    expect(row!['detail']).toContain('deferred=4');
  });

  it('signals invalid-rows, rows-failed and deferred-rows on a read pass with adverse tallies', async () => {
    appendRouteShadowEvalPass(pass({
      invalid_rows: 2, failed: 3, deferred_rows: 5,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded' });
    expect(row!['signals']).toEqual(['invalid-rows', 'rows-failed', 'deferred-rows']);
  });

  it('signals only the tallies a partial result actually measured', async () => {
    // A result missing the numeric fields (a slimmer future return or a
    // test double) must not fabricate zero-evidence signals.
    appendRouteShadowEvalPass({ state: 'read' } as ShadowEvalSyncResult, { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toBe('state=read');
  });
});

describe('appendRouteShadowEvalPassError', () => {
  it('journals a thrown pass as an error row with pass-error', async () => {
    appendRouteShadowEvalPassError('module blew up: nope', { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'error',
      signals: ['pass-error'],
    });
    expect(row!['detail']).toContain('module blew up');
  });

  it('scrubs and caps the detail line', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    appendRouteShadowEvalPassError(`saw ${token}`, { journalPath });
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
