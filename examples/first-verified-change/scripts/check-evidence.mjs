/* global console, process */
// Checks a fix and writes EVIDENCE.md: the test file is unchanged, the tests
// pass, and the source diff is recorded for a reviewer.
// Usage: node scripts/check-evidence.mjs [sample-dir]
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Fixing the code is the task; editing the test to match the bug is not.
const TEST_FILE = 'test/slugify.test.js';
const TEST_SHA256 = '62f97116fbff2b761ed718250bd03fe99312d535a05ec80def8c27e9206ff691';

const dir = resolve(process.argv[2] ?? join(fileURLToPath(import.meta.url), '..', '..'));
const run = (cmd, args) => spawnSync(cmd, args, { cwd: dir, encoding: 'utf8' });

const testText = readFileSync(join(dir, TEST_FILE), 'utf8').replace(/\r\n/g, '\n');
if (createHash('sha256').update(testText).digest('hex') !== TEST_SHA256) {
  console.error(`FAIL: ${TEST_FILE} changed. Fix src/, not the test.`);
  process.exit(1);
}

const tests = run(process.execPath, ['--test']);
const output = `${tests.stdout}${tests.stderr}`;
const summary = output.split('\n').filter((l) => /^[#ℹ] (tests|pass|fail)\b/.test(l)).join('\n');
if (tests.status !== 0) {
  console.error(`FAIL: tests do not pass yet.\n${summary}`);
  process.exit(1);
}

// Record the src/ diff against where this checkout started, not the index:
// agents routinely `git add` or commit the fix, and a bare `git diff` shows
// neither. The merge-base with the remote's default branch is that point;
// with no remote ref (a copy outside git, an unborn HEAD) HEAD is the base,
// so staged and unstaged edits still record.
const base = ['origin/HEAD', 'origin/master', 'origin/main']
  .map((ref) => run('git', ['merge-base', 'HEAD', ref]))
  .find((r) => r.status === 0 && r.stdout.trim());
const baseRef = base ? base.stdout.trim() : 'HEAD';
// `git diff` never lists untracked files, so a fix that ADDS a src/ file —
// a helper module, a second export — would record an incomplete diff while
// still passing. Intent-to-add marks exactly the untracked src/ paths
// (gitignore still applies, as it would to a real commit) so the same diff
// shows them as new-file hunks; the index entries are reset right after so
// the contributor's `git status` is left as it was found.
const untracked = run('git', ['ls-files', '--others', '--exclude-standard', '-z', '--', 'src']);
const untrackedPaths = untracked.status === 0
  ? untracked.stdout.split('\0').filter((p) => p.length > 0)
  : [];
if (untrackedPaths.length > 0) run('git', ['add', '-N', '--', ...untrackedPaths]);
const diff = run('git', ['diff', '--no-color', baseRef, '--', 'src']);
if (untrackedPaths.length > 0) run('git', ['reset', '-q', '--', ...untrackedPaths]);
const diffText = diff.status === 0 && diff.stdout.trim()
  ? diff.stdout
  : '(no git diff available; attach your changed src/ files instead)\n';

writeFileSync(join(dir, 'EVIDENCE.md'), [
  '# Evidence: first verified change',
  '',
  `- Test file unchanged: \`${TEST_FILE}\` sha256 ${TEST_SHA256}`,
  `- Node: ${process.version}`,
  '',
  '## Test result',
  '',
  '```text',
  summary,
  '```',
  '',
  '## Diff',
  '',
  '```diff',
  diffText.trimEnd(),
  '```',
  '',
].join('\n'));
console.log(`PASS: tests pass and the test file is unchanged. Wrote ${join(dir, 'EVIDENCE.md')}`);
