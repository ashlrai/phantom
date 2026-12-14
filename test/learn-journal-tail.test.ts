/**
 * learn journal bounded-tail reads — the shared proof-byte window in
 * readJournalTail. When a journal outgrows its read bound and the window
 * opens exactly on a line boundary, the byte before the window is '\n'
 * and the first retained line is complete: it must be kept, not dropped
 * with the partial-prefix discard. A window opening mid-line still drops
 * the partial prefix. HOME is isolated by test/setup/home.ts.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  knowledgeRunsPath,
  learnHome,
  learnPrunedPath,
  NIGHTLY_RETRO_READ_BYTES,
  nightlyRetroPath,
  PRUNED_READ_BYTES,
  readKnowledgeRuns,
  readLearnPruned,
  readNightlyRetroRuns,
  readRetroSweeps,
  retroSweepsPath,
  RUNS_READ_BYTES,
  SWEEPS_READ_BYTES,
} from '../src/core/learn/retro/store.js';

const TS = '2026-12-01T00:00:00.000Z';
const NOTE_ID = 'kn_0123456789abcdef';
const RUN_ID = 'run:boundary';

interface Probe {
  state: string;
  truncated: boolean;
  kept: boolean;
}

interface JournalCase {
  name: string;
  file: string;
  maxBytes: number;
  targetLine: string;
  read: () => Promise<Probe>;
}

const CASES: JournalCase[] = [
  {
    name: 'knowledge-runs',
    file: knowledgeRunsPath(),
    maxBytes: RUNS_READ_BYTES,
    targetLine: `${JSON.stringify({ trajectoryId: RUN_ID, ids: [NOTE_ID], at: TS })}\n`,
    read: async () => {
      const r = await readKnowledgeRuns();
      return { state: r.state, truncated: r.truncated, kept: r.byNote.get(NOTE_ID)?.has(RUN_ID) === true };
    },
  },
  {
    name: 'retro-sweeps',
    file: retroSweepsPath(),
    maxBytes: SWEEPS_READ_BYTES,
    targetLine: `${JSON.stringify({ v: 1, sweptAt: TS, created: 1, candidates: 0, modelRefined: 0, unavailable: [] })}\n`,
    read: async () => {
      const r = await readRetroSweeps();
      return { state: r.state, truncated: r.truncated, kept: r.rows.some((row) => row.sweptAt === TS && row.created === 1) };
    },
  },
  {
    name: 'nightly-retro',
    file: nightlyRetroPath(),
    maxBytes: NIGHTLY_RETRO_READ_BYTES,
    targetLine: `${JSON.stringify({ v: 1, at: TS, status: 'completed', jobs: 3, reviews: 1, proposals: 0 })}\n`,
    read: async () => {
      const r = await readNightlyRetroRuns();
      return { state: r.state, truncated: r.truncated, kept: r.rows.some((row) => row.status === 'completed' && row.jobs === 3) };
    },
  },
  {
    name: 'pruned',
    file: learnPrunedPath(),
    maxBytes: PRUNED_READ_BYTES,
    targetLine: `${JSON.stringify({ v: 1, at: TS, kind: 'retros', dropped: 1, items: [] })}\n`,
    read: async () => {
      const r = await readLearnPruned();
      return { state: r.state, truncated: r.truncated, kept: r.rows.some((row) => row.kind === 'retros' && row.dropped === 1) };
    },
  },
];

/**
 * File of exactly maxBytes + 1 bytes whose tail window opens on a line
 * boundary: a '\n' head byte, then the complete target line, then blank
 * lines filling the rest of the window. The proof byte before the window
 * is that head '\n', so the target line is the first retained record.
 */
function boundaryFile(maxBytes: number, targetLine: string): string {
  return '\n' + targetLine + '\n'.repeat(maxBytes - Buffer.byteLength(targetLine));
}

/**
 * File whose tail window opens inside a partial line: 'x' padding, a
 * newline, the complete target line, then blank lines. The partial 'x'
 * run is dropped and the target line is the first retained record.
 */
function midlineFile(maxBytes: number, targetLine: string): string {
  const head = 'x'.repeat(64);
  const tail = '\n'.repeat(maxBytes - 33 - Buffer.byteLength(targetLine));
  return `${head}\n${targetLine}${tail}`;
}

beforeEach(() => {
  rmSync(learnHome(), { recursive: true, force: true });
});

describe('learn journal bounded-tail reads', () => {
  for (const journal of CASES) {
    it(`${journal.name}: keeps the first retained line when the window opens on a line boundary`, async () => {
      const content = boundaryFile(journal.maxBytes, journal.targetLine);
      expect(Buffer.byteLength(content)).toBe(journal.maxBytes + 1);
      mkdirSync(dirname(journal.file), { recursive: true });
      writeFileSync(journal.file, content, { mode: 0o600 });
      const probe = await journal.read();
      expect(probe.state).toBe('read');
      expect(probe.truncated).toBe(true);
      expect(probe.kept).toBe(true);
    });

    it(`${journal.name}: still drops a partial first line when the window opens mid-line`, async () => {
      const content = midlineFile(journal.maxBytes, journal.targetLine);
      expect(Buffer.byteLength(content)).toBe(journal.maxBytes + 32);
      mkdirSync(dirname(journal.file), { recursive: true });
      writeFileSync(journal.file, content, { mode: 0o600 });
      const probe = await journal.read();
      expect(probe.state).toBe('read');
      expect(probe.truncated).toBe(true);
      expect(probe.kept).toBe(true);
    });
  }
});
