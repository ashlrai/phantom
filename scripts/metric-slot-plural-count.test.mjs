import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./metric-slot-plural-count.mjs', import.meta.url));

// measureAt runs `node scripts/metric-slot-plural-count.mjs` with the measured
// worktree as cwd — the script must live inside the tree it measures. Fixtures
// therefore get a copy at the same repo-relative path.
function fixture(files) {
  const root = mkdtempSync(join(tmpdir(), 'slot-metric-'));
  for (const [rel, text] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
  mkdirSync(join(root, 'scripts'), { recursive: true });
  copyFileSync(script, join(root, 'scripts', 'metric-slot-plural-count.mjs'));
  return root;
}

function run(root, args = ['scripts/metric-slot-plural-count.mjs']) {
  return spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8' });
}

test('counts slot(s) occurrences across nested code files and emits the contract line', () => {
  const root = fixture({
    'src/a.ts': 'const a = `x ${n} slot(s)`;\n// another slot(s) here\n',
    'src/deep/b.tsx': 'export const s = "1 slot(s)";\n',
    'src/c.js': 'no match\n',
    'src/notes.md': 'slot(s) in prose does not count\n',
    'src/data.json': '{"k":"slot(s)"}\n',
    'other/d.ts': 'slot(s) outside src does not count\n',
  });
  try {
    for (const args of [['scripts/metric-slot-plural-count.mjs'], [join(root, 'scripts', 'metric-slot-plural-count.mjs')]]) {
      const result = run(root, args);
      assert.equal(result.status, 0, result.stderr);
      const lines = result.stdout.trim().split('\n');
      assert.equal(lines.length, 1);
      assert.deepEqual(JSON.parse(lines[0]), { metric: 'slot-plural-literals', value: 3 });
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('reports zero when src exists but holds no matches', () => {
  const root = fixture({ 'src/clean.ts': 'export const ok = true;\n' });
  try {
    const result = run(root);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout.trim()), { metric: 'slot-plural-literals', value: 0 });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('exits nonzero with no metric line when src is missing so measurement stays unknown', () => {
  const root = mkdtempSync(join(tmpdir(), 'slot-metric-'));
  try {
    const result = spawnSync(process.execPath, [script], { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /cannot read/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
