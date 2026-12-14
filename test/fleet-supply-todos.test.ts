import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readTodos } from '../src/core/fleet/supply.js';

// readTodos' git-marker prefilter (`git grep -l` naming the only files that
// can hold a TODO(owner) line) is exercised here against real temporary
// worktrees: the emitted candidates must be exactly what the full
// directory walk produced — same matches, same traversal order — on every
// file class the walk reads. The non-worktree fallback is covered by
// fleet-supply-work.test.ts's plain-tempdir cases.

function gitRepo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'supply-todos-git-'));
  execFileSync('git', ['init', '-q', '.'], { cwd: root });
  for (const [path, text] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
  return root;
}

describe('fleet supply readTodos git prefilter', () => {
  it('emits the same candidates in walk order, including untracked and ignored files', async () => {
    const root = gitRepo({
      '.gitignore': 'src/ignored.ts\n',
      'src/a.ts': '// TODO(owner): Fix a thing\nconst s = "// TODO(owner): fake";\n// TODO: no owner parens never matches\n// FIXME(owner): Repair the broken edge\n// TODO(owner)/FIXME(owner) prose naming both markers is not work\n// TODO(owner)no-separator-after-paren\n',
      'src/b.ts': 'export const x = 1;\n',
      'src/deep/c.ts': '// TODO(other): Nested marker\n',
      'src/ignored.ts': '// TODO(owner): Ignored file marker\n',
      'src/d.txt': '// TODO(owner): wrong extension\n',
    });
    try {
      // Nothing is committed: --untracked still names every file, and the
      // .gitignore'd file stays a candidate through --no-exclude-standard,
      // exactly the set the directory walk reads. The FIXME(owner) line
      // matches the same owner-attributed convention TODO(owner) does. The
      // last two a.ts lines name the markers in prose — `TODO(owner)` must
      // be followed by ':' or whitespace, so they never emit.
      expect(await readTodos(root)).toEqual([
        { title: 'Fix a thing', source: 'src/a.ts:1' },
        { title: 'Repair the broken edge', source: 'src/a.ts:4' },
        { title: 'Nested marker', source: 'src/deep/c.ts:1' },
        { title: 'Ignored file marker', source: 'src/ignored.ts:1' },
      ]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('reads an empty marker set as zero TODOs — the no-match exit is a positive read', async () => {
    const root = gitRepo({ 'src/a.ts': 'export const x = 1;\n' });
    try {
      // git grep exits 1 on "no matches"; that is not a scan failure, so
      // the walk still runs (skipping every file read) and the source
      // reports the same ok count 0 the full scan produced.
      expect(await readTodos(root)).toEqual([]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
