/**
 * Public contract of the shared `<job>.publish` log reader: `phm fleet
 * republish`, `phm fleet stranded` and the publish resume sweep all decide
 * "the branch was pushed, then the publisher aborted" through these exports.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findPublishAbort, PUBLISH_LOG_NAME, readPublishLogLines } from '../src/core/fleet/publish-log.js';

const BRANCH = 'codex-bridge/RQ-1';
const PUSHED = `remote: Create a pull request for '${BRANCH}' on GitHub by visiting:`;

describe('findPublishAbort', () => {
  it('finds an abort that follows the push confirmation, in both result spellings', () => {
    expect(findPublishAbort(['pushing', PUSHED, 'RESULT ABORT default-fetch'], BRANCH))
      .toEqual({ pushed: 1, line: 'RESULT ABORT default-fetch', reason: 'default-fetch' });
    expect(findPublishAbort([PUSHED, 'ABORT default-fetch'], BRANCH))
      .toEqual({ pushed: 0, line: 'ABORT default-fetch', reason: 'default-fetch' });
  });

  it('accepts the push line with or without the git remote prefix and indent', () => {
    const bare = `Create a pull request for '${BRANCH}' on GitHub by visiting:`;
    for (const line of [bare, `  ${bare}`, `remote:   ${bare}`, `  remote: ${bare}`]) {
      expect(findPublishAbort([line, 'RESULT ABORT gh-down'], BRANCH)?.reason).toBe('gh-down');
    }
  });

  it('reports an empty reason when the abort logged none, and keeps a multi-word one whole', () => {
    expect(findPublishAbort([PUSHED, 'RESULT ABORT'], BRANCH)).toEqual({ pushed: 0, line: 'RESULT ABORT', reason: '' });
    expect(findPublishAbort([PUSHED, 'ABORT'], BRANCH)?.reason).toBe('');
    expect(findPublishAbort([PUSHED, 'RESULT ABORT  pr create failed  '], BRANCH)?.reason).toBe('pr create failed');
  });

  it('judges by the last result line, so a later success clears an earlier abort', () => {
    expect(findPublishAbort([PUSHED, 'RESULT ABORT default-fetch', 'RESULT OK #12'], BRANCH)).toBeNull();
    expect(findPublishAbort([PUSHED, 'RESULT ABORT first', 'retrying', 'RESULT ABORT second'], BRANCH)?.reason).toBe('second');
  });

  it('is null when the abort came before the push, or nothing was pushed', () => {
    expect(findPublishAbort(['RESULT ABORT default-fetch', PUSHED], BRANCH)).toBeNull();
    expect(findPublishAbort(['RESULT ABORT default-fetch'], BRANCH)).toBeNull();
    expect(findPublishAbort([PUSHED], BRANCH)).toBeNull();
    expect(findPublishAbort([], BRANCH)).toBeNull();
  });

  it('pairs the abort with the most recent push when a job published twice', () => {
    expect(findPublishAbort([PUSHED, 'RESULT ABORT first', PUSHED, 'RESULT ABORT second'], BRANCH))
      .toEqual({ pushed: 2, line: 'RESULT ABORT second', reason: 'second' });
    expect(findPublishAbort([PUSHED, 'RESULT ABORT first', PUSHED], BRANCH)).toBeNull();
  });

  it('does not take a push of another branch as proof, even one sharing the prefix', () => {
    const other = `remote: Create a pull request for '${BRANCH}0' on GitHub by visiting:`;
    expect(findPublishAbort([other, 'RESULT ABORT default-fetch'], BRANCH)).toBeNull();
  });

  it('does not read ordinary log text as a result line', () => {
    expect(findPublishAbort([PUSHED, 'ABORTED by operator'], BRANCH)).toBeNull();
    expect(findPublishAbort([PUSHED, 'note: RESULT ABORT default-fetch'], BRANCH)).toBeNull();
    expect(findPublishAbort([PUSHED, '  RESULT ABORT default-fetch'], BRANCH)).toBeNull();
  });
});

describe('PUBLISH_LOG_NAME', () => {
  it('accepts job publish logs and refuses anything that could leave the runs directory', () => {
    for (const name of ['RQ-1.publish', 'job_2.v3.publish', `${'a'.repeat(120)}.publish`]) expect(PUBLISH_LOG_NAME.test(name)).toBe(true);
    for (const name of ['.publish', '.hidden.publish', '../RQ-1.publish', 'dir/RQ-1.publish', 'dir\\RQ-1.publish',
      'RQ-1.publish.bak', 'RQ-1.log', 'RQ 1.publish', `${'a'.repeat(121)}.publish`, '']) expect(PUBLISH_LOG_NAME.test(name)).toBe(false);
  });
});

describe('readPublishLogLines', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'publish-log-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('returns the lines of a log, splitting LF and CRLF alike', async () => {
    writeFileSync(join(dir, 'RQ-1.publish'), `pushing\r\n${PUSHED}\nRESULT ABORT default-fetch\n`);
    const lines = await readPublishLogLines(dir, 'RQ-1.publish');
    expect(lines).toEqual(['pushing', PUSHED, 'RESULT ABORT default-fetch', '']);
    expect(findPublishAbort(lines, BRANCH)?.reason).toBe('default-fetch');
  });

  it('reads an empty log as one empty line', async () => {
    writeFileSync(join(dir, 'RQ-1.publish'), '');
    expect(await readPublishLogLines(dir, 'RQ-1.publish')).toEqual(['']);
  });

  it('rejects a missing log and a directory in its place', async () => {
    await expect(readPublishLogLines(dir, 'RQ-1.publish')).rejects.toThrow();
    mkdirSync(join(dir, 'RQ-2.publish'));
    await expect(readPublishLogLines(dir, 'RQ-2.publish')).rejects.toThrow();
  });

  it('reads a log of exactly 2 MiB and refuses one byte more', async () => {
    const limit = 2 * 1024 * 1024;
    writeFileSync(join(dir, 'RQ-1.publish'), Buffer.alloc(limit, 0x61));
    const lines = await readPublishLogLines(dir, 'RQ-1.publish');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toHaveLength(limit);
    writeFileSync(join(dir, 'RQ-2.publish'), Buffer.alloc(limit + 1, 0x61));
    await expect(readPublishLogLines(dir, 'RQ-2.publish')).rejects.toThrow('Log too large');
  });
});
