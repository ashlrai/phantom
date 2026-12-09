import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendJudgePlaybookPass,
  appendJudgePlaybookPassError,
  judgePlaybookPassJournalPath,
  JUDGE_PLAYBOOK_PASS_JOURNAL_RELATIVE,
} from '../src/core/improve/judge-playbook-pass-journal.js';
import type { JudgePlaybookSyncResult } from '../src/core/fleet/judge-playbook-sync.js';

let dir = '';
let journalPath = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-judge-playbook-journal-'));
  journalPath = join(dir, 'metrics', 'improve-judge-playbook-sync.jsonl');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function pass(over: Partial<JudgePlaybookSyncResult> = {}): JudgePlaybookSyncResult {
  return {
    state: 'read',
    traces: 14,
    engines: 2,
    resolved: 6,
    lessons: 1,
    written: 1,
    curated: true,
    ...over,
  };
}

async function rows(): Promise<Array<Record<string, unknown>>> {
  return (await readFile(journalPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('appendJudgePlaybookPass', () => {
  it('journals a healthy read pass as an ok heartbeat row with tallies', async () => {
    appendJudgePlaybookPass(pass(), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'ok',
      signals: [],
    });
    expect(row!['detail']).toContain('state=read');
    expect(row!['detail']).toContain('traces=14');
    expect(row!['detail']).toContain('engines=2');
    expect(row!['detail']).toContain('resolved=6');
    expect(row!['detail']).toContain('lessons=1');
    expect(row!['detail']).toContain('written=1');
    expect(row!['detail']).toContain('curated=true');
  });

  it('journals designed absences as clean heartbeat rows naming only the state', async () => {
    for (const state of ['disabled', 'missing'] as const) {
      await rm(journalPath, { force: true });
      appendJudgePlaybookPass(pass({
        state,
        traces: 0, engines: 0, resolved: 0, lessons: 0, written: 0, curated: false,
      }), { journalPath });
      const [row] = await rows();
      expect(row).toMatchObject({ state: 'ok', signals: [] });
      expect(row!['detail']).toBe(`state=${state}`);
      // The zero-filled tallies are untrusted — never printed as measured.
      expect(row!['detail']).not.toContain('traces=0');
      expect(row!['detail']).not.toContain('lessons=0');
    }
  });

  it('signals a degraded trace read without printing its zeroed tallies', async () => {
    appendJudgePlaybookPass(pass({
      state: 'degraded',
      traces: 0, engines: 0, resolved: 0, lessons: 0, written: 0, curated: false,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['src-traces-degraded'] });
    expect(row!['detail']).toBe('state=degraded');
    expect(row!['detail']).not.toContain('traces=0');
    expect(row!['detail']).not.toContain('written=0');
  });

  it('journals a reported error as an error row carrying the bounded failure text', async () => {
    appendJudgePlaybookPass(pass({
      state: 'error',
      error: 'trace fold exploded: nope',
      traces: 0, engines: 0, resolved: 0, lessons: 0, written: 0, curated: false,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'error', signals: ['pass-error'] });
    expect(row!['detail']).toContain('trace fold exploded');
    expect(row!['detail']).not.toContain('traces=0');
    expect(row!['detail']).not.toContain('written=0');
  });

  it('falls back to a generic error detail when the sync carried none', async () => {
    appendJudgePlaybookPass(pass({ state: 'error' }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'error', signals: ['pass-error'] });
    expect(row!['detail']).toContain('judge-playbook sync failed');
  });

  it('journals a quiet read pass with zero tallies as a clean heartbeat', async () => {
    // A 'read' over a healthy empty window IS measured — traces:0 is a
    // real count here, not the emptyResult zero-fill, so it prints.
    appendJudgePlaybookPass(pass({
      traces: 0, engines: 0, resolved: 0, lessons: 0, written: 0, curated: true,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('traces=0');
    expect(row!['detail']).toContain('curated=true');
  });

  it('scrubs and caps the detail line', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    appendJudgePlaybookPass(pass({ state: 'error', error: `saw ${token}` }), { journalPath });
    const [row] = await rows();
    expect(row!['detail']).not.toContain(token);
    expect(row!['detail']).toContain('[REDACTED]');
  });
});

describe('appendJudgePlaybookPassError', () => {
  it('journals a thrown pass as an error row with pass-error', async () => {
    appendJudgePlaybookPassError('module blew up: nope', { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'error',
      signals: ['pass-error'],
    });
    expect(row!['detail']).toContain('module blew up');
  });
});

describe('judgePlaybookPassJournalPath', () => {
  it('resolves under the runs dir metrics path', () => {
    expect(judgePlaybookPassJournalPath('/tmp/runs')).toBe(join('/tmp/runs', JUDGE_PLAYBOOK_PASS_JOURNAL_RELATIVE));
  });
});
