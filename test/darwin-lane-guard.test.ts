import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DARWIN_TEST_FILES } from './config/darwin-lane-membership.mjs';
import { DARWIN_PORTABLE_FILES } from './config/darwin-lane-portable.mjs';
import { DARWIN_TEST_PATTERN } from './config/darwin-lane-rule.mjs';

// Hosted Mac exhaustive runs only DARWIN_TEST_FILES; Linux exhaustive runs the
// complete general inventory. Any general test that touches macOS-only behavior
// must be listed, so the Mac lane cannot silently lose it.
const root = process.cwd();
const sharded = readFileSync(join(root, 'scripts/test-ci-sharded.mjs'), 'utf8');
const isolated = new Set([...(/^const isolatedSuites = \[([\s\S]*?)\n\];$/m.exec(sharded)?.[1] ?? '').matchAll(/'(test\/[^']+)'/g)].map((m) => m[1]));
const acceptance = /const isolatedAcceptance = '([^']+)'/.exec(sharded)?.[1];
if (acceptance) isolated.add(acceptance);

// Any host-platform check means the file may assert macOS-only behavior.
const PLATFORM_REFERENCE = /process\.platform|os\.platform\(|platform\(\)|isDarwin|IS_DARWIN|IS_MAC|darwinOnly/;

describe('darwin lane membership', () => {
  const matching = readdirSync(join(root, 'test')).filter((name) => name.endsWith('.test.ts'))
    .map((name) => `test/${name}`).filter((file) => !isolated.has(file))
    .filter((file) => DARWIN_TEST_PATTERN.test(readFileSync(join(root, file), 'utf8'))).sort();
  it('lists exactly the general test files that match the macOS pattern, minus proven-portable ones', () => {
    const portable = new Set(DARWIN_PORTABLE_FILES);
    expect([...DARWIN_TEST_FILES]).toEqual(matching.filter((file) => !portable.has(file)));
  });
  it('admits a portable file only while it still matches and has no platform reference', () => {
    expect([...DARWIN_PORTABLE_FILES]).toEqual([...new Set(DARWIN_PORTABLE_FILES)].sort());
    for (const file of DARWIN_PORTABLE_FILES) {
      expect(matching, file).toContain(file);
      expect(PLATFORM_REFERENCE.test(readFileSync(join(root, file), 'utf8')), file).toBe(false);
    }
  });
  it('is sorted, unique and excludes the isolated suites', () => {
    expect([...DARWIN_TEST_FILES]).toEqual([...new Set(DARWIN_TEST_FILES)].sort());
    expect(isolated.size).toBeGreaterThan(0);
    for (const file of DARWIN_TEST_FILES) expect(isolated.has(file)).toBe(false);
  });
});
