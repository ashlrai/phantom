/**
 * highlight — the per-line tokenizer behind every diff view (inbox
 * DiffViewer, chat DiffBlock, changes HunkPatch, git PatchView).
 *
 * The contract the renderers rely on: tokens are lossless (joined, they are
 * the input line byte for byte, so no code is dropped or duplicated), and a
 * path maps to one language family by its file extension.
 */
import { describe, expect, it } from 'vitest';
import { languageForPath, tokenizeLine, type LangFamily, type TokenKind } from './highlight.js';

const kinds = (text: string, family: LangFamily): [TokenKind, string][] =>
  tokenizeLine(text, family).filter((t) => t.text.trim() !== '').map((t) => [t.kind, t.text.trim()]);

describe('languageForPath', () => {
  it('maps file extensions to families, case-insensitively', () => {
    expect(languageForPath('src/app.tsx')).toBe('c-like');
    expect(languageForPath('main.GO')).toBe('c-like');
    expect(languageForPath('lib/tool.py')).toBe('python');
    expect(languageForPath('scripts/run.sh')).toBe('shell');
    expect(languageForPath('styles/site.scss')).toBe('css');
    expect(languageForPath('package.json')).toBe('json');
    expect(languageForPath('.github/workflows/ci.yml')).toBe('yaml');
  });

  it('is plain for no path, unknown extensions and extensionless files', () => {
    for (const path of [null, undefined, '', 'Makefile', 'Dockerfile', 'notes.txt', '.bashrc']) {
      expect(languageForPath(path)).toBe('plain');
    }
  });

  it('reads the extension from the file name only, never a directory part or a bare name', () => {
    expect(languageForPath('sh')).toBe('plain');
    expect(languageForPath('bin/go')).toBe('plain');
    expect(languageForPath('conf.d/json')).toBe('plain');
    expect(languageForPath('v1.2/readme')).toBe('plain');
    expect(languageForPath('conf.d/app.yaml')).toBe('yaml');
  });
});

describe('tokenizeLine', () => {
  const samples: [string, LangFamily][] = [
    ['const total = add(1, 2.5); // sum', 'c-like'],
    ['let s = "say \\"hi\\"" + `t${x}` /* inline */ ;', 'c-like'],
    ['def run(self, n=3):  # entry', 'python'],
    ['echo "$HOME" ${#arr[@]} # done', 'shell'],
    ['.card { margin: -10px; } /* box */', 'css'],
    ['{"ok": true, "n": -4, "v": null}', 'json'],
    ['name: "phantom" # project', 'yaml'],
    ['anything at all', 'plain'],
    ['', 'c-like'],
    ["unterminated 'quote", 'python'],
  ];

  it.each(samples)('is lossless: tokens join back to the line (%s)', (line, family) => {
    expect(tokenizeLine(line, family).map((t) => t.text).join('')).toBe(line);
  });

  it('returns one plain token for families with no rules', () => {
    expect(tokenizeLine('const x = 1', 'plain')).toEqual([{ kind: 'plain', text: 'const x = 1' }]);
  });

  it('colors c-like keywords, strings, numbers and comments; identifiers stay plain', () => {
    expect(kinds('const x1 = "a // b" + 42; // tail', 'c-like')).toEqual([
      ['keyword', 'const'], ['plain', 'x1'], ['plain', '='], ['string', '"a // b"'], ['plain', '+'],
      ['number', '42'], ['plain', ';'], ['comment', '// tail'],
    ]);
    expect(kinds('a /* b */ c', 'c-like')).toEqual([['plain', 'a'], ['comment', '/* b */'], ['plain', 'c']]);
  });

  it('keeps escaped quotes inside one string token', () => {
    expect(kinds('x = "a\\"b"', 'c-like')).toContainEqual(['string', '"a\\"b"']);
  });

  it('uses each family keyword set, not a shared one', () => {
    expect(kinds('def f(self): return None', 'python').filter(([k]) => k === 'keyword').map(([, t]) => t))
      .toEqual(['def', 'self', 'return', 'None']);
    // `def` is not a c-like keyword.
    expect(kinds('def', 'c-like')).toEqual([['plain', 'def']]);
  });

  it('marks JSON literals and keeps negative numbers whole', () => {
    expect(kinds('{"a": -1, "b": false, "c": null}', 'json')).toEqual([
      ['plain', '{'], ['string', '"a"'], ['plain', ':'], ['number', '-1'], ['plain', ','],
      ['string', '"b"'], ['plain', ':'], ['keyword', 'false'], ['plain', ','],
      ['string', '"c"'], ['plain', ':'], ['keyword', 'null'], ['plain', '}'],
    ]);
  });

  it('starts a shell or YAML comment only at line start or after whitespace', () => {
    expect(kinds('# whole line', 'shell')).toEqual([['comment', '# whole line']]);
    expect(kinds('n=${#arr[@]} # count', 'shell').filter(([k]) => k === 'comment')).toEqual([['comment', '# count']]);
    expect(kinds('curl https://x.dev/a#frag', 'shell').some(([k]) => k === 'comment')).toBe(false);
    expect(kinds('color: a#b # note', 'yaml')).toEqual([['plain', 'color: a#b'], ['comment', '# note']]);
  });

  it('gives the same result on repeated calls (no regex state leaks between lines)', () => {
    const line = 'return "x" // y';
    const first = tokenizeLine(line, 'c-like');
    tokenizeLine('const a = 1', 'c-like');
    expect(tokenizeLine(line, 'c-like')).toEqual(first);
  });
});
