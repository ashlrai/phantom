/**
 * Context pack ranking (`phm context pack`): pure contract of the core
 * builder. Files are ranked by goal words in the file name over the folder
 * path, commands and recent titles need real overlap, and the pack always
 * fits its byte budget.
 */
import { describe, expect, it } from 'vitest';
import {
  buildRepoPack, commandLinesFromReference, keywordsOf, renderRepoPack, REPO_PACK_MAX_BYTES, REPO_PACK_SCHEMA,
} from '../src/core/context/repo-pack.js';

const pack = (goal: string, files: string[], extra: { commandLines?: string[]; recentTitles?: string[]; maxFiles?: number } = {}) =>
  buildRepoPack({ goal, files, commandLines: extra.commandLines ?? [], recentTitles: extra.recentTitles ?? [], maxFiles: extra.maxFiles });

describe('keywordsOf', () => {
  it('keeps distinct lowercase words of 3+ letters, dropping stop words and bare numbers', () => {
    expect(keywordsOf('Fix the Inbox merge for job 1234 and the inbox QUEUE, ok?')).toEqual(['fix', 'inbox', 'merge', 'queue']);
  });

  it('honors the limit', () => {
    expect(keywordsOf('alpha beta gamma delta', 2)).toEqual(['alpha', 'beta']);
  });
});

describe('buildRepoPack', () => {
  it('ranks name matches above folder matches and skips vendored trees', () => {
    const result = pack('speed up runbook backup', [
      'src/backup/other.ts', 'src/core/runbook-backup.ts', 'node_modules/backup/index.js', 'dist/runbook.js', 'README.md',
    ]);
    expect(result.schema).toBe(REPO_PACK_SCHEMA);
    expect(result.verdict).toBe('found');
    expect(result.files).toEqual([
      { path: 'src/core/runbook-backup.ts', score: 6, reason: 'name has runbook, backup' },
      { path: 'src/backup/other.ts', score: 1, reason: 'path has backup' },
    ]);
  });

  it('does not credit a folder with words that only appear in the file name', () => {
    // `run` is a prefix of `runbook`; the name must not leak into the folder tokens.
    expect(pack('run', ['docs/runbook-backup.md']).files).toEqual([]);
    expect(pack('mer', ['src/merge-queue.ts']).files).toEqual([]);
  });

  it('breaks score ties by shorter path, then by name', () => {
    const result = pack('inbox', ['src/b/deep/inbox.ts', 'src/z/inbox.ts', 'src/a/inbox.ts']);
    expect(result.files.map(f => f.path)).toEqual(['src/a/inbox.ts', 'src/z/inbox.ts', 'src/b/deep/inbox.ts']);
  });

  it('clamps maxFiles to 1..50 and falls back to 12 when it is not a number', () => {
    const files = Array.from({ length: 60 }, (_, i) => `src/inbox/inbox-${i}.ts`);
    expect(pack('inbox', files, { maxFiles: 0 }).files).toHaveLength(1);
    expect(pack('inbox', files, { maxFiles: 500 }).files.length).toBeLessThanOrEqual(50);
    expect(pack('inbox', files, { maxFiles: Number.NaN }).files).toHaveLength(12);
    expect(pack('inbox', files).files).toHaveLength(12);
  });

  it('keeps the top 5 commands by overlap and needs two shared words to call work possibly done', () => {
    const commandLines = ['phm status - Show status.', 'phm inbox merge - Merge ready pulls.', 'phm inbox - List inbox.'];
    const recentTitles = ['inbox polish (#1)', 'inbox merge queue wait (#2)', 'unrelated (#3)'];
    const result = pack('inbox merge', [], { commandLines, recentTitles });
    expect(result.commands).toEqual(['phm inbox merge - Merge ready pulls.', 'phm inbox - List inbox.']);
    expect(result.possiblyDone).toEqual(['inbox merge queue wait (#2)']);
    expect(result.verdict).toBe('found');
  });

  it('says unknown when nothing matches', () => {
    expect(pack('zebra quantum', ['src/a.ts'], { commandLines: ['phm x - y'], recentTitles: ['z'] })).toMatchObject({
      verdict: 'unknown', files: [], commands: [], possiblyDone: [],
    });
  });

  it('fits the JSON form in the byte budget, keeping the best rows', () => {
    const files = Array.from({ length: 50 }, (_, i) => `src/inbox/${'deep/'.repeat(20)}inbox-merge-${i}.ts`);
    const commandLines = Array.from({ length: 5 }, (_, i) => `phm inbox merge ${i} - ${'long text '.repeat(40)}`);
    const result = pack('inbox merge', files, { commandLines, maxFiles: 50 });
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(REPO_PACK_MAX_BYTES);
    expect(result.files.length).toBeGreaterThan(0);
    expect(result.files[0]!.path).toBe(files[0]);
    expect(result.commands.every(c => c.length <= 220)).toBe(true);
  });
});

describe('renderRepoPack', () => {
  it('prints sections only for what was found', () => {
    const text = renderRepoPack(pack('inbox merge', ['src/inbox/merge.ts'], { commandLines: ['phm inbox merge - Merge.'] }));
    expect(text).toBe([
      'Context pack (inbox, merge)', '',
      'Start with these files:', '  src/inbox/merge.ts  (name has merge; path has inbox)', '',
      'Related commands:', '  phm inbox merge - Merge.', '',
    ].join('\n'));
  });

  it('explains an unknown pack in plain words', () => {
    expect(renderRepoPack(pack('zebra', []))).toBe('Context pack: unknown. No file, command or recent job matched (zebra).\n' +
      'Try plainer words from a command, panel or file name.\n');
  });
});

describe('commandLinesFromReference', () => {
  it('turns CLI-reference table rows into plain lines and ignores other rows', () => {
    const md = [
      '| Command | What it does |',
      '| --- | --- |',
      '| <code>phm x &lt;job&gt; [a&#124;b]</code> | Runs x &amp; y. | <code>--json</code> |',
      'prose | <code>not a row</code> |',
      '| <code>phm lonely</code> |',
    ].join('\n');
    expect(commandLinesFromReference(md)).toEqual(['phm x <job> [a|b] - Runs x & y.']);
  });
});
