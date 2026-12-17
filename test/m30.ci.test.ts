/**
 * M30 POLISH — CI workflow guard.
 *
 * Parses .github/workflows/ci.yml using the existing YAML dependency for topology
 * and asserts the CI runs on Node 22.15+ (the hard minimum — install.sh hard-fails
 * below 22.15, so a 20+22 matrix would silently lie), runs the required
 * typecheck / lint / build / test steps with hermetic isolation, that npm
 * caching is enabled, and that CI remains read-only without deploy, registry
 * publication, or signing authority. Trusted attestation uses a separate workflow.
 * Read-only; touches no real config.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, globSync, readFileSync, mkdtempSync, writeFileSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { parse } from 'yaml';
import { NPM_BUILD_STEPS } from '../scripts/build-outputs.mjs';
// Plain-JS CI proof helper; exercised here as the real contract, not a copy.
import { proveHistoryFastPath } from '../.github/scripts/ci-history-source.mjs';
import { diffNeedsOsLegs, WINDOWS_FAST_TESTS } from '../.github/scripts/ci-os-paths.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');

const ciYml = readFileSync(resolve(repoRoot, '.github/workflows/ci.yml'), 'utf8');
const vitestConfig = readFileSync(resolve(repoRoot, 'vitest.config.ts'), 'utf8');
const sourceBinding = readFileSync(resolve(repoRoot, '.github/scripts/ci-source-binding.mjs'), 'utf8');
const qualificationLane = readFileSync(resolve(repoRoot, '.github/scripts/ci-qualification-lane.mjs'), 'utf8');

function workflowJob(id: string): string {
  const raw = (key: string): string => ciYml.match(new RegExp(`^ {2}${key}:\\n[\\s\\S]*?(?=^ {2}[\\w-]+:|$(?![\\s\\S]))`, 'm'))?.[0] ?? '';
  const job = raw(id);
  // Expand only this reviewed alias for the existing source-level step guards.
  const sharedSteps = raw('ci').match(/^ {4}steps: &node_ci_steps\n[\s\S]*/m)?.[0] ?? '';
  return job.replace('    steps: *node_ci_steps', sharedSteps);
}

const pkg = JSON.parse(
  readFileSync(resolve(repoRoot, 'package.json'), 'utf8'),
) as { engines?: { node?: string }; scripts?: Record<string, string> };

function vitestCallRoot(expression: ts.Expression): string | undefined {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return vitestCallRoot(expression.expression);
  if (ts.isCallExpression(expression)) return vitestCallRoot(expression.expression);
  return undefined;
}

function staticEachTitleValues(expression: ts.Expression): string[] | undefined {
  if (!ts.isCallExpression(expression) ||
    !ts.isPropertyAccessExpression(expression.expression) ||
    expression.expression.name.text !== 'each') return undefined;
  let table = expression.arguments[0];
  while (table && (ts.isAsExpression(table) || ts.isParenthesizedExpression(table))) {
    table = table.expression;
  }
  if (!table || !ts.isArrayLiteralExpression(table)) return undefined;
  const values: string[] = [];
  for (const row of table.elements) {
    if (!ts.isStringLiteral(row) && !ts.isNoSubstitutionTemplateLiteral(row)) return undefined;
    values.push(row.text);
  }
  return values;
}

function declaredTestTitles(file: string): string[] {
  const path = resolve(repoRoot, file);
  const source = ts.createSourceFile(
    path,
    readFileSync(path, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const titles: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ['it', 'test'].includes(vitestCallRoot(node.expression) ?? '')) {
      const title = node.arguments[0];
      if (title && (ts.isStringLiteral(title) || ts.isNoSubstitutionTemplateLiteral(title))) {
        const eachValues = staticEachTitleValues(node.expression);
        if (eachValues && title.text.split('%s').length === 2) {
          titles.push(...eachValues.map((value) => title.text.replace('%s', value)));
        } else {
          titles.push(title.text);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return titles;
}

describe('M30 CI workflow', () => {
  it('keeps backend suites inside the release and Mac coverage inventory', () => {
    const config = readFileSync(resolve(repoRoot, 'vitest.config.ts'), 'utf8');
    expect(config).toContain("include: ['test/**/*.test.ts']");
    for (const file of ['email-drop-bridge', 'fleet-graph-api', 'red-pr-fix-job']) {
      const wrapper = readFileSync(resolve(repoRoot, `test/${file}.test.ts`), 'utf8');
      expect(wrapper).toContain("import '../src/");
      expect(wrapper).toContain(`/${file}.test.js';`);
    }
    for (const file of ['order-trace', 'leader-api.orders', 'fleet-holds-api', 'fleet-red-fix']) {
      const suite = readFileSync(resolve(repoRoot, `test/${file}.test.ts`), 'utf8');
      expect(suite).toMatch(/from '\.\.\/src\//);
      expect(suite).toMatch(/\b(?:it|test)(?:\.each\([^\n]*\))?\s*\(/);
    }
  });

  it('routes only exact ecosystem PR edits to a read-only site check', () => {
    const classifier = workflowJob('classify');
    const site = workflowJob('site');
    expect(classifier).toContain('run: node .github/scripts/ci-site-lane.mjs');
    expect(classifier).toContain('run: node .github/scripts/ci-source-binding.mjs');
    expect(classifier).toContain('fetch-depth: 1');
    expect(classifier).toContain("- name: Fetch the candidate range\n        if: github.event_name == 'pull_request' || github.event_name == 'merge_group'");
    expect(classifier).toContain('node .github/scripts/ci-fetch-range.mjs');
    expect(classifier).toContain('filter: blob:none');
    expect(classifier).toContain("- name: Classify OS-sensitive paths\n        id: os\n        if: github.event_name == 'pull_request' || github.event_name == 'merge_group'");
    expect(classifier).toContain("- name: Select daily Mac rotation\n        id: mac\n        if: github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'");
    expect(site).toContain('run: node .github/scripts/ci-source-binding.mjs');
    expect(site).toContain('run: node --test .github/tests/ci-site-lane.test.mjs');
    expect(site).toContain('run: npm run test:ci -- test/site-ecosystem-smoke.test.ts');
    expect(site).not.toMatch(/continue-on-error|upload-artifact|npm publish|deploy/);
    expect(ciYml).not.toMatch(/paths-ignore:|pull_request_target:/);
    const policy = readFileSync(resolve(repoRoot, '.github/scripts/ci-site-lane.mjs'), 'utf8');
    expect(policy).toContain("if (eventName !== 'pull_request') return 'full'");
    expect(policy).toContain("if (paths.some((path) => !allowed.has(path))) return 'full'");
  });

  it('routes docs-only PRs to an Ubuntu docs check instead of the OS matrix', () => {
    const docs = workflowJob('docs');
    expect(docs).toContain("if: needs.classify.outputs.lane == 'docs'");
    expect(docs).toContain('runs-on: ubuntu-latest');
    expect(docs).toContain('run: node .github/scripts/ci-source-binding.mjs');
    expect(docs).toContain('run: node --test .github/tests/ci-site-lane.test.mjs');
    expect(docs).toContain('run: npm run check:docs');
    expect(docs).toContain('node .github/scripts/select-docs-markdown-tests.mjs');
    expect(docs).toContain('npm run test:ci -- "${files[@]}"');
    expect(docs).not.toContain('grep -lE');
    expect(docs).not.toMatch(/continue-on-error|upload-artifact|npm publish|deploy|macos|windows/);
    for (const name of ['ci', 'ci-shared-macos', 'mac-general', 'mac-isolated', 'native-macos-broker-foundation', 'windows-service-authority']) {
      expect(workflowJob(name)).toContain("needs.classify.outputs.lane == 'full'");
    }
    const policy = readFileSync(resolve(repoRoot, '.github/scripts/ci-site-lane.mjs'), 'utf8');
    expect(policy).toContain("export function classifyDocsLane({ eventName, base, head, cwd }) {\n  if (eventName !== 'pull_request') return 'full';");
  });

  it('publishes one fail-closed Merge Gate result for exactly the selected lane', () => {
    const { jobs } = parse(ciYml) as { jobs: Record<string, Record<string, unknown>> };
    const gate = jobs['merge-gate']!;
    const full = ['ci', 'windows-service-authority'];
    const keys = ['secret-shape', 'secret-scan', 'classify', 'clean-tree', 'quick', 'fast-gate', 'site', 'docs', ...full, 'release-build'];
    expect(gate.name).toBe('Merge Gate');
    expect(gate.needs).toEqual(keys);
    expect(gate.if).toBe('${{ always() }}');
    expect(gate['continue-on-error']).toBeUndefined();
    // The secret-shape scan always runs: no if, no paths filter.
    expect(jobs['secret-shape']!.if).toBeUndefined();
    expect(jobs['secret-shape']!.needs).toBeUndefined();
    // The diff secret scan is the same unconditional security floor.
    expect(jobs['secret-scan']!.if).toBeUndefined();
    expect(jobs['secret-scan']!.needs).toBeUndefined();
    expect(jobs['secret-scan']!.name).toBe('Secret scan (diff)');
    const steps = gate.steps as { env: Record<string, string>; run: string }[];
    expect(steps).toHaveLength(1);
    expect(steps[0]!.env.GATE_NEEDS).toBe('${{ toJSON(needs) }}');
    expect(steps[0]!.env.SCHEDULE).toBe('${{ github.event.schedule }}');
    const source = steps[0]!.run.match(/node <<'NODE'\n([\s\S]*?)\nNODE(?:\n|$)/)?.[1];
    expect(source).toBeTruthy();
    const execute = (event: string, lane: string, outcomes: Record<string, string>, drop?: string, ref = '', release = false, ready = true, schedule = '') => {
      const dependencies = Object.fromEntries(keys.filter((k) => k !== drop).map((name) => [name, {
        result: outcomes[name] ?? 'skipped', ...(name === 'classify' ? { outputs: { lane, release_gate: String(release) } } : name === 'release-build' ? { outputs: { ready: String(ready) } } : {}),
      }]));
      return () => runInNewContext(source!, {
        process: { env: { GATE_NEEDS: JSON.stringify(dependencies), EVENT_NAME: event, REF: ref, SCHEDULE: schedule } }, console: { log: () => {} },
      });
    };
    const ok = { 'secret-shape': 'success', 'secret-scan': 'success', classify: 'success' };
    // Event matrix (RQ-PH-GATE-SPLIT-1). clean-tree (Check generated files) is
    // required on pull_request, merge_group and master push: success only.
    // Elsewhere (schedule, dispatch, reusable tag push) it is designed not to
    // run, so it must be skipped. authority-drift is advisory, off the gate.
    const fastOk = { ...ok, 'clean-tree': 'success' };
    // RQ-CI-FASTGATE-2: pull_request and merge_group also require fast-gate.
    // clean-tree, secret-shape and secret-scan stay required at the same strength.
    const prOk = { ...fastOk, 'fast-gate': 'success' };
    for (const event of ['pull_request', 'merge_group']) {
      for (const outcome of ['failure', 'cancelled', 'skipped', 'neutral']) {
        expect(execute(event, 'full', { ...prOk, 'clean-tree': outcome, quick: 'success' }), `${event} clean-tree ${outcome}`).toThrow();
        expect(execute(event, 'docs', { ...prOk, 'clean-tree': outcome, quick: 'success' }), `${event} docs clean-tree ${outcome}`).toThrow();
        expect(execute(event, 'full', { ...prOk, 'fast-gate': outcome, quick: 'success' }), `${event} fast-gate ${outcome}`).toThrow();
        expect(execute(event, 'docs', { ...prOk, 'fast-gate': outcome, quick: 'success' }), `${event} docs fast-gate ${outcome}`).toThrow();
      }
      expect(execute(event, 'full', { ...prOk, quick: 'success' }, 'clean-tree'), `${event} clean-tree missing`).toThrow();
      expect(execute(event, 'full', { ...prOk, quick: 'success' }, 'fast-gate'), `${event} fast-gate missing`).toThrow();
      // Quick stays advisory: a failed quick with a green clean-tree and fast-gate still passes.
      expect(execute(event, 'full', { ...prOk, quick: 'failure' }), `${event} quick failure advisory`).not.toThrow();
    }
    for (const event of ['pull_request', 'merge_group']) {
      expect(execute(event, 'full', { ...prOk, quick: 'success' })).not.toThrow();
      expect(execute(event, 'site', { ...prOk, quick: 'success' })).not.toThrow();
      // Quick typecheck is advisory on fast events (Mason 2026-11-13): even a missing result passes.
      expect(execute(event, 'docs', prOk)).not.toThrow();
      expect(execute(event, 'docs', { ...prOk, quick: 'success' })).not.toThrow();
      for (const outcome of ['failure', 'cancelled', 'skipped', 'neutral']) {
        expect(execute(event, 'full', { ...prOk, quick: 'success', 'secret-shape': outcome }), `secret ${outcome}`).toThrow();
        expect(execute(event, 'docs', { ...prOk, quick: 'success', 'secret-shape': outcome }), `docs secret ${outcome}`).toThrow();
        expect(execute(event, 'full', { ...prOk, quick: 'success', 'secret-scan': outcome }), `diff scan ${outcome}`).toThrow();
        expect(execute(event, 'docs', { ...prOk, quick: 'success', 'secret-scan': outcome }), `docs diff scan ${outcome}`).toThrow();
        expect(execute(event, 'full', { ...prOk, quick: outcome }), `quick ${outcome} advisory`).not.toThrow();
        expect(execute(event, 'docs', { ...prOk, quick: outcome }), `docs quick ${outcome} advisory`).not.toThrow();
        expect(execute(event, 'full', { ...prOk, quick: 'success', classify: outcome })).toThrow();
      }
      for (const name of ['site', 'docs', ...full]) {
        expect(execute(event, 'full', { ...prOk, quick: 'success', [name]: 'success' }), `${event} ran ${name}`).toThrow();
      }
      for (const name of keys) expect(execute(event, 'full', { ...prOk, quick: 'success' }, name), `missing ${name}`).toThrow();
      expect(execute(event, 'bogus', { ...prOk, quick: 'success' })).toThrow();
    }
    const complete = { ...ok, ci: 'success', 'windows-service-authority': 'success' };
    // clean-tree never runs on the daily/dispatch/tag-push events: skipped is expected, success tolerated, failure refused.
    expect(execute('schedule', 'full', { ...complete, 'clean-tree': 'success' })).not.toThrow();
    for (const outcome of ['failure', 'cancelled']) expect(execute('schedule', 'full', { ...complete, 'clean-tree': outcome }), `schedule clean-tree ${outcome}`).toThrow();
    // fast-gate is per-PR only: the scheduled full run must skip it.
    for (const outcome of ['success', 'failure', 'cancelled']) {
      expect(execute('schedule', 'full', { ...complete, 'fast-gate': outcome }), `schedule fast-gate ${outcome}`).toThrow();
    }
    for (const event of ['schedule', 'workflow_dispatch']) {
      expect(execute(event, 'full', complete)).not.toThrow();
      expect(execute(event, 'full', { ...complete, quick: 'success' })).toThrow();
      expect(execute(event, 'full', { ...complete, 'secret-shape': 'skipped' })).toThrow();
      expect(execute(event, 'full', { ...complete, 'secret-scan': 'skipped' })).toThrow();
      for (const name of full) {
        for (const outcome of ['failure', 'cancelled', 'skipped', 'neutral']) {
          expect(execute(event, 'full', { ...complete, [name]: outcome }), `${name}: ${outcome}`).toThrow();
        }
      }
    }
    // Every declared schedule cron must match either the full-suite or OS-gate
    // Merge Gate contract so a newly added cron cannot fail Merge Gate on master
    // and poison Auto-tag.
    const fullCrons = ['17 */6 * * *', '17 1,3,5,7,9,10,13,15,17,19,21,23 * * *'];
    const osGateCrons = ['17 11 * * *', '41 5 * * *'];
    const declaredCrons = ((parse(ciYml) as { on: { schedule: Array<{ cron: string }> } }).on.schedule).map((entry) => entry.cron);
    expect(declaredCrons).toEqual([...fullCrons, ...osGateCrons]);
    for (const cron of fullCrons) {
      expect(execute('schedule', 'full', complete, undefined, 'refs/heads/master', false, true, cron), `full cron ${cron}`).not.toThrow();
      expect(execute('schedule', 'full', ok, undefined, 'refs/heads/master', false, true, cron), `full cron ${cron} skipped ci`).toThrow();
    }
    for (const cron of osGateCrons) {
      expect(execute('schedule', 'full', ok, undefined, 'refs/heads/master', false, true, cron), `os-gate cron ${cron}`).not.toThrow();
      for (const required of ['secret-shape', 'secret-scan', 'classify']) {
        for (const outcome of ['failure', 'cancelled', 'skipped', 'neutral']) {
          expect(execute('schedule', 'full', { ...ok, [required]: outcome }, undefined, 'refs/heads/master', false, true, cron), `${cron} ${required} ${outcome}`).toThrow();
        }
      }
      for (const excluded of ['quick', 'fast-gate', 'site', 'docs', ...full, 'release-build']) {
        for (const outcome of ['success', 'failure']) {
          expect(execute('schedule', 'full', { ...ok, [excluded]: outcome }, undefined, 'refs/heads/master', false, true, cron), `${cron} ${excluded} ${outcome}`).toThrow();
        }
      }
      expect(execute('schedule', 'full', { ...ok, 'clean-tree': 'failure' }, undefined, 'refs/heads/master', false, true, cron), `${cron} clean-tree failure`).toThrow();
      expect(execute('schedule', 'full', { ...ok, 'release-build': 'success' }, undefined, 'refs/heads/master', true, true, cron), `${cron} release_gate`).toThrow();
      // OS-gate crons must never bypass Merge Gate on non-schedule events.
      for (const event of ['pull_request', 'merge_group', 'push', 'workflow_dispatch']) {
        expect(execute(event, 'full', ok, undefined, 'refs/heads/master', false, true, cron), `${event} spoofed ${cron}`).toThrow();
      }
    }
    // Release mode reuses prior push CI, but still requires preparation and smoke.
    const releaseOk = { ...ok, 'release-build': 'success' };
    for (const event of ['schedule', 'workflow_dispatch']) {
      expect(execute(event, 'full', releaseOk, undefined, 'refs/heads/master', true)).not.toThrow();
      for (const job of ['release-build']) {
        for (const outcome of ['failure', 'cancelled', 'skipped', 'neutral']) {
          expect(execute(event, 'full', { ...releaseOk, [job]: outcome }, undefined, 'refs/heads/master', true)).toThrow();
        }
      }
      expect(execute(event, 'full', { ...releaseOk, ci: 'success' }, undefined, 'refs/heads/master', true)).toThrow();
      expect(execute(event, 'full', { ...ok, 'release-build': 'success' }, undefined, 'refs/heads/master', true, false)).not.toThrow();
      expect(execute(event, 'full', releaseOk, undefined, 'refs/heads/worker', true)).toThrow();
      expect(execute('workflow_dispatch', 'full', releaseOk, undefined, 'refs/tags/v3.30.28', true)).not.toThrow();
      expect(execute('schedule', 'full', releaseOk, undefined, 'refs/tags/v3.30.28', true)).toThrow();
      expect(execute('push', 'full', releaseOk, undefined, 'refs/tags/v3.30.28', true)).toThrow();
    }
    expect(execute('pull_request', 'full', releaseOk, undefined, 'refs/heads/master', true)).toThrow();
    // Reusable call from a tag push: Windows service authority is deferred.
    expect(execute('push', 'full', { ...ok, ci: 'success' })).not.toThrow();
    expect(execute('push', 'full', { ...ok, ci: 'failure' })).toThrow();
    expect(execute('push', 'full', { ...ok, ci: 'success', 'windows-service-authority': 'failure' })).toThrow();
    // A direct master push takes the seconds-fast gate so auto-tag gets its
    // required check: quick must succeed and every full lane must be skipped.
    const master = 'refs/heads/master';
    expect(execute('push', 'full', { ...fastOk, 'fast-gate': 'success', quick: 'success' }, undefined, master)).not.toThrow();
    expect(execute('push', 'full', { ...fastOk, 'fast-gate': 'success', quick: 'success', site: 'success' }, undefined, master)).toThrow();
    expect(execute('push', 'full', { ...fastOk, 'fast-gate': 'success', quick: 'success', ci: 'success' }, undefined, master)).toThrow();
    expect(execute('push', 'full', { ...fastOk, 'fast-gate': 'success' }, undefined, master)).not.toThrow();
    // clean-tree is required on the master push: Auto-tag reads it from the exact sha.
    for (const outcome of ['failure', 'cancelled', 'skipped', 'neutral']) {
      expect(execute('push', 'full', { ...ok, 'clean-tree': outcome, quick: 'success' }, undefined, master), `push clean-tree ${outcome}`).toThrow();
    }
    expect(execute('push', 'full', { ...ok, quick: 'success' }, 'clean-tree', master)).toThrow();
    // A direct master push runs the same fast gate as a pull request.
    for (const outcome of ['failure', 'cancelled', 'skipped', 'neutral']) {
      expect(execute('push', 'full', { ...fastOk, quick: 'success', 'fast-gate': outcome }, undefined, master), `push fast-gate ${outcome}`).toThrow();
    }
    expect(execute('push', 'full', { ...fastOk, quick: 'success' }, 'fast-gate', master)).toThrow();
    expect(execute('push', 'docs', { ...fastOk, 'fast-gate': 'success', quick: 'success' }, undefined, master)).not.toThrow();
    for (const outcome of ['failure', 'cancelled', 'skipped', 'neutral']) {
      expect(execute('push', 'full', { ...fastOk, 'fast-gate': 'success', quick: outcome }, undefined, master), `push quick ${outcome} advisory`).not.toThrow();
      expect(execute('push', 'full', { ...fastOk, 'fast-gate': 'success', quick: 'success', 'secret-shape': outcome }, undefined, master), `push secret ${outcome}`).toThrow();
      expect(execute('push', 'full', { ...fastOk, 'fast-gate': 'success', quick: 'success', 'secret-scan': outcome }, undefined, master), `push diff scan ${outcome}`).toThrow();
    }
    // A workflow_dispatch of a revert branch is the same fast gate, so the
    // required check names land on the head sha. Other dispatches stay full.
    const revertRef = `refs/heads/revert/${'a'.repeat(40)}`;
    expect(execute('workflow_dispatch', 'full', { ...prOk, quick: 'success' }, undefined, revertRef)).not.toThrow();
    expect(execute('workflow_dispatch', 'full', { ...prOk, quick: 'success', 'fast-gate': 'skipped' }, undefined, revertRef)).toThrow();
    expect(execute('workflow_dispatch', 'full', { ...prOk, quick: 'success', ci: 'success' }, undefined, revertRef)).toThrow();
    expect(execute('workflow_dispatch', 'full', complete, undefined, 'refs/heads/revert/selftest-7')).toThrow();
    // A workflow_dispatch of a merge queue ref (auto-revert kick for a GITHUB_TOKEN enqueue) is the same fast gate.
    const queueRef = `refs/heads/gh-readonly-queue/master/pr-9-${'b'.repeat(40)}`;
    expect(execute('workflow_dispatch', 'full', { ...prOk, quick: 'success' }, undefined, queueRef)).not.toThrow();
    expect(execute('workflow_dispatch', 'full', { ...prOk, quick: 'success', 'fast-gate': 'skipped' }, undefined, queueRef)).toThrow();
    expect(execute('workflow_dispatch', 'full', { ...prOk, quick: 'success', ci: 'success' }, undefined, queueRef)).toThrow();
    // Expressions cannot match a regex, so the exact ref is enforced in the gate: anything else under gh-readonly-queue/ fails.
    for (const bad of ['refs/heads/gh-readonly-queue/x', 'refs/heads/gh-readonly-queue/master/pr-9-zzz', `refs/heads/gh-readonly-queue/main/pr-9-${'b'.repeat(40)}`, `refs/heads/gh-readonly-queue/master/pr-0-${'b'.repeat(40)}`]) {
      expect(execute('workflow_dispatch', 'full', { ...prOk, quick: 'success' }, undefined, bad), bad).toThrow();
    }
  });

  it('is reusable as the canonical release verification authority', () => {
    expect(ciYml).toMatch(/(?:^|\n)\s{2}workflow_call:\s*(?:\n|$)/);
    // Policy-bearing permissions are independent of explanatory header comments.
    expect(ciYml.match(/^permissions:\n(?: {2}[^\n]*\n)+/m)?.[0].trim()).toBe(
      'permissions:\n  contents: read',
    );
    const permissionJobs = Object.entries(parse(ciYml).jobs)
      .filter(([, job]) => (job as { permissions?: unknown }).permissions !== undefined)
      .map(([name, job]) => [name, (job as { permissions: unknown }).permissions]);
    expect(permissionJobs).toEqual([
      ['mac-isolated', { contents: 'read', actions: 'read' }],
      ['release-build', { contents: 'read', actions: 'read' }],
      ['release-suites', { contents: 'read' }],
      ['release-gate-autotag', { actions: 'write' }],
      ['autorevert', { contents: 'write', 'pull-requests': 'write', actions: 'write', issues: 'write' }],
      ['autorevert-selftest', { contents: 'write', 'pull-requests': 'write', actions: 'write' }],
    ]);
    // Release-gate dispatches share one group per tag so a second train queues
    // behind the first (#4592); every other run keeps its PR or run_id group.
    expect(ciYml).toContain("concurrency:\n  group: ${{ github.event_name == 'workflow_dispatch' && inputs.release_gate && format('phantom-release-{0}', github.ref_name) || ((github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/master' && !inputs.release_gate && !inputs.install_smoke && !inputs.windows_fast && !inputs.autorevert_selftest) || (github.event_name == 'schedule' && github.ref == 'refs/heads/master' && (github.event.schedule == '17 */6 * * *' || github.event.schedule == '17 1,3,5,7,9,10,13,15,17,19,21,23 * * *')) && 'ci-full-dispatch-master' || format('ci-{0}', github.event_name == 'pull_request' && format('pr-{0}', github.event.pull_request.number) || format('run-{0}', github.run_id))) }}\n  cancel-in-progress: ${{ github.event_name == 'pull_request' || (github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/master' && !inputs.release_gate && !inputs.install_smoke && !inputs.windows_fast && !inputs.autorevert_selftest) }}");
    // A plain full-suite workflow_dispatch on master shares one group, so a newer
    // dispatch cancels an older queued or running one instead of queueing behind
    // it in the Mac FIFO pools. Release-gate, install-smoke, windows-fast and
    // autorevert-selftest dispatches keep their own run group.
    // Master pushes run the seconds-fast gate only so the required Merge Gate
    // exists on the exact commit for auto-tag; full suites stay daily.
    expect(ciYml).toMatch(/^ {2}push:\n {4}branches: \[master\]$/m);
    // The required Merge Gate must also report on merge-queue commits.
    expect(ciYml).toMatch(/^ {2}merge_group:$/m);
  });

  it('gives the macOS install-smoke build the larger Node heap', () => {
    const { jobs } = parse(ciYml) as {
      jobs: Record<string, { steps: Array<{ name?: string; env?: Record<string, string> }> }>;
    };
    const step = jobs['install-smoke-macos']!.steps.find(
      ({ name }) => name === 'Install this commit and run phm --version',
    );
    expect(step?.env?.NODE_OPTIONS).toBe('--max-old-space-size=5120');
  });

  it('runs full Windows shards 3/4 and 4/4 from one step list keyed only by the job shard', () => {
    const { jobs } = parse(ciYml) as {
      jobs: Record<string, { name: string; env: Record<string, string>; steps: Array<{ name?: string; run?: string }> }>;
    };
    const [third, fourth] = [jobs['fast-windows-3']!, jobs['fast-windows-4']!];
    expect(fourth.steps).toEqual(third.steps);
    expect({ ...fourth, name: '', env: {}, steps: [] }).toEqual({ ...third, name: '', env: {}, steps: [] });
    expect([third.name, fourth.name]).toEqual(['Fast gate (windows 3/4)', 'Fast gate (windows 4/4)']);
    expect([third.env.WINDOWS_FULL_SHARD, fourth.env.WINDOWS_FULL_SHARD]).toEqual(['3/4', '4/4']);
    const suite = third.steps.at(-1)!;
    expect(suite.name).toBe('Run full Windows suite (shard ${{ env.WINDOWS_FULL_SHARD }})');
    expect(suite.run).toContain('ci-windows-suite.mjs --full "$WINDOWS_FULL_SHARD"');
    expect(JSON.stringify(third.steps)).not.toMatch(/[34]\/4/);
  });

  it('never holds a macOS or Windows runner on pull_request or merge_group (RQ-CI-FANOUT)', () => {
    // Successor to the per-PR platform-diff gate reworked in #971: rather than
    // classifying platform code, no pull request or merge-queue commit may
    // occupy a macOS or Windows runner at all. Evaluate every job `if` against
    // each event so a future leg cannot reintroduce paid runners on the fast
    // gate, and so the reusable release call keeps its full native matrix.
    type Job = {
      'runs-on': string;
      if?: string;
      needs?: string | string[];
      strategy?: { matrix?: { include?: Array<{ os: string }> } };
    };
    const { jobs } = parse(ciYml) as { jobs: Record<string, Job> };
    const runners = (job: Job): string[] =>
      job['runs-on'] === '${{ matrix.os }}'
        ? (job.strategy?.matrix?.include ?? []).map((row) => row.os)
        : [job['runs-on']];
    const evaluateIf = (condition: string | undefined, event: string, lane: string, ref = '', release = 'false', ready = 'false', osSensitive = 'false', installSmoke = false, xplatInstall = 'false', windowsFast = false, releasePr = 'false', windowsInstall = 'false'): boolean => {
      if (condition === undefined) return true;
      const expression = condition
        .replace(/^\$\{\{\s*/, '').replace(/\s*\}\}$/, '')
        .replace(/\balways\(\)/g, 'true')
        .replace(/\bgithub\.event_name\b/g, 'event')
        .replace(/\bgithub\.ref\b/g, 'ref')
        .replace(/\bgithub\.event\.schedule\b/g, 'schedule')
        .replace(/\bgithub\.event\.pull_request\.draft\b/g, 'draft')
        .replace(/\bneeds\.classify\.outputs\.windows_install\b/g, 'windowsInstall')
        .replace(/\bneeds\.classify\.outputs\.release_pr\b/g, 'releasePr')
        .replace(/\bneeds\.classify\.outputs\.xplat_install\b/g, 'xplatInstall')
        .replace(/\bneeds\.classify\.outputs\.os_sensitive\b/g, 'osSensitive')
        .replace(/\bneeds\.classify\.outputs\.lane\b/g, 'lane')
        .replace(/\bneeds\.classify\.outputs\.mac_slice\b/g, 'macSlice')
        .replace(/\bneeds\.classify\.outputs\.release_gate\b/g, 'release')
        .replace(/\bneeds\.release-build\.outputs\.ready\b/g, 'ready')
        .replace(/\binputs\.windows_fast\b/g, 'windowsFast')
        .replace(/\binputs\.install_smoke\b/g, 'installSmoke');
      // A condition form this evaluator does not know must fail loudly rather
      // than fall through to a guessed result.
      expect(expression).not.toMatch(/\$\{\{|\}\}|github\.|needs\.|always|contains|fromJSON/);
      return Boolean(runInNewContext(`(${expression})`, {
        event, lane, draft: false, ref, release, ready, osSensitive, installSmoke, xplatInstall, windowsFast, releasePr, windowsInstall, schedule: '17 */6 * * *',
        startsWith: (value: unknown, prefix: unknown) => String(value).startsWith(String(prefix)), macSlice: '',
      }));
    };
    const fastEvents = ['pull_request', 'merge_group'];
    const lanes = ['full', 'site', 'docs'];
    // The fast gate: secret-shape scan, classification, the quick typecheck and
    // the required Merge Gate — Ubuntu runners only.
    const approvedFast = ['secret-shape', 'secret-scan', 'classify', 'clean-tree', 'authority-drift', 'quick', 'fast-gate', 'security-gate', 'merge-gate'];
    const osReporters = ['gate-linux', 'gate-windows', 'gate-macos'];
    for (const [id, job] of Object.entries(jobs)) {
      if (id === 'autorevert' || id === 'autorevert-selftest') {
        expect(runners(job), id).toEqual(['ubuntu-latest']);
        continue;
      }
      const oses = runners(job);
      expect(oses.length, `${id} declares no runner`).toBeGreaterThan(0);
      const paid = oses.some((os) => /macos|windows/.test(os));
      for (const event of fastEvents) {
        for (const lane of lanes) {
          const runs = evaluateIf(job.if, event, lane);
          const why = `${id} on ${event} (${lane} lane)`;
          if (paid) expect(runs, `${why} would hold ${oses.join(', ')}`).toBe(false);
          if (!approvedFast.includes(id) && !osReporters.includes(id)) expect(runs, `${why} is not a fast-gate job`).toBe(false);
        }
      }
      if (approvedFast.includes(id)) {
        expect(oses, `${id} must stay on Linux`).toEqual(['ubuntu-latest']);
      }
    }
    for (const id of osReporters) expect(runners(jobs[id]!), id).toEqual(['ubuntu-latest']);
    for (const event of fastEvents) {
      for (const id of ['fast-windows-1', 'fast-windows-2', 'fast-macos']) {
        expect(evaluateIf(jobs[id]!.if, event, 'full', '', 'false', 'false', 'false'), `${id} skipped when the diff is not OS-sensitive`).toBe(false);
        expect(evaluateIf(jobs[id]!.if, event, 'full', '', 'false', 'false', 'true'), `${id} stays off OS-sensitive diffs`).toBe(false);
      }
      expect(evaluateIf(jobs['install-smoke-linux']!.if, event, 'full', '', 'false', 'false', 'false', false, 'false'), 'install-smoke-linux skipped outside the install filter').toBe(false);
      expect(evaluateIf(jobs['install-smoke-linux']!.if, event, 'full', '', 'false', 'false', 'false', false, 'true'), 'install-smoke-linux runs for the install filter').toBe(true);
      expect(evaluateIf(jobs['install-smoke-macos']!.if, event, 'full', '', 'false', 'false', 'false', false, 'true', false, 'true'), `${event} macOS smoke stays off pull requests and the merge queue`).toBe(false);
      expect(evaluateIf(jobs['install-smoke-windows']!.if, event, 'full', '', 'false', 'false', 'false', false, 'true', false, 'false', 'false'), `${event} windows smoke ignores the macOS install filter`).toBe(false);
      expect(evaluateIf(jobs['install-smoke-windows']!.if, event, 'full', '', 'false', 'false', 'false', false, 'false', false, 'false', 'true'), `${event} windows smoke stays off packaging paths`).toBe(false);
      expect(evaluateIf(jobs['fast-windows-3']!.if, event, 'full', '', 'false', 'false', 'false', false, 'false', false, 'false'), `${event} full Windows shard 3 stays off unless this is a release PR`).toBe(false);
      expect(evaluateIf(jobs['fast-windows-4']!.if, event, 'full', '', 'false', 'false', 'true', false, 'false', false, 'false'), `${event} full Windows shard 4 stays off the merge queue`).toBe(false);
      if (event === 'pull_request') {
        expect(evaluateIf(jobs['fast-windows-3']!.if, event, 'full', '', 'false', 'false', 'false', false, 'false', false, 'true'), 'release PR runs full Windows shard 3').toBe(true);
      }
    }
    // Classification cannot serialize or suppress the longest fast job.
    for (const id of ['fast-windows-1', 'fast-windows-2']) {
      expect(evaluateIf(jobs[id]!.if, 'workflow_dispatch', 'full')).toBe(false);
      expect(evaluateIf(jobs[id]!.if, 'workflow_dispatch', 'full', '', 'false', 'false', 'false', false, 'false', true)).toBe(true);
    }
    expect(evaluateIf(jobs['fast-macos']!.if, 'workflow_dispatch', 'full', '', 'false', 'false', 'false', false, 'false', true)).toBe(false);
    expect(jobs.quick!.needs).toBeUndefined();
    // The required gate and typecheck report for every PR and merge queue lane.
    for (const event of fastEvents) {
      for (const lane of lanes) {
        expect(evaluateIf(jobs['merge-gate']!.if, event, lane)).toBe(true);
        expect(evaluateIf(jobs.quick!.if, event, lane)).toBe(true);
        for (const id of ['clean-tree', 'authority-drift', 'fast-gate']) expect(evaluateIf(jobs[id]!.if, event, lane), `${event} ${id}`).toBe(true);
      }
    }
    // The reusable release call arrives under the caller's TAG push event: `ci`
    // keeps the full native matrix (its Windows portability legs included)
    // while the Mac and Windows-service legs stay deferred to the daily run.
    const tagRef = 'refs/tags/v3.3.2';
    for (const id of ['ci', 'secret-shape', 'classify', 'merge-gate']) {
      expect(evaluateIf(jobs[id]!.if, 'push', 'full', tagRef), `push ${id}`).toBe(true);
    }
    for (const id of ['quick', 'clean-tree', 'authority-drift', 'fast-gate', 'site', 'docs', 'ci-shared-macos', 'mac-general', 'mac-isolated', 'native-macos-broker-foundation', 'windows-service-authority', 'fixup-queue']) {
      expect(evaluateIf(jobs[id]!.if, 'push', 'full', tagRef), `push ${id}`).toBe(false);
    }
    // A direct push to master is the opposite shape: the seconds-fast gate
    // runs so the required Merge Gate exists on the exact commit for auto-tag,
    // and every paid or full lane stays deferred to the daily run.
    const masterRef = 'refs/heads/master';
    for (const id of ['secret-shape', 'classify', 'quick', 'clean-tree', 'authority-drift', 'fast-gate', 'merge-gate']) {
      expect(evaluateIf(jobs[id]!.if, 'push', 'full', masterRef), `master push ${id}`).toBe(true);
    }
    for (const id of ['site', 'docs', 'ci', 'ci-shared-macos', 'mac-general', 'mac-isolated', 'native-macos-broker-foundation', 'windows-service-authority', 'fixup-queue']) {
      expect(evaluateIf(jobs[id]!.if, 'push', 'full', masterRef), `master push ${id}`).toBe(false);
    }
    // The daily scheduled run and manual dispatch still own the complete matrix.
    for (const event of ['schedule', 'workflow_dispatch']) {
      for (const id of ['ci', 'ci-shared-macos', 'mac-general', 'mac-isolated', 'native-macos-broker-foundation', 'windows-service-authority', 'merge-gate', 'fixup-queue']) {
        expect(evaluateIf(jobs[id]!.if, event, 'full'), `${event} ${id}`).toBe(true);
      }
      for (const id of ['quick', 'clean-tree', 'authority-drift', 'fast-gate']) expect(evaluateIf(jobs[id]!.if, event, 'full'), `${event} ${id}`).toBe(false);
      // The timer's explicit release mode must never run the nightly suites.
      for (const id of ['ci', 'ci-shared-macos', 'mac-general', 'mac-isolated', 'native-macos-broker-foundation', 'windows-service-authority']) {
        expect(evaluateIf(jobs[id]!.if, event, 'full', masterRef, 'true'), `release ${id}`).toBe(false);
      }
      expect(evaluateIf(jobs['release-build']!.if, event, 'full', masterRef, 'true')).toBe(true);
      expect(evaluateIf(jobs['release-build']!.if, 'workflow_dispatch', 'full', 'refs/tags/v3.30.28', 'true')).toBe(true);
      expect(evaluateIf(jobs['release-build']!.if, 'push', 'full', 'refs/tags/v3.30.28', 'false')).toBe(false);
    }
    const revertRef = `refs/heads/revert/${'a'.repeat(40)}`;
    for (const id of ['quick', 'clean-tree', 'authority-drift', 'fast-gate']) {
      expect(evaluateIf(jobs[id]!.if, 'workflow_dispatch', 'full', revertRef), `revert dispatch ${id}`).toBe(true);
    }
    for (const id of ['ci', 'ci-shared-macos', 'mac-general', 'mac-isolated', 'native-macos-broker-foundation', 'windows-service-authority', 'site', 'docs']) {
      expect(evaluateIf(jobs[id]!.if, 'workflow_dispatch', 'full', revertRef), `revert dispatch ${id}`).toBe(false);
    }
  });

  it('uses the native Windows regression files for test-only diff classification and manual proof', () => {
    expect(WINDOWS_FAST_TESTS).toContain('test/m22.backlog.test.ts');
    expect(WINDOWS_FAST_TESTS).toContain('test/m250.resource-control.test.ts');
    for (const file of WINDOWS_FAST_TESTS) {
      expect(existsSync(resolve(repoRoot, file)), file).toBe(true);
      expect(diffNeedsOsLegs([file]), file).toBe(true);
    }
    expect(diffNeedsOsLegs(['test/m30.ci.test.ts', 'docs/QUEUE.md'])).toBe(false);
    const paths = spawnSync(process.execPath, ['.github/scripts/ci-os-paths.mjs', '--windows-tests'], {
      cwd: repoRoot, encoding: 'utf8',
    });
    expect(paths.status, paths.stderr).toBe(0);
    expect(paths.stdout.trim().split(/\r?\n/)).toEqual(WINDOWS_FAST_TESTS);
    const workflow = parse(ciYml);
    expect(workflow.on.workflow_dispatch.inputs.windows_fast).toMatchObject({ type: 'boolean', default: false });
    for (const [jobId, shardLabel] of [['fast-windows-1', '1/2'], ['fast-windows-2', '2/2']] as const) {
      const steps = workflow.jobs[jobId].steps;
      expect(steps.find((step: { name: string }) => step.name === `Run Windows regression suites (shard ${shardLabel})`)).toMatchObject({
        if: "github.event_name == 'workflow_dispatch'",
        run: expect.stringContaining('node scripts/test-ci.mjs "${windows_tests[@]}"'),
      });
    }
  });

  it('qualifies the tag full job set on the six-hour schedule with the documented Mac and service delta', () => {
    const { jobs, on } = parse(ciYml);
    expect(on.schedule).toContainEqual({ cron: '17 */6 * * *' });
    const runs = (id: string, event: string, ref: string, schedule = '17 */6 * * *') => {
      const condition = String(jobs[id].if ?? 'true').replace(/^\$\{\{\s*/, '').replace(/\s*\}\}$/, '')
        .replaceAll('always()', 'true')
        .replaceAll('github.event_name', 'event').replaceAll('github.event.schedule', 'schedule')
        .replaceAll('github.ref', 'ref').replaceAll('needs.classify.outputs.lane', "'full'")
        .replaceAll('needs.classify.outputs.release_gate', "'false'")
        .replaceAll('needs.classify.outputs.mac_slice', "''");
      return Boolean(runInNewContext(`(${condition})`, {
        event, ref, schedule,
        startsWith: (value: unknown, prefix: unknown) => String(value).startsWith(String(prefix)), macSlice: '',
      }));
    };
    const lanes = ['ci', 'site', 'docs', 'ci-shared-macos', 'mac-general', 'mac-isolated',
      'native-macos-broker-foundation', 'windows-service-authority'];
    const tag = lanes.filter(id => runs(id, 'push', 'refs/tags/v3.3.2'));
    const scheduled = lanes.filter(id => runs(id, 'schedule', 'refs/heads/master'));
    expect(tag).toEqual(['ci']);
    expect(scheduled).toEqual(['ci', 'ci-shared-macos', 'mac-general', 'mac-isolated',
      'native-macos-broker-foundation', 'windows-service-authority']);
    // Both paths use the same ci matrix and steps, including docs and web.
    // Mac and Windows service are additional scheduled coverage. A reusable
    // tag push requires no Mac slice; the existing daily rotation is preserved.
    expect(workflowJob('ci')).toContain('npm run check:docs');
    expect(workflowJob('ci')).toContain('node .github/scripts/ci-qualification-lane.mjs web');
    const receipt = jobs['master-full'];
    expect(receipt.name).toBe('Master full qualification');
    expect(receipt.permissions).toBeUndefined();
    expect(receipt.needs.slice().sort()).toEqual(Object.keys(jobs).filter(id =>
      !['master-full', 'fixup-queue', 'mac-isolated-shards', 'release-suites', 'release-gate-autotag',
        'fast-windows-1', 'fast-windows-2', 'fast-windows-3', 'fast-windows-4', 'fast-macos', 'install-smoke-linux', 'install-smoke-windows', 'install-smoke-macos',
        'gate-linux', 'gate-windows', 'gate-macos', 'security-gate', 'autorevert', 'autorevert-selftest'].includes(id)).sort());
    expect(runs('master-full', 'schedule', 'refs/heads/master')).toBe(true);
    expect(runs('master-full', 'schedule', 'refs/heads/master', '0,30 * * * *')).toBe(false);
    for (const event of ['pull_request', 'merge_group', 'push', 'workflow_dispatch']) {
      expect(runs('master-full', event, 'refs/heads/master')).toBe(false);
    }
  });


  function evaluateAutoTagRequiredChecks(
    required: string[],
    checkRuns: Array<[name: string, status: string, conclusion: string]>,
  ): { status: number; stdout: string; stderr: string } {
    const yamlText = readFileSync(resolve(repoRoot, '.github/workflows/auto-tag.yml'), 'utf8');
    const start = yamlText.indexOf('          evaluate() {');
    const end = yamlText.indexOf('\n          }\n', start);
    if (start < 0 || end < 0) {
      throw new Error('evaluate() not found in auto-tag.yml');
    }
    const evaluateFn = yamlText.slice(start, end + '\n          }'.length);
    const dir = mkdtempSync(resolve(tmpdir(), 'auto-tag-required-checks-'));
    try {
      const tsv = checkRuns.map(([name, status, conclusion]) => `${name}\t${status}\t${conclusion}`).join('\n');
      const ghPath = resolve(dir, 'gh');
      writeFileSync(ghPath, `#!/bin/bash\ncat <<'EOF'\n${tsv}\nEOF\n`);
      chmodSync(ghPath, 0o755);
      const requiredLit = required.map((name) => `'${name.replaceAll("'", "'\\''")}'`).join(' ');
      const script = `set -euo pipefail
REPO=ashlrai/phantom
SHA=0123456789abcdef0123456789abcdef01234567
ACTIONS_APP_ID=15368
SKIP_OK=""
required=$(printf '%s\\n' ${requiredLit})
${evaluateFn}
evaluate
if [ "$bad" = 1 ]; then exit 1; fi
if [ "$pending" = 0 ]; then echo green=true; exit 0; fi
echo pending=true; exit 2
`;
      // Windows runners have Git bash on PATH, not a Win32 /bin/bash.
      const env = { ...process.env };
      const pathName = Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
      const sep = process.platform === 'win32' ? ';' : ':';
      env[pathName] = `${dir}${sep}${env[pathName] ?? ''}`;
      const result = spawnSync('bash', ['-c', script], { encoding: 'utf8', env });
      return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('treats skipped Merge Gate and secret scans as red even when a same-sha success exists', () => {
    const allowed = [
      'Check generated files',
      'Check authority drift (hermetic)',
      'Quick typecheck',
    ];
    for (const name of allowed) {
      const result = evaluateAutoTagRequiredChecks([name], [
        [name, 'completed', 'skipped'],
        [name, 'completed', 'success'],
      ]);
      expect(result.status, `${name} stdout=${result.stdout} stderr=${result.stderr}`).toBe(0);
      expect(result.stdout).toContain('skipped on another event, green run present:');
      expect(result.stdout).not.toContain('::error::not green:');
    }
    for (const name of ['Merge Gate', 'Secret-shape scan', 'Secret scan (diff)']) {
      const result = evaluateAutoTagRequiredChecks([name], [
        [name, 'completed', 'skipped'],
        [name, 'completed', 'success'],
      ]);
      expect(result.status, `${name} stdout=${result.stdout} stderr=${result.stderr}`).toBe(1);
      expect(result.stdout).toContain(`::error::not green: ${name} (skipped)`);
    }
  });

  it('requires the release gate (scheduled full by default) before auto-tag can mint write authority', () => {
    const workflow = parse(readFileSync(resolve(repoRoot, '.github/workflows/auto-tag.yml'), 'utf8'));
    expect(workflow.on.workflow_run).toEqual({ workflows: ['CI'], types: ['completed'], branches: ['master'] });
    const condition = workflow.jobs.tag.if.replaceAll('github.event_name', 'event')
      .replaceAll('github.event.workflow_run.head_repository.full_name', 'repo')
      .replaceAll('github.event.workflow_run.head_branch', 'branch')
      .replaceAll('github.event.workflow_run.conclusion', 'conclusion')
      .replaceAll('github.event.workflow_run.event', 'source').replaceAll('github.ref', 'ref');
    expect(workflow.jobs.tag.if).toContain("github.event.workflow_run.head_repository.full_name == 'ashlrai/phantom'");
    expect(workflow.jobs.tag.if).toContain("github.event.workflow_run.head_branch == 'master'");
    const allowedRun = { repo: 'ashlrai/phantom', branch: 'master', ref: '' };
    for (const source of ['schedule', 'workflow_dispatch', 'push']) {
      for (const conclusion of ['success', 'failure', 'cancelled']) {
        expect(runInNewContext(condition, { event: 'workflow_run', source, conclusion, ...allowedRun })).toBe(conclusion === 'success');
      }
    }
    expect(runInNewContext(condition, { event: 'workflow_run', source: 'pull_request', conclusion: 'success', ...allowedRun })).toBe(false);
    expect(runInNewContext(condition, { event: 'workflow_run', source: 'push', conclusion: 'success', repo: 'other/fork', branch: 'master', ref: '' })).toBe(false);
    expect(runInNewContext(condition, { event: 'workflow_run', source: 'push', conclusion: 'success', repo: 'ashlrai/phantom', branch: 'feature', ref: '' })).toBe(false);
    // Push-sourced workflow_run holds quietly (no own scheduled full yet);
    // schedule-sourced workflow_run stays fail-closed.
    const trigger = workflow.jobs.tag.env.TRIGGER.replace(/^\$\{\{|\}\}$/g, '')
      .replaceAll('github.event_name', 'event').replaceAll('github.event.workflow_run.event', 'source');
    expect(runInNewContext(trigger, { event: 'workflow_run', source: 'push' })).toBe('push');
    expect(runInNewContext(trigger, { event: 'workflow_run', source: 'schedule' })).toBe('workflow_run');
    expect(runInNewContext(trigger, { event: 'workflow_run', source: 'workflow_dispatch' })).toBe('push');
    expect(runInNewContext(trigger, { event: 'push', source: undefined })).toBe('push');
    expect(runInNewContext(trigger, { event: 'schedule', source: undefined })).toBe('schedule');
    const steps = workflow.jobs.tag.steps;
    const proof = steps.findIndex((step: { id?: string }) => step.id === 'full');
    expect(steps[proof].run).toBe('node .github/scripts/ci-release-gate.mjs require');
    expect(steps[proof].env.RELEASE_GATE_MODE).toBe('${{ vars.RELEASE_GATE_MODE }}');
    expect(proof).toBeGreaterThan(steps.findIndex((step: { name?: string }) => step.name === 'Checkout candidate revision'));
    for (const step of steps.filter((step: { uses?: string; id?: string; name?: string }) =>
      step.id === 'app' || step.id === 'tag' || step.name?.startsWith('Dispatch release-gate'))) {
      expect(steps.indexOf(step)).toBeGreaterThan(proof);
      expect(step.if).toContain("steps.full.outputs.green == 'true'");
    }
  });

  it('dispatches Auto-tag only after a successful master release-gate run', () => {
    const jobs = parse(ciYml).jobs as Record<string, {
      if?: string;
      needs?: string[];
      permissions?: Record<string, string>;
      steps: { name?: string; run?: string; env?: Record<string, string> }[];
    }>;
    const job = jobs['release-gate-autotag']!;
    expect(job.if).toBe("github.event_name == 'workflow_dispatch' && inputs.release_gate == true && github.ref == 'refs/heads/master' && needs['release-build'].result == 'success' && needs['release-suites'].result == 'success'");
    expect(job.needs).toEqual(['release-build', 'release-suites']);
    expect(job.permissions).toEqual({ actions: 'write' });
    const dispatch = job.steps.find((entry) => entry.name === 'Dispatch Auto-tag for exact release-gate SHA');
    expect(dispatch?.env?.GH_TOKEN).toBe('${{ github.token }}');
    expect(dispatch?.run).toContain('repos/${GITHUB_REPOSITORY}/actions/workflows/auto-tag.yml/dispatches');
    expect(dispatch?.run).toContain('{"ref":"master","inputs":{"sha":"${GITHUB_SHA}"}}');
    expect(jobs['merge-gate']!.needs).not.toContain('release-gate-autotag');
  });

  it('keeps Quick typecheck advisory and free of the two split-out checks', () => {
    const workflow = parse(ciYml);
    const quick = workflow.jobs.quick;
    expect(quick.name).toBe('Quick typecheck');
    expect(quick['continue-on-error']).toBeUndefined();
    const restore = quick.steps.find((step: { name?: string }) => step.name === 'Restore protected-branch compiler state');
    expect(restore.if).toBe("github.event_name == 'push'");
    expect(restore.uses).toBe('actions/cache/restore@0400d5f644dc74513175e3cd8d07132dd4860809');
    expect(restore.with.path.trim().split('\n')).toEqual([
      'node_modules/.cache/phantom-backend.tsbuildinfo',
      'node_modules/.cache/phantom-web.tsbuildinfo',
      'node_modules/.cache/phantom-desktop.tsbuildinfo',
    ]);
    const prefix = 'master-typecheck-v4-${{ runner.os }}-${{ steps.compiler_inputs.outputs.hash }}-';
    expect(restore.with['restore-keys']).toBe(prefix + 'master-');
    expect(restore.with.key).toBe(prefix + '${{ github.event.pull_request.base.sha || github.event.merge_group.base_sha || github.sha }}');
    const inputs = quick.steps.find((step: { id?: string }) => step.id === 'compiler_inputs');
    expect(inputs.env.BASE_SHA).toBe('${{ github.event.pull_request.base.sha || github.event.merge_group.base_sha || github.sha }}');
    expect(inputs.run).toContain("execFileSync('git', ['show', `${base}:${file}`])");
    expect(inputs.run).toContain("['package-lock.json', 'tsconfig.json', 'src/web-ui/tsconfig.json', 'desktop/tsconfig.json']");
    const pointer = quick.steps.find((step: { name?: string }) => step.name === 'Publish current-master compiler pointer');
    expect(pointer.with.key).toBe(prefix + 'master-${{ github.run_id }}-${{ github.run_attempt }}');
    expect(pointer.uses).toBe('actions/cache/save@0400d5f644dc74513175e3cd8d07132dd4860809');
    const save = quick.steps.find((step: { name?: string }) => step.name === 'Save protected-branch compiler state');
    expect(save.if).toBe("success() && github.event_name == 'push' && github.ref == 'refs/heads/master'");
    expect(save.with.key).toBe(prefix + '${{ github.sha }}');
    expect(pointer.if).toBe(save.if);
    expect(pointer.with.path).toBe(save.with.path);
    const compiler = quick.steps.find((step: { name?: string }) => step.name === 'Core no-emit type check');
    expect(compiler.if).toBe("github.event_name == 'push'");
    expect(compiler.run).toContain('npm run typecheck\n');
    expect(compiler.run).toContain('$GITHUB_STEP_SUMMARY');
    expect(compiler.run).toContain('test -s "$graph"');
    expect(compiler.run).toContain('test "$graph" -nt "$RUNNER_TEMP/compiler-check-start"');
    // Rebuild only individual stale project graph(s) rather than wiping all three.
    expect(compiler.run).not.toContain('rm -f node_modules/.cache/phantom-{backend,web,desktop}.tsbuildinfo');
    for (const project of ['backend', 'web', 'desktop']) {
      expect(compiler.run).toContain(`rm -f node_modules/.cache/phantom-${project}.tsbuildinfo`);
    }
    // fast-gate already publishes phantom-dep-graph-v2 on push to master; quick does not duplicate it.
    for (const dup of ['Restore published dependency graph', 'Publish dependency graph', 'Save published dependency graph']) {
      expect(quick.steps.find((step: { name?: string }) => step.name === dup), `${dup} duplicated in quick`).toBeUndefined();
    }
    expect(compiler['continue-on-error']).toBeUndefined();
    expect(save.with.path).toBe(restore.with.path);
    for (const config of ['tsconfig.json', 'src/web-ui/tsconfig.json']) {
      expect(JSON.parse(readFileSync(resolve(repoRoot, config), 'utf8')).compilerOptions.incremental).toBe(true);
    }
    const desktopConfig = JSON.parse(readFileSync(resolve(repoRoot, 'desktop/tsconfig.json'), 'utf8'));
    expect(desktopConfig.extends).toBe('../src/web-ui/tsconfig.json');
    expect(desktopConfig.compilerOptions.tsBuildInfoFile).toBe('../node_modules/.cache/phantom-desktop.tsbuildinfo');
    // The no-emit gate runs the native compiler (#4600; parity is proven by
    // scripts/tsgo-parity.mjs). Emission stays on tsc in the build script.
    expect(pkg.scripts?.typecheck).toBe('tsgo --noEmit && npm run typecheck:web && npm run typecheck:desktop');
    expect(pkg.scripts?.['typecheck:web']).toBe('tsgo --noEmit -p src/web-ui/tsconfig.json');
    expect(pkg.scripts?.['typecheck:desktop']).toBe('tsgo --noEmit -p desktop/tsconfig.json');
    // The two split-out steps must not run twice: they no longer live in quick.
    for (const name of ['Check authority drift (hermetic)', 'Check generated files']) {
      expect(quick.steps.find((step: { name?: string }) => step.name === name), `${name} left in quick`).toBeUndefined();
    }
    expect(quick.steps[0].with.ref).toBe('${{ github.event.pull_request.head.sha || github.sha }}');
  });

  it('rejects a deliberate type error even with a warm incremental graph', () => {
    const root = mkdtempSync(resolve(tmpdir(), 'phantom-typegate-'));
    try {
      const config = resolve(root, 'tsconfig.json');
      const source = resolve(root, 'candidate.ts');
      const cache = resolve(root, 'candidate.tsbuildinfo');
      writeFileSync(config, JSON.stringify({
        compilerOptions: { incremental: true, tsBuildInfoFile: cache, noEmit: true, strict: true, types: [], skipLibCheck: true },
        files: [source],
      }));
      const compile = () => {
        const parsed = ts.getParsedCommandLineOfConfigFile(config, {}, {
          ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => { throw new Error('Invalid fixture config'); },
        })!;
        const program = ts.createIncrementalProgram({ rootNames: parsed.fileNames, options: parsed.options });
        const diagnostics = ts.getPreEmitDiagnostics(program.getProgram());
        program.emit();
        return diagnostics;
      };
      writeFileSync(source, 'export const candidate: number = 1;\n');
      expect(compile()).toEqual([]);
      expect(existsSync(cache)).toBe(true);
      expect(compile()).toEqual([]);
      writeFileSync(source, 'export const candidate: number = "deliberate type error";\n');
      const rejected = compile();
      expect(rejected.map((diagnostic) => diagnostic.code)).toContain(2322);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 90_000);

  it('writes a real tsgo no-emit graph and rejects a changed candidate on a warm graph', () => {
    const root = mkdtempSync(resolve(tmpdir(), 'phantom-tsgo-graph-'));
    try {
      const source = resolve(root, 'candidate.ts');
      const cache = resolve(root, 'candidate.tsbuildinfo');
      const config = resolve(root, 'tsconfig.json');
      writeFileSync(config, JSON.stringify({
        compilerOptions: { incremental: true, tsBuildInfoFile: cache, noEmit: true, strict: true, types: [], skipLibCheck: true },
        files: [source],
      }));
      // The native compiler is a preview binary that is occasionally killed by a
      // signal on constrained runners (status null). Diagnostics (exit 1/2) are
      // final; only a signal death is retried, and a persistent one fails loudly.
      const tsgoBin = resolve(repoRoot, 'node_modules/@typescript/native-preview/bin/tsgo');
      const run = () => spawnSync(process.execPath, [tsgoBin, '--noEmit', '-p', config], { encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL' });
      const compile = () => {
        let result = run();
        for (let attempt = 1; attempt < 3 && result.signal && !result.error; attempt += 1) result = run();
        expect({ status: result.status, signal: result.signal, error: result.error?.message, stderr: result.stderr }).toMatchObject({ status: expect.any(Number) });
        return result;
      };
      writeFileSync(source, 'export const candidate: number = 1;\n');
      expect(compile().status).toBe(0);
      const initial = readFileSync(cache, 'utf8');
      expect(initial.length).toBeGreaterThan(0);
      expect(compile().status).toBe(0);
      writeFileSync(source, 'export const candidate: number = "type error";\n');
      const rejected = compile();
      expect(rejected.status).not.toBe(0);
      expect(rejected.stdout + rejected.stderr).toContain('2322');
      expect(readFileSync(cache, 'utf8')).not.toBe(initial);
      expect(existsSync(resolve(root, 'candidate.js'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 90_000);

  it('skips the duplicate Quick typecheck on PR and merge_group but keeps it on master pushes', () => {
    type Step = { name?: string; id?: string; if?: string; run?: string };
    const quick = (parse(ciYml).jobs as Record<string, { steps: Step[] }>).quick;
    const step = (name: string) => {
      const found = quick.steps.find((entry) => entry.name === name);
      expect(found, `missing step ${name}`).toBeDefined();
      return found!;
    };
    // fast-gate is the blocking typecheck on PR and merge_group; the
    // source-identical proof is gone with the duplicate it used to skip.
    expect(quick.steps.find((entry) => entry.id === 'history')).toBeUndefined();
    expect(quick.steps.some((entry) => (entry.if ?? '').includes('steps.history'))).toBe(false);
    const runs = (condition: string, event: string, mcpOutput = 'false', modulesHit = 'false'): boolean => Boolean(runInNewContext(
      `(${condition
        .replace(/github\.event_name/g, JSON.stringify(event))
        .replace(/steps\.mcp_selection\.outputs\.mcp_output/g, JSON.stringify(mcpOutput))
        .replace(/steps\.modules\.outputs\.cache-hit/g, JSON.stringify(modulesHit))})`,
    ));
    for (const name of ['Hash protected-branch compiler inputs', 'Restore protected-branch compiler state', 'Core no-emit type check']) {
      const condition = step(name).if!;
      expect(runs(condition, 'push'), `${name} on push`).toBe(true);
      for (const event of ['pull_request', 'merge_group']) expect(runs(condition, event), `${name} on ${event}`).toBe(false);
    }
    const setupNode = step('Set up Node.js 22').if!;
    expect(runs(setupNode, 'push')).toBe(true);
    expect(runs(setupNode, 'pull_request')).toBe(false);
    expect(runs(setupNode, 'pull_request', 'true')).toBe(true);
    const install = step('Install dependencies').if!;
    expect(runs(install, 'push')).toBe(true);
    expect(runs(install, 'push', 'false', 'true')).toBe(false);
    expect(runs(install, 'pull_request')).toBe(false);
    expect(runs(install, 'pull_request', 'true')).toBe(true);
    expect(runs(install, 'merge_group', 'true')).toBe(true);
    expect(step('Test MCP output contract').if).toBe("steps.mcp_selection.outputs.mcp_output == 'true'");
    const fastGate = (parse(ciYml).jobs as Record<string, { steps: Step[] }>)['fast-gate'];
    expect(fastGate.steps.find((entry) => entry.name === 'Core no-emit type check')?.run).toContain('npm run typecheck');
  });

  it('fast-gate restores node_modules, skips npm ci on a hit, and saves only from master pushes', () => {
    type Step = { name?: string; id?: string; if?: string; run?: string; uses?: string; with?: Record<string, string> };
    const steps = (parse(ciYml).jobs as Record<string, { steps: Step[] }>)['fast-gate']!.steps;
    const index = (name: string) => steps.findIndex((entry) => entry.name === name);
    const restore = steps[index('Restore node_modules')]!;
    const install = steps[index('Install dependencies')]!;
    const save = steps[index('Save node_modules')]!;
    expect(restore.uses).toMatch(/^actions\/cache\/restore@[0-9a-f]{40}$/);
    expect(save.uses).toMatch(/^actions\/cache\/save@[0-9a-f]{40}$/);
    expect(restore.with?.path).toBe('node_modules');
    expect(save.with?.key).toBe(restore.with?.key);
    expect(restore.with?.key).toContain("hashFiles('package-lock.json')");
    // Restore precedes install; a hit skips npm ci; a miss still installs.
    expect(index('Restore node_modules')).toBeLessThan(index('Install dependencies'));
    expect(install.if).toContain(`steps.${restore.id}.outputs.cache-hit != 'true'`);
    expect(install.run).toContain('npm ci --ignore-scripts');
    // Save follows install (before any compiler cache lands in node_modules) and is master-push only.
    expect(index('Install dependencies')).toBeLessThan(index('Save node_modules'));
    expect(index('Save node_modules')).toBeLessThan(index('Restore protected-branch compiler state'));
    expect(save.if).toContain("github.event_name == 'push'");
    expect(save.if).toContain("github.ref == 'refs/heads/master'");
    expect(save.if).not.toContain('pull_request');
  });

  it('runs a read-only generated-files check as its own required job on every fast-path event', () => {
    type Step = { name?: string; if?: string; run?: string; uses?: string; with?: Record<string, unknown>; 'continue-on-error'?: unknown };
    const job = (parse(ciYml).jobs as Record<string, { name: string; if?: string; needs?: unknown; 'runs-on': string; permissions?: unknown; steps: Step[] }>)['clean-tree']!;
    expect(job.name).toBe('Check generated files');
    expect(job['runs-on']).toBe('ubuntu-latest');
    expect(job.needs).toBeUndefined();
    expect(job.permissions).toBeUndefined();
    expect(job.if).toBe(parse(ciYml).jobs.quick.if);
    const checkout = job.steps.find((step) => step.uses?.startsWith('actions/checkout@'));
    expect(checkout?.uses).toMatch(/^actions\/checkout@[0-9a-f]{40}\b/);
    expect(checkout?.with?.['persist-credentials']).toBe(false);
    const check = job.steps.find((step) => step.name === 'Check generated files');
    expect(check, 'missing Check generated files step').toBeDefined();
    expect(check!.if).toBeUndefined();
    expect(check!['continue-on-error']).toBeUndefined();
    expect(check!.run).toContain('node scripts/generate-docs-llms.mjs');
    expect(check!.run).toContain('git status --porcelain --untracked-files=normal');
    expect(check!.run).not.toMatch(/git add|git commit|git push|auto-commit/);
    expect(check!.run).not.toMatch(/llms\.txt[^\n]*(exempt|exclude|ignore)/);
    const names = job.steps.map((step) => step.name);
    expect(names.indexOf('Set up Node.js 22')).toBeLessThan(names.indexOf('Check generated files'));
  });

  it('runs the hermetic authority drift tests as their own advisory job on every fast-path event', () => {
    type Step = { name?: string; if?: string; run?: string; env?: unknown; uses?: string; with?: Record<string, unknown>; 'continue-on-error'?: unknown };
    const jobs = parse(ciYml).jobs as Record<string, { name: string; if?: string; needs?: unknown; 'runs-on': string; permissions?: unknown; 'continue-on-error'?: unknown; steps: Step[] }>;
    const job = jobs['authority-drift']!;
    const checkout = job.steps.find((step) => step.uses?.startsWith('actions/checkout@'));
    expect(checkout?.with?.filter).toBeUndefined();
    expect(checkout?.with?.['fetch-depth']).toBe(1);
    expect(checkout?.with?.['sparse-checkout']).toBe('.github');
    expect(checkout?.with?.['sparse-checkout-cone-mode']).toBe(false);
    expect(job.name).toBe('Check authority drift (hermetic)');
    expect(job['runs-on']).toBe('ubuntu-latest');
    expect(job.if).toBe(jobs.quick!.if);
    expect(job.needs).toBeUndefined();
    expect(job.permissions).toBeUndefined();
    expect(job['continue-on-error']).toBeUndefined();
    for (const step of job.steps.filter((entry) => entry.uses)) expect(step.uses, step.uses).toMatch(/@[0-9a-f]{40}\b/);
    expect(job.steps.find((step) => step.uses?.startsWith('actions/checkout@'))?.with?.['persist-credentials']).toBe(false);
    const drift = job.steps.find((step) => step.name === 'Check authority drift (hermetic)');
    expect(drift).toBeDefined();
    expect(drift!.if).toBe("steps.drift_reuse.outputs.reuse != 'true'");
    expect(drift!['continue-on-error']).toBeUndefined();
    expect(drift!.env).toBeUndefined();
    expect(drift!.run).toBe(
      'HOME=$(mktemp -d) npm run test:ci -- --maxWorkers=1 --fileParallelism=false ' +
      'test/authority-codeowners-310b.test.ts test/authority-tier1-closure-310b.test.ts',
    );
    // Advisory for merge and off the gate's critical path: not a Merge Gate dependency.
    expect(jobs['merge-gate']!.needs).not.toContain('authority-drift');
    expect(jobs['merge-gate']!.needs).not.toContain('security-gate');
    expect(jobs['merge-gate']!.needs).toContain('clean-tree');
    // Neither new job adds a secret, trigger or permission.
    expect(JSON.stringify([jobs['clean-tree'], job])).not.toMatch(/secrets\.|id-token|pull_request_target/);
  });

  it('reports Security Gate on every pull request and merge group without changing Merge Gate', () => {
    type Step = { name?: string; run?: string; env?: Record<string, string>; uses?: string; with?: Record<string, unknown> };
    const jobs = parse(ciYml).jobs as Record<string, { name?: string; if?: string; needs?: string[]; 'runs-on'?: string; permissions?: unknown; 'timeout-minutes'?: number; 'continue-on-error'?: unknown; steps?: Step[] }>;
    const job = jobs['security-gate']!;
    expect(job.name).toBe('Security Gate');
    expect(job['runs-on']).toBe('ubuntu-latest');
    expect(job.needs).toEqual(['secret-shape', 'secret-scan', 'authority-drift']);
    expect(job.permissions).toBeUndefined();
    expect(job['continue-on-error']).toBeUndefined();
    expect(job['timeout-minutes']).toBeLessThanOrEqual(5);
    expect(job.if).toBe("${{ always() && (github.event_name == 'pull_request' || github.event_name == 'merge_group') }}");
    expect(job.if).not.toMatch(/paths|paths-filter/);
    expect(JSON.stringify(job)).not.toMatch(/secrets\.|id-token|pull_request_target|workflow_run/);
    expect(job.steps?.some((step) => step.uses)).toBe(false);
    const step = job.steps?.[0];
    expect(step?.name).toBe('Require Secret-shape scan, Secret scan (diff), and Tier-1 tests');
    expect(step?.env?.GATE_NEEDS).toBe('${{ toJSON(needs) }}');
    const source = step?.run?.match(/node <<'NODE'\n([\s\S]*?)\nNODE(?:\n|$)/)?.[1];
    expect(source).toBeTruthy();
    const execute = (outcomes: Record<string, string>, drop?: string) => {
      const keys = ['secret-shape', 'secret-scan', 'authority-drift'];
      const dependencies = Object.fromEntries(keys.filter((name) => name !== drop).map((name) => [name, { result: outcomes[name] ?? 'skipped' }]));
      return () => runInNewContext(source!, {
        process: { env: { GATE_NEEDS: JSON.stringify(dependencies) } }, console: { log: () => {} },
      });
    };
    expect(execute({ 'secret-shape': 'success', 'secret-scan': 'success', 'authority-drift': 'success' })).not.toThrow();
    for (const name of ['secret-shape', 'secret-scan', 'authority-drift']) {
      for (const outcome of ['failure', 'cancelled', 'skipped', 'neutral']) {
        expect(execute({ 'secret-shape': 'success', 'secret-scan': 'success', 'authority-drift': 'success', [name]: outcome }), `${name} ${outcome}`).toThrow();
      }
      expect(execute({ 'secret-shape': 'success', 'secret-scan': 'success', 'authority-drift': 'success' }, name), `missing ${name}`).toThrow();
    }
    const gateNeeds = jobs['merge-gate']!.needs ?? [];
    expect(gateNeeds).toContain('secret-shape');
    expect(gateNeeds).toContain('secret-scan');
    expect(gateNeeds).not.toContain('security-gate');
    expect(jobs['secret-shape']!.name).toBe('Secret-shape scan');
    expect(jobs['secret-scan']!.name).toBe('Secret scan (diff)');
    expect(jobs['authority-drift']!.name).toBe('Check authority drift (hermetic)');
  });

  it('runs typecheck plus affected tests as a blocking fast gate on pull_request, merge_group, and master push', () => {
    type Step = { name?: string; id?: string; if?: string; run?: string; uses?: string; with?: Record<string, string>; 'continue-on-error'?: unknown };
    const jobs = parse(ciYml).jobs as Record<string, { name: string; if?: string; needs?: string[]; 'runs-on': string; permissions?: unknown; 'timeout-minutes'?: number; 'continue-on-error'?: unknown; env?: Record<string, string>; steps: Step[] }>;
    const job = jobs['fast-gate']!;
    expect(job.name).toBe('Fast gate (typecheck + affected tests)');
    expect(job['runs-on']).toBe('ubuntu-latest');
    expect(job.needs).toBeUndefined();
    expect(job.permissions).toBeUndefined();
    expect(job['continue-on-error']).toBeUndefined();
    expect(job['timeout-minutes']).toBeLessThanOrEqual(8);
    expect(job.if).toBe("github.event_name == 'pull_request' || github.event_name == 'merge_group' || (github.event_name == 'push' && github.ref == 'refs/heads/master') || (github.event_name == 'workflow_dispatch' && (startsWith(github.ref, 'refs/heads/revert/') || startsWith(github.ref, 'refs/heads/gh-readonly-queue/master/pr-')))");
    expect(job.env?.ASHLR_CI_BASE_SHA).toBe('${{ github.event.pull_request.base.sha || github.event.merge_group.base_sha || github.event.before }}');
    expect(job.env?.ASHLR_CI_FAST_SCOPE).toBe("${{ github.event_name == 'push' && github.ref == 'refs/heads/master' && 'master-union' || '' }}");
    const checkout = job.steps.find((step) => step.uses?.startsWith('actions/checkout@'));
    expect(checkout?.with?.filter).toBeUndefined();
    expect(checkout?.with?.['fetch-depth']).toBe(1);
    expect(checkout?.with?.['sparse-checkout']).toBe('.github\npackage.json\npackage-lock.json\ntsconfig.json\nsrc/web-ui/tsconfig.json\neslint.config.js\ntest/config\n');
    expect(checkout?.with?.['sparse-checkout-cone-mode']).toBe(false);
    expect(checkout?.with?.['persist-credentials']).toBe(false);
    expect(checkout?.with?.ref).toContain('merge_group.head_sha');
    for (const step of job.steps.filter((entry) => entry.uses)) expect(step.uses, step.uses).toMatch(/@[0-9a-f]{40}\b/);
    const saves = job.steps.filter((step) => step.uses?.startsWith('actions/cache/save@'));
    expect(saves.length).toBeGreaterThan(0);
    for (const step of saves) {
      expect(step['continue-on-error']).toBe(true);
      expect(step.with?.key ?? '').not.toContain('github.run_id');
      expect(step.with?.key ?? '').not.toContain('master-typecheck');
    }
    const greenSaves = saves.filter((step) => (step.with?.key ?? '').startsWith('phantom-ci-green-v1-'));
    expect(greenSaves.length).toBeGreaterThan(0);
    const graphSave = saves.find((step) => (step.with?.key ?? '').startsWith('phantom-dep-graph-v2-'));
    expect(graphSave, 'fast-gate saves the dependency graph for the checked-out head').toBeDefined();
    expect(graphSave?.if).toContain("steps.dep_graph.outputs.cache-hit != 'true'");
    expect(graphSave?.if).toContain('github.event.pull_request.head.repo.full_name == github.repository');
    expect(graphSave?.with?.key).toContain('pull_request.head.sha');
    expect(graphSave?.with?.key).toContain('merge_group.head_sha');
    const graphRestore = job.steps.find((step) => step.name === 'Restore dependency graph');
    expect(graphRestore?.['continue-on-error']).toBe(true);
    expect(graphRestore?.with?.key).not.toContain('github.run_id');
    const upload = job.steps.find((step) => step.name === 'Upload merge group attribution');
    expect(upload?.['continue-on-error']).toBe(true);
    const typecheck = job.steps.find((step) => step.name === 'Core no-emit type check');
    expect(typecheck?.run).toContain('nice -n 10 npm run typecheck');
    expect(typecheck?.run).toContain('nice -n 10 npm run typecheck:web');
    expect(typecheck?.run).toContain('nice -n 10 npx --no-install tsgo --noEmit');
    expect(typecheck?.if).toBeUndefined();
    const tests = job.steps.find((step) => step.name === 'Run affected tests');
    expect(tests?.if).toBe("steps.select.outputs.mode != 'docs'");
    const overlap = job.steps.find((step) => step.name === 'Start affected tests (overlaps the type check)');
    expect(overlap?.if).toBe(tests?.if);
    expect(overlap?.run).toContain('node .github/scripts/ci-fast-run.mjs');
    expect(tests?.run).toContain('while [ ! -f "$dir/rc" ]');
    expect(tests?.run).toContain('Affected tests (waited after the overlapped type check):');
    expect(job.steps.indexOf(overlap!)).toBeLessThan(job.steps.indexOf(typecheck!));
    expect(job.steps.indexOf(typecheck!)).toBeLessThan(job.steps.indexOf(tests!));
    expect(job.steps.find((step) => step.name === 'Select affected tests')?.run).toContain('node .github/scripts/ci-fast-select.mjs');
    const restore = job.steps.find((step) => step.name === 'Restore protected-branch compiler state');
    expect(restore?.with?.key).toContain('master-typecheck-v4-');
    expect(restore?.with?.key).toContain('|| github.sha');
    expect(restore?.with?.path?.trim().split('\n')).toEqual([
      'node_modules/.cache/phantom-backend.tsbuildinfo',
      'node_modules/.cache/phantom-web.tsbuildinfo',
      'node_modules/.cache/phantom-desktop.tsbuildinfo',
    ]);
    expect(restore?.with?.['restore-keys']).toContain('-master-');
    expect(String(restore?.with?.['restore-keys'])).not.toMatch(/master-typecheck-v4-\$\{\{ runner\.os \}\}-$/);
    expect(job.steps.find((step) => step.name === 'Restore affected-test result')?.if).toBe("steps.select.outputs.mode != 'docs'");
    expect(job.steps.find((step) => step.name === 'Decide affected-test reuse')?.if).toBe("steps.select.outputs.mode != 'docs'");
    expect(job.steps.find((step) => step.name === 'Set up Node.js 22')?.with?.cache).toBeUndefined();
    // Required on the per-PR gate, and it does not displace the GATE-SPLIT checks.
    const needs = jobs['merge-gate']!.needs ?? [];
    for (const id of ['secret-shape', 'secret-scan', 'classify', 'clean-tree', 'fast-gate']) {
      expect(needs).toContain(id);
    }
    expect(needs).not.toContain('authority-drift');
    expect(JSON.stringify(job)).not.toMatch(/secrets\.|id-token|pull_request_target/);
  });

  it('executes the real history proof contract for equal and fallback outcomes', async () => {
    // The helper's git/event/api boundaries are injected; every binding inside
    // proveHistoryFastPath itself executes for real. Owned-repo git fixtures
    // for the same contract live in .github/tests/ci-history-source.test.mjs.
    const base = 'a'.repeat(40); const candidate = 'b'.repeat(40); const tree = 'c'.repeat(40);
    const eventJson = JSON.stringify({
      pull_request: {
        number: 42,
        head: { sha: candidate, repo: { id: 42 } },
        base: { sha: base, ref: 'master', repo: { id: 1263526319 } },
      },
    });
    const env = {
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_SHA: candidate,
      GITHUB_REF: 'refs/pull/42/merge',
      ASHLR_HISTORY_PROOF_SOURCE_SHA: base,
      GITHUB_REPOSITORY: 'ashlrai/phantom',
      GITHUB_REPOSITORY_ID: '1263526319',
      GITHUB_REPOSITORY_OWNER_ID: '258113726',
      GITHUB_EVENT_PATH: 'event.json',
      GITHUB_WORKSPACE: '/checkout',
      GH_TOKEN: 'test-token',
    };
    const repoRow = {
      id: 1263526319, node_id: 'R_kgDOS0_hrw', name: 'phantom', full_name: 'ashlrai/phantom',
      owner: { login: 'ashlrai', id: 258113726 }, default_branch: 'master',
      private: false, visibility: 'public',
    };
    const api = async (path: string) => {
      if (path === 'repos/ashlrai/phantom') return repoRow;
      if (path === 'repos/ashlrai/phantom/branches/master') return { name: 'master', protected: true, commit: { sha: base } };
      if (path === 'repos/ashlrai/phantom/git/ref/heads/master') {
        return { ref: 'refs/heads/master', object: { sha: base, type: 'commit' } };
      }
      if (path === `repos/ashlrai/phantom/git/commits/${base}`) return { sha: base, tree: { sha: tree }, parents: [] };
      if (path === `repos/ashlrai/phantom/git/commits/${candidate}`) return { sha: candidate, tree: { sha: tree }, parents: [{ sha: base }] };
      throw new Error(`unexpected API path ${path}`);
    };
    const git = (args: string[]) => {
      const key = args.join(' ');
      if (key === 'rev-parse HEAD') return candidate;
      if (key === 'status --porcelain --untracked-files=normal') return '';
      if (key === 'rev-parse HEAD^{tree}') return tree;
      throw new Error(`unexpected git invocation ${key}`);
    };
    const deps = { env, api, git, readEvent: () => eventJson, root: '/checkout' };
    // Positive: the exact whole tracked tree equal to the canonical base proves.
    await expect(proveHistoryFastPath(deps)).resolves.toBe('equal');
    // Negatives: every mutated binding refuses through the real helper.
    const driftedApi = async (path: string) =>
      path === `repos/ashlrai/phantom/git/commits/${candidate}`
        ? { sha: candidate, tree: { sha: 'f'.repeat(40) }, parents: [{ sha: base }] }
        : api(path);
    await expect(proveHistoryFastPath({ ...deps, api: driftedApi })).rejects.toThrow(/tree differs/);
    const dirtyGit = (args: string[]) => (args.join(' ') === 'status --porcelain --untracked-files=normal' ? '?? stray' : git(args));
    await expect(proveHistoryFastPath({ ...deps, git: dirtyGit })).rejects.toThrow(/dirty/);
    const wrongHead = (args: string[]) => (args.join(' ') === 'rev-parse HEAD' ? base : git(args));
    await expect(proveHistoryFastPath({ ...deps, git: wrongHead })).rejects.toThrow(/candidate revision/);
    await expect(proveHistoryFastPath({ ...deps, env: { ...env, GITHUB_EVENT_NAME: 'push' } })).rejects.toThrow(/not eligible/);
    await expect(proveHistoryFastPath({ ...deps, api: async () => { throw new Error('HTTP 503'); } })).rejects.toThrow();
  });

  it('checks out the exact candidate and binds its tree to the original event before gates', () => {
    for (const id of ['site', 'ci', 'ci-shared-macos', 'mac-general', 'mac-isolated', 'native-macos-broker-foundation', 'windows-service-authority']) {
      const job = workflowJob(id);
      expect(job, `missing job ${id}`).not.toBe('');
      expect(job).toContain('ref: ${{ github.event.pull_request.head.sha || github.sha }}');
      expect(job).toContain('persist-credentials: false');
      expect(job).toContain('fetch-depth: 0');
      expect(job).toContain('ASHLR_CANDIDATE_SHA: ${{ github.event.pull_request.head.sha || github.sha }}');
      expect(job.indexOf('- name: Bind candidate source')).toBeGreaterThan(job.indexOf('- name: Checkout'));
      expect(job.indexOf('- name: Bind candidate source')).toBeLessThan(job.indexOf('- name: Set up'));
      expect(job).toContain('run: node .github/scripts/ci-source-binding.mjs');
    }
    expect(sourceBinding).toContain("git(['rev-parse', 'HEAD']) !== candidate");
    expect(sourceBinding).toContain("git(['status', '--porcelain', '--untracked-files=normal'])");
    expect(sourceBinding).toContain("git(['fetch', '--no-tags', 'origin', eventSha])");
    expect(sourceBinding).toContain("git(['rev-parse', `${eventSha}^{tree}`]) !== tree");
    expect(sourceBinding).toContain('ASHLR_CI_SOURCE_SHA=${source.revision}');
    expect(sourceBinding).toContain('ASHLR_CI_EVENT_SHA=${source.eventSha}');
    expect(sourceBinding).not.toMatch(/appendFileSync\([^;]*GITHUB_SHA=/s);
  });

  it('adds all four exhaustive Mac general partitions and one complete paired isolated lane', () => {
    const general = workflowJob('mac-general');
    const isolated = workflowJob('mac-isolated');
    expect(general).toContain('name: Mac exhaustive (${{ matrix.shard }}/4)');
    expect(general).toContain('shard: [1, 2, 3, 4]');
    expect(general).toContain('max-parallel: 4');
    expect(general).toContain('fail-fast: false');
    expect(general).toContain('run: node .github/scripts/ci-qualification-lane.mjs mac-general-${{ matrix.shard }}');
    expect(isolated).toContain('name: Mac exhaustive (isolated)');
    const isolatedShards = workflowJob('mac-isolated-shards');
    expect(isolated).toContain('run: |');
    expect(isolated).toContain('node .github/scripts/ci-qualification-combine-isolated.mjs');
    expect(isolatedShards).toContain('run: node .github/scripts/ci-qualification-lane.mjs mac-isolated-${{ matrix.shard }}');
    expect(isolatedShards).toContain("- { shard: 1, os: macos-15, name: 'Mac exhaustive (isolated shard 1/2)' }");
    expect(isolatedShards).toContain("- { shard: 2, os: macos-15, name: 'Mac exhaustive (isolated shard 2/2)' }");
    expect(isolatedShards).toContain("- { shard: 3, os: ubuntu-latest, name: 'Linux exhaustive (isolated POSIX)' }");
    expect(isolatedShards).toContain("if: always() && runner.os == 'macOS'");
    expect(isolatedShards).toContain("ASHLR_TEST_CI_ISOLATED_CONCURRENCY: '1'");
    expect(general).not.toContain('ASHLR_TEST_CI_ISOLATED_CONCURRENCY');
    for (const job of [general, isolated]) {
      expect(job).toContain('runs-on: macos-15');
      expect(job).toContain("ASHLR_VITEST_TEST_TIMEOUT_MS: '5000'");
      expect(job).toContain("ASHLR_RUN_NATIVE_LAUNCHD_TEST: '1'");
      expect(job).toContain("node-version: '22.22.3'");
      expect(job).toContain('name: Restore node_modules');
      expect(job).toContain('npm ci');
      expect(job).toContain('name: Restore macOS build');
      expect(job).toContain('npm run build');
      expect(job).toContain('npm run check:version');
      expect(job).toContain('node scripts/build-identity.mjs');
      expect(job).toContain('if-no-files-found: error');
      expect(job).toContain('if: always()');
      expect(job).toContain('run: node scripts/cleanup-launchd-test.mjs');
      expect(job).not.toMatch(/--testNamePattern|(?:^|\s)-t(?:\s|$)|--project|--exclude/);
    }
    expect(qualificationLane).toContain("['run', 'test:ci:sharded', '--'");
    expect(pkg.scripts?.['test:ci:sharded']).toBe('node scripts/test-ci-sharded.mjs');
    expect(qualificationLane).toContain("role === 'mac-isolated' ? '--isolated-only' : role.startsWith('mac-isolated-') ? (role === 'mac-isolated-3' ? '--isolated-shard=3/3' : `--isolated-shard=${role.slice(-1)}/2`) : role.startsWith('linux-general-') ? `--linux-shard=${role.slice('linux-general-'.length)}/12` : `--darwin-shard=${role.slice(-1)}/4`");
    expect(qualificationLane).toContain('ASHLR_TEST_CI_REPORT_DIRECTORY = reports');
    expect(qualificationLane).toContain('general-${linux[1]}-of-12.json');
    expect(qualificationLane).toContain('darwin-${darwin[1]}-of-4.json');
    const linux = workflowJob('linux-general');
    expect(linux).toContain('name: Linux exhaustive (${{ matrix.shard }}/12)');
    expect(linux).toContain('runs-on: ubuntu-latest');
    expect(linux).toContain('shard: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]');
    expect(linux).toContain('run: node .github/scripts/ci-qualification-lane.mjs linux-general-${{ matrix.shard }}');
    expect(linux).toContain('name: ashlr-qualification-linux-general-${{ matrix.shard }}-${{ github.run_id }}-${{ github.run_attempt }}');
    expect(linux).not.toMatch(/--testNamePattern|(?:^|\s)-t(?:\s|$)|--project|--exclude/);
    expect(qualificationLane).toContain('length: 14');
  });

  it('runs whole release and source contracts once before the producer build', () => {
    expect(pkg.scripts?.['check:release']).toBe([
      'npm run test:ci -- --maxWorkers=1 --fileParallelism=false',
      'test/m515.release-publish-authority-split.test.ts',
      'test/documentation-navigation.test.ts',
      'test/package-files-allowlist.test.ts',
      'test/authority-release-truth.test.ts',
      'test/m33.release-meta.test.ts',
      'test/cli-registry-drift.test.ts',
      'test/authority-tier1-closure-310b.test.ts',
      'test/sidecar-literal-imports-315.test.ts',
      'test/m93.service-authority-docs.test.ts',
      'test/m479.release-workflow-policy.test.ts',
      'test/m522.production-promotion-docs.test.ts',
      'test/m468.release-desktop-workflow-policy.test.ts',
      'test/authority-codeowners-310b.test.ts',
      'test/m30.ci.test.ts',
      'test/m25.index.test.ts',
    ].join(' '));
    expect(ciYml.match(/run: npm run check:release/g)).toHaveLength(1);
    for (const [id, condition] of [
      ['ci', "matrix.label == 'ubuntu, authority 1/3'"],
    ] as const) {
      const job = workflowJob(id);
      const step = job.match(
        /^ {6}- name: Check publication contracts \(hermetic\)\n(?: {8}[^\n]*\n)+/m,
      )?.[0];
      expect(step).toBe([
        '      - name: Check publication contracts (hermetic)',
        `        if: ${condition}`,
        '        run: npm run check:release',
        '',
      ].join('\n'));
      expect(job.indexOf('- name: Check publication contracts')).toBeGreaterThan(
        job.indexOf('- name: Install dependencies'),
      );
      expect(job.indexOf('- name: Check publication contracts')).toBeLessThan(
        job.indexOf('- name: Build'),
      );
    }
  });

  it('captures complete web JSON before backend work and retains same-build package verification', () => {
    const job = workflowJob('ci');
    const web = job.match(/^ {6}- name: Test web operator console[\s\S]*?(?=^ {6}- name:)/m)?.[0] ?? '';
    expect(web).toContain("if: matrix.label == 'ubuntu, authority 1/3'");
    expect(web).toContain('id: web');
    expect(web).toContain('run: node .github/scripts/ci-qualification-lane.mjs web');
    expect(job.indexOf('- name: Capture pack smoke build snapshot')).toBeLessThan(job.indexOf('- name: Test web operator console'));
    expect(job.indexOf('- name: Test web operator console')).toBeLessThan(job.indexOf('- name: Test (hermetic)'));
    expect(job).toContain('npm run check:first-paint:built');
    expect(qualificationLane).toContain("['run', 'test:web', '--', '--reporter=default', '--reporter=json'");
    expect(qualificationLane).not.toMatch(/--testNamePattern|--project|--exclude/);
    expect(job).toContain('node .github/scripts/ci-pack-smoke.mjs verify "$ASHLR_PACK_SMOKE_SNAPSHOT"');
    expect(job).toContain('--package-tarball "$TARBALL"');
    expect(job).toContain('--reports "${{ steps.web.outputs.lane_dir }}"');
    expect(job).toContain('name: ashlr-build-${{ github.run_id }}-${{ github.run_attempt }}');
    expect(job).toContain('if-no-files-found: error');
  });

  it('collects every desktop component test in the web qualification suite', () => {
    // desktop/vitest.config.mts is a standalone dev runner that no npm
    // script, CI job or gate step invokes — the desktop project inside
    // vitest.config.web.ts is what `npm run test:web` (and so the web
    // qualification lane on every PR) actually executes. A desktop suite
    // only the standalone config knew about would never run on a pull
    // request: fleet-node-map.test.ts sat orphaned and unresolvable until
    // this project existed.
    const webConfig = readFileSync(resolve(repoRoot, 'vitest.config.web.ts'), 'utf8');
    const includes = [...webConfig.matchAll(/include:\s*\[([^\]]*)\]/g)]
      .flatMap((match) => [...match[1].matchAll(/'([^']+)'/g)].map((entry) => entry[1]));
    // Only literal include patterns can be replayed; a const-bound pattern
    // (transcriptTests) names a src/web-ui file and cannot orphan desktop/.
    const collected = new Set(
      includes
        .filter((pattern) => pattern.startsWith('desktop/'))
        .flatMap((pattern) => globSync(pattern, { cwd: repoRoot })),
    );
    const desktopTests = globSync('desktop/**/*.test.{ts,tsx}', { cwd: repoRoot });
    expect(desktopTests.length).toBeGreaterThan(0);
    for (const file of desktopTests) {
      expect(collected.has(file), `${file} matches no include pattern in vitest.config.web.ts`).toBe(true);
    }
  });

  it('keeps advisory impact shadow separate from full qualification and accepted artifacts', () => {
    for (const id of ['ci', 'mac-general', 'mac-isolated', 'mac-isolated-shards']) {
      const job = workflowJob(id);
      const observations = [...job.matchAll(/^ {6}- name: (?:Observe|Upload) advisory [^\n]+\n[\s\S]*?(?=^ {6}- name:|$(?![\s\S]))/gm)].map((match) => match[0]);
      expect(observations).toHaveLength(2);
      for (const step of observations) {
        expect(step).toContain('continue-on-error: true');
        expect(step).toContain('timeout-minutes: 2');
        expect(step).not.toMatch(/always\(\)|needs:|permissions:|qualifyArtifact|verifyArtifact|adoptArtifact/);
      }
      expect(observations[0]).toContain('ASHLR_SHADOW_BASE_SHA: ${{ github.event.pull_request.base.sha || github.event.merge_group.base_sha || github.event.before }}');
      expect(observations[1]).toContain("if: success() && steps.shadow.outputs.shadow_dir != ''");
      expect(observations[1]).toContain('name: phantom-impact-shadow-');
      const full = job.match(/^ {6}- name: Test (?:web operator console|complete Mac [^\n]+|macOS-specific general partition|Mac isolated shard)\n[\s\S]*?(?=^ {6}- name:)/m)?.[0] ?? '';
      expect(full).not.toBe('');
      expect(full).not.toContain('continue-on-error');
      expect(job.indexOf(observations[0])).toBeGreaterThan(job.indexOf(full));
    }
    const capture = workflowJob('ci').match(
      /^ {6}- name: Capture pack smoke build snapshot[\s\S]*?(?=^ {6}- name:)/m,
    )?.[0] ?? '';
    expect(capture).toContain('npm run check:pack-contracts');
    expect(pkg.scripts?.['check:pack-contracts']).toContain('.github/tests/ci-impact-shadow.test.mjs');
    expect(qualificationLane).not.toContain('shadow');
    const verifier = readFileSync(resolve(repoRoot, 'scripts/hosted-build-artifact.mjs'), 'utf8');
    expect(verifier).not.toContain('ci-impact-shadow');
  });

  it('runs separate native broker coverage without giving CI signing authority', () => {
    const native = workflowJob('native-macos-broker-foundation');
    expect(native).not.toMatch(/^ {4}continue-on-error:/m);
    expect(native).not.toMatch(/download-artifact|\$\{\{\s*needs\./);
    expect(native).toContain('ref: ${{ github.event.pull_request.head.sha || github.sha }}');
    expect(native).toContain('run: node .github/scripts/ci-source-binding.mjs');
    for (const step of ['Check native broker formatting', 'Check native broker library', 'Lint native broker library', 'Test native broker library']) {
      expect(native).toContain(`- name: ${step}`);
    }
    expect(ciYml).not.toMatch(/id-token:\s*write|attestations:\s*write|actions\/attest/);
    expect(ciYml).not.toContain('pull_request_target');
  });

  it('queues the short Mac gates beside the isolated lane while general lanes remain independent', () => {
    type Job = {
      name: string;
      'runs-on': string;
      needs?: string | string[];
      outputs?: Record<string, string>;
      if?: string;
      'continue-on-error'?: boolean;
      env?: Record<string, string>;
      steps: Array<Record<string, unknown>>;
      strategy?: {
        'fail-fast': boolean;
        'max-parallel'?: number;
        matrix: { include?: Array<{ os: string; label: string }>; shard?: number[] };
      };
    };
    const { jobs } = parse(ciYml) as { jobs: Record<string, Job> };
    const ci = jobs.ci!;
    const shared = jobs['ci-shared-macos']!;
    expect(jobs.classify?.outputs).toEqual({
      lane: '${{ steps.lane.outputs.lane }}',
      os_sensitive: '${{ steps.os.outputs.os_sensitive }}',
      release_pr: '${{ steps.os.outputs.release_pr }}',
      windows_install: '${{ steps.os.outputs.windows_install }}',
      xplat_install: '${{ steps.paths.outputs.xplat_install }}',
      release_gate: "${{ github.event_name == 'workflow_dispatch' && inputs.release_gate == true }}",
      mac_slice: '${{ steps.mac.outputs.mac_slice }}',
      mac_general_exclude: '${{ steps.mac.outputs.mac_general_exclude }}',
    });
    expect(jobs.classify?.needs).toBeUndefined();
    expect(jobs.classify?.if).toBeUndefined();
    expect(jobs.classify?.steps.find((step) => step.name === 'Classify OS-sensitive paths')?.if).toBe("github.event_name == 'pull_request' || github.event_name == 'merge_group'");
    expect(jobs.classify?.steps.find((step) => step.name === 'Select daily Mac rotation')?.if).toBe("github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'");
    expect(jobs.site?.needs).toBe('classify');
    expect(jobs.site?.if).toBe("needs.classify.outputs.lane == 'site' && github.event_name != 'pull_request' && github.event_name != 'merge_group' && needs.classify.outputs.release_gate != 'true' && (github.event_name != 'schedule' || github.event.schedule == '17 */6 * * *' || github.event.schedule == '17 1,3,5,7,9,10,13,15,17,19,21,23 * * *') && !startsWith(github.ref, 'refs/heads/revert/') && !startsWith(github.ref, 'refs/heads/gh-readonly-queue/master/pr-')");
    expect(shared, 'shared Mac still requires its own complete named gate').toBeDefined();
    // Each Mac gate queues straight after classify: chaining one Mac job behind
    // another adds a whole Mac queue wait to the PR's wall clock.
    for (const id of ['ci-shared-macos', 'native-macos-broker-foundation']) {
      expect(jobs[id]!['continue-on-error']).toBeUndefined();
    }
    // Every full lane runs only in the daily, dispatch and reusable runs: never
    // on a PR or merge-queue commit. Mac and Windows service lanes also skip the
    // caller's push event (reusable call from a tag push); `ci` keeps running on
    // that call but skips direct master pushes, which take the fast gate only.
    for (const id of ['ci', 'ci-shared-macos', 'mac-general', 'mac-isolated', 'mac-isolated-shards', 'native-macos-broker-foundation', 'windows-service-authority']) {
      if (id === 'mac-isolated') expect(jobs[id]!.needs).toEqual(['classify', 'mac-isolated-shards']);
      else expect(jobs[id]!.needs).toBe('classify');
      const push = id === 'ci' ? " && !(github.event_name == 'push' && github.ref == 'refs/heads/master')" : " && github.event_name != 'push'";
      // The isolated aggregator also waits for its shards and runs even when a
      // shard fails, so a failed shard fails the lane instead of skipping it.
      const prefix = id === 'mac-isolated' ? 'always() && ' : '';
      const slice = id === 'mac-isolated-shards' ? " && needs.classify.outputs.mac_slice == ''" : '';
      expect(jobs[id]!.if).toBe(`${prefix}needs.classify.outputs.lane == 'full'${push} && github.event_name != 'pull_request' && github.event_name != 'merge_group' && needs.classify.outputs.release_gate != 'true' && (github.event_name != 'schedule' || github.event.schedule == '17 */6 * * *' || github.event.schedule == '17 1,3,5,7,9,10,13,15,17,19,21,23 * * *') && !startsWith(github.ref, 'refs/heads/revert/') && !startsWith(github.ref, 'refs/heads/gh-readonly-queue/master/pr-')${slice}`);
    }
    expect((parse(ciYml) as { on: { schedule: unknown } }).on.schedule).toEqual([{ cron: '17 */6 * * *' }, { cron: '17 1,3,5,7,9,10,13,15,17,19,21,23 * * *' }, { cron: '17 11 * * *' }, { cron: '41 5 * * *' }]);
    expect(jobs['mac-general']!.strategy!.matrix.shard).toEqual([1, 2, 3, 4]);
    expect(jobs['mac-general']!.strategy!['max-parallel']).toBe(4);
    // Daily Mac rotation (RQ-DAILY-15-PHANTOM-2): only the scheduled or a sliced
    // dispatch run rotates; the complete qualification steps run otherwise.
    expect(ciYml).toContain("exclude: ${{ fromJSON(needs.classify.outputs.mac_general_exclude || '[]') }}");
    for (const id of ['mac-general', 'mac-isolated']) {
      const job = workflowJob(id);
      expect(job.match(/if: needs\.classify\.outputs\.mac_slice == ''/g)).toHaveLength(id === 'mac-isolated' ? 4 : 3);
      expect(job).toContain("if: needs.classify.outputs.mac_slice != ''");
      expect(job).toContain(`run: node .github/scripts/ci-mac-rotation.mjs run ${id === 'mac-general' ? 'general' : 'isolated'}`);
    }
    expect(ci.strategy!.matrix.include).toHaveLength(7);
    expect(ci.strategy!.matrix.include!.every((row) => row.os !== 'macos-latest')).toBe(true);
    expect(shared.strategy!.matrix.include).toHaveLength(1);
    expect(shared.strategy!.matrix.include![0]).toMatchObject({
      os: 'macos-latest', label: 'macos, shared queue authority',
    });
    expect(shared.name).toBe(ci.name);
    expect(shared['runs-on']).toBe(ci['runs-on']);
    expect(shared.env).toEqual(ci.env);
    expect(shared.steps).toEqual(ci.steps);
    expect(shared.strategy!['fail-fast']).toBe(false);
    const names = Object.values(jobs).flatMap((job) => {
      const matrix = job.strategy?.matrix;
      if (matrix?.include) return matrix.include.map((row) => job.name.replace('${{ matrix.label }}', row.label).replace('${{ matrix.name }}', String((row as Record<string, unknown>).name)));
      if (matrix?.shard) return matrix.shard.map((shard) => job.name.replace('${{ matrix.shard }}', String(shard)));
      return [job.name];
    });
    expect(names).toHaveLength(59);
    expect(new Set(names).size).toBe(59);
    expect(names).toContain('Linux exhaustive (isolated POSIX)');
    expect(names).toContain('Gate (linux)');
    expect(names).toContain('Gate (windows)');
    expect(names).toContain('Gate (macos)');
    expect(names).toContain('install smoke (linux)');
    expect(names).toContain('install smoke (windows)');
    expect(names).toContain('install smoke (macos)');
    expect(names).toContain('Fast gate (windows 1/2)');
    expect(names).toContain('Fast gate (windows 2/2)');
    expect(names).toContain('Fast gate (windows 3/4)');
    expect(names).toContain('Fast gate (windows 4/4)');
    expect(names).toContain('Fast gate (macos)');
    expect(names).toContain('Release suites (build + signing path)');
    expect(names).toContain('Dispatch Auto-tag for green release-gate SHA');
    expect(names).toContain('Check generated files');
    expect(names).toContain('Check authority drift (hermetic)');
    expect(names).toContain('Fast gate (typecheck + affected tests)');
    expect(names).toContain('Secret scan (diff)');
    expect(names).toContain('Security Gate');
    expect(names).toContain('Master full qualification');
    expect(names).toContain('Desktop release smoke');
    expect(names).toContain('Merge Gate');
    expect(names).toContain('Auto-revert red master');
    expect(names).toContain('Auto-revert selftest');
    expect(names.filter((name) => name.startsWith('Mac exhaustive ('))).toHaveLength(7);
    expect(names).toContain('CI (Node 22, macos, shared queue authority)');
    expect(names).toContain('Native macOS broker foundation (Rust 1.97.1)');
  });

  it('keeps native cache reuse independent from test and artifact admission', () => {
    const native = workflowJob('native-macos-broker-foundation');
    expect(native).not.toMatch(/restore-keys:|enableCrossOsArchive:|continue-on-error:|pull_request_target|cache-mode:/);
    expect(native).toContain("if: success() && (github.event_name == 'push' || github.event_name == 'schedule') && github.ref == 'refs/heads/master' && steps.cargo-cache.outputs.cache-hit != 'true'");
    expect(native.match(/cache-hit/g)).toHaveLength(1);
    expect(native.match(/path: desktop\/src-tauri\/target\/debug\//g)).toHaveLength(2);
    expect(native.indexOf('- name: Bind candidate source')).toBeLessThan(native.indexOf('- name: Restore native compilation cache'));
    expect(native.indexOf('- name: Remove disposable Tauri sidecar fixture')).toBeLessThan(native.indexOf('- name: Save native compilation cache'));
    // Job/step identity remains the only hosted admission proof; no cache hit
    // is allowed to skip or replace any required source-bound check.
    const artifact = readFileSync(resolve(repoRoot, 'scripts/hosted-build-artifact.mjs'), 'utf8');
    expect(artifact).toContain("name: 'Native macOS broker foundation (Rust 1.97.1)'");
    for (const name of ['Bind candidate source', 'Check native broker formatting', 'Check native broker library', 'Lint native broker library', 'Test native broker library', 'Remove disposable Tauri sidecar fixture']) {
      expect(artifact).toContain(`'${name}'`);
    }
    expect(artifact).not.toContain('cargo-cache');
    expect(artifact).toContain("assert.equal(job.conclusion, 'success')");
  });

  it('keeps artifact signing in a trusted default-branch workflow with verified data inputs', () => {
    const signing = readFileSync(resolve(repoRoot, '.github/workflows/attest-ci-build.yml'), 'utf8');
    const inputs = readFileSync(resolve(repoRoot, '.github/scripts/ci-attestation-inputs.mjs'), 'utf8');
    expect(signing).toMatch(/^ {2}workflow_dispatch:/m);
    expect(signing).not.toMatch(/^ {2}(?:pull_request(?:_target)?|workflow_call|push):/m);
    expect(signing).toContain('const releaseTag = /^refs\\/tags\\/v(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)$/;');
    expect(signing).not.toContain("startsWith(github.ref, 'refs/tags/v')");
    expect(signing).toContain('ref: ${{ github.sha }}');
    expect(signing).toContain('persist-credentials: false');
    expect(signing).toContain('id-token: write');
    expect(signing).toContain('attestations: write');
    expect(signing).toContain('digest-mismatch: error');
    expect(signing).toContain('merge-multiple: false');
    expect(signing).toContain('node .github/scripts/ci-attestation-inputs.mjs assemble "$DIRECTORY"');
    expect(signing).toContain('node scripts/hosted-build-artifact.mjs qualify');
    expect(signing.indexOf('- name: Verify complete qualification')).toBeLessThan(signing.indexOf('- name: Attest original build bytes'));
    for (const file of ['dist.tar', 'manifest.json', 'qualification.json']) {
      expect(signing).toContain(`steps.inputs.outputs.directory }}/bundle/${file}`);
    }
    expect(signing).not.toMatch(/npm (?:ci|install|run build|publish)|node "?\$DIRECTORY\/(?:candidate|bundle)\//);
    expect(inputs).toContain("assert.ok(['workflow_dispatch', 'schedule'].includes(env.GITHUB_EVENT_NAME))");
    expect(inputs).toContain('heads\\/master|tags\\/v');
    expect(inputs).toContain('const { repository } = requireProducerEnvironment(env)');
    expect(inputs).toContain('requireRepositoryMetadata(repository, read(base))');
    expect(inputs).toContain('requireRepositoryReference(repository, ci.repository)');
    expect(inputs).toContain("assert.equal(env.GITHUB_SHA, env.CANDIDATE_SHA, 'checkout is not the candidate')");
    expect(inputs).toContain("assert.equal(ci.path, '.github/workflows/ci.yml'");
  });

  it('runs on Node 22.15 or newer only (install.sh enforces the synchronous-hook floor)', () => {
    // One exhaustive Ubuntu shard proves the exact floor; other lanes track Node 22 current.
    // A Node-20 entry would be wrong — install.sh rejects it at runtime.
    expect(ciYml).toContain('node_version: "22.15.0"');
    expect(ciYml).toContain("node-version: ${{ matrix.node_version || '22' }}");
    const explicitVersions = [...ciYml.matchAll(/node_version:\s*["'](\d+)\.(\d+)\.(\d+)["']/g)];
    expect(explicitVersions.length).toBeGreaterThan(0);
    for (const [, major, minor] of explicitVersions) {
      expect(Number(major) > 22 || (Number(major) === 22 && Number(minor) >= 15)).toBe(true);
    }
    // Confirm Node 20 is NOT in the workflow as a version entry.
    expect(ciYml).not.toMatch(/node-version:\s*["']?20["']?/);
  });

  it('keeps the typecheck / lint / build / test steps (hermetic invocation)', () => {
    const types = ciYml.match(/^ {6}- name: Typecheck[\s\S]*?(?=^ {6}- name:)/gm) ?? [];
    expect(types).toHaveLength(1);
    expect(types[0]).toContain("if: matrix.label == 'ubuntu, authority 3/3'");
    expect(types[0]).toContain('run: npm run typecheck:web');
    // The emitted core build checks the same config instead of repeating it
    // in a no-emit step. Neither a transpile-only build nor a masked failure
    // can stand in for that compiler invocation.
    expect(pkg.scripts?.build).toBe('node scripts/build.mjs');
    expect(NPM_BUILD_STEPS.slice(0, 2).map((step: { command: string }) => step.command)).toEqual(['npm run check:version', 'tsc -p tsconfig.json']);
    expect(pkg.scripts?.['typecheck:web']).toBe('tsgo --noEmit -p src/web-ui/tsconfig.json');
    expect(ciYml).toContain('npm run lint');
    const docs = ciYml.match(/^ {6}- name: Check documentation\n[\s\S]*?(?=^ {6}- name:)/gm) ?? [];
    expect(docs).toHaveLength(1);
    expect(docs[0]).toContain("if: matrix.label == 'ubuntu, authority 3/3'");
    expect(docs[0]).toContain('run: npm run check:docs');
    expect(workflowJob('windows-service-authority')).not.toContain('- name: Typecheck');
    expect(ciYml).toContain('npm run build');
    // The canonical test runner isolates HOME and adds a watchdog timeout.
    expect(ciYml).toContain('npm run test:ci');
    expect(pkg.scripts?.['test:ci']).toContain('scripts/test-ci.mjs');
    expect(ciYml).toContain("ASHLR_VITEST_TEST_TIMEOUT_MS: ${{ matrix.os == 'windows-latest' && '30000' || '5000' }}");
    expect(vitestConfig).toContain('testTimeout: testTimeoutMs');
    expect(vitestConfig).toContain('hookTimeout: testTimeoutMs');
  });

  it('runs Ubuntu exhaustively through deterministic shards with fixed Windows and macOS portability partitions', () => {
    // Three portability rows plus the Linux isolated POSIX lane.
    expect(ciYml.match(/os:\s*ubuntu-latest/g)).toHaveLength(4);
    expect(ciYml.match(/os:\s*windows-latest/g)).toHaveLength(4);
    expect(ciYml.match(/os:\s*macos-latest/g)).toHaveLength(1);
    for (const shard of ['1/3', '2/3', '3/3']) {
      expect(ciYml).toContain(`label: ubuntu, authority ${shard}`);
      expect(ciYml).toContain(`test_args: "--shard=${shard} --exclude=test/m342.dispatch-production-ledger.test.ts"`);
    }
    // The excluded file remains exhaustive authority in exactly one serial step.
    const ledgerSteps = ciYml.match(/^ {6}- name: Test complete dispatch production ledger \(hermetic\)[\s\S]*?(?=^ {6}- name:)/gm) ?? [];
    expect(ledgerSteps).toHaveLength(1);
    expect(ledgerSteps[0]).toContain("if: matrix.label == 'ubuntu, authority 3/3'");
    expect(ledgerSteps[0]!.trim().split('\n').slice(-3)).toEqual([
      '        run: >-',
      '          npm run test:ci -- --maxWorkers=1 --fileParallelism=false',
      '          test/m342.dispatch-production-ledger.test.ts',
    ]);
    expect(ledgerSteps[0]).not.toMatch(/--(?:exclude|testNamePattern|bail|shard|project)|(?:^|\s)-t(?:\s|$)/);
    for (const partition of ['1/3', '2/3', '3/3']) {
      expect(ciYml).toContain(`label: windows, portability ${partition}`);
    }
    expect(ciYml).toContain('label: windows, portability overflow');
    expect(ciYml).not.toContain('label: macos, queue and launchd authority');
    expect(ciYml).toContain("if: matrix.label == 'ubuntu, authority 1/3'");

    // Resolve the shared source-only preflight when accounting for whole-file
    // invocations; the contract above pins its exact membership and flags.
    const expandedCi = ciYml.replaceAll('npm run check:release', pkg.scripts?.['check:release'] ?? '');
    const declaredFiles: string[] = expandedCi.match(/test\/(?:[\w.-]+\/)*[\w.-]+\.test\.ts/g) ?? [];
    const nativeMatrixEntries =
      ciYml.match(
        /^ {10}- os: (?:ubuntu|windows|macos)-latest[\s\S]*?(?=^ {10}- os: |^ {4}runs-on:)/gm,
      ) ?? [];
    const windowsMatrixEntries = nativeMatrixEntries
      .filter((entry) => entry.includes('os: windows-latest'));
    const windowsEntries = windowsMatrixEntries.join('\n');
    const windowsPortabilityThree = windowsMatrixEntries.find((entry) =>
      entry.includes('label: windows, portability 3/3')) ?? '';
    const windowsPortabilityOverflow = windowsMatrixEntries.find((entry) =>
      entry.includes('label: windows, portability overflow')) ?? '';
    const macosEntry =
      nativeMatrixEntries.find((entry) => entry.includes('os: macos-latest')) ?? '';
    const jobNameTemplate =
      ciYml.match(/^ {4}name: (CI \(Node 22, \$\{\{ matrix\.label \}\}\))$/m)?.[1] ?? '';
    const macosLabel = macosEntry.match(/^ {12}label: (.+)$/m)?.[1] ?? '';
    expect(jobNameTemplate.replace('${{ matrix.label }}', macosLabel)).toBe(
      'CI (Node 22, macos, shared queue authority)',
    );
    const terminalRetentionTest = 'test/m395.effect-terminal-retention.test.ts';
    const observerSchedulerTest = 'test/m367.daemon-observer-scheduler.test.ts';
    const externalSkillMaturityTest = 'test/m455.external-skill-maturity.test.ts';
    const skillRetrievalCalibrationTest = 'test/m456.skill-retrieval-calibration.test.ts';
    const externalSkillArtifactFirewallTest =
      'test/m457.external-skill-artifact-firewall.test.ts';
    const policyAssignmentReceiptsTest =
      'test/m460.policy-assignment-receipts.test.ts';
    const claimedBatchAdmissionTest =
      'test/m463.claimed-batch-admission.test.ts';
    const agentWorkTransitionsTest =
      'test/m464.agent-work-transitions.test.ts';
    const hostMergeRevocationProtocolTest =
      'test/m466.host-merge-revocation-protocol.test.ts';
    const detachedPostMergeVerificationTest =
      'test/m467.detached-post-merge-verification.test.ts';
    const expectedWindowsPartitions = [
      [
        'test/setup/home.test.ts',
        'test/classify.test.ts',
        'test/m2.doctor.test.ts',
        'test/m3.tools-registry.test.ts',
        'test/m18.editors.test.ts',
        'test/m43.verify-commands.test.ts',
        'test/m113.coordinator-wire.test.ts',
        'test/m373.directory-durability.test.ts',
        terminalRetentionTest,
        'test/m404.policy-result-surfaces.test.ts',
        'test/m428.goal-source-quality.test.ts',
        'test/m409.engine-execution-mutation-fence.test.ts',
        'test/m410.policy-opposing-race.test.ts',
        'test/m414.local-store-lock-unknown-owner.test.ts',
        'test/m415.policy-durability-races.test.ts',
        'test/m422.policy-transaction-recovery.test.ts',
        'test/m425.policy-startup-recovery.test.ts',
        'test/m416.local-store-lock-handoff.test.ts',
      ],
      [
        'test/m21.worktree.test.ts',
        'test/m23.apply.test.ts',
        'test/m100.web-open.test.ts',
        'test/m119.quality-metrics.test.ts',
        'test/m332.outcome-watcher.test.ts',
        'test/m405.apply-mutation-fence.test.ts',
        'test/m406.daemon-stop-quiescence.test.ts',
        'test/m411.local-merge-reconciliation.test.ts',
        'test/m412.sandbox-pre-effect-recovery.test.ts',
        'test/m413.engineer-run-mutation-fence.test.ts',
        'test/m417.sandbox-cleanup-quiescence.test.ts',
        'test/m424.legacy-swarm-mutation-fence.test.ts',
        'test/m425.persistence-private-temp.test.ts',
        'test/sandbox-reservation-recovery.test.ts',
      ],
      [
        'test/m315.remote-handoff-truth.test.ts',
        'test/m372.test-ci-watchdog.test.ts',
        'test/m423.control-plane-lock-order.test.ts',
        externalSkillMaturityTest,
        skillRetrievalCalibrationTest,
        externalSkillArtifactFirewallTest,
        policyAssignmentReceiptsTest,
        claimedBatchAdmissionTest,
        'test/m526.execution-identity-v1.test.ts',
      ],
      [
        'test/activation-readiness-package.test.ts',
        'test/activation-readiness-windows.test.ts',
        'test/m220.anticlog-verdict-feedback.test.ts',
        'test/m286.worktree-verify-env.test.ts',
        'test/m299.web-fleet-control.test.ts',
        'test/npm-cli-launch.test.ts',
        observerSchedulerTest,
        'test/m379.private-storage.test.ts',
        'test/m385.cutoff-checkpoint-scheduler.test.ts',
        'test/m385.cutoff-checkpoint-windows.test.ts',
        'test/m407.verification-mutation-fence.test.ts',
        'test/m408.sandbox-creation-mutation-fence.test.ts',
        'test/m11.stream-file-sink.test.ts',
        'test/m420.remote-handoff-recovery.test.ts',
        'test/m421.legacy-pulse-quiescence.test.ts',
        agentWorkTransitionsTest,
        hostMergeRevocationProtocolTest,
        detachedPostMergeVerificationTest,
      ],
    ];
    const expectedMacosFiles = [
      'test/m111.work-queue.test.ts',
      'test/m392.queue-lease-epochs.test.ts',
      terminalRetentionTest,
      observerSchedulerTest,
      'test/m93.daemon-service.test.ts',
      'test/m93.daemon-service-launchd-integration.test.ts',
      externalSkillMaturityTest,
      skillRetrievalCalibrationTest,
      externalSkillArtifactFirewallTest,
      policyAssignmentReceiptsTest,
      claimedBatchAdmissionTest,
      agentWorkTransitionsTest,
      hostMergeRevocationProtocolTest,
      detachedPostMergeVerificationTest,
    ];
    const nativeAliasFiles = [
      'test/m426.sandbox-reservation-identity.test.ts',
      'test/h7.rollback.test.ts',
    ];
    const nativeAclEnrollmentFiles = [
      'test/m403.automerge-mutation-fence.test.ts',
      'test/m419.remote-handoff-intent.test.ts',
      'test/m418.pulse-quiescence.test.ts',
    ];
    const windowsServiceAuthorityFiles = [
      'test/m93.windows-file-authority.test.ts',
      'test/m93.daemon-service-windows-integration.test.ts',
    ];
    const nativePathIdentityFiles = [
      'test/h1.fixture.test.ts',
      'test/h4.sandbox-enrollment-kill.test.ts',
      'test/m165.self-heal.test.ts',
      'test/m201.daemon-loop.test.ts',
      'test/m22.backlog.test.ts',
      'test/m229.goal-engine-trio.test.ts',
      'test/m310.queued-autonomy-work.test.ts',
      'test/m342.dispatch-production-ledger.test.ts',
      'test/m362.repair-handoff-journal.test.ts',
      'test/m360.generated-repair-lifecycle.test.ts',
      'test/m353.dispatch-manifest.test.ts',
      'test/m84.goal-direct.test.ts',
    ];
    const nativeJournalAuthoritySelector = [
      'journal activation authority: canonicalizes UUID casing before persistence and lookup',
      'journal activation authority: quarantines UUID case-variant timestamp collisions',
      'journal activation authority: reports the latest same-generation recurrence',
      'journal activation authority: rejects recurrence authority when its immutable anchor parent is missing',
      'journal activation authority: preserves unbound v2 rows written before activation',
      'journal activation authority: quarantines unbound v2 rows written after activation',
      'journal activation authority: reconciles a file-durable append crash before parent settlement',
      'preserves the journal-wide high-water through compaction and rejects a stale writer generation',
      'rejects a distinct writer id claiming the high-water activation instant',
      'rejects an activation id that mutates its timestamp',
      'degrades summary when an active-epoch recurrence loses its parent',
      'tracks the active writer epoch without moving the immutable generation anchor',
      'keeps the first exact route tuple as the immutable generation anchor',
      'does not let a backdated recurrence replace the first durable anchor',
      'quarantines a malformed claimed id across compaction and later replay',
      'projects the immutable first v2 attempt while compaction preserves recurrence history',
      'keeps compacted history able to quarantine a changed old replay',
      'quarantines an exact parent with a conflicting backend/tier sibling',
      'reports the true latest authority timestamp across current-activation generations',
      'preserves generation proof across an intentional writer activation rollover',
    ].join('|');
    const expectedNativeCases = [
      {
        file: 'test/h1.fixture.test.ts',
        title: 'relocates homedir() to the fresh tmp HOME while active',
        selector: String.raw`relocates homedir\(\) to the fresh tmp HOME while active`,
      },
      {
        file: 'test/h1.fixture.test.ts',
        title: 'cleanup() restores the prior HOME, USERPROFILE, and ASHLR_HOME exactly',
        selector: String.raw`cleanup\(\) restores the prior HOME, USERPROFILE, and ASHLR_HOME exactly`,
      },
      {
        file: 'test/h4.sandbox-enrollment-kill.test.ts',
        title: '3.8 secures a fresh Windows authority root before enrollment',
        selector: '3.8 secures a fresh Windows authority root before enrollment',
      },
      {
        file: 'test/h4.sandbox-enrollment-kill.test.ts',
        title: '3.9 refuses without rewriting a pre-existing permissive Windows authority root',
        selector: '3.9 refuses without rewriting a pre-existing permissive Windows authority root',
      },
      {
        file: 'test/h4.sandbox-enrollment-kill.test.ts',
        title: '3.10 refuses a permissive pre-existing Windows fence directory',
        selector: '3.10 refuses a permissive pre-existing Windows fence directory',
      },
      {
        file: 'test/m342.dispatch-production-ledger.test.ts',
        title: 'retires an uncommitted intent so a cross-day retry can acquire authority',
        selector: 'retires an uncommitted intent so a cross-day retry can acquire authority',
      },
      {
        file: 'test/m342.dispatch-production-ledger.test.ts',
        title: 'materializes exact failure receipts for treatment-free capture and proposal repair lineage',
        selector: 'materializes exact failure receipts for treatment-free capture and proposal repair lineage',
      },
      {
        file: 'test/m342.dispatch-production-ledger.test.ts',
        title: 'recovers a failure append crash without duplicating its authoritative raw event',
        selector: 'recovers a failure append crash without duplicating its authoritative raw event',
      },
      {
        file: 'test/m342.dispatch-production-ledger.test.ts',
        title: 'recovers one exact failure append beyond the analytics partition read bound',
        selector: 'recovers one exact failure append beyond the analytics partition read bound',
      },
      {
        file: 'test/m342.dispatch-production-ledger.test.ts',
        title: 'fails closed when a crashed failure append partition suffers replacement',
        selector: 'fails closed when a crashed failure append partition suffers replacement',
      },
      {
        file: 'test/m342.dispatch-production-ledger.test.ts',
        title: 'fails closed when a crashed failure append partition suffers truncation',
        selector: 'fails closed when a crashed failure append partition suffers truncation',
      },
      {
        file: 'test/m342.dispatch-production-ledger.test.ts',
        title: 'fails closed when a crashed failure append partition suffers mutation',
        selector: 'fails closed when a crashed failure append partition suffers mutation',
      },
      {
        file: 'test/m342.dispatch-production-ledger.test.ts',
        title: 'bounds and crash-recovers 2,048 same-generation failures with batched assurance',
        selector: 'bounds and crash-recovers 2,048 same-generation failures with batched assurance',
      },
      {
        file: 'test/m342.dispatch-production-ledger.test.ts',
        title: 'recovers an interrupted retention manifest for an exact failure-receipt artifact',
        selector: 'recovers an interrupted retention manifest for an exact failure-receipt artifact',
      },
      {
        file: 'test/m342.dispatch-production-ledger.test.ts',
        title: 'recovers an interrupted retention manifest for an exact failure-intent artifact',
        selector: 'recovers an interrupted retention manifest for an exact failure-intent artifact',
      },
      {
        file: 'test/m342.dispatch-production-ledger.test.ts',
        title: 'establishes exact private DACLs for attempt authority writes',
        selector: 'establishes exact private DACLs for attempt authority writes',
      },
      {
        file: 'test/m342.dispatch-production-ledger.test.ts',
        title: 'exact-inspects receipt directory DACLs during pure authority reads',
        selector: 'exact-inspects receipt directory DACLs during pure authority reads',
      },
      {
        file: 'test/m342.dispatch-production-ledger.test.ts',
        title: 'rejects owner-safe but non-exact Windows ACLs before parsing treatment authority',
        selector: 'rejects owner-safe but non-exact Windows ACLs before parsing treatment authority',
      },
      {
        file: 'test/m342.dispatch-production-ledger.test.ts',
        title: 'establishes exact private DACLs for treatment receipt, retention, and protocol writes',
        selector: 'establishes exact private DACLs for treatment receipt, retention, and protocol writes',
      },
      {
        file: 'test/m360.generated-repair-lifecycle.test.ts',
        title: 'consumes protocol v5 emitted by the real dispatch writer',
        selector: 'consumes protocol v5 emitted by the real dispatch writer',
      },
      {
        file: 'test/m360.generated-repair-lifecycle.test.ts',
        title: 'publishes an ordinal-2 retained proof at the writer retention cutoff',
        selector: 'publishes an ordinal-2 retained proof at the writer retention cutoff',
      },
      {
        file: 'test/m360.generated-repair-lifecycle.test.ts',
        title: 'accepts an exact-inspected v2 receipt tombstone after the live receipt is retained',
        selector: 'accepts an exact-inspected v2 receipt tombstone after the live receipt is retained',
      },
      {
        file: 'test/m360.generated-repair-lifecycle.test.ts',
        title: 'keeps a proven converted witness pending until exact immutable publication',
        selector: 'keeps a proven converted witness pending until exact immutable publication',
      },
      {
        file: 'test/m360.generated-repair-lifecycle.test.ts',
        title: 'retries converted publication after receipt storage is repaired',
        selector: 'retries converted publication after receipt storage is repaired',
      },
      {
        file: 'test/m360.generated-repair-lifecycle.test.ts',
        title: 'treats exact immutable publication replay as idempotent',
        selector: 'treats exact immutable publication replay as idempotent',
      },
      {
        file: 'test/m360.generated-repair-lifecycle.test.ts',
        title: 'establishes exact private DACLs for lifecycle treatment receipt and existing retention storage',
        selector: 'establishes exact private DACLs for lifecycle treatment receipt and existing retention storage',
      },
    ] as const;
    const expectedFiles = [
      ...expectedWindowsPartitions.flat(),
      ...expectedMacosFiles,
      ...nativeAliasFiles,
      ...nativeAclEnrollmentFiles,
      ...nativePathIdentityFiles,
      ...windowsServiceAuthorityFiles,
      'test/npm-cli-launch.test.ts',
      'test/npm-cli-launch.test.ts',
    ];

    expect(windowsMatrixEntries).toHaveLength(expectedWindowsPartitions.length);
    windowsMatrixEntries.forEach((entry, index) => {
      const partitionFiles = entry.match(/test\/(?:[\w.-]+\/)*[\w.-]+\.test\.ts/g) ?? [];
      expect([...partitionFiles].sort()).toEqual(
        [...(expectedWindowsPartitions[index] ?? [])].sort(),
      );
    });
    // M426 stays exhaustive in the dedicated native-alias step on Windows 2;
    // its main partition no longer repeats that complete invocation.
    const windowsTwoFiles = windowsMatrixEntries[1]!.match(
      /test\/(?:[\w.-]+\/)*[\w.-]+\.test\.ts/g,
    ) ?? [];
    const windowsTwoAllFiles = [...windowsTwoFiles, ...nativeAliasFiles];
    expect(windowsTwoAllFiles).toHaveLength(16);
    expect(new Set(windowsTwoAllFiles).size).toBe(16);
    expect(windowsTwoAllFiles.filter(
      (file) => file === 'test/m426.sandbox-reservation-identity.test.ts',
    )).toHaveLength(1);
    const windowsDeclaredFiles = windowsEntries.match(
      /test\/(?:[\w.-]+\/)*[\w.-]+\.test\.ts/g,
    ) ?? [];
    expect(new Set(windowsDeclaredFiles).size).toBe(windowsDeclaredFiles.length);
    const macosDeclaredFiles = macosEntry.match(
      /test\/(?:[\w.-]+\/)*[\w.-]+\.test\.ts/g,
    ) ?? [];
    expect([...macosDeclaredFiles].sort()).toEqual([...expectedMacosFiles].sort());
    expect(macosEntry).toContain('native_launchd: "1"');
    expect(ciYml.match(/native_launchd: "1"/g)).toHaveLength(1);
    expect(ciYml).toContain(
      "ASHLR_RUN_NATIVE_LAUNCHD_TEST: ${{ matrix.native_launchd || '0' }}",
    );
    expect(ciYml).toContain('if: always() && matrix.os == \'macos-latest\'');
    expect(ciYml).toContain('run: node scripts/cleanup-launchd-test.mjs');
    expect(existsSync(resolve(repoRoot, 'scripts/cleanup-launchd-test.mjs'))).toBe(true);
    for (const entry of nativeMatrixEntries.filter((entry) => entry !== macosEntry)) {
      expect(entry).not.toContain('native_launchd:');
    }

    // Three exclusions plus the one complete Ubuntu invocation are explicit
    // file mentions; existing native portability declarations remain unchanged.
    expect([...declaredFiles].sort()).toEqual([
      ...expectedFiles,
      // The fast PR/merge-queue drift step also names both suites explicitly.
      'test/authority-codeowners-310b.test.ts',
      'test/authority-tier1-closure-310b.test.ts',
      'test/authority-codeowners-310b.test.ts',
      'test/m515.release-publish-authority-split.test.ts',
      'test/documentation-navigation.test.ts',
      'test/package-files-allowlist.test.ts',
      'test/authority-release-truth.test.ts',
      'test/m33.release-meta.test.ts',
      'test/cli-registry-drift.test.ts',
      'test/authority-tier1-closure-310b.test.ts',
      'test/sidecar-literal-imports-315.test.ts',
      ...Array<string>(4).fill('test/m342.dispatch-production-ledger.test.ts'),
      'test/m93.service-authority-docs.test.ts',
      'test/m479.release-workflow-policy.test.ts',
      'test/m522.production-promotion-docs.test.ts',
      'test/m468.release-desktop-workflow-policy.test.ts',
      'test/authority-codeowners-310b.test.ts',
      'test/m30.ci.test.ts',
      'test/m25.index.test.ts',
      'test/site-ecosystem-smoke.test.ts',
      'test/mcp-output-efficiency.test.ts',
    ].sort());
    expect(windowsPortabilityThree).toContain('--reporter=dot');
    expect(windowsPortabilityOverflow).toContain('--reporter=dot');
    expect(ciYml.match(/--reporter=dot/g)).toHaveLength(2);
    for (const entry of windowsMatrixEntries) {
      if (entry === windowsPortabilityThree || entry === windowsPortabilityOverflow) continue;
      expect(entry).not.toContain('--reporter=dot');
    }
    expect(ciYml).not.toContain('ASHLR_TEST_CI_IDLE_TIMEOUT_MS');
    const duplicateFiles = declaredFiles.filter(
      (file, index) => declaredFiles.indexOf(file) !== index,
    );
    expect([...duplicateFiles].sort()).toEqual([
      // The fast job adds another ownership and closure invocation.
      'test/authority-codeowners-310b.test.ts',
      'test/authority-tier1-closure-310b.test.ts',
      // The source preflight and shared ownership gate both run this whole module.
      'test/authority-codeowners-310b.test.ts',
      ...Array<string>(4).fill('test/m342.dispatch-production-ledger.test.ts'),
      terminalRetentionTest,
      observerSchedulerTest,
      externalSkillMaturityTest,
      skillRetrievalCalibrationTest,
      externalSkillArtifactFirewallTest,
      policyAssignmentReceiptsTest,
      claimedBatchAdmissionTest,
      agentWorkTransitionsTest,
      hostMergeRevocationProtocolTest,
      detachedPostMergeVerificationTest,
      'test/npm-cli-launch.test.ts',
      'test/npm-cli-launch.test.ts',
    ].sort());
    expect(windowsEntries.match(/test\/m395\.effect-terminal-retention\.test\.ts/g)).toHaveLength(
      1,
    );
    expect(macosEntry.match(/test\/m395\.effect-terminal-retention\.test\.ts/g)).toHaveLength(1);
    expect(windowsEntries.match(/test\/m367\.daemon-observer-scheduler\.test\.ts/g)).toHaveLength(1);
    expect(macosEntry.match(/test\/m367\.daemon-observer-scheduler\.test\.ts/g)).toHaveLength(1);
    for (const file of declaredFiles) {
      expect(existsSync(resolve(repoRoot, file)), `missing native CI test: ${file}`).toBe(true);
    }
    expect(ciYml).toContain('npm run test:ci -- ${{ matrix.test_args }}');
    expect(ciYml).toContain(
      "if: matrix.os == 'macos-latest' || matrix.label == 'windows, portability 2/3'",
    );
    expect(ciYml).toContain(`npm run test:ci -- ${nativeAliasFiles.join(' ')}`);
    expect(ciYml).toContain('Test native ACL enrollment fences (hermetic)');
    expect(ciYml).toContain("if: matrix.label == 'windows, portability overflow'");
    expect(ciYml).toMatch(
      /npm run test:ci -- --maxWorkers=1 --no-file-parallelism\s+test\/m403\.automerge-mutation-fence\.test\.ts\s+test\/m419\.remote-handoff-intent\.test\.ts\s+test\/m418\.pulse-quiescence\.test\.ts/u,
    );
    expect(ciYml).toContain('windows-service-authority:');
    expect(ciYml).toContain('runs-on: windows-2022');
    expect(ciYml.match(/npm run test:ci -- test\/npm-cli-launch\.test\.ts/g)).toHaveLength(2);
    expect(ciYml).toContain("if: matrix.os == 'macos-latest'");
    for (const file of windowsServiceAuthorityFiles) expect(ciYml).toContain(file);
    expect(ciYml).toContain("if: matrix.label == 'windows, portability 1/3'");
    for (const file of nativePathIdentityFiles) expect(ciYml).toContain(file);
    const nativePathStep = ciYml.match(
      /^ {6}- name: Test native path and lifecycle authority \(hermetic\)[\s\S]*?(?=^ {6}- name: |^ {6}#)/m,
    )?.[0] ?? '';
    expect(nativePathStep).not.toBe('');
    expect(nativePathStep).toContain('node scripts/test-native-path-lifecycle.mjs --');
    const nativePathRunner = resolve(repoRoot, 'scripts/test-native-path-lifecycle.mjs');
    expect(existsSync(nativePathRunner)).toBe(true);
    const nativePathRunnerSource = readFileSync(nativePathRunner, 'utf8');
    expect(nativePathRunnerSource).toContain("'ASHLR_TEST_CI_TIMEOUT_MS'");
    expect(nativePathRunnerSource).toContain('deadline - Date.now()');
    const nativePathFiles = nativePathStep.match(
      /test\/(?:[\w.-]+\/)*[\w.-]+\.test\.ts/g,
    ) ?? [];
    expect([...nativePathFiles].sort()).toEqual([...nativePathIdentityFiles].sort());
    const selector = nativePathStep.match(/-t "([^"]+)"/)?.[1] ?? '';
    expect(selector).toContain(nativeJournalAuthoritySelector);
    const selectorAlternatives = selector.split('|').filter(Boolean);
    expect(new Set(selectorAlternatives).size).toBe(selectorAlternatives.length);
    const expectedSelectorAlternatives = expectedNativeCases.map(({ selector }) => selector);
    expect(new Set(expectedSelectorAlternatives).size).toBe(expectedSelectorAlternatives.length);
    for (const alternative of expectedSelectorAlternatives) {
      expect(selectorAlternatives, `native selector omits dedicated alternative: ${alternative}`)
        .toContain(alternative);
    }
    const titlesByFile = new Map(
      nativePathFiles.map((file) => [file, declaredTestTitles(file)]),
    );
    const declaredNativeTitles = [...titlesByFile.values()].flat();
    // Compile each static selector once; constructing it for every file/title
    // pair made this source-only assertion depend on host scheduling pressure.
    const patterns = new Map(selectorAlternatives.map((alternative) => [alternative, new RegExp(alternative)]));
    for (const alternative of selectorAlternatives) {
      const pattern = patterns.get(alternative)!;
      const matchingTitles = declaredNativeTitles.filter((title) => pattern.test(title));
      expect(
        matchingTitles,
        `native selector alternative must match exactly one declared test title: ${alternative}`,
      ).toHaveLength(1);
    }
    for (const expectedCase of expectedNativeCases) {
      const titles = titlesByFile.get(expectedCase.file) ?? [];
      expect(titles, `native manifest omits expected test file: ${expectedCase.file}`)
        .toContain(expectedCase.title);
      const matchingAlternatives = selectorAlternatives.filter((alternative) =>
        patterns.get(alternative)!.test(expectedCase.title));
      expect(
        matchingAlternatives,
        `expected native case must have exactly one dedicated selector: ${expectedCase.file} :: ${expectedCase.title}`,
      ).toEqual([expectedCase.selector]);
      const dedicatedMatches = [...titlesByFile].flatMap(([file, declaredTitles]) =>
        declaredTitles
          .filter((title) => patterns.get(expectedCase.selector)!.test(title))
          .map((title) => `${file} :: ${title}`));
      expect(
        dedicatedMatches,
        `dedicated native selector must match one declared title: ${expectedCase.selector}`,
      ).toEqual([`${expectedCase.file} :: ${expectedCase.title}`]);
    }
    for (const alternative of selectorAlternatives) {
      const expectedMatches = expectedNativeCases.filter(({ title }) =>
        patterns.get(alternative)!.test(title));
      expect(
        expectedMatches.length,
        `native selector alternative satisfies multiple expected cases: ${alternative}`,
      ).toBeLessThanOrEqual(1);
    }
  });

  it('enables npm caching for fast installs', () => {
    expect(ciYml).toMatch(/cache:\s*["']?npm["']?/);
    expect(ciYml).toContain('npm ci');
  });

  it('prepares release data without any deploy, publication or signing authority', () => {
    // Expand the pinned read-only preflight before checking executable effects;
    // test module paths name contracts, not public operations.
    const effectText = ciYml.replaceAll('npm run check:release', pkg.scripts?.['check:release'] ?? '').replace(
      /test\/(?:[\w.-]+\/)*[\w.-]+\.test\.ts/g,
      'test/source-contract.test.ts',
    );
    // Release preparation now has that word in names/paths. Assert public
    // effects and credentials rather than banning descriptive text.
    expect(effectText).not.toMatch(/\b(npm\s+publish|gh\s+release|git\s+(?:push|tag)|(?:vercel|netlify)\s+deploy)\b/i);
    // The auto-revert jobs are the only contents: write holders. They push a
    // revert branch and open a queued pull request. Release preparation stays
    // read-only: no id-token, attestation, or secret write.
    const withoutAutorevert = ciYml.replace(/\n {2}autorevert:[\s\S]*\n {2}autorevert-selftest:[\s\S]*$/, '\n');
    expect(withoutAutorevert).not.toMatch(/(?:contents|attestations|id-token):\s*write|secrets\./);
    expect(ciYml).not.toMatch(/(?:attestations|id-token):\s*write|secrets\./);
    const workflow = parse(ciYml);
    expect(workflow.jobs['release-build']['timeout-minutes']).toBe(90);
    const steps = workflow.jobs['release-build'].steps;
    const phaseStart = steps.findIndex((step: { name?: string }) => step.name === 'Start bounded release smoke phase');
    expect(phaseStart).toBeGreaterThan(steps.findIndex((step: { id?: string }) => step.id === 'build'));
    expect(steps.slice(phaseStart).some((step: { run?: string }) => /npm (ci|install|run build)/.test(step.run ?? ''))).toBe(false);
    expect(readFileSync(resolve(repoRoot, '.github/scripts/release-smoke-phase.mjs'), 'utf8')).toContain('SMOKE_PHASE_MS = 300_000');
    expect(workflow.jobs['release-build'].steps.find((step: { id?: string }) => step.id === 'build').run).toContain('npm run build:desktop:nightly');
    expect(readFileSync(resolve(repoRoot, 'scripts/build-desktop-nightly.mjs'), 'utf8')).toContain("'--no-sign'");
    expect(ciYml).not.toMatch(/vercel|netlify|gh-pages|pages-deploy/i);
  });

  it('keeps gate checkouts sparse, skips PR-only steps on scheduled fast-macos, and hashes real dist build inputs', () => {
    type Step = { name?: string; id?: string; if?: string; run?: string; uses?: string; with?: Record<string, unknown> };
    const workflow = parse(ciYml) as { jobs: Record<string, { steps: Step[] }> };
    for (const gateId of ['gate-linux', 'gate-windows', 'gate-macos']) {
      const checkout = workflow.jobs[gateId]!.steps.find((step) => step.uses?.startsWith('actions/checkout@'));
      expect(checkout?.with?.filter, gateId).toBe('blob:none');
      expect(checkout?.with?.['sparse-checkout'], gateId).toBe('.github/scripts/ci-os-gate.mjs');
      expect(checkout?.with?.['sparse-checkout-cone-mode'], gateId).toBe(false);
    }
    const fastMacSteps = workflow.jobs['fast-macos']!.steps;
    for (const name of [
      'Fetch the candidate range',
      'Restore dependency graph',
      'Update dependency graph',
      'Save dependency graph',
      'Select affected tests',
      'Hash typecheck inputs',
      'Core no-emit type check',
    ]) {
      const found = fastMacSteps.find((step) => step.name === name);
      expect(found?.if, `fast-macos ${name}`).toContain("github.event_name != 'schedule'");
    }
    expect(fastMacSteps.find((step) => step.name === 'Restore node_modules')).toBeDefined();
    expect(workflow.jobs['authority-drift']!.steps.find((step) => step.name === 'Restore node_modules')).toBeDefined();
    const ciSteps = workflow.jobs.ci!.steps;
    expect(ciSteps.find((step) => step.name === 'Restore web compiler state')?.if).toBe("matrix.label == 'ubuntu, authority 3/3'");
    expect(ciSteps.find((step) => step.name === 'Restore ESLint cache')?.if).toBe("matrix.label == 'ubuntu, authority 3/3'");
    expect(ciSteps.find((step) => step.name === 'Save ESLint cache')?.if).toContain("matrix.label == 'ubuntu, authority 3/3'");
    expect(ciSteps.find((step) => step.name === 'Save ESLint cache')?.if).toContain("github.ref == 'refs/heads/master'");
    // fast-windows-1 and fast-windows-2 never run on non-release PRs or merge_group,
    // so they omit dead PR-affected selection and dep-graph steps.
    for (const id of ['fast-windows-1', 'fast-windows-2'] as const) {
      const names = workflow.jobs[id]!.steps.map((step) => step.name);
      for (const dead of ['Fetch the candidate range', 'Restore dependency graph', 'Update dependency graph', 'Select affected tests', 'Hash typecheck inputs', 'Decide whether this pull request shard has tests', 'Core no-emit type check', 'Run affected tests (shard 1/2)', 'Run affected tests (shard 2/2)']) {
        expect(names, `${id} still carries dead step ${dead}`).not.toContain(dead);
      }
    }
    // fast-gate reuses a single green typecheck receipt even when PROJECTS=both/none.
    const fastGateTc = workflow.jobs['fast-gate']!.steps.find((step) => step.name === 'Core no-emit type check');
    expect(fastGateTc?.run).toContain('elif [ "$backend_ok" = yes ]; then');
    expect(fastGateTc?.run).toContain('elif [ "$web_ok" = yes ]; then');
    const distCacheSteps = [
      ...workflow.jobs['fast-windows-1']!.steps,
      ...workflow.jobs['fast-windows-2']!.steps,
      ...workflow.jobs['fast-windows-3']!.steps,
      ...workflow.jobs['fast-macos']!.steps,
      ...workflow.jobs.ci!.steps,
      ...workflow.jobs['mac-general']!.steps,
      ...workflow.jobs['mac-isolated']!.steps,
      ...workflow.jobs['windows-service-authority']!.steps,
    ].filter((step) => /^((Restore|Save) (Windows|macOS|build) (build|cache))$/.test(step.name ?? ''));
    expect(distCacheSteps.length).toBeGreaterThanOrEqual(16);
    for (const step of distCacheSteps) {
      const key = String(step.with?.key ?? '');
      expect(key).toContain('phantom-dist-v3-');
      expect(key).toContain("'src/web-ui/tsconfig.json'");
      expect(key).toContain("'vite.config.web.ts'");
      expect(key).toContain("'!src/**/*.test.ts'");
      expect(key).toContain("'!src/raycast/**'");
      expect(key).toContain("'scripts/local-app-transaction.mjs'");
      expect(key).toContain("'scripts/run-verify-command.mjs'");
      expect(key).toContain("'scripts/sync-candidate-version.mjs'");
      expect(key).toContain("'scripts/evaluators/**'");
    }
    // Authority surface delta uses sparse checkout, content-hashed base cache, and master push warm-up.
    const deltaText = readFileSync(resolve(repoRoot, '.github/workflows/authority-surface-delta.yml'), 'utf8');
    const deltaWf = parse(deltaText) as { on: { push?: { branches?: string[]; paths?: string[] } }; jobs: Record<string, { steps: Step[] }> };
    expect(deltaWf.on.push?.branches).toEqual(['master']);
    expect(deltaWf.on.push?.paths).toContain('src/**');
    const deltaSteps = deltaWf.jobs['authority-surface-delta']!.steps;
    const deltaCheckout = deltaSteps.find((s) => s.name === 'Checkout');
    expect(deltaCheckout?.with?.['fetch-depth']).toBe(1);
    expect(deltaCheckout?.with?.filter).toBe('blob:none');
    expect(String(deltaCheckout?.with?.['sparse-checkout'] ?? '')).toContain('scripts/authority-surface-delta.mjs');
    expect(deltaSteps.find((s) => s.name === 'Fetch the candidate range')?.run).toContain('ci-fetch-range.mjs');
    expect(deltaSteps.find((s) => s.id === 'surface_inputs')).toBeDefined();
    expect(deltaSteps.find((s) => s.name === 'Materialize full tree')).toBeDefined();
    expect(deltaSteps.find((s) => s.name === 'Restore node_modules')).toBeDefined();
    const deltaRestore = deltaSteps.find((s) => s.name === 'Restore base authority surface');
    const deltaSave = deltaSteps.find((s) => s.name === 'Save base authority surface');
    expect(String(deltaRestore?.with?.key ?? '')).toContain('phantom-authority-surface-v3-');
    expect(String(deltaRestore?.with?.key ?? '')).toContain('steps.surface_inputs.outputs.base_hash');
    expect(String(deltaSave?.with?.key ?? '')).toBe(String(deltaRestore?.with?.key ?? ''));
    const buildStep = deltaSteps.find((s) => s.name === 'Build head and base, then post the surface delta');
    expect(buildStep?.run).toContain('tsgo -p tsconfig.json --declaration false --sourceMap false --incremental false');
    expect(buildStep?.run).toContain('node scripts/authority-surface-delta.mjs "$RUNNER_TEMP/base-surface.json" "$RUNNER_TEMP/head-surface.json"');
    for (const step of deltaSteps.filter((s) => s.uses)) {
      expect(step.uses).toMatch(/@[0-9a-f]{40}\b/);
    }
    // Auxiliary workflows reuse dist/node_modules caches and avoid duplicated builds.
    const installSmokeWf = parse(readFileSync(resolve(repoRoot, '.github/workflows/install-smoke.yml'), 'utf8')) as { jobs: Record<string, { steps: Step[] }> };
    const linuxInstallSmokeRuns = installSmokeWf.jobs['install-smoke-linux']!.steps.map((s) => String(s.run ?? ''));
    expect(linuxInstallSmokeRuns.some((r) => r.includes('bash install.sh'))).toBe(true);
    expect(linuxInstallSmokeRuns.some((r) => r.includes('npm run build'))).toBe(false);
    expect(installSmokeWf.jobs['install-smoke-windows']!.steps.some((s) => String(s.with?.key ?? '').includes('phantom-dist-v3-'))).toBe(true);
    const companionWf = parse(readFileSync(resolve(repoRoot, '.github/workflows/companion-smoke.yml'), 'utf8')) as { jobs: Record<string, { steps: Step[] }> };
    expect(companionWf.jobs.published!.steps.some((s) => String(s.with?.key ?? '').includes('phantom-node-modules-v1-'))).toBe(true);
    expect(companionWf.jobs.published!.steps.some((s) => String(s.with?.key ?? '').includes('phantom-dist-v3-'))).toBe(true);
    const perfWf = parse(readFileSync(resolve(repoRoot, '.github/workflows/perf-budget.yml'), 'utf8')) as { jobs: Record<string, { steps: Step[] }> };
    expect(perfWf.jobs['perf-budget']!.steps.some((s) => String(s.with?.key ?? '').includes('phantom-dist-v3-'))).toBe(true);
    const docsRefWf = parse(readFileSync(resolve(repoRoot, '.github/workflows/docs-reference.yml'), 'utf8')) as { on: { push?: { paths?: string[] }; schedule?: unknown[] } };
    expect(docsRefWf.on.push?.paths).toEqual(expect.arrayContaining(['src/**', 'schema/**', 'docs/**', 'scripts/**']));
    expect(docsRefWf.on.schedule).toHaveLength(1);
  });

  it('package.json engines field declares the supported Node floor', () => {
    // Keep npm metadata aligned with install.sh, CI, and release workflows.
    expect(pkg.engines?.node).toBe('>=22.15.0');
  });
});


describe('complete Mac job runtime envelope', () => {
  it('bounds the macOS-specific partitions at 45 minutes without changing test bounds or isolated jobs', () => {
    expect(workflowJob('mac-general')).toMatch(/timeout-minutes: 45/);
    expect(workflowJob('linux-general')).toMatch(/timeout-minutes: 30/);
    expect(workflowJob('mac-general')).toContain("ASHLR_TEST_CI_TIMEOUT_MS: '5400000'");
    expect(workflowJob('mac-general')).toContain("ASHLR_VITEST_TEST_TIMEOUT_MS: '5000'");
    expect(workflowJob('mac-general')).toContain('shard: [1, 2, 3, 4]');
    expect(workflowJob('mac-isolated-shards')).toContain('timeout-minutes: 30');
  });
});


describe('combined Ubuntu authority runtime envelope', () => {
  it('budgets the complete web and bounded backend producer without widening other roles', () => {
    const workflow = parse(ciYml);
    expect(workflow.jobs.ci['timeout-minutes']).toBe("${{ matrix.label == 'ubuntu, authority 1/3' && 60 || matrix.os == 'ubuntu-latest' && 40 || 25 }}");
    // The other Ubuntu authority shards' outer limit covers the thirty-minute
    // wrapper plus the build/lint preamble; Windows portability stays at 25.
    const ubuntu = workflow.jobs.ci.strategy.matrix.include.filter((row: { os: string }) => row.os === 'ubuntu-latest');
    expect(ubuntu.map((row: { label: string }) => row.label)).toEqual(['ubuntu, authority 1/3', 'ubuntu, authority 2/3', 'ubuntu, authority 3/3']);
    const outer = Number(/'ubuntu-latest' && (\d+) \|\|/.exec(workflow.jobs.ci['timeout-minutes'])?.[1]);
    const wrapper = Number(/const DEFAULT_HARD_TIMEOUT_MS = (\d+) \* 60_000;/.exec(readFileSync(resolve(repoRoot, 'scripts/test-ci.mjs'), 'utf8'))?.[1]);
    // Six minutes is the measured 3/3 preamble (checkout, build, typecheck, lint, docs).
    expect(outer).toBeGreaterThanOrEqual(wrapper + 6);
    expect(workflow.jobs.ci.strategy['fail-fast']).toBe(false);
    expect(workflowJob('ci')).toContain('node .github/scripts/ci-qualification-lane.mjs web');
    expect(workflowJob('ci')).toContain('npm run test:ci -- ${{ matrix.test_args }}');
    expect(readFileSync(resolve(repoRoot, 'scripts/test-ci.mjs'), 'utf8')).toContain('const DEFAULT_HARD_TIMEOUT_MS = 30 * 60_000;');
    expect(workflowJob('mac-isolated-shards')).toContain('timeout-minutes: 30');
  });
});

describe('full Mac runner capacity shared across workflow runs', () => {
  type ReservedJob = {
    concurrency: { group: string; queue?: string; 'cancel-in-progress': boolean };
    strategy: { 'max-parallel': number; 'fail-fast': boolean; matrix: { shard: number[] } };
  };
  const reservationJobs = () => (parse(ciYml) as { jobs: Record<string, ReservedJob> }).jobs;
  const checkReservation = (jobs: Record<string, ReservedJob>) => {
    const general = jobs['mac-general']!;
    // Four parallel partitions (MAS-31): the public repo's macOS runners are free,
    // and up to 9 macOS jobs ran at once across recent full runs.
    expect(general.strategy['max-parallel']).toBe(4);
    expect(general.strategy['fail-fast']).toBe(false);
    expect(general.strategy.matrix.shard).toEqual([1, 2, 3, 4]);
    const groups: Record<string, string> = {
      'mac-general': 'ci-full-mac-general-${{ matrix.shard }}',
      'mac-isolated-shards': "ci-full-mac-isolated-${{ matrix.shard }}",
      'ci-shared-macos': 'ci-full-mac-shared-and-broker',
      'native-macos-broker-foundation': 'ci-full-mac-shared-and-broker',
    };
    for (const [name, group] of Object.entries(groups)) {
      expect(jobs[name]!.concurrency).toEqual({ group, queue: 'max', 'cancel-in-progress': false });
      expect(group).not.toMatch(/run_id|github\.ref/);
    }
    const generalPools = general.strategy.matrix.shard.map(shard => `general-${shard}`);
    // The isolated lane runs as two shards, each in its own FIFO pool.
    expect(jobs['mac-isolated']!.concurrency).toBeUndefined();
    expect(new Set([...generalPools, 'ci-full-mac-isolated-1', 'ci-full-mac-isolated-2', groups['ci-shared-macos'], groups['native-macos-broker-foundation']]).size).toBe(7);
  };
  it('keeps all four shards and every existing body in seven bounded FIFO pools', () => {
    checkReservation(reservationJobs());
  });
  it.each(['missing queue', 'single pending', 'cancel pending', 'per-run group', 'fifth pool', 'missing shard', 'duplicate shard', 'two parallel'])(
    'refuses capacity drift: %s', mutation => {
      const jobs = reservationJobs();
      if (mutation === 'missing queue') delete jobs['mac-general']!.concurrency.queue;
      if (mutation === 'single pending') jobs['mac-isolated-shards']!.concurrency.queue = 'single';
      if (mutation === 'cancel pending') jobs['mac-isolated-shards']!.concurrency['cancel-in-progress'] = true;
      if (mutation === 'per-run group') jobs['mac-general']!.concurrency.group += '-${{ github.run_id }}';
      if (mutation === 'fifth pool') jobs['native-macos-broker-foundation']!.concurrency.group += '-separate';
      if (mutation === 'missing shard') jobs['mac-general']!.strategy.matrix.shard.pop();
      if (mutation === 'duplicate shard') jobs['mac-general']!.strategy.matrix.shard[3] = 3;
      if (mutation === 'two parallel') jobs['mac-general']!.strategy['max-parallel'] = 2;
      expect(() => checkReservation(jobs)).toThrow();
    },
  );
});
