import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { emptyChangedTests } from '../scripts/verify-changed.mjs';

describe('emptyChangedTests', () => {
  it.each(['', '  \n\t', '// it("ignored")\n/* describe("ignored") */'])('rejects empty or comment-only text', (text) => {
    const path = 'test/empty.test.ts';
    expect(emptyChangedTests([path], (actual: string) => {
      expect(actual).toBe(resolve(path));
      return text;
    })).toEqual([path]);
  });

  it.each(['it("works", () => {})', 'describe.skip("later", () => {})'])('accepts a declaration', (text) => {
    expect(emptyChangedTests(['test/real.test.ts'], () => text)).toEqual([]);
  });

  it.each([
    // The registration-shim convention: a suite under src/ runs only when a
    // test/ file imports it, so the shim's whole payload is that import.
    "// Register the colocated suite.\nimport '../src/core/comms/email-drop-bridge.test.js';\n",
    "export { run } from '../src/core/agents/recut-desk-n1s127.test.js';\n",
    "const suite = await import('../src/core/verse/fleet-graph-api.test.ts');\n",
    "import '../src/core/fleet/red-pr-fix-job.test.tsx';\n",
  ])('accepts a registration shim whose only payload is a suite import', (text) => {
    expect(emptyChangedTests(['test/shim.test.ts'], () => text)).toEqual([]);
  });

  it.each([
    // Type-only imports never load the module, so they register nothing.
    "import type { T } from '../src/core/x.test.js';\n",
    // A non-suite module import executes no tests.
    "import { helper } from '../src/core/helper.js';\n",
    // A commented-out import was stripped before the scan and registers nothing.
    "// import '../src/core/x.test.js';\n",
  ])('still rejects files whose imports cannot register a suite', (text) => {
    expect(emptyChangedTests(['test/shim.test.ts'], () => text)).toEqual(['test/shim.test.ts']);
  });

  it('ignores non-test files without reading them', () => {
    expect(emptyChangedTests(['src/example.ts'], () => { throw new Error('unexpected read'); })).toEqual([]);
  });

  it('does not report read errors as empty', () => {
    expect(emptyChangedTests(['test/unreadable.test.ts'], () => { throw new Error('unreadable'); })).toEqual([]);
  });
});
