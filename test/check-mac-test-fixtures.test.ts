import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..');
const SCRIPT = join(ROOT, 'scripts/check-mac-test-fixtures.mjs');
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function run(args: string[]) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, encoding: 'utf8' });
  return { status: r.status, out: r.stdout + r.stderr };
}

// Sample sources are assembled from pieces so this file does not match its own rules.
const TMP = 'tmp' + 'dir';
const WAIT = 'wait' + 'For';
const CP = 'child_' + 'process';
const EXEC = 'execFile' + 'Sync';

describe('check-mac-test-fixtures', () => {
  it('passes on the repository with its baseline', () => {
    const r = run([]);
    expect(r.out).toContain('check-mac-test-fixtures: OK');
    expect(r.status).toBe(0);
  });

  it('flags the three macOS-only fixture traps from the versions that broke the Mac partitions', () => {
    // Inside test/ so the samples' ../src imports resolve like real test files.
    const tag = 'zz-mac-fixtures-' + process.pid + '-' + Date.now();
    const names = ['bus', 'custody', 'wait', 'fine'].map(n => join(ROOT, 'test', tag + '-' + n + '.test.ts'));
    dirs.push(...names);
    const t = join(ROOT, 'test');
    // Shapes copied from the pre-fix versions of #14355, #14361 and #14360.
    writeFileSync(names[0]!, `import { mkdtempSync } from 'node:fs';\nimport { ${TMP} } from 'node:os';\nimport { cmdCommsBus } from '../src/cli/comms-bus.js';\nconst dir = mkdtempSync(join(${TMP}(), 'bus-'));\nawait cmdCommsBus(['read', '--checkpoint', dir]);\n`);
    writeFileSync(names[1]!, `import { vi } from 'vitest';\nvi.mock('node:${CP}', async (orig) => ({ ...(await orig<object>()), ${EXEC}: vi.fn(() => '/usr/local/bin/phantom') }));\nimport { spawnEngine } from '../src/core/run/engines.js';\n`);
    writeFileSync(names[2]!, `import { vi } from 'vitest';\nawait vi.${WAIT}(() => expect(signal?.aborted).toBe(true), { timeout: 1_000, interval: 10 });\n`);
    const r = run(['--dir', t, '--no-baseline', '--json']);
    expect(r.status).toBe(1);
    const report = JSON.parse(r.out) as { fresh: { file: string; rule: string }[] };
    const mine = new Set(names.map(n => n.slice(ROOT.length + 1)));
    const rules = report.fresh.filter(f => mine.has(f.file)).map(f => f.file.replace(/^.*-(bus|custody|wait|fine)\.test\.ts$/, '$1') + ':' + f.rule).sort();
    expect(rules).toEqual(['bus:tmpdir-fixture', 'custody:probe-mock', 'wait:short-wait']);
  });

  it('runs in the Fast gate next to check-test-names', () => {
    const src = readFileSync(join(ROOT, '.github/scripts/ci-fast-run.mjs'), 'utf8');
    expect(src).toContain("'scripts/check-mac-test-fixtures.mjs'");
    expect(src.indexOf('check-mac-test-fixtures.mjs')).toBeGreaterThan(src.indexOf('check-test-names.mjs'));
  });
});
