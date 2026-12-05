import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  outsidePrHourlyCounts,
  recordLeaderBoard,
} from '../src/core/fleet/leader-board.js';
import { readFleetBoard } from '../src/core/fleet/leader-journal.js';
import type {
  OutsidePrClosedJournalRow,
  OutsidePrOutcomeJournalRow,
} from '../src/core/fleet/outside-pr-outcome-ledger.js';

const NOW_MS = Date.parse('2026-11-19T12:00:00Z');
const at = (iso: string) => new Date(Date.parse(iso)).toISOString();

const outcome = (repo: string, number: number, mergedAt: string) =>
  ({ repo, number, mergedAt }) as OutsidePrOutcomeJournalRow;
const closure = (repo: string, number: number, closedAt: string) =>
  ({ repo, number, closedAt }) as OutsidePrClosedJournalRow;

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'leader-board-outside-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const outcomeLine = (repo: string, number: number, mergedAt: string, reverted = 'no') =>
  JSON.stringify({
    v: 1, kind: 'fleet.outside-pr-outcome.v1', at: mergedAt, repo, number,
    title: 'fixture', author: 'dev', agent: 'codex', model: null, mergedAt,
    createdAt: null, reviews: null, ci: null, diff: null, areas: null, reverted,
  });
const closedLine = (repo: string, number: number, closedAt: string) =>
  JSON.stringify({
    v: 1, kind: 'fleet.outside-pr-closed.v1', at: closedAt, repo, number,
    title: 'fixture', author: 'dev', agent: null, model: null, closedAt,
    createdAt: null, reviews: null, ci: null, diff: null, areas: null,
  });

describe('outsidePrHourlyCounts', () => {
  it('counts in-window merges and unmerged closures, skipping out-of-window and superseded rows', () => {
    const outcomes = [
      outcome('ashlr/phantom', 1, at('2026-11-19T11:30:00Z')),   // in window
      outcome('ashlr/phantom', 2, at('2026-11-19T10:00:00Z')),   // older than the hour
      outcome('ashlr/phantom', 3, at('2026-11-19T12:00:30Z')),   // inside the 60s skew
      outcome('ashlr/phantom', 4, at('2026-11-19T12:02:00Z')),   // past the skew
      outcome('ashlr/phantom', 5, at('2026-11-19T11:55:00Z')),   // merge superseding #5's close
      outcome('ashlr/phantom', 6, at('2026-11-19T11:10:00Z')),   // merge stamped before #6's close
      outcome('ashlr/phantom', 7, 'garbage'),                      // unparseable stamp
    ];
    const closures = [
      closure('ashlr/phantom', 8, at('2026-11-19T11:45:00Z')),   // plain unmerged close
      closure('ashlr/phantom', 5, at('2026-11-19T11:50:00Z')),   // close→reopen→merge: superseded
      closure('ashlr/phantom', 6, at('2026-11-19T11:20:00Z')),   // merge stamp precedes the close
      closure('ashlr/phantom', 9, at('2026-11-19T09:00:00Z')),   // older than the hour
      closure('ashlr/phantom', 10, 'garbage'),                     // unparseable stamp
    ];
    expect(outsidePrHourlyCounts(outcomes, closures, NOW_MS)).toEqual({ merges: 4, closed: 2 });
  });

  it('reports zero for an empty journal window, never a guessed count', () => {
    expect(outsidePrHourlyCounts([], [], NOW_MS)).toEqual({ merges: 0, closed: 0 });
  });
});

describe('leader board outside section', () => {
  it('records trailing-hour outside merges and closures the API reader serves', async () => {
    const metrics = join(root, 'metrics');
    await mkdir(metrics, { recursive: true });
    await writeFile(join(metrics, 'outside-pr-outcomes.jsonl'), [
      outcomeLine('ashlr/phantom', 100, at('2026-11-19T11:30:00Z')),
      outcomeLine('ashlr/phantom', 101, at('2026-11-19T10:00:00Z')), // outside the hour
      closedLine('ashlr/phantom', 102, at('2026-11-19T11:45:00Z')),
      closedLine('ashlr/phantom', 103, at('2026-11-19T09:00:00Z')), // outside the hour
      'not json',
    ].join('\n'));
    const recorded = await recordLeaderBoard({ runsDir: root, nowMs: NOW_MS });
    expect(recorded.wrote).toBe(true);
    expect(recorded.wrote && recorded.board.outside).toEqual({
      state: 'ok', mergesLastHour: 1, closedLastHour: 1, truncated: false,
    });
    const read = await readFleetBoard({ runsDir: root });
    expect(read.status).toBe('ok');
    expect(read.board?.outside).toEqual({
      state: 'ok', mergesLastHour: 1, closedLastHour: 1, truncated: false,
    });
  });

  it('reports a missing journal as unmeasured — null counts, never zero', async () => {
    const recorded = await recordLeaderBoard({ runsDir: root, nowMs: NOW_MS });
    expect(recorded.wrote).toBe(true);
    expect(recorded.wrote && recorded.board.outside).toEqual({
      state: 'missing', mergesLastHour: null, closedLastHour: null, truncated: false,
    });
  });
});
