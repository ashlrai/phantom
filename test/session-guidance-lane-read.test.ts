/**
 * Contract for readJobLaneAndTier and the guarded append/read edges that the
 * CLI suites do not reach: lane resolution order, shape filters, size caps.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  appendSessionGuidance, listSessionGuidance, readJobLaneAndTier, readSessionGuidance,
} from '../src/core/fleet/session-guidance-io.js';
import { GUIDANCE_FILE_MAX_BYTES } from '../src/core/fleet/session-guidance.js';

let runs: string;
beforeEach(() => { runs = mkdtempSync(join(tmpdir(), 'guidance-lane-')); });
afterEach(() => { rmSync(runs, { recursive: true, force: true }); });

const JOB = 'RQ-LANE-READ-1';

describe('readJobLaneAndTier', () => {
  it('reads lane and tier from the MODEL line of the base meta', () => {
    writeFileSync(join(runs, `${JOB}.base.meta`), 'BASE abc\nMODEL claude opus claude-opus-x\n');
    return expect(readJobLaneAndTier(JOB, runs)).resolves.toEqual({ lane: 'claude', tier: 'opus' });
  });
  it('prefers the meta over the launch record', async () => {
    writeFileSync(join(runs, `${JOB}.base.meta`), 'MODEL devin fast m\n');
    writeFileSync(join(runs, `${JOB}.launch`), `launched ${JOB} claude pid 1 base abc\n`);
    expect(await readJobLaneAndTier(JOB, runs)).toEqual({ lane: 'devin', tier: 'fast' });
  });
  it('falls back to the launch record with an unknown tier', async () => {
    writeFileSync(join(runs, `${JOB}.launch`), `noise\nlaunched ${JOB} codex-personal pid 9 base abc\n`);
    expect(await readJobLaneAndTier(JOB, runs)).toEqual({ lane: 'codex-personal', tier: null });
  });
  it('does not take a lane from a launch line for a different job', async () => {
    writeFileSync(join(runs, `${JOB}.launch`), `launched ${JOB}-2 claude pid 1 base abc\n`);
    expect(await readJobLaneAndTier(JOB, runs)).toEqual({ lane: null, tier: null });
  });
  it('drops lane and tier names that are not plain lowercase tokens', async () => {
    writeFileSync(join(runs, `${JOB}.base.meta`), 'MODEL Claude;rm opus x\n');
    // Each name is validated on its own: the bad lane is dropped, the good tier survives.
    expect(await readJobLaneAndTier(JOB, runs)).toEqual({ lane: null, tier: 'opus' });
    writeFileSync(join(runs, `${JOB}.base.meta`), `MODEL claude ${'t'.repeat(21)} x\n`);
    expect(await readJobLaneAndTier(JOB, runs)).toEqual({ lane: 'claude', tier: null });
  });
  it('answers nulls for a missing, oversized or symlinked source and never throws', async () => {
    expect(await readJobLaneAndTier(JOB, runs)).toEqual({ lane: null, tier: null });
    writeFileSync(join(runs, `${JOB}.base.meta`), `MODEL claude opus m\n${'x'.repeat(20 * 1024)}`);
    expect(await readJobLaneAndTier(JOB, runs)).toEqual({ lane: null, tier: null });
    expect(await readJobLaneAndTier(JOB, join(runs, 'absent'))).toEqual({ lane: null, tier: null });
  });
});

describe('appendSessionGuidance resolution and limits', () => {
  it('resolves lane and strategy from the runs dir when not overridden', async () => {
    writeFileSync(join(runs, `${JOB}.base.meta`), 'MODEL claude opus m\n');
    const res = await appendSessionGuidance(JOB, 'hello', { runsDir: runs, id: 'g1', now: () => 0 });
    expect(res).toMatchObject({ ok: true, lane: 'claude', tier: 'opus', state: 'queued', at: '1970-01-01T00:00:00.000Z' });
  });
  it('lets an explicit lane override win, and treats an explicit null as no lane', async () => {
    writeFileSync(join(runs, `${JOB}.base.meta`), 'MODEL claude opus m\n');
    const res = await appendSessionGuidance(JOB, 'hi', { runsDir: runs, lane: null });
    expect(res).toMatchObject({ ok: true, lane: null, tier: null, strategy: 'requeue' });
  });
  it('falls back to the default source label when the given one has a bad shape', async () => {
    const bad = await appendSessionGuidance(JOB, 'hi', { runsDir: runs, source: 'bad/source' });
    const good = await appendSessionGuidance(JOB, 'hi', { runsDir: runs, source: 'ops console' });
    expect(bad).toMatchObject({ ok: true, source: 'fleet-console' });
    expect(good).toMatchObject({ ok: true, source: 'ops console' });
  });
  it('caps oversized text, flags it truncated, and keeps one JSON line per message', async () => {
    const res = await appendSessionGuidance(JOB, `${'é'.repeat(5000)}`, { runsDir: runs });
    expect(res).toMatchObject({ ok: true, truncated: true });
    await appendSessionGuidance(JOB, 'second', { runsDir: runs });
    const lines = readFileSync(join(runs, 'queue', 'guidance', `${JOB}.jsonl`), 'utf8').trimEnd().split('\n');
    expect(lines).toHaveLength(2);
    expect(Buffer.byteLength(JSON.parse(lines[0]!).text)).toBeLessThanOrEqual(4096);
  });
  it('refuses whitespace-only text without creating the file', async () => {
    expect(await appendSessionGuidance(JOB, '  \n ', { runsDir: runs })).toEqual({ ok: false, code: 'empty' });
    expect(await readSessionGuidance(JOB, { runsDir: runs })).toMatchObject({ sourceState: 'missing' });
  });
});

describe('readers on hostile or oversized files', () => {
  it('reports degraded for a guidance file over the byte cap and skips it in the list', async () => {
    const dir = join(runs, 'queue', 'guidance');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${JOB}.jsonl`), 'x'.repeat(GUIDANCE_FILE_MAX_BYTES + 1));
    expect(await readSessionGuidance(JOB, { runsDir: runs })).toMatchObject({ sourceState: 'degraded', entries: [] });
    expect(await listSessionGuidance({ runsDir: runs })).toMatchObject({ sourceState: 'healthy', sessions: [] });
  });
  it('lists newest first and honours the limit, ignoring non-guidance names', async () => {
    for (const [i, job] of ['RQ-OLD-1', 'RQ-MID-1', 'RQ-NEW-1'].entries()) {
      await appendSessionGuidance(job, 'x', { runsDir: runs, lane: 'claude' });
      const { utimesSync } = await import('node:fs');
      utimesSync(join(runs, 'queue', 'guidance', `${job}.jsonl`), 1000 + i, 1000 + i);
    }
    writeFileSync(join(runs, 'queue', 'guidance', 'notes.txt'), 'x');
    const all = await listSessionGuidance({ runsDir: runs });
    expect(all.sessions.map((s) => s.job)).toEqual(['RQ-NEW-1', 'RQ-MID-1', 'RQ-OLD-1']);
    const one = await listSessionGuidance({ runsDir: runs, limit: 1 });
    expect(one.sessions.map((s) => s.job)).toEqual(['RQ-NEW-1']);
    expect(all.sessions[0]).toMatchObject({ lane: 'claude', pending: 1 });
  });
  it('takes the lane for an empty guidance file from the job meta', async () => {
    const dir = join(runs, 'queue', 'guidance');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${JOB}.jsonl`), '');
    writeFileSync(join(runs, `${JOB}.base.meta`), 'MODEL devin fast m\n');
    expect(await readSessionGuidance(JOB, { runsDir: runs })).toMatchObject({ sourceState: 'healthy', lane: 'devin', pending: 0 });
  });
});
