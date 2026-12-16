/**
 * Some suites pin the exact bytes of repository files by sha256, for example the
 * m454 reviewed implementation pins in test/m454.agent-skills-routing-challenge.test.ts.
 * Those suites can be real-io, which the fast gate skips, so a PR that edits a
 * pinned file used to land and turn master red afterwards (#14239 broke m454).
 *
 * This unit test scans test files (*.test.ts) for ['<repo path>', '<sha256>'] pins of
 * tracked source files (dist/ output is derived and skipped), and checks each
 * pinned file still has its pinned digest. The fast gate runs it whenever a
 * pinned file or this test changes, so the PR that edits the file fails unless
 * it updates the pin.
 *
 * It does not weaken pinning: it only checks that pinned bytes are unchanged.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..');
const PIN = /\[\s*'((?:src|scripts|test|\.github)\/[A-Za-z0-9_./-]+)'\s*,\s*'([0-9a-f]{64})'\s*,?\s*\]/g;

function testFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) testFiles(full, out);
    else if (name.endsWith('.test.ts')) out.push(full);
  }
  return out;
}

function digest(path: string): string {
  const bytes = readFileSync(path);
  return createHash('sha256').update(Buffer.from(bytes.toString('utf8').replace(/\r\n/g, '\n'), 'utf8')).digest('hex');
}

it('keeps every source file pinned by sha256 in a test at its pinned digest', () => {
  const pins: { suite: string; path: string; expected: string }[] = [];
  for (const file of testFiles(join(ROOT, 'test'))) {
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(PIN)) pins.push({ suite: relative(ROOT, file), path: m[1]!, expected: m[2]! });
  }
  expect(pins.some((p) => p.suite === 'test/m454.agent-skills-routing-challenge.test.ts')).toBe(true);
  const drift = pins
    .filter((p) => existsSync(join(ROOT, p.path)))
    .filter((p) => digest(join(ROOT, p.path)) !== p.expected)
    .map((p) => `${p.path} is ${digest(join(ROOT, p.path))}, pinned ${p.expected} in ${p.suite}`);
  expect(drift, 'A pinned file changed. Update its reviewed digest (and any combined digest or fixture that records it) in the same PR.').toEqual([]);
});
