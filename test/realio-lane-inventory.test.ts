import { describe, expect, it } from 'vitest';
import { realIoLaneInventory, uncollectedTestFiles, colocatedBackendTestFiles, colocatedSuiteImporters, unregisteredColocatedSuites } from '../scripts/realio-lane-inventory.mjs';
import configuration from '../vitest.config.js';
import { SERIAL_CPU_TEST_FILES } from './config/serial-cpu-lane-membership.mjs';
import { REAL_IO_TEST_FILES } from './config/realio-lane-membership.mjs';

describe('real-I/O lane inventory', () => {
  it('counts only discovered members and keeps other tests in the unit lane', () => {
    expect(realIoLaneInventory(['test/io.test.ts'], ['test/io.test.ts', 'test/unit.test.ts']))
      .toEqual({ stale: [], overlap: [], serialCpuCount: 0, realIoCount: 1, unitCount: 1 });
  });

  it('reports every absent fleet dependency instead of counting uncollected tests', () => {
    const absent = ['test/fleet-coordination.test.ts', 'test/fleet-cli.test.ts', 'test/fleet-snapshot.test.ts'];
    expect(realIoLaneInventory(['test/io.test.ts', ...absent], ['test/io.test.ts']))
      .toEqual({ stale: absent, overlap: [], serialCpuCount: 0, realIoCount: 1, unitCount: 0 });
  });

  it('normalizes Windows separators in both inventories and deduplicates identities', () => {
    expect(realIoLaneInventory(
      ['test\\nested\\io.test.ts', 'test/nested/io.test.ts', 'test\\missing.test.ts'],
      ['test/nested/io.test.ts', 'test\\unit.test.ts', 'test/unit.test.ts'],
    )).toEqual({ stale: ['test/missing.test.ts'], overlap: [], serialCpuCount: 0, realIoCount: 1, unitCount: 1 });
  });

  it('never reports negative counts when no registered tests are collected', () => {
    expect(realIoLaneInventory(['test/missing.test.ts'], []))
      .toEqual({ stale: ['test/missing.test.ts'], overlap: [], serialCpuCount: 0, realIoCount: 0, unitCount: 0 });
    expect(realIoLaneInventory([], ['test/unit.test.ts']))
      .toEqual({ stale: [], overlap: [], serialCpuCount: 0, realIoCount: 0, unitCount: 1 });
  });
});


describe('serial CPU collection partition', () => {
  it('counts a serial CPU member once and fails overlapping or stale memberships visibly', () => {
    expect(realIoLaneInventory(['test/io.test.ts'], ['test/io.test.ts', 'test/cpu.test.ts', 'test/unit.test.ts'], ['test/cpu.test.ts']))
      .toEqual({ stale: [], overlap: [], realIoCount: 1, serialCpuCount: 1, unitCount: 1 });
    expect(realIoLaneInventory(['test/cpu.test.ts'], ['test/cpu.test.ts'], ['test/cpu.test.ts', 'test/missing.test.ts']))
      .toEqual({ stale: ['test/missing.test.ts'], overlap: ['test/cpu.test.ts'], realIoCount: 1, serialCpuCount: 0, unitCount: 0 });
  });

  it('keeps the complete measured file in exactly one late project with unchanged bounds', () => {
    const config = configuration as { test: { include?: unknown; pool?: string; projects: Array<{ test: Record<string, unknown> }> } };
    const project = (name: string) => config.test.projects.find((entry) => entry.test.name === name)!.test;
    expect(config.test.include).toBeUndefined();
    expect(config.test.pool).toBe('forks');
    expect(SERIAL_CPU_TEST_FILES).toEqual(['test/memory-evaluation-performance.test.ts', 'test/runtime-probe-event-loop.test.ts']);
    expect(project('unit').exclude).toEqual(expect.arrayContaining([...SERIAL_CPU_TEST_FILES]));
    expect(project('real-io').include).toEqual(REAL_IO_TEST_FILES);
    for (const file of SERIAL_CPU_TEST_FILES) expect(REAL_IO_TEST_FILES).not.toContain(file);
    expect(project('serial-cpu')).toMatchObject({ include: [...SERIAL_CPU_TEST_FILES], maxWorkers: 1,
      fileParallelism: false, testTimeout: 5000, hookTimeout: 5000, sequence: { groupOrder: 3 } });
    expect(project('unit').sequence).toEqual({ groupOrder: 1 });
    expect(project('real-io').sequence).toEqual({ groupOrder: 2 });
  });
});

describe('uncollected test files', () => {
  it('flags test-pattern files under test/ that no lane collects', () => {
    expect(uncollectedTestFiles([
      'test/order-execution-join-390.test.tsx',
      'test/nested/deep.test.jsx',
      'test/helper.test.mts',
      'test/legacy.test.js',
      'test/legacy.test.cjs',
      'test/widget.spec.ts',
      'test/node-suite.test.mjs',
      'test/backend.test.ts',
      'test/config/realio-lane-membership.mjs',
      'src/web-ui/routes/x.test.tsx',
      'desktop/src/x.test.tsx',
    ])).toEqual([
      'test/order-execution-join-390.test.tsx',
      'test/nested/deep.test.jsx',
      'test/helper.test.mts',
      'test/legacy.test.js',
      'test/legacy.test.cjs',
      'test/widget.spec.ts',
    ]);
  });

  it('accepts the extensions the vitest and node:test lanes do collect', () => {
    expect(uncollectedTestFiles([
      'test/unit.test.ts',
      'test/io.test.ts',
      'test/memory-evaluation-performance.test.ts',
      'test/release-prep-retry.test.mjs',
      'test/contracts/phantom-secrets-cli.test.mjs',
      'test/pr-tree-triage.test.py',
      'test/__snapshots__/cli-status-json.test.ts.snap',
    ])).toEqual([]);
  });
});

describe('colocated backend test files', () => {
  it('keeps src/ suites outside the web-ui and raycast carve-outs', () => {
    expect(colocatedBackendTestFiles([
      'src/core/comms/email-drop-bridge.test.ts',
      'src/core/nested/deep.test.tsx',
      'src/x.test.ts',
      // Only the top-level subtrees are carved out — a same-named segment
      // deeper in the tree is still a backend suite.
      'src/core/web-ui/x.test.ts',
      'src/web-ui-extra/x.test.ts',
    ])).toEqual([
      'src/core/comms/email-drop-bridge.test.ts',
      'src/core/nested/deep.test.tsx',
      'src/x.test.ts',
      'src/core/web-ui/x.test.ts',
      'src/web-ui-extra/x.test.ts',
    ]);
  });

  it('drops the trees vitest collects directly and non-suite files', () => {
    expect(colocatedBackendTestFiles([
      'src/web-ui/routes/x.test.ts',
      'src/web-ui/nested/x.test.tsx',
      'src/raycast/ext/foo.test.ts',
      'src/core/x.ts',
      'src/core/x.test.mts',
      'src/core/x.test.jsx',
      'src/core/x.spec.ts',
      'test/x.test.ts',
      'desktop/x.test.ts',
    ])).toEqual([]);
  });
});

describe('colocated suite registration', () => {
  const colocated = ['src/core/comms/email-drop-bridge.test.ts', 'src/core/agents/orphan.test.ts'];

  it('registers a suite through a relative import of its .js specifier', () => {
    const sources = [
      { path: 'test/email-drop-bridge.test.ts', text: "import '../src/core/comms/email-drop-bridge.test.js';\n" },
    ];
    expect(unregisteredColocatedSuites(colocated, sources)).toEqual(['src/core/agents/orphan.test.ts']);
    expect(colocatedSuiteImporters(colocated, sources).get('src/core/comms/email-drop-bridge.test.ts'))
      .toEqual(new Set(['test/email-drop-bridge.test.ts']));
  });

  it('registers through export-from, dynamic import and nested test dirs', () => {
    const sources = [
      { path: 'test/nested/deep.test.ts', text: "export { run } from '../../src/core/comms/email-drop-bridge.test.js';\n" },
      { path: 'test/other.test.ts', text: "const m = await import('../src/core/comms/email-drop-bridge.test.js');\n" },
    ];
    expect(unregisteredColocatedSuites(colocated, sources)).toEqual(['src/core/agents/orphan.test.ts']);
    expect([...(colocatedSuiteImporters(colocated, sources).get('src/core/comms/email-drop-bridge.test.ts') ?? [])].sort())
      .toEqual(['test/nested/deep.test.ts', 'test/other.test.ts']);
  });

  it('does not count type-only imports or specifiers that miss the suite', () => {
    const sources = [
      { path: 'test/types.test.ts', text: "import type { X } from '../src/core/comms/email-drop-bridge.test.js';\n" },
      // Names the implementation module, not the suite: the .test infix
      // keeps the resolution from landing on the colocated file.
      { path: 'test/impl.test.ts', text: "import { bridge } from '../src/core/comms/email-drop-bridge.js';\n" },
      // A sibling suite is not this suite.
      { path: 'test/sibling.test.ts', text: "import '../src/core/agents/orphan-extra.test.js';\n" },
    ];
    expect(unregisteredColocatedSuites(colocated, sources)).toEqual(colocated);
    expect(colocatedSuiteImporters(colocated, sources).size).toBe(0);
  });

  it('resolves the .ts extension spelling and reports every unregistered suite', () => {
    const sources = [
      { path: 'test/x.test.ts', text: "import '../src/core/comms/email-drop-bridge.test.ts';\n" },
    ];
    expect(unregisteredColocatedSuites(colocated, sources)).toEqual(['src/core/agents/orphan.test.ts']);
    expect(unregisteredColocatedSuites([], sources)).toEqual([]);
    expect(unregisteredColocatedSuites(colocated, [])).toEqual(colocated);
  });
});
