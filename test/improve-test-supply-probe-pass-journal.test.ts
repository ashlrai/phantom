import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendTestSupplyProbePass,
  appendTestSupplyProbePassError,
  latestTestSupplyProbeScanMs,
  latestTestSupplyProbeSupply,
  projectTestSupplyProbeSupply,
  testSupplyProbePassJournalPath,
  TEST_SUPPLY_PROBE_PASS_JOURNAL_RELATIVE,
} from '../src/core/improve/test-supply-probe-pass-journal.js';
import type { TestSupplyProbeResult, TestSupplyProbeSupply } from '../src/core/driver/test-supply-probe.js';

let dir = '';
let journalPath = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-test-supply-journal-'));
  journalPath = join(dir, 'metrics', 'improve-test-supply-probe.jsonl');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function supply(over: Partial<TestSupplyProbeSupply> = {}): TestSupplyProbeSupply {
  return {
    filesScanned: 8797,
    filesSkipped: 3,
    cases: 84751,
    todos: 0,
    todoFiles: 0,
    truncatedFiles: false,
    truncatedBytes: false,
    queueState: 'read',
    batches: 0,
    withheldBelowMinimum: 0,
    withheldAlreadyQueued: 0,
    droppedAlreadyKnown: 0,
    droppedFileBusy: 0,
    droppedInvalidInput: 0,
    queueIds: 0,
    ...over,
  };
}

function pass(over: Partial<TestSupplyProbeResult> = {}): TestSupplyProbeResult {
  return { state: 'probed', root: '/checkout', supply: supply(), ...over };
}

async function rows(): Promise<Array<Record<string, unknown>>> {
  return (await readFile(journalPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('appendTestSupplyProbePass', () => {
  it('journals a probed pass as an ok heartbeat row carrying the supply block', async () => {
    appendTestSupplyProbePass(pass(), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'ok',
      scanned: true, signals: [],
    });
    expect(row!['detail']).toContain('files=8797');
    expect(row!['detail']).toContain('cases=84751');
    expect(row!['detail']).toContain('queue=read');
    expect(row!['supply']).toMatchObject({ filesScanned: 8797, todos: 0, queueState: 'read', batches: 0 });
  });

  it('journals fresh and missing as designed absences — ok, unscanned, no supply', async () => {
    appendTestSupplyProbePass({ state: 'fresh', root: null, supply: null }, { journalPath });
    appendTestSupplyProbePass({ state: 'missing', root: null, supply: null }, { journalPath });
    const all = await rows();
    expect(all[0]).toMatchObject({ state: 'ok', scanned: false, signals: [] });
    expect(all[0]!['detail']).toBe('fresh');
    expect(all[1]).toMatchObject({ state: 'ok', scanned: false, signals: [] });
    expect(all[1]!['detail']).toBe('checkout-missing');
    expect(all[0]).not.toHaveProperty('supply');
  });

  it('signals every adverse queue state on a landed scan', async () => {
    for (const queueState of ['missing', 'unreadable', 'not-file', 'too-large'] as const) {
      await rm(journalPath, { force: true });
      appendTestSupplyProbePass(pass({
        state: 'queue-dark',
        supply: supply({ queueState, batches: undefined, queueIds: undefined }),
      }), { journalPath });
      const [row] = await rows();
      expect(row).toMatchObject({ state: 'degraded', scanned: true });
      expect(row!['signals']).toEqual([`src-queue-${queueState}`]);
      // Plan fields stay absent on a dark queue — the journal must not
      // invent them.
      const s = row!['supply'] as Record<string, unknown>;
      expect(s).not.toHaveProperty('batches');
      expect(s).not.toHaveProperty('queueIds');
    }
  });

  it('journals the candidates journal verdict and tallies into supply and detail', async () => {
    appendTestSupplyProbePass(pass({
      supply: supply({ journalState: 'read', journalCandidates: 4, journalIgnored: 1 }),
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['supply']).toMatchObject({
      journalState: 'read', journalCandidates: 4, journalIgnored: 1,
    });
    expect(row!['detail']).toContain('jState=read');
    expect(row!['detail']).toContain('jCand=4');
    expect(row!['detail']).toContain('jIgn=1');
  });

  it('treats an absent candidates journal as a designed clean state', async () => {
    appendTestSupplyProbePass(pass({
      supply: supply({ journalState: 'absent', journalCandidates: 0, journalIgnored: 0 }),
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['supply']).toMatchObject({ journalState: 'absent' });
  });

  it('signals src-candidates-<state> on degraded journal reads only', async () => {
    for (const journalState of ['unreadable', 'not-file', 'too-large'] as const) {
      await rm(journalPath, { force: true });
      appendTestSupplyProbePass(pass({
        supply: supply({ journalState, journalCandidates: 0, journalIgnored: 0 }),
      }), { journalPath });
      const [row] = await rows();
      expect(row).toMatchObject({ state: 'degraded', scanned: true });
      expect(row!['signals']).toEqual([`src-candidates-${journalState}`]);
    }
  });

  it('signals scan-truncated when either inventory bound fired', async () => {
    appendTestSupplyProbePass(pass({ supply: supply({ truncatedFiles: true }) }), { journalPath });
    let [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['scan-truncated'] });

    await rm(journalPath);
    appendTestSupplyProbePass(pass({ supply: supply({ truncatedBytes: true }) }), { journalPath });
    [row] = await rows();
    expect(row!['signals']).toEqual(['scan-truncated']);
  });

  it('carries the armed apply outcome into supply and detail without signaling', async () => {
    appendTestSupplyProbePass(pass({
      supply: supply({ applyState: 'applied', applied: 2 }),
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['supply']).toMatchObject({ applyState: 'applied', applied: 2 });
    expect(row!['detail']).toContain('aState=applied');
    expect(row!['detail']).toContain('applied=2');
  });

  it('treats applyState empty as a designed non-write — no signal', async () => {
    appendTestSupplyProbePass(pass({ supply: supply({ applyState: 'empty' }) }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['supply']).toMatchObject({ applyState: 'empty' });
  });

  it('signals apply-busy and apply-failed on armed passes that persisted nothing', async () => {
    for (const [applyState, signal] of [['busy', 'apply-busy'], ['failed', 'apply-failed']] as const) {
      await rm(journalPath, { force: true });
      appendTestSupplyProbePass(pass({ supply: supply({ applyState }) }), { journalPath });
      const [row] = await rows();
      expect(row).toMatchObject({ state: 'degraded', scanned: true });
      expect(row!['signals']).toEqual([signal]);
      expect(row!['supply']).toMatchObject({ applyState });
    }
  });

  it('drops a supply block whose applyState is not a known outcome', async () => {
    const bad = { ...pass(), supply: supply({ applyState: 'bogus' as never }) } as unknown as TestSupplyProbeResult;
    appendTestSupplyProbePass(bad, { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ scanned: false });
    expect(row).not.toHaveProperty('supply');
  });

  it('journals a reported error as an error row with pass-error and no tallies', async () => {
    appendTestSupplyProbePass(pass({
      state: 'error',
      supply: null,
      error: 'inventory exploded: nope',
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'error', scanned: false, signals: ['pass-error'] });
    expect(row!['detail']).toContain('inventory exploded');
    expect(row).not.toHaveProperty('supply');
  });

  it('drops a malformed supply block rather than journaling invented counts', async () => {
    const bad = { ...pass(), supply: { filesScanned: -4, queueState: 'bogus' } } as unknown as TestSupplyProbeResult;
    appendTestSupplyProbePass(bad, { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ scanned: false });
    expect(row).not.toHaveProperty('supply');
  });

  it('scrubs and caps the detail line', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    appendTestSupplyProbePass(pass({ state: 'error', supply: null, error: `saw ${token}` }), { journalPath });
    const [row] = await rows();
    expect(row!['detail']).not.toContain(token);
    expect(row!['detail']).toContain('[REDACTED]');
  });
});

describe('appendTestSupplyProbePassError', () => {
  it('journals a thrown pass as an error row with pass-error', async () => {
    appendTestSupplyProbePassError('spawn failed: nope', { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'error',
      scanned: false, signals: ['pass-error'],
    });
    expect(row!['detail']).toContain('spawn failed');
  });
});

describe('latestTestSupplyProbeScanMs / latestTestSupplyProbeSupply', () => {
  it('returns null when the journal is absent or holds no scanned row', async () => {
    expect(await latestTestSupplyProbeScanMs(journalPath)).toBeNull();
    appendTestSupplyProbePass({ state: 'fresh', root: null, supply: null }, { journalPath });
    appendTestSupplyProbePassError('boom', { journalPath });
    expect(await latestTestSupplyProbeScanMs(journalPath)).toBeNull();
    expect(await latestTestSupplyProbeSupply(journalPath)).toBeNull();
  });

  it('returns the newest scanned row — fresh heartbeats do not move the throttle', async () => {
    appendTestSupplyProbePass(pass(), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    appendTestSupplyProbePass({ state: 'fresh', root: null, supply: null }, { journalPath, now: new Date('2026-12-02T10:00:00.000Z') });
    const ms = await latestTestSupplyProbeScanMs(journalPath);
    expect(ms).toBe(Date.parse('2026-12-01T10:00:00.000Z'));
    const latest = await latestTestSupplyProbeSupply(journalPath);
    expect(latest?.at).toBe('2026-12-01T10:00:00.000Z');
    expect(latest?.supply.filesScanned).toBe(8797);
  });

  it('a later scanned row supersedes the earlier one', async () => {
    appendTestSupplyProbePass(pass(), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    appendTestSupplyProbePass(pass({ supply: supply({ filesScanned: 1 }) }), { journalPath, now: new Date('2026-12-03T10:00:00.000Z') });
    const latest = await latestTestSupplyProbeSupply(journalPath);
    expect(latest?.at).toBe('2026-12-03T10:00:00.000Z');
    expect(latest?.supply.filesScanned).toBe(1);
  });
});

describe('projectTestSupplyProbeSupply', () => {
  it('accepts a well-formed block and rejects malformed ones', () => {
    expect(projectTestSupplyProbeSupply(supply())?.queueState).toBe('read');
    expect(projectTestSupplyProbeSupply(null)).toBeNull();
    expect(projectTestSupplyProbeSupply('x')).toBeNull();
    expect(projectTestSupplyProbeSupply({ ...supply(), cases: 1.5 })).toBeNull();
    expect(projectTestSupplyProbeSupply({ ...supply(), queueState: 'bogus' })).toBeNull();
    expect(projectTestSupplyProbeSupply({ ...supply(), journalState: 'bogus' })).toBeNull();
    expect(projectTestSupplyProbeSupply({ ...supply(), journalState: 3 })).toBeNull();
    expect(projectTestSupplyProbeSupply({ ...supply(), journalState: 'read', journalCandidates: 2, journalIgnored: 0 })
      ?.journalCandidates).toBe(2);
    // journalState is optional: rows journaled before the field existed lack it.
    const legacy = { ...supply() } as Record<string, unknown>;
    expect(legacy).not.toHaveProperty('journalState');
    expect(projectTestSupplyProbeSupply(legacy)?.journalState).toBeUndefined();
    expect(projectTestSupplyProbeSupply({ ...supply(), truncatedFiles: 'yes' })).toBeNull();
    // Optional plan fields may be absent (queue-dark) or drop individually.
    const dark = { ...supply(), queueState: 'unreadable' } as Record<string, unknown>;
    delete dark['batches'];
    delete dark['queueIds'];
    expect(projectTestSupplyProbeSupply(dark)?.queueState).toBe('unreadable');
  });
});

describe('testSupplyProbePassJournalPath', () => {
  it('resolves under the runs dir metrics path', () => {
    expect(testSupplyProbePassJournalPath('/tmp/runs')).toBe(join('/tmp/runs', TEST_SUPPLY_PROBE_PASS_JOURNAL_RELATIVE));
  });
});
