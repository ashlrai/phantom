import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendPromptEvalPass,
  appendPromptEvalPassError,
  promptEvalPassJournalPath,
  PROMPT_EVAL_PASS_JOURNAL_RELATIVE,
} from '../src/core/improve/prompt-eval-pass-journal.js';
import type { PromptEvalSyncResult } from '../src/core/eval/prompt-eval-sync.js';

let dir = '';
let journalPath = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-prompt-eval-journal-'));
  journalPath = join(dir, 'metrics', 'improve-prompt-eval-sync.jsonl');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function pass(over: Partial<PromptEvalSyncResult> = {}): PromptEvalSyncResult {
  return {
    state: 'ok',
    considered: 140,
    emitted: 8,
    skipped: { ineligible: 100, noStamp: 30, invalidStamp: 0, unknownClass: 2, armNotInSpec: 0, duplicate: 0 },
    datasetJobs: 8,
    measuredClasses: 0,
    unmeasuredClasses: 3,
    promoted: 0,
    held: 0,
    preservedPromoted: 1,
    preservedHeld: 2,
    write: 'duplicate',
    ...over,
  };
}

async function rows(): Promise<Array<Record<string, unknown>>> {
  return (await readFile(journalPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('appendPromptEvalPass', () => {
  it('journals a healthy pass as an ok heartbeat row with tallies and the write decision', async () => {
    appendPromptEvalPass(pass(), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'ok',
      signals: [],
    });
    expect(row!['detail']).toContain('state=ok');
    expect(row!['detail']).toContain('write=duplicate');
    expect(row!['detail']).toContain('considered=140');
    expect(row!['detail']).toContain('emitted=8');
    expect(row!['detail']).toContain('datasetJobs=8');
    expect(row!['detail']).toContain('measured=0');
    expect(row!['detail']).toContain('unmeasured=3');
    expect(row!['detail']).toContain('promoted=0');
    expect(row!['detail']).toContain('held=0');
    expect(row!['detail']).toContain('preserved=1:2');
    expect(row!['detail']).toContain('skips=ineligible:100,noStamp:30,unknownClass:2');
  });

  it('journals designed absences as clean heartbeat rows with no signal', async () => {
    // 'empty' — the fold emitted no dataset lines on an unstamped fleet.
    appendPromptEvalPass(pass({
      state: 'empty', considered: 12, emitted: 0, skipped: { ineligible: 2, noStamp: 10, invalidStamp: 0, unknownClass: 0, armNotInSpec: 0, duplicate: 0 },
      datasetJobs: 0, measuredClasses: null, unmeasuredClasses: null, promoted: null, held: null,
      preservedPromoted: 0, preservedHeld: 0, write: 'none',
    }), { journalPath });
    let [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('state=empty');
    expect(row!['detail']).toContain('write=none');
    expect(row!['detail']).toContain('skips=ineligible:2,noStamp:10');

    // 'skipped' — an aborted pass that still reported.
    await rm(journalPath);
    appendPromptEvalPass(pass({
      state: 'skipped', considered: null, emitted: null, skipped: null,
      datasetJobs: null, measuredClasses: null, unmeasuredClasses: null, promoted: null, held: null,
      preservedPromoted: 0, preservedHeld: 0, write: 'none',
    }), { journalPath });
    [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('state=skipped');
    expect(row!['detail']).not.toContain('skips=');
  });

  it('signals invalid-stamps when the fold declines stamped records as corrupt', async () => {
    appendPromptEvalPass(pass({
      skipped: { ineligible: 100, noStamp: 30, invalidStamp: 3, unknownClass: 2, armNotInSpec: 0, duplicate: 1 },
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['invalid-stamps'] });
    expect(row!['detail']).toContain('skips=ineligible:100,noStamp:30,invalidStamp:3,unknownClass:2,dup:1');

    // The tally fires on a designed-absence pass too — corrupt stamps
    // starve the eval whether or not any lines emitted.
    await rm(journalPath);
    appendPromptEvalPass(pass({
      state: 'empty', emitted: 0, datasetJobs: 0,
      skipped: { ineligible: 0, noStamp: 0, invalidStamp: 2, unknownClass: 0, armNotInSpec: 0, duplicate: 0 },
    }), { journalPath });
    const [row2] = await rows();
    expect(row2).toMatchObject({ state: 'degraded', signals: ['invalid-stamps'] });
  });

  it('journals a reported error as an error row without zeroed tallies', async () => {
    appendPromptEvalPass(pass({
      state: 'error',
      error: 'trajectory store exploded: nope',
      considered: null, emitted: null, skipped: null,
      datasetJobs: null, measuredClasses: null, unmeasuredClasses: null, promoted: null, held: null,
      preservedPromoted: 0, preservedHeld: 0, write: 'none',
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'error', signals: ['pass-error'] });
    expect(row!['detail']).toContain('trajectory store exploded');
    expect(row!['detail']).not.toContain('considered=');
    expect(row!['detail']).not.toContain('emitted=');
  });

  it('scrubs and caps the detail line', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    appendPromptEvalPass(pass({ state: 'error', error: `saw ${token}` }), { journalPath });
    const [row] = await rows();
    expect(row!['detail']).not.toContain(token);
    expect(row!['detail']).toContain('[REDACTED]');
  });
});

describe('appendPromptEvalPassError', () => {
  it('journals a thrown pass as an error row with pass-error', async () => {
    appendPromptEvalPassError('module blew up: nope', { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'error',
      signals: ['pass-error'],
    });
    expect(row!['detail']).toContain('module blew up');
  });
});

describe('promptEvalPassJournalPath', () => {
  it('resolves under the runs dir metrics path', () => {
    expect(promptEvalPassJournalPath('/tmp/runs')).toBe(join('/tmp/runs', PROMPT_EVAL_PASS_JOURNAL_RELATIVE));
  });
});
