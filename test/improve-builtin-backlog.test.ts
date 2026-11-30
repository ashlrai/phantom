/**
 * Built-in improvement backlog metric contract. The cloud outcome pipeline
 * (backlog-sync → measure-sync → observe-sync) only engages for items that
 * declare a MetricSpec, and measurement runs the runner inside a detached
 * worktree at the PR's merge base and head. A built-in item whose metric
 * fails validation or whose runner is absent from the checkout would
 * register a proposal that can never be measured — this suite pins the
 * contract so that cannot ship silently.
 */
import { describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { BUILTIN_IMPROVEMENT_BACKLOG } from '../src/core/cloud/improvement-backlog.js';
import { validBacklogItem } from '../src/core/cloud/backlog.js';
import { validateMetricSpec } from '../src/core/improve/outcomes.js';

const ROOT = join(import.meta.dirname, '..');

describe('BUILTIN_IMPROVEMENT_BACKLOG', () => {
  it('every item survives the same validation user backlog items get', () => {
    for (const entry of BUILTIN_IMPROVEMENT_BACKLOG) {
      expect(validBacklogItem(entry), entry.id).not.toBeNull();
    }
  });

  it('declares at least one measurable item so the outcome pipeline is not starved', () => {
    const measured = BUILTIN_IMPROVEMENT_BACKLOG.filter((entry) => entry.metric !== undefined);
    expect(measured.length).toBeGreaterThan(0);
  });

  it('every declared metric validates and its node runner exists in the checkout', async () => {
    for (const entry of BUILTIN_IMPROVEMENT_BACKLOG) {
      if (entry.metric === undefined) continue;
      const spec = validateMetricSpec(entry.metric);
      expect(spec.name).toBe(entry.metric.name);
      if (spec.runner.kind !== 'node') continue;
      const runner = join(ROOT, spec.runner.path);
      expect(existsSync(runner), `${entry.id} runner ${spec.runner.path}`).toBe(true);
      // Runners that export METRIC_NAME must emit the declared name; the
      // ledger's parseMetricOutput enforces the contract at measure time
      // for runners that keep it internal.
      const mod = (await import(pathToFileURL(runner).href)) as { METRIC_NAME?: unknown };
      if (typeof mod.METRIC_NAME === 'string') {
        expect(mod.METRIC_NAME, `${entry.id} runner metric name`).toBe(spec.name);
      }
    }
  });
});
