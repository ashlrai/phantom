import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

// node:test suites outside the vitest globs (scripts/, tests/) run through
// the same bridge as test/deletion-sweep.test.mjs: a collected suite spawns
// `node --test` on each .mjs file. test/test-file-collection.test.ts fails
// if one of these literals drifts from the file on disk.
const SUITES = [
  'scripts/verify-changed-slots.test.mjs',
  'scripts/metrics-outcomes.test.mjs',
  'scripts/metric-slot-plural-count.test.mjs',
  'test/scripts-parse-check.test.mjs',
  'tests/merge-drain-q9.test.mjs',
  'tests/autorevert.test.mjs',
] as const;

const PY_SUITES = [
  'test/pr-tree-triage.test.py',
] as const;

describe('node:test script suites', () => {
  for (const suite of SUITES) {
    it(`runs ${suite}`, () => {
      const result = spawnSync(process.execPath, ['--test', resolve(suite)], {
        cwd: resolve('.'), encoding: 'utf8', timeout: 60_000,
      });
      expect(result.status, result.stdout + result.stderr).toBe(0);
    });
  }

  it('reports syntax errors through scripts-parse-check single-process V8 parse + node --check confirmation', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'scripts-parse-check-unit-'));
    try {
      writeFileSync(join(scratch, 'ok.mjs'), '#!/usr/bin/env node\nexport const ok = 1;\n');
      writeFileSync(join(scratch, 'bad.mjs'), 'export const x = 1;\nif A tree {}\n');
      const modUrl = pathToFileURL(resolve('test/scripts-parse-check.test.mjs')).href;
      const evalCode = `
        import { checkAll, formatNodeCheckFailure } from ${JSON.stringify(modUrl)};
        const failures = await checkAll(['ok.mjs', 'bad.mjs'], ${JSON.stringify(scratch)});
        process.stdout.write(JSON.stringify(failures.map((f) => formatNodeCheckFailure(f.rel, f.stderr))));
      `;
      const result = spawnSync(process.execPath, ['--input-type=module', '-e', evalCode], {
        cwd: resolve('.'),
        encoding: 'utf8',
        env: { ...process.env, ASHLR_SCRIPTS_PARSE_CHECK_NO_MAIN: '1' },
        timeout: 30_000,
      });
      expect(result.status, result.stderr).toBe(0);
      const formatted = JSON.parse(result.stdout) as string[];
      expect(formatted).toHaveLength(1);
      expect(formatted[0]).toMatch(/^bad\.mjs:2: SyntaxError:/);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  for (const suite of PY_SUITES) {
    it(`runs ${suite}`, () => {
      const result = spawnSync('python3', [resolve(suite)], {
        cwd: resolve('.'), encoding: 'utf8', timeout: 60_000,
      });
      expect(result.status, result.stdout + result.stderr).toBe(0);
    });
  }
});
