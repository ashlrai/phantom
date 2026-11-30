/** Inert fixtures only. No provider calls, native profiles or credentials. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { metaModelNames, syncModelCapsFromJobsLedger } from '../src/core/fleet/model-cap-sync.js';
import { modelCapsPath, readModelCaps } from '../src/core/fleet/model-caps.js';

const NOW_MS = Date.parse('2026-10-28T20:00:00.000Z');
const NOW = () => new Date(NOW_MS);
const TS = '2026-10-28T19:00:00.000Z';

const line = (row: Record<string, unknown>): string => JSON.stringify(row);
const launch = (job: string, ts = TS, lane = 'claude', model: string | null = 'opus') =>
  line({ event: 'launch', job, lane, tier: 'work', ...(model === null ? {} : { model }), ts });
const finish = (job: string, empty: boolean | null, ts = TS, lane = 'claude') =>
  line({ event: 'finish', job, lane, ...(empty === null ? {} : { empty }), ts });

const CAPS_FILE = 'metrics/model-caps.json';
const FABLE_LOG = "You've reached your Fable limit. Try again at 2026-10-28T21:00:00Z";

const readCaps = async (runsDir: string) => readModelCaps(runsDir);

describe('syncModelCapsFromJobsLedger', () => {
  let directory: string;
  let runsDir: string;

  beforeEach(() => {
    directory = realpathSync(mkdtempSync(join(tmpdir(), 'model-cap-sync-')));
    runsDir = join(directory, 'runs');
    mkdirSync(join(runsDir, 'metrics'), { recursive: true });
  });
  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  const writeJobs = (text: string) => writeFileSync(join(runsDir, 'metrics', 'jobs.jsonl'), text, { mode: 0o600 });
  const writeLog = (job: string, text: string) => writeFileSync(join(runsDir, `${job}.log`), text, { mode: 0o600 });
  const writeMeta = (job: string, text: string) => writeFileSync(join(runsDir, `${job}.base.meta`), text, { mode: 0o600 });

  it('records a model cap from a finished worker log, stamped with the finish time', async () => {
    writeJobs([launch('RQ-A'), finish('RQ-A', true)].join('\n') + '\n');
    writeLog('RQ-A', `work log tail\n${FABLE_LOG}`);

    const out = await syncModelCapsFromJobsLedger({ runsDir, now: NOW });
    expect(out).toMatchObject({
      state: 'read', capsState: 'missing', truncated: false,
      candidates: 1, processed: 1, deferred: 0, capsFound: 1, wrote: true,
    });
    const caps = await readCaps(runsDir);
    expect(caps).toEqual([{
      model: 'fable', lane: 'claude', source: 'worker-log',
      capped_at: new Date(Date.parse(TS)).toISOString(), reset_at: '2026-10-28T21:00:00Z',
    }]);
  });

  it('records nothing for plan-wide or model-less limit wording', async () => {
    writeJobs([finish('RQ-PLAN', true), finish('RQ-RATE', true)].join('\n') + '\n');
    writeLog('RQ-PLAN', "You've reached your usage limit. Try again later.");
    writeLog('RQ-RATE', 'Error: rate limit exceeded, slow down.');

    const out = await syncModelCapsFromJobsLedger({ runsDir, now: NOW });
    expect(out).toMatchObject({ state: 'read', candidates: 2, capsFound: 0, wrote: false });
    expect(await readCaps(runsDir)).toEqual([]);
    expect(existsSync(modelCapsPath(runsDir))).toBe(false);
  });

  it('clears a mark on a later explicit non-empty finish, naming the model from .base.meta', async () => {
    writeFileSync(join(runsDir, CAPS_FILE), JSON.stringify({
      schema: 'model-caps.v1',
      caps: [{ model: 'fable', lane: 'claude', source: 'worker-log', capped_at: '2026-10-28T18:00:00.000Z', reset_at: null }],
    }) + '\n', { mode: 0o600 });
    writeJobs([launch('RQ-OK'), finish('RQ-OK', false)].join('\n') + '\n');
    writeLog('RQ-OK', 'all tests pass, diff produced');
    writeMeta('RQ-OK', 'BASE work\nSUBLANE claude:fable\nMODEL claude work claude-fable-5-2 default\n');

    const out = await syncModelCapsFromJobsLedger({ runsDir, now: NOW });
    expect(out).toMatchObject({ candidates: 1, capsFound: 0, clearsApplied: 1, wrote: true });
    expect(await readCaps(runsDir)).toEqual([]);
  });

  it('falls back to the launch row sublane over the configured model when meta is gone', async () => {
    writeFileSync(join(runsDir, CAPS_FILE), JSON.stringify({
      schema: 'model-caps.v1',
      caps: [
        { model: 'fable', lane: 'claude', source: 'worker-log', capped_at: '2026-10-28T18:00:00.000Z', reset_at: null },
        { model: 'opus', lane: 'claude', source: 'worker-log', capped_at: '2026-10-28T18:00:00.000Z', reset_at: null },
      ],
    }) + '\n', { mode: 0o600 });
    // Fable override fired: sublane says fable ran, model still records the opus intent.
    writeJobs([line({ event: 'launch', job: 'RQ-OK', lane: 'claude', tier: 'work', model: 'opus', sublane: 'fable', ts: TS }),
      finish('RQ-OK', false)].join('\n') + '\n');
    writeLog('RQ-OK', 'diff produced, tests green');

    const out = await syncModelCapsFromJobsLedger({ runsDir, now: NOW });
    expect(out.clearsApplied).toBe(1);
    const caps = await readCaps(runsDir);
    expect(caps?.map(cap => cap.model)).toEqual(['opus']);
  });

  it('keeps a cap recorded after the success and clears one recorded before it', async () => {
    const early = '2026-10-28T18:00:00.000Z';
    const late = '2026-10-28T19:30:00.000Z';
    writeJobs([
      launch('RQ-CAP', late), finish('RQ-CAP', true, late),
      launch('RQ-OK', early), finish('RQ-OK', false, early),
    ].join('\n') + '\n');
    writeLog('RQ-CAP', FABLE_LOG);
    writeLog('RQ-OK', 'clean run');
    writeMeta('RQ-OK', 'MODEL claude work fable default\n');
    writeMeta('RQ-CAP', 'MODEL claude work opus default\n');

    const out = await syncModelCapsFromJobsLedger({ runsDir, now: NOW });
    const caps = await readCaps(runsDir);
    // The early success clears nothing (no prior mark); the late cap stands.
    expect(out.capsFound).toBe(1);
    expect(caps?.map(cap => cap.model)).toEqual(['fable']);
    expect(caps?.[0]?.capped_at).toBe(new Date(Date.parse(late)).toISOString());
  });

  it('clears a pre-existing mark when the success finish is newer than the cap', async () => {
    writeFileSync(join(runsDir, CAPS_FILE), JSON.stringify({
      schema: 'model-caps.v1',
      caps: [{ model: 'opus', lane: 'claude', source: 'worker-log', capped_at: '2026-10-28T18:00:00.000Z', reset_at: null }],
    }) + '\n', { mode: 0o600 });
    writeJobs([launch('RQ-OK'), finish('RQ-OK', false)].join('\n') + '\n');
    writeLog('RQ-OK', 'clean run');
    writeMeta('RQ-OK', 'MODEL claude work opus default\n');

    const out = await syncModelCapsFromJobsLedger({ runsDir, now: NOW });
    expect(out.clearsApplied).toBe(1);
    expect(await readCaps(runsDir)).toEqual([]);
  });

  it('does not treat a finish row without an empty field as a success', async () => {
    writeFileSync(join(runsDir, CAPS_FILE), JSON.stringify({
      schema: 'model-caps.v1',
      caps: [{ model: 'opus', lane: 'claude', source: 'worker-log', capped_at: '2026-10-28T18:00:00.000Z', reset_at: null }],
    }) + '\n', { mode: 0o600 });
    writeJobs(finish('RQ-NOFIELD', null) + '\n');
    writeLog('RQ-NOFIELD', 'clean run');
    writeMeta('RQ-NOFIELD', 'MODEL claude work opus default\n');

    const out = await syncModelCapsFromJobsLedger({ runsDir, now: NOW });
    expect(out).toMatchObject({ candidates: 1, clearsApplied: 0, wrote: false });
    expect((await readCaps(runsDir))?.map(cap => cap.model)).toEqual(['opus']);
  });

  it('vetoes success on an EMPTY_DONE marker even when empty reads false', async () => {
    writeFileSync(join(runsDir, CAPS_FILE), JSON.stringify({
      schema: 'model-caps.v1',
      caps: [{ model: 'opus', lane: 'claude', source: 'worker-log', capped_at: '2026-10-28T18:00:00.000Z', reset_at: null }],
    }) + '\n', { mode: 0o600 });
    writeJobs(line({ event: 'finish', job: 'RQ-MARK', lane: 'claude', empty: false, state: 'EMPTY_DONE', ts: TS }) + '\n');
    writeLog('RQ-MARK', 'clean run');
    writeMeta('RQ-MARK', 'MODEL claude work opus default\n');

    const out = await syncModelCapsFromJobsLedger({ runsDir, now: NOW });
    expect(out.clearsApplied).toBe(0);
    expect((await readCaps(runsDir))?.map(cap => cap.model)).toEqual(['opus']);
  });

  it('waits for the current attempt: a finish superseded by a newer launch is not read', async () => {
    writeJobs([finish('RQ-A', true), launch('RQ-A', '2026-10-28T19:30:00.000Z')].join('\n') + '\n');
    writeLog('RQ-A', FABLE_LOG);

    const out = await syncModelCapsFromJobsLedger({ runsDir, now: NOW });
    expect(out).toMatchObject({ state: 'read', candidates: 0, capsFound: 0, wrote: false });
    expect(existsSync(modelCapsPath(runsDir))).toBe(false);
  });

  it('is idempotent: a repeated pass over the same window writes nothing', async () => {
    writeJobs([launch('RQ-A'), finish('RQ-A', true)].join('\n') + '\n');
    writeLog('RQ-A', FABLE_LOG);

    const first = await syncModelCapsFromJobsLedger({ runsDir, now: NOW });
    expect(first.wrote).toBe(true);
    const path = modelCapsPath(runsDir);
    const before = readFileSync(path, 'utf8');
    const second = await syncModelCapsFromJobsLedger({ runsDir, now: NOW });
    expect(second).toMatchObject({ candidates: 1, capsFound: 1, wrote: false });
    expect(readFileSync(path, 'utf8')).toBe(before);
  });

  it('defers candidates past the per-pass read cap to a later sync', async () => {
    writeJobs(['RQ-A', 'RQ-B', 'RQ-C'].map(id => finish(id, true)).join('\n') + '\n');
    const first = await syncModelCapsFromJobsLedger({ runsDir, now: NOW, maxReads: 2 });
    expect(first).toMatchObject({ candidates: 3, processed: 2, deferred: 1 });
    const second = await syncModelCapsFromJobsLedger({ runsDir, now: NOW, maxReads: 2 });
    expect(second.deferred).toBe(1); // newest-first: the deferred row is always the oldest
    expect(second.processed).toBe(2);
  });

  it('skips recording when the caps ledger is not a readable file', async () => {
    writeJobs(finish('RQ-A', true) + '\n');
    writeLog('RQ-A', FABLE_LOG);
    mkdirSync(join(runsDir, CAPS_FILE)); // a directory where the ledger should be
    const out = await syncModelCapsFromJobsLedger({ runsDir, now: NOW });
    expect(out).toMatchObject({ state: 'read', capsState: 'unreadable', candidates: 0, wrote: false });
  });

  it('reports a missing jobs ledger without writing', async () => {
    const out = await syncModelCapsFromJobsLedger({ runsDir, now: NOW });
    expect(out).toMatchObject({ state: 'missing', capsState: 'not-read', candidates: 0, wrote: false });
  });

  it('accepts injected ledger text and a pre-aborted signal writes nothing', async () => {
    const injected = await syncModelCapsFromJobsLedger({
      runsDir, now: NOW, jobsText: finish('RQ-A', true) + '\n',
    });
    expect(injected.state).toBe('read');
    expect(injected.candidates).toBe(1);
    const aborted = new AbortController();
    aborted.abort();
    const skipped = await syncModelCapsFromJobsLedger({
      runsDir, now: NOW, jobsText: finish('RQ-B', true) + '\n', signal: aborted.signal,
    });
    expect(skipped).toMatchObject({ state: 'read', candidates: 0, processed: 0, wrote: false });
  });
});

describe('metaModelNames', () => {
  it('reads the last SUBLANE marker and MODEL record, ignoring other lines', () => {
    const text = [
      'BASE phantom work',
      'SUBLANE claude:fable',
      'MODEL claude work claude-opus-4-5 default',
      'MODEL claude work swe-2 high',
      'SUBLANE claude:fable',
      'not a meta line',
    ].join('\n');
    expect(metaModelNames(text)).toEqual(['fable', 'swe-2']);
    expect(metaModelNames('MODEL claude work opus\n')).toEqual(['opus']);
    expect(metaModelNames('')).toEqual([]);
  });
});
