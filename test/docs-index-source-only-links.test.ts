import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { describe, expect, it } from 'vitest';
import { inspectMarkdown } from '../scripts/check-documentation.mjs';

describe('documentation index package links', () => {
  it('only links relatively to docs included in the curated package', () => {
    const manifest = JSON.parse(readFileSync('package.json', 'utf8')) as { files: string[] };
    const index = readFileSync('docs/README.md', 'utf8');
    const missing = (inspectMarkdown(index).links as string[]).flatMap((href) => {
      if (/^(?:[a-z][a-z\d+.-]*:|\/\/|#)/iu.test(href)) return [];
      const path = decodeURIComponent(href.split(/[?#]/u)[0]);
      const target = posix.normalize(posix.join('docs', path));
      if (!target.startsWith('docs/') || !target.endsWith('.md')) return [];
      return manifest.files.some(file => target === file || target.startsWith(`${file}/`)) ? [] : [href];
    });
    expect(missing).toEqual([]);
  });
});

describe('documentation index task table', () => {
  it('never lists the same guide on adjacent rows', () => {
    // The task table legitimately points different tasks at the same guide —
    // what it must not do is list one guide twice in a row, the shape a merge
    // that keeps both sides' edits to a single row leaves behind (the
    // add-a-computer splice). Header, separator and linkless rows break
    // adjacency; only consecutive rows carrying identical link destinations
    // are duplicates.
    const lines = readFileSync('docs/README.md', 'utf8').split('\n');
    const destinations = (line: string) => [...line.matchAll(/\]\(([^)]+)\)/g)].map(m => m[1]!);
    let prev: string[] = [];
    let prevLine = 0;
    const dupes: string[] = [];
    lines.forEach((line, index) => {
      const lineNo = index + 1;
      if (!line.trimStart().startsWith('|')) { prev = []; return; }
      const links = destinations(line);
      if (links.length === 0) { prev = []; return; }
      if (prev.length > 0 && prev.join('\n') === links.join('\n')) {
        dupes.push(`rows ${prevLine} and ${lineNo} both link ${links.join(', ')}`);
      }
      prev = links;
      prevLine = lineNo;
    });
    expect(dupes).toEqual([]);
  });
});
