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
import type { PromptArmDatasetSkips } from '../src/core/eval/prompt-arm-dataset.js';
import type { PromptEvalSyncResult } from '../src/core/eval/prompt-eval-sync.js';

let dir = '';
let journalPath = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-prompt-eval-journal-'));
  journalPath = join(dir, 'metrics', 'improve-prompt-eval.jsonl');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Every skip reason at zero — the healthy-fold baseline. */
function cleanSkips(over: Partial<PromptArmDatasetSkips> = {}): PromptArmDatasetSkips {
  return { ineligible: 0, noStamp: 0, invalidStamp: 0, unknownClass: 0, armNotInSpec: 0, duplicate: 0, ...over };
}

function pass(over: Partial<PromptEvalSyncResult> = {}): PromptEvalSyncResult {
  return {
    state: 'ok',
    considered: 14,
    emitted: 3,
    skipped: cleanSkips({ ineligible: 9, noStamp: 2 }),
    datasetJobs: 3,
    measuredClasses: 1,
    unmeasuredClasses: 1,
    promoted: 1,
    held: 0,
    preservedPromoted: 0,
    preservedHeld: 0,
    write: 'written',
    ...over,
  };
}

async function rows(): Promise<Array<Record<string, unknown>>> {
  return (await readFile(journalPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('appendPromptEvalPass', () => {
  it('journals a healthy pass as an ok heartbeat row with tallies and skip counts', async () => {
    appendPromptEvalPass(pass(), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'ok',
      signals: [],
    });
    expect(row!['detail']).toContain('state=ok');
    expect(row!['detail']).toContain('considered=14');
    expect(row!['detail']).toContain('emitted=3');
    expect(row!['detail']).toContain('datasetJobs=3');
    expect(row!['detail']).toContain('measuredClasses=1');
    expect(row!['detail']).toContain('write=written');
    expect(row!['detail']).toContain('skip.ineligible=9');
    expect(row!['detail']).toContain('skip.noStamp=2');
    expect(row!['detail']).toContain('skip.invalidStamp=0');
  });

  it('journals the designed empty window as a clean heartbeat — no stamped dispatches is not adverse', async () => {
    appendPromptEvalPass(pass({
      state: 'empty',
      considered: 11,
      emitted: 0,
      skipped: cleanSkips({ ineligible: 9, noStamp: 2 }),
      datasetJobs: 0,
      measuredClasses: null,
      unmeasuredClasses: null,
      promoted: null,
      held: null,
      write: 'none',
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('state=empty');
    expect(row!['detail']).toContain('emitted=0');
  });

  it('signals corrupt stamps even on an empty pass — the designed-absence settle used to hide them', async () => {
    // Every stamped record failed validation, so the fold emitted zero
    // lines and the pass reported 'empty' — which the tick ledger
    // settled 'skipped'. The journal still records the corruption.
    appendPromptEvalPass(pass({
      state: 'empty',
      considered: 4,
      emitted: 0,
      skipped: cleanSkips({ ineligible: 1, invalidStamp: 3 }),
      datasetJobs: 0,
      measuredClasses: null,
      unmeasuredClasses: null,
      promoted: null,
      held: null,
      write: 'none',
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['stamp-invalid'] });
    expect(row!['detail']).toContain('skip.invalidStamp=3');
  });

  it('signals stamps naming classes or arms the shipped spec cannot represent', async () => {
    appendPromptEvalPass(pass({
      skipped: cleanSkips({ ineligible: 8, noStamp: 2, unknownClass: 2, armNotInSpec: 1 }),
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['stamp-spec-drift'] });
    expect(row!['detail']).toContain('skip.unknownClass=2');
    expect(row!['detail']).toContain('skip.armNotInSpec=1');
  });

  it('signals an eval that measured zero classes over a real dataset', async () => {
    appendPromptEvalPass(pass({
      measuredClasses: 0,
      unmeasuredClasses: 2,
      promoted: 0,
      held: 0,
      preservedPromoted: 1,
      preservedHeld: 1,
      write: 'duplicate',
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['eval-unmeasured'] });
    expect(row!['detail']).toContain('measuredClasses=0');
    expect(row!['detail']).toContain('unmeasuredClasses=2');
    expect(row!['detail']).toContain('preservedPromoted=1');
  });

  it('does not signal eval-unmeasured on partial measurement, an empty dataset, or unreached eval tallies', async () => {
    const clean = async (result: PromptEvalSyncResult): Promise<Record<string, unknown>> => {
      await rm(journalPath, { force: true });
      appendPromptEvalPass(result, { journalPath });
      const [row] = await rows();
      return row!;
    };
    // Some classes measured — the pipeline is alive.
    let row = await clean(pass({ measuredClasses: 1, unmeasuredClasses: 3 }));
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    // No dataset lines — 'empty' never reaches the eval.
    row = await clean(pass({
      state: 'empty', emitted: 0, datasetJobs: 0,
      measuredClasses: null, unmeasuredClasses: null,
      promoted: null, held: null, write: 'none',
    }));
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    // A pre-fold abort reports null tallies — unknown is not unmeasured.
    row = await clean(pass({
      state: 'skipped', considered: null, emitted: null, skipped: null,
      datasetJobs: null, measuredClasses: null, unmeasuredClasses: null,
      promoted: null, held: null, write: 'none',
    }));
    expect(row).toMatchObject({ state: 'ok', signals: [] });
  });

  it('journals a reported error as an error row without zeroed tallies', async () => {
    appendPromptEvalPass(pass({
      state: 'error',
      considered: null, emitted: null, skipped: null, datasetJobs: null,
      measuredClasses: null, unmeasuredClasses: null, promoted: null, held: null,
      write: 'none',
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'error', signals: ['pass-error'] });
    // The sync reports no error text and its tallies are untrusted
    // defaults — they must not print as measured.
    expect(row!['detail']).toContain('state:\'error\'');
    expect(row!['detail']).not.toContain('considered=');
    expect(row!['detail']).not.toContain('preservedPromoted=');
  });

  it('scrubs and caps the detail line', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    // The thrown-pass path takes caller error text verbatim.
    appendPromptEvalPassError(`saw ${token}`, { journalPath });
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
