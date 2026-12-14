import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { runNodeSyntaxCheck, selectChangedFiles } from '../scripts/verify-changed.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/verify-changed.mjs', import.meta.url));

describe('selectChangedFiles jsFiles', () => {
  it('selects dotted JS-family files in shipped trees and skips every exempt boundary', () => {
    const selection = selectChangedFiles(
      [
        'scripts/build.mjs', 'scripts/lib/helper.js', 'test/helpers/preload.cjs',
        'src/core/web/public/app.js', 'site/assets/app.js', '.github/tests/suite.test.mjs',
        'contrib/mac/bridge.test.mjs', 'examples/first-verified-change/src/slugify.js',
        'eslint.config.js', 'vitest.config.coverage.mjs',
        // Exempt: the detached trees own their toolchain and the detached
        // check already parses every script file there.
        'src/raycast/eslint.config.js', 'examples/universe-site/scripts/verify-static.mjs',
        // Exempt: eslint-ignored scratch, not shipped source.
        'workplans/helper.mjs', 'workplans/2026-09-12-x/run.mjs', 'undefined/scratch.js',
        // Exempt: test/fixtures payloads may intentionally embed broken script.
        'test/fixtures/mock-mcp-server.mjs', 'test/fixtures/nested/payload.js',
        // Near misses: other extensions, dotted basenames that are not JS,
        // and a deleted file (no file left to parse).
        'scripts/tool.ts', 'scripts/data.json', 'scripts/run.command', 'docs/page.mdx',
        'gone.mjs',
      ],
      [
        'scripts/build.mjs', 'scripts/lib/helper.js', 'test/helpers/preload.cjs',
        'src/core/web/public/app.js', 'site/assets/app.js', '.github/tests/suite.test.mjs',
        'contrib/mac/bridge.test.mjs', 'examples/first-verified-change/src/slugify.js',
        'eslint.config.js', 'vitest.config.coverage.mjs',
        'src/raycast/eslint.config.js', 'examples/universe-site/scripts/verify-static.mjs',
        'workplans/helper.mjs', 'workplans/2026-09-12-x/run.mjs', 'undefined/scratch.js',
        'test/fixtures/mock-mcp-server.mjs', 'test/fixtures/nested/payload.js',
        'scripts/tool.ts', 'scripts/data.json', 'scripts/run.command', 'docs/page.mdx',
      ],
    );
    expect(selection.jsFiles).toEqual([
      '.github/tests/suite.test.mjs',
      'contrib/mac/bridge.test.mjs',
      'eslint.config.js',
      'examples/first-verified-change/src/slugify.js',
      'scripts/build.mjs',
      'scripts/lib/helper.js',
      'site/assets/app.js',
      'src/core/web/public/app.js',
      'test/helpers/preload.cjs',
      'vitest.config.coverage.mjs',
    ]);
  });

  it('keeps the node bucket disjoint from the shebang buckets: dotted names never reach selectShebangScripts', () => {
    // selectShebangScripts requires a dotless basename, so a .js file can
    // only arrive through jsFiles — the merge in main() cannot double-count.
    const selection = selectChangedFiles(['bin/tool', 'scripts/x.mjs'], ['bin/tool', 'scripts/x.mjs']);
    expect(selection.jsFiles).toEqual(['scripts/x.mjs']);
  });
});

describe('runNodeSyntaxCheck on dotted JS files', () => {
  it('parses real .js/.mjs/.cjs files under their resolved module grammar and rejects real errors', () => {
    const root = mkdtempSync(join(tmpdir(), 'verify-js-check-'));
    try {
      writeFileSync(join(root, 'ok.mjs'), 'import { readFileSync } from \'node:fs\';\nexport const y = readFileSync;\n');
      writeFileSync(join(root, 'ok.cjs'), 'const path = require(\'node:path\');\nmodule.exports = { path };\n');
      // An ambiguous .js carrying ESM syntax verifies through Node's
      // module detection — the same grammar Node applies when it runs.
      writeFileSync(join(root, 'ok.js'), 'export const answer = 42;\n');
      writeFileSync(join(root, 'bad.mjs'), 'import { a } from \'b\';\nconst x = ;\n');
      writeFileSync(join(root, 'bad.cjs'), 'module.exports = {\n');
      writeFileSync(join(root, 'bad.js'), 'const = ;\n');
      const ok = ['ok.mjs', 'ok.cjs', 'ok.js'];
      const bad = ['bad.mjs', 'bad.cjs', 'bad.js'];
      expect(runNodeSyntaxCheck(root, ok)).toBe(true);
      expect(runNodeSyntaxCheck(root, bad)).toBe(false);
      expect(runNodeSyntaxCheck(root, [...ok, ...bad])).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// Same fixture shape as verify-changed-syntax-worker.test.ts: a real git
// repo with the script under test plus stub guard scripts, so main() runs
// end to end and the changed-file selection reaches the node bucket.
const poolFixtures: string[] = [];

function poolFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'verify-js-pool-'));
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

afterEach(() => {
  for (const dir of poolFixtures.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('verify-changed node check on dotted JS files', () => {
  it('fails the run on a changed .mjs syntax error with no eslint install present', () => {
    const dir = poolFixture();
    // Untracked changed files: verify-changed collects them through
    // `git status --porcelain --untracked-files=all`. The fixture has no
    // node_modules, so eslint SKIPs — the node check is the only local
    // grammar verdict and must still fire.
    mkdirSync(join(dir, 'tools'), { recursive: true });
    writeFileSync(join(dir, 'tools/helper.mjs'), 'export const ok = 1;\n');
    writeFileSync(join(dir, 'tools/broken.mjs'), 'const x = ;\n');
    const result = runVerify(dir);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('FAIL node syntax check: tools/broken.mjs');
    expect(passLines(result.stdout, 'node syntax check')).toHaveLength(0);
    expect(result.stdout).toContain('SKIP eslint');
  }, 120_000);

  it('passes the run on changed .js/.mjs/.cjs files that parse', () => {
    const dir = poolFixture();
    mkdirSync(join(dir, 'tools'), { recursive: true });
    writeFileSync(join(dir, 'tools/helper.mjs'), 'export const ok = 1;\n');
    writeFileSync(join(dir, 'tools/style.cjs'), 'module.exports = {};\n');
    writeFileSync(join(dir, 'tools/ambiguous.js'), 'export const y = 2;\n');
    const result = runVerify(dir);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(passLines(result.stdout, 'node syntax check')).toHaveLength(1);
  }, 120_000);
});
