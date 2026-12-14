import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it } from 'vitest';

const SCRIPT = fileURLToPath(new URL('../scripts/verify-changed.mjs', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'verify-syntax-worker-'));

writeFileSync(join(root, 'good.js'), 'console.log("ok");\n');
writeFileSync(join(root, 'bad.js'), 'const x = ;\n');
writeFileSync(join(root, 'tool.py'), 'print("ok")\n');

afterAll(() => rmSync(root, { recursive: true, force: true }));

function runWorker(check: string, files: string[]) {
  return spawnSync(process.execPath, [SCRIPT, '--syntax-worker', `--check=${check}`], {
    cwd: root,
    input: JSON.stringify({ root, files }),
    encoding: 'utf8',
    timeout: 60_000,
  });
}

describe('verify-changed syntax worker mode', () => {
  it('prints PASS and exits 0 when every file parses', () => {
    const result = runWorker('node', ['good.js']);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('PASS node syntax check');
    expect(result.stdout).not.toContain('FAIL');
  });

  it('prints the path-qualified FAIL line and exits 1 on a grammar error', () => {
    const result = runWorker('node', ['bad.js']);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('FAIL node syntax check: bad.js');
  });

  it('prints the empty-file skip line and exits 0 for an empty shard', () => {
    const result = runWorker('node', []);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('PASS node syntax check skipped: no node script change');
  });

  it('runs a second language through the same worker contract', () => {
    const result = runWorker('python', ['tool.py']);
    // python3 may be absent on the host; both SKIP and PASS are honest verdicts.
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/^(PASS|SKIP) python syntax check/m);
  });

  it('runs the typescript shebang bucket through the same worker contract', () => {
    const result = runWorker('typescript', ['tool']);
    // The fixture root has no node_modules, so the typescript preflight
    // reports SKIP — the same honest verdict the detached spec prints.
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('SKIP typescript script syntax check');
  });

  it('refuses an unknown check id without running main()', () => {
    const result = runWorker('not-a-check', ['good.js']);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("unknown check 'not-a-check'");
  });

  it('fails closed on malformed task input', () => {
    const result = spawnSync(process.execPath, [SCRIPT, '--syntax-worker', '--check=node'], {
      cwd: root, input: 'not json', encoding: 'utf8', timeout: 60_000,
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('bad task input');
  });
});

// Same fixture shape as verify-changed-dedupe.test.ts: a real git repo with
// the script under test plus stub guard scripts, so main() runs end to end.
const poolFixtures: string[] = [];

function poolFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'verify-syntax-pool-'));
  poolFixtures.push(dir);
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  writeFileSync(join(dir, 'scripts/verify-changed.mjs'), readFileSync(SCRIPT));
  writeFileSync(join(dir, 'scripts/realio-lane-inventory.mjs'), readFileSync(fileURLToPath(new URL('../scripts/realio-lane-inventory.mjs', import.meta.url))));
  // verify-changed.mjs imports gate.mjs's text-reader discovery; the curated
  // map validates its entries exist, so the fixture carries an empty one.
  writeFileSync(join(dir, 'scripts/gate.mjs'), readFileSync(fileURLToPath(new URL('../scripts/gate.mjs', import.meta.url))));
  writeFileSync(join(dir, 'scripts/gate-text-reads.json'), '{}');
  for (const name of ['test-ci.mjs', 'check-realio-lane-membership.mjs', 'check-verse-sync-io.mjs', 'check-quarantine-ledger.mjs']) {
    writeFileSync(join(dir, 'scripts', name), '');
  }
  // verify-changed.mjs imports the lane membership sets from test/config/;
  // a real checkout has them, so the fixture carries the same two files.
  mkdirSync(join(dir, 'test/config'), { recursive: true });
  for (const name of ['realio-lane-membership.mjs', 'serial-cpu-lane-membership.mjs']) {
    writeFileSync(join(dir, 'test/config', name), readFileSync(fileURLToPath(new URL(`../test/config/${name}`, import.meta.url))));
  }
  // verify-changed.mjs imports ci-fast-select's related-test selection; a
  // real checkout has the module closure and budget, so the fixture does too.
  mkdirSync(join(dir, '.github/scripts'), { recursive: true });
  for (const name of ['ci-fast-select.mjs', 'ci-changed-paths.mjs', 'ci-dep-graph.mjs', 'ci-site-lane.mjs']) {
    writeFileSync(join(dir, '.github/scripts', name), readFileSync(fileURLToPath(new URL('../.github/scripts/' + name, import.meta.url))));
  }
  writeFileSync(join(dir, '.github/fast-gate-budget.json'), readFileSync(fileURLToPath(new URL('../.github/fast-gate-budget.json', import.meta.url))));
  writeFileSync(join(dir, '.gitignore'), '.ashlr-gate/\nnode_modules/\n');
  writeFileSync(join(dir, 'package-lock.json'), '{"lockfileVersion":3}');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
  git('update-ref', 'refs/remotes/origin/master', 'HEAD');
  return dir;
}

function runVerify(dir: string) {
  return spawnSync(process.execPath, ['scripts/verify-changed.mjs'], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, HOME: dir, PHANTOM_VERIFY_PASSED_DIR: '', PHANTOM_VERIFY_FORCE: '' },
    timeout: 120_000,
  });
}

const passLines = (stdout: string, label: string) => stdout.match(new RegExp(`^PASS ${label}$`, 'gm')) ?? [];

/** Untracked tools/ files: one python, one shell, ten node-shebang scripts — three spawn checks, node sharded. */
function seedPoolRepo(dir: string) {
  mkdirSync(join(dir, 'tools'), { recursive: true });
  writeFileSync(join(dir, 'tools/build.py'), 'print("ok")\n');
  writeFileSync(join(dir, 'tools/run.sh'), 'echo ok\n');
  for (let index = 0; index < 10; index += 1) {
    writeFileSync(join(dir, `tools/node-tool-${index}`), '#!/usr/bin/env node\nconsole.log("ok");\n');
  }
}

afterEach(() => {
  for (const dir of poolFixtures.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('verify-changed parallel syntax pool', () => {
  it('runs independent spawn checks concurrently and merges shards into one verdict', () => {
    const dir = poolFixture();
    seedPoolRepo(dir);
    const result = runVerify(dir);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(passLines(result.stdout, 'python syntax check')).toHaveLength(1);
    expect(passLines(result.stdout, 'shell syntax check')).toHaveLength(1);
    // Ten node-shebang files exceed the shard minimum: two workers merge
    // back into the single PASS line the serial run printed.
    expect(passLines(result.stdout, 'node syntax check')).toHaveLength(1);
    expect(result.stdout).toContain('PASS verify dedupe: recorded tree');
  }, 120_000);

  it('surfaces a sharded failure as a path-qualified FAIL and exit 1', () => {
    const dir = poolFixture();
    seedPoolRepo(dir);
    writeFileSync(join(dir, 'tools/node-tool-bad'), '#!/usr/bin/env node\nconst = ;\n');
    const result = runVerify(dir);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('FAIL node syntax check: tools/node-tool-bad');
    expect(passLines(result.stdout, 'node syntax check')).toHaveLength(0);
    expect(passLines(result.stdout, 'python syntax check')).toHaveLength(1);
  }, 120_000);
});
