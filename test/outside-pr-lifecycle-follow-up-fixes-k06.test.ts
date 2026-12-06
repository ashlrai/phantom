/** Inert fixtures only. No provider calls, credentials or real fleet state. */
import { mkdtempSync, realpathSync, rmSync, mkdirSync, chmodSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { syncOutsidePrLifecycleTelemetry } from '../src/core/metrics/outside-pr-lifecycle.js';
import { readTelemetry } from '../src/core/metrics/telemetry.js';
import { redMasterRow } from '../src/core/fleet/merge-bisect.js';

const NOW_MS = Date.parse('2026-10-28T20:00:00.000Z');
const NOW = () => new Date(NOW_MS);
const MERGED_AT = '2026-10-28T15:30:00.000Z';
const RECORDED_AT = '2026-10-28T16:00:00.000Z';

const outcome = (over: Record<string, unknown> = {}) => JSON.stringify({
  v: 1,
  kind: 'fleet.outside-pr-outcome.v1',
  at: RECORDED_AT,
  repo: 'ashlrai/phantom',
  number: 42,
  title: 'Community fix',
  author: 'ext-contributor',
  agent: 'cursor',
  model: null,
  mergedAt: MERGED_AT,
  createdAt: '2026-10-27T10:00:00.000Z',
  reviews: { decision: 'APPROVED', latest: 1 },
  ci: 'success',
  diff: { additions: 12, deletions: 3, changedFiles: 2 },
  reverted: 'no',
  ...over,
});

let directory: string;
let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };

beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
  delete process.env.ASHLR_HOME;
  delete process.env.ASHLR_RUNS_DIR;
  directory = realpathSync(mkdtempSync(join(tmpdir(), 'outside-pr-followup-')));
  chmodSync(directory, 0o700);
  const home = join(directory, 'home');
  mkdirSync(join(home, '.ashlr', 'metrics'), { recursive: true });
  chmodSync(home, 0o700);
  process.env.HOME = home;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  rmSync(directory, { recursive: true, force: true });
});

const journalRows = () => readTelemetry();

describe('syncOutsidePrLifecycleTelemetry followUpFixes', () => {
  it('counts resolved fixes only on new hub merge rows', async () => {
    const runsDir = join(directory, 'runs');
    mkdirSync(join(runsDir, 'metrics'), { recursive: true });
    const detectedMs = Date.parse('2026-10-28T17:00:00Z');
    const fix = redMasterRow({
      detectedMs, culpritSha: 'a'.repeat(40), culpritPr: 42,
      fixPr: 44, fixedMs: detectedMs + 60_000,
    });
    const unresolved = redMasterRow({
      detectedMs, culpritSha: 'b'.repeat(40), culpritPr: 43, fixPr: null, fixedMs: null,
    });
    writeFileSync(join(runsDir, 'metrics', 'red-master.jsonl'), fix + fix + unresolved);
    const journalText = [
      outcome({ reverted: 'yes' }),
      outcome({ repo: 'ashlrai/lexicon' }),
      outcome({ number: 43 }),
    ].join('\n');

    const result = await syncOutsidePrLifecycleTelemetry({ runsDir, journalText, now: NOW });
    expect(result.recorded).toBe(7);
    expect(journalRows().filter((row) => 'pr' in row && row.pr.followUpFixes !== undefined)).toEqual([
      expect.objectContaining({
        kind: 'pr.merged', pr: expect.objectContaining({ repo: 'ashlrai/phantom', number: 42, followUpFixes: 1 }),
      }),
    ]);

    const lateFix = redMasterRow({
      detectedMs, culpritSha: 'b'.repeat(40), culpritPr: 43,
      fixPr: 45, fixedMs: detectedMs + 120_000,
    });
    writeFileSync(join(runsDir, 'metrics', 'red-master.jsonl'), fix + fix + unresolved + lateFix);
    const replay = await syncOutsidePrLifecycleTelemetry({ runsDir, journalText, now: NOW });
    expect(replay.recorded).toBe(0);
    expect(replay.skippedRecorded).toBe(7);
    expect(journalRows().find((row) => row.kind === 'pr.merged' && row.pr.number === 43))
      .not.toHaveProperty('pr.followUpFixes');
  });
});
