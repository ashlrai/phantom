/**
 * `readReadyDefects` — the dispatchd-faithful dead-row scan behind the
 * unified inbox's `queue-defects` source. Hermetic: ready.tsv, prompts,
 * repo checkouts and router-queue.md all live under temp dirs.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readReadyDefects, readyDefectJobId, type ReadyQueueDefect } from '../src/core/fleet/ready-defects.js';

let runsDir: string, home: string, queueDir: string, promptsDir: string;
const roots: string[] = [];

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), 'ready-defects-')); roots.push(root);
  runsDir = join(root, 'runs'); home = join(root, 'home');
  queueDir = join(runsDir, 'queue'); promptsDir = join(queueDir, 'prompts');
  mkdirSync(promptsDir, { recursive: true });
  mkdirSync(join(home, 'Projects', 'ashlrai', 'phantom'), { recursive: true });
});
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const prompt = (name = 'job.md'): string => {
  const path = join(promptsDir, name);
  writeFileSync(path, 'work\n', { mode: 0o600 });
  return path;
};
const ready = (lines: string[]): void => {
  writeFileSync(join(queueDir, 'ready.tsv'), `${lines.join('\n')}\n`, { mode: 0o600 });
};
const read = () => readReadyDefects({ runsDir, home });

const GOOD = (id: string, extra = ''): string => `${id}\tphantom\tdevin\twork\t${prompt()}${extra}`;

describe('readReadyDefects', () => {
  it('reports a missing ready.tsv as missing with a verified zero', async () => {
    const view = await read();
    expect(view.state).toBe('missing');
    expect(view.total).toBe(0);
    expect(view.defects).toEqual([]);
  });

  it('reports a directory where ready.tsv belongs as degraded with unknown total', async () => {
    mkdirSync(join(queueDir, 'ready.tsv'));
    const view = await read();
    expect(view.state).toBe('degraded');
    expect(view.total).toBeNull();
    expect(view.defects).toEqual([]);
  });

  it('finds no defects in a healthy queue — good rows, comments, blanks and parked rows', async () => {
    ready([
      '# router comment',
      '',
      GOOD('RQ-OK-1'),
      GOOD('RQ-OK-2', `\t{"preferred_lane":"devin"}`),
      'PARKED-BYHAND.devin\tRQ-PARKED\tdevin\twork\tphantom\tprompts/x.md',
      'RQ-PARKED-COL2\tphantom\tPARKED-DEP.devin\twork\t' + prompt('p.md'),
    ]);
    const view = await read();
    expect(view.state).toBe('healthy');
    expect(view.total).toBe(0);
    expect(view.defects).toEqual([]);
  });

  it('names the first failing ok-check reason per row, in dispatchd order', async () => {
    const p = prompt();
    ready([
      'only-two\tfields',                                            // 1 too-few-fields
      'bad id!\tphantom\tdevin\twork\t' + p,                        // 2 bad-job-id
      'RQ-TIER\tphantom\tdevin\tWORK\t' + p,                        // 3 unknown-tier (case-sensitive)
      'RQ-PATH\ta/b\tdevin\twork\t' + p,                             // 4 repo-path
      'RQ-NOREPO\tghost\tdevin\twork\t' + p,                         // 5 repo-missing
      'RQ-NOPROMPT\tphantom\tdevin\twork\t' + join(promptsDir, 'nope.md'), // 6 prompt-missing
      'RQ-OUTSIDE\tphantom\tdevin\twork\t/tmp/elsewhere.md',         // 7 prompt-missing
      GOOD('RQ-FINE'),                                               // 8 healthy
    ]);
    const view = await read();
    expect(view.state).toBe('healthy');
    expect(view.total).toBe(7);
    expect(view.defects.map(d => [d.line, d.reason])).toEqual([
      [1, 'too-few-fields'], [2, 'bad-job-id'], [3, 'unknown-tier'], [4, 'repo-path'],
      [5, 'repo-missing'], [6, 'prompt-missing'], [7, 'prompt-missing'],
    ]);
    expect(view.defects[4]).toMatchObject({ id: 'RQ-NOREPO', repo: 'ghost', tier: 'work' });
  });

  it('treats a checkout reached through .. exactly like dispatchd — isdir resolves it', async () => {
    ready([`RQ-DOTDOT\t..\tdevin\twork\t${prompt()}`]);
    const view = await read();
    // dispatchd's isdir('~/Projects/ashlrai/..') is true and '..' has no '/',
    // so the row is a candidate — faithful means not a defect here.
    expect(view.total).toBe(0);
  });

  it('rejects spec-less rows whose lane cell is not a lane id, like bare requirements', async () => {
    ready([`RQ-LANE\tphantom\tCLAUDE\twork\t${prompt()}`]);
    const view = await read();
    expect(view.defects).toEqual([expect.objectContaining({ id: 'RQ-LANE', reason: 'invalid-requirements' })]);
  });

  it('resolves spec-less rows through the router-queue.md envelope like the routed pass', async () => {
    writeFileSync(join(queueDir, 'router-queue.md'),
      '- ROUTER RQ-ENV (preferred_lane=CLAUDE, tier=work): do the thing\n', { mode: 0o600 });
    ready([`RQ-ENV\tphantom\tdevin\twork\t${prompt()}`]);
    const view = await read();
    // The envelope's preferred_lane replaces the spec wholesale — 'CLAUDE' is
    // not a lane id, so from_envelope/requirements rejects: dead work.
    expect(view.defects).toEqual([expect.objectContaining({ id: 'RQ-ENV', reason: 'invalid-requirements' })]);
  });

  it('accepts a spec-less row whose envelope names a valid lane', async () => {
    writeFileSync(join(queueDir, 'router-queue.md'),
      '- ROUTER RQ-ENV2 (preferred_lane=codex-local, tier=work): do the thing\n', { mode: 0o600 });
    ready([`RQ-ENV2\tphantom\tdevin\twork\t${prompt()}`]);
    const view = await read();
    expect(view.total).toBe(0);
  });

  it('validates the requirements cell of six-column rows like work_market.requirements', async () => {
    const p = prompt();
    ready([
      `RQ-BADKEY\tphantom\tdevin\twork\t${p}\t{"bogus":1}`,
      `RQ-BADJSON\tphantom\tdevin\twork\t${p}\tnot-json`,
      `RQ-NULLSPEC\tphantom\tdevin\twork\t${p}\tnull`,
      `RQ-GOODSPEC\tphantom\tdevin\twork\t${p}\t{"preferred_lane":"devin","needs":["git"]}`,
      `RQ-EXTRA\tphantom\tdevin\twork\t${p}\t{"preferred_lane":"devin"}\tignored-extra`,
    ]);
    const view = await read();
    expect(view.defects.map(d => [d.id, d.reason])).toEqual([
      ['RQ-BADKEY', 'invalid-requirements'], ['RQ-BADJSON', 'invalid-requirements'],
      ['RQ-NULLSPEC', 'invalid-requirements'],
    ]);
  });

  it('caps stored defects while total still counts every row found', async () => {
    const lines = Array.from({ length: 520 }, (_, i) => `bad id ${i}`);
    ready(lines);
    const view = await read();
    expect(view.state).toBe('healthy');
    expect(view.total).toBe(520);
    expect(view.defects).toHaveLength(500);
    expect(view.defects[0]).toMatchObject({ line: 1, reason: 'too-few-fields' });
    expect(view.defects[499]).toMatchObject({ line: 500 });
  });
});

describe('readyDefectJobId', () => {
  const defect = (over: Partial<ReadyQueueDefect>): ReadyQueueDefect => ({
    line: 1, id: 'RQ-X', repo: null, tier: null, reason: 'repo-missing', ...over,
  });
  it('cites only dispatchd-valid non-status first cells', () => {
    expect(readyDefectJobId(defect({ id: 'RQ-X' }))).toBe('RQ-X');
    expect(readyDefectJobId(defect({ id: 'READY' }))).toBeNull();
    expect(readyDefectJobId(defect({ id: 'bad id' }))).toBeNull();
    expect(readyDefectJobId(defect({ id: null }))).toBeNull();
    // dispatchd's JID is looser than lane-console's JOB_ID — a leading-dot id
    // still launches, so it is still citable.
    expect(readyDefectJobId(defect({ id: '.dot' }))).toBe('.dot');
  });
});
