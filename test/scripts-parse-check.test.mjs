// Parse every tracked scripts/**/*.mjs and *.js with `node --check`.
// The suite must not import those files: a syntax error there is what this
// check reports, and importing one is what turned the Fast gate into a
// SIGTERM of the sibling Vitest process. Selected on every Fast gate plan
// and every verify-changed run (see SCRIPT_PARSE_SUITE).
import { availableParallelism } from 'node:os';
import { dirname } from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const root = dirname(import.meta.dirname);

/** `node --check` stderr names `path:line` and then a SyntaxError. Keep both. */
export function formatNodeCheckFailure(rel, stderr) {
  const lines = String(stderr ?? '').replaceAll('\r\n', '\n').split('\n').map((line) => line.trimEnd()).filter((line) => line.length > 0);
  const located = lines.find((line) => /:\d+(?::\d+)?$/.test(line));
  const lineNo = located ? /:(\d+)(?::\d+)?$/.exec(located)?.[1] : undefined;
  const diagnostic = lines.find((line) => /^(?:SyntaxError|ReferenceError|Error)\b/.test(line.trim()))?.trim()
    ?? 'did not parse';
  return lineNo ? `${rel}:${lineNo}: ${diagnostic}` : `${rel}: ${diagnostic}`;
}

function trackedScriptSources() {
  const out = execFileSync('git', ['ls-files', '-z', '--', 'scripts'], { cwd: root, encoding: 'utf8' });
  return out.split('\0').filter((path) => path.endsWith('.mjs') || path.endsWith('.js')).sort();
}

function checkFile(rel) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--check', rel], { cwd: root });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => resolve({ rel, code: 1, stderr: error.message }));
    child.on('close', (code) => resolve({ rel, code: code ?? 1, stderr }));
  });
}

async function checkAll(files) {
  const failures = [];
  let next = 0;
  const workers = Math.max(1, Math.min(availableParallelism(), 8));
  async function worker() {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= files.length) return;
      const result = await checkFile(files[index]);
      if (result.code !== 0) failures.push(result);
    }
  }
  await Promise.all(Array.from({ length: workers }, () => worker()));
  return failures;
}

test('every tracked scripts JavaScript file parses', async () => {
  assert.equal(
    formatNodeCheckFailure('scripts/verify-changed.mjs', [
      '/repo/scripts/verify-changed.mjs:5228',
      '  if A tree',
      '     ^',
      '',
      "SyntaxError: Unexpected identifier 'A'",
    ].join('\n')),
    "scripts/verify-changed.mjs:5228: SyntaxError: Unexpected identifier 'A'",
  );
  const files = trackedScriptSources();
  assert.ok(files.length > 0, 'git ls-files found no scripts/**/*.mjs or *.js');
  const failures = await checkAll(files);
  assert.deepEqual(failures.map((failure) => formatNodeCheckFailure(failure.rel, failure.stderr)), []);
});
