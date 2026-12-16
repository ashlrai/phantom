// Parse every tracked scripts/**/*.mjs and *.js with Node's V8 parser.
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

const BATCH_ESM_PARSE_SCRIPT = [
  "import { readFileSync } from 'node:fs';",
  "import { resolve } from 'node:path';",
  "import vm from 'node:vm';",
  "let raw = '';",
  'for await (const chunk of process.stdin) raw += chunk;',
  'const files = JSON.parse(raw);',
  'const failed = [];',
  'for (const rel of files) {',
  '  try {',
  "    let src = readFileSync(resolve(rel), 'utf8');",
  '    if (src.charCodeAt(0) === 0xfeff) src = src.slice(1);',
  "    if (src.startsWith('#!')) src = '//' + src;",
  '    new vm.SourceTextModule(src, { identifier: rel });',
  '  } catch {',
  '    failed.push(rel);',
  '  }',
  '}',
  'process.stdout.write(JSON.stringify(failed));',
].join('\n');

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

function checkFile(rel, cwd = root) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--check', rel], { cwd });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => resolve({ rel, code: 1, stderr: error.message }));
    child.on('close', (code) => resolve({ rel, code: code ?? 1, stderr }));
  });
}

function batchParseEsm(files, cwd = root) {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      ['--experimental-vm-modules', '--input-type=module', '-e', BATCH_ESM_PARSE_SCRIPT],
      { cwd, env: { ...process.env, NODE_NO_WARNINGS: '1' } },
    );
    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.on('error', () => resolve(null));
    child.on('close', (code) => {
      if (code !== 0) { resolve(null); return; }
      try {
        const parsed = JSON.parse(stdout);
        resolve(Array.isArray(parsed) ? parsed : null);
      } catch {
        resolve(null);
      }
    });
    child.stdin.end(JSON.stringify(files));
  });
}

async function checkAllWithNodeCheck(files, cwd = root) {
  const failures = [];
  let next = 0;
  const workers = Math.max(1, Math.min(availableParallelism(), 8));
  async function worker() {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= files.length) return;
      const result = await checkFile(files[index], cwd);
      if (result.code !== 0) failures.push(result);
    }
  }
  await Promise.all(Array.from({ length: workers }, () => worker()));
  return failures;
}

/**
 * Parse every script in one V8 ESM pass, then confirm any candidate failure
 * with `node --check` (preserving CJS compatibility and exact line/error text).
 * Falls back to full `node --check` if `--experimental-vm-modules` is unavailable.
 */
export async function checkAll(files, cwd = root) {
  const candidates = await batchParseEsm(files, cwd);
  if (candidates === null) return checkAllWithNodeCheck(files, cwd);
  if (candidates.length === 0) return [];
  return checkAllWithNodeCheck(candidates, cwd);
}

if (!process.env.ASHLR_SCRIPTS_PARSE_CHECK_NO_MAIN) {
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
}
