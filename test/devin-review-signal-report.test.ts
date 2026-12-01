/**
 * devin-review-signal-report (src/core/improve/devin-review-signal-report.ts)
 * — the aggregate view over <devin home>/review-signals.jsonl that
 * `phm devin signals` prints.
 *
 * Hermetic: every call passes an explicit journalPath under a temp dir —
 * no HOME/ASHLR_HOME reliance, no network, no config.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  DEVIN_REVIEW_SIGNAL_REPORT_MAX_GROUPS,
  DEVIN_REVIEW_SIGNAL_REPORT_SCHEMA,
  readDevinReviewSignalReport,
} from '../src/core/improve/devin-review-signal-report.js';

const REPO = 'ashlrai/phantom';
const OTHER_REPO = 'ashlrai/lexicon';

function sha(n: number): string {
  return n.toString(16).padStart(40, 'a');
}

interface RowInit {
  at?: string;
  repo?: string;
  number?: number;
  headSha?: string;
  state?: 'triggered' | 'refused';
  reason?: string;
  findingsCount?: number | null;
  findingsSampled?: number;
  engine?: string | null;
  model?: string | null;
  family?: string | null;
  seatId?: string | null;
}

/** One on-contract journal row, keyed exactly as the writer's devinPrReviewKey. */
function row(init: RowInit = {}): Record<string, unknown> {
  const repo = init.repo ?? REPO;
  const number = init.number ?? 1;
  const headSha = init.headSha ?? sha(number);
  const state = init.state ?? 'triggered';
  const findingsCount = init.findingsCount === undefined ? 0 : init.findingsCount;
  const findingsSampled = init.findingsSampled ?? (findingsCount !== null && findingsCount > 0 ? 1 : 0);
  return {
    v: 1,
    at: init.at ?? '2026-11-20T12:00:00.000Z',
    repo,
    number,
    headSha,
    key: `${repo.toLowerCase()}#${number}@${headSha.toLowerCase()}`,
    state,
    ...(state === 'refused' && init.reason !== undefined ? { reason: init.reason } : {}),
    findingsCount: state === 'refused' ? null : findingsCount,
    findingsSampled: state === 'refused' ? 0 : findingsSampled,
    engine: init.engine ?? null,
    model: init.model ?? null,
    family: init.family ?? null,
    seatId: init.seatId ?? null,
  };
}

describe('readDevinReviewSignalReport', () => {
  let dir: string;
  let journal: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'review-signal-report-'));
    journal = join(dir, 'review-signals.jsonl');
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('reports a missing journal honestly instead of an empty report', async () => {
    const report = await readDevinReviewSignalReport({ journalPath: journal });
    expect(report.schema).toBe(DEVIN_REVIEW_SIGNAL_REPORT_SCHEMA);
    expect(report.journal.state).toBe('missing');
    expect(report.totals).toBeNull();
    expect(report.producers).toEqual([]);
    expect(report.repos).toEqual([]);
    expect(report.refusals).toEqual([]);
  });

  it('aggregates triggered and refused rows with findings and producer attribution', async () => {
    const producer = { engine: 'grok-cli', model: 'grok-4', family: 'xai', seatId: 'seat-7' };
    const lines = [
      // producer A: two findings-bearing heads, one clean, one failed fetch
      row({ number: 1, headSha: sha(1), findingsCount: 3, ...producer }),
      row({ number: 2, headSha: sha(2), findingsCount: 1, at: '2026-11-21T12:00:00.000Z', ...producer }),
      row({ number: 3, headSha: sha(3), findingsCount: 0, ...producer }),
      row({ number: 4, headSha: sha(4), findingsCount: null, findingsSampled: 0, ...producer }),
      // producer B (null attribution): one findings head on another repo
      row({ number: 5, repo: OTHER_REPO, headSha: sha(5), findingsCount: 2, findingsSampled: 1 }),
      // refusals
      row({ number: 6, state: 'refused', reason: 'quota-exhausted', headSha: sha(6) }),
      row({ number: 7, state: 'refused', reason: 'quota-exhausted', headSha: sha(7) }),
      row({ number: 8, state: 'refused', reason: 'daily-cap', headSha: sha(8) }),
      row({ number: 9, state: 'refused', headSha: sha(9) }), // no reason
    ];
    await writeFile(journal, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');

    const report = await readDevinReviewSignalReport({ journalPath: journal });
    expect(report.journal.state).toBe('read');
    expect(report.journal.truncated).toBe(false);
    expect(report.journal.invalidRows).toBe(0);

    const t = report.totals!;
    expect(t.observations).toBe(9);
    expect(t.triggered).toBe(5);
    expect(t.refused).toBe(4);
    expect(t.findingsKnown).toBe(4); // counts 3,1,0,2 — the null fetch is unknown
    expect(t.findingsUnknown).toBe(1);
    expect(t.clean).toBe(1);
    expect(t.findingsRows).toBe(3);
    expect(t.findingsTotal).toBe(6); // 3+1+0+2
    expect(t.repos).toBe(2);
    expect(t.producers).toBe(2);
    expect(t.firstSeen).toBe('2026-11-20T12:00:00.000Z');
    expect(t.lastSeen).toBe('2026-11-21T12:00:00.000Z');

    // Refusals sorted by count, then reason label (an absent reason sorts first).
    expect(report.refusals).toEqual([
      { reason: 'quota-exhausted', rows: 2 },
      { reason: null, rows: 1 },
      { reason: 'daily-cap', rows: 1 },
    ]);

    // Producer with findings evidence sorts first.
    expect(report.producers).toHaveLength(2);
    const top = report.producers[0]!;
    expect(top).toMatchObject({
      engine: 'grok-cli', model: 'grok-4', family: 'xai', seatId: 'seat-7',
      observations: 4, clean: 1, findingsUnknown: 1, findingsRows: 2, findingsTotal: 4, prs: 4,
    });
    const other = report.producers[1]!;
    expect(other).toMatchObject({ engine: null, model: null, family: null, seatId: null, observations: 1, findingsRows: 1, findingsTotal: 2 });

    expect(report.repoTotal).toBe(2);
    const phantom = report.repos.find((r) => r.repo === REPO)!;
    expect(phantom).toMatchObject({ observations: 8, triggered: 4, refused: 4, findingsRows: 2, findingsTotal: 4, prs: 8 });
    const lexicon = report.repos.find((r) => r.repo === OTHER_REPO)!;
    expect(lexicon).toMatchObject({ observations: 1, triggered: 1, refused: 0, findingsRows: 1, findingsTotal: 2, prs: 1 });
  });

  it('counts a null findings fetch as unknown, never as zero findings', async () => {
    await writeFile(journal, [
      row({ number: 1, findingsCount: null, findingsSampled: 0 }),
      row({ number: 2, findingsCount: 0 }),
    ].map((l) => JSON.stringify(l)).join('\n') + '\n');
    const report = await readDevinReviewSignalReport({ journalPath: journal });
    const t = report.totals!;
    expect(t.findingsUnknown).toBe(1);
    expect(t.clean).toBe(1);
    expect(t.findingsRows).toBe(0);
    expect(t.findingsTotal).toBe(0);
    expect(t.findingsKnown).toBe(1);
  });

  it('skips malformed and off-contract lines into invalidRows without guessing', async () => {
    const good = row({ number: 1, findingsCount: 2 });
    const badJson = '{not json';
    const offContract = { ...row({ number: 2 }), v: 2 };
    const wrongKey = { ...row({ number: 3 }), key: 'bogus' };
    await writeFile(journal, [JSON.stringify(good), badJson, JSON.stringify(offContract), JSON.stringify(wrongKey), '', JSON.stringify(row({ number: 4 }))].join('\n'));
    const report = await readDevinReviewSignalReport({ journalPath: journal });
    expect(report.journal.invalidRows).toBe(3);
    expect(report.totals!.observations).toBe(2);
  });

  it('reports truncation as a stated lower bound', async () => {
    // One row, then pad the file past a tiny injected bound so the tail cuts it.
    const lines = [row({ number: 1, findingsCount: 1 }), row({ number: 2, findingsCount: 4, at: '2026-11-22T00:00:00.000Z' })];
    await writeFile(journal, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    const { statSync } = await import('node:fs');
    const size = statSync(journal).size;
    const report = await readDevinReviewSignalReport({ journalPath: journal, maxBytes: Math.floor(size / 2) });
    expect(report.journal.state).toBe('read');
    expect(report.journal.truncated).toBe(true);
    // The retained tail holds at most the newest row — counts are a lower bound.
    expect(report.totals!.observations).toBeLessThanOrEqual(1);
  });

  it('caps breakdown lists while keeping true distinct totals', async () => {
    const many = DEVIN_REVIEW_SIGNAL_REPORT_MAX_GROUPS + 5;
    const lines: Record<string, unknown>[] = [];
    for (let i = 0; i < many; i += 1) {
      lines.push(row({
        number: i + 1,
        headSha: sha(i + 1),
        repo: `owner/repo-${i}`,
        findingsCount: i % 3 === 0 ? 1 : 0,
        engine: `engine-${i}`,
      }));
    }
    await writeFile(journal, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    const report = await readDevinReviewSignalReport({ journalPath: journal });
    expect(report.repoTotal).toBe(many);
    expect(report.repos.length).toBe(DEVIN_REVIEW_SIGNAL_REPORT_MAX_GROUPS);
    expect(report.producerTotal).toBe(many);
    expect(report.producers.length).toBe(DEVIN_REVIEW_SIGNAL_REPORT_MAX_GROUPS);
    // Every producer tuple here carries one findings row — ordering falls to engine name.
    expect(report.producers[0]!.engine).toBe('engine-0');
  });

  it('treats a refused row as gate evidence only — never findings', async () => {
    await writeFile(journal, [
      row({ number: 1, state: 'refused', reason: 'duplicate' }),
      row({ number: 2, state: 'refused', reason: 'disabled' }),
    ].map((l) => JSON.stringify(l)).join('\n') + '\n');
    const report = await readDevinReviewSignalReport({ journalPath: journal });
    const t = report.totals!;
    expect(t.observations).toBe(2);
    expect(t.triggered).toBe(0);
    expect(t.refused).toBe(2);
    expect(t.findingsRows).toBe(0);
    expect(t.findingsTotal).toBe(0);
    expect(report.producers).toEqual([]);
    expect(report.refusals.map((r) => r.reason).sort()).toEqual(['disabled', 'duplicate']);
  });
});
