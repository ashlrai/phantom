/**
 * Public contract of the per-job context pack behind `phm context pack`:
 * goal keywords rank repo files (name hits outweigh directory hits), CLI
 * reference rows and recent titles; the JSON and text forms both stay inside
 * the 4 KB budget; reference rows decode to plain text.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  REPO_PACK_MAX_BYTES, buildRepoPack, commandLinesFromReference, keywordsOf, renderRepoPack, type RepoPackInput,
} from '../src/core/context/repo-pack.js';

const pack = (input: Partial<RepoPackInput> & { goal: string }) =>
  buildRepoPack({ files: [], commandLines: [], recentTitles: [], ...input });

describe('keywordsOf', () => {
  it('keeps distinct lower-case words, dropping stop words, short tokens and bare numbers', () => {
    expect(keywordsOf('Add the Invoice totals to invoice export for PR 1234, ok?')).toEqual(['invoice', 'totals', 'export']);
  });

  it('honors the limit and ignores blob-length runs', () => {
    expect(keywordsOf('alpha bravo charlie delta', 2)).toEqual(['alpha', 'bravo']);
    expect(keywordsOf(`invoice ${'q'.repeat(41)} ${'a1'.repeat(20)}`)).toEqual(['invoice', 'a1'.repeat(20)]);
  });
});

describe('buildRepoPack', () => {
  it('ranks a file-name hit above directory hits, then shorter paths, and skips build output', () => {
    const result = pack({
      goal: 'invoice billing',
      files: [
        'src/billing/invoice/deep/helpers.ts',  // two dir hits: score 2
        'src/core/invoice.ts',                  // name hit: score 3
        'src/billing/invoice.ts',               // name + dir: score 4
        'lib/invoice.ts',                       // name hit, shorter path than src/core/invoice.ts
        'node_modules/invoice/index.js',
        'dist/invoice.js',
        '.git/invoice',
        'README.md',
      ],
    });
    expect(result.files).toEqual([
      { path: 'src/billing/invoice.ts', score: 4, reason: 'name has invoice; path has billing' },
      { path: 'lib/invoice.ts', score: 3, reason: 'name has invoice' },
      { path: 'src/core/invoice.ts', score: 3, reason: 'name has invoice' },
      { path: 'src/billing/invoice/deep/helpers.ts', score: 2, reason: 'path has invoice, billing' },
    ]);
    expect(result.verdict).toBe('found');
  });

  it('clamps maxFiles to 1..50', () => {
    const files = Array.from({ length: 80 }, (_, i) => `src/invoice-${i}.ts`);
    expect(pack({ goal: 'invoice', files, maxFiles: 0 }).files).toHaveLength(1);
    expect(pack({ goal: 'invoice', files, maxFiles: 2.9 }).files).toHaveLength(2);
    expect(pack({ goal: 'invoice', files }).files).toHaveLength(12);
    expect(pack({ goal: 'invoice', files, maxFiles: 500 }).files.length).toBeLessThanOrEqual(50);
  });

  it('keeps the five best commands and flags titles that share two or more keywords', () => {
    const commandLines = [
      'phm inbox merge - merge ready pulls',
      'phm inbox list - list the inbox',
      'phm status - fleet status',
      ...Array.from({ length: 6 }, (_, i) => `phm inbox x${i} - inbox thing`),
    ];
    const result = pack({
      goal: 'inbox merge queue',
      commandLines,
      recentTitles: ['inbox merge speedup (#1)', 'inbox polish (#2)', 'merge queue wait (#3)'],
    });
    expect(result.commands).toHaveLength(5);
    expect(result.commands[0]).toBe('phm inbox merge - merge ready pulls');
    expect(result.commands).not.toContain('phm status - fleet status');
    expect(result.possiblyDone).toEqual(['inbox merge speedup (#1)', 'merge queue wait (#3)']);
  });

  it('says unknown when no goal keyword matches any file, command or title', () => {
    expect(pack({ goal: 'zebra quantum', files: ['src/a.ts'], commandLines: ['phm a - b'], recentTitles: ['c d'] }))
      .toMatchObject({ verdict: 'unknown', keywords: ['zebra', 'quantum'], files: [], commands: [], possiblyDone: [] });
  });

  it('fits the JSON in 4 KB by dropping the lowest-ranked rows and clipping long rows', () => {
    const result = pack({
      goal: 'inbox merge',
      files: Array.from({ length: 50 }, (_, i) => `src/inbox/merge-${i}-${'x'.repeat(60)}.ts`),
      commandLines: Array.from({ length: 5 }, (_, i) => `phm inbox merge ${i} - ${'y'.repeat(400)}`),
      recentTitles: [`inbox merge ${'z'.repeat(400)}`],
      maxFiles: 50,
    });
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(REPO_PACK_MAX_BYTES);
    expect(result.files.length).toBeGreaterThanOrEqual(3);
    expect(result.files[0]!.path).toBe('src/inbox/merge-0-' + 'x'.repeat(60) + '.ts');
    expect(result.commands.every(c => c.length <= 220)).toBe(true);
    expect(result.possiblyDone[0]!.length).toBe(160);
    expect(result.possiblyDone[0]!.endsWith('…')).toBe(true);
  });

  it('keeps its files and the budget when the goal carries a pasted blob', () => {
    const result = pack({ goal: `fix invoice totals ${'A'.repeat(6000)}`, files: ['src/billing/invoice.ts'] });
    expect(result.files.map(f => f.path)).toEqual(['src/billing/invoice.ts']);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(REPO_PACK_MAX_BYTES);
  });
});

describe('renderRepoPack', () => {
  it('prints possibly-done first, then files with reasons, then commands', () => {
    const text = renderRepoPack(pack({
      goal: 'inbox merge',
      files: ['src/inbox/merge.ts'],
      commandLines: ['phm inbox merge - merge ready pulls'],
      recentTitles: ['inbox merge speedup (#1)'],
    }));
    expect(text).toBe([
      'Context pack (inbox, merge)',
      '',
      'Possibly already done (check before starting):',
      '  - inbox merge speedup (#1)',
      '',
      'Start with these files:',
      '  src/inbox/merge.ts  (name has merge; path has inbox)',
      '',
      'Related commands:',
      '  phm inbox merge - merge ready pulls',
      '',
    ].join('\n'));
  });

  it('names the keywords it tried when nothing matched', () => {
    expect(renderRepoPack(pack({ goal: 'zebra quantum' }))).toBe(
      'Context pack: unknown. No file, command or recent job matched (zebra, quantum).\nTry plainer words from a command, panel or file name.\n');
    expect(renderRepoPack(pack({ goal: 'the and' }))).toMatch(/^Context pack: unknown\. No file, command or recent job matched\.\n/);
  });

  it('cuts at a whole line to stay inside 4 KB', () => {
    const many = Array.from({ length: 50 }, (_, i) => `src/inbox/merge-${i}-${'é'.repeat(50)}.ts`);
    const text = renderRepoPack({ ...pack({ goal: 'inbox merge', files: many }), files: many.map(path => ({ path, score: 4, reason: 'name has merge' })) });
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(REPO_PACK_MAX_BYTES);
    expect(text.endsWith('\n')).toBe(true);
    for (const line of text.trimEnd().split('\n').slice(3)) expect(line).toMatch(/^ {2}src\/inbox\/merge-\d+-é{50}\.ts {2}\(name has merge\)$/);
  });
});

describe('commandLinesFromReference', () => {
  it('turns code rows into plain `command - description` lines and skips the rest', () => {
    const markdown = [
      '| Command | Purpose | Flags | Example |',
      '| --- | --- | --- | --- |',
      '| <code>phm bus send&#124;inbox &lt;id&gt; [--json]</code> | Mailbox; &#96;phm bus send --help&#96; &amp; more. | - | - |',
      '| <code>phm x</code> | Literal &amp;lt; stays &amp;lt;, &#0; and &bogus; stay. | | |',
      'prose | <code>phm nope</code> | no |',
      '| <code>phm lonely</code> |',
    ].join('\n');
    expect(commandLinesFromReference(markdown)).toEqual([
      'phm bus send|inbox <id> [--json] - Mailbox; `phm bus send --help` & more.',
      'phm x - Literal &lt; stays &lt;, &#0; and &bogus; stay.',
    ]);
  });

  it('leaves no HTML entity in any row of the shipped CLI reference', () => {
    const lines = commandLinesFromReference(readFileSync(join(import.meta.dirname, '..', 'docs', 'CLI-REFERENCE.md'), 'utf8'));
    expect(lines.length).toBeGreaterThan(100);
    expect(lines.filter(line => /&(#\d+|lt|gt|amp|quot);/.test(line))).toEqual([]);
  });
});
