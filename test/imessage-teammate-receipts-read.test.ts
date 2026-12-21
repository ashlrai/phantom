import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  isTeammateResponderStore,
  readTeammateResponderReceipts,
  TEAMMATE_RESPONDER_MAX_JOBS,
  TEAMMATE_RESPONDER_MAX_REPLIES,
} from '../src/core/comms/imessage-teammate-receipts.js';

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

const reply = (over: Record<string, unknown> = {}) => ({ rowid: 1, senderId: `imessage:${'a'.repeat(16)}`, state: 'claimed', at: 1, claimUntil: 2, ...over });
const job = (over: Record<string, unknown> = {}) => ({ hash: 'b'.repeat(64), id: 'RQ-DOT-phantom-12', repo: 'phantom', lane: 'claude', at: 5, state: 'queued', ...over });

function runsWith(content: string | null): string {
  const runs = mkdtempSync(join(tmpdir(), 'tm-receipts-')); roots.push(runs);
  const dir = join(runs, 'imessage');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (content !== null) writeFileSync(join(dir, 'teammate-replies.json'), content, { mode: 0o600 });
  return runs;
}

describe('isTeammateResponderStore', () => {
  it('accepts a minimal and a full store', () => {
    expect(isTeammateResponderStore({ v: 1, replies: [] })).toBe(true);
    expect(isTeammateResponderStore({ v: 1, replies: [reply({ text: 'hi', sendAttempts: 0, tries: 1, attemptedAt: 3 })], jobs: [job()], scanAfter: 0, scanCeiling: 9 })).toBe(true);
  });

  it.each([
    ['null', null],
    ['wrong version', { v: 2, replies: [] }],
    ['replies not an array', { v: 1, replies: {} }],
    ['rowid zero', { v: 1, replies: [reply({ rowid: 0 })] }],
    ['bad sender id', { v: 1, replies: [reply({ senderId: 'imessage:XYZ' })] }],
    ['unknown reply state', { v: 1, replies: [reply({ state: 'lost' })] }],
    ['non-finite claimUntil', { v: 1, replies: [reply({ claimUntil: 'x' })] }],
    ['oversized text', { v: 1, replies: [reply({ text: 'x'.repeat(4001) })] }],
    ['negative sendAttempts', { v: 1, replies: [reply({ sendAttempts: -1 })] }],
    ['zero scanCeiling', { v: 1, replies: [], scanCeiling: 0 }],
    ['negative scanAfter', { v: 1, replies: [], scanAfter: -1 }],
    ['jobs not an array', { v: 1, replies: [], jobs: 'x' }],
    ['unknown repo', { v: 1, replies: [], jobs: [job({ repo: 'elsewhere' })] }],
    ['unknown lane', { v: 1, replies: [], jobs: [job({ lane: 'nope' })] }],
    ['bad job id', { v: 1, replies: [], jobs: [job({ id: 'RQ-phantom-1' })] }],
    ['bad job hash', { v: 1, replies: [], jobs: [job({ hash: 'abc' })] }],
    ['unknown job state', { v: 1, replies: [], jobs: [job({ state: 'done' })] }],
  ])('rejects %s', (_name, value) => {
    expect(isTeammateResponderStore(value)).toBe(false);
  });

  it('enforces the row bounds exactly', () => {
    const replies = (n: number) => Array.from({ length: n }, (_, i) => reply({ rowid: i + 1 }));
    expect(isTeammateResponderStore({ v: 1, replies: replies(TEAMMATE_RESPONDER_MAX_REPLIES) })).toBe(true);
    expect(isTeammateResponderStore({ v: 1, replies: replies(TEAMMATE_RESPONDER_MAX_REPLIES + 1) })).toBe(false);
    const jobs = (n: number) => Array.from({ length: n }, () => job());
    expect(isTeammateResponderStore({ v: 1, replies: [], jobs: jobs(TEAMMATE_RESPONDER_MAX_JOBS) })).toBe(true);
    expect(isTeammateResponderStore({ v: 1, replies: [], jobs: jobs(TEAMMATE_RESPONDER_MAX_JOBS + 1) })).toBe(false);
  });
});

describe('readTeammateResponderReceipts', () => {
  it('reports a never-written store as missing with no rows', () => {
    expect(readTeammateResponderReceipts({ runsDir: runsWith(null) })).toEqual({ state: 'missing', replies: [], jobs: [] });
  });

  it('returns stored replies and jobs for a valid store', () => {
    const store = { v: 1, replies: [reply()], jobs: [job()] };
    const got = readTeammateResponderReceipts({ runsDir: runsWith(JSON.stringify(store)) });
    expect(got.state).toBe('ok');
    expect(got.replies).toEqual(store.replies);
    expect(got.jobs).toEqual(store.jobs);
  });

  it('defaults jobs to an empty list when the store has none', () => {
    const got = readTeammateResponderReceipts({ runsDir: runsWith(JSON.stringify({ v: 1, replies: [] })) });
    expect(got).toEqual({ state: 'ok', replies: [], jobs: [] });
  });

  it.each([
    ['invalid JSON', '{nope'],
    ['schema-invalid store', JSON.stringify({ v: 1, replies: [reply({ state: 'lost' })] })],
    ['oversized file', JSON.stringify({ v: 1, replies: [], pad: 'x'.repeat(1024 * 1024 + 10) })],
  ])('is unavailable, never empty-ok, for %s', (_name, text) => {
    expect(readTeammateResponderReceipts({ runsDir: runsWith(text) })).toEqual({ state: 'unavailable', replies: [], jobs: [] });
  });

  it('is unavailable when the receipts path is not a regular file', () => {
    const runs = runsWith(null);
    const real = join(runs, 'elsewhere.json');
    writeFileSync(real, JSON.stringify({ v: 1, replies: [] }), { mode: 0o600 });
    symlinkSync(real, join(runs, 'imessage', 'teammate-replies.json'));
    expect(readTeammateResponderReceipts({ runsDir: runs }).state).toBe('unavailable');
  });
});
