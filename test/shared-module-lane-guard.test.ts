import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import configuration from '../vitest.config.js';
import { REAL_IO_TEST_FILES } from './config/realio-lane-membership.mjs';
import { SERIAL_CPU_TEST_FILES } from './config/serial-cpu-lane-membership.mjs';
import { SHARED_MODULE_TEST_FILES } from './config/shared-module-lane-membership.mjs';
import { SHARED_MODULE_LEAK_PATTERN } from './config/shared-module-lane-rule.mjs';

const root = join(import.meta.dirname, '..');

describe('shared-module (isolate: false) unit lane', () => {
  it('lists each member once, sorted, as an existing top-level unit test file', () => {
    expect(SHARED_MODULE_TEST_FILES.length).toBeGreaterThan(0);
    expect(new Set(SHARED_MODULE_TEST_FILES).size).toBe(SHARED_MODULE_TEST_FILES.length);
    expect([...SHARED_MODULE_TEST_FILES]).toEqual([...SHARED_MODULE_TEST_FILES].sort());
    const isolated = new Set([...REAL_IO_TEST_FILES, ...SERIAL_CPU_TEST_FILES]);
    for (const file of SHARED_MODULE_TEST_FILES) {
      expect(file, file).toMatch(/^test\/[^/]+\.test\.ts$/);
      expect(existsSync(join(root, file)), `${file} no longer exists; remove it from the list`).toBe(true);
      expect(isolated.has(file), `${file} is also in an isolated lane`).toBe(false);
    }
  });

  it('admits no member that mocks, stubs, spies, fakes timers or writes process or global state', () => {
    const leaking = SHARED_MODULE_TEST_FILES.filter((file) =>
      SHARED_MODULE_LEAK_PATTERN.test(readFileSync(join(root, file), 'utf8')));
    expect(leaking, 'move these back to the isolated unit project (remove them from shared-module-lane-membership.mjs)').toEqual([]);
  });

  it('runs members once, beside the unit lane, with its caps and timeouts but without isolation', () => {
    const config = configuration as { test: { projects: Array<{ test: Record<string, unknown> }> } };
    const project = (name: string) => config.test.projects.find((entry) => entry.test.name === name)!.test;
    const unit = project('unit'); const shared = project('unit-shared');
    expect(shared.include).toEqual([...SHARED_MODULE_TEST_FILES]);
    expect(shared.isolate).toBe(false);
    expect(unit.exclude).toEqual(expect.arrayContaining([...SHARED_MODULE_TEST_FILES]));
    for (const key of ['maxWorkers', 'testTimeout', 'hookTimeout', 'sequence']) expect(shared[key], key).toEqual(unit[key]);
  });
});
