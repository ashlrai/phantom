import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendReflectionPass,
  appendReflectionPassError,
  reflectionPassJournalPath,
  REFLECTION_PASS_JOURNAL_RELATIVE,
} from '../src/core/improve/reflection-pass-journal.js';
import type { ReflectionCycleResult } from '../src/core/learn/reflect.js';
import type { ReflectionReport } from '../src/core/types/learning.js';
import type { GenomeEntry } from '../src/core/types/genome.js';

let dir = '';
let journalPath = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-reflection-journal-'));
  journalPath = join(dir, 'metrics', 'improve-reflection.jsonl');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function report(over: Partial<ReflectionReport> = {}): ReflectionReport {
  return {
    generatedAt: '2026-12-01T10:00:00.000Z',
    since: '2026-11-01T00:00:00.000Z',
    window: '30d',
    swarmsAnalyzed: 12,
    swarmsDone: 8,
    swarmsFailed: 3,
    successRate: 8 / 11,
    avgCostUsd: 0.5,
    avgTokens: 1200,
    totalCostUsd: 6,
    localShare: 0.4,
    topFailures: [],
    goalCategories: [],
    delta: {
      previousAt: '2026-11-24T10:00:00.000Z',
      effectivenessPct: 4,
      costPct: -8,
      localSharePct: 1,
      headline: 'since last reflection',
    },
    genome: {
      totalEntries: 0,
      projects: 0,
      hubEntries: 0,
      sizeBytes: 0,
      lastLearnedAt: null,
      embeddingsAvailable: false,
    },
    ...over,
  };
}

function genomeEntry(id: string): GenomeEntry {
  return { id, project: null, source: 'hub', title: 't', text: 'x', tags: [], ts: '2026-12-01T10:00:00.000Z' };
}

function playbook(title: string) {
  return { category: 'bugfix', title, text: 'x', tags: [], supportCount: 3 };
}

const DEFAULT_TUNING = { suggestions: 3, hypothesesAccepted: ['tuning-a', 'tuning-b'] };

function pass(over: {
  report?: Partial<ReflectionReport>;
  reportPath?: string | null;
  playbooks?: Partial<ReflectionCycleResult['playbooks']>;
  /** undefined → default tuning; null → omit the key (stage failed); object → use it. */
  tuning?: { suggestions: number; hypothesesAccepted: string[] } | null;
} = {}): ReflectionCycleResult {
  const tuning = over.tuning === null ? undefined : (over.tuning ?? DEFAULT_TUNING);
  return {
    report: report(over.report),
    reportPath: over.reportPath === undefined ? '/home/u/.ashlr/learn/reports/1.json' : over.reportPath,
    playbooks: {
      playbooks: [playbook('t')],
      persisted: [genomeEntry('g1')],
      local: true,
      didPersist: true,
      ...over.playbooks,
    },
    ...(tuning === undefined ? {} : { tuning }),
  };
}

async function rows(): Promise<Array<Record<string, unknown>>> {
  return (await readFile(journalPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('appendReflectionPass', () => {
  it('journals a healthy armed pass as an ok heartbeat row with tallies', async () => {
    appendReflectionPass(pass(), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'ok',
      signals: [],
    });
    const detail = row!['detail'] as string;
    expect(detail).toContain('swarms=12');
    expect(detail).toContain('done=8');
    expect(detail).toContain('failed=3');
    expect(detail).toContain('rate=0.73');
    expect(detail).toContain('cost=6.00');
    expect(detail).toContain('pb=1/1');
    expect(detail).toContain('report=persisted');
    expect(detail).toContain('tuneSug=3');
    expect(detail).toContain('tuneHyp=2');
  });

  it('signals report-not-persisted when the snapshot write failed', async () => {
    appendReflectionPass(pass({ reportPath: null }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['report-not-persisted'] });
    expect(row!['detail']).toContain('report=failed');
  });

  it('signals playbook-distill-failed and withholds the untrusted zero tallies', async () => {
    appendReflectionPass(pass({
      playbooks: { playbooks: [], persisted: [], local: true, didPersist: false },
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['playbook-distill-failed'] });
    const detail = row!['detail'] as string;
    expect(detail).toContain('pb=unreported');
    expect(detail).not.toContain('pb=0/0');
  });

  it('signals playbook-persist-partial when fewer entries landed than distilled', async () => {
    appendReflectionPass(pass({
      playbooks: {
        playbooks: [playbook('t1'), playbook('t2')],
        persisted: [genomeEntry('g1')],
        local: true,
        didPersist: true,
      },
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['playbook-persist-partial'] });
    expect(row!['detail']).toContain('pb=2/1');
  });

  it('signals tuning-failed and omits the unknown tuning tallies', async () => {
    appendReflectionPass(pass({ tuning: null }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['tuning-failed'] });
    const detail = row!['detail'] as string;
    expect(detail).not.toContain('tuneSug');
    expect(detail).not.toContain('tuneHyp');
  });

  it('signals empty-report on a zero-swarm analysis and keeps it last', async () => {
    appendReflectionPass(pass({
      report: { swarmsAnalyzed: 0, swarmsDone: 0, swarmsFailed: 0, successRate: 0, totalCostUsd: 0 },
      reportPath: null,
      playbooks: { playbooks: [], persisted: [], local: true, didPersist: true },
      tuning: { suggestions: 0, hypothesesAccepted: [] },
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded' });
    expect(row!['signals']).toEqual(['report-not-persisted', 'empty-report']);
  });

  it('journals multiple stage failures in pipeline order', async () => {
    appendReflectionPass(pass({
      reportPath: null,
      playbooks: { playbooks: [], persisted: [], local: true, didPersist: false },
      tuning: null,
    }), { journalPath });
    const [row] = await rows();
    expect(row!['signals']).toEqual(['report-not-persisted', 'playbook-distill-failed', 'tuning-failed']);
  });

  it('scrubs secret-shaped text out of an error row', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    appendReflectionPassError(`cycle blew up near ${token}`, { journalPath });
    const [row] = await rows();
    expect(row!['detail']).not.toContain(token);
    expect(row!['detail']).toContain('[REDACTED]');
  });
});

describe('appendReflectionPassError', () => {
  it('journals a thrown pass as an error row with pass-error', async () => {
    appendReflectionPassError('module blew up: nope', { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'error',
      signals: ['pass-error'],
    });
    expect(row!['detail']).toContain('module blew up');
  });
});

describe('reflectionPassJournalPath', () => {
  it('resolves under the runs dir metrics path', () => {
    expect(reflectionPassJournalPath('/tmp/runs')).toBe(join('/tmp/runs', REFLECTION_PASS_JOURNAL_RELATIVE));
  });
});
