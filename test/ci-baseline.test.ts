import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { CloudGh } from '../src/core/cloud/pr-actions.js';
import { analyzeCiBaseline, applyBaselineUpdates, enqueueBaselineFixes, parseBaselineFailures } from '../src/core/fleet/ci-baseline.js';
import { cmdCiBaseline } from '../src/cli/ci-baseline.js';

const fixture = (name: string) => readFileSync(new URL(`./fixtures/ci-baseline/${name}.log`, import.meta.url), 'utf8');
const master = 'a'.repeat(40), head = 'b'.repeat(40), merged = 'c'.repeat(40), secondHead = 'd'.repeat(40);
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true })));

function github(options: { count?: number; sameHead?: boolean; touched?: string; pass?: boolean; stale?: boolean; unknown?: boolean; unreadable?: boolean; imports?: string; merged?: boolean; web?: boolean; suite?: boolean; tsc?: boolean; tap?: boolean; docs?: boolean; generated?: boolean; digest?: boolean; version?: boolean; perf?: boolean; audit?: boolean; auditOsv?: boolean; pack?: boolean; trust?: boolean | 'broker' | 'fmt' | 'test'; trustGate?: boolean; script?: boolean; fastSelect?: boolean; fastRun?: boolean; osPaths?: boolean; docsMd?: boolean; opsWorkflows?: boolean; install?: boolean; installSmoke?: boolean; membench?: boolean; lint?: boolean; lintTestFile?: boolean; realio?: boolean; verse?: boolean; flaky?: boolean; gate?: boolean; gateEvidence?: 'fail' | 'pass'; bound?: boolean; boundHead?: string; checkoutRef?: 'self' | 'other' | 'branch' | 'mixed' | 'twice' | 'envonly' | 'unpinned'; filePass?: boolean; firstPaint?: boolean; firstPaintGate?: boolean; runner?: boolean; qualification?: boolean; rust?: boolean | 'broker' | 'fmt' | 'test'; build?: boolean; buildHelper?: boolean; smoke?: boolean; unittest?: boolean; poolBridge?: boolean; recover?: boolean; preflight?: boolean; masterFixture?: string; tree?: { path: string; type?: string; mode?: string }[]; treeError?: boolean; treeTruncated?: boolean; contents?: Record<string, string>; contentsMiss?: 'error'; contentsError?: string[]; masterJobConclusion?: string; prJobConclusion?: string; extraMasterJob?: string; extraPrJob?: string; osGate?: boolean; runConclusion?: string; masterRunConclusion?: string; masterEvent?: string; prEvent?: string; noJobs?: boolean } = {}) {
  const calls: string[][] = [];
  const gh: CloudGh = async args => {
    calls.push(args);
    const endpoint = args[1] ?? '';
    const secondPr = endpoint.includes('branch=second-feature') || endpoint.includes('/runs/102/') || /\/jobs\/1(?:20|21|40)\//.test(endpoint);
    const prHead = secondPr && !options.sameHead ? secondHead : head;
    let value: unknown;
    const success = (stdout: string) => ({ ok: true, stdout, stderr: '' });
    if (args.includes('PUT')) return success('{}');
    if (args[0] === 'pr') {
      if (args.includes('merged')) value = options.merged ? [{ body: args[args.indexOf('--search') + 1], mergeCommit: { oid: merged } }] : [];
      else value = Array.from({ length: options.count ?? 2 }, (_, i) => ({ number: i + 1, headRefOid: i === 0 || options.sameHead ? head : secondHead, headRefName: i === 0 ? 'feature' : 'second-feature', files: [{ path: options.touched ?? 'docs/README.md' }] }));
    } else if (endpoint.includes('/branches/')) value = { commit: { sha: master } };
    else if (endpoint.includes('/compare/')) value = { status: 'ahead' };
    else if (endpoint.includes('/git/trees/')) {
      if (options.treeError) return { ok: false, stdout: '', stderr: 'HTTP 500: Internal Server Error' };
      value = { tree: options.tree ?? [], truncated: options.treeTruncated === true };
    }
    else if (endpoint.includes('/contents/')) {
      const path = endpoint.split('/contents/')[1]!.split('?')[0]!;
      if (path === '') {
        // Root listing for harness-config discovery: immediate children of the
        // fixture repo, files at depth 0 and directories for deeper paths.
        const roots = new Map<string, 'file' | 'dir'>();
        for (const p of Object.keys(options.contents ?? {})) {
          const seg = p.split('/')[0]!;
          roots.set(seg, p.includes('/') ? 'dir' : 'file');
        }
        value = [...roots.entries()].map(([name, type]) => ({ name, path: name, type }));
      } else if (options.contentsError?.includes(path)) {
        return { ok: false, stdout: '', stderr: 'HTTP 500: Internal Server Error' };
      } else if (options.contents) {
        const source = options.contents[path];
        if (source === undefined) {
          if (options.contentsMiss === 'error') return { ok: false, stdout: '', stderr: 'HTTP 500: Internal Server Error' };
          return { ok: false, stdout: '', stderr: 'HTTP 404: Not Found' };
        }
        value = { encoding: 'base64', content: Buffer.from(source).toString('base64') };
      } else {
        value = { encoding: 'base64', content: Buffer.from(options.imports ?? "import { it } from 'vitest';").toString('base64') };
      }
    }
    else if (endpoint.includes('/jobs/') && endpoint.endsWith('/logs')) {
      if (options.unreadable) return { ok: false, stdout: '', stderr: '403' };
      if (endpoint.includes('/jobs/11/') || endpoint.includes('/jobs/21/') || endpoint.includes('/jobs/121/')) {
        // Merge Gate style aggregator: no checkout step, so no marker line.
        const gatePass = endpoint.includes('/jobs/11/') && options.pass;
        const gateLog = options.gateEvidence === 'fail' ? fixture('shared') : options.gateEvidence === 'pass' ? fixture('pass') : gatePass
          ? '##[group]Run node <<\'NODE\'\nMerge Gate passed: fast full CI\n##[endgroup]\n'
          : '##[group]Run node <<\'NODE\'\nError: Secret scan (diff) concluded failure\n##[error]Process completed with exit code 1.\n';
        return success(gateLog);
      }
      if (endpoint.includes('/jobs/31/') || endpoint.includes('/jobs/41/') || endpoint.includes('/jobs/141/')) {
        // Per-OS gate jobs check out unpinned and only re-aggregate needs.
        // On pull_request the checkout resolves to the merge commit.
        const failed = !endpoint.includes('/jobs/31/');
        return success([
          '##[group]Run actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1',
          'with:',
          '  fetch-depth: 1',
          '  persist-credentials: false',
          '##[endgroup]',
          '##[group]Determining the checkout info',
          '##[endgroup]',
          '[command]/usr/bin/git log -1 --format=%H',
          'e'.repeat(40),
          '##[group]Run node .github/scripts/ci-os-gate.mjs',
          'node .github/scripts/ci-os-gate.mjs',
          'shell: /usr/bin/bash -e {0}',
          'env:',
          '  GATE_NEEDS: {"fast-gate":{"result":"failure","outputs":{}}}',
          '##[endgroup]',
          failed ? 'fast-gate concluded failure' : 'OS gate passed: fast-gate=skipped, install-smoke-linux=skipped',
          ...(failed ? ['##[error]Process completed with exit code 1.'] : []),
          'Post job cleanup.',
        ].join('\n'));
      }
      const isMaster = endpoint.includes('/jobs/10/') || endpoint.includes('/jobs/30/');
      const name = options.unknown && !isMaster ? 'unknown' : isMaster && options.masterFixture !== undefined ? options.masterFixture : isMaster && options.pass ? (options.filePass ? 'pass-file' : options.web ? 'web-pass' : 'pass') : options.suite ? 'suite-shared' : options.tsc ? 'tsc-shared' : options.tap ? 'tap-shared' : options.docs ? 'docs-shared' : options.generated ? 'generated-shared' : options.digest ? 'digest-shared' : options.version ? 'version-shared' : options.perf ? 'perf-shared' : options.audit ? 'audit-shared' : options.auditOsv ? 'audit-osv' : options.pack ? 'pack-shared' : options.trust ? 'trust-shared' : options.trustGate ? 'trust-gate-shared' : options.fastSelect ? 'script-fast-select' : options.fastRun ? 'script-fast-run' : options.osPaths ? 'script-os-paths' : options.docsMd ? 'docs-md-shared' : options.opsWorkflows ? 'ops-workflows' : options.install ? 'install-shared' : options.installSmoke ? 'install-smoke-shared' : options.script ? 'script-shared' : options.membench ? 'membench-shared' : options.lint ? 'lint-shared' : options.lintTestFile ? 'lint-test-file' : options.realio ? 'realio-shared' : options.verse ? 'verse-shared' : options.flaky ? 'flaky-shared' : options.firstPaint ? 'firstpaint-shared' : options.firstPaintGate ? 'firstpaint-gate' : options.runner ? 'runner-shared' : options.qualification ? 'qualification-lane-shared' : options.rust === true ? 'rust-shared' : typeof options.rust === 'string' ? `rust-${options.rust}` : options.buildHelper ? 'build-helper-shared' : options.build ? 'build-shared' : options.smoke ? 'companion-smoke' : options.unittest ? 'unittest-shared' : options.poolBridge ? 'pool-bridge-shared' : options.recover ? 'unrelated-recover' : options.preflight ? 'preflight-reds' : options.web ? 'web-shared' : 'shared';
      const sha = isMaster ? master : prHead;
      let prefix: string;
      if (options.checkoutRef !== undefined) {
        // Unbound gate jobs (secret-shape, quick, clean-tree, fast-gate,
        // dependency-audit, ...) never run ci-source-binding.mjs; the only
        // head proof their logs carry is the runner's `with: ref:` echo of
        // the checkout step's resolved input.
        const echo = (ref: string) => `##[group]Run actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1\nwith:\n  ref: ${ref}\n  fetch-depth: 0\n  persist-credentials: false\n##[endgroup]\n`;
        const other = 'f'.repeat(40);
        prefix = options.checkoutRef === 'self' ? echo(sha)
          : options.checkoutRef === 'other' ? echo(other)
          : options.checkoutRef === 'branch' ? echo('master')
          : options.checkoutRef === 'mixed' ? echo(sha) + echo(other)
          : options.checkoutRef === 'twice' ? echo(sha) + echo(sha)
          : options.checkoutRef === 'unpinned'
            ? `##[group]Run actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1\nwith:\n  fetch-depth: 0\n  persist-credentials: false\n##[endgroup]\n`
          : `##[group]Run actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1\nwith:\n  fetch-depth: 0\n  persist-credentials: false\nenv:\n  ref: ${sha}\n##[endgroup]\n`;
      } else {
        prefix = options.bound
          ? `Bound candidate ${options.boundHead ?? sha} to event tree ${'e'.repeat(40)}\n`
          : `/usr/bin/git log -1 --format=%H\n${sha}\n`;
      }
      const log = fixture(name);
      if (options.checkoutRef === undefined && log.startsWith('##[group]Run actions/checkout@')) {
        // The synthetic proof belongs after the fixture's initial checkout.
        const afterCheckout = log.indexOf('\n##[endgroup]\n') + '\n##[endgroup]\n'.length;
        return success(log.slice(0, afterCheckout) + prefix + log.slice(afterCheckout));
      }
      return success(prefix + log);
    } else if (endpoint.includes('/jobs?')) {
      const isMaster = endpoint.includes('/runs/1/');
      const conclusion = isMaster && options.pass ? 'success' : 'failure';
      const head_sha = isMaster ? master : prHead;
      if (options.noJobs) {
        value = { total_count: 0, jobs: [] };
      } else {
        const jobs: { id: number; name?: string; conclusion: string; head_sha: string }[] = [{ id: isMaster ? 10 : secondPr ? 120 : 20, conclusion: (isMaster ? options.masterJobConclusion : options.prJobConclusion) ?? conclusion, head_sha }];
        if (options.gate) jobs.push({ id: isMaster ? 11 : secondPr ? 121 : 21, name: 'Merge Gate', conclusion: (isMaster ? options.masterJobConclusion : options.prJobConclusion) ?? conclusion, head_sha });
        if (options.osGate) jobs.push({ id: isMaster ? 31 : secondPr ? 141 : 41, name: 'Gate (linux)', conclusion: isMaster ? 'success' : (options.prJobConclusion ?? 'failure'), head_sha });
        if (isMaster && options.extraMasterJob) jobs.push({ id: 30, conclusion: options.extraMasterJob, head_sha });
        if (!isMaster && options.extraPrJob) jobs.push({ id: secondPr ? 140 : 40, conclusion: options.extraPrJob, head_sha });
        value = { total_count: jobs.length, jobs };
      }
    } else if (endpoint.includes('/actions/runs?')) {
      const isMaster = endpoint.includes(master);
      const conclusion = (isMaster ? options.masterRunConclusion : undefined) ?? options.runConclusion;
      const run: Record<string, unknown> = { id: isMaster ? 1 : secondPr ? 102 : 2, workflow_id: 1, status: 'completed', head_sha: isMaster ? master : options.stale ? master : prHead, ...(conclusion !== undefined ? { conclusion } : {}) };
      const event = isMaster ? options.masterEvent : options.prEvent;
      if (event !== undefined) run['event'] = event;
      value = { total_count: 1, workflow_runs: [run] };
    } else throw new Error(`unexpected call ${args.join(' ')}`);
    return success(JSON.stringify(value));
  };
  return { gh, calls };
}

describe('CI baseline evidence', () => {
  it.each(['  ref: master\n', ''])(
    'withholds freshness for a sibling checkout without head proof (%j)',
    async ref => {
      const { gh } = github({ count: 1, extraPrJob: 'failure' });
      const report = await analyzeCiBaseline('owner/repo', async args => {
        if (!args[1]?.endsWith('/jobs/40/logs')) return gh(args);
        return {
          ok: true,
          stdout: `##[group]Run actions/checkout@v4\nwith:\n${ref}##[endgroup]\n##[error]Checkout failed\n`,
          stderr: '',
        };
      });
      expect(report.freshness).toMatchObject([
        { state: 'unknown', reason: 'unreadable-log-or-unverified-checkout' },
      ]);
      // PR evidence is withheld, but the verified master failure still
      // groups as master-observed baseline evidence with no PR victims.
      expect(report.groups).toMatchObject([{
        testId: 'test/example.test.ts > owner status > reports delivery',
        classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail',
        prs: [], runs: [], unaffectedPrs: [],
      }]);
    },
  );

  it('queues a baseline fix when current master reproduces an unaffected singleton', async () => {
    const report = await analyzeCiBaseline('owner/repo', github({ count: 1, flaky: true, extraMasterJob: 'cancelled' }).gh);
    expect(report.master.known).toBe(false);
    expect(report.groups).toHaveLength(1);
    expect(report.groups[0]).toMatchObject({
      testId: 'test/example.test.ts > owner status reports delivery',
      classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', unaffectedPrs: [1],
    });
    expect(report.groups[0]?.brief).toContain('Blocked PRs: 1.');
    expect(report.updates).toEqual([expect.objectContaining({ pr: 1, ready: false })]);
  });
  it('requires independence before using a matching master failure to queue a fix', async () => {
    const report = await analyzeCiBaseline('owner/repo', github({ count: 1, imports: "import helper from '#helper';" }).gh);
    expect(report.groups[0]).toMatchObject({
      classification: 'unknown', action: 'unknown', master: 'fail', unaffectedPrs: [],
    });
    expect(report.updates).toEqual([]);
  });

  it('uses master job verdicts to distinguish recovered output from a standing failure', async () => {
    const endpoint = 'repos/owner/repo/actions/jobs/10/logs';
    for (const conclusion of ['success', 'failure']) {
      const { gh } = github({ count: 1, pass: true, masterJobConclusion: conclusion });
      const report = await analyzeCiBaseline('owner/repo', async args => {
        const result = await gh(args);
        if (args[1] !== endpoint) return result;
        return { ...result, stdout: `/usr/bin/git log -1 --format=%H\n${master}\n${fixture('shared')}\n${fixture('pass')}` };
      });
      expect(report.groups).toHaveLength(1);
      expect(report.groups[0]).toMatchObject(conclusion === 'success'
        ? { master: 'pass', classification: 'probable-flake', action: 'rerun-failed' }
        : { master: 'fail', classification: 'unknown', action: 'unknown' });
    }
  });
  it.each([false, true])('uses only master-branch runs at the master SHA (master run present: %s)', async includeMaster => {
    const { gh, calls } = github({ count: 1, pass: true });
    const report = await analyzeCiBaseline('owner/repo', async args => {
      const result = await gh(args);
      if (!args[1]?.includes(`/actions/runs?head_sha=${master}`)) return result;
      expect(args[1]).toContain('&branch=master&');
      const { workflow_runs: [masterRun] } = JSON.parse(result.stdout);
      const otherRun = { ...masterRun, id: includeMaster ? 99 : masterRun.id, head_branch: 'feature' };
      const workflow_runs = includeMaster ? [otherRun, masterRun] : [otherRun];
      return { ...result, stdout: JSON.stringify({ total_count: workflow_runs.length, workflow_runs }) };
    });
    expect(report.master.known).toBe(includeMaster);
    expect(report.groups[0]).toMatchObject({
      classification: includeMaster ? 'probable-flake' : 'unknown',
      master: includeMaster ? 'pass' : 'unknown',
    });
    expect(calls.some(([, endpoint]) => endpoint?.includes('/runs/99/jobs?'))).toBe(false);
    expect(calls.some(([, endpoint]) => endpoint?.includes('/runs/1/jobs?'))).toBe(includeMaster);
  });
  it.each([true, false])('uses only master branch runs at the master SHA (master run present: %s)', async includeMaster => {
    const { gh, calls } = github({ count: 1, pass: true });
    const report = await analyzeCiBaseline('owner/repo', async args => {
      const endpoint = args[1] ?? '';
      const response = await gh(args);
      if (!endpoint.includes('/actions/runs?head_sha=')) return response;
      const { workflow_runs: [masterRun] } = JSON.parse(response.stdout);
      const workflow_runs = [
        { ...masterRun, id: 99, head_branch: 'feature' },
        ...(includeMaster ? [masterRun] : []),
      ];
      return { ...response, stdout: JSON.stringify({ workflow_runs, total_count: workflow_runs.length }) };
    });

    expect(calls).toContainEqual(['api', `repos/owner/repo/actions/runs?head_sha=${master}&branch=master&per_page=100`]);
    expect(calls.some(args => args[1]?.includes('/runs/99/jobs'))).toBe(false);
    expect(report.master.known).toBe(includeMaster);
    expect(report.groups[0]).toMatchObject({
      master: includeMaster ? 'pass' : 'unknown',
      classification: includeMaster ? 'probable-flake' : 'unknown',
    });
  });
  it('groups independent failures and keeps analysis read-only', async () => {
    const { gh, calls } = github();
    const report = await analyzeCiBaseline('owner/repo', gh);
    expect(report.groups[0]).toMatchObject({ classification: 'shared-baseline', action: 'queue-master-fix', prs: [1, 2], master: 'fail' });
    expect(report.freshness.map(p => [p.state, p.head])).toEqual([['fresh', head], ['fresh', secondHead]]);
    expect(calls.some(c => c.includes('PUT'))).toBe(false);
    expect(report.updates.every(u => !u.ready)).toBe(true);
  });
  it('withholds shared-baseline attribution when two PRs reference the same failed head', async () => {
    const report = await analyzeCiBaseline('owner/repo', github({ sameHead: true, pass: true }).gh);
    expect(report.freshness.map(pr => pr.state)).toEqual(['fresh', 'fresh']);
    expect(report.groups[0]).toMatchObject({
      prs: [1, 2],
      unaffectedPrs: [1, 2],
      runs: [{ pr: 2, head, runId: 2 }],
      classification: 'unknown',
      action: 'unknown',
      master: 'pass',
    });
    expect(report.updates).toEqual([]);
  });

  it('requires distinct unaffected heads to propose a shared-baseline fix', async () => {
    const report = await analyzeCiBaseline('owner/repo', github({ sameHead: true }).gh);
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    expect(report.groups[0]).toMatchObject({
      classification: 'unknown', action: 'unknown', unaffectedPrs: [1, 2],
      runs: [{ head, runId: 2 }, { head, runId: 3 }],
    });
    expect(report.updates).toEqual([]);
  });

  it('does not count two PRs on the same head as independent failures', async () => {
    const report = await analyzeCiBaseline('owner/repo', github({ sharedHead: true, pass: true }).gh);
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    expect(report.groups).toEqual([expect.objectContaining({
      classification: 'unknown', action: 'unknown', prs: [1, 2], unaffectedPrs: [1, 2], master: 'pass',
    })]);
    expect(report.updates).toEqual([]);
  });

  it('withholds a master fix when multiple unaffected PRs share one workflow run', async () => {
    const { gh } = github({ sharedRun: true, pass: true });
    const report = await analyzeCiBaseline('owner/repo', gh);
    expect(report.freshness.map(pr => pr.state)).toEqual(['fresh', 'fresh']);
    expect(report.groups).toHaveLength(1);
    expect(report.groups[0]).toMatchObject({
      unaffectedPrs: [1, 2],
      classification: 'unknown',
      action: 'unknown',
      master: 'pass',
    });
    expect(report.updates).toEqual([]);
  });

  it('keeps same-head PR failures from establishing a shared baseline', async () => {
    const report = await analyzeCiBaseline('owner/repo', github({ sameHead: true, pass: true }).gh);
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    expect(report.groups).toMatchObject([{
      classification: 'unknown', action: 'unknown', prs: [1, 2], unaffectedPrs: [1, 2],
      master: 'pass',
    }]);
    expect(report.updates).toEqual([]);
  });

  it('does not corroborate a baseline with two PRs at the same head when master passes', async () => {
    const report = await analyzeCiBaseline('owner/repo', github({ sameHead: true, pass: true }).gh);
    expect(report.freshness.map(pr => pr.state)).toEqual(['fresh', 'fresh']);
    expect(report.groups[0]).toMatchObject({
      classification: 'unknown',
      action: 'unknown',
      prs: [1, 2],
      unaffectedPrs: [1, 2],
      runs: [{ pr: 1, head, runId: 2 }, { pr: 2, head, runId: 102 }],
    });
    expect(report.updates).toEqual([]);
  });
  it('identifies PR changes to a test or its imports', async () => {
    for (const touched of ['test/example.test.ts', 'package.json']) {
      const report = await analyzeCiBaseline('owner/repo', github({ touched }).gh);
      expect(report.groups[0]?.action).toBe('pr-caused');
    }
    const imported = await analyzeCiBaseline('owner/repo', github({ count: 1, touched: 'test/helper.ts', imports: "import './helper.js';" }).gh);
    expect(imported.groups[0]?.action).toBe('pr-caused');
  });
  it('requires an explicit same-test master pass for a singleton flake', async () => {
    const pass = await analyzeCiBaseline('owner/repo', github({ count: 1, pass: true }).gh);
    expect(pass.groups[0]?.action).toBe('rerun-failed');
    expect(pass.groups[0]?.runs).toEqual([{ pr: 1, head, runId: 2 }]);
    // A failed master job that reports the same test corroborates the
    // singleton: one unaffected head plus that failed job is shared-baseline.
    const fail = await analyzeCiBaseline('owner/repo', github({ count: 1 }).gh);
    expect(fail.groups[0]).toMatchObject({ classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', unaffectedPrs: [1] });
    // A non-failure conclusion does not corroborate, even when the log parses.
    const cancelled = await analyzeCiBaseline('owner/repo', github({ count: 1, masterJobConclusion: 'cancelled' }).gh);
    expect(cancelled.groups[0]?.action).toBe('unknown');
  });
  it('uses a matching master failure to corroborate one unaffected PR', async () => {
    const report = await analyzeCiBaseline('owner/repo', github({ count: 1 }).gh);
    expect(report.groups[0]).toMatchObject({
      classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', unaffectedPrs: [1],
    });
    expect(report.updates).toMatchObject([{ pr: 1, ready: false }]);

    const { gh } = github({ count: 1, contents: {}, contentsError: ['test/example.test.ts'] });
    const unresolved = await analyzeCiBaseline('owner/repo', gh);
    expect(unresolved.groups[0]).toMatchObject({ action: 'unknown', master: 'fail', unaffectedPrs: [] });
    expect(unresolved.updates).toEqual([]);
  });
  it.each(['timed_out', 'neutral', 'success'])('requires a failed master job to corroborate a singleton when the job concluded %s', async masterJobConclusion => {
    const report = await analyzeCiBaseline('owner/repo', github({ count: 1, masterJobConclusion }).gh);
    expect(report.groups[0]).toMatchObject({ action: 'unknown', unaffectedPrs: [1] });
    expect(report.updates).toEqual([]);
  });


  it('uses a matching failed master job to corroborate one unaffected PR head', async () => {
    const report = await analyzeCiBaseline('owner/repo', github({ count: 1, flaky: true }).gh);
    expect(report.groups[0]).toMatchObject({
      classification: 'shared-baseline',
      action: 'queue-master-fix',
      master: 'fail',
      unaffectedPrs: [1],
    });
    expect(report.updates).toMatchObject([{ pr: 1, ready: false }]);
  });
  it('requires a failed master job conclusion for singleton corroboration', async () => {
    const report = await analyzeCiBaseline('owner/repo', github({ count: 1, masterJobConclusion: 'timed_out' }).gh);
    expect(report.groups[0]).toMatchObject({ classification: 'unknown', action: 'unknown' });
    expect(report.updates).toEqual([]);
  });


  it('corroborates a single unaffected PR with the same verified failure on master', async () => {
    const report = await analyzeCiBaseline('owner/repo', github({ count: 1, flaky: true, extraMasterJob: 'cancelled' }).gh);
    expect(report.groups[0]).toMatchObject({
      classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', unaffectedPrs: [1],
    });
    expect(report.master.known).toBe(false);
    expect(report.groups[0]?.brief).toContain('Blocked PRs: 1.');
    expect(report.updates).toMatchObject([{ pr: 1, ready: false }]);
  });
  it('requires a failed master job and an unaffected PR for master corroboration', async () => {
    const incomplete = await analyzeCiBaseline('owner/repo', github({ count: 1, masterJobConclusion: 'timed_out' }).gh);
    expect(incomplete.groups[0]).toMatchObject({ action: 'unknown', master: 'fail' });
    const affected = await analyzeCiBaseline('owner/repo', github({ count: 1, touched: 'test/example.test.ts' }).gh);
    expect(affected.groups[0]).toMatchObject({ action: 'pr-caused', master: 'fail' });
  });


  it('queues a master fix when a failing master job corroborates one unaffected PR', async () => {
    const report = await analyzeCiBaseline('owner/repo', github({ count: 1 }).gh);
    expect(report.groups[0]).toMatchObject({
      classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', unaffectedPrs: [1],
    });
    expect(report.updates).toEqual([expect.objectContaining({ pr: 1, ready: false })]);

    const touched = await analyzeCiBaseline('owner/repo', github({ count: 1, touched: 'test/example.test.ts' }).gh);
    expect(touched.groups[0]).toMatchObject({ classification: 'pr-caused', action: 'pr-caused' });

    for (const masterJobConclusion of ['success', 'cancelled', 'neutral']) {
      const unconfirmed = await analyzeCiBaseline('owner/repo', github({ count: 1, masterJobConclusion }).gh);
      expect(unconfirmed.groups[0]).toMatchObject({ classification: 'unknown', action: 'unknown' });
    }
  });

  it('corroborates an unaffected singleton with a failed job on current master', async () => {
    const report = await analyzeCiBaseline('owner/repo', github({
      count: 1, runConclusion: 'failure', masterRunConclusion: 'timed_out',
    }).gh);
    expect(report.master.known).toBe(false);
    expect(report.groups[0]).toMatchObject({
      classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', unaffectedPrs: [1],
    });
    expect(report.updates).toMatchObject([{ pr: 1, ready: false }]);
  });
  it.each(['success', 'timed_out'])('does not corroborate a singleton from matching output in a %s master job', async conclusion => {
    const report = await analyzeCiBaseline('owner/repo', github({
      count: 1, masterJobConclusion: conclusion,
    }).gh);
    // A successful job's failure-shaped text is not a standing failure (the
    // final verdict wins). A timed-out job keeps the failure but is not a
    // failed verdict, so it does not corroborate the singleton either.
    const master = conclusion === 'success' ? 'unknown' : 'fail';
    expect(report.groups[0]).toMatchObject({
      classification: 'unknown', action: 'unknown', master, unaffectedPrs: [1],
    });
    expect(report.updates).toEqual([]);
  });
  it('does not corroborate a PR that touched the failing test even when master failed', async () => {
    const report = await analyzeCiBaseline('owner/repo', github({ count: 1, touched: 'test/example.test.ts' }).gh);
    expect(report.groups[0]).toMatchObject({ classification: 'pr-caused', master: 'fail', unaffectedPrs: [] });
    expect(report.updates).toEqual([]);
  });
  it('uses a verified master retry-flake verdict to corroborate one unaffected PR', async () => {
    const report = await analyzeCiBaseline('owner/repo', github({ flaky: true, count: 1 }).gh);
    expect(report.groups[0]).toMatchObject({
      classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', unaffectedPrs: [1],
    });
    expect(report.updates[0]).toMatchObject({ pr: 1, ready: false });
    const touched = await analyzeCiBaseline('owner/repo', github({ flaky: true, count: 1, touched: 'test/example.test.ts' }).gh);
    expect(touched.groups[0]).toMatchObject({ classification: 'pr-caused', unaffectedPrs: [] });
    expect(touched.updates).toEqual([]);
    const neutral = await analyzeCiBaseline('owner/repo', github({ flaky: true, count: 1, masterJobConclusion: 'neutral' }).gh);
    expect(neutral.groups[0]).toMatchObject({ classification: 'unknown', action: 'unknown' });
    expect(neutral.updates).toEqual([]);
  });
  it('uses the final master job verdict when its log includes a failed attempt', async () => {
    const { gh } = github({ count: 1, pass: true });
    const report = await analyzeCiBaseline('owner/repo', async args => {
      const result = await gh(args);
      if (!args[1]?.endsWith('/jobs/10/logs')) return result;
      return { ...result, stdout: `${fixture('shared')}\n${result.stdout}` };
    });
    expect(report.groups).toMatchObject([
      { master: 'pass', classification: 'probable-flake', action: 'rerun-failed' },
    ]);
  });
  it('keeps a newer same-SHA run on another branch out of master evidence', async () => {
    const { gh } = github({ count: 1, pass: true });
    const report = await analyzeCiBaseline('owner/repo', async args => {
      const endpoint = args[1] ?? '';
      if (!endpoint.includes('/actions/runs?')) return gh(args);
      const params = new URLSearchParams(endpoint.split('?')[1]);
      if (params.get('head_sha') !== master || params.get('branch') === 'master') return gh(args);
      const run = { workflow_id: 1, head_sha: master };
      return {
        ok: true,
        stderr: '',
        stdout: JSON.stringify({
          total_count: 2,
          workflow_runs: [
            { ...run, id: 99, head_branch: 'feature', status: 'in_progress' },
            { ...run, id: 1, head_branch: 'master', status: 'completed' },
          ],
        }),
      };
    });
    expect(report.master).toEqual({ head: master, known: true });
    expect(report.groups[0]).toMatchObject({ action: 'rerun-failed', master: 'pass' });
  });
  it('excludes release-automation runs from master check evidence', async () => {
    // release-please/release-prep land on nearly every master tip and their
    // jobs check out unpinned refs, so their logs can never prove the head;
    // counted as evidence they would mark masterKnown false on every tip.
    const { gh, calls } = github({ count: 1, pass: true });
    const report = await analyzeCiBaseline('owner/repo', async args => {
      const endpoint = args[1] ?? '';
      if (!endpoint.includes('/actions/runs?')) return gh(args);
      const params = new URLSearchParams(endpoint.split('?')[1]);
      if (params.get('head_sha') !== master || params.get('branch') !== 'master') return gh(args);
      const base = JSON.parse((await gh(args)).stdout) as { total_count: number; workflow_runs: Record<string, unknown>[] };
      base.total_count += 1;
      base.workflow_runs.push({ id: 50, workflow_id: 77, status: 'completed', conclusion: 'failure', head_sha: master, path: '.github/workflows/release-please.yml' });
      return { ok: true, stdout: JSON.stringify(base), stderr: '' };
    });
    expect(report.master).toEqual({ head: master, known: true });
    expect(report.groups[0]).toMatchObject({ classification: 'probable-flake', action: 'rerun-failed', master: 'pass' });
    // The excluded run never entered evidence collection: no jobs or logs call.
    expect(calls.some(c => (c[1] ?? '').includes('/runs/50/'))).toBe(false);
  });
  it('excludes pr-topology dispatch runs from master check evidence', async () => {
    // pr-topology's workflow_dispatch lands on the default branch but checks
    // out `ref: <default branch>` — a branch name that resolves at step
    // time, never the head SHA — into a trusted-auditor dir, so its logs
    // can only read unverifiable; counted as evidence a same-tip dispatch
    // would mark masterKnown false. It is explicitly non-authoritative
    // shadow telemetry, not a check of the ref's code.
    const { gh, calls } = github({ count: 1, pass: true });
    const report = await analyzeCiBaseline('owner/repo', async args => {
      const endpoint = args[1] ?? '';
      if (!endpoint.includes('/actions/runs?')) return gh(args);
      const params = new URLSearchParams(endpoint.split('?')[1]);
      if (params.get('head_sha') !== master || params.get('branch') !== 'master') return gh(args);
      const base = JSON.parse((await gh(args)).stdout) as { total_count: number; workflow_runs: Record<string, unknown>[] };
      base.total_count += 1;
      base.workflow_runs.push({ id: 50, workflow_id: 77, status: 'completed', conclusion: 'failure', head_sha: master, path: '.github/workflows/pr-topology.yml', event: 'workflow_dispatch' });
      return { ok: true, stdout: JSON.stringify(base), stderr: '' };
    });
    expect(report.master).toEqual({ head: master, known: true });
    expect(report.groups[0]).toMatchObject({ classification: 'probable-flake', action: 'rerun-failed', master: 'pass' });
    // The excluded run never entered evidence collection: no jobs or logs call.
    expect(calls.some(c => (c[1] ?? '').includes('/runs/50/'))).toBe(false);
  });
  it('still counts master runs of workflows outside the automation list', async () => {
    // An unrecognized workflow path fails toward unknown: it is fetched and
    // its unverifiable log keeps masterKnown false rather than being skipped.
    const { gh, calls } = github({ count: 1, pass: true });
    const report = await analyzeCiBaseline('owner/repo', async args => {
      const endpoint = args[1] ?? '';
      if (!endpoint.includes('/actions/runs?')) return gh(args);
      const params = new URLSearchParams(endpoint.split('?')[1]);
      if (params.get('head_sha') !== master || params.get('branch') !== 'master') return gh(args);
      const base = JSON.parse((await gh(args)).stdout) as { total_count: number; workflow_runs: Record<string, unknown>[] };
      base.total_count += 1;
      base.workflow_runs.push({ id: 50, workflow_id: 77, status: 'completed', head_sha: master, path: '.github/workflows/mystery-nightly.yml' });
      return { ok: true, stdout: JSON.stringify(base), stderr: '' };
    });
    expect(report.master.known).toBe(false);
    expect(calls.some(c => (c[1] ?? '').includes('/runs/50/jobs'))).toBe(true);
  });
  it('does not let a successful master job’s failure-shaped output override its pass', async () => {
    const { gh } = github({ count: 1, pass: true });
    const report = await analyzeCiBaseline('owner/repo', async args => {
      const result = await gh(args);
      return args[1]?.endsWith('/jobs/10/logs')
        ? { ...result, stdout: result.stdout + '\n' + fixture('shared') }
        : result;
    });
    expect(report.master.known).toBe(true);
    expect(report.groups[0]).toMatchObject({
      classification: 'probable-flake', action: 'rerun-failed', master: 'pass',
    });
  });
  it('does not infer a master failure from a neutral job', async () => {
    const report = await analyzeCiBaseline('owner/repo', github({ count: 1, masterJobConclusion: 'neutral' }).gh);
    expect(report.master.known).toBe(true);
    expect(report.groups[0]).toMatchObject({
      classification: 'unknown', action: 'unknown', master: 'unknown',
    });
  });
  it.each([
    { count: 1, flaky: false, masterFailure: 'flaky-shared', classification: 'unknown' },
    { count: 1, flaky: true, masterFailure: 'shared', classification: 'unknown' },
    { count: 2, flaky: true, masterFailure: 'shared', classification: 'shared-baseline' },
  ])('withholds master pass evidence across reporter formats ($count PRs, $masterFailure on master)', async ({ count, flaky, masterFailure, classification }) => {
    const { gh } = github({ count, flaky, pass: true, filePass: true, extraMasterJob: 'failure' });
    const report = await analyzeCiBaseline('owner/repo', async args => {
      if (args[1]?.endsWith('/jobs/30/logs')) {
        return { ok: true, stdout: `/usr/bin/git log -1 --format=%H\n${master}\n${fixture(masterFailure)}`, stderr: '' };
      }
      return gh(args);
    });
    expect(report.master.known).toBe(true);
    expect(report.groups).toMatchObject([{ classification, master: 'unknown' }]);
    expect(report.updates.map(update => update.ready)).toEqual(count === 2 ? [false, false] : []);
  });
  it('reads default-reporter file-pass lines as master pass evidence', async () => {
    // The default reporter prints `✓ file (N tests)` for a green module and
    // no per-test pass lines; a green module means every test in it passed.
    const flake = await analyzeCiBaseline('owner/repo', github({ count: 1, pass: true, filePass: true }).gh);
    expect(flake.groups[0]).toMatchObject({ classification: 'probable-flake', action: 'rerun-failed', master: 'pass' });
    const web = await analyzeCiBaseline('owner/repo', github({ count: 1, pass: true, filePass: true, web: true }).gh);
    expect(web.groups[0]).toMatchObject({ classification: 'probable-flake', action: 'rerun-failed', master: 'pass' });
    const suite = await analyzeCiBaseline('owner/repo', github({ suite: true, pass: true, filePass: true, count: 1 }).gh);
    expect(suite.groups[0]).toMatchObject({ classification: 'probable-flake', action: 'rerun-failed', master: 'pass' });
  });
  it.each([
    ['4 tests | 1 skipped', 'pass'],
    ['4 tests | 1 todo', 'pass'],
    ['4 tests | 1 skipped | 1 todo', 'pass'],
    ['4 tests | 2 skipped | 2 todo', 'unknown'],
    ['0 test', 'unknown'],
  ])('limits master pass evidence from a module summary with %s', async (counts, suiteVerdict) => {
    for (const suite of [false, true]) {
      const { gh } = github({ count: 1, pass: true, filePass: true, suite });
      const report = await analyzeCiBaseline('owner/repo', async args => {
        const result = await gh(args);
        return args[1]?.endsWith('/jobs/10/logs')
          ? { ...result, stdout: result.stdout.replace('(4 tests)', `(${counts})`) }
          : result;
      });
      const verdict = suite ? suiteVerdict : 'unknown';
      expect(report.groups[0]).toMatchObject({
        master: verdict,
        action: verdict === 'pass' ? 'rerun-failed' : 'unknown',
      });
    }
  });

  it.each([
    ['4 tests | 1 skipped', 'pass'],
    ['4 tests | 1 todo', 'pass'],
    ['4 tests | 2 skipped | 2 todo', 'unknown'],
    ['0 tests', 'unknown'],
  ])('uses a master summary with %s only for the evidence it contains', async (summary, suiteVerdict) => {
    for (const suite of [false, true]) {
      const { gh } = github({ count: 1, pass: true, filePass: true, suite });
      const report = await analyzeCiBaseline('owner/repo', async args => {
        const result = await gh(args);
        return args[1]?.endsWith('/jobs/10/logs')
          ? { ...result, stdout: result.stdout.replace('(4 tests)', `(${summary})`) }
          : result;
      });
      const verdict = suite ? suiteVerdict : 'unknown';
      expect(report.groups[0]).toMatchObject({
        master: verdict,
        action: verdict === 'pass' ? 'rerun-failed' : 'unknown',
      });
    }
  });

  it.each([
    ['4 tests | 1 skipped', 'pass'],
    ['4 tests | 1 todo', 'pass'],
    ['4 tests | 2 skipped | 2 todo', 'unknown'],
    ['0 tests', 'unknown'],
  ])('uses a module summary with %s only when it proves execution', async (counts, suiteVerdict) => {
    for (const suite of [false, true]) {
      const { gh } = github({ count: 1, pass: true, filePass: true, suite });
      const report = await analyzeCiBaseline('owner/repo', async args => {
        const result = await gh(args);
        if (!args[1]?.endsWith('/jobs/10/logs')) return result;
        return { ...result, stdout: result.stdout.replace('(4 tests)', `(${counts})`) };
      });
      const master = suite ? suiteVerdict : 'unknown';
      expect(report.groups[0]).toMatchObject({ master, action: master === 'pass' ? 'rerun-failed' : 'unknown' });
    }
  });

  it.each(['1 skipped', '1 todo', '1 skipped | 1 todo'])('withholds named-test pass evidence from a module with %s', async (qualifier) => {
    const analyze = (count: number, suite = false) => {
      const { gh } = github({ count, suite, pass: true, filePass: true });
      return analyzeCiBaseline('owner/repo', async args => {
        const result = await gh(args);
        if (args[1]?.endsWith('/jobs/10/logs')) {
          return { ...result, stdout: result.stdout.replace('(4 tests)', `(4 tests | ${qualifier})`) };
        }
        return result;
      });
    };
    const singleton = await analyze(1);
    expect(singleton.master.known).toBe(true);
    expect(singleton.groups[0]).toMatchObject({ classification: 'unknown', action: 'unknown', master: 'unknown' });
    const shared = await analyze(2);
    expect(shared.groups[0]).toMatchObject({ classification: 'shared-baseline', master: 'unknown' });
    expect(shared.updates).toHaveLength(2);
    expect(shared.updates.every(update => !update.ready)).toBe(true);
    const suite = await analyze(1, true);
    expect(suite.groups[0]).toMatchObject({ classification: 'probable-flake', master: 'pass' });
  });

  it.each(['4 tests | 1 skipped', '4 tests | 1 todo', '0 tests'])(
    'withholds named test pass evidence from a module summary with %s',
    async summary => {
      const { gh } = github({ count: 1, pass: true, filePass: true });
      const report = await analyzeCiBaseline('owner/repo', async args => {
        const result = await gh(args);
        if (args[1]?.endsWith('/jobs/10/logs')) {
          return { ...result, stdout: result.stdout.replace('(4 tests)', `(${summary})`) };
        }
        return result;
      });
      expect(report.groups[0]).toMatchObject({ classification: 'unknown', action: 'unknown', master: 'unknown' });
    },
  );

  it.each([
    ['test/example.test.ts', 'unknown', 'unknown'],
    ['test/other.test.ts', 'pass', 'rerun-failed'],
  ])('checks module pass evidence against a master case failure in %s', async (failedFile, masterVerdict, action) => {
    const { gh } = github({ count: 1, pass: true, filePass: true, extraMasterJob: 'failure' });
    const report = await analyzeCiBaseline('owner/repo', async args => {
      const result = await gh(args);
      return args[1]?.endsWith('/jobs/30/logs')
        ? { ...result, stdout: `/usr/bin/git log -1 --format=%H\n${master}\n${fixture('flaky-shared').replace('test/example.test.ts', failedFile)}` }
        : result;
    });
    expect(report.master.known).toBe(true);
    expect(report.groups[0]).toMatchObject({ master: masterVerdict, action });
  });
  it.each(['1 skipped', '1 todo', '1 skipped | 1 todo'])(
    'withholds a named master pass from a module summary with %s',
    async qualifier => {
      const { gh } = github({ pass: true, filePass: true, count: 1 });
      const report = await analyzeCiBaseline('owner/repo', async args => {
        const result = await gh(args);
        return args[1]?.endsWith('/jobs/10/logs')
          ? { ...result, stdout: result.stdout.replace('(4 tests)', `(4 tests | ${qualifier})`) }
          : result;
      });
      expect(report.master.known).toBe(true);
      expect(report.groups[0]).toMatchObject({ classification: 'unknown', action: 'unknown', master: 'unknown' });
    },
  );
  it('accepts a partial module summary for a suite failure', async () => {
    const { gh } = github({ suite: true, pass: true, filePass: true, count: 1 });
    const report = await analyzeCiBaseline('owner/repo', async args => {
      const result = await gh(args);
      return args[1]?.endsWith('/jobs/10/logs')
        ? { ...result, stdout: result.stdout.replace('(4 tests)', '(4 tests | 1 skipped)') }
        : result;
    });
    expect(report.groups[0]).toMatchObject({ classification: 'probable-flake', action: 'rerun-failed', master: 'pass' });
  });
  it.each([
    ['master', 10, master, false],
    ['PR', 20, head, true],
  ] as const)('rejects conflicting explicit checkout receipts on %s', async (_ref, job, revision, masterKnown) => {
    const { gh } = github({ count: 1, pass: true });
    for (const receipt of [
      `/usr/bin/git log -1 --format=%H\n${'f'.repeat(40)}`,
      `Bound candidate ${'f'.repeat(40)} to event tree ${'e'.repeat(40)}`,
      '/usr/bin/git log -1 --format=%H',
    ]) {
      const report = await analyzeCiBaseline('owner/repo', async args => {
        const result = await gh(args);
        return args[1]?.endsWith(`/jobs/${job}/logs`)
          ? { ...result, stdout: `${result.stdout.trimEnd()}\n${receipt}\n` }
          : result;
      });
      expect(report.master.known).toBe(masterKnown);
      expect(report.freshness[0]?.state).toBe(job === 20 ? 'unknown' : 'fresh');
      expect(report.groups.map(group => group.action)).toEqual(job === 20 ? [] : ['unknown']);
    }
    const matching = await analyzeCiBaseline('owner/repo', async args => {
      const result = await gh(args);
      return args[1]?.endsWith(`/jobs/${job}/logs`)
        ? { ...result, stdout: `${result.stdout.trimEnd()}\nBound candidate ${revision} to event tree ${'e'.repeat(40)}\n` }
        : result;
    });
    expect(matching.groups[0]?.action).toBe('rerun-failed');
  });
  it('excludes stale and unreadable or unrecognized logs', async () => {
    for (const options of [{ stale: true }, { unknown: true }, { unreadable: true }]) {
      const report = await analyzeCiBaseline('owner/repo', github(options).gh);
      if (options.unreadable) {
        // Every job log is unreadable, master evidence included, so
        // nothing groups at all.
        expect(report.groups).toEqual([]);
      } else {
        // No PR observation survives, but the verified master failure
        // still groups as master-observed baseline evidence.
        expect(report.groups).toMatchObject([{
          testId: 'test/example.test.ts > owner status > reports delivery',
          classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail',
          prs: [], runs: [], unaffectedPrs: [],
        }]);
      }
      expect(report.freshness.every(p => p.state === (options.stale ? 'stale' : 'unknown'))).toBe(true);
    }
  });
  it('requires complete module coverage to infer a named master pass', async () => {
    async function analyze(summary: string, suite = false, explicitPass = false) {
      const { gh } = github({ count: 1, pass: true, filePass: true, suite });
      return analyzeCiBaseline('owner/repo', async args => {
        const result = await gh(args);
        if (!args[1]?.endsWith('/jobs/10/logs')) return result;
        const stdout = result.stdout.replace(fixture('pass-file'),
          ` ✓ |unit| test/example.test.ts (${summary}) 4ms\n${explicitPass ? fixture('pass') : ''}`);
        return { ...result, stdout };
      });
    }

    for (const summary of ['4 tests | 1 skipped', '4 tests | 1 todo', '0 tests']) {
      expect((await analyze(summary)).groups[0]).toMatchObject({ action: 'unknown', master: 'unknown' });
    }
    expect((await analyze('4 tests | 1 skipped', false, true)).groups[0]).toMatchObject({ action: 'rerun-failed', master: 'pass' });
    expect((await analyze('4 tests | 1 skipped | 1 todo', true)).groups[0]).toMatchObject({ action: 'rerun-failed', master: 'pass' });
    expect((await analyze('2 tests | 1 skipped | 1 todo', true)).groups[0]).toMatchObject({ action: 'unknown', master: 'unknown' });
  });

  it.each([
    ['/actions/runs?head_sha=', true, undefined],
    ['/actions/runs?branch=', false, 'missing-or-capped-runs'],
    ['/actions/runs/1/jobs?', true, undefined],
    ['/actions/runs/2/jobs?', false, 'unreadable-log-or-unverified-checkout'],
  ] as const)('withholds classification evidence from a partial %s page', async (endpoint, isMaster, reason) => {
    const { gh } = github({ count: 1, pass: true });
    const report = await analyzeCiBaseline('owner/repo', async args => {
      const result = await gh(args);
      if (!args[1]?.includes(endpoint)) return result;
      return { ...result, stdout: JSON.stringify({ ...JSON.parse(result.stdout), total_count: 2 }) };
    });

    expect(report.master.known).toBe(!isMaster);
    if (isMaster) {
      expect(report.freshness).toMatchObject([{ state: 'fresh' }]);
      expect(report.groups).toMatchObject([{ classification: 'unknown', master: 'unknown' }]);
    } else {
      expect(report.freshness).toMatchObject([{ state: 'unknown', reason }]);
      expect(report.groups).toEqual([]);
    }
  });

  it.each([
    ['master', `/actions/runs?head_sha=${master}`, 'workflow_runs'],
    ['master', '/actions/runs/1/jobs?', 'jobs'],
    ['PR', '/actions/runs?branch=feature', 'workflow_runs'],
    ['PR', '/actions/runs/2/jobs?', 'jobs'],
  ])('withholds %s evidence from an incomplete Actions page at %s', async (source, endpoint, key) => {
    const { gh } = github({ count: 1, pass: true });
    for (const defect of ['missing row', 'duplicate ID'] as const) {
      const report = await analyzeCiBaseline('owner/repo', async args => {
        const result = await gh(args);
        if (!args[1]?.includes(endpoint)) return result;
        const page = JSON.parse(result.stdout);
        page.total_count += 1;
        if (defect === 'duplicate ID') page[key].push(page[key][0]);
        return { ...result, stdout: JSON.stringify(page) };
      });
      if (source === 'master') {
        expect(report.master.known).toBe(false);
        expect(report.groups[0]).toMatchObject({ classification: 'unknown', master: 'unknown' });
      } else {
        expect(report.master.known).toBe(true);
        expect(report.freshness[0]?.state).toBe('unknown');
        expect(report.groups).toEqual([]);
      }
    }
  });
  it.each([null, undefined, '', 'unrecognized'])(
    'withholds PR freshness and master pass evidence for job conclusion %s',
    async conclusion => {
      const { gh } = github({ count: 1, pass: true, extraMasterJob: 'success', extraPrJob: 'success' });
      const reportWithIncompleteJob = (runId: number) => analyzeCiBaseline('owner/repo', async args => {
        const result = await gh(args);
        if (!args[1]?.includes(`/actions/runs/${runId}/jobs?`)) return result;
        const page = JSON.parse(result.stdout);
        page.jobs[1].conclusion = conclusion;
        return { ...result, stdout: JSON.stringify(page) };
      });

      const pr = await reportWithIncompleteJob(2);
      expect(pr.freshness).toMatchObject([{ state: 'unknown', reason: 'incomplete-check' }]);
      expect(pr.groups).toEqual([]);
      expect(pr.master.known).toBe(true);

      const masterReport = await reportWithIncompleteJob(1);
      expect(masterReport.master.known).toBe(false);
      expect(masterReport.groups).toMatchObject([{ classification: 'unknown', master: 'unknown' }]);
    },
  );

  it.each([
    ['master', `/actions/runs?head_sha=${master}`],
    ['PR', '/actions/runs?branch=feature'],
  ])('withholds %s evidence when run grouping has invalid workflow IDs', async (source, endpoint) => {
    const { gh } = github({ count: 1, pass: true });
    for (const workflowId of [undefined, null, 0, '1', 1.5]) {
      const report = await analyzeCiBaseline('owner/repo', async args => {
        const result = await gh(args);
        if (!args[1]?.includes(endpoint)) return result;
        const page = JSON.parse(result.stdout);
        const run = { ...page.workflow_runs[0], workflow_id: workflowId };
        page.workflow_runs = [run, { ...run, id: 99, status: 'in_progress' }];
        page.total_count = page.workflow_runs.length;
        return { ...result, stdout: JSON.stringify(page) };
      });
      if (source === 'master') {
        expect(report.master.known).toBe(false);
        expect(report.groups[0]).toMatchObject({ classification: 'unknown', master: 'unknown' });
      } else {
        expect(report.master.known).toBe(true);
        expect(report.freshness[0]?.state).toBe('unknown');
        expect(report.groups).toEqual([]);
      }
    }
  });
  it('reads jobs that never reached a verdict as unknown, never fresh', async () => {
    // A cancelled, timed-out, action-required, startup-failed or stale job
    // produced no verdict even when its log verifies: the run cannot prove
    // the head's checks, so the PR reads unknown and its parsed failures
    // are dropped with the rest of the unverifiable evidence.
    for (const conclusion of ['cancelled', 'timed_out', 'action_required', 'startup_failure', 'stale']) {
      const report = await analyzeCiBaseline('owner/repo', github({ prJobConclusion: conclusion }).gh);
      // The PR's parsed failures drop with the unverifiable run, but the
      // verified master failure still groups with no PR victims.
      expect(report.groups).toMatchObject([{
        testId: 'test/example.test.ts > owner status > reports delivery',
        classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail',
        prs: [], runs: [], unaffectedPrs: [],
      }]);
      expect(report.freshness.every(p => p.state === 'unknown' && p.reason === 'incomplete-check')).toBe(true);
      expect(report.master.known).toBe(true);
    }
    // The same holds when the incomplete job sits beside a verifiable
    // failure job: the failure is real but the run still cannot prove the
    // head, so nothing groups from the PR side.
    const mixed = await analyzeCiBaseline('owner/repo', github({ extraPrJob: 'cancelled' }).gh);
    expect(mixed.groups).toMatchObject([{
      testId: 'test/example.test.ts > owner status > reports delivery',
      classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail',
      prs: [], runs: [], unaffectedPrs: [],
    }]);
    expect(mixed.freshness.every(p => p.state === 'unknown' && p.reason === 'incomplete-check')).toBe(true);
    // Skipped and neutral jobs are deliberate non-verdicts, not incomplete
    // checks: they neither poison the run nor hide its failure evidence.
    for (const conclusion of ['skipped', 'neutral']) {
      const report = await analyzeCiBaseline('owner/repo', github({ extraPrJob: conclusion }).gh);
      expect(report.groups.length).toBeGreaterThan(0);
      expect(report.freshness.every(p => p.state === 'fresh')).toBe(true);
    }
  });
  it.each(['success', 'neutral'])('ignores failure output from a master job concluded %s', async conclusion => {
    const { gh } = github({ count: 1, pass: true, extraMasterJob: conclusion });
    const report = await analyzeCiBaseline('owner/repo', args => args[1]?.endsWith('/jobs/30/logs')
      ? Promise.resolve({ ok: true, stdout: `/usr/bin/git log -1 --format=%H\n${master}\n${fixture('shared')}`, stderr: '' })
      : gh(args));
    expect(report.master.known).toBe(true);
    expect(report.groups).toMatchObject([{ classification: 'probable-flake', master: 'pass' }]);
  });

  it.each(['success', 'neutral'])('ignores failure-shaped output from a master job ending %s', async conclusion => {
    const report = await analyzeCiBaseline('owner/repo', github({ count: 1, masterJobConclusion: conclusion }).gh);
    expect(report.master.known).toBe(true);
    expect(report.groups[0]).toMatchObject({ classification: 'unknown', master: 'unknown' });
  });
  it('drops master known state on incomplete checks but keeps failure evidence', async () => {
    const report = await analyzeCiBaseline('owner/repo', github({ masterJobConclusion: 'timed_out' }).gh);
    expect(report.master.known).toBe(false);
    // The cancelled job's verified log still feeds failure parsing, so the
    // shared-baseline group keeps its master:'fail' reading.
    expect(report.groups[0]).toMatchObject({ classification: 'shared-baseline', master: 'fail' });
    expect(report.freshness.every(p => p.state === 'fresh')).toBe(true);
  });
  it('ignores failing output from a neutral master job', async () => {
    const { gh, calls } = github({ count: 1, masterJobConclusion: 'neutral' });
    const report = await analyzeCiBaseline('owner/repo', gh);
    expect(report.master.known).toBe(true);
    expect(report.groups).toMatchObject([{ master: 'unknown', classification: 'unknown' }]);
    expect(calls.some(args => args.includes('repos/owner/repo/actions/jobs/10/logs'))).toBe(false);
  });
  it('keeps PR freshness when a neutral sibling has no log', async () => {
    const { gh } = github({ count: 1, extraPrJob: 'neutral', pass: true });
    const report = await analyzeCiBaseline('owner/repo', args => args[1]?.endsWith('/jobs/40/logs')
      ? Promise.resolve({ ok: false, stdout: '', stderr: 'HTTP 404: Not Found' })
      : gh(args));
    expect(report.freshness).toMatchObject([{ state: 'fresh' }]);
    expect(report.groups).toMatchObject([{ master: 'pass', classification: 'probable-flake' }]);
  });
  it('keeps verified sibling evidence when an incomplete job has no log', async () => {
    const { gh } = github({ extraMasterJob: 'cancelled' });
    const report = await analyzeCiBaseline('owner/repo', args => args[1]?.endsWith('/jobs/30/logs')
      ? Promise.resolve({ ok: false, stdout: '', stderr: 'HTTP 404: Not Found' })
      : gh(args));
    expect(report.master.known).toBe(false);
    expect(report.groups[0]).toMatchObject({ classification: 'shared-baseline', master: 'fail' });
  });
  it.each([
    ['missing checkout proof', ''],
    ['mismatched checkout SHA', `/usr/bin/git log -1 --format=%H\n${head}\n`],
    ['mismatched binding receipt', `Bound candidate ${head} to event tree ${merged}\n`],
  ])('isolates %s on an incomplete master job', async (_reason, prefix) => {
    for (const conclusion of ['cancelled', 'failure']) {
      const { gh } = github({ count: 1, extraMasterJob: conclusion });
      const report = await analyzeCiBaseline('owner/repo', args => args[1]?.endsWith('/jobs/30/logs')
        ? Promise.resolve({ ok: true, stdout: prefix + fixture('suite-shared'), stderr: '' })
        : gh(args));
      expect(report.master.known, conclusion).toBe(false);
      expect(report.groups, conclusion).toMatchObject([{ master: conclusion === 'cancelled' ? 'fail' : 'unknown' }]);
    }
  });
  it('ignores neutral jobs when determining master failures and PR freshness', async () => {
    const { gh } = github({ count: 1, pass: true, extraMasterJob: 'neutral', extraPrJob: 'neutral' });
    const report = await analyzeCiBaseline('owner/repo', async args => {
      if (args[1]?.endsWith('/jobs/30/logs')) {
        return { ok: true, stdout: `/usr/bin/git log -1 --format=%H\n${master}\n${fixture('shared')}`, stderr: '' };
      }
      if (args[1]?.endsWith('/jobs/40/logs')) {
        return { ok: false, stdout: '', stderr: 'HTTP 404: Not Found' };
      }
      return gh(args);
    });
    expect(report.master.known).toBe(true);
    expect(report.freshness).toMatchObject([{ state: 'fresh' }]);
    expect(report.groups[0]).toMatchObject({ classification: 'probable-flake', master: 'pass' });
  });
  it('reports incomplete PR checks even when their logs are unavailable', async () => {
    const { gh } = github({ extraPrJob: 'cancelled' });
    const report = await analyzeCiBaseline('owner/repo', async args => {
      if (args[1]?.endsWith('/jobs/40/logs')) throw new Error('Log unavailable');
      return gh(args);
    });
    expect(report.freshness).toMatchObject([
      { state: 'unknown', reason: 'incomplete-check' },
      { state: 'unknown', reason: 'incomplete-check' },
    ]);
    expect(report.groups).toMatchObject([{
      testId: 'test/example.test.ts > owner status > reports delivery',
      classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail',
      prs: [], runs: [], unaffectedPrs: [],
    }]);
  });
  it.each(['startup_failure', 'cancelled', 'timed_out', 'action_required', 'stale'])(
    'withholds PR freshness when the workflow concluded %s after a job finished',
    async conclusion => {
      const report = await analyzeCiBaseline('owner/repo', github({ count: 1, runConclusion: conclusion }).gh);
      expect(report.freshness).toMatchObject([{ state: 'unknown', reason: 'incomplete-check' }]);
      expect(report.groups).toMatchObject([{
        testId: 'test/example.test.ts > owner status > reports delivery',
        classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail',
        prs: [], runs: [], unaffectedPrs: [],
      }]);
      expect(report.master.known).toBe(false);
    },
  );
  it('retains a verified master failure from an incomplete workflow', async () => {
    const { gh } = github({ runConclusion: 'failure', masterRunConclusion: 'timed_out' });
    const report = await analyzeCiBaseline('owner/repo', gh);
    expect(report.master.known).toBe(false);
    expect(report.groups[0]).toMatchObject({ classification: 'shared-baseline', master: 'fail' });
  });
  it('uses a verified master failure to corroborate one unaffected PR', async () => {
    const report = await analyzeCiBaseline('owner/repo', github({ count: 1, flaky: true }).gh);
    expect(report.groups).toMatchObject([{
      testId: 'test/example.test.ts > owner status reports delivery',
      classification: 'shared-baseline',
      action: 'queue-master-fix',
      master: 'fail',
      unaffectedPrs: [1],
    }]);
    expect(report.updates).toMatchObject([{ pr: 1, ready: false }]);

    const touched = await analyzeCiBaseline('owner/repo', github({
      count: 1, flaky: true, touched: 'test/example.test.ts',
    }).gh);
    expect(touched.groups).toMatchObject([{
      classification: 'pr-caused', master: 'fail', unaffectedPrs: [],
    }]);
  });

  it('withholds master pass evidence when the workflow was cancelled after a green job', async () => {
    const { gh } = github({ count: 1, pass: true, runConclusion: 'failure', masterRunConclusion: 'cancelled' });
    const report = await analyzeCiBaseline('owner/repo', gh);
    expect(report.master.known).toBe(false);
    expect(report.groups[0]).toMatchObject({ classification: 'unknown', action: 'unknown', master: 'unknown' });
  });
  it('withholds master pass evidence when a failed workflow has only green verified jobs', async () => {
    const { gh } = github({ count: 1, pass: true, runConclusion: 'failure' });
    const report = await analyzeCiBaseline('owner/repo', gh);
    expect(report.master.known).toBe(false);
    expect(report.freshness).toMatchObject([{ state: 'fresh' }]);
    expect(report.groups[0]).toMatchObject({ classification: 'unknown', action: 'unknown', master: 'unknown' });
  });
  it('withholds PR freshness when only an unverified aggregator failed', async () => {
    const { gh } = github({ count: 1, gate: true, runConclusion: 'failure' });
    const report = await analyzeCiBaseline('owner/repo', async args => {
      if (args[1]?.includes('/runs/2/jobs?')) {
        return {
          ok: true,
          stdout: JSON.stringify({
            total_count: 1,
            jobs: [{ id: 21, name: 'Merge Gate', conclusion: 'failure', head_sha: head }],
          }),
          stderr: '',
        };
      }
      return gh(args);
    });
    expect(report.master.known).toBe(true);
    expect(report.freshness).toMatchObject([{ state: 'unknown', reason: 'incomplete-check' }]);
    expect(report.groups).toEqual([]);
  });


  it('withholds PR freshness when a failed workflow has only successful jobs', async () => {
    const { gh } = github({ count: 1, pass: true, runConclusion: 'failure', masterRunConclusion: 'success', prJobConclusion: 'success' });
    const report = await analyzeCiBaseline('owner/repo', gh);
    expect(report.freshness).toMatchObject([{ state: 'unknown', reason: 'incomplete-check' }]);
    expect(report.groups).toEqual([]);
    expect(report.master.known).toBe(true);
  });
  it('withholds master pass evidence when a failed workflow has only successful jobs', async () => {
    const { gh } = github({ count: 1, pass: true, runConclusion: 'failure' });
    const report = await analyzeCiBaseline('owner/repo', gh);
    expect(report.master.known).toBe(false);
    expect(report.freshness).toMatchObject([{ state: 'fresh' }]);
    expect(report.groups).toMatchObject([{ classification: 'unknown', action: 'unknown', master: 'unknown' }]);
  });
  it('reads a jobless run that did not succeed as incomplete evidence', async () => {
    for (const conclusion of ['startup_failure', 'cancelled', 'timed_out', 'action_required', 'stale', 'failure']) {
      const report = await analyzeCiBaseline('owner/repo', github({ noJobs: true, runConclusion: conclusion }).gh);
      expect(report.freshness.every(p => p.state === 'unknown' && p.reason === 'incomplete-check')).toBe(true);
      expect(report.master.known).toBe(false);
    }
    // A jobless run that succeeded (or stayed neutral/skipped) instantiated
    // nothing to verify: it is not incomplete evidence.
    for (const conclusion of ['success', 'neutral', 'skipped']) {
      const report = await analyzeCiBaseline('owner/repo', github({ noJobs: true, runConclusion: conclusion }).gh);
      expect(report.freshness.every(p => p.state === 'fresh')).toBe(true);
      expect(report.master.known).toBe(true);
    }
  });
  it('withholds freshness for a failed PR workflow with only green verified jobs', async () => {
    const { gh } = github({ count: 1, runConclusion: 'failure', prJobConclusion: 'success' });
    const report = await analyzeCiBaseline('owner/repo', async args => {
      if (args[1]?.endsWith('/jobs/20/logs')) {
        return { ok: true, stdout: `/usr/bin/git log -1 --format=%H\n${head}\n${fixture('pass')}`, stderr: '' };
      }
      return gh(args);
    });
    expect(report.freshness).toMatchObject([{ state: 'unknown', reason: 'incomplete-check' }]);
    expect(report.groups).toEqual([]);
    expect(report.master.known).toBe(true);
  });
  it('withholds master pass evidence when only an unverified aggregator failed', async () => {
    const { gh } = github({ count: 1, pass: true, gate: true, runConclusion: 'failure' });
    const report = await analyzeCiBaseline('owner/repo', async args => {
      if (args[1]?.endsWith('/jobs/11/logs')) {
        return { ok: true, stdout: '##[error]Process completed with exit code 1.\n', stderr: '' };
      }
      const response = await gh(args);
      if (!args[1]?.endsWith('/runs/1/jobs?per_page=100')) return response;
      const page = JSON.parse(response.stdout) as { jobs: { name?: string; conclusion: string }[] };
      const gate = page.jobs.find(job => job.name === 'Merge Gate')!;
      gate.conclusion = 'failure';
      return { ...response, stdout: JSON.stringify(page) };
    });
    expect(report.master.known).toBe(false);
    expect(report.freshness).toMatchObject([{ state: 'fresh' }]);
    expect(report.groups[0]).toMatchObject({ classification: 'unknown', action: 'unknown', master: 'unknown' });
  });


  it.each([
    ['master workflow runs', `/actions/runs?head_sha=${master}`, 'master'],
    ['master jobs', '/actions/runs/1/jobs?', 'master'],
    ['PR workflow runs', '/actions/runs?branch=feature', 'missing-or-capped-runs'],
    ['PR jobs', '/actions/runs/2/jobs?', 'unreadable-log-or-unverified-checkout'],
  ])('withholds baseline evidence for a partial list of %s', async (_name, endpoint, expected) => {
    const { gh } = github({ count: 1, pass: true });
    const report = await analyzeCiBaseline('owner/repo', async args => {
      const result = await gh(args);
      if (!result.ok || !args[1]?.includes(endpoint)) return result;
      const page = JSON.parse(result.stdout);
      return { ...result, stdout: JSON.stringify({ ...page, total_count: page.total_count + 1 }) };
    });
    if (expected === 'master') {
      expect(report.master.known).toBe(false);
      expect(report.freshness).toMatchObject([{ state: 'fresh' }]);
      expect(report.groups).toMatchObject([{ classification: 'unknown', master: 'unknown' }]);
    } else {
      expect(report.master.known).toBe(true);
      expect(report.freshness).toMatchObject([{ state: 'unknown', reason: expected }]);
      expect(report.groups).toEqual([]);
    }
  });

  it('withholds master pass evidence when the workflow failed but its only job passed', async () => {
    const report = await analyzeCiBaseline('owner/repo', github({ count: 1, pass: true, runConclusion: 'failure' }).gh);
    expect(report.master.known).toBe(false);
    expect(report.freshness).toMatchObject([{ state: 'fresh' }]);
    expect(report.groups[0]).toMatchObject({ classification: 'unknown', action: 'unknown', master: 'unknown' });
  });
  it('withholds master pass evidence when a verified sibling failure is unparsed', async () => {
    const { gh } = github({ count: 1, pass: true, extraMasterJob: 'failure' });
    const report = await analyzeCiBaseline('owner/repo', async args => {
      if (args[1]?.endsWith('/jobs/30/logs')) {
        return { ok: true, stdout: `/usr/bin/git log -1 --format=%H\n${master}\n${fixture('unknown')}`, stderr: '' };
      }
      return gh(args);
    });
    expect(report.master.known).toBe(false);
    expect(report.freshness).toMatchObject([{ state: 'fresh' }]);
    expect(report.groups[0]).toMatchObject({ classification: 'unknown', action: 'unknown', master: 'unknown' });
  });

  it.each([1, 2])('withholds master pass evidence with an unexplained failed master job (%i PRs)', async count => {
    const { gh } = github({ count, pass: true, extraMasterJob: 'failure' });
    const report = await analyzeCiBaseline('owner/repo', async args => {
      const result = await gh(args);
      return args[1]?.endsWith('/jobs/30/logs')
        ? { ...result, stdout: `/usr/bin/git log -1 --format=%H\n${master}\n${fixture('unknown')}` }
        : result;
    });
    expect(report.master.known).toBe(false);
    expect(report.freshness.every(pr => pr.state === 'fresh')).toBe(true);
    expect(report.groups).toMatchObject([{
      classification: count === 1 ? 'unknown' : 'shared-baseline',
      action: count === 1 ? 'unknown' : 'queue-master-fix',
      master: 'unknown',
    }]);
    expect(report.updates).toMatchObject(count === 1 ? [] : [{ ready: false }, { ready: false }]);
  });
  it('withholds PR freshness when the workflow failed without a failed job', async () => {
    const report = await analyzeCiBaseline('owner/repo', github({
      count: 1, pass: true, masterRunConclusion: 'success', runConclusion: 'failure', prJobConclusion: 'success',
    }).gh);
    expect(report.master.known).toBe(true);
    expect(report.freshness).toMatchObject([{ state: 'unknown', reason: 'incomplete-check' }]);
    expect(report.groups).toEqual([]);
  });
  it('tolerates inert no-checkout aggregator jobs but rejects unverifiable evidence', async () => {
    // Merge Gate never checks out the workspace, so its log cannot carry the
    // checkout SHA marker. An inert aggregator log is dropped from evidence
    // and the run still verifies through the checkout jobs.
    const report = await analyzeCiBaseline('owner/repo', github({ gate: true }).gh);
    expect(report.groups[0]).toMatchObject({ classification: 'shared-baseline', action: 'queue-master-fix', prs: [1, 2], master: 'fail' });
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    const pass = await analyzeCiBaseline('owner/repo', github({ gate: true, pass: true }).gh);
    expect(pass.groups[0]?.master).toBe('pass');
    // Any recognizable failure or pass evidence in an unverifiable log keeps
    // the whole run unknown rather than risking unattributed attribution.
    for (const gateEvidence of ['fail', 'pass'] as const) {
      const poisoned = await analyzeCiBaseline('owner/repo', github({ gate: true, gateEvidence }).gh);
      expect(poisoned.groups).toEqual([]);
      expect(poisoned.freshness.every(p => p.state === 'unknown')).toBe(true);
    }
  });
  it('withholds PR freshness when only the checkout-free Merge Gate failed', async () => {
    const { gh } = github({ count: 1, pass: true, gate: true });
    const report = await analyzeCiBaseline('owner/repo', async args => {
      const result = await gh(args);
      if (!args[1]?.includes('/runs/2/jobs?')) return result;
      const page = JSON.parse(result.stdout) as { jobs: { name?: string; conclusion: string }[] };
      for (const job of page.jobs) {
        job.conclusion = job.name === 'Merge Gate' ? 'failure' : 'success';
      }
      return { ...result, stdout: JSON.stringify(page) };
    });
    // An unexplained failed gate drops the run (unknown, never fresh). The
    // reason is the unverified-checkout path: the gate log carries no
    // sibling failure the analyzer can keep.
    expect(report.freshness).toMatchObject([{ state: 'unknown', reason: 'unreadable-log-or-unverified-checkout' }]);
    expect(report.groups).toEqual([]);
  });
  it('withholds master pass evidence when another failed job stopped before checkout', async () => {
    const { gh } = github({ count: 1, pass: true, extraMasterJob: 'failure' });
    const report = await analyzeCiBaseline('owner/repo', async args => {
      if (args[1]?.endsWith('/jobs/30/logs')) {
        return { ok: true, stdout: '##[error]Runner setup failed\n', stderr: '' };
      }
      return gh(args);
    });
    expect(report.master.known).toBe(false);
    expect(report.groups[0]).toMatchObject({ classification: 'unknown', action: 'unknown', master: 'unknown' });
  });
  it('drops inert merge-checkout aggregator logs like checkout-free gates', async () => {
    const merge = 'e'.repeat(40);
    const mergeLog = (body: string) => [
      '##[group]Run actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1',
      'with:',
      '  fetch-depth: 1',
      '  persist-credentials: false',
      '##[endgroup]',
      '##[group]Fetching the repository',
      `[command]/usr/bin/git -c protocol.version=2 fetch --no-tags --prune --no-recurse-submodules --depth=1 origin +${merge}:refs/remotes/pull/7/merge`,
      '[command]/usr/bin/git checkout --progress --force refs/remotes/pull/7/merge',
      `HEAD is now at ${merge} Merge ${head} into ${master}`,
      '[command]/usr/bin/git log -1 --format=%H',
      merge,
      '##[group]Run node .github/scripts/ci-os-gate.mjs',
      'node .github/scripts/ci-os-gate.mjs',
      'shell: /usr/bin/bash -e {0}',
      '##[endgroup]',
      body,
      '',
    ].join('\n');
    for (const body of [
      'OS gate passed: fast-gate=success, install-smoke-linux=skipped',
      'fast-gate concluded failure\n##[error]Process completed with exit code 1.',
    ]) {
      const { gh } = github({ count: 1, extraPrJob: 'failure' });
      const report = await analyzeCiBaseline('owner/repo', async args =>
        args[1]?.endsWith('/jobs/40/logs')
          ? { ok: true, stdout: mergeLog(body), stderr: '' }
          : gh(args));
      expect(report.freshness).toMatchObject([{ state: 'fresh' }]);
      expect(report.groups.length).toBeGreaterThan(0);
    }
  });
  it('keeps merge-checkout logs with consumable or non-merge evidence unknown', async () => {
    const merge = 'e'.repeat(40);
    const mergePrefix = [
      '##[group]Fetching the repository',
      '[command]/usr/bin/git checkout --progress --force refs/remotes/pull/7/merge',
      '[command]/usr/bin/git log -1 --format=%H',
      merge,
      '',
    ].join('\n');
    for (const body of [
      `${mergePrefix}FAIL  |unit| test/example.test.ts > owner status > reports delivery`,
      `${mergePrefix}✓ |unit| test/example.test.ts > owner status > reports delivery 5ms`,
      `/usr/bin/git log -1 --format=%H\n${merged}\nnothing else`,
      `${mergePrefix}Bound candidate ${merged} to event tree ${master}`,
    ]) {
      const { gh } = github({ count: 1, extraPrJob: 'failure' });
      const report = await analyzeCiBaseline('owner/repo', async args =>
        args[1]?.endsWith('/jobs/40/logs')
          ? { ok: true, stdout: body, stderr: '' }
          : gh(args));
      expect(report.freshness).toMatchObject([{ state: 'unknown', reason: 'unreadable-log-or-unverified-checkout' }]);
      // The unverified PR log contributes no PR evidence. Master-observed
      // failures from the verified master job still group on their own.
      expect(report.groups.every(g => g.prs.length === 0)).toBe(true);
    }
  });
  it('accepts the source-binding receipt as checkout proof', async () => {
    // Bound CI jobs print `Bound candidate <sha> to event tree|merge ...`
    // instead of a `git log -1` echo; the bound revision must equal head.
    const report = await analyzeCiBaseline('owner/repo', github({ bound: true }).gh);
    expect(report.groups[0]).toMatchObject({ classification: 'shared-baseline', action: 'queue-master-fix', prs: [1, 2], master: 'fail' });
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    const mismatch = await analyzeCiBaseline('owner/repo', github({ bound: true, boundHead: 'f'.repeat(40) }).gh);
    expect(mismatch.groups).toEqual([]);
    expect(mismatch.freshness.every(p => p.state === 'unknown')).toBe(true);
  });
  it.each([
    ['raw then raw', false, false],
    ['raw then bound', false, true],
    ['bound then raw', true, false],
    ['bound then bound', true, true],
  ] as const)('checks every explicit checkout proof (%s)', async (_label, bound, nextBound) => {
    const { gh } = github({ count: 1, bound });
    const withSecondProof = (sha: string): CloudGh => async args => {
      const response = await gh(args);
      if (!args[1]?.endsWith('/jobs/20/logs')) return response;
      const receipt = nextBound
        ? `Bound candidate ${sha} to event tree ${'e'.repeat(40)}`
        : `/usr/bin/git log -1 --format=%H\n${sha}`;
      return { ...response, stdout: `${response.stdout}\n${receipt}\n` };
    };
    const matching = await analyzeCiBaseline('owner/repo', withSecondProof(head));
    expect(matching.freshness[0]?.state).toBe('fresh');
    expect(matching.groups).toHaveLength(1);
    const conflicting = await analyzeCiBaseline('owner/repo', withSecondProof(master));
    expect(conflicting.freshness[0]).toMatchObject({
      state: 'unknown',
      reason: 'unreadable-log-or-unverified-checkout',
    });
    expect(conflicting.groups).toEqual([]);
  });

  it.each([
    { bound: false, extraPrCheckout: `/usr/bin/git log -1 --format=%H\n${merged}\n` },
    { bound: false, extraPrCheckout: `Bound candidate ${merged} to event tree ${head}\n` },
    { bound: true, extraPrCheckout: `Bound candidate ${merged} to event tree ${head}\n` },
    { bound: true, extraPrCheckout: `/usr/bin/git log -1 --format=%H\n${merged}\n` },
  ])('withholds PR evidence when explicit checkout receipts disagree (%j)', async options => {
    const report = await analyzeCiBaseline('owner/repo', github({ count: 1, pass: true, ...options }).gh);
    expect(report.freshness[0]).toMatchObject({
      state: 'unknown',
      reason: 'unreadable-log-or-unverified-checkout',
    });
    expect(report.groups).toEqual([]);
  });
  it('accepts repeated explicit checkout receipts that agree on the head', async () => {
    const extraPrCheckout = `/usr/bin/git log -1 --format=%H\n${head}\nBound candidate ${head} to event tree ${merged}\n`;
    const report = await analyzeCiBaseline('owner/repo', github({ count: 1, pass: true, extraPrCheckout }).gh);
    expect(report.groups[0]?.classification).toBe('probable-flake');
  });


  it.each(['git log', 'source binding'] as const)('rejects a later conflicting %s checkout proof', async (kind) => {
    const { gh } = github({ bound: kind === 'source binding' });
    const other = 'f'.repeat(40);
    const trailer = kind === 'git log' ? `/usr/bin/git log -1 --format=%H\n${other}`
      : `Bound candidate ${other} to event tree ${'e'.repeat(40)}`;
    const report = await analyzeCiBaseline('owner/repo', async (args) => {
      const result = await gh(args);
      return args[1]?.endsWith('/jobs/20/logs') && result
        ? { ...result, stdout: `${result.stdout}\n${trailer}\n` }
        : result;
    });
    expect(report.groups).toEqual([]);
    expect(report.freshness.map(p => p.state)).toEqual(['unknown', 'unknown']);
  });
  it('accepts agreeing checkout proofs of both kinds', async () => {
    const { gh } = github();
    const report = await analyzeCiBaseline('owner/repo', async (args) => {
      const result = await gh(args);
      return args[1]?.endsWith('/jobs/20/logs') && result
        ? { ...result, stdout: `${result.stdout}\nBound candidate ${head} to event tree ${'e'.repeat(40)}\n` }
        : result;
    });
    expect(report.groups[0]).toMatchObject({ classification: 'shared-baseline' });
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
  });


  it('requires all explicit checkout receipts in a job to agree with its head', async () => {
    const { gh } = github({ count: 1, pass: true });
    const gitProof = (sha: string) => `/usr/bin/git log -1 --format=%H\n${sha}\n`;
    const boundProof = (sha: string) => `Bound candidate ${sha} to event tree ${master}\n`;
    for (const proof of [gitProof, boundProof]) {
      for (const bound of [false, true]) {
        const fixture = github({ count: 1, pass: true, bound });
        const analyze = (sha: string) => analyzeCiBaseline('owner/repo', async args => {
          const response = await fixture.gh(args);
          return args[1]?.endsWith('/jobs/20/logs')
            ? { ...response, stdout: `${response.stdout}\n${proof(sha)}` }
            : response;
        });
        const matching = await analyze(head);
        expect(matching.groups[0]?.classification).toBe('probable-flake');
        const conflicting = await analyze(master);
        expect(conflicting.groups).toEqual([]);
        expect(conflicting.freshness).toMatchObject([
          { state: 'unknown', reason: 'unreadable-log-or-unverified-checkout' },
        ]);
      }
    }
    const conflictingMaster = await analyzeCiBaseline('owner/repo', async args => {
      const response = await gh(args);
      return args[1]?.endsWith('/jobs/10/logs')
        ? { ...response, stdout: `${response.stdout}\n${boundProof(head)}` }
        : response;
    });
    expect(conflictingMaster.master.known).toBe(false);
    expect(conflictingMaster.groups[0]).toMatchObject({ master: 'unknown', action: 'unknown' });
  });

  it.each([false, true])('checks every explicit checkout proof (initial binding receipt: %s)', async bound => {
    const { gh } = github({ bound, count: 1, pass: true });
    const other = 'f'.repeat(40);
    const binding = (sha: string) => `Bound candidate ${sha} to event tree ${'e'.repeat(40)}`;
    const checkout = (sha: string) => `/usr/bin/git log -1 --format=%H\n${sha}`;
    const analyze = (endpoint: string, proof: string) => analyzeCiBaseline('owner/repo', async args => {
      const response = await gh(args);
      return args[1]?.endsWith(endpoint) ? { ...response, stdout: `${response.stdout}\n${proof}\n` } : response;
    });

    for (const proof of [checkout(other), binding(other), '/usr/bin/git log -1 --format=%H']) {
      const prMismatch = await analyze('/jobs/20/logs', proof);
      expect(prMismatch.freshness).toMatchObject([{ state: 'unknown' }]);
      expect(prMismatch.groups).toEqual([]);

      const masterMismatch = await analyze('/jobs/10/logs', proof);
      expect(masterMismatch.master.known).toBe(false);
      expect(masterMismatch.groups[0]).toMatchObject({ action: 'unknown', master: 'unknown' });
    }

    const consistent = await analyze('/jobs/10/logs', `${checkout(master)}\n${binding(master)}`);
    expect(consistent.groups[0]).toMatchObject({ action: 'rerun-failed', master: 'pass' });
  });

  it.each([
    ['repeated git log echoes', false, false],
    ['repeated source-binding receipts', true, true],
    ['mixed checkout proofs', false, true],
  ] as const)('requires %s to agree on the checkout', async (_label, initialBound, laterBound) => {
    const { gh } = github({ count: 1, pass: true, bound: initialBound });
    const analyzeWithLaterProof = (sha: string) => analyzeCiBaseline('owner/repo', async args => {
      const response = await gh(args);
      if (!args[1]?.endsWith('/jobs/20/logs')) return response;
      const proof = laterBound
        ? `Bound candidate ${sha} to event tree ${'e'.repeat(40)}`
        : `/usr/bin/git log -1 --format=%H\n${sha}`;
      return { ...response, stdout: `${response.stdout}\n${proof}\n` };
    });
    const matching = await analyzeWithLaterProof(head);
    expect(matching.freshness).toMatchObject([{ state: 'fresh' }]);
    expect(matching.groups[0]).toMatchObject({ classification: 'probable-flake' });

    const conflicting = await analyzeWithLaterProof(secondHead);
    expect(conflicting.freshness).toMatchObject([{ state: 'unknown', reason: 'unreadable-log-or-unverified-checkout' }]);
    expect(conflicting.groups).toEqual([]);
  });

  it.each([false, true])('rejects conflicting master checkout receipts (source-binding first: %s)', async bound => {
    const { gh } = github({ count: 1, pass: true, bound });
    const report = await analyzeCiBaseline('owner/repo', async args => {
      const response = await gh(args);
      if (!args[1]?.endsWith('/jobs/10/logs')) return response;
      const receipt = bound
        ? `/usr/bin/git log -1 --format=%H\n${head}`
        : `Bound candidate ${head} to event tree ${'e'.repeat(40)}`;
      return { ...response, stdout: `${response.stdout}\n${receipt}\n` };
    });
    expect(report.master.known).toBe(false);
    expect(report.groups[0]).toMatchObject({ classification: 'unknown', action: 'unknown', master: 'unknown' });
  });
  it.each([head, master])('requires repeated PR checkout echoes to match the head (%s)', async sha => {
    const { gh } = github({ count: 1, pass: true });
    const report = await analyzeCiBaseline('owner/repo', async args => {
      const response = await gh(args);
      if (!args[1]?.endsWith('/jobs/20/logs')) return response;
      return { ...response, stdout: `${response.stdout}\n/usr/bin/git log -1 --format=%H\n${sha}\n` };
    });
    if (sha === head) {
      expect(report.freshness).toMatchObject([{ state: 'fresh' }]);
      expect(report.groups[0]).toMatchObject({ classification: 'probable-flake', master: 'pass' });
    } else {
      expect(report.freshness).toMatchObject([{ state: 'unknown', reason: 'unreadable-log-or-unverified-checkout' }]);
      expect(report.groups).toEqual([]);
    }
  });


  it.each(['git log', 'source binding'])('checks every explicit revision receipt after %s proof', async proof => {
    const { gh } = github({ count: 1, pass: true, bound: proof === 'source binding' });
    const analyzeWithReceipt = (receipt: string) => analyzeCiBaseline('owner/repo', async args => {
      const response = await gh(args);
      if (args[1] !== 'repos/owner/repo/actions/jobs/10/logs') return response;
      return { ...response, stdout: `${response.stdout}\n${receipt}\n` };
    });
    for (const receipt of [
      `/usr/bin/git log -1 --format=%H\n${'f'.repeat(40)}`,
      `Bound candidate ${'f'.repeat(40)} to event tree ${'e'.repeat(40)}`,
      '/usr/bin/git log -1 --format=%H',
    ]) {
      const report = await analyzeWithReceipt(receipt);
      expect(report.master.known).toBe(false);
      expect(report.groups[0]).toMatchObject({ classification: 'unknown', action: 'unknown', master: 'unknown' });
    }
    const consistent = await analyzeWithReceipt(`Bound candidate ${master} to event tree ${'e'.repeat(40)}`);
    expect(consistent.groups[0]).toMatchObject({ classification: 'probable-flake', action: 'rerun-failed', master: 'pass' });
  });

  it.each([
    ['a later git echo', false, `/usr/bin/git log -1 --format=%H\n${merged}`],
    ['a later binding receipt', true, `Bound candidate ${merged} to event tree ${master}`],
    ['a binding receipt alongside a git echo', false, `Bound candidate ${merged} to event tree ${master}`],
  ] as const)('withholds checkout evidence contradicted by %s', async (_label, bound, receipt) => {
    const { gh } = github({ pass: true, bound });
    const report = await analyzeCiBaseline('owner/repo', async args => {
      const result = await gh(args);
      return /\/jobs\/(10|20)\/logs$/.test(args[1] ?? '')
        ? { ...result, stdout: `${result.stdout}\n${receipt}\n` }
        : result;
    });
    expect(report.master.known).toBe(false);
    expect(report.freshness).toMatchObject([
      { pr: 1, state: 'unknown', reason: 'unreadable-log-or-unverified-checkout' },
      { pr: 2, state: 'fresh' },
    ]);
    expect(report.groups).toMatchObject([{ prs: [2], master: 'unknown', action: 'unknown' }]);
  });
  it('accepts agreeing git echoes and binding receipts in the same job', async () => {
    const { gh } = github({ count: 1, pass: true });
    const report = await analyzeCiBaseline('owner/repo', async args => {
      const result = await gh(args);
      return args[1]?.endsWith('/jobs/10/logs')
        ? { ...result, stdout: `${result.stdout}\nBound candidate ${master} to event tree ${merged}\n` }
        : result;
    });
    expect(report.groups).toMatchObject([{ master: 'pass', action: 'rerun-failed' }]);
  });
  it.each([false, true])('requires fresh proof after a later checkout (rebound: %s)', async rebound => {
    const { gh } = github({ count: 1, pass: true });
    const report = await analyzeCiBaseline('owner/repo', async args => {
      const result = await gh(args);
      if (!args[1]?.endsWith('/jobs/20/logs')) return result;
      const [command, sha, ...failure] = result.stdout.split('\n');
      const checkout = [
        '##[group]Run actions/checkout@v4',
        'with:',
        `  ref: ${merged}`,
        '##[endgroup]',
      ];
      const binding = rebound ? [`Bound candidate ${head} to event tree ${master}`] : [];
      return { ...result, stdout: [command, sha, ...checkout, ...binding, ...failure].join('\n') };
    });
    expect(report.freshness).toMatchObject([{ state: rebound ? 'fresh' : 'unknown' }]);
    if (rebound) expect(report.groups).toMatchObject([{ action: 'rerun-failed' }]);
    else expect(report.groups).toEqual([]);
  });
  it('verifies unbound gate jobs through the checkout ref echo', async () => {
    // secret-shape, quick, clean-tree, authority-drift, fast-gate,
    // secret-scan and the dependency-audit job never run
    // ci-source-binding.mjs; the runner's `with: ref:` echo of the
    // checkout step is their only head proof. Before this path their
    // parseable failures poisoned every run to unknown.
    const report = await analyzeCiBaseline('owner/repo', github({ tsc: true, checkoutRef: 'self' }).gh);
    expect(report.groups.length).toBeGreaterThan(0);
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    const flake = await analyzeCiBaseline('owner/repo', github({ count: 1, pass: true, checkoutRef: 'self' }).gh);
    expect(flake.groups[0]).toMatchObject({ classification: 'probable-flake', action: 'rerun-failed', master: 'pass' });
    const twice = await analyzeCiBaseline('owner/repo', github({ tsc: true, checkoutRef: 'twice' }).gh);
    expect(twice.groups.length).toBeGreaterThan(0);
    expect(twice.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
  });
  it('rejects checkout ref echoes that cannot prove the head', async () => {
    // A disagreeing SHA, a non-SHA ref, a second checkout of anything else,
    // or a `ref:` that only appears under `env:` all leave the job
    // unverifiable, so parseable evidence still poisons the run.
    for (const checkoutRef of ['other', 'branch', 'mixed', 'envonly'] as const) {
      const report = await analyzeCiBaseline('owner/repo', github({ tsc: true, checkoutRef }).gh);
      expect(report.groups).toEqual([]);
      expect(report.freshness.every(p => p.state === 'unknown')).toBe(true);
    }
  });
  it('withholds PR freshness and master pass evidence from unverified checkouts with no test output', async () => {
    const analyze = (onMaster: boolean) => {
      const { gh } = github({ count: 1, pass: true, ...(onMaster
        ? { extraMasterJob: 'success' }
        : { extraPrJob: 'success' }) });
      const endpoint = `repos/owner/repo/actions/jobs/${onMaster ? 30 : 40}/logs`;
      return analyzeCiBaseline('owner/repo', args => args[1] === endpoint
        ? Promise.resolve({
          ok: true,
          stdout: '##[group]Run actions/checkout@v4\nwith:\n  fetch-depth: 0\n##[endgroup]\n',
          stderr: '',
        })
        : gh(args));
    };
    const pr = await analyze(false);
    expect(pr.freshness).toMatchObject([{ state: 'unknown', reason: 'unreadable-log-or-unverified-checkout' }]);
    expect(pr.groups).toEqual([]);

    const baseline = await analyze(true);
    expect(baseline.master.known).toBe(false);
    expect(baseline.groups).toMatchObject([{ classification: 'unknown', action: 'unknown', master: 'unknown' }]);
  });

  it('verifies unpinned checkouts on events where GITHUB_SHA is the head', async () => {
    // The scheduled ops workflows check out with no `ref:` key; on push,
    // schedule and workflow_dispatch runs the runner's default checkout is
    // GITHUB_SHA === head_sha, so the log proves the head without an echo.
    for (const event of ['push', 'schedule', 'workflow_dispatch'] as const) {
      const report = await analyzeCiBaseline('owner/repo', github({ count: 1, pass: true, checkoutRef: 'unpinned', masterEvent: event, prEvent: event }).gh);
      expect(report.freshness.map(p => p.state), event).toEqual(['fresh']);
      expect(report.groups[0], event).toMatchObject({ classification: 'probable-flake', action: 'rerun-failed', master: 'pass' });
    }
  });
  it('keeps unpinned checkouts unverifiable on events without a sha default', async () => {
    // pull_request falls back to the merge commit, pull_request_target to
    // the base ref, workflow_run to the triggering context, merge_group
    // runs never match the branch-scoped queries, and a missing event
    // proves nothing: the same unpinned log that verifies on schedule
    // stays unknown on these.
    for (const event of ['pull_request', 'pull_request_target', 'merge_group', 'workflow_run'] as const) {
      const report = await analyzeCiBaseline('owner/repo', github({ tsc: true, checkoutRef: 'unpinned', masterEvent: event, prEvent: event }).gh);
      expect(report.groups, event).toEqual([]);
      expect(report.freshness.every(p => p.state === 'unknown'), event).toBe(true);
    }
    const missing = await analyzeCiBaseline('owner/repo', github({ tsc: true, checkoutRef: 'unpinned' }).gh);
    expect(missing.groups).toEqual([]);
    expect(missing.freshness.every(p => p.state === 'unknown')).toBe(true);
  });
  it('keeps explicit non-SHA refs unverifiable even on sha-default events', async () => {
    // `ref: master` resolves at step time and can land on a different
    // commit than head_sha, so a named ref never verifies -- and a second
    // checkout of anything else still poisons the job on safe events.
    for (const checkoutRef of ['branch', 'other', 'mixed'] as const) {
      const report = await analyzeCiBaseline('owner/repo', github({ tsc: true, checkoutRef, masterEvent: 'schedule', prEvent: 'push' }).gh);
      expect(report.groups, checkoutRef).toEqual([]);
      expect(report.freshness.every(p => p.state === 'unknown'), checkoutRef).toBe(true);
    }
  });
  it('excludes the unprovable preflight-fixer workflow from master evidence', async () => {
    // preflight-fixer checks out `ref: master`, which resolves at step
    // time and can never satisfy head-proof; its runs land on nearly
    // every tip (four crons a day plus every auto-tag dispatch), so
    // counted as evidence they could only mark masterKnown false.
    const { gh, calls } = github({ count: 1, pass: true });
    const report = await analyzeCiBaseline('owner/repo', async args => {
      const endpoint = args[1] ?? '';
      if (!endpoint.includes('/actions/runs?')) return gh(args);
      const params = new URLSearchParams(endpoint.split('?')[1]);
      if (params.get('head_sha') !== master || params.get('branch') !== 'master') return gh(args);
      const base = JSON.parse((await gh(args)).stdout) as { total_count: number; workflow_runs: Record<string, unknown>[] };
      base.total_count += 1;
      base.workflow_runs.push({ id: 60, workflow_id: 88, status: 'completed', conclusion: 'failure', head_sha: master, path: '.github/workflows/preflight-fixer.yml', event: 'schedule' });
      return { ok: true, stdout: JSON.stringify(base), stderr: '' };
    });
    expect(report.master).toEqual({ head: master, known: true });
    expect(report.groups[0]).toMatchObject({ classification: 'probable-flake', action: 'rerun-failed', master: 'pass' });
    expect(calls.some(c => (c[1] ?? '').includes('/runs/60/'))).toBe(false);
  });
  it('excludes the dispatch-only finalize-github-release workflow from master evidence', async () => {
    // finalize-github-release gates both jobs on refs/heads/master and
    // pins ref: github.sha, so a dispatch on the current tip lands in the
    // head_sha+branch=master query with a provable checkout — but its
    // verify/finalize steps print release-finalization evidence (the
    // release-train KILL stop, npm admission, signed draft assets, the
    // protected PATCH) no parser owns, so counted as evidence a failed
    // dispatch could only mark masterKnown false, never group.
    const { gh, calls } = github({ count: 1, pass: true });
    const report = await analyzeCiBaseline('owner/repo', async args => {
      const endpoint = args[1] ?? '';
      if (!endpoint.includes('/actions/runs?')) return gh(args);
      const params = new URLSearchParams(endpoint.split('?')[1]);
      if (params.get('head_sha') !== master || params.get('branch') !== 'master') return gh(args);
      const base = JSON.parse((await gh(args)).stdout) as { total_count: number; workflow_runs: Record<string, unknown>[] };
      base.total_count += 1;
      base.workflow_runs.push({ id: 70, workflow_id: 99, status: 'completed', conclusion: 'failure', head_sha: master, path: '.github/workflows/finalize-github-release.yml', event: 'workflow_dispatch' });
      return { ok: true, stdout: JSON.stringify(base), stderr: '' };
    });
    expect(report.master).toEqual({ head: master, known: true });
    expect(report.groups[0]).toMatchObject({ classification: 'probable-flake', action: 'rerun-failed', master: 'pass' });
    expect(calls.some(c => (c[1] ?? '').includes('/runs/70/'))).toBe(false);
  });

  it('excludes advisory workflows whose pull_request checkout cannot prove the head', async () => {
    // perf-budget.yml and install-smoke.yml check out actions/checkout
    // with no `ref:` on pull_request, so the runner's default is the
    // event merge commit and the head proof can never pass: their PR
    // runs could only read unknown, or stale while their frozen
    // head_sha trails the current head. They are not head-check
    // evidence and are dropped before dedup and the head comparison.
    const advisoryRun = (id: number, workflow_id: number, path: string, head_sha: string) =>
      ({ id, workflow_id, status: 'completed', conclusion: 'success', head_sha, path, event: 'pull_request' });
    const withAdvisoryRuns = async (gh: CloudGh, runs: Record<string, unknown>[]) => async (args: string[]) => {
      const endpoint = args[1] ?? '';
      if (!endpoint.includes('/actions/runs?')) return gh(args);
      const params = new URLSearchParams(endpoint.split('?')[1]);
      if (params.get('head_sha') !== null || params.get('branch') === 'master') return gh(args);
      const base = JSON.parse((await gh(args)).stdout) as { total_count: number; workflow_runs: Record<string, unknown>[] };
      base.total_count += runs.length;
      base.workflow_runs.push(...runs);
      return { ok: true, stdout: JSON.stringify(base), stderr: '' };
    };
    for (const [label, sha] of [['current head', head], ['stale head', master]] as const) {
      const { gh, calls } = github({ count: 1, pass: true });
      const report = await analyzeCiBaseline('owner/repo', await withAdvisoryRuns(gh, [
        advisoryRun(50, 70, '.github/workflows/perf-budget.yml', sha),
        advisoryRun(51, 71, '.github/workflows/install-smoke.yml', sha),
      ]));
      expect(report.freshness.map(p => p.state), label).toEqual(['fresh']);
      expect(report.groups[0], label).toMatchObject({ classification: 'probable-flake', action: 'rerun-failed' });
      expect(calls.some(c => (c[1] ?? '').includes('/runs/50/') || (c[1] ?? '').includes('/runs/51/')), label).toBe(false);
    }
  });
  it('reads unknown when a branch has only advisory workflow runs', async () => {
    const { gh } = github({ count: 1 });
    const report = await analyzeCiBaseline('owner/repo', async args => {
      const endpoint = args[1] ?? '';
      if (!endpoint.includes('/actions/runs?')) return gh(args);
      const params = new URLSearchParams(endpoint.split('?')[1]);
      if (params.get('head_sha') !== null || params.get('branch') === 'master') return gh(args);
      return {
        ok: true,
        stdout: JSON.stringify({
          total_count: 2,
          workflow_runs: [
            { id: 50, workflow_id: 70, status: 'completed', conclusion: 'success', head_sha: head, path: '.github/workflows/perf-budget.yml', event: 'pull_request' },
            { id: 51, workflow_id: 71, status: 'completed', conclusion: 'success', head_sha: head, path: '.github/workflows/install-smoke.yml', event: 'pull_request' },
          ],
        }),
        stderr: '',
      };
    });
    expect(report.freshness).toMatchObject([{ state: 'unknown', reason: 'no-head-verifiable-runs' }]);
  });
  it('keeps unlisted pull_request workflows as head-check evidence', async () => {
    // The exclusion is basename-scoped: an advisory-looking workflow the
    // list has never seen still counts, and its unverifiable pull_request
    // log keeps freshness unknown rather than being dropped.
    const { gh } = github({ count: 1, pass: true });
    const report = await analyzeCiBaseline('owner/repo', async args => {
      const endpoint = args[1] ?? '';
      if (endpoint.includes('/runs/50/jobs')) {
        return { ok: true, stdout: JSON.stringify({ total_count: 1, jobs: [{ id: 60, conclusion: 'failure', head_sha: head }] }), stderr: '' };
      }
      if (endpoint.includes('/jobs/60/logs')) {
        return { ok: true, stdout: '##[group]Run actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1\nwith:\n  fetch-depth: 1\n  persist-credentials: false\n##[endgroup]\n##[error]Process completed with exit code 1.\n', stderr: '' };
      }
      if (!endpoint.includes('/actions/runs?')) return gh(args);
      const params = new URLSearchParams(endpoint.split('?')[1]);
      if (params.get('head_sha') !== null || params.get('branch') === 'master') return gh(args);
      const base = JSON.parse((await gh(args)).stdout) as { total_count: number; workflow_runs: Record<string, unknown>[] };
      base.total_count += 1;
      base.workflow_runs.push({ id: 50, workflow_id: 70, status: 'completed', conclusion: 'failure', head_sha: head, path: '.github/workflows/future-advisory.yml', event: 'pull_request' });
      return { ok: true, stdout: JSON.stringify(base), stderr: '' };
    });
    expect(report.freshness.map(p => p.state)).toEqual(['unknown']);
  });
  it('does not infer independence with unresolved imports', async () => {
    const report = await analyzeCiBaseline('owner/repo', github({ imports: "import helper from '#helper';" }).gh);
    expect(report.groups[0]?.classification).toBe('unknown');
  });
  it('parses Vitest project labels and web-ui suite paths', () => {
    const failures = parseBaselineFailures([
      'FAIL  |unit| test/example.test.ts > owner status > reports delivery',
      'AssertionError: expected 1 to be 2',
      'FAIL  |console| src/web-ui/design/tokens.test.tsx > tokens > exposes accent',
      'FAIL src/core/not-a-suite.ts > ignored',
      'FAIL  |unit| test/example.ts > ignored suffix',
      'FAIL  |unit| test/other.test.ts',
    ].join('\n'));
    expect(failures.map(f => f.file)).toEqual(['test/example.test.ts', 'src/web-ui/design/tokens.test.tsx']);
    expect(failures[0]).toMatchObject({ names: 'owner status > reports delivery' });
    expect(failures[0]?.excerpt).toContain('AssertionError: expected 1 to be 2');
    expect(failures[1]?.names).toBe('tokens > exposes accent');
  });
  it('parses desktop project labels and suite paths', () => {
    // vitest.config.web.ts's desktop project prints `|desktop|` labels and
    // `desktop/` paths; they are the same vitest evidence shapes as the
    // test/ and src/web-ui/ suites the web lane also runs.
    const failures = parseBaselineFailures([
      'FAIL  |desktop| desktop/fleet-map/fleet-node-map.test.ts > FleetNodeMap > renders nodes',
      'AssertionError: expected the map to mount',
      'FAIL  |desktop| desktop/fleet-map/fleet-node-map.test.ts [ desktop/fleet-map/fleet-node-map.test.ts ]',
      'FAIL  |desktop| desktop/fleet-map/helper.ts > ignored suffix',
      'FAIL  |desktop| packages/desktop/x.test.ts > ignored root',
      'FAIL  |desktop| desktopish/x.test.ts > ignored prefix',
    ].join('\n'));
    expect(failures.map(f => f.testId)).toEqual([
      'desktop/fleet-map/fleet-node-map.test.ts > FleetNodeMap > renders nodes',
      'desktop/fleet-map/fleet-node-map.test.ts > (suite)',
    ]);
    expect(failures[0]?.excerpt).toContain('AssertionError: expected the map to mount');
  });
  it('reads desktop suite pass lines as master pass evidence', async () => {
    // A green desktop module on master resolves a PR's desktop failure the
    // same way test/ and src/web-ui/ modules do, through both the verbose
    // per-test line and the default reporter's file summary.
    const desktop = 'desktop/fleet-map/fleet-node-map.test.ts';
    for (const filePass of [true, false]) {
      const { gh } = github({ count: 1, pass: true, filePass });
      const report = await analyzeCiBaseline('owner/repo', async args => {
        const result = await gh(args);
        return args[1]?.endsWith('/logs')
          ? { ...result, stdout: result.stdout.replaceAll('test/example.test.ts', desktop) }
          : result;
      });
      expect(report.groups, `filePass=${filePass}`).toHaveLength(1);
      expect(report.groups[0], `filePass=${filePass}`).toMatchObject({
        file: desktop, classification: 'probable-flake', action: 'rerun-failed', master: 'pass',
      });
    }
  });
  it('parses suite-load failures as file-level identities', () => {
    const failures = parseBaselineFailures([
      'FAIL  |unit| test/broken.test.ts [ test/broken.test.ts ]',
      "Error: Cannot find module './gone.js' imported from /x/test/broken.test.ts",
      'FAIL  test/bare.test.ts',
      'FAIL  |unit| src/not-web-ui/broken.test.ts [ src/not-web-ui/broken.test.ts ]',
      'FAIL  |unit| test/trailing.test.ts [ test/trailing.test.ts ] extra',
    ].join('\n'));
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ file: 'test/broken.test.ts', names: '(suite)', testId: 'test/broken.test.ts > (suite)' });
    expect(failures[0]?.excerpt).toContain("Cannot find module './gone.js'");
  });
  it('groups suite-load failures and verifies a master pass by file activity', async () => {
    const broken = await analyzeCiBaseline('owner/repo', github({ suite: true }).gh);
    expect(broken.groups[0]).toMatchObject({ file: 'test/example.test.ts', names: '(suite)', testId: 'test/example.test.ts > (suite)', classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail' });
    const fixed = await analyzeCiBaseline('owner/repo', github({ suite: true, pass: true }).gh);
    expect(fixed.groups[0]).toMatchObject({ classification: 'shared-baseline', action: 'queue-master-fix', master: 'pass' });
    expect(fixed.updates.every(u => u.ready)).toBe(true);
    const flake = await analyzeCiBaseline('owner/repo', github({ suite: true, pass: true, count: 1 }).gh);
    expect(flake.groups[0]).toMatchObject({ classification: 'probable-flake', action: 'rerun-failed' });
  });
  it('parses TypeScript diagnostics as per-file typecheck failures', () => {
    const failures = parseBaselineFailures([
      'src/core/example.ts(12,7): error TS2322: Type \'string\' is not assignable to type \'number\'.',
      'src/core/example.ts(40,3): error TS2304: Cannot find name \'missing\'.',
      'src/web-ui/design/tokens.tsx(8,2): error TS7006: Parameter \'x\' implicitly has an \'any\' type.',
      'error TS2688: Cannot find type definition file for \'node\'.',
      'src/../escape.ts(1,1): error TS2322: nope',
      '/abs/path.ts(1,1): error TS2322: nope',
      'src/core/not-a-diagnostic.ts: error TS2322 missing position',
      'plain output line',
    ].join('\n'));
    expect(failures.map(f => f.testId)).toEqual([
      'src/core/example.ts > (typecheck)',
      'src/web-ui/design/tokens.tsx > (typecheck)',
    ]);
    expect(failures[0]?.names).toBe('(typecheck)');
    expect(failures[0]?.excerpt).toContain('TS2322');
    expect(failures[0]?.excerpt).toContain('TS2304');
    expect(failures[1]?.file).toBe('src/web-ui/design/tokens.tsx');
  });
  it('groups TypeScript diagnostics and queues master fixes for typecheck breaks', async () => {
    const report = await analyzeCiBaseline('owner/repo', github({ tsc: true }).gh);
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    expect(report.groups).toHaveLength(2);
    for (const group of report.groups) {
      expect(group).toMatchObject({ names: '(typecheck)', classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', prs: [1, 2] });
      expect(group.brief).toContain(group.testId);
    }
    expect(report.groups.map(g => g.testId)).toEqual(['src/core/example.ts > (typecheck)', 'src/core/other.ts > (typecheck)']);
  });
  it('attributes typecheck failures to PRs touching the failing file or its imports', async () => {
    const caused = await analyzeCiBaseline('owner/repo', github({ tsc: true, touched: 'src/core/example.ts' }).gh);
    const byId = new Map(caused.groups.map(g => [g.testId, g]));
    expect(byId.get('src/core/example.ts > (typecheck)')?.action).toBe('pr-caused');
    expect(byId.get('src/core/other.ts > (typecheck)')?.action).toBe('queue-master-fix');
    const contents = {
      'src/core/example.ts': "import { dep } from './dep.js';\nexport const x: number = dep;",
      'src/core/dep.ts': 'export const dep = 1;',
      'src/core/other.ts': 'export const y = 2;',
    };
    const imported = await analyzeCiBaseline('owner/repo', github({ tsc: true, touched: 'src/core/dep.ts', contents }).gh);
    const importedById = new Map(imported.groups.map(g => [g.testId, g]));
    expect(importedById.get('src/core/example.ts > (typecheck)')?.action).toBe('pr-caused');
    expect(importedById.get('src/core/other.ts > (typecheck)')?.action).toBe('queue-master-fix');
  });
  it('parses node:test TAP failures with hierarchy and file-level identities', () => {
    const tap = (lines: string[]) => parseBaselineFailures(lines.join('\n'), 'owner/repo');
    const block = (indent: string, file: string, line: number, type: string, failureType: string, extra: string[] = []) => [
      `${indent}  ---`,
      `${indent}  type: '${type}'`,
      `${indent}  location: '/home/runner/work/repo/repo/${file}:${line}:1'`,
      `${indent}  failureType: '${failureType}'`,
      ...extra.map(e => `${indent}  ${e}`),
      `${indent}  ...`,
    ];
    const failures = tap([
      'TAP version 13',
      '# Subtest: outer',
      '    # Subtest: inner',
      '        # Subtest: leaf',
      '        not ok 1 - leaf',
      ...block('        ', '.github/tests/nested.test.mjs', 9, 'test', 'testCodeFailure', ["error: |-", '          Expected 1 to be 2', '          ']),
      '        1..1',
      '    ok 1 - inner',
      '      ---',
      "      type: 'suite'",
      '      ...',
      '    1..1',
      'ok 1 - outer',
      '  ---',
      "  type: 'suite'",
      '  ...',
      '# Subtest: hooked',
      '    # Subtest: never runs',
      '    not ok 2 - never runs',
      ...block('    ', '.github/tests/hook.test.mjs', 5, 'test', 'cancelledByParent', ["error: 'cancelled'"]),
      '    1..1',
      'not ok 2 - hooked',
      ...block('', '.github/tests/hook.test.mjs', 3, 'suite', 'hookFailed', ["error: 'before blew up'"]),
      '# Subtest: suite',
      '    # Subtest: child',
      '    not ok 3 - child',
      ...block('    ', '.github/tests/sub.test.mjs', 6, 'test', 'testCodeFailure'),
      '    1..1',
      'not ok 3 - suite',
      ...block('', '.github/tests/sub.test.mjs', 2, 'suite', 'subtestsFailed', ["error: '1 subtest failed'"]),
      '# file:///home/runner/work/repo/repo/.github/tests/loadfail.test.mjs:2',
      "# throw new Error('boom at module load');",
      '# Error: boom at module load',
      '#     at file:///home/runner/work/repo/repo/.github/tests/loadfail.test.mjs:2:7',
      '# Node.js v22.22.3',
      '# Subtest: .github/tests/loadfail.test.mjs',
      'not ok 4 - .github/tests/loadfail.test.mjs',
      ...block('', '.github/tests/loadfail.test.mjs', 1, 'test', 'testCodeFailure', ["exitCode: 1", "error: 'test failed'"]),
      '# Subtest: unresolvable',
      'not ok 5 - unresolvable',
      '  ---',
      "  type: 'test'",
      "  location: '/opt/custom-runner/checkout/.github/tests/elsewhere.test.mjs:3:1'",
      "  failureType: 'testCodeFailure'",
      '  ...',
      '# Subtest: passing',
      'ok 6 - passing',
      '  ---',
      "  type: 'test'",
      '  ...',
      '1..6',
    ]);
    expect(failures.map(f => f.testId)).toEqual([
      '.github/tests/nested.test.mjs > outer > inner > leaf',
      '.github/tests/hook.test.mjs > hooked',
      '.github/tests/sub.test.mjs > suite > child',
      '.github/tests/loadfail.test.mjs > (suite)',
    ]);
    expect(failures[0]?.excerpt).toContain('Expected 1 to be 2');
    expect(failures[1]?.excerpt).toContain('before blew up');
    expect(failures[3]?.excerpt).toContain('boom at module load');
    expect(failures[3]?.excerpt).not.toContain('Node.js v');
    // Without the repo name the absolute location cannot be scoped, so TAP
    // evidence stays unparsed rather than guessed.
    const located = [
      '# Subtest: x',
      'not ok 1 - x',
      '  ---',
      "  type: 'test'",
      "  location: '/home/runner/work/repo/repo/test/x.test.mjs:3:1'",
      '  ...',
    ].join('\n');
    expect(parseBaselineFailures(located)).toEqual([]);
    expect(parseBaselineFailures(located, 'owner/repo')).toHaveLength(1);
  });
  it('groups node:test TAP failures and never resolves a master pass', async () => {
    const report = await analyzeCiBaseline('owner/repo', github({ tap: true }).gh);
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    expect(report.groups).toHaveLength(1);
    expect(report.groups[0]).toMatchObject({
      file: '.github/tests/example.test.mjs',
      names: 'reports delivery',
      testId: '.github/tests/example.test.mjs > reports delivery',
      classification: 'shared-baseline',
      action: 'queue-master-fix',
      master: 'fail',
    });
    expect(report.groups[0]?.excerpt).toContain("'unknown' !== 'delivered'");
    const caused = await analyzeCiBaseline('owner/repo', github({ tap: true, touched: '.github/tests/example.test.mjs' }).gh);
    expect(caused.groups[0]?.action).toBe('pr-caused');
    // TAP `ok` results carry no file attribution, so a singleton unaffected
    // failure cannot claim a master pass: it stays unknown, never a flake.
    const singleton = await analyzeCiBaseline('owner/repo', github({ tap: true, count: 1, pass: true }).gh);
    expect(singleton.groups[0]).toMatchObject({ classification: 'unknown', action: 'unknown', master: 'unknown' });
  });
  it('parses check:docs JSON reports as per-file documentation failures', () => {
    const failures = parseBaselineFailures(fixture('docs-shared'));
    expect(failures.map(f => f.testId)).toEqual([
      'docs/QUICKSTART.md > (docs-check)',
      'docs/ARCHITECTURE.md > (docs-check)',
    ]);
    expect(failures[0]).toMatchObject({ file: 'docs/QUICKSTART.md', names: '(docs-check)' });
    expect(failures[0]?.excerpt).toContain('docs/DELETED-GUIDE.md#install');
    expect(failures[0]?.excerpt).toContain('ENOENT');
    expect(failures[1]?.excerpt).toContain('#fleet does not exist');
    // Timestamped job-log lines parse the same way.
    const stamped = fixture('docs-shared').split('\n').map(l => `2026-01-01T00:00:00.0000000Z ${l}`).join('\n');
    expect(parseBaselineFailures(stamped).map(f => f.testId)).toEqual(failures.map(f => f.testId));
    // Passing reports, malformed blocks, escaping paths and unrelated JSON
    // stay unparsed.
    expect(parseBaselineFailures(JSON.stringify({ ok: true, mode: 'source', errors: [] }, null, 2))).toEqual([]);
    expect(parseBaselineFailures('{\n  "ok": false,\n  "mode": "source",\n  "errors": [\n    {\n      "file": "src/../escape.md",\n      "href": null,\n      "reason": "x"\n    }\n  ]\n}')).toEqual([]);
    expect(parseBaselineFailures('{\n  "unrelated": true,\n  "nested": {\n    "ok": "yes"\n  }\n}')).toEqual([]);
  });
  it('groups documentation-check failures and attributes them to the broken file', async () => {
    const report = await analyzeCiBaseline('owner/repo', github({ docs: true }).gh);
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    expect(report.groups).toHaveLength(2);
    for (const group of report.groups) {
      expect(group).toMatchObject({ names: '(docs-check)', classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', prs: [1, 2] });
    }
    const caused = await analyzeCiBaseline('owner/repo', github({ docs: true, touched: 'docs/QUICKSTART.md' }).gh);
    const byId = new Map(caused.groups.map(g => [g.testId, g]));
    expect(byId.get('docs/QUICKSTART.md > (docs-check)')?.action).toBe('pr-caused');
    expect(byId.get('docs/ARCHITECTURE.md > (docs-check)')?.action).toBe('queue-master-fix');
    // Markdown has no import closure: import-looking prose in a document must
    // not fail the dependency check closed.
    const prose = await analyzeCiBaseline('owner/repo', github({
      docs: true,
      contents: { 'docs/QUICKSTART.md': "import x from './gone.js';\nSamples show `from './also-gone'`." },
    }).gh);
    expect(prose.groups.find(g => g.testId === 'docs/QUICKSTART.md > (docs-check)')?.classification).toBe('shared-baseline');
  });
  it('parses generated-file staleness and launcher digest failures', () => {
    const failures = parseBaselineFailures(fixture('generated-shared'));
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ file: 'docs/llms.txt', names: '(generated)', testId: 'docs/llms.txt > (generated)' });
    expect(failures[0]?.excerpt).toContain(' M docs/llms.txt');
    const digest = parseBaselineFailures(fixture('digest-shared'));
    expect(digest).toHaveLength(1);
    expect(digest[0]).toMatchObject({ file: 'scripts/canonical-launcher-digests.json', names: '(generated)', testId: 'scripts/canonical-launcher-digests.json > (generated)' });
    // Timestamped job-log lines keep the porcelain status column.
    const stamped = fixture('generated-shared').split('\n').map(l => `2026-01-01T00:00:00.0000000Z ${l}`).join('\n');
    expect(parseBaselineFailures(stamped).map(f => f.testId)).toEqual(['docs/llms.txt > (generated)']);
    // Porcelain variety: staged rows, untracked, renames, quoted paths; the
    // block ends at the first non-porcelain line and bad paths stay unparsed.
    const varied = parseBaselineFailures([
      'generated files are stale; commit the regenerated tree:',
      'M  src/staged.ts',
      ' M docs/llms.txt',
      '?? docs/new page.md',
      'R  docs/old.md -> docs/new.md',
      ' M "docs/quoted\\"name.md"',
      ' M ../escape.md',
      ' M /abs/path.md',
      ' M docs/\\303\\251.md',
      'not a porcelain row',
      ' M docs/after-break.md',
    ].join('\n'));
    expect(varied.map(f => f.file)).toEqual(['src/staged.ts', 'docs/llms.txt', 'docs/new page.md', 'docs/new.md', 'docs/quoted"name.md']);
    expect(parseBaselineFailures('generated files are stale; commit the regenerated tree:\n##[error]Process completed with exit code 1.')).toEqual([]);
    // The passing digest line and unrelated text produce nothing; the other
    // two failure shapes of the same check still parse.
    expect(parseBaselineFailures(`canonical launcher digest check passed: ${'a'.repeat(64)}`)).toEqual([]);
    expect(parseBaselineFailures('canonical launcher digest list is invalid').map(f => f.file)).toEqual(['scripts/canonical-launcher-digests.json']);
    expect(parseBaselineFailures('canonical launcher digest list differs from bin/ashlr history; run npm run canonical-launcher-digests:regen').map(f => f.file)).toEqual(['scripts/canonical-launcher-digests.json']);
  });
  it('groups generated-file failures and attributes them to generator inputs', async () => {
    const tree = [
      { path: 'docs/README.md', type: 'blob', mode: '100644' },
      { path: 'docs/guide/install.md', type: 'blob', mode: '100644' },
      { path: 'docs/internal/scratch.md', type: 'blob', mode: '100644' },
      { path: 'docs/llms-source.txt', type: 'blob', mode: '100644' },
      { path: 'docs/llms.txt', type: 'blob', mode: '100644' },
      { path: 'src/core/x.ts', type: 'blob', mode: '100644' },
      { path: 'docs/symlinked.md', type: 'blob', mode: '120000' },
      { path: 'docs/tree', type: 'tree' },
    ];
    // llms.txt renders from every public docs page plus the source and
    // generator scripts: a PR touching any of them is the cause.
    for (const touched of ['docs/guide/install.md', 'docs/README.md', 'docs/llms-source.txt', 'scripts/generate-docs-llms.mjs', 'scripts/lib/docs-pages.mjs']) {
      const report = await analyzeCiBaseline('owner/repo', github({ generated: true, touched, tree }).gh);
      expect(report.groups[0], touched).toMatchObject({ testId: 'docs/llms.txt > (generated)', classification: 'pr-caused', action: 'pr-caused', master: 'fail' });
    }
    // docs/internal is not a public page, symlinks and trees are not pages,
    // and unrelated sources share the baseline. Runner-harness files cannot
    // stale a generated artifact either: the clean-tree job never runs vitest.
    for (const touched of ['docs/internal/scratch.md', 'docs/symlinked.md', 'docs/tree', 'src/core/x.ts', 'vitest.config.ts', 'tsconfig.json', 'package.json']) {
      const report = await analyzeCiBaseline('owner/repo', github({ generated: true, touched, tree }).gh);
      expect(report.groups[0], touched).toMatchObject({ classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', prs: [1, 2] });
    }
  });
  it('fails closed for generated files when the docs tree listing is unusable', async () => {
    const tree = [{ path: 'docs/README.md', type: 'blob', mode: '100644' }];
    for (const options of [{ treeError: true }, { treeTruncated: true }]) {
      const report = await analyzeCiBaseline('owner/repo', github({ generated: true, touched: 'docs/README.md', tree, ...options }).gh);
      expect(report.groups[0]?.classification).toBe('unknown');
    }
  });
  it('groups launcher digest failures and attributes them to bin/ashlr', async () => {
    const caused = await analyzeCiBaseline('owner/repo', github({ digest: true, touched: 'bin/ashlr' }).gh);
    expect(caused.groups[0]).toMatchObject({ testId: 'scripts/canonical-launcher-digests.json > (generated)', classification: 'pr-caused', action: 'pr-caused', master: 'fail' });
    const shared = await analyzeCiBaseline('owner/repo', github({ digest: true, touched: 'src/core/x.ts' }).gh);
    expect(shared.groups[0]).toMatchObject({ classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', prs: [1, 2] });
  });
  it('parses version-sync drift reports and gate errors', () => {
    const drift = '{"version":"0.0.1","changed":["package-lock.json","desktop/src-tauri/Cargo.toml","README.md"],"matches":false,"check":true}';
    const failures = parseBaselineFailures([
      '> phantom@0.0.0 check:version',
      '> node scripts/sync-candidate-version.mjs --check',
      drift,
      'sync-candidate-version: Candidate package identities do not match Phantom',
    ].join('\n'));
    expect(failures.map(f => f.testId)).toEqual([
      'scripts/sync-candidate-version.mjs > (version-sync)',
      'scripts/sync-candidate-version.mjs > (version-sync)',
    ]);
    expect(failures[0]).toMatchObject({ file: 'scripts/sync-candidate-version.mjs', names: '(version-sync)' });
    expect(failures[0]?.excerpt).toContain('package-lock.json');
    expect(failures[1]?.excerpt).toContain('Candidate package identities');
    // Timestamped job-log lines parse identically.
    const stamped = [drift, 'sync-candidate-version: Expected exactly one main desktop URL']
      .map(l => `2026-01-01T00:00:00.0000000Z ${l}`).join('\n');
    expect(parseBaselineFailures(stamped)).toHaveLength(2);
    // Passing reports, write-mode results, empty or unknown changed entries,
    // non-semver versions, malformed or multi-line JSON, and unrelated
    // output stay unparsed.
    for (const bad of [
      '{"version":"0.0.1","changed":[],"matches":false,"check":true}',
      '{"version":"0.0.1","changed":["src/core/x.ts"],"matches":false,"check":true}',
      `{"version":"0.0.1","changed":[${Array.from({ length: 11 }, () => '"package.json"').join(',')}],"matches":false,"check":true}`,
      '{"version":"v0.0.1","changed":["package.json"],"matches":false,"check":true}',
      '{"version":"0.0.1","changed":["package.json"],"matches":true,"check":true}',
      '{"version":"0.0.1","changed":["package.json"],"matches":false,"check":false}',
      '{"version":"0.0.1","changed":"package.json","matches":false,"check":true}',
      '{"unrelated":true}',
      '{\n  "version": "0.0.1",\n  "changed": ["package.json"],\n  "matches": false,\n  "check": true\n}',
      'sync-candidate-version:',
      'prefix sync-candidate-version: not at line start',
    ]) {
      expect(parseBaselineFailures(bad), bad).toEqual([]);
    }
    const secret = 'ghp_' + 'a'.repeat(36);
    expect(parseBaselineFailures(`sync-candidate-version: token ${secret} leaked`)[0]?.excerpt).not.toContain(secret);
  });
  it('groups version-sync failures and attributes them to release metadata', async () => {
    const contents = {
      'scripts/sync-candidate-version.mjs': "import { readFileSync, realpathSync, writeFileSync } from 'node:fs';\nimport { dirname, resolve } from 'node:path';\nimport { fileURLToPath } from 'node:url';\nexport const synced = 1;",
    };
    const report = await analyzeCiBaseline('owner/repo', github({ version: true, contents }).gh);
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    expect(report.groups).toHaveLength(1);
    expect(report.groups[0]).toMatchObject({
      file: 'scripts/sync-candidate-version.mjs',
      names: '(version-sync)',
      testId: 'scripts/sync-candidate-version.mjs > (version-sync)',
      classification: 'shared-baseline',
      action: 'queue-master-fix',
      master: 'fail',
      prs: [1, 2],
    });
    expect(report.groups[0]?.brief).toContain('scripts/sync-candidate-version.mjs > (version-sync)');
    // Every file the gate reads is an input: touching any one -- or the gate
    // script itself -- is PR-caused.
    for (const touched of ['package.json', 'package-lock.json', 'server.json', 'desktop/src-tauri/Cargo.toml', 'docs/QUICKSTART.md', 'scripts/sync-candidate-version.mjs']) {
      const caused = await analyzeCiBaseline('owner/repo', github({ version: true, touched, contents }).gh);
      expect(caused.groups[0]?.action, touched).toBe('pr-caused');
    }
    // The vitest harness ambient set cannot reach this gate: runner configs,
    // setup files, toolchain configs and the pnpm lockfile are not inputs.
    for (const touched of ['vitest.config.ts', 'tsconfig.json', 'pnpm-lock.yaml', 'test/setup/home.ts', 'docs/internal/x.md']) {
      const shared = await analyzeCiBaseline('owner/repo', github({ version: true, touched, contents }).gh);
      expect(shared.groups[0]?.classification, touched).toBe('shared-baseline');
    }
    // A singleton unaffected failure can never prove a master pass.
    const singleton = await analyzeCiBaseline('owner/repo', github({ version: true, count: 1, pass: true, contents }).gh);
    expect(singleton.groups[0]).toMatchObject({ classification: 'unknown', action: 'unknown' });
  });
  it('parses perf-budget reports as per-target failures', () => {
    const failures = parseBaselineFailures(fixture('perf-shared'));
    expect(failures.map(f => f.testId)).toEqual([
      'perf/budgets.json > (perf-budget) phm-status',
      'perf/budgets.json > (perf-budget) phm-doctor',
    ]);
    expect(failures[0]).toMatchObject({ file: 'perf/budgets.json', names: '(perf-budget) phm-status' });
    expect(failures[0]?.excerpt).toContain('status=fail');
    expect(failures[0]?.excerpt).toContain('median_ms=1042.6');
    expect(failures[0]?.excerpt).toContain('budget_ms=960');
    expect(failures[0]?.excerpt).toContain('delta_pct=8.6');
    expect(failures[1]?.excerpt).toContain('status=error');
    expect(failures[1]?.excerpt).toContain('command exceeded 60000 ms timeout');
    // Timestamped job-log lines parse the same way.
    const stamped = fixture('perf-shared').split('\n').map(l => `2026-01-01T00:00:00.0000000Z ${l}`).join('\n');
    expect(parseBaselineFailures(stamped).map(f => f.testId)).toEqual(failures.map(f => f.testId));
    // Passing reports, skipped-only results, other schemas, malformed or
    // multi-line blocks, absolute or escaping budgets paths, unknown
    // statuses, malformed results and unrelated JSON stay unparsed.
    const report = (results: unknown, extra: Record<string, unknown> = {}) => JSON.stringify({
      schema: 'ashlr.perf-budget-report.v1', ok: false, runner: 'hyperfine', budgets: 'perf/budgets.json', results, ...extra,
    }, null, 2);
    for (const bad of [
      report([{ id: 'phm-status', status: 'pass', stats: { median_ms: 1 }, budget_ms: 2, delta_pct: 0 }], { ok: true }),
      report([{ id: 'phantom-wrapper-warm', status: 'skip', why: 'requires_bin "phantom" is not on PATH' }]),
      report([{ id: 'Bad_ID', status: 'fail' }]),
      report([{ id: 'phm-status', status: 'unknown' }]),
      report([{ status: 'fail' }]),
      report(['not-an-object']),
      report([{ id: 'phm-status', status: 'fail' }], { budgets: '/abs/path.json' }),
      report([{ id: 'phm-status', status: 'fail' }], { budgets: '../escape.json' }),
      report([{ id: 'phm-status', status: 'fail' }], { budgets: 42 }),
      JSON.stringify({ schema: 'other.v1', ok: false, budgets: 'perf/budgets.json', results: [{ id: 'x', status: 'fail' }] }, null, 2),
      '{\n  "schema": "ashlr.perf-budget-report.v1",\n  "ok": false,\n  "budgets": "perf/budgets.json",\n  "results": [\n    {\n      "id": "phm-status",\n      "status": "fail"\n    }\n  ]\n',
      '{"schema":"ashlr.perf-budget-report.v1","ok":false,"budgets":"perf/budgets.json","results":[{"id":"phm-status","status":"fail"}]}',
      '{\n  "unrelated": true\n}',
    ]) {
      expect(parseBaselineFailures(bad), bad.slice(0, 80)).toEqual([]);
    }
    const secret = 'ghp_' + 'a'.repeat(36);
    const leaky = report([{ id: 'phm-status', status: 'error', why: `token ${secret} leaked` }]);
    expect(parseBaselineFailures(leaky)[0]?.excerpt).not.toContain(secret);
  });
  it('groups perf-budget failures per target and attributes gate inputs', async () => {
    const report = await analyzeCiBaseline('owner/repo', github({ perf: true }).gh);
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    expect(report.groups).toHaveLength(2);
    for (const group of report.groups) {
      expect(group).toMatchObject({ file: 'perf/budgets.json', classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', prs: [1, 2] });
      expect(group.testId).toMatch(/^perf\/budgets\.json > \(perf-budget\) phm-(status|doctor)$/);
      expect(group.brief).toContain(group.testId);
    }
    // The budgets spec, the checker and harness scripts, the launcher and
    // the dependency manifests are all direct inputs: touching any one is
    // PR-caused.
    for (const touched of ['perf/budgets.json', 'scripts/perf-budget.mjs', 'scripts/perf-mcp-tools-list.mjs', 'bin/ashlr', 'package.json', 'package-lock.json']) {
      const caused = await analyzeCiBaseline('owner/repo', github({ perf: true, touched }).gh);
      for (const group of caused.groups) expect(group.action, `${touched} -> ${group.testId}`).toBe('pr-caused');
    }
    // The measured CLI graph has no enumerable closure: src/ changes stay
    // unattributed and share the baseline rather than claiming causation.
    for (const touched of ['src/core/status.ts', 'src/cli/index.ts', 'docs/README.md']) {
      const shared = await analyzeCiBaseline('owner/repo', github({ perf: true, touched }).gh);
      for (const group of shared.groups) expect(group.classification, `${touched} -> ${group.testId}`).toBe('shared-baseline');
    }
    // A singleton unaffected failure can never prove a master pass: the
    // report format has no vitest pass line, so it stays unknown.
    const singleton = await analyzeCiBaseline('owner/repo', github({ perf: true, count: 1, pass: true }).gh);
    for (const group of singleton.groups) expect(group).toMatchObject({ classification: 'unknown', action: 'unknown' });
  });
  it('parses dependency-audit npm reports as per-package failures', () => {
    const failures = parseBaselineFailures(fixture('audit-shared'));
    expect(failures.map(f => f.testId)).toEqual([
      'package-lock.json > (dependency-audit) lodash',
      'package-lock.json > (dependency-audit) minimist',
      'src/raycast/package-lock.json > (dependency-audit) tar',
    ]);
    expect(failures[0]).toMatchObject({ file: 'package-lock.json', names: '(dependency-audit) lodash' });
    expect(failures[0]?.excerpt).toContain('lodash severity=high');
    expect(failures[0]?.excerpt).toContain('GHSA-35JH-R3H4-6JHM');
    expect(failures[0]?.excerpt).toContain('lodash vulnerable to Code Injection');
    expect(failures[0]?.excerpt).toContain('fix=4.17.21');
    expect(failures[1]?.excerpt).toContain('fix=available');
    expect(failures[2]).toMatchObject({ file: 'src/raycast/package-lock.json', names: '(dependency-audit) tar' });
    // Timestamped job-log lines parse identically.
    const stamped = fixture('audit-shared').split('\n').map(l => `2026-01-01T00:00:00.0000000Z ${l}`).join('\n');
    expect(parseBaselineFailures(stamped).map(f => f.testId)).toEqual(failures.map(f => f.testId));
  });
  it('filters dependency-audit advisories through the exception fixpoint', () => {
    const invoke = 'bash scripts/npm-audit-with-osv-fallback.sh "root full graph" package-lock.json';
    const auditAdvisory = (id: string) => ({ source: 1, name: 'x', dependency: 'x', title: `advisory ${id}`, url: `https://github.com/advisories/${id}`, severity: 'high', range: '*' });
    const auditVuln = (name: string, via: unknown[]) => ({ name, severity: 'high', isDirect: false, via, effects: [], range: '*', nodes: [`node_modules/${name}`], fixAvailable: true });
    const auditReport = (vulnerabilities: unknown) => JSON.stringify({
      auditReportVersion: 2, vulnerabilities,
      metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 0, total: 1 }, dependencies: { prod: 1, dev: 0, optional: 0, peer: 0, peerOptional: 0, total: 1 } },
    });
    const lodash = { lodash: auditVuln('lodash', [auditAdvisory('GHSA-35jh-r3h4-6jhm')]) };
    const lodashLog = [invoke, auditReport(lodash)].join('\n');
    // Without exceptions the advisory emits; a matching full-graph
    // exception exempts it end to end.
    expect(parseBaselineFailures(lodashLog)).toHaveLength(1);
    const exceptions = [{ id: 'GHSA-35JH-R3H4-6JHM', package: 'lodash', graph: 'full' as const }];
    expect(parseBaselineFailures(lodashLog, undefined, exceptions)).toEqual([]);
    expect(parseBaselineFailures(lodashLog, undefined, null)).toEqual([]);
    // A package vulnerable only through an exempt package is exempt too
    // (the script's cyclic via-string fixpoint).
    const cyclic = {
      'pkg-a': auditVuln('pkg-a', [auditAdvisory('GHSA-aaaa-bbbb-cccc')]),
      'pkg-b': auditVuln('pkg-b', ['pkg-a']),
    };
    const cyclicExceptions = [{ id: 'GHSA-AAAA-BBBB-CCCC', package: 'pkg-a', graph: 'full' as const }];
    expect(parseBaselineFailures([invoke, auditReport(cyclic)].join('\n'), undefined, cyclicExceptions)).toEqual([]);
    // A second unexcepted advisory keeps the package a real failure.
    const mixed = { lodash: auditVuln('lodash', [auditAdvisory('GHSA-35jh-r3h4-6jhm'), auditAdvisory('GHSA-9999-8888-7777')]) };
    expect(parseBaselineFailures([invoke, auditReport(mixed)].join('\n'), undefined, exceptions)).toHaveLength(1);
    // The root production audit never consults exceptions: the same
    // advisory still emits under --omit=dev on the root lockfile.
    const prodInvoke = 'bash scripts/npm-audit-with-osv-fallback.sh "root production graph" package-lock.json --omit=dev';
    const prodFailures = parseBaselineFailures([prodInvoke, auditReport(lodash)].join('\n'), undefined, exceptions);
    expect(prodFailures.map(f => f.testId)).toEqual(['package-lock.json > (dependency-audit) lodash']);
    // The Raycast production audit consults only raycast-production
    // exceptions and reports against the nested lockfile.
    const raycastProdInvoke = 'bash ../../scripts/npm-audit-with-osv-fallback.sh "Raycast production graph" package-lock.json --omit=dev';
    const tar = { tar: auditVuln('tar', [auditAdvisory('GHSA-34x7-hfp2-rc4v')]) };
    const raycastLog = [raycastProdInvoke, auditReport(tar)].join('\n');
    expect(parseBaselineFailures(raycastLog, undefined, [{ id: 'GHSA-34X7-HFP2-RC4V', package: 'tar', graph: 'full' as const }])).toHaveLength(1);
    const raycastFailures = parseBaselineFailures(raycastLog, undefined, [{ id: 'GHSA-34X7-HFP2-RC4V', package: 'tar', graph: 'raycast-production' as const }]);
    expect(raycastFailures).toEqual([]);
    // Pretty-printed reports parse through the column-0 block scan.
    const pretty = JSON.stringify(JSON.parse(auditReport(lodash)), null, 2);
    expect(parseBaselineFailures([invoke, pretty].join('\n'))).toHaveLength(1);
    // Invalid reports, clean reports and unrelated JSON stay unparsed
    // even with a step echo; a valid report with no step echo does too.
    for (const bad of [
      JSON.stringify({ auditReportVersion: 1, vulnerabilities: lodash, metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 0, total: 1 } } }),
      JSON.stringify({ auditReportVersion: 2, vulnerabilities: lodash, metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 'x', critical: 0, total: 1 } } }),
      JSON.stringify({ auditReportVersion: 2, vulnerabilities: [], metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 } } }),
      JSON.stringify({ auditReportVersion: 2, vulnerabilities: {}, metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 } } }),
      // Inconsistent document: packages listed under an all-zero count
      // would have passed the gate's clean check, so it emits nothing.
      JSON.stringify({ auditReportVersion: 2, vulnerabilities: lodash, metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 } } }),
      '{\n  "auditReportVersion": 2,\n  "vulnerabilities": {',
      '{"unrelated":true}',
    ]) {
      expect(parseBaselineFailures([invoke, bad].join('\n')), bad.slice(0, 80)).toEqual([]);
    }
    expect(parseBaselineFailures(auditReport(lodash))).toEqual([]);
  });
  it('parses dependency-audit OSV fallback tables as per-package failures', () => {
    const failures = parseBaselineFailures(fixture('audit-osv'));
    expect(failures.map(f => f.testId)).toEqual([
      'package-lock.json > (dependency-audit) lodash',
      'package-lock.json > (dependency-audit) minimist',
      'src/raycast/package-lock.json > (dependency-audit) tar',
    ]);
    expect(failures[0]).toMatchObject({ file: 'package-lock.json', names: '(dependency-audit) lodash' });
    expect(failures[0]?.excerpt).toContain('lodash ecosystem=npm version=4.17.20 fixed=4.17.21 cvss=7.5');
    expect(failures[0]?.excerpt).toContain('https://osv.dev/GHSA-35jh-r3h4-6jhm');
    // The vuln group's second alias id continues on a blank-cell row and
    // joins the same package's advisory list.
    expect(failures[0]?.excerpt).toContain('https://osv.dev/CVE-2025-99999');
    // The ` (dev)` suffix comes off to match the npm report identity.
    expect(failures[1]).toMatchObject({ file: 'package-lock.json', names: '(dependency-audit) minimist' });
    expect(failures[2]).toMatchObject({ file: 'src/raycast/package-lock.json', names: '(dependency-audit) tar' });
    // Timestamped job-log lines parse identically.
    const stamped = fixture('audit-osv').split('\n').map(l => `2026-01-01T00:00:00.0000000Z ${l}`).join('\n');
    expect(parseBaselineFailures(stamped).map(f => f.testId)).toEqual(failures.map(f => f.testId));
  });
  it('scopes dependency-audit OSV rows to the echoed step and lockfile', () => {
    const invoke = 'bash scripts/npm-audit-with-osv-fallback.sh "root full graph" package-lock.json';
    const row = (pkg: string, source = 'package-lock.json') => `| https://osv.dev/GHSA-aaaa-bbbb-cccc | 7.5  | npm       | ${pkg.padEnd(10)} | 1.0.0   | 1.0.1         | ${source.padEnd(18)} |`;
    const table = (rows: string[]) => [
      '+------+-------+-----------+------------+---------+---------------+--------------------+',
      '| OSV URL | CVSS | Ecosystem | Package    | Version | Fixed Version | Source             |',
      '+------+-------+-----------+------------+---------+---------------+--------------------+',
      ...rows,
      '+------+-------+-----------+------------+---------+---------------+--------------------+',
    ].join('\n');
    // No step echo: the table's lockfile is unattributed and stays unparsed.
    expect(parseBaselineFailures(table([row('lodash')]))).toEqual([]);
    // A Source cell naming another file is not this step's lockfile.
    expect(parseBaselineFailures([invoke, table([row('lodash', 'other-lock.json')])].join('\n'))).toEqual([]);
    // A near-miss header, a rounded-unicode table and malformed rows stay unparsed.
    const nearMiss = table([row('lodash')]).replace('OSV URL', 'OSV LINK ');
    expect(parseBaselineFailures([invoke, nearMiss].join('\n'))).toEqual([]);
    const rounded = [invoke, '╭──────╮', '│ OSV URL │ CVSS │', '╰──────╯', row('lodash')].join('\n');
    expect(parseBaselineFailures(rounded)).toEqual([]);
    const badPackage = `| https://osv.dev/GHSA-aaaa-bbbb-cccc | 7.5  | npm       | bad name!! | 1.0.0   | 1.0.1         | package-lock.json |`;
    expect(parseBaselineFailures([invoke, table([badPackage])].join('\n'))).toEqual([]);
    // OSV rows need no exception list: the scanner applied IgnoredVulns
    // itself, so they still emit when the npm fixpoint cannot run.
    expect(parseBaselineFailures([invoke, table([row('lodash')])].join('\n'), undefined, null).map(f => f.testId))
      .toEqual(['package-lock.json > (dependency-audit) lodash']);
    // Multiple advisories on one package merge into a single group.
    const two = table([row('lodash'), row('lodash').replace('GHSA-aaaa-bbbb-cccc', 'GHSA-dddd-eeee-ffff')]);
    const merged = parseBaselineFailures([invoke, two].join('\n'));
    expect(merged).toHaveLength(1);
    expect(merged[0]?.excerpt).toContain('https://osv.dev/GHSA-aaaa-bbbb-cccc');
    expect(merged[0]?.excerpt).toContain('https://osv.dev/GHSA-dddd-eeee-ffff');
  });
  it('groups dependency-audit failures and attributes lockfile inputs', async () => {
    const contents = { '.github/dependency-audit-exceptions.json': '[]' };
    const report = await analyzeCiBaseline('owner/repo', github({ audit: true, contents }).gh);
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    expect(report.groups).toHaveLength(3);
    for (const group of report.groups) {
      expect(group).toMatchObject({ classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', prs: [1, 2] });
      expect(group.brief).toContain(group.testId);
    }
    expect(report.groups.map(g => g.testId)).toEqual([
      'package-lock.json > (dependency-audit) lodash',
      'package-lock.json > (dependency-audit) minimist',
      'src/raycast/package-lock.json > (dependency-audit) tar',
    ]);
    // Each lockfile's manifest, shrinkwrap, .npmrc, the shared exception
    // file and the gate script are inputs: touching any one is
    // PR-caused for that lockfile's groups only.
    const caused = await analyzeCiBaseline('owner/repo', github({ audit: true, touched: 'package-lock.json', contents }).gh);
    const causedById = new Map(caused.groups.map(g => [g.testId, g.action]));
    expect(causedById.get('package-lock.json > (dependency-audit) lodash')).toBe('pr-caused');
    expect(causedById.get('package-lock.json > (dependency-audit) minimist')).toBe('pr-caused');
    expect(causedById.get('src/raycast/package-lock.json > (dependency-audit) tar')).toBe('queue-master-fix');
    const excused = await analyzeCiBaseline('owner/repo', github({ audit: true, touched: '.github/dependency-audit-exceptions.json', contents }).gh);
    for (const group of excused.groups) expect(group.action).toBe('pr-caused');
    const raycast = await analyzeCiBaseline('owner/repo', github({ audit: true, touched: 'src/raycast/package-lock.json', contents }).gh);
    const raycastById = new Map(raycast.groups.map(g => [g.testId, g.action]));
    expect(raycastById.get('src/raycast/package-lock.json > (dependency-audit) tar')).toBe('pr-caused');
    expect(raycastById.get('package-lock.json > (dependency-audit) lodash')).toBe('queue-master-fix');
    // The vitest harness ambient set cannot reach this gate.
    const ambient = await analyzeCiBaseline('owner/repo', github({ audit: true, touched: 'tsconfig.json', contents }).gh);
    for (const group of ambient.groups) expect(group.classification).toBe('shared-baseline');
    // Master's exception file filters the same reports end to end: a
    // full-graph exception for lodash removes its group everywhere.
    const exceptionFile = JSON.stringify([{ id: 'GHSA-35jh-r3h4-6jhm', package: 'lodash', graph: 'full', expires: '2099-01-01T00:00:00Z', reason: 'accepted risk' }]);
    const filtered = await analyzeCiBaseline('owner/repo', github({ audit: true, contents: { '.github/dependency-audit-exceptions.json': exceptionFile } }).gh);
    expect(filtered.groups.map(g => g.testId)).toEqual([
      'package-lock.json > (dependency-audit) minimist',
      'src/raycast/package-lock.json > (dependency-audit) tar',
    ]);
    // An unreadable or malformed exception file disables audit parsing:
    // the failures stay unknown rather than fabricate coverage.
    for (const badContents of [{ '.github/dependency-audit-exceptions.json': 'not json' }, { '.github/dependency-audit-exceptions.json': '{"not":"an array"}' }]) {
      const broken = await analyzeCiBaseline('owner/repo', github({ audit: true, contents: badContents }).gh);
      expect(broken.groups).toEqual([]);
      expect(broken.freshness.every(p => p.state === 'unknown')).toBe(true);
    }
  });
  it('groups dependency-audit OSV fallback failures and attributes lockfile inputs', async () => {
    const contents = { '.github/dependency-audit-exceptions.json': '[]' };
    const report = await analyzeCiBaseline('owner/repo', github({ auditOsv: true, contents }).gh);
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    expect(report.groups).toHaveLength(3);
    for (const group of report.groups) {
      expect(group).toMatchObject({ classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', prs: [1, 2] });
      expect(group.brief).toContain(group.testId);
    }
    expect(report.groups.map(g => g.testId)).toEqual([
      'package-lock.json > (dependency-audit) lodash',
      'package-lock.json > (dependency-audit) minimist',
      'src/raycast/package-lock.json > (dependency-audit) tar',
    ]);
    // The same closed lockfile input set decides touched for OSV rows.
    const caused = await analyzeCiBaseline('owner/repo', github({ auditOsv: true, touched: 'package-lock.json', contents }).gh);
    const causedById = new Map(caused.groups.map(g => [g.testId, g.action]));
    expect(causedById.get('package-lock.json > (dependency-audit) lodash')).toBe('pr-caused');
    expect(causedById.get('package-lock.json > (dependency-audit) minimist')).toBe('pr-caused');
    expect(causedById.get('src/raycast/package-lock.json > (dependency-audit) tar')).toBe('queue-master-fix');
    const raycast = await analyzeCiBaseline('owner/repo', github({ auditOsv: true, touched: 'src/raycast/package-lock.json', contents }).gh);
    const raycastById = new Map(raycast.groups.map(g => [g.testId, g.action]));
    expect(raycastById.get('src/raycast/package-lock.json > (dependency-audit) tar')).toBe('pr-caused');
    expect(raycastById.get('package-lock.json > (dependency-audit) lodash')).toBe('queue-master-fix');
    // The scanner applied the step's IgnoredVulns config itself, so OSV
    // rows still group when master's exception file is unreadable -- the
    // npm fixpoint is the only audit shape that needs it.
    const broken = await analyzeCiBaseline('owner/repo', github({ auditOsv: true, contents: { '.github/dependency-audit-exceptions.json': 'not json' } }).gh);
    expect(broken.groups.map(g => g.testId)).toEqual(report.groups.map(g => g.testId));
  });
  it('parses dependency-audit cargo-audit blocks as per-crate failures', () => {
    const failures = parseBaselineFailures(fixture('audit-cargo'));
    expect(failures.map(f => f.testId)).toEqual([
      'desktop/src-tauri/Cargo.lock > (dependency-audit) base64',
      'desktop/src-tauri/Cargo.lock > (dependency-audit) rustls',
    ]);
    expect(failures[0]).toMatchObject({ file: 'desktop/src-tauri/Cargo.lock', names: '(dependency-audit) base64' });
    expect(failures[0]?.excerpt).toContain('base64 version=0.5.1 id=RUSTSEC-2017-0004');
    expect(failures[0]?.excerpt).toContain('https://rustsec.org/advisories/RUSTSEC-2017-0004');
    expect(failures[1]?.excerpt).toContain('rustls version=0.23.18 id=GHSA-6g7w-8wpp-frhj severity=7.5 (high)');
    expect(failures[1]?.excerpt).toContain('https://github.com/advisories/GHSA-6g7w-8wpp-frhj');
    // The unmaintained warning block prints but never fails the step, so
    // it emits no group.
    expect(failures.some(f => f.testId.includes('old-macros'))).toBe(false);
    // Timestamped job-log lines parse identically.
    const stamped = fixture('audit-cargo').split('\n').map(l => `2026-01-01T00:00:00.0000000Z ${l}`).join('\n');
    expect(parseBaselineFailures(stamped).map(f => f.testId)).toEqual(failures.map(f => f.testId));
  });
  it('scopes dependency-audit cargo-audit blocks to the echoed step and lockfile', () => {
    const invoke = 'cargo-audit audit --file desktop/src-tauri/Cargo.lock --ignore RUSTSEC-2024-0429';
    const block = (crate: string, id: string) => [
      `Crate:    ${crate}`,
      'Version:  1.0.0',
      `ID:       ${id}`,
      `URL:      https://rustsec.org/advisories/${id}`,
      'Solution: Upgrade to >=1.0.1 (patched)',
      '',
      'Dependency tree:',
      `${crate} v1.0.0`,
      '',
    ].join('\n');
    // No step echo: the blocks' lockfile is unattributed and stays unparsed.
    expect(parseBaselineFailures(block('foo', 'RUSTSEC-2020-0001'))).toEqual([]);
    // `cargo audit` without the `-audit` binary name is not this step.
    expect(parseBaselineFailures([`cargo audit --file desktop/src-tauri/Cargo.lock`, block('foo', 'RUSTSEC-2020-0001')].join('\n'))).toEqual([]);
    // Absolute and parent-escaping --file arguments cannot be attributed.
    for (const arg of ['/etc/Cargo.lock', '../Cargo.lock', 'desktop/../Cargo.lock']) {
      expect(parseBaselineFailures([`cargo-audit audit --file ${arg}`, block('foo', 'RUSTSEC-2020-0001')].join('\n'))).toEqual([]);
    }
    // Blocks missing a crate or advisory id, malformed names and ids, and
    // warning blocks stay unparsed -- a warning keeps its advisory fields
    // but the `Warning:` label marks it non-fatal.
    const noId = block('foo', 'RUSTSEC-2020-0001').replace(/^ID:.*\n/m, '');
    expect(parseBaselineFailures([invoke, noId].join('\n'))).toEqual([]);
    const badId = block('foo', 'NOT-AN-ID');
    expect(parseBaselineFailures([invoke, badId].join('\n'))).toEqual([]);
    const badCrate = block('bad crate!!', 'RUSTSEC-2020-0001');
    expect(parseBaselineFailures([invoke, badCrate].join('\n'))).toEqual([]);
    const warning = [invoke, 'Crate:    foo', 'Version:  1.0.0', 'Warning:  unmaintained', 'ID:       RUSTSEC-2020-0001', 'URL:      https://rustsec.org/advisories/RUSTSEC-2020-0001', 'Solution: No safe upgrade is available!', ''].join('\n');
    expect(parseBaselineFailures(warning)).toEqual([]);
    // A cargo step followed by another audit step rebinds cleanly: the
    // earlier crate keeps its own lockfile identity.
    const two = [invoke, block('foo', 'RUSTSEC-2020-0001'), 'bash scripts/npm-audit-with-osv-fallback.sh "root full graph" package-lock.json'].join('\n');
    expect(parseBaselineFailures(two).map(f => f.testId)).toEqual(['desktop/src-tauri/Cargo.lock > (dependency-audit) foo']);
  });
  it('groups dependency-audit cargo-audit failures and attributes lockfile inputs', async () => {
    const report = await analyzeCiBaseline('owner/repo', github({ cargoAudit: true }).gh);
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    expect(report.groups).toHaveLength(2);
    for (const group of report.groups) {
      expect(group).toMatchObject({ classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', prs: [1, 2] });
      expect(group.brief).toContain(group.testId);
    }
    expect(report.groups.map(g => g.testId)).toEqual([
      'desktop/src-tauri/Cargo.lock > (dependency-audit) base64',
      'desktop/src-tauri/Cargo.lock > (dependency-audit) rustls',
    ]);
    // The lockfile, its manifest and the workflow carrying the step's
    // flags are the closed input set: touching any one is PR-caused.
    for (const touched of ['desktop/src-tauri/Cargo.lock', 'desktop/src-tauri/Cargo.toml', '.github/workflows/dependency-audit.yml']) {
      const caused = await analyzeCiBaseline('owner/repo', github({ cargoAudit: true, touched }).gh);
      for (const group of caused.groups) expect(group.action).toBe('pr-caused');
    }
    // The npm lockfiles' inputs do not reach this gate, and the vitest
    // harness ambient set cannot either.
    for (const touched of ['package-lock.json', 'package.json', 'tsconfig.json']) {
      const ambient = await analyzeCiBaseline('owner/repo', github({ cargoAudit: true, touched }).gh);
      for (const group of ambient.groups) expect(group.classification).toBe('shared-baseline');
    }
    // cargo-audit applies --ignore itself, so the groups emit even when
    // master's exception file is unreadable -- no fixpoint runs here.
    const broken = await analyzeCiBaseline('owner/repo', github({ cargoAudit: true, contents: { '.github/dependency-audit-exceptions.json': 'not json' } }).gh);
    expect(broken.groups.map(g => g.testId)).toEqual(report.groups.map(g => g.testId));
  });



  it('parses cargo-audit vulnerability verdicts per audit run', () => {
    const failures = parseBaselineFailures(fixture('cargo-audit'), 'owner/repo');
    expect(failures.map(f => f.testId)).toEqual(['desktop/src-tauri/Cargo.lock > (dependency-audit) cargo-audit']);
    expect(failures[0]).toMatchObject({ file: 'desktop/src-tauri/Cargo.lock', names: '(dependency-audit) cargo-audit' });
    expect(failures[0]?.excerpt).toContain('error: 2 vulnerabilities found!');
    expect(failures[0]?.excerpt).toContain('ID: RUSTSEC-2020-0071');
    expect(failures[0]?.excerpt).toContain('ID: RUSTSEC-2023-0071');
    // Timestamped job-log lines parse identically.
    const stamped = fixture('cargo-audit').split('\n').map(l => `2026-01-01T00:00:00.0000000Z ${l}`).join('\n');
    expect(parseBaselineFailures(stamped, 'owner/repo').map(f => f.testId)).toEqual(failures.map(f => f.testId));
    // The singular verdict, the `cargo audit` spelling and a bare script
    // echo (no ##[group]Run header) parse the same way.
    for (const log of [
      'cargo audit --file desktop/src-tauri/Cargo.lock\nID:        RUSTSEC-2020-0071\nerror: 1 vulnerability found!',
      'cargo-audit audit --file desktop/src-tauri/Cargo.lock --ignore RUSTSEC-2024-0429\nerror: 9 vulnerabilities found!',
    ]) {
      expect(parseBaselineFailures(log, 'owner/repo').map(f => f.testId), log.slice(0, 40)).toEqual(['desktop/src-tauri/Cargo.lock > (dependency-audit) cargo-audit']);
    }
    // A verdict with no advisory ids still groups: the count line is the
    // failure identity.
    expect(parseBaselineFailures('cargo-audit audit --file desktop/src-tauri/Cargo.lock\nerror: 1 vulnerability found!', 'owner/repo')).toHaveLength(1);
    // Warning summaries, advisory-fetch and other `error:` diagnostics,
    // a verdict with no preceding audit invocation, unsafe --file values
    // and the pinned-archive download checks stay unparsed.
    for (const bad of [
      'cargo-audit audit --file desktop/src-tauri/Cargo.lock\nwarning: 12 allowed warnings found',
      'cargo-audit audit --file desktop/src-tauri/Cargo.lock\nerror: failed to fetch advisory database',
      'error: 1 vulnerability found!',
      'cargo-audit audit --file ../outside/Cargo.lock\nerror: 1 vulnerability found!',
      'cargo-audit audit --file /abs/Cargo.lock\nerror: 1 vulnerability found!',
      'cargo-audit audit --file -\nerror: 1 vulnerability found!',
      'cargo-audit.tgz: FAILED',
      'cargo-audit audit --file desktop/src-tauri/Cargo.lock\nerror: 1 vulnerability found',
    ]) {
      expect(parseBaselineFailures(bad, 'owner/repo'), bad.slice(0, 60)).toEqual([]);
    }
    // A second audit step's group boundary ends the first run's window:
    // a verdict echoed after a new ##[group] without its own invocation
    // stays unattributed.
    const twoRuns = [
      'cargo-audit audit --file desktop/src-tauri/Cargo.lock',
      'warning: 3 allowed warnings found',
      '##[group]Run echo done',
      'error: 1 vulnerability found!',
    ].join('\n');
    expect(parseBaselineFailures(twoRuns, 'owner/repo')).toEqual([]);
    const secret = 'ghp_' + 'a'.repeat(36);
    const leaky = parseBaselineFailures(`cargo-audit audit --file desktop/src-tauri/Cargo.lock\nID:        RUSTSEC-2020-0071 ${secret}\nerror: 1 vulnerability found!`, 'owner/repo');
    expect(leaky[0]?.excerpt).not.toContain(secret);
  });
  it('groups cargo-audit failures and attributes the lockfile input set', async () => {
    // Minimal gh double: two distinct PR heads plus a failing master run,
    // each with its own cargo-audit job log. The audit leg needs no exception file
    // or harness discovery, so contents calls only see the exceptions
    // lookup (absent -> no exceptions).
    const masterSha = 'a'.repeat(40), headSha = 'b'.repeat(40), secondHeadSha = 'd'.repeat(40);
    const auditLog = (sha: string) => `/usr/bin/git log -1 --format=%H\n${sha}\n${fixture('cargo-audit')}`;
    const cargoGithub = (touched: string) => {
      const gh: CloudGh = async args => {
        const endpoint = args[1] ?? '';
        const secondPr = endpoint.includes('branch=second-feature') || endpoint.includes('/runs/3/');
        const prHeadSha = secondPr ? secondHeadSha : headSha;
        const json = (value: unknown) => ({ ok: true, stdout: JSON.stringify(value), stderr: '' });
        const text = (stdout: string) => ({ ok: true, stdout, stderr: '' });
        if (args[0] === 'pr') return json([{ number: 1, headRefOid: headSha, headRefName: 'feature', files: [{ path: touched }] }, { number: 2, headRefOid: secondHeadSha, headRefName: 'second-feature', files: [{ path: touched }] }]);
        if (endpoint.includes('/branches/')) return json({ commit: { sha: masterSha } });
        if (endpoint.includes('/actions/runs?head_sha=')) return json({ total_count: 1, workflow_runs: [{ id: 1, workflow_id: 1, status: 'completed', head_sha: masterSha, conclusion: 'failure' }] });
        if (endpoint.includes('/actions/runs?branch=')) return json({ total_count: 1, workflow_runs: [{ id: secondPr ? 3 : 2, workflow_id: 1, status: 'completed', head_sha: prHeadSha, conclusion: 'failure' }] });
        if (endpoint.includes('/jobs?')) return json({ total_count: 1, jobs: [{ id: endpoint.includes('/runs/1/') ? 10 : secondPr ? 30 : 20, conclusion: 'failure', head_sha: endpoint.includes('/runs/1/') ? masterSha : prHeadSha }] });
        if (endpoint.includes('/jobs/10/logs')) return text(auditLog(masterSha));
        if (endpoint.includes('/jobs/20/logs')) return text(auditLog(headSha));
        if (endpoint.includes('/jobs/30/logs')) return text(auditLog(secondHeadSha));
        if (endpoint.includes('/contents/')) return { ok: false, stdout: '', stderr: 'HTTP 404: Not Found' };
        throw new Error(`unexpected call ${args.join(' ')}`);
      };
      return gh;
    };
    const report = await analyzeCiBaseline('owner/repo', cargoGithub('docs/README.md'));
    expect(report.freshness.map(p => [p.state, p.head])).toEqual([['fresh', headSha], ['fresh', secondHeadSha]]);
    expect(report.groups).toHaveLength(1);
    expect(report.groups[0]).toMatchObject({
      testId: 'desktop/src-tauri/Cargo.lock > (dependency-audit) cargo-audit',
      classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', prs: [1, 2],
      unaffectedPrs: [1, 2],
    });
    expect(report.groups[0]?.runs).toEqual([
      { pr: 1, head: headSha, runId: 2 }, { pr: 2, head: secondHeadSha, runId: 3 },
    ]);
    expect(report.groups[0]?.brief).toContain('desktop/src-tauri/Cargo.lock > (dependency-audit) cargo-audit');
    // The lockfile, its manifest and the audit workflow are pr-caused;
    // unrelated manifest and test-infra changes stay shared-baseline.
    for (const [touched, action] of [
      ['desktop/src-tauri/Cargo.lock', 'pr-caused'],
      ['desktop/src-tauri/Cargo.toml', 'pr-caused'],
      ['.github/workflows/dependency-audit.yml', 'pr-caused'],
      ['package.json', 'queue-master-fix'],
      ['test/example.test.ts', 'queue-master-fix'],
    ] as const) {
      const caused = await analyzeCiBaseline('owner/repo', cargoGithub(touched));
      expect(caused.groups[0]?.action, touched).toBe(action);
    }
  });
  it('parses pack-smoke and hosted-artifact refusals as gate failures', () => {
    const failures = parseBaselineFailures(fixture('pack-shared'));
    expect(failures.map(f => f.testId)).toEqual([
      '.github/scripts/ci-pack-smoke.mjs > (pack-smoke)',
      'scripts/hosted-build-artifact.mjs > (hosted-artifact)',
    ]);
    expect(failures[0]).toMatchObject({ file: '.github/scripts/ci-pack-smoke.mjs', names: '(pack-smoke)' });
    expect(failures[0]?.excerpt).toContain('pack smoke refused: source changed after build:');
    expect(failures[1]).toMatchObject({ file: 'scripts/hosted-build-artifact.mjs', names: '(hosted-artifact)' });
    expect(failures[1]?.excerpt).toContain('hosted artifact refused: missing built artifact');
    // The drift list continuing under the refusal header is not a second
    // identity and stays out of the excerpt.
    expect(failures[0]?.excerpt).not.toContain('ci-baseline.ts');
    // Timestamped job-log lines parse identically.
    const stamped = fixture('pack-shared').split('\n').map(l => `2026-01-01T00:00:00.0000000Z ${l}`).join('\n');
    expect(parseBaselineFailures(stamped).map(f => f.testId)).toEqual(failures.map(f => f.testId));
    // Release-only refusals, empty messages, non-prefixed assert output and
    // unrelated lines stay unparsed.
    for (const bad of [
      'release smoke refused: tarball missing',
      'isolated release tree refused: source drift',
      'Offline partition comparison refused: corpus unreadable',
      'pack smoke refused:',
      'pack smoke refused:   ',
      'AssertionError [ERR_ASSERTION]: expected one npm pack result',
      'same-runner release input refused: verification_failed',
    ]) {
      expect(parseBaselineFailures(bad), bad).toEqual([]);
    }
    const secret = 'ghp_' + 'a'.repeat(36);
    expect(parseBaselineFailures(`pack smoke refused: token ${secret} leaked`)[0]?.excerpt).not.toContain(secret);
  });
  it('groups pack-smoke and artifact failures and attributes gate inputs', async () => {
    const contents = {
      '.github/scripts/ci-pack-smoke.mjs': "import assert from 'node:assert/strict';\nimport { createBuildIdentity } from '../../scripts/build-identity.mjs';\nimport { sourceDrift } from '../../scripts/release-isolated-tree.mjs';",
      'scripts/build-identity.mjs': "import { spawnSync } from 'node:child_process';",
      'scripts/release-isolated-tree.mjs': "import { undeclaredBuildOutputs } from './build-outputs.mjs';",
      'scripts/build-outputs.mjs': "import { existsSync } from 'node:fs';",
      'scripts/hosted-build-artifact.mjs': "import assert from 'node:assert/strict';\nimport { observeBuild } from '../.github/scripts/ci-pack-smoke.mjs';",
    };
    const report = await analyzeCiBaseline('owner/repo', github({ pack: true, contents }).gh);
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    expect(report.groups).toHaveLength(2);
    expect(report.groups.map(g => g.testId)).toEqual([
      '.github/scripts/ci-pack-smoke.mjs > (pack-smoke)',
      'scripts/hosted-build-artifact.mjs > (hosted-artifact)',
    ]);
    for (const group of report.groups) {
      expect(group).toMatchObject({ classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', prs: [1, 2] });
      expect(group.brief).toContain(group.testId);
    }
    // The gate scripts and their direct manifest inputs are PR-caused; the
    // measured dist/ graph and the vitest harness ambient set cannot reach
    // these plain-script gates, so unrelated changes share the baseline.
    const packInputs = ['package.json', '.github/scripts/ci-pack-smoke.mjs', 'scripts/build-identity.mjs', 'scripts/release-isolated-tree.mjs', 'scripts/build-outputs.mjs'];
    for (const touched of packInputs) {
      const caused = await analyzeCiBaseline('owner/repo', github({ pack: true, touched, contents }).gh);
      const packGroup = caused.groups.find(g => g.testId === '.github/scripts/ci-pack-smoke.mjs > (pack-smoke)');
      expect(packGroup?.action, touched).toBe('pr-caused');
    }
    const artifactInputs = ['package.json', 'package-lock.json', 'scripts/hosted-build-artifact.mjs', '.github/scripts/ci-pack-smoke.mjs'];
    for (const touched of artifactInputs) {
      const caused = await analyzeCiBaseline('owner/repo', github({ pack: true, touched, contents }).gh);
      const artifactGroup = caused.groups.find(g => g.testId === 'scripts/hosted-build-artifact.mjs > (hosted-artifact)');
      expect(artifactGroup?.action, touched).toBe('pr-caused');
    }
    for (const touched of ['src/core/status.ts', 'tsconfig.json', 'vitest.config.ts', 'test/setup/home.ts', 'docs/README.md']) {
      const shared = await analyzeCiBaseline('owner/repo', github({ pack: true, touched, contents }).gh);
      for (const group of shared.groups) expect(group.classification, `${touched} -> ${group.testId}`).toBe('shared-baseline');
    }
    // A singleton unaffected failure can never prove a master pass.
    const singleton = await analyzeCiBaseline('owner/repo', github({ pack: true, count: 1, pass: true, contents }).gh);
    for (const group of singleton.groups) expect(group).toMatchObject({ classification: 'unknown', action: 'unknown' });
  });
  it('parses secret-shape, secret-scan and version-provenance gate failures', () => {
    const failures = parseBaselineFailures(fixture('trust-shared'));
    expect(failures.map(f => f.testId)).toEqual([
      '.github/tests/secret-shape/scrub.pl > (secret-shape)',
      '.github/workflows/ci.yml > (secret-scan)',
      '.github/scripts/release-version-provenance.mjs > (version-provenance)',
    ]);
    expect(failures[0]).toMatchObject({ file: '.github/tests/secret-shape/scrub.pl', names: '(secret-shape)' });
    expect(failures[0]?.excerpt).toBe('3 allowed=1');
    expect(failures[1]).toMatchObject({ file: '.github/workflows/ci.yml', names: '(secret-scan)' });
    expect(failures[1]?.excerpt).toContain('leaks found: 2');
    expect(failures[2]).toMatchObject({ file: '.github/scripts/release-version-provenance.mjs', names: '(version-provenance)' });
    expect(failures[2]?.excerpt).toContain('Only the release-please PR may change the release version');
    // Timestamped job-log lines parse identically.
    const stamped = fixture('trust-shared').split('\n').map(l => `2026-01-01T00:00:00.0000000Z ${l}`).join('\n');
    expect(parseBaselineFailures(stamped).map(f => f.testId)).toEqual(failures.map(f => f.testId));
    // The gate-malfunction line groups under the same provenance identity.
    const malfunction = parseBaselineFailures('release version provenance check failed: merge base unavailable');
    expect(malfunction.map(f => f.testId)).toEqual(['.github/scripts/release-version-provenance.mjs > (version-provenance)']);
    // Clean scans, zero counts, the provenance pass line and unrelated
    // error annotations stay unparsed.
    for (const bad of [
      '0 allowed=0',
      '0 allowed=3',
      '2',
      'allowed=2',
      'no leaks found',
      'leaks found: 0',
      'release version provenance: version-unchanged',
      'release version provenance: release-please-pr',
      'release version provenance check failed:',
      '::error::unrelated workflow command failure',
      '::error::package.json version 1 -> 2',
      'Error: Secret scan (diff) concluded failure',
    ]) {
      expect(parseBaselineFailures(bad), bad).toEqual([]);
    }
  });
  it('parses trust-gate bootstrap failures under their own identities', () => {
    const failures = parseBaselineFailures(fixture('trust-gate-shared'));
    expect(failures.map(f => f.testId)).toEqual([
      '.github/workflows/ci.yml > (secret-shape-gate)',
      '.github/workflows/ci.yml > (secret-scan-gate)',
    ]);
    expect(failures[0]).toMatchObject({ file: '.github/workflows/ci.yml', names: '(secret-shape-gate)' });
    expect(failures[0]?.excerpt).toContain('scrub.pl: FAILED');
    expect(failures[1]).toMatchObject({ file: '.github/workflows/ci.yml', names: '(secret-scan-gate)' });
    expect(failures[1]?.excerpt).toContain('gitleaks.tar.gz: FAILED');
    // The fail-closed base refusal, unreadable checklist targets and the
    // scanner's own fatal diagnostics group under the same gate identities.
    for (const [line, id] of [
      ['secret-shape base is missing', '.github/workflows/ci.yml > (secret-shape-gate)'],
      ['.github/tests/secret-shape/scrub.pl: FAILED open or read', '.github/workflows/ci.yml > (secret-shape-gate)'],
      ['syntax error at .github/tests/secret-shape/scrub.pl line 12, near "my $x ="', '.github/workflows/ci.yml > (secret-shape-gate)'],
      ['BEGIN failed--compilation aborted at .github/tests/secret-shape/scrub.pl line 12.', '.github/workflows/ci.yml > (secret-shape-gate)'],
      ['Execution of .github/tests/secret-shape/scrub.pl aborted due to compilation errors.', '.github/workflows/ci.yml > (secret-shape-gate)'],
      ['Global symbol "$n" requires explicit package name at .github/tests/secret-shape/scrub.pl line 12.', '.github/workflows/ci.yml > (secret-shape-gate)'],
      ['secret scan refused an incomplete commit range', '.github/workflows/ci.yml > (secret-scan-gate)'],
    ] as const) {
      expect(parseBaselineFailures(line).map(f => f.testId), line).toEqual([id]);
    }
    // Timestamped job-log lines parse identically.
    const stamped = fixture('trust-gate-shared').split('\n').map(l => `2026-01-01T00:00:00.0000000Z ${l}`).join('\n');
    expect(parseBaselineFailures(stamped).map(f => f.testId)).toEqual(failures.map(f => f.testId));
    // The WARNING summary alone, OK check lines, other workflows' pinned
    // archives, non-fatal perl warnings, diagnostics naming other files
    // and partial refusals stay unparsed.
    for (const bad of [
      'sha256sum: WARNING: 1 computed checksum did NOT match',
      '.github/tests/secret-shape/scrub.pl: OK',
      'cargo-audit.tgz: FAILED',
      '/home/runner/work/_temp/osv-scanner-download: FAILED',
      'syntax error at scripts/other-tool.pl line 2',
      'Unquoted string "foo" may clash with future reserved word at .github/tests/secret-shape/scrub.pl line 3.',
      'Name "x" used only once at .github/tests/secret-shape/scrub.pl line 3.',
      'secret scan refused',
      'secret scan refused an incomplete commit range extra',
    ]) {
      expect(parseBaselineFailures(bad), bad).toEqual([]);
    }
  });
  it('groups trust-gate failures and attributes each gate its own inputs', async () => {
    const contents = {
      '.github/scripts/release-version-provenance.mjs': "import { execFileSync } from 'node:child_process';\nimport { resolve } from 'node:path';\nimport { fileURLToPath } from 'node:url';",
      'package.json': '{"version":"3.30.49"}',
      '.release-please-manifest.json': '{".":"3.30.49"}',
    };
    const report = await analyzeCiBaseline('owner/repo', github({ trust: true, contents }).gh);
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    expect(report.groups).toHaveLength(3);
    expect(report.groups.map(g => g.testId)).toEqual([
      '.github/scripts/release-version-provenance.mjs > (version-provenance)',
      '.github/tests/secret-shape/scrub.pl > (secret-shape)',
      '.github/workflows/ci.yml > (secret-scan)',
    ]);
    for (const group of report.groups) {
      expect(group).toMatchObject({ classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', prs: [1, 2] });
      expect(group.brief).toContain(group.testId);
    }
    // Each gate's own definition file is PR-caused for that group only.
    for (const [touched, id] of [
      ['.github/tests/secret-shape/scrub.pl', '.github/tests/secret-shape/scrub.pl > (secret-shape)'],
      ['.github/workflows/ci.yml', '.github/workflows/ci.yml > (secret-scan)'],
      ['package.json', '.github/scripts/release-version-provenance.mjs > (version-provenance)'],
      ['.release-please-manifest.json', '.github/scripts/release-version-provenance.mjs > (version-provenance)'],
      ['.github/scripts/release-version-provenance.mjs', '.github/scripts/release-version-provenance.mjs > (version-provenance)'],
    ] as const) {
      const caused = await analyzeCiBaseline('owner/repo', github({ trust: true, touched, contents }).gh);
      const byId = new Map(caused.groups.map(g => [g.testId, g.action]));
      expect(byId.get(id), touched).toBe('pr-caused');
    }
    // The vitest harness ambient set cannot reach any of these gates, and an
    // unrelated PR touching only toolchain config stays shared-baseline.
    for (const touched of ['tsconfig.json', 'vitest.config.ts', 'src/core/status.ts', 'docs/README.md']) {
      const shared = await analyzeCiBaseline('owner/repo', github({ trust: true, touched, contents }).gh);
      for (const group of shared.groups) expect(group.classification, `${touched} -> ${group.testId}`).toBe('shared-baseline');
    }
    // Without the gate script's contents its dependency closure cannot be
    // proved, so the provenance group stays unknown while the two scanner
    // gates (whose inputs need no fetch) still classify.
    const partial = await analyzeCiBaseline('owner/repo', github({ trust: true, contents: { 'package.json': '{}', '.release-please-manifest.json': '{}' } }).gh);
    const partialById = new Map(partial.groups.map(g => [g.testId, g.classification]));
    expect(partialById.get('.github/scripts/release-version-provenance.mjs > (version-provenance)')).toBe('unknown');
    expect(partialById.get('.github/tests/secret-shape/scrub.pl > (secret-shape)')).toBe('shared-baseline');
    expect(partialById.get('.github/workflows/ci.yml > (secret-scan)')).toBe('shared-baseline');
    // A singleton unaffected failure can never prove a master pass.
    const singleton = await analyzeCiBaseline('owner/repo', github({ trust: true, count: 1, pass: true, contents }).gh);
    for (const group of singleton.groups) expect(group).toMatchObject({ classification: 'unknown', action: 'unknown' });
  });
  it('groups trust-gate bootstrap failures under their own closed inputs', async () => {
    const report = await analyzeCiBaseline('owner/repo', github({ trustGate: true, contents: {} }).gh);
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    expect(report.groups.map(g => g.testId)).toEqual([
      '.github/workflows/ci.yml > (secret-scan-gate)',
      '.github/workflows/ci.yml > (secret-shape-gate)',
    ]);
    for (const group of report.groups) {
      expect(group).toMatchObject({ classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', prs: [1, 2] });
      expect(group.brief).toContain(group.testId);
    }
    // The workflow definition is an input to both gates.
    const workflow = await analyzeCiBaseline('owner/repo', github({ trustGate: true, touched: '.github/workflows/ci.yml', contents: {} }).gh);
    for (const group of workflow.groups) expect(group.action, group.testId).toBe('pr-caused');
    // Each gate's own executed files are pr-caused for that group only.
    const shapeCaused = await analyzeCiBaseline('owner/repo', github({ trustGate: true, touched: '.github/tests/secret-shape/scrub.pl', contents: {} }).gh);
    const shapeById = new Map(shapeCaused.groups.map(g => [g.testId, g.classification]));
    expect(shapeById.get('.github/workflows/ci.yml > (secret-shape-gate)')).toBe('pr-caused');
    expect(shapeById.get('.github/workflows/ci.yml > (secret-scan-gate)')).toBe('shared-baseline');
    const scanCaused = await analyzeCiBaseline('owner/repo', github({ trustGate: true, touched: '.github/scripts/ci-fetch-range.mjs', contents: {} }).gh);
    const scanById = new Map(scanCaused.groups.map(g => [g.testId, g.classification]));
    expect(scanById.get('.github/workflows/ci.yml > (secret-scan-gate)')).toBe('pr-caused');
    expect(scanById.get('.github/workflows/ci.yml > (secret-shape-gate)')).toBe('shared-baseline');
    // The vitest harness ambient set cannot reach these gates either.
    for (const touched of ['tsconfig.json', 'vitest.config.ts', 'src/core/status.ts', 'docs/README.md']) {
      const shared = await analyzeCiBaseline('owner/repo', github({ trustGate: true, touched, contents: {} }).gh);
      for (const group of shared.groups) expect(group.classification, `${touched} -> ${group.testId}`).toBe('shared-baseline');
    }
    // A singleton unaffected failure can never prove a master pass.
    const singleton = await analyzeCiBaseline('owner/repo', github({ trustGate: true, count: 1, pass: true, contents: {} }).gh);
    for (const group of singleton.groups) expect(group).toMatchObject({ classification: 'unknown', action: 'unknown' });
  });
  it('parses ci.yml helper-gate step failures', () => {
    const failures = parseBaselineFailures(fixture('script-shared'), 'owner/repo');
    expect(failures.map(f => f.testId)).toEqual([
      '.github/tests/ci-fast-select.test.mjs > warm sparse checkout',
      '.github/scripts/ci-fetch-range.mjs > (fetch-range)',
      '.github/scripts/ci-fast-inputs.mjs > (fast-inputs)',
      '.github/scripts/ci-mcp-selection.mjs > (mcp-selection)',
    ]);
    expect(failures[1]).toMatchObject({ file: '.github/scripts/ci-fetch-range.mjs', names: '(fetch-range)' });
    expect(failures[1]?.excerpt).toContain('pull request base is missing');
    expect(failures[2]).toMatchObject({ file: '.github/scripts/ci-fast-inputs.mjs', names: '(fast-inputs)' });
    expect(failures[2]?.excerpt).toContain('tests needs the plan file');
    expect(failures[3]).toMatchObject({ file: '.github/scripts/ci-mcp-selection.mjs', names: '(mcp-selection)' });
    expect(failures[3]?.excerpt).toContain('MCP test selection failed: merge base unavailable');
    // The whitelisted ci-fast-select step's companion TAP failure suppresses
    // its gate group; the TAP failure is the only evidence and stays
    // TAP-owned.
    expect(failures.some(f => f.file === '.github/scripts/ci-fast-select.mjs')).toBe(false);
    // Timestamped job-log lines parse identically.
    const stamped = fixture('script-shared').split('\n').map(l => `2026-01-01T00:00:00.0000000Z ${l}`).join('\n');
    expect(parseBaselineFailures(stamped, 'owner/repo').map(f => f.testId)).toEqual(failures.map(f => f.testId));
    const secret = 'ghp_' + 'a'.repeat(36);
    const leaky = [
      '##[group]Run node .github/scripts/ci-fetch-range.mjs',
      'node .github/scripts/ci-fetch-range.mjs',
      'shell: /usr/bin/bash -e {0}',
      '##[endgroup]',
      `fatal: token ${secret} rejected`,
      '##[error]Process completed with exit code 1.',
    ].join('\n');
    expect(parseBaselineFailures(leaky)[0]?.excerpt).not.toContain(secret);
  });
  it('parses OS-lane classifier step failures', () => {
    const failures = parseBaselineFailures(fixture('script-os'), 'owner/repo');
    expect(failures.map(f => f.testId)).toEqual([
      '.github/scripts/ci-os-paths.mjs > (os-paths)',
      '.github/scripts/ci-os-typecheck.mjs > (os-typecheck)',
    ]);
    expect(failures[0]).toMatchObject({ file: '.github/scripts/ci-os-paths.mjs', names: '(os-paths)' });
    expect(failures[0]?.excerpt).toContain('checkout does not match head');
    expect(failures[1]).toMatchObject({ file: '.github/scripts/ci-os-typecheck.mjs', names: '(os-typecheck)' });
    expect(failures[1]?.excerpt).toContain('unknown typecheck project set');
    // Timestamped job-log lines parse identically.
    const stamped = fixture('script-os').split('\n').map(l => `2026-01-01T00:00:00.0000000Z ${l}`).join('\n');
    expect(parseBaselineFailures(stamped, 'owner/repo').map(f => f.testId)).toEqual(failures.map(f => f.testId));
  });
  it('suppresses the os-typecheck gate group when the step owns tsc diagnostics', () => {
    // ci-os-typecheck shells out to the no-emit check: a real typecheck
    // failure prints tsc diagnostics that already group per file under
    // (typecheck), so the step marker must not also emit (os-typecheck).
    const step = [
      '##[group]Run node .github/scripts/ci-os-typecheck.mjs',
      'node .github/scripts/ci-os-typecheck.mjs',
      'shell: /usr/bin/bash -e {0}',
      'env:',
      '  PROJECTS: both',
      '##[endgroup]',
      'src/core/foo.ts(41,9): error TS2322: Type \'string\' is not assignable to type \'number\'.',
      '##[error]Process completed with exit code 1.',
    ].join('\n');
    expect(parseBaselineFailures(step, 'owner/repo').map(f => f.testId)).toEqual(['src/core/foo.ts > (typecheck)']);
  });


  it('attributes ci-fast-select script crashes its companion test does not own', () => {
    // The fast-gate "Select affected tests" step pairs the script with its
    // node --test companion: a passing companion leaves the script's own
    // infrastructure exit (plan-file write, module load) as the only
    // evidence, and it groups under the gate script.
    const failures = parseBaselineFailures(fixture('script-fast-select'), 'owner/repo');
    expect(failures.map(f => f.testId)).toEqual(['.github/scripts/ci-fast-select.mjs > (fast-select)']);
    expect(failures[0]).toMatchObject({ file: '.github/scripts/ci-fast-select.mjs', names: '(fast-select)' });
    expect(failures[0]?.excerpt).toContain('fast-gate-plan.json');
    // Timestamped job-log lines parse identically.
    const stamped = fixture('script-fast-select').split('\n').map(l => `2026-01-01T00:00:00.0000000Z ${l}`).join('\n');
    expect(parseBaselineFailures(stamped, 'owner/repo').map(f => f.testId)).toEqual(failures.map(f => f.testId));
  });
  it('keeps unattributable ci.yml step failures unparsed', () => {
    const step = (script: string[], output: string[], error = '##[error]Process completed with exit code 1.') =>
      ['##[group]Run ' + script[0], ...script.slice(1), 'shell: /usr/bin/bash -e {0}', '##[endgroup]', ...output, error].join('\n');
    // Mixed bash, uses: actions, non-whitelisted scripts, ambiguous
    // multi-script steps, cancelled steps and passing steps stay unparsed.
    for (const bad of [
      step(['set -euo pipefail', 'npm run build'], ['build failed']),
      step(['actions/setup-node@820762786026740c76f36085b0efc47a31fe5020'], ['with:', '  node-version: \'22\'']),
      step(['node .github/scripts/ci-os-gate.mjs'], ['Gate (linux) failed']),
      step(['node .github/scripts/ci-pack-smoke.mjs capture "$RUNNER_TEMP"'], ['Error: Cannot find module']),
      step(['node .github/scripts/ci-fetch-range.mjs', 'node .github/scripts/ci-dep-graph.mjs update'], ['boom']),
      step(['node ./.github/scripts/ci-fetch-range.mjs'], ['boom']),
      step(['node .github/scripts/ci-fetch-range.mjs'], ['ok'], '##[error]The operation was canceled.'),
      step(['node .github/scripts/ci-fetch-range.mjs'], ['range fetched'], ''),
    ]) {
      expect(parseBaselineFailures(bad), bad.slice(0, 60)).toEqual([]);
    }
    // A blank line inside the script block does not disqualify the step.
    const blank = [
      '##[group]Run node .github/scripts/ci-fetch-range.mjs',
      'node .github/scripts/ci-fetch-range.mjs',
      '',
      'shell: /usr/bin/bash -e {0}',
      '##[endgroup]',
      'commit range unavailable after unshallow',
      '##[error]Process completed with exit code 1.',
    ].join('\n');
    expect(parseBaselineFailures(blank).map(f => f.testId)).toEqual(['.github/scripts/ci-fetch-range.mjs > (fetch-range)']);
    // A companion test failure owns the step: the gate group is suppressed
    // and the TAP `not ok` without a resolvable location emits nothing.
    const suppressed = step(
      ['node --test .github/tests/ci-mcp-selection.test.mjs', 'node --test .github/tests/ci-mcp-selection.test.mjs', 'node .github/scripts/ci-mcp-selection.mjs'],
      ['TAP version 13', 'not ok 1 - selection'],
    );
    expect(parseBaselineFailures(suppressed)).toEqual([]);
    // A vitest FAIL line in a gate step's output suppresses the gate group;
    // the vitest failure itself still parses.
    const vitest = step(
      ['node .github/scripts/ci-mac-rotation.mjs run general'],
      ['FAIL  |unit| test/example.test.ts > suite > case'],
    );
    expect(parseBaselineFailures(vitest).map(f => f.testId)).toEqual(['test/example.test.ts > suite > case']);
  });
  it('groups ci.yml helper-gate failures and attributes workflow and import inputs', async () => {
    const contents = {
      '.github/scripts/ci-fetch-range.mjs': "import { execFileSync } from 'node:child_process';\nimport { fileURLToPath } from 'node:url';",
      '.github/scripts/ci-fast-inputs.mjs': "import { hashParts } from './ci-green-reuse.mjs';\nimport { changedPaths } from './ci-changed-paths.mjs';\nimport { SCHEMA } from './ci-dep-graph.mjs';",
      '.github/scripts/ci-green-reuse.mjs': "import { createHash } from 'node:crypto';",
      '.github/scripts/ci-changed-paths.mjs': "import { execFileSync } from 'node:child_process';",
      '.github/scripts/ci-dep-graph.mjs': "import { execFileSync } from 'node:child_process';",
      '.github/scripts/ci-mcp-selection.mjs': "import { execFileSync } from 'node:child_process';",
    };
    const report = await analyzeCiBaseline('owner/repo', github({ script: true, contents }).gh);
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    expect(report.groups).toHaveLength(4);
    expect(report.groups.map(g => g.testId)).toEqual([
      '.github/scripts/ci-fast-inputs.mjs > (fast-inputs)',
      '.github/scripts/ci-fetch-range.mjs > (fetch-range)',
      '.github/scripts/ci-mcp-selection.mjs > (mcp-selection)',
      '.github/tests/ci-fast-select.test.mjs > warm sparse checkout',
    ]);
    for (const group of report.groups.slice(0, 3)) {
      expect(group).toMatchObject({ classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', prs: [1, 2] });
      expect(group.brief).toContain(group.testId);
    }
    // The workflow step definition, the gate script itself and its import
    // closure are inputs: ci-fast-inputs imports ci-dep-graph, so touching
    // the graph script is PR-caused for the fast-inputs group only.
    for (const [touched, id] of [
      ['.github/workflows/ci.yml', '.github/scripts/ci-fetch-range.mjs > (fetch-range)'],
      ['.github/scripts/ci-fetch-range.mjs', '.github/scripts/ci-fetch-range.mjs > (fetch-range)'],
      ['.github/scripts/ci-dep-graph.mjs', '.github/scripts/ci-fast-inputs.mjs > (fast-inputs)'],
      ['.github/scripts/ci-mcp-selection.mjs', '.github/scripts/ci-mcp-selection.mjs > (mcp-selection)'],
    ] as const) {
      const caused = await analyzeCiBaseline('owner/repo', github({ script: true, touched, contents }).gh);
      const byId = new Map(caused.groups.map(g => [g.testId, g.action]));
      expect(byId.get(id), touched).toBe('pr-caused');
    }
    const depGraph = await analyzeCiBaseline('owner/repo', github({ script: true, touched: '.github/scripts/ci-dep-graph.mjs', contents }).gh);
    const depById = new Map(depGraph.groups.map(g => [g.testId, g.action]));
    expect(depById.get('.github/scripts/ci-fetch-range.mjs > (fetch-range)')).toBe('queue-master-fix');
    expect(depById.get('.github/scripts/ci-mcp-selection.mjs > (mcp-selection)')).toBe('queue-master-fix');
    // The vitest harness ambient set cannot reach these gates, and unrelated
    // changes share the baseline.
    for (const touched of ['tsconfig.json', 'vitest.config.ts', 'src/core/status.ts', 'docs/README.md']) {
      const shared = await analyzeCiBaseline('owner/repo', github({ script: true, touched, contents }).gh);
      for (const group of shared.groups.slice(0, 3)) expect(group.classification, `${touched} -> ${group.testId}`).toBe('shared-baseline');
    }
    // A singleton unaffected failure can never prove a master pass.
    const singleton = await analyzeCiBaseline('owner/repo', github({ script: true, count: 1, pass: true, contents }).gh);
    for (const group of singleton.groups.slice(0, 3)) expect(group).toMatchObject({ classification: 'unknown', action: 'unknown' });
  });
  it('groups OS-lane classifier failures and attributes workflow and producer inputs', async () => {
    const contents = {
      '.github/scripts/ci-os-paths.mjs': "import { changedPaths } from './ci-changed-paths.mjs';",
      '.github/scripts/ci-changed-paths.mjs': "import { execFileSync } from 'node:child_process';",
      '.github/scripts/ci-os-typecheck.mjs': "import { spawnSync } from 'node:child_process';\nimport { fileURLToPath } from 'node:url';",
    };
    const report = await analyzeCiBaseline('owner/repo', github({ osLane: true, contents }).gh);
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    expect(report.groups.map(g => g.testId)).toEqual([
      '.github/scripts/ci-os-paths.mjs > (os-paths)',
      '.github/scripts/ci-os-typecheck.mjs > (os-typecheck)',
    ]);
    for (const group of report.groups) {
      expect(group).toMatchObject({ classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', prs: [1, 2] });
      expect(group.brief).toContain(group.testId);
    }
    // The workflow step/env wiring, each script itself, the os-paths import
    // closure and the os-typecheck PROJECTS producers are inputs.
    for (const [touched, id] of [
      ['.github/workflows/ci.yml', '.github/scripts/ci-os-paths.mjs > (os-paths)'],
      ['.github/scripts/ci-os-paths.mjs', '.github/scripts/ci-os-paths.mjs > (os-paths)'],
      ['.github/scripts/ci-changed-paths.mjs', '.github/scripts/ci-os-paths.mjs > (os-paths)'],
      ['.github/workflows/ci.yml', '.github/scripts/ci-os-typecheck.mjs > (os-typecheck)'],
      ['package.json', '.github/scripts/ci-os-typecheck.mjs > (os-typecheck)'],
      ['.github/scripts/ci-fast-inputs.mjs', '.github/scripts/ci-os-typecheck.mjs > (os-typecheck)'],
      ['.github/scripts/ci-dep-graph.mjs', '.github/scripts/ci-os-typecheck.mjs > (os-typecheck)'],
    ] as const) {
      const caused = await analyzeCiBaseline('owner/repo', github({ osLane: true, touched, contents }).gh);
      const byId = new Map(caused.groups.map(g => [g.testId, g.action]));
      expect(byId.get(id), touched).toBe('pr-caused');
    }
    // Each gate's inputs stay scoped to its own group.
    const cross = await analyzeCiBaseline('owner/repo', github({ osLane: true, touched: '.github/scripts/ci-changed-paths.mjs', contents }).gh);
    const crossById = new Map(cross.groups.map(g => [g.testId, g.action]));
    expect(crossById.get('.github/scripts/ci-os-typecheck.mjs > (os-typecheck)')).toBe('queue-master-fix');
    const reverse = await analyzeCiBaseline('owner/repo', github({ osLane: true, touched: '.github/scripts/ci-dep-graph.mjs', contents }).gh);
    const reverseById = new Map(reverse.groups.map(g => [g.testId, g.action]));
    expect(reverseById.get('.github/scripts/ci-os-paths.mjs > (os-paths)')).toBe('queue-master-fix');
    // The vitest harness ambient set cannot reach these gates, and unrelated
    // changes share the baseline.
    for (const touched of ['tsconfig.json', 'vitest.config.ts', 'src/core/status.ts', 'docs/README.md']) {
      const shared = await analyzeCiBaseline('owner/repo', github({ osLane: true, touched, contents }).gh);
      for (const group of shared.groups) expect(group.classification, `${touched} -> ${group.testId}`).toBe('shared-baseline');
    }
    // Without the gate scripts' contents their dependency closures cannot be
    // proved, so both groups stay unknown rather than guessing at inputs.
    const partial = await analyzeCiBaseline('owner/repo', github({ osLane: true, contents: {} }).gh);
    for (const group of partial.groups) expect(group.classification, group.testId).toBe('unknown');
    // A singleton unaffected failure can never prove a master pass.
    const singleton = await analyzeCiBaseline('owner/repo', github({ osLane: true, count: 1, pass: true, contents }).gh);
    for (const group of singleton.groups) expect(group).toMatchObject({ classification: 'unknown', action: 'unknown' });
  });

  it('groups ci-fast-select crashes and attributes workflow, script and import inputs', async () => {
    const contents = {
      '.github/scripts/ci-fast-select.mjs': "import { execFileSync } from 'node:child_process';\nimport { appendFileSync, readFileSync, writeFileSync } from 'node:fs';\nimport { changedPaths } from './ci-changed-paths.mjs';\nimport { DOCS_ONLY_PATH_PATTERNS } from './ci-site-lane.mjs';\nimport { REAL_IO_TEST_FILES } from '../../test/config/realio-lane-membership.mjs';\nimport { SERIAL_CPU_TEST_FILES } from '../../test/config/serial-cpu-lane-membership.mjs';",
      '.github/scripts/ci-changed-paths.mjs': "import { execFileSync } from 'node:child_process';",
      '.github/scripts/ci-site-lane.mjs': "import { execFileSync } from 'node:child_process';",
      'test/config/realio-lane-membership.mjs': 'export const REAL_IO_TEST_FILES = [];\n',
      'test/config/serial-cpu-lane-membership.mjs': 'export const SERIAL_CPU_TEST_FILES = [];\n',
    };
    const report = await analyzeCiBaseline('owner/repo', github({ fastSelect: true, contents }).gh);
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    expect(report.groups).toHaveLength(1);
    expect(report.groups[0]).toMatchObject({
      testId: '.github/scripts/ci-fast-select.mjs > (fast-select)',
      classification: 'shared-baseline',
      action: 'queue-master-fix',
      master: 'fail',
      prs: [1, 2],
    });
    // The workflow step definition, the gate script itself and its import
    // closure -- including the lane-membership data files outside
    // .github/ -- are inputs: touching any of them is pr-caused.
    for (const touched of [
      '.github/workflows/ci.yml',
      '.github/scripts/ci-fast-select.mjs',
      '.github/scripts/ci-changed-paths.mjs',
      'test/config/realio-lane-membership.mjs',
    ]) {
      const caused = await analyzeCiBaseline('owner/repo', github({ fastSelect: true, touched, contents }).gh);
      expect(caused.groups[0]?.action, touched).toBe('pr-caused');
    }
    // The vitest harness ambient set cannot reach this gate, and unrelated
    // changes share the baseline.
    for (const touched of ['tsconfig.json', 'vitest.config.ts', 'src/core/status.ts', 'docs/README.md']) {
      const shared = await analyzeCiBaseline('owner/repo', github({ fastSelect: true, touched, contents }).gh);
      expect(shared.groups[0]?.classification, `${touched} -> fast-select`).toBe('shared-baseline');
    }
    // A singleton unaffected failure can never prove a master pass.
    const singleton = await analyzeCiBaseline('owner/repo', github({ fastSelect: true, count: 1, pass: true, contents }).gh);
    expect(singleton.groups[0]).toMatchObject({ classification: 'unknown', action: 'unknown' });
  });
  it('parses install-smoke failures per target and suppresses build-owned shapes', () => {
    const failures = parseBaselineFailures(fixture('installsmoke-shared'), 'owner/repo');
    expect(failures.map(f => f.testId)).toEqual([
      '.github/scripts/ci-install-smoke.mjs > (install-smoke) commit',
      '.github/scripts/ci-install-smoke.mjs > (install-smoke) release',
    ]);
    expect(failures[0]).toMatchObject({ file: '.github/scripts/ci-install-smoke.mjs', names: '(install-smoke) commit' });
    expect(failures[0]?.excerpt).toContain('npm install -g --prefix');
    expect(failures[0]?.excerpt).toContain('exited 1');
    expect(failures[1]?.excerpt).toContain('installed phm version 3.30.72, expected 3.30.73');
    // Timestamped job-log lines parse identically.
    const stamped = fixture('installsmoke-shared').split('\n').map(l => `2026-01-01T00:00:00.0000000Z ${l}`).join('\n');
    expect(parseBaselineFailures(stamped, 'owner/repo').map(f => f.testId)).toEqual(failures.map(f => f.testId));
    const step = (script: string[], output: string[], error = '##[error]Process completed with exit code 1.') =>
      ['##[group]Run ' + script[0], ...script.slice(1), 'shell: /usr/bin/bash -e {0}', '##[endgroup]', ...output, error].join('\n');
    const commit = 'node .github/scripts/ci-install-smoke.mjs commit';
    const release = 'node .github/scripts/ci-install-smoke.mjs release';
    // Smoke-domain diagnoses emit under their step's target.
    for (const [script, output, id] of [
      [commit, ['npm error code ENOENT', 'npm install -g --prefix /tmp/p /tmp/x.tgz exited 1'], '(install-smoke) commit'],
      [commit, ['npm pack produced no tarball'], '(install-smoke) commit'],
      [commit, ['installed phm not found under /tmp/p'], '(install-smoke) commit'],
      [commit, ['package.json version is missing'], '(install-smoke) commit'],
      [commit, ['::error file=.github/scripts/ci-install-smoke.mjs,line=73::installed phm version (none), expected 3.30.73'], '(install-smoke) commit'],
      [release, ['npm view @ashlr/phantom version dist.integrity dist.tarball --json exited 1'], '(install-smoke) release'],
      [release, ['published release checksum mismatch'], '(install-smoke) release'],
      [release, ['published release download failed (503)'], '(install-smoke) release'],
      [release, ['unexpected published version: '], '(install-smoke) release'],
      // A script crash with no diagnosis line still groups: the step only
      // runs the smoke, so its failure is the smoke's.
      [commit, ['file:///home/runner/work/phantom/phantom/.github/scripts/ci-install-smoke.mjs:90', 'SyntaxError: Unexpected token'], '(install-smoke) commit'],
    ] as const) {
      const found = parseBaselineFailures(step([script], [...output]), 'owner/repo');
      expect(found.map(f => f.testId), `${script} :: ${output[0]}`).toEqual([`.github/scripts/ci-install-smoke.mjs > ${id}`]);
    }
    // A passing smoke, a cancelled step and unattributed step shapes emit
    // nothing.
    for (const bad of [
      step([commit], ['phm --version 3.30.73'], ''),
      step([commit], ['npm install -g --prefix /tmp/p /tmp/x.tgz exited 1'], '##[error]The operation was canceled.'),
      // Mixed bash, companions, arg-less and unknown-target invocations.
      step([commit, 'npm run build'], ['installed phm not found under /tmp/p']),
      step([commit, 'node --test .github/tests/x.test.mjs'], ['installed phm not found under /tmp/p']),
      step(['node .github/scripts/ci-install-smoke.mjs'], ['usage: ci-install-smoke.mjs commit|release']),
      step(['node .github/scripts/ci-install-smoke.mjs bogus'], ['usage: ci-install-smoke.mjs commit|release']),
    ]) {
      expect(parseBaselineFailures(bad, 'owner/repo'), bad.slice(0, 60)).toEqual([]);
    }
    // A bare npm ci step in the same job still groups under the install
    // identity -- the smoke parser never claims it.
    expect(parseBaselineFailures(step(['npm ci'], ['npm error code ERESOLVE']), 'owner/repo').map(f => f.testId)).toEqual(['package-lock.json > (install)']);
    // A diagnosis naming the inner build or pack belongs to the build
    // parsers -- or stays unknown when the build dies without a parsed
    // shape, exactly as the main Build step reads.
    expect(parseBaselineFailures(step([commit], ['npm run build exited 1']), 'owner/repo')).toEqual([]);
    expect(parseBaselineFailures(step([commit], ['npm pack --pack-destination /tmp/x exited 1']), 'owner/repo')).toEqual([]);
    expect(parseBaselineFailures(step([commit], ['npm run build exited signal']), 'owner/repo')).toEqual([]);
    // Companion failure shapes in the step's own output mean the inner
    // build failed first: the dedicated parsers own those failures.
    const tsc = parseBaselineFailures(step([commit], ['src/core/foo.ts(41,9): error TS2322: bad', 'npm run build exited 1']), 'owner/repo');
    expect(tsc.map(f => f.testId)).toEqual(['src/core/foo.ts > (typecheck)']);
    const vite = parseBaselineFailures(step([commit], ['[UNRESOLVED_IMPORT] Could not resolve \'./x\' in src/main.ts', 'npm pack --pack-destination /tmp/x exited 1']), 'owner/repo');
    expect(vite.map(f => f.testId)).toEqual(['src/main.ts > (build)']);
    const versionSync = parseBaselineFailures(step([commit], ['{"version":"1.2.3","changed":["package.json"],"matches":false,"check":true}', 'npm run build exited 1']), 'owner/repo');
    expect(versionSync.map(f => f.testId)).toEqual(['scripts/sync-candidate-version.mjs > (version-sync)']);
    // A passing version-sync report inside a failing smoke does not
    // suppress the group.
    const pass = parseBaselineFailures(step([commit], ['{"version":"3.30.73","changed":[],"matches":true,"check":true}', 'installed phm not found under /tmp/p']), 'owner/repo');
    expect(pass.map(f => f.testId)).toEqual(['.github/scripts/ci-install-smoke.mjs > (install-smoke) commit']);
    const secret = 'ghp_' + 'a'.repeat(36);
    const leaky = step([commit], [`npm error token ${secret} rejected`, 'installed phm not found under /tmp/p']);
    expect(parseBaselineFailures(leaky)[0]?.excerpt).not.toContain(secret);
  });
  it('groups install-smoke failures and attributes pack/install inputs per target', async () => {
    const report = await analyzeCiBaseline('owner/repo', github({ installSmoke: true }).gh);
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    expect(report.groups).toHaveLength(2);
    expect(report.groups.map(g => g.testId)).toEqual([
      '.github/scripts/ci-install-smoke.mjs > (install-smoke) commit',
      '.github/scripts/ci-install-smoke.mjs > (install-smoke) release',
    ]);
    for (const group of report.groups) {
      expect(group).toMatchObject({ classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', prs: [1, 2] });
      expect(group.brief).toContain(group.testId);
    }
    const byId = (r: typeof report) => new Map(r.groups.map(g => [g.testId, g.classification]));
    const COMMIT = '.github/scripts/ci-install-smoke.mjs > (install-smoke) commit';
    const RELEASE = '.github/scripts/ci-install-smoke.mjs > (install-smoke) release';
    // The script, the workflow step definition and the commit arm's
    // pack/install inputs are pr-caused for that arm; the release arm
    // reads only the already-published artifact, so manifest changes
    // cannot have caused its failure.
    for (const touched of ['.github/scripts/ci-install-smoke.mjs', '.github/workflows/ci.yml']) {
      const caused = byId(await analyzeCiBaseline('owner/repo', github({ installSmoke: true, touched }).gh));
      expect(caused.get(COMMIT), touched).toBe('pr-caused');
      expect(caused.get(RELEASE), touched).toBe('pr-caused');
    }
    for (const touched of ['package.json', 'package-lock.json', 'npm-shrinkwrap.json', '.npmrc', 'bin/ashlr']) {
      const caused = byId(await analyzeCiBaseline('owner/repo', github({ installSmoke: true, touched }).gh));
      expect(caused.get(COMMIT), touched).toBe('pr-caused');
      expect(caused.get(RELEASE), touched).toBe('shared-baseline');
    }
    // The vitest harness ambient set cannot reach these gates, and
    // unrelated changes -- including deeper source the measured dist/
    // graph cannot enumerate -- share the baseline.
    for (const touched of ['tsconfig.json', 'vitest.config.ts', 'src/core/status.ts', 'docs/README.md']) {
      const shared = byId(await analyzeCiBaseline('owner/repo', github({ installSmoke: true, touched }).gh));
      expect(shared.get(COMMIT), `${touched} -> commit`).toBe('shared-baseline');
      expect(shared.get(RELEASE), `${touched} -> release`).toBe('shared-baseline');
    }
    // A singleton unaffected failure can never prove a master pass.
    const singleton = await analyzeCiBaseline('owner/repo', github({ installSmoke: true, count: 1, pass: true }).gh);
    for (const group of singleton.groups) expect(group).toMatchObject({ classification: 'unknown', action: 'unknown' });
  });


  it('parses qualification-lane verdict failures under the gate identity', () => {
    // The lane's own verdicts -- report validation, missing/extra
    // reports, source-identity drift -- print only the error line plus
    // the step marker, so they group under the script like every other
    // ci.yml helper gate. Verdicts naming evidence other parsers own
    // stay with those parsers: the flaky refusal is the
    // qualification-flake shape and the failed child's
    // [test-ci:sharded] verdict belongs to the test-runner parser.
    const failures = parseBaselineFailures(fixture('qualification-lane'), 'owner/repo');
    expect(failures.map(f => f.testId)).toEqual([
      '.github/scripts/ci-qualification-lane.mjs > (qualification-lane)',
      'test/example.test.ts > owner status reports delivery',
      'scripts/test-ci-sharded.mjs > (test-ci-sharded)',
    ]);
    expect(failures[0]).toMatchObject({ file: '.github/scripts/ci-qualification-lane.mjs', names: '(qualification-lane)' });
    expect(failures[0]?.excerpt).toContain('Missing or extra qualification reports');
    // Timestamped job-log lines parse identically.
    const stamped = fixture('qualification-lane').split('\n').map(l => `2026-01-01T00:00:00.0000000Z ${l}`).join('\n');
    expect(parseBaselineFailures(stamped, 'owner/repo').map(f => f.testId)).toEqual(failures.map(f => f.testId));
  });
  it('suppresses qualification-lane groups companion parsers already own', () => {
    const step = (output: string[]) =>
      ['##[group]Run node .github/scripts/ci-qualification-lane.mjs web', 'node .github/scripts/ci-qualification-lane.mjs web', 'shell: /usr/bin/bash -e {0}', '##[endgroup]', ...output, '##[error]Process completed with exit code 1.'].join('\n');
    // The flaky refusal groups under the test it names, never the gate.
    const flaky = step(['Test case passed only after a failed attempt (flaky): test/example.test.ts > owner status reports delivery']);
    expect(parseBaselineFailures(flaky).map(f => f.testId)).toEqual(['test/example.test.ts > owner status reports delivery']);
    // A vitest FAIL inside the child run keeps its own group.
    const vitest = step(['FAIL  |unit| test/example.test.ts > suite > case']);
    expect(parseBaselineFailures(vitest).map(f => f.testId)).toEqual(['test/example.test.ts > suite > case']);
    // A failed child echoes the test-runner wrapper verdicts; those
    // groups own the failure and the lane's `Qualification command
    // failed` wrapper must not double-count them.
    for (const verdict of [
      '[test-ci] idle-timeout after 300000ms without output.',
      '[test-ci] hard-runtime-cap reached after 5400000ms (last output 120000ms ago)',
      '[test-ci:sharded] cannot plan balanced shards: duration table is missing entries',
      '[test-ci:sharded] shard 2 of 4 failed to start: spawn npm ENOENT',
    ]) {
      const failures = parseBaselineFailures(step([verdict, 'Qualification command failed (1)']));
      expect(failures.map(f => f.testId), verdict).not.toContain('.github/scripts/ci-qualification-lane.mjs > (qualification-lane)');
      expect(failures.length, verdict).toBeGreaterThan(0);
    }
    // Every other lane verdict groups under the gate identity.
    for (const verdict of [
      'Qualification command failed (1)',
      'Missing or extra qualification reports',
      'Unsafe qualification report',
      'Qualification report changed',
      'Failed or empty Vitest report',
      'Failed or empty test module',
      'Invalid or duplicate test module',
      'Invalid test case result',
      'Vitest case totals disagree',
      'Source changed during qualification',
      'Missing or dirty CI source identity',
      'Canonical POSIX source and temporary paths required',
      'Missing GitHub step output',
    ]) {
      expect(parseBaselineFailures(step([verdict])).map(f => f.testId), verdict)
        .toEqual(['.github/scripts/ci-qualification-lane.mjs > (qualification-lane)']);
    }
  });
  it('groups qualification-lane failures and attributes the report-producing inputs', async () => {
    const contents = {
      '.github/scripts/ci-qualification-lane.mjs': "import { execFileSync, spawnSync } from 'node:child_process';\nimport { createHash } from 'node:crypto';",
    };
    const report = await analyzeCiBaseline('owner/repo', github({ qualification: true, contents }).gh);
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    expect(report.groups.map(g => g.testId)).toEqual([
      '.github/scripts/ci-qualification-lane.mjs > (qualification-lane)',
      'scripts/test-ci-sharded.mjs > (test-ci-sharded)',
      'test/example.test.ts > owner status reports delivery',
    ]);
    expect(report.groups[0]).toMatchObject({ classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', prs: [1, 2] });
    // The workflow step/env wiring, the lane script itself, the vitest
    // configs and the runner chain are inputs: touching any of them is
    // pr-caused for the lane group.
    for (const touched of [
      '.github/workflows/ci.yml',
      '.github/scripts/ci-qualification-lane.mjs',
      'vitest.config.web.ts',
      'scripts/test-ci-sharded.mjs',
      'test/helpers/test-durations.json',
      'package.json',
    ]) {
      const caused = await analyzeCiBaseline('owner/repo', github({ qualification: true, touched, contents }).gh);
      const byId = new Map(caused.groups.map(g => [g.testId, g.action]));
      expect(byId.get('.github/scripts/ci-qualification-lane.mjs > (qualification-lane)'), touched).toBe('pr-caused');
    }
    // The vitest harness ambient set cannot reach this gate, and
    // unrelated changes share the baseline.
    for (const touched of ['src/core/status.ts', 'docs/README.md', 'eslint.config.js']) {
      const shared = await analyzeCiBaseline('owner/repo', github({ qualification: true, touched, contents }).gh);
      const byId = new Map(shared.groups.map(g => [g.testId, g.classification]));
      expect(byId.get('.github/scripts/ci-qualification-lane.mjs > (qualification-lane)'), `${touched} -> qualification-lane`).toBe('shared-baseline');
    }
    // A singleton unaffected failure can never prove a master pass.
    const singleton = await analyzeCiBaseline('owner/repo', github({ qualification: true, count: 1, pass: true, contents }).gh);
    expect(singleton.groups[0]).toMatchObject({ testId: '.github/scripts/ci-qualification-lane.mjs > (qualification-lane)', classification: 'unknown', action: 'unknown' });
  });



  it('attributes ci-fast-run step failures on the os_sensitive fast lanes', () => {
    // The fast-windows/fast-macos "Run affected tests" step is a pure
    // single-script run: a plan-file read failure, spawn error or child
    // exit that prints no vitest FAIL, TAP `not ok` or [test-ci] verdict
    // leaves only the step marker, and it groups under the gate script.
    const failures = parseBaselineFailures(fixture('script-fast-run'), 'owner/repo');
    expect(failures.map(f => f.testId)).toEqual(['.github/scripts/ci-fast-run.mjs > (fast-run)']);
    expect(failures[0]).toMatchObject({ file: '.github/scripts/ci-fast-run.mjs', names: '(fast-run)' });
    expect(failures[0]?.excerpt).toContain('fast-gate-plan.json');
    // Timestamped job-log lines parse identically.
    const stamped = fixture('script-fast-run').split('\n').map(l => `2026-01-01T00:00:00.0000000Z ${l}`).join('\n');
    expect(parseBaselineFailures(stamped, 'owner/repo').map(f => f.testId)).toEqual(failures.map(f => f.testId));
    // A vitest FAIL line in the step's own output means the companion
    // runner owns the failure: the gate group is suppressed and the
    // vitest failure itself still parses.
    const vitest = [
      '##[group]Run node .github/scripts/ci-fast-run.mjs',
      'node .github/scripts/ci-fast-run.mjs',
      'shell: /usr/bin/bash -e {0}',
      '##[endgroup]',
      'FAIL  |unit| test/example.test.ts > suite > case',
      '##[error]Process completed with exit code 1.',
    ].join('\n');
    expect(parseBaselineFailures(vitest).map(f => f.testId)).toEqual(['test/example.test.ts > suite > case']);
  });
  it('groups ci-fast-run crashes and attributes plan, runner and config inputs', async () => {
    const contents = {
      '.github/scripts/ci-fast-run.mjs': "import { spawn } from 'node:child_process';\nimport { readFileSync, writeFileSync } from 'node:fs';\nimport { proveReuse } from './ci-green-reuse.mjs';",
      '.github/scripts/ci-green-reuse.mjs': "import { createHash } from 'node:crypto';",
      '.github/scripts/ci-fast-select.mjs': "import { writeFileSync } from 'node:fs';",
      'scripts/test-ci.mjs': "import { readFileSync } from 'node:fs';",
    };
    const report = await analyzeCiBaseline('owner/repo', github({ fastRun: true, contents }).gh);
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    expect(report.groups).toHaveLength(1);
    expect(report.groups[0]).toMatchObject({
      testId: '.github/scripts/ci-fast-run.mjs > (fast-run)',
      classification: 'shared-baseline',
      action: 'queue-master-fix',
      master: 'fail',
      prs: [1, 2],
    });
    // The workflow step definition, the gate script itself, its import
    // closure, the plan producer and the spawned runner's config/setup
    // surface are inputs: touching any of them is pr-caused. Unlike the
    // pure gates, tsconfig and the vitest configs are real runtime
    // inputs here, not harness ambient.
    for (const touched of [
      '.github/workflows/ci.yml',
      '.github/scripts/ci-fast-run.mjs',
      '.github/scripts/ci-fast-select.mjs',
      '.github/scripts/ci-green-reuse.mjs',
      'scripts/test-ci.mjs',
      'vitest.config.ts',
      'vitest.config.web.ts',
      'src/web-ui/test/setup.ts',
      'tsconfig.json',
    ]) {
      const caused = await analyzeCiBaseline('owner/repo', github({ fastRun: true, touched, contents }).gh);
      expect(caused.groups[0]?.action, touched).toBe('pr-caused');
    }
    // Unrelated changes share the baseline.
    for (const touched of ['src/core/status.ts', 'docs/README.md']) {
      const shared = await analyzeCiBaseline('owner/repo', github({ fastRun: true, touched, contents }).gh);
      expect(shared.groups[0]?.classification, `${touched} -> fast-run`).toBe('shared-baseline');
    }
    // A singleton unaffected failure can never prove a master pass.
    const singleton = await analyzeCiBaseline('owner/repo', github({ fastRun: true, count: 1, pass: true, contents }).gh);
    expect(singleton.groups[0]).toMatchObject({ classification: 'unknown', action: 'unknown' });
  });
  it('groups ci-os-paths classifier crashes and attributes workflow, script and import inputs', async () => {
    // The classify job's "Classify OS-sensitive paths" step runs
    // ci-os-paths.mjs on every pull_request and merge_group; its only
    // failure output is the changedPaths error line, so without the gate
    // group a classifier crash leaves every open PR unknown.
    const failures = parseBaselineFailures(fixture('script-os-paths'), 'owner/repo');
    expect(failures.map(f => f.testId)).toEqual(['.github/scripts/ci-os-paths.mjs > (os-paths)']);
    expect(failures[0]).toMatchObject({ file: '.github/scripts/ci-os-paths.mjs', names: '(os-paths)' });
    expect(failures[0]?.excerpt).toContain('checkout does not match head');
    const stamped = fixture('script-os-paths').split('\n').map(l => `2026-01-01T00:00:00.0000000Z ${l}`).join('\n');
    expect(parseBaselineFailures(stamped, 'owner/repo').map(f => f.testId)).toEqual(failures.map(f => f.testId));
    const contents = {
      '.github/scripts/ci-os-paths.mjs': "import { appendFileSync } from 'node:fs';\nimport { fileURLToPath } from 'node:url';\nimport { changedPaths } from './ci-changed-paths.mjs';",
      '.github/scripts/ci-changed-paths.mjs': "import { execFileSync } from 'node:child_process';",
    };
    const report = await analyzeCiBaseline('owner/repo', github({ osPaths: true, contents }).gh);
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    expect(report.groups).toHaveLength(1);
    expect(report.groups[0]).toMatchObject({
      testId: '.github/scripts/ci-os-paths.mjs > (os-paths)',
      classification: 'shared-baseline',
      action: 'queue-master-fix',
      master: 'fail',
      prs: [1, 2],
    });
    // The workflow step definition, the gate script itself and its import
    // closure are inputs: touching any of them is pr-caused.
    for (const touched of [
      '.github/workflows/ci.yml',
      '.github/scripts/ci-os-paths.mjs',
      '.github/scripts/ci-changed-paths.mjs',
    ]) {
      const caused = await analyzeCiBaseline('owner/repo', github({ osPaths: true, touched, contents }).gh);
      expect(caused.groups[0]?.action, touched).toBe('pr-caused');
    }
    // The vitest harness ambient set cannot reach this gate, and unrelated
    // changes share the baseline.
    for (const touched of ['tsconfig.json', 'vitest.config.ts', 'src/core/status.ts', 'docs/README.md']) {
      const shared = await analyzeCiBaseline('owner/repo', github({ osPaths: true, touched, contents }).gh);
      expect(shared.groups[0]?.classification, `${touched} -> os-paths`).toBe('shared-baseline');
    }
    // A singleton unaffected failure can never prove a master pass.
    const singleton = await analyzeCiBaseline('owner/repo', github({ osPaths: true, count: 1, pass: true, contents }).gh);
    expect(singleton.groups[0]).toMatchObject({ classification: 'unknown', action: 'unknown' });
  });

  it('parses site job node --check failures per checked file', () => {
    const failures = parseBaselineFailures(fixture('site-js-shared'), 'owner/repo');
    expect(failures.map(f => f.testId)).toEqual(['site/assets/ecosystem.js > (site-js)']);
    expect(failures[0]).toMatchObject({ file: 'site/assets/ecosystem.js', names: '(site-js)' });
    expect(failures[0]?.excerpt).toContain('SyntaxError: Unexpected token');
    // Timestamped job-log lines parse identically.
    const stamped = fixture('site-js-shared').split('\n').map(l => `2026-01-01T00:00:00.0000000Z ${l}`).join('\n');
    expect(parseBaselineFailures(stamped, 'owner/repo').map(f => f.testId)).toEqual(failures.map(f => f.testId));
    const step = (script: string[], output: string[], error = '##[error]Process completed with exit code 1.') =>
      ['##[group]Run ' + script[0], ...script.slice(1), 'shell: /usr/bin/bash -e {0}', '##[endgroup]', ...output, error].join('\n');
    const check = 'node --check site/assets/star-history.js && node --check site/assets/ecosystem.js';
    const header = (file: string, line = 7) => `/home/runner/work/repo/repo/${file}:${line}`;
    const syntax = ['', '', 'SyntaxError: Unexpected end of input', '    at wrapSafe (node:internal/modules/cjs/loader:1691:18)', '', 'Node.js v22.15.0'];
    // The first file in the && chain reports under its own identity, and
    // env: metadata inside the block does not disturb attribution.
    expect(parseBaselineFailures(step([check], [header('site/assets/star-history.js'), ...syntax]), 'owner/repo').map(f => f.testId))
      .toEqual(['site/assets/star-history.js > (site-js)']);
    const env = [
      `##[group]Run ${check}`,
      check,
      'shell: /usr/bin/bash -e {0}',
      'env:',
      '  NODE_VERSION: 22.15.0',
      '##[endgroup]',
      header('site/assets/ecosystem.js', 42),
      ...syntax,
      '##[error]Process completed with exit code 1.',
    ].join('\n');
    expect(parseBaselineFailures(env, 'owner/repo').map(f => f.testId)).toEqual(['site/assets/ecosystem.js > (site-js)']);
    // A step qualifies only when its collected script is exactly the
    // check command: other node invocations, compound or mixed steps,
    // uses: actions, node --test SyntaxError diagnostics, unresolved or
    // out-of-vocabulary paths, a header with no SyntaxError, cancelled
    // and passing steps all stay unparsed.
    for (const bad of [
      step(['node --check site/assets/star-history.js'], [header('site/assets/star-history.js'), ...syntax]),
      step([`${check} && node --check site/assets/other.js`], [header('site/assets/other.js'), ...syntax]),
      step([check, 'echo done'], [header('site/assets/ecosystem.js'), ...syntax]),
      step(['node --test site/assets/ecosystem.test.mjs'], ['not ok 1 - loads', '  error: |', header('site/assets/ecosystem.test.mjs', 1), '  SyntaxError: Cannot use import statement outside a module']),
      step(['actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1'], ['with:', '  persist-credentials: false']),
      step([check], ['/tmp/bad.js:2', ...syntax]),
      step([check], [header('site/assets/other.js'), ...syntax]),
      step([check], [header('site/assets/ecosystem.js'), 'node:internal/modules/cjs/loader:1424', '  throw err;']),
      step([check], ['SyntaxError: Unexpected token', header('site/assets/ecosystem.js')]),
      step([check], [header('site/assets/ecosystem.js'), ...syntax], '##[error]The operation was canceled.'),
      step([check], ['site/assets/ecosystem.js ok'], ''),
    ]) {
      expect(parseBaselineFailures(bad, 'owner/repo'), bad.slice(0, 60)).toEqual([]);
    }
    // Without a repo the checkout marker cannot resolve, so the same
    // log stays unparsed rather than guessed.
    expect(parseBaselineFailures(fixture('site-js-shared')).map(f => f.testId)).toEqual([]);
  });
  it('groups site job failures as master-observed shared-baseline evidence', async () => {
    // The site job never runs on pull_request heads, so its failures are
    // always master-observed groups: a broken site asset on master
    // queues a master fix instead of leaving every open PR unknown.
    const report = await analyzeCiBaseline('owner/repo', github({ masterFixture: 'site-js-shared' }).gh);
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    expect(report.master.known).toBe(true);
    const site = report.groups.filter(g => g.testId.includes('site-js'));
    expect(site.map(g => g.testId)).toEqual(['site/assets/ecosystem.js > (site-js)']);
    expect(site[0]).toMatchObject({
      classification: 'shared-baseline',
      action: 'queue-master-fix',
      master: 'fail',
      prs: [],
      unaffectedPrs: [],
    });
    expect(site[0]?.brief).toContain('site/assets/ecosystem.js > (site-js)');
    // The group is master-only evidence: the closed input list is
    // documentary, so a PR touching the workflow or asset still leaves
    // the group shared-baseline rather than pr-caused.
    const caused = await analyzeCiBaseline('owner/repo', github({ masterFixture: 'site-js-shared', touched: 'site/assets/ecosystem.js' }).gh);
    expect(caused.groups.find(g => g.testId === 'site/assets/ecosystem.js > (site-js)')).toMatchObject({ classification: 'shared-baseline', action: 'queue-master-fix' });
  });
  it('parses release-flow-metrics step failures under the metrics script', () => {
    const failures = parseBaselineFailures(fixture('release-metrics-shared'), 'owner/repo');
    expect(failures.map(f => f.testId)).toEqual(['.github/scripts/ci-release-metrics.mjs > (release-metrics)']);
    expect(failures[0]).toMatchObject({ file: '.github/scripts/ci-release-metrics.mjs', names: '(release-metrics)' });
    expect(failures[0]?.excerpt).toContain('missing scheduled run list');
    // Timestamped job-log lines parse identically.
    const stamped = fixture('release-metrics-shared').split('\n').map(l => `2026-01-01T00:00:00.0000000Z ${l}`).join('\n');
    expect(parseBaselineFailures(stamped, 'owner/repo').map(f => f.testId)).toEqual(failures.map(f => f.testId));
    const step = (script: string[], output: string[], error = '##[error]Process completed with exit code 1.') =>
      ['##[group]Run ' + script[0], ...script.slice(1), 'shell: /usr/bin/bash -e {0}', '##[endgroup]', ...output, error].join('\n');
    // env: metadata inside the block does not disturb attribution, and a
    // step failure with no script output still groups under the marker.
    const env = [
      '##[group]Run node .github/scripts/ci-release-metrics.mjs --write .github/metrics/release-flow.json',
      'node .github/scripts/ci-release-metrics.mjs --write .github/metrics/release-flow.json',
      'shell: /usr/bin/bash -e {0}',
      'env:',
      '  GH_TOKEN: ***',
      '  METRICS_ROLE: scheduled',
      '##[endgroup]',
      'window out of range',
      '##[error]Process completed with exit code 1.',
    ].join('\n');
    expect(parseBaselineFailures(env).map(f => f.testId)).toEqual(['.github/scripts/ci-release-metrics.mjs > (release-metrics)']);
    expect(parseBaselineFailures(step(['node .github/scripts/ci-release-metrics.mjs'], [])).map(f => f.testId))
      .toEqual(['.github/scripts/ci-release-metrics.mjs > (release-metrics)']);
    // A step qualifies only when every script line is node --test or the
    // whitelisted metrics invocation: other commands, non-whitelisted
    // scripts, uses: actions, cancelled and passing steps stay
    // unattributed, and a companion `not ok` suppresses the group.
    for (const bad of [
      step(['node .github/scripts/ci-release-metrics.mjs', 'npm run build'], ['boom']),
      step(['node ./.github/scripts/ci-release-metrics.mjs'], ['boom']),
      step(['node .github/scripts/ci-pack-smoke.mjs'], ['Error: Cannot find module']),
      step(['actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a'], ['with:', '  if-no-files-found: error']),
      step(['node .github/scripts/ci-release-metrics.mjs'], ['missing release list'], '##[error]The operation was canceled.'),
      step(['node .github/scripts/ci-release-metrics.mjs'], ['{"schema":"phantom-release-flow-metrics/v1"}'], ''),
      step(['node --test .github/tests/ci-release-metrics.test.mjs', 'node .github/scripts/ci-release-metrics.mjs'], ['TAP version 13', 'not ok 1 - pass rate']),
    ]) {
      expect(parseBaselineFailures(bad), bad.slice(0, 60)).toEqual([]);
    }
  });
  it('groups release-flow-metrics failures as master-observed shared-baseline evidence', async () => {
    // release-flow-metrics.yml runs on the Monday schedule and dispatch
    // on master tips -- never pull_request -- so its record-step failure
    // is always master-observed: it queues a master fix instead of
    // marking masterKnown false and leaving every open PR unknown.
    const report = await analyzeCiBaseline('owner/repo', github({ masterFixture: 'release-metrics-shared' }).gh);
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    expect(report.master.known).toBe(true);
    const metrics = report.groups.filter(g => g.testId.includes('release-metrics'));
    expect(metrics.map(g => g.testId)).toEqual(['.github/scripts/ci-release-metrics.mjs > (release-metrics)']);
    expect(metrics[0]).toMatchObject({
      classification: 'shared-baseline',
      action: 'queue-master-fix',
      master: 'fail',
      prs: [],
      unaffectedPrs: [],
    });
    expect(metrics[0]?.brief).toContain('.github/scripts/ci-release-metrics.mjs > (release-metrics)');
    expect(metrics[0]?.brief).toContain('master run no open pull request reproduced');
    // The group is master-only evidence: the workflow file, script and
    // its import closure are documentary inputs, so a PR touching them
    // still leaves the group shared-baseline rather than pr-caused.
    const caused = await analyzeCiBaseline('owner/repo', github({ masterFixture: 'release-metrics-shared', touched: '.github/workflows/release-flow-metrics.yml' }).gh);
    expect(caused.groups.find(g => g.testId === '.github/scripts/ci-release-metrics.mjs > (release-metrics)')).toMatchObject({ classification: 'shared-baseline', action: 'queue-master-fix' });
  });

  it('parses unrelated-pr-recover step failures under the recovery script', () => {
    const failures = parseBaselineFailures(fixture('unrelated-recover-shared'), 'owner/repo');
    expect(failures.map(f => f.testId)).toEqual(['.github/scripts/ci-unrelated-recover.mjs > (unrelated-recover)']);
    expect(failures[0]).toMatchObject({ file: '.github/scripts/ci-unrelated-recover.mjs', names: '(unrelated-recover)' });
    expect(failures[0]?.excerpt).toContain('recover abort reason=pulls-truncated');
    // Timestamped job-log lines parse identically.
    const stamped = fixture('unrelated-recover-shared').split('\n').map(l => `2026-01-01T00:00:00.0000000Z ${l}`).join('\n');
    expect(parseBaselineFailures(stamped, 'owner/repo').map(f => f.testId)).toEqual(failures.map(f => f.testId));
    const step = (script: string[], output: string[], error = '##[error]Process completed with exit code 1.') =>
      ['##[group]Run ' + script[0], ...script.slice(1), 'shell: /usr/bin/bash -e {0}', '##[endgroup]', ...output, error].join('\n');
    // env: metadata inside the block does not disturb attribution, a bare
    // `set` preamble still qualifies, and a step failure with no script
    // output still groups under the marker.
    const env = [
      '##[group]Run set -euo pipefail',
      'set -euo pipefail',
      'node --test .github/tests/ci-unrelated-recover.test.mjs',
      'node .github/scripts/ci-unrelated-recover.mjs',
      'shell: /usr/bin/bash -e {0}',
      'env:',
      '  GH_TOKEN: ***',
      '  GITHUB_REPOSITORY: ashlrai/phantom',
      '  RECOVER_STATE: recover-state.json',
      '##[endgroup]',
      'recover abort reason=pulls-truncated',
      '##[error]Process completed with exit code 1.',
    ].join('\n');
    expect(parseBaselineFailures(env).map(f => f.testId)).toEqual(['.github/scripts/ci-unrelated-recover.mjs > (unrelated-recover)']);
    expect(parseBaselineFailures(step(['set -euo pipefail', 'node .github/scripts/ci-unrelated-recover.mjs'], [])).map(f => f.testId))
      .toEqual(['.github/scripts/ci-unrelated-recover.mjs > (unrelated-recover)']);
    // A step qualifies only when every script line is a set option
    // preamble, a node --test companion or the whitelisted recovery
    // invocation: other commands, non-whitelisted scripts, uses: actions,
    // cancelled and passing steps stay unattributed, and a companion
    // `not ok` suppresses the group.
    for (const bad of [
      step(['set -euo pipefail', 'npm run build'], ['boom']),
      step(['set -euo pipefail', 'node ./.github/scripts/ci-unrelated-recover.mjs'], ['boom']),
      step(['node .github/scripts/ci-pack-smoke.mjs'], ['Error: Cannot find module']),
      step(['actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a'], ['with:', '  if-no-files-found: error']),
      step(['set -euo pipefail', 'node .github/scripts/ci-unrelated-recover.mjs'], ['recover abort reason=x'], '##[error]The operation was canceled.'),
      step(['set -euo pipefail', 'node .github/scripts/ci-unrelated-recover.mjs'], ['{"ok":true}'], ''),
      step(['set -euo pipefail', 'node --test .github/tests/ci-unrelated-recover.test.mjs', 'node .github/scripts/ci-unrelated-recover.mjs'], ['TAP version 13', 'not ok 1 - recovery']),
    ]) {
      expect(parseBaselineFailures(bad), bad.slice(0, 60)).toEqual([]);
    }
  });
  it('groups unrelated-pr-recover failures as master-observed shared-baseline evidence', async () => {
    // unrelated-pr-recover.yml runs on the */20 schedule and dispatch on
    // master tips -- never pull_request -- so its test-and-recover step
    // failure is always master-observed: it queues a master fix instead of
    // marking masterKnown false and leaving every open PR unknown.
    const report = await analyzeCiBaseline('owner/repo', github({ masterFixture: 'unrelated-recover-shared' }).gh);
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    expect(report.master.known).toBe(true);
    const recover = report.groups.filter(g => g.testId.includes('unrelated-recover'));
    expect(recover.map(g => g.testId)).toEqual(['.github/scripts/ci-unrelated-recover.mjs > (unrelated-recover)']);
    expect(recover[0]).toMatchObject({
      classification: 'shared-baseline',
      action: 'queue-master-fix',
      master: 'fail',
      prs: [],
      unaffectedPrs: [],
    });
    expect(recover[0]?.brief).toContain('.github/scripts/ci-unrelated-recover.mjs > (unrelated-recover)');
    expect(recover[0]?.brief).toContain('master run no open pull request reproduced');
    // The group is master-only evidence: the workflow file, script and
    // its import closure are documentary inputs, so a PR touching them
    // still leaves the group shared-baseline rather than pr-caused.
    const caused = await analyzeCiBaseline('owner/repo', github({ masterFixture: 'unrelated-recover-shared', touched: '.github/workflows/unrelated-pr-recover.yml' }).gh);
    expect(caused.groups.find(g => g.testId === '.github/scripts/ci-unrelated-recover.mjs > (unrelated-recover)')).toMatchObject({ classification: 'shared-baseline', action: 'queue-master-fix' });
  });
  it('parses memory benchmark floor violations as gate failures', () => {
    const failures = parseBaselineFailures(fixture('membench-shared'));
    expect(failures.map(f => f.testId)).toEqual(['scripts/benchmark-memory.ts > (memory-benchmark)']);
    expect(failures[0]).toMatchObject({ file: 'scripts/benchmark-memory.ts', names: '(memory-benchmark)' });
    expect(failures[0]?.excerpt).toContain('memory benchmark below floor:');
    expect(failures[0]?.excerpt).toContain('overall: 400 passed, floor 407');
    expect(failures[0]?.excerpt).toContain('agent writes validation: 22 duplicate facts served, ceiling 10');
    // Timestamped job-log lines keep the violation indent and parse identically.
    const stamped = fixture('membench-shared').split('\n').map(l => `2026-01-01T00:00:00.0000000Z ${l}`).join('\n');
    expect(parseBaselineFailures(stamped).map(f => f.testId)).toEqual(failures.map(f => f.testId));
    expect(parseBaselineFailures(stamped)[0]?.excerpt).toContain('retrieval held-out: 30 passed, floor 34');
    // A bare header, non-indented followers, deeper indents, the passing
    // measurement run and unrelated lines stay unparsed.
    for (const bad of [
      'memory benchmark below floor:',
      'memory benchmark below floor:\noverall: 400 passed, floor 407',
      'memory benchmark below floor:\n    overall: 400 passed, floor 407',
      'memory benchmark below floor:\n  ',
      '  overall: 400 passed, floor 407',
      '{"gate":{"pass":true,"violations":[]}}',
      'npm error code 1',
    ]) {
      expect(parseBaselineFailures(bad), bad.slice(0, 60)).toEqual([]);
    }
    const secret = 'ghp_' + 'a'.repeat(36);
    const leaky = ['memory benchmark below floor:', `  forbidden text leaked token ${secret}`, ''].join('\n');
    expect(parseBaselineFailures(leaky)[0]?.excerpt).not.toContain(secret);
  });
  it('groups memory benchmark failures and attributes closure and toolchain inputs', async () => {
    const contents = {
      'scripts/benchmark-memory.ts': "import { runMemoryBenchmark } from '../src/core/local-eval/memory-benchmark.js';\nimport { memoryBenchmarkFloorViolations } from '../src/core/local-eval/memory-benchmark-floors.js';",
      'src/core/local-eval/memory-benchmark.ts': "import { buildMemoryContextPack } from '../memory/pack.js';",
      'src/core/local-eval/memory-benchmark-floors.ts': "import type { MemoryBenchmarkReport } from './memory-benchmark.js';",
      'src/core/memory/pack.ts': "import { canonicalJson } from '../authority/canonical-json.js';",
      'src/core/authority/canonical-json.ts': 'export {};',
    };
    const report = await analyzeCiBaseline('owner/repo', github({ membench: true, contents }).gh);
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    expect(report.groups).toHaveLength(1);
    expect(report.groups[0]).toMatchObject({
      testId: 'scripts/benchmark-memory.ts > (memory-benchmark)',
      classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', prs: [1, 2],
    });
    expect(report.groups[0]?.brief).toContain('scripts/benchmark-memory.ts > (memory-benchmark)');
    // The gate script, its import closure and the seeded toolchain inputs
    // are PR-caused; the vitest harness ambient set cannot reach a tsx
    // gate, so harness and unrelated changes share the baseline.
    for (const touched of [
      'scripts/benchmark-memory.ts',
      'src/core/local-eval/memory-benchmark.ts',
      'src/core/local-eval/memory-benchmark-floors.ts',
      'src/core/memory/pack.ts',
      'src/core/authority/canonical-json.ts',
      'package.json',
      'package-lock.json',
      'tsconfig.json',
    ]) {
      const caused = await analyzeCiBaseline('owner/repo', github({ membench: true, touched, contents }).gh);
      expect(caused.groups[0]?.action, touched).toBe('pr-caused');
    }
    for (const touched of ['vitest.config.mock-compat.ts', 'vitest.config.ts', 'test/setup/home.ts', 'pnpm-lock.yaml', 'src/core/status.ts', 'docs/README.md']) {
      const shared = await analyzeCiBaseline('owner/repo', github({ membench: true, touched, contents }).gh);
      expect(shared.groups[0]?.classification, `${touched} -> shared`).toBe('shared-baseline');
    }
    // Without the entry script's contents its dependency closure cannot be
    // proved, so the group stays unknown rather than guess at attribution.
    const partial = await analyzeCiBaseline('owner/repo', github({ membench: true, contents: {} }).gh);
    expect(partial.groups[0]?.classification).toBe('unknown');
    // A singleton unaffected failure can never prove a master pass.
    const singleton = await analyzeCiBaseline('owner/repo', github({ membench: true, count: 1, pass: true, contents }).gh);
    expect(singleton.groups[0]).toMatchObject({ classification: 'unknown', action: 'unknown' });
  });
  it('parses npm run build helper and vite build failures', () => {
    const failures = parseBaselineFailures(fixture('build-shared'), 'ashlrai/phantom');
    expect(failures.map(f => f.testId)).toEqual([
      'src/web-ui/components/charts/MetricChart.tsx > (build)',
      'src/web-ui/app/VerseConsoleApp.tsx > (build)',
    ]);
    expect(failures[0]).toMatchObject({ file: 'src/web-ui/components/charts/MetricChart.tsx', names: '(build)' });
    expect(failures[0]?.excerpt).toContain("Could not resolve './missing-chart.js'");
    // The absolute importer resolved through the /phantom/phantom/ checkout marker.
    expect(failures[1]).toMatchObject({ file: 'src/web-ui/app/VerseConsoleApp.tsx', names: '(build)' });
    // The PARSE_ERROR diagnostic names its file only inside the code frame
    // and stays unparsed; timestamped lines parse identically.
    const stamped = fixture('build-shared').split('\n').map(l => `2026-01-01T00:00:00.0000000Z ${l}`).join('\n');
    expect(parseBaselineFailures(stamped, 'ashlrai/phantom').map(f => f.testId)).toEqual(failures.map(f => f.testId));
    const helper = parseBaselineFailures(fixture('build-helper-shared'), 'ashlrai/phantom');
    expect(helper.map(f => f.testId)).toEqual(['scripts/build-release-dependency-inventory.mjs > (build)']);
    expect(helper[0]?.excerpt).toContain('release dependency inventory npm pack:');
  });
  it('keeps passing and unattributable build output unparsed', () => {
    for (const bad of [
      'authority-surface: 321 files, 87 packages, 0 missing roots, 4 unresolved — digest abc123',
      'authority-surface: roots not built yet: dist/core/x.js',
      '[copy-assets] copied /a -> /b',
      '✓ built in 45.67s',
      'error during build:',
      'Build failed with 1 error:',
      '[PARSE_ERROR] Unexpected token',
      'file:///home/runner/work/repo/repo/scripts/ci-fetch-range.mjs:12',
      'file:///home/runner/work/repo/repo/scripts/check-documentation.mjs:3',
      "[UNRESOLVED_IMPORT] Could not resolve './x' in node_modules/pkg/index.js",
      "[UNRESOLVED_IMPORT] Could not resolve './x' in /other/layout/src/x.ts",
      'npm error Lifecycle script `build` failed with error:',
      'release dependency inventory',
      'release dependency inventory:',
    ]) {
      expect(parseBaselineFailures(bad, 'owner/repo'), bad.slice(0, 60)).toEqual([]);
    }
    // Each helper signature groups under its own script or the vite importer.
    for (const [log, id] of [
      ['authority-surface: authority closure exceeds 4096 files', 'scripts/authority-surface.mjs > (build)'],
      ['authority-surface: dist/authority-surface.json is stale (abc123)', 'scripts/authority-surface.mjs > (build)'],
      ['[copy-assets] source not found: /x/y', 'scripts/copy-assets.mjs > (build)'],
      ['file:///home/runner/work/repo/repo/scripts/build-preparation-builtin.mjs:139', 'scripts/build-preparation-builtin.mjs > (build)'],
      ['file:///home/runner/work/repo/repo/scripts/build-identity.mjs:77', 'scripts/build-identity.mjs > (build)'],
      ['file:///home/runner/work/repo/repo/scripts/sync-candidate-version.mjs:9', 'scripts/sync-candidate-version.mjs > (build)'],
      ['release dependency inventory: npm runtime closure exceeds traversal depth', 'scripts/build-release-dependency-inventory.mjs > (build)'],
      ['npm pack file report is missing', 'scripts/build-release-dependency-inventory.mjs > (build)'],
      ['[vite]: Rolldown failed to resolve import "left-pad" from "src/web-ui/main.tsx".', 'src/web-ui/main.tsx > (build)'],
      ["[UNRESOLVED_IMPORT] Could not resolve './x.js' in src/web-ui/x.ts", 'src/web-ui/x.ts > (build)'],
    ] as const) {
      expect(parseBaselineFailures(log, 'owner/repo').map(f => f.testId), log.slice(0, 60)).toEqual([id]);
    }
  });
  it('groups build-step failures and attributes importer closures and helper inputs', async () => {
    const report = await analyzeCiBaseline('ashlrai/phantom', github({ build: true }).gh);
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    expect(report.groups.map(g => g.testId)).toEqual([
      'src/web-ui/app/VerseConsoleApp.tsx > (build)',
      'src/web-ui/components/charts/MetricChart.tsx > (build)',
    ]);
    for (const group of report.groups) {
      expect(group).toMatchObject({ classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', prs: [1, 2] });
      expect(group.brief).toContain(group.testId);
    }
    // The importer file itself is PR-caused for its own group only; the
    // vitest harness ambient set cannot reach a build failure, so harness
    // and unrelated changes share the baseline.
    for (const [touched, id] of [
      ['src/web-ui/components/charts/MetricChart.tsx', 'src/web-ui/components/charts/MetricChart.tsx > (build)'],
      ['src/web-ui/app/VerseConsoleApp.tsx', 'src/web-ui/app/VerseConsoleApp.tsx > (build)'],
      ['package.json', 'src/web-ui/components/charts/MetricChart.tsx > (build)'],
    ] as const) {
      const caused = await analyzeCiBaseline('ashlrai/phantom', github({ build: true, touched }).gh);
      const byId = new Map(caused.groups.map(g => [g.testId, g.action]));
      expect(byId.get(id), touched).toBe('pr-caused');
    }
    for (const touched of ['vitest.config.ts', 'tsconfig.json', 'src/core/status.ts', 'docs/README.md']) {
      const shared = await analyzeCiBaseline('ashlrai/phantom', github({ build: true, touched }).gh);
      for (const group of shared.groups) expect(group.classification, `${touched} -> ${group.testId}`).toBe('shared-baseline');
    }
    // The dep-inventory helper's closed input list decides touched: its
    // script, the npm pack manifests and the src modules its dist imports
    // compile from are PR-caused; unrelated changes share the baseline.
    const helperReport = await analyzeCiBaseline('ashlrai/phantom', github({ buildHelper: true }).gh);
    expect(helperReport.groups).toHaveLength(1);
    expect(helperReport.groups[0]).toMatchObject({
      testId: 'scripts/build-release-dependency-inventory.mjs > (build)',
      classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', prs: [1, 2],
    });
    for (const touched of [
      'scripts/build-release-dependency-inventory.mjs',
      'package.json',
      'package-lock.json',
      'src/core/daemon/runtime-release-dependency-inventory.ts',
      'src/core/util/private-storage.ts',
    ]) {
      const caused = await analyzeCiBaseline('ashlrai/phantom', github({ buildHelper: true, touched }).gh);
      expect(caused.groups[0]?.action, touched).toBe('pr-caused');
    }
    for (const touched of ['vitest.config.ts', 'src/core/status.ts', 'docs/README.md']) {
      const shared = await analyzeCiBaseline('ashlrai/phantom', github({ buildHelper: true, touched }).gh);
      expect(shared.groups[0]?.classification, `${touched} -> shared`).toBe('shared-baseline');
    }
    // A singleton unaffected failure can never prove a master pass, and a
    // parenthesized build identity can never resolve as a flake.
    const singleton = await analyzeCiBaseline('ashlrai/phantom', github({ build: true, count: 1, pass: true }).gh);
    for (const group of singleton.groups) expect(group).toMatchObject({ classification: 'unknown', action: 'unknown' });
  });
  it('parses eslint stylish output as per-file lint failures', () => {
    const failures = parseBaselineFailures(fixture('lint-shared'), 'owner/repo');
    expect(failures.map(f => f.testId)).toEqual([
      'src/core/example.ts > (lint)',
      'src/core/other.ts > (lint)',
    ]);
    expect(failures[0]).toMatchObject({ file: 'src/core/example.ts', names: '(lint)' });
    expect(failures[0]?.excerpt).toContain('no-console');
    expect(failures[1]?.excerpt).toContain('no-unused-vars');
    // Timestamped job-log lines keep the path header and message rows.
    const stamped = fixture('lint-shared').split('\n').map(l => `2026-01-01T00:00:00.0000000Z ${l}`).join('\n');
    expect(parseBaselineFailures(stamped, 'owner/repo').map(f => f.testId)).toEqual(failures.map(f => f.testId));
  });
  it('keeps unrecognized lint output unparsed', () => {
    // No `✖ N problems` summary means the stylish block is not eslint's.
    expect(parseBaselineFailures([
      '/home/runner/work/repo/repo/src/core/example.ts',
      '  12:7  error  Unexpected any. Specify a different type  @typescript-eslint/no-explicit-any',
    ].join('\n'), 'owner/repo')).toEqual([]);
    // Absolute paths outside the Actions checkout marker stay unparsed.
    for (const header of [
      '/other/layout/src/core/example.ts',
      '/home/runner/work/repo/repo/../escape.ts',
      '/home/runner/work/repo/repo/src/core/example.md',
      'src/core/example.ts',
    ]) {
      expect(parseBaselineFailures([
        header,
        '  12:7  error  Unexpected any. Specify a different type  @typescript-eslint/no-explicit-any',
        '✖ 1 problem (1 error, 0 warnings)',
      ].join('\n'), 'owner/repo'), header).toEqual([]);
    }
    // Warnings never fail `eslint .` without --max-warnings: a warnings-only
    // file emits nothing even when the summary reports problems.
    expect(parseBaselineFailures([
      '/home/runner/work/repo/repo/src/core/example.ts',
      '  12:7  warning  Unexpected any. Specify a different type  @typescript-eslint/no-explicit-any',
      '✖ 1 problem (0 errors, 1 warning)',
    ].join('\n'), 'owner/repo')).toEqual([]);
    // Orphan message rows with no file header attach to nothing.
    expect(parseBaselineFailures([
      '  12:7  error  Unexpected any. Specify a different type  @typescript-eslint/no-explicit-any',
      '✖ 1 problem (1 error, 0 warnings)',
    ].join('\n'), 'owner/repo')).toEqual([]);
  });
  it('groups lint failures and attributes lint inputs, never imports', async () => {
    const report = await analyzeCiBaseline('owner/repo', github({ lint: true }).gh);
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    expect(report.groups).toHaveLength(2);
    for (const group of report.groups) {
      expect(group).toMatchObject({ names: '(lint)', classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', prs: [1, 2] });
      expect(group.brief).toContain(group.testId);
    }
    expect(report.groups.map(g => g.testId)).toEqual(['src/core/example.ts > (lint)', 'src/core/other.ts > (lint)']);
    // The failing file itself is pr-caused; so are the flat config and the
    // dependency manifests. A file the failing source merely imports is
    // not: eslint's rules are per-file and never read the import closure.
    const caused = await analyzeCiBaseline('owner/repo', github({ lint: true, touched: 'src/core/example.ts' }).gh);
    const byId = new Map(caused.groups.map(g => [g.testId, g]));
    expect(byId.get('src/core/example.ts > (lint)')?.action).toBe('pr-caused');
    expect(byId.get('src/core/other.ts > (lint)')?.action).toBe('queue-master-fix');
    for (const touched of ['eslint.config.js', 'package.json', 'package-lock.json']) {
      const config = await analyzeCiBaseline('owner/repo', github({ lint: true, touched }).gh);
      expect(config.groups.every(g => g.action === 'pr-caused'), touched).toBe(true);
    }
    const contents = {
      'src/core/example.ts': "import { dep } from './dep.js';\nexport const x = dep;",
      'src/core/dep.ts': 'export const dep = 1;',
      'src/core/other.ts': 'export const y = 2;',
    };
    const imported = await analyzeCiBaseline('owner/repo', github({ lint: true, touched: 'src/core/dep.ts', contents }).gh);
    expect(imported.groups.every(g => g.action === 'queue-master-fix')).toBe(true);
    // The vitest harness ambient set cannot reach a lint failure either.
    const ambient = await analyzeCiBaseline('owner/repo', github({ lint: true, touched: 'vitest.config.ts' }).gh);
    expect(ambient.groups.every(g => g.action === 'queue-master-fix')).toBe(true);
  });
  it('never resolves lint failures through vitest pass lines', async () => {
    // A lint break on a test file must not read probable-flake: a green
    // vitest module says nothing about eslint, so the group stays unknown.
    const flake = await analyzeCiBaseline('owner/repo', github({ lintTestFile: true, count: 1, pass: true, filePass: true }).gh);
    expect(flake.groups[0]).toMatchObject({ testId: 'test/example.test.ts > (lint)', classification: 'unknown', action: 'unknown', master: 'unknown' });
    // Two unaffected PRs still group shared-baseline on a test path.
    const shared = await analyzeCiBaseline('owner/repo', github({ lintTestFile: true }).gh);
    expect(shared.groups[0]).toMatchObject({ classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail' });
  });
  it('parses the realio-lane and verse-sync-io lint guards as per-file failures', () => {
    const realio = parseBaselineFailures(fixture('realio-shared'), 'owner/repo');
    expect(realio.map(f => f.testId)).toEqual([
      'test/example.test.ts > (realio-lane)',
      'test/other.test.ts > (realio-lane)',
    ]);
    expect(realio[0]).toMatchObject({ file: 'test/example.test.ts', names: '(realio-lane)' });
    expect(realio[0]?.excerpt).toContain('use a real-io marker');
    expect(realio[0]?.excerpt).toContain('spawns a real child process');
    const verse = parseBaselineFailures(fixture('verse-shared'), 'owner/repo');
    expect(verse.map(f => f.testId)).toEqual([
      'src/core/verse/example-api.ts > (verse-sync-io)',
      'src/core/verse/other-api.ts > (verse-sync-io)',
    ]);
    expect(verse[0]).toMatchObject({ file: 'src/core/verse/example-api.ts', names: '(verse-sync-io)' });
    expect(verse[0]?.excerpt).toContain('readFileSync');
    // Timestamped job-log lines keep the section headers and rows.
    for (const [name, expected] of [['realio-shared', realio], ['verse-shared', verse]] as const) {
      const stamped = fixture(name).split('\n').map(l => `2026-01-01T00:00:00.0000000Z ${l}`).join('\n');
      expect(parseBaselineFailures(stamped, 'owner/repo').map(f => f.testId)).toEqual(expected.map(f => f.testId));
    }
    // The stale-entries, lane-overlap and uncollected-file sections group
    // the same way; the orphan section can name *.spec.* paths too.
    const stale = parseBaselineFailures([
      '[check-realio-lane-membership] stale KNOWN_FAST_SPAWN_FILES entries (no longer',
      'matched, or file no longer exists) — remove from scripts/realio-lane-known-fast-spawns.mjs:',
      '  test/gone.test.ts',
      '',
      '[check-realio-lane-membership] files cannot belong to both real-I/O and serial-CPU lanes:',
      '  test/both.test.ts',
      '[check-realio-lane-membership] test files no vitest or node:test lane collects:',
      'under test/, only *.test.ts (vitest lanes and manifests) and *.test.mjs',
      'run. These match a test pattern but are collected by nothing:',
      '',
      '  test/orphan.test.tsx',
      '  test/orphan.spec.ts',
      '',
      'Move web-UI suites under src/web-ui/ or desktop/ instead.',
      '[check-realio-lane-membership] colocated backend suites no test/ file registers:',
      'vitest collects src/ suites outside src/web-ui/ and src/raycast/ only when a',
      '.test.ts file under test/ imports them (the registration-shim convention):',
      '',
      '  src/core/new-orphan.test.ts',
      '  src/core/nested/deep.test.tsx',
      '  src/raycast/vendored.test.ts',
      '  src/core/not-a-suite.ts',
      '',
      'Register each in test/ or move it under test/ with its imports rewritten.',
      '##[error]Process completed with exit code 1.',
    ].join('\n'), 'owner/repo');
    expect(stale.map(f => f.testId)).toEqual([
      'test/gone.test.ts > (realio-lane)',
      'test/both.test.ts > (realio-lane)',
      'test/orphan.test.tsx > (realio-lane)',
      'test/orphan.spec.ts > (realio-lane)',
      'src/core/new-orphan.test.ts > (realio-lane)',
      'src/core/nested/deep.test.tsx > (realio-lane)',
    ]);
    expect(stale[0]?.excerpt).toContain('stale KNOWN_FAST_SPAWN_FILES entries');
    expect(stale[1]?.excerpt).toContain('cannot belong to both');
    expect(stale[2]?.excerpt).toContain('no vitest or node:test lane collects');
    expect(stale[4]?.excerpt).toContain('colocated backend suites');
  });
  it('keeps unrecognized lint-guard output unparsed', () => {
    // The soft-signal section prints bare test paths but never fails.
    expect(parseBaselineFailures([
      '[check-realio-lane-membership] soft signal only (not gate-failing) — large fixture',
      'marker found outside the real-io lane, worth a second look:',
      '  test/example.test.ts',
      '',
      '[check-realio-lane-membership] ok — 3 real-io files, 1 serial-cpu files, 40 unit files, no unclassified real-io markers found.',
    ].join('\n'), 'owner/repo')).toEqual([]);
    // Section paths outside the test-file shape stay unparsed.
    expect(parseBaselineFailures([
      '[check-realio-lane-membership] files cannot belong to both real-I/O and serial-CPU lanes:',
      '  scripts/not-a-test.ts',
      '  ../escape.test.ts',
      '  /abs/test/example.test.ts',
    ].join('\n'), 'owner/repo')).toEqual([]);
    // Verse rows need the count header; the trailer alone is not a failure.
    expect(parseBaselineFailures([
      'If the call can never touch an operator folder, say why on it or on the line above: // sync-io-ok: <reason>',
      'verse-sync-io: no synchronous fs/child-process calls in Phantom console route files',
    ].join('\n'), 'owner/repo')).toEqual([]);
    // Non-route paths and non-ellipsis call shapes stay unparsed.
    expect(parseBaselineFailures([
      'verse-sync-io: 2 synchronous call(s) in Phantom console route files — a macOS privacy prompt on the folder freezes the whole sidecar:',
      '  src/core/example.ts:42  readFileSync(…)  → use the fs/promises form',
      '  src/core/verse/example-api.ts:42  readFileSync()  → use the fs/promises form',
    ].join('\n'), 'owner/repo')).toEqual([]);
    // A `##[` step boundary closes the verse window: rows after it are
    // another step's output, not this guard's.
    expect(parseBaselineFailures([
      'verse-sync-io: 1 synchronous call(s) in Phantom console route files — a macOS privacy prompt on the folder freezes the whole sidecar:',
      '##[error]Process completed with exit code 1.',
      '  src/core/verse/late-api.ts:9  readFileSync(…)  → use the async form',
    ].join('\n'), 'owner/repo')).toEqual([]);
  });
  it('groups lint-guard failures and attributes their closed input sets', async () => {
    for (const [flag, testId, file, inputs] of [
      ['realio', 'test/example.test.ts > (realio-lane)', 'test/example.test.ts',
        ['test/config/realio-lane-membership.mjs', 'test/config/serial-cpu-lane-membership.mjs', 'scripts/check-realio-lane-membership.mjs', 'scripts/realio-lane-inventory.mjs', 'scripts/realio-lane-known-fast-spawns.mjs']],
      ['verse', 'src/core/verse/example-api.ts > (verse-sync-io)', 'src/core/verse/example-api.ts',
        ['scripts/check-verse-sync-io.mjs']],
    ] as const) {
      const options: Parameters<typeof github>[0] = flag === 'realio' ? { realio: true } : { verse: true };
      const report = await analyzeCiBaseline('owner/repo', github(options).gh);
      expect(report.groups.map(g => g.testId)).toEqual(flag === 'realio'
        ? ['test/example.test.ts > (realio-lane)', 'test/other.test.ts > (realio-lane)']
        : ['src/core/verse/example-api.ts > (verse-sync-io)', 'src/core/verse/other-api.ts > (verse-sync-io)']);
      for (const group of report.groups) {
        expect(group).toMatchObject({ names: `(${flag === 'realio' ? 'realio-lane' : 'verse-sync-io'})`, classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', prs: [1, 2] });
      }
      // The failing file itself is pr-caused; so are the guard's closed
      // inputs. A file the failing source merely imports is not: the
      // guards grep text and never read the import closure.
      const caused = await analyzeCiBaseline('owner/repo', github({ ...options, touched: file }).gh);
      const byId = new Map(caused.groups.map(g => [g.testId, g]));
      expect(byId.get(testId)?.action).toBe('pr-caused');
      expect(caused.groups.filter(g => g.testId !== testId).every(g => g.action === 'queue-master-fix')).toBe(true);
      for (const touched of inputs) {
        const config = await analyzeCiBaseline('owner/repo', github({ ...options, touched }).gh);
        expect(config.groups.every(g => g.action === 'pr-caused'), `${flag} ${touched}`).toBe(true);
      }
      const contents = {
        [file]: "import { dep } from './dep.js';\nexport const x = dep;",
        'src/core/dep.ts': 'export const dep = 1;',
      };
      const imported = await analyzeCiBaseline('owner/repo', github({ ...options, touched: 'src/core/dep.ts', contents }).gh);
      expect(imported.groups.every(g => g.action === 'queue-master-fix')).toBe(true);
      // The vitest harness ambient set cannot reach a lint-guard failure.
      const ambient = await analyzeCiBaseline('owner/repo', github({ ...options, touched: 'vitest.config.ts' }).gh);
      expect(ambient.groups.every(g => g.action === 'queue-master-fix')).toBe(true);
    }
  });
  it('never resolves lint-guard failures through vitest pass lines', async () => {
    // A realio-lane break on a test file must not read probable-flake:
    // a green vitest module says nothing about the lane guard, so the
    // group stays unknown on a single unaffected PR.
    const flake = await analyzeCiBaseline('owner/repo', github({ realio: true, count: 1, pass: true, filePass: true }).gh);
    expect(flake.groups[0]).toMatchObject({ names: '(realio-lane)', classification: 'unknown', action: 'unknown', master: 'unknown' });
    const verseFlake = await analyzeCiBaseline('owner/repo', github({ verse: true, count: 1, pass: true, filePass: true }).gh);
    expect(verseFlake.groups[0]).toMatchObject({ names: '(verse-sync-io)', classification: 'unknown', action: 'unknown', master: 'unknown' });
  });
  it('parses qualification-lane flaky verdicts as test failures', () => {
    // ci-qualification-lane.mjs fails the lane when a Vitest case passes
    // only after a retry; the JSON reporter's fullName joins ancestor
    // titles with spaces, so the identity is `file > names` verbatim.
    const failures = parseBaselineFailures(fixture('flaky-shared'), 'owner/repo');
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      file: 'test/example.test.ts',
      names: 'owner status reports delivery',
      testId: 'test/example.test.ts > owner status reports delivery',
    });
    expect(failures[0]?.excerpt).toContain('passed only after a failed attempt (flaky)');
    const multi = parseBaselineFailures([
      'Test case passed only after a failed attempt (flaky): test/example.test.ts > owner status reports delivery',
      'Test case passed only after a failed attempt (flaky): src/web-ui/design/tokens.test.tsx > tokens exposes accent',
      'Test case passed only after a failed attempt (flaky): desktop/fleet-map/fleet-node-map.test.ts > FleetNodeMap renders nodes',
      '##[error]Process completed with exit code 1.',
    ].join('\n'), 'owner/repo');
    expect(multi.map(f => f.testId)).toEqual([
      'test/example.test.ts > owner status reports delivery',
      'src/web-ui/design/tokens.test.tsx > tokens exposes accent',
      'desktop/fleet-map/fleet-node-map.test.ts > FleetNodeMap renders nodes',
    ]);
    // Timestamped job-log lines keep the verdict.
    const stamped = fixture('flaky-shared').split('\n').map(l => `2026-01-01T00:00:00.0000000Z ${l}`).join('\n');
    expect(parseBaselineFailures(stamped, 'owner/repo').map(f => f.testId)).toEqual(failures.map(f => f.testId));
  });
  it('keeps unrecognized qualification output unparsed', () => {
    for (const line of [
      // Only the vitest suite paths the qualification lanes run.
      'Test case passed only after a failed attempt (flaky): src/core/example.ts > suite case',
      'Test case passed only after a failed attempt (flaky): test/../escape.test.ts > suite case',
      'Test case passed only after a failed attempt (flaky): /abs/test/example.test.ts > suite case',
      // The verdict requires both the file and the case name.
      'Test case passed only after a failed attempt (flaky): test/example.test.ts',
      'Test case passed only after a failed attempt (flaky): test/example.test.ts > ',
      // Near-miss wording from other tooling stays unattributed.
      'Test case passed only after failed attempt: test/example.test.ts > suite case',
      'Test passed only after a failed attempt (flaky): test/example.test.ts > suite case',
    ]) {
      expect(parseBaselineFailures(line, 'owner/repo'), line).toEqual([]);
    }
  });
  it('groups flaky verdicts and resolves a singleton through master pass evidence', async () => {
    // The flaky verdict names a real test, so dependency attribution is
    // the same as a vitest FAIL: repeated on unaffected PRs it is a
    // shared baseline, and master printing it too marks master 'fail'.
    const shared = await analyzeCiBaseline('owner/repo', github({ flaky: true }).gh);
    expect(shared.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    expect(shared.groups).toHaveLength(1);
    expect(shared.groups[0]).toMatchObject({
      testId: 'test/example.test.ts > owner status reports delivery',
      classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', prs: [1, 2],
    });
    // A one-off flake on an unaffected singleton with a green master
    // module is probable-flake: rerun evidence, never a fabricated pass.
    const flake = await analyzeCiBaseline('owner/repo', github({ flaky: true, count: 1, pass: true, filePass: true }).gh);
    expect(flake.groups[0]).toMatchObject({ classification: 'probable-flake', action: 'rerun-failed', master: 'pass' });
    // A PR that touches the flaky test (or its imports) owns the flake.
    const caused = await analyzeCiBaseline('owner/repo', github({ flaky: true, touched: 'test/example.test.ts' }).gh);
    expect(caused.groups[0]?.action).toBe('pr-caused');
  });
  it('parses first-paint budget verdicts as per-arm gate failures', () => {
    // check:first-paint:built prints one verdict per arm; each over-budget
    // line groups under the checker script with the arm as the target.
    const failures = parseBaselineFailures(fixture('firstpaint-shared'), 'owner/repo');
    expect(failures.map(f => f.testId)).toEqual([
      'scripts/check-first-paint-budget.mjs > (first-paint) chat',
      'scripts/check-first-paint-budget.mjs > (first-paint) phone',
    ]);
    expect(failures[0]).toMatchObject({ file: 'scripts/check-first-paint-budget.mjs', names: '(first-paint) chat' });
    expect(failures[1]).toMatchObject({ names: '(first-paint) phone' });
    expect(failures[0]?.excerpt).toContain('OVER BUDGET: chat first-paint critical JS 381.4 KB (budget 354 KB)');
    expect(failures[1]?.excerpt).toContain('OVER BUDGET: phone (/verse/m) first-paint critical JS 260.0 KB (budget 250 KB)');
    // Timestamped job-log lines keep the verdicts.
    const stamped = fixture('firstpaint-shared').split('\n').map(l => `2026-01-01T00:00:00.0000000Z ${l}`).join('\n');
    expect(parseBaselineFailures(stamped, 'owner/repo').map(f => f.testId)).toEqual(failures.map(f => f.testId));
    // The script's own error path groups under the gate identity.
    const gate = parseBaselineFailures(fixture('firstpaint-gate'), 'owner/repo');
    expect(gate).toHaveLength(1);
    expect(gate[0]).toMatchObject({
      file: 'scripts/check-first-paint-budget.mjs',
      names: '(first-paint) gate',
      testId: 'scripts/check-first-paint-budget.mjs > (first-paint) gate',
    });
    expect(gate[0]?.excerpt).toContain('not in the Vite manifest');
  });
  it('keeps unrecognized first-paint output unparsed', () => {
    for (const line of [
      // OK verdicts and the per-file KB listing carry no failure.
      'OK: chat first-paint critical JS 300.0 KB (budget 354 KB)',
      'OK: phone (/verse/m) first-paint critical JS 200.0 KB (budget 250 KB)',
      '    150.2 KB  assets/VerseConsoleApp-4f2a91c.js',
      // Only the two measured arms are identities.
      'OVER BUDGET: desktop first-paint critical JS 380.0 KB (budget 354 KB)',
      'OVER BUDGET: chat critical JS 380.0 KB (budget 354 KB)',
      // The verdict requires the measured phrase and both budget figures.
      'OVER BUDGET: chat first-paint critical JS 380.0 KB',
      'OVER BUDGET: chat first-paint critical JS 380.0 KB (budget)',
      // The gate error needs a non-empty message after the prefix.
      'check-first-paint-budget:',
      // --json reports are a different shape this parser does not read.
      '{"ok":false,"desktopOk":false,"totalKb":381.4}',
    ]) {
      expect(parseBaselineFailures(line, 'owner/repo'), line).toEqual([]);
    }
    // A passing run's whole output stays unparsed.
    expect(parseBaselineFailures([
      '    150.2 KB  assets/VerseConsoleApp-4f2a91c.js',
      'OK: chat first-paint critical JS 300.0 KB (budget 354 KB)',
      '    88.6 KB  assets/VerseMobileApp-2be771a.js',
      'OK: phone (/verse/m) first-paint critical JS 200.0 KB (budget 250 KB)',
      '##[error]Process completed with exit code 1.',
    ].join('\n'), 'owner/repo')).toEqual([]);
  });
  it('groups first-paint failures and attributes each arm its closed inputs', async () => {
    const report = await analyzeCiBaseline('owner/repo', github({ firstPaint: true }).gh);
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    expect(report.groups.map(g => g.testId)).toEqual([
      'scripts/check-first-paint-budget.mjs > (first-paint) chat',
      'scripts/check-first-paint-budget.mjs > (first-paint) phone',
    ]);
    for (const group of report.groups) {
      expect(group).toMatchObject({ classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', prs: [1, 2] });
      expect(group.brief).toContain(group.testId);
    }
    // A PR touching the arm's named manifest root owns that arm's break:
    // the chat group goes pr-caused while the untouched phone arm still
    // reads shared-baseline.
    const caused = await analyzeCiBaseline('owner/repo', github({ firstPaint: true, touched: 'src/web-ui/app/VerseConsoleApp.tsx' }).gh);
    const byId = new Map(caused.groups.map(g => [g.testId, g]));
    expect(byId.get('scripts/check-first-paint-budget.mjs > (first-paint) chat')?.action).toBe('pr-caused');
    expect(byId.get('scripts/check-first-paint-budget.mjs > (first-paint) phone')?.action).toBe('queue-master-fix');
    // The checker script, the vite chunking config and the toolchain
    // manifests are shared inputs: touching any of them is pr-caused for
    // both arms.
    for (const touched of ['scripts/check-first-paint-budget.mjs', 'vite.config.web.ts', 'package.json', 'package-lock.json', 'src/web-ui/tsconfig.json', 'src/web-ui/index.html', 'src/web-ui/main.tsx']) {
      const config = await analyzeCiBaseline('owner/repo', github({ firstPaint: true, touched }).gh);
      expect(config.groups.every(g => g.action === 'pr-caused'), touched).toBe(true);
    }
    // A deeper src/web-ui module is inside the measured closure but has
    // no enumerable dep edge: it stays unattributed like the perf and
    // memory gates' deeper changes.
    const deep = await analyzeCiBaseline('owner/repo', github({ firstPaint: true, touched: 'src/web-ui/routes/verse/sections/AgentsSection.tsx' }).gh);
    expect(deep.groups.every(g => g.action === 'queue-master-fix')).toBe(true);
    // The vitest harness ambient set cannot reach a first-paint failure.
    const ambient = await analyzeCiBaseline('owner/repo', github({ firstPaint: true, touched: 'vitest.config.ts' }).gh);
    expect(ambient.groups.every(g => g.action === 'queue-master-fix')).toBe(true);
  });
  it('groups first-paint gate errors under the union of both arms', async () => {
    const report = await analyzeCiBaseline('owner/repo', github({ firstPaintGate: true }).gh);
    expect(report.groups.map(g => g.testId)).toEqual(['scripts/check-first-paint-budget.mjs > (first-paint) gate']);
    expect(report.groups[0]).toMatchObject({ classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', prs: [1, 2] });
    // Either arm's manifest root is a gate input, so renaming either app
    // module is pr-caused.
    for (const touched of ['src/web-ui/app/VerseMobileApp.tsx', 'src/web-ui/routes/verse/sections/ChatSection.tsx', 'vite.config.web.ts']) {
      const caused = await analyzeCiBaseline('owner/repo', github({ firstPaintGate: true, touched }).gh);
      expect(caused.groups[0]?.action, touched).toBe('pr-caused');
    }
  });
  it('never resolves first-paint failures through vitest pass lines', async () => {
    // A budget break on a green master is not a flake: the parenthesized
    // arm identity can never resolve through a vitest pass line, so a
    // single unaffected PR stays unknown.
    const flake = await analyzeCiBaseline('owner/repo', github({ firstPaint: true, count: 1, pass: true, filePass: true }).gh);
    expect(flake.groups.map(g => g.classification)).toEqual(['unknown', 'unknown']);
    expect(flake.groups.every(g => g.action === 'unknown' && g.master === 'unknown')).toBe(true);
    const gateFlake = await analyzeCiBaseline('owner/repo', github({ firstPaintGate: true, count: 1, pass: true, filePass: true }).gh);
    expect(gateFlake.groups[0]).toMatchObject({ names: '(first-paint) gate', classification: 'unknown', action: 'unknown', master: 'unknown' });
  });
  it('parses test-runner watchdog verdicts as gate failures', () => {
    // scripts/test-ci.mjs wraps every `npm run test:ci` run with an
    // inactivity watchdog and a hard runtime cap; when the wrapper itself
    // fails the step prints only its own `[test-ci]` verdict -- no vitest
    // FAIL, TAP or tsc line names it.
    const failures = parseBaselineFailures(fixture('runner-shared'), 'owner/repo');
    expect(failures.filter(f => f.names === '(test-ci)')).toHaveLength(6);
    expect(failures.filter(f => f.names === '(test-ci-sharded)')).toHaveLength(3);
    expect(failures[0]).toMatchObject({ file: 'scripts/test-ci.mjs', names: '(test-ci)', testId: 'scripts/test-ci.mjs > (test-ci)' });
    expect(failures[0]?.excerpt).toContain('idle-timeout after 300000ms');
    expect(failures.map(f => f.testId)).toEqual([
      ...Array.from({ length: 6 }, () => 'scripts/test-ci.mjs > (test-ci)'),
      ...Array.from({ length: 3 }, () => 'scripts/test-ci-sharded.mjs > (test-ci-sharded)'),
    ]);
    // Timestamped job-log lines keep the verdicts.
    const stamped = fixture('runner-shared').split('\n').map(l => `2026-01-01T00:00:00.0000000Z ${l}`).join('\n');
    expect(parseBaselineFailures(stamped, 'owner/repo').map(f => f.testId)).toEqual(failures.map(f => f.testId));
  });
  it('keeps unrecognized runner output unparsed', () => {
    for (const line of [
      // Heartbeat, capacity observer and job-memory lines are progress.
      '[test-ci] heartbeat: elapsed 60000ms; child silent 1000ms; hard cap remaining 1000ms. Waiting for Vitest output.',
      '[test-ci-capacity] {"selectedMaxWorkers":1}',
      '[job-memory] {"schema":"phantom-job-memory/v1"}',
      // Lifecycle, aggregate, usage and report-summary lines are owned by
      // the companion runner or are cascade noise.
      '[test-ci:sharded] started 1/4 (pid 100)',
      '[test-ci:sharded] 1/4 exited 1',
      '[test-ci:sharded] 2/4 exited via SIGTERM',
      '[test-ci:sharded] FAIL (1, 0, 0, 0)',
      '[test-ci:sharded] PASS (1, 2, 3, 4)',
      '[test-ci:sharded] Usage: test-ci-sharded.mjs',
      '[test-ci:sharded] Report directory must be empty, canonical, owned, and private (0700) on POSIX.',
      '[test-ci:sharded] cannot plan balanced shards:',
      // Verdicts need their exact shapes: known signals only, non-empty
      // messages, the bracketed prefix.
      '[test-ci] received SIGHUP; terminating the Vitest process tree.',
      '[test-ci] failed to start Vitest:',
      '[test-ci] Vitest exited via signal',
      'test-ci idle-timeout after 300000ms without output.',
      '[test-ci ] idle-timeout after 300000ms without output.',
      '[test-ci:sharded] 1/4 failed to start:',
    ]) {
      expect(parseBaselineFailures(line, 'owner/repo'), line).toEqual([]);
    }
  });
  it('groups runner verdicts and attributes their closed input sets', async () => {
    const report = await analyzeCiBaseline('owner/repo', github({ runner: true }).gh);
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    expect(report.groups.map(g => g.testId)).toEqual([
      'scripts/test-ci-sharded.mjs > (test-ci-sharded)',
      'scripts/test-ci.mjs > (test-ci)',
    ]);
    for (const group of report.groups) {
      expect(group).toMatchObject({ classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', prs: [1, 2] });
      expect(group.brief).toContain(group.testId);
    }
    // The runner scripts and their closed inputs are pr-caused; the
    // orchestrator's inputs (the shard plan, the duration table, the
    // wrapper it spawns) reach only the sharded identity.
    for (const [touched, id] of [
      ['scripts/test-ci.mjs', 'scripts/test-ci.mjs > (test-ci)'],
      ['src/core/run/tool-path.ts', 'scripts/test-ci.mjs > (test-ci)'],
      ['scripts/vitest-progress-reporter.mjs', 'scripts/test-ci.mjs > (test-ci)'],
      ['vitest.config.ts', 'scripts/test-ci.mjs > (test-ci)'],
      ['test/config/realio-lane-membership.mjs', 'scripts/test-ci.mjs > (test-ci)'],
      ['test/setup/home-isolation-guard.ts', 'scripts/test-ci.mjs > (test-ci)'],
      ['package.json', 'scripts/test-ci.mjs > (test-ci)'],
      ['package-lock.json', 'scripts/test-ci.mjs > (test-ci)'],
      ['tsconfig.json', 'scripts/test-ci.mjs > (test-ci)'],
      ['scripts/test-ci-sharded.mjs', 'scripts/test-ci-sharded.mjs > (test-ci-sharded)'],
      ['scripts/test-shard-plan.mjs', 'scripts/test-ci-sharded.mjs > (test-ci-sharded)'],
      ['test/helpers/test-durations.json', 'scripts/test-ci-sharded.mjs > (test-ci-sharded)'],
    ] as const) {
      const caused = await analyzeCiBaseline('owner/repo', github({ runner: true, touched }).gh);
      const byId = new Map(caused.groups.map(g => [g.testId, g.action]));
      expect(byId.get(id), touched).toBe('pr-caused');
    }
    // The wrapper is also a sharded input (each shard spawns it), while
    // the duration table feeds only the orchestrator's plan.
    const cross = await analyzeCiBaseline('owner/repo', github({ runner: true, touched: 'test/helpers/test-durations.json' }).gh);
    const crossById = new Map(cross.groups.map(g => [g.testId, g.action]));
    expect(crossById.get('scripts/test-ci-sharded.mjs > (test-ci-sharded)')).toBe('pr-caused');
    expect(crossById.get('scripts/test-ci.mjs > (test-ci)')).toBe('queue-master-fix');
    // Unrelated changes and the hanging test's own file stay unattributed:
    // the runner cannot name which suite stalled, so test content never
    // counts as touched -- a master hang still groups shared-baseline.
    for (const touched of ['docs/README.md', 'src/core/status.ts', 'test/example.test.ts']) {
      const shared = await analyzeCiBaseline('owner/repo', github({ runner: true, touched }).gh);
      expect(shared.groups.every(g => g.action === 'queue-master-fix'), touched).toBe(true);
    }
    // A singleton unaffected failure can never prove a master pass: the
    // parenthesized runner identity is not passable, so it stays unknown.
    const singleton = await analyzeCiBaseline('owner/repo', github({ runner: true, count: 1, pass: true, filePass: true }).gh);
    for (const group of singleton.groups) expect(group).toMatchObject({ classification: 'unknown', action: 'unknown' });
  });
  it('parses native lane script step failures', () => {
    // ci.yml's native-platform lanes run two repo-script gates whose only
    // failure output is the script's own error line plus the runner's
    // step-failure marker: the launchd cleanup fixture step on the macOS
    // jobs and the native path/lifecycle wrapper on the windows
    // portability shard.
    const failures = parseBaselineFailures(fixture('native-lane-shared'), 'owner/repo');
    expect(failures.map(f => f.testId)).toEqual([
      'scripts/cleanup-launchd-test.mjs > (launchd-cleanup)',
      'scripts/test-native-path-lifecycle.mjs > (native-path-lifecycle)',
    ]);
    expect(failures[0]).toMatchObject({ file: 'scripts/cleanup-launchd-test.mjs', names: '(launchd-cleanup)' });
    expect(failures[0]?.excerpt).toContain('refusing cleanup without exact fixture ownership');
    expect(failures[1]).toMatchObject({ file: 'scripts/test-native-path-lifecycle.mjs', names: '(native-path-lifecycle)' });
    expect(failures[1]?.excerpt).toContain('aggregate hard-runtime-cap reached after 900000ms');
    // Timestamped job-log lines parse identically.
    const stamped = fixture('native-lane-shared').split('\n').map(l => `2026-01-01T00:00:00.0000000Z ${l}`).join('\n');
    expect(parseBaselineFailures(stamped, 'owner/repo').map(f => f.testId)).toEqual(failures.map(f => f.testId));
    const step = (script: string[], output: string[], error = '##[error]Process completed with exit code 1.') =>
      ['##[group]Run ' + script[0], ...script.slice(1), 'shell: /bin/bash -e {0}', '##[endgroup]', ...output, error].join('\n');
    // Each script's own verdicts group under its identity; env: metadata
    // inside the block does not disturb attribution, and a step failure
    // with no script output still groups under the marker.
    expect(parseBaselineFailures(step(['node scripts/cleanup-launchd-test.mjs'], ['RUNNER_TEMP is required for launchd cleanup'])).map(f => f.testId))
      .toEqual(['scripts/cleanup-launchd-test.mjs > (launchd-cleanup)']);
    expect(parseBaselineFailures(step(['node scripts/cleanup-launchd-test.mjs'], ['refusing malformed native launchd cleanup manifest at /tmp/x.json'])).map(f => f.testId))
      .toEqual(['scripts/cleanup-launchd-test.mjs > (launchd-cleanup)']);
    expect(parseBaselineFailures(step(['node scripts/test-native-path-lifecycle.mjs -- test/h1.fixture.test.ts -t "relocates homedir"'], ['invalid native path/lifecycle test manifest'], '##[error]Process completed with exit code 2.')).map(f => f.testId))
      .toEqual(['scripts/test-native-path-lifecycle.mjs > (native-path-lifecycle)']);
    const env = [
      '##[group]Run node scripts/cleanup-launchd-test.mjs',
      'node scripts/cleanup-launchd-test.mjs',
      'shell: /bin/bash -e {0}',
      'env:',
      '  RUNNER_TEMP: /Users/runner/work/_temp',
      '##[endgroup]',
      'cleanup could not prove gui/501/ai.ashlr.m93.0123 absent: launchctl print timed out',
      '##[error]Process completed with exit code 1.',
    ].join('\n');
    expect(parseBaselineFailures(env).map(f => f.testId)).toEqual(['scripts/cleanup-launchd-test.mjs > (launchd-cleanup)']);
    const bare = step(['node scripts/test-native-path-lifecycle.mjs -- test/h1.fixture.test.ts -t "x"'], [], '##[error]Process completed with exit code 124.');
    expect(parseBaselineFailures(bare).map(f => f.testId)).toEqual(['scripts/test-native-path-lifecycle.mjs > (native-path-lifecycle)']);
    // A step qualifies only when every script line invokes the same gate
    // script: trailing commands, the other gate, other scripts, uses:
    // actions, cancelled and passing steps stay unparsed.
    for (const bad of [
      step(['node scripts/cleanup-launchd-test.mjs && npm test'], ['boom']),
      step(['node scripts/cleanup-launchd-test.mjs extra'], ['boom']),
      step(['node scripts/cleanup-launchd-test.mjs', 'npm test'], ['boom']),
      step(['node scripts/cleanup-launchd-test.mjs', 'node scripts/test-native-path-lifecycle.mjs -- test/x.test.ts -t "y"'], ['boom']),
      step(['node scripts/verify-changed.mjs'], ['boom']),
      step(['node scripts/other.mjs'], ['boom']),
      step(['actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1'], ['with:', '  persist-credentials: false']),
      step(['node scripts/cleanup-launchd-test.mjs'], ['RUNNER_TEMP is required for launchd cleanup'], '##[error]The operation was canceled.'),
      step(['node scripts/cleanup-launchd-test.mjs'], ['cleanup complete'], ''),
    ]) {
      expect(parseBaselineFailures(bad), bad.slice(0, 60)).toEqual([]);
    }
    // The lifecycle wrapper propagates its inner test-ci exits: a vitest
    // FAIL, TAP `not ok` or `[test-ci]` verdict in the step's own output
    // means that parser owns the failure and the wrapper group is
    // suppressed -- only the owned identity groups.
    for (const [output, owned] of [
      [[' FAIL  test/h1.fixture.test.ts > relocates homedir > keeps HOME', 'AssertionError: expected 1 to be 2'], 'test/h1.fixture.test.ts > relocates homedir > keeps HOME'],
      [['TAP version 13', '# Subtest: relocates homedir keeps HOME', 'not ok 1 - relocates homedir keeps HOME', '  ---', "  type: 'test'", "  location: '/home/runner/work/repo/repo/test/h1.fixture.test.ts:9:1'", "  failureType: 'testCodeFailure'", '  ...', '1..1'], 'test/h1.fixture.test.ts > relocates homedir keeps HOME'],
      [['[test-ci] idle-timeout after 300000ms without output.'], 'scripts/test-ci.mjs > (test-ci)'],
      [['[test-ci:sharded] cannot plan balanced shards: empty'], 'scripts/test-ci-sharded.mjs > (test-ci-sharded)'],
    ] as const) {
      const log = step(['node scripts/test-native-path-lifecycle.mjs -- test/h1.fixture.test.ts -t "relocates homedir"'], [...output], '##[error]Process completed with exit code 1.');
      const parsed = parseBaselineFailures(log, 'owner/repo');
      expect(parsed.map(f => f.testId), output[0]).toContain(owned);
      expect(parsed.every(f => !f.testId.includes('(native-path-lifecycle)')), output[0]).toBe(true);
    }
  });
  it('groups native lane script failures as master-observed shared-baseline evidence', async () => {
    // The launchd cleanup and native path/lifecycle steps live in jobs
    // that exclude pull_request heads, so their failures are always
    // master-observed groups: a broken cleanup contract or drifted
    // manifest on master queues a master fix instead of leaving every
    // open PR unknown.
    const report = await analyzeCiBaseline('owner/repo', github({ masterFixture: 'native-lane-shared' }).gh);
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    expect(report.master.known).toBe(true);
    const native = report.groups.filter(g => g.file.startsWith('scripts/'));
    expect(native.map(g => g.testId)).toEqual([
      'scripts/cleanup-launchd-test.mjs > (launchd-cleanup)',
      'scripts/test-native-path-lifecycle.mjs > (native-path-lifecycle)',
    ]);
    for (const group of native) {
      expect(group).toMatchObject({ classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', prs: [], runs: [], unaffectedPrs: [] });
      expect(group.brief).toContain('master run no open pull request reproduced');
      expect(group.brief).toContain(group.testId);
    }
    // The closed input lists are documentary for master-only evidence:
    // a PR touching the scripts, the workflow step or the manifest
    // contract still leaves the group shared-baseline.
    for (const touched of ['scripts/cleanup-launchd-test.mjs', 'scripts/test-native-path-lifecycle.mjs', '.github/workflows/ci.yml', 'test/m93.daemon-service-launchd-integration.test.ts', 'src/core/daemon/service.ts', 'scripts/test-ci.mjs']) {
      const caused = await analyzeCiBaseline('owner/repo', github({ masterFixture: 'native-lane-shared', touched }).gh);
      expect(caused.groups.filter(g => g.file.startsWith('scripts/')).every(g => g.classification === 'shared-baseline' && g.action === 'queue-master-fix'), touched).toBe(true);
    }
    // The PR-observed vitest failure keeps its richer evidence group.
    expect(report.groups.find(g => g.file === 'test/example.test.ts')).toMatchObject({ prs: [1, 2] });
  });

  it('parses qualification-lane verdicts and leaves companion-owned failures to their parsers', () => {
    // ci-qualification-lane.mjs wraps the web/general/isolated vitest
    // lanes: its own integrity verdicts (report shape, source identity,
    // case totals) are the step's only output when they fire, while inner
    // runner watchdogs and flaky-case verdicts belong to their parsers.
    const failures = parseBaselineFailures(fixture('qualification-lane-shared'), 'owner/repo');
    expect(failures.map(f => f.testId)).toEqual([
      '.github/scripts/ci-qualification-lane.mjs > (qualification-lane)',
      'test/example.test.ts > owner status reports delivery',
      'scripts/test-ci.mjs > (test-ci)',
    ]);
    expect(failures[0]).toMatchObject({ file: '.github/scripts/ci-qualification-lane.mjs', names: '(qualification-lane)' });
    expect(failures[0]?.excerpt).toContain('Vitest case totals disagree');
    // Three lane steps failed but only the integrity verdict groups under
    // the gate: the watchdog and flaky steps were suppressed.
    expect(failures.filter(f => f.names === '(qualification-lane)')).toHaveLength(1);
    // Timestamped job-log lines parse identically.
    const stamped = fixture('qualification-lane-shared').split('\n').map(l => `2026-01-01T00:00:00.0000000Z ${l}`).join('\n');
    expect(parseBaselineFailures(stamped, 'owner/repo').map(f => f.testId)).toEqual(failures.map(f => f.testId));
  });
  it('groups qualification-lane verdicts and attributes their closed input sets', async () => {
    const report = await analyzeCiBaseline('owner/repo', github({ qualification: true }).gh);
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    expect(report.groups.map(g => g.testId)).toEqual([
      '.github/scripts/ci-qualification-lane.mjs > (qualification-lane)',
      'scripts/test-ci.mjs > (test-ci)',
      'test/example.test.ts > owner status reports delivery',
    ]);
    for (const group of report.groups) {
      expect(group).toMatchObject({ classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', prs: [1, 2] });
      expect(group.brief).toContain(group.testId);
    }
    // The lane script, its ci.yml step and the report-shaping runner
    // surface are pr-caused for the gate identity; the spawned runner
    // keeps its own (test-ci) attribution.
    for (const [touched, id] of [
      ['.github/scripts/ci-qualification-lane.mjs', '.github/scripts/ci-qualification-lane.mjs > (qualification-lane)'],
      ['.github/workflows/ci.yml', '.github/scripts/ci-qualification-lane.mjs > (qualification-lane)'],
      ['vitest.config.web.ts', '.github/scripts/ci-qualification-lane.mjs > (qualification-lane)'],
      ['scripts/test-ci-sharded.mjs', '.github/scripts/ci-qualification-lane.mjs > (qualification-lane)'],
      ['scripts/test-ci.mjs', 'scripts/test-ci.mjs > (test-ci)'],
      ['vitest.config.ts', 'scripts/test-ci.mjs > (test-ci)'],
    ] as const) {
      const caused = await analyzeCiBaseline('owner/repo', github({ qualification: true, touched }).gh);
      const byId = new Map(caused.groups.map(g => [g.testId, g.action]));
      expect(byId.get(id), touched).toBe('pr-caused');
    }
    // Unrelated changes and the flaky case's own file stay unattributed
    // for the gate and runner identities.
    for (const touched of ['docs/README.md', 'src/core/status.ts', 'test/example.test.ts']) {
      const shared = await analyzeCiBaseline('owner/repo', github({ qualification: true, touched }).gh);
      const byId = new Map(shared.groups.map(g => [g.testId, g.action]));
      expect(byId.get('.github/scripts/ci-qualification-lane.mjs > (qualification-lane)'), touched).toBe('queue-master-fix');
      expect(byId.get('scripts/test-ci.mjs > (test-ci)'), touched).toBe('queue-master-fix');
    }
    // Parenthesized gate and runner identities can never resolve through
    // a vitest pass line: a singleton unaffected failure stays unknown.
    // The flaky verdict names a real test, so master's green module
    // resolves that one to probable-flake/rerun-failed instead.
    const singleton = await analyzeCiBaseline('owner/repo', github({ qualification: true, count: 1, pass: true, filePass: true }).gh);
    const singletonById = new Map(singleton.groups.map(g => [g.testId, g]));
    expect(singletonById.get('.github/scripts/ci-qualification-lane.mjs > (qualification-lane)')).toMatchObject({ classification: 'unknown', action: 'unknown' });
    expect(singletonById.get('scripts/test-ci.mjs > (test-ci)')).toMatchObject({ classification: 'unknown', action: 'unknown' });
    expect(singletonById.get('test/example.test.ts > owner status reports delivery')).toMatchObject({ classification: 'probable-flake', action: 'rerun-failed', master: 'pass' });
  });
  it('keeps unrecognized native path/lifecycle output unparsed', () => {
    for (const line of [
      '[native-path-lifecycle] aggregate hard-runtime-cap reached after soon',
      'native-path-lifecycle aggregate hard-runtime-cap reached after 900000ms',
      '[native-path-lifecycle] invalid native path/lifecycle test manifest',
      'invalid native path lifecycle test manifest',
      'Usage: test-native-path-lifecycle.mjs',
    ]) {
      expect(parseBaselineFailures(line, 'owner/repo'), line).toEqual([]);
    }
  });
  it('parses companion-smoke FAIL rows as gate failures', () => {
    // The scheduled companion-smoke workflow prints one
    // `<mark> <check-id>: <detail>` row per companion seam -- ok, warn,
    // FAIL or skip -- and closes with `N pass, N warn, N fail, N skip`.
    // Only FAIL rows are failures; warn and skip never fail the step.
    const failures = parseBaselineFailures(fixture('companion-smoke'), 'owner/repo');
    expect(failures.map(f => f.testId)).toEqual([
      'scripts/companion-workflow-smoke.mjs > (companion-smoke) stack:phantom-vault',
      'scripts/companion-workflow-smoke.mjs > (companion-smoke) locus:pin-report',
    ]);
    expect(failures[0]).toMatchObject({ file: 'scripts/companion-workflow-smoke.mjs', names: '(companion-smoke) stack:phantom-vault' });
    expect(failures[0]?.excerpt).toContain('stack:phantom-vault');
    // Timestamped job-log lines keep the rows and the tally.
    const stamped = fixture('companion-smoke').split('\n').map(l => `2026-01-01T00:00:00.0000000Z ${l}`).join('\n');
    expect(parseBaselineFailures(stamped, 'owner/repo').map(f => f.testId)).toEqual(failures.map(f => f.testId));
  });
  it('keeps unrecognized companion-smoke output unparsed', () => {
    // Rows count only inside a log carrying the smoke's own tally, and
    // the tally's fail count must equal the FAIL rows: truncation, a
    // second run or interleaved output is not one verdict.
    for (const log of [
      'FAIL stack:phantom-vault: phantom {"installed":false}',
      'FAIL stack:phantom-vault: phantom {"installed":false}\nFAIL locus:pin-report: pin hook exited 1\n3 pass, 1 warn, 1 fail, 1 skip',
      'FAIL stack:phantom-vault:\n1 pass, 0 warn, 1 fail, 0 skip',
      'FAIL stack:phantom-vault: phantom {"installed":false}\nFAIL locus:pin-report: pin hook exited 1\n3 pass, 1 warn, 2 fail, 1 skip\nFAIL extra:row: disagrees',
      'ok   stack:phantom-vault: installed\nwarn locus:pin-report: drift\nskip md:mdopen: absent\n3 pass, 1 warn, 0 fail, 1 skip',
      '{"ok":false,"checks":[{"id":"stack:phantom-vault","status":"fail"}]}',
    ]) {
      expect(parseBaselineFailures(log, 'owner/repo'), log.slice(0, 60)).toEqual([]);
    }
  });
  it('groups companion-smoke failures and attributes their closed input set', async () => {
    const report = await analyzeCiBaseline('owner/repo', github({ smoke: true }).gh);
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    expect(report.groups.map(g => g.testId)).toEqual([
      'scripts/companion-workflow-smoke.mjs > (companion-smoke) locus:pin-report',
      'scripts/companion-workflow-smoke.mjs > (companion-smoke) stack:phantom-vault',
    ]);
    for (const group of report.groups) {
      expect(group).toMatchObject({ classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', prs: [1, 2] });
      expect(group.brief).toContain(group.testId);
    }
    // The smoke script and the workflow step that invokes it are
    // pr-caused; everything else stays unattributed baseline evidence.
    for (const [touched, id] of [
      ['scripts/companion-workflow-smoke.mjs', 'scripts/companion-workflow-smoke.mjs > (companion-smoke) stack:phantom-vault'],
      ['.github/workflows/companion-smoke.yml', 'scripts/companion-workflow-smoke.mjs > (companion-smoke) locus:pin-report'],
    ] as const) {
      const caused = await analyzeCiBaseline('owner/repo', github({ smoke: true, touched }).gh);
      const byId = new Map(caused.groups.map(g => [g.testId, g.action]));
      expect(byId.get(id), touched).toBe('pr-caused');
    }
    for (const touched of ['docs/README.md', 'src/core/status.ts']) {
      const shared = await analyzeCiBaseline('owner/repo', github({ smoke: true, touched }).gh);
      expect(shared.groups.every(g => g.action === 'queue-master-fix'), touched).toBe(true);
    }
    // Parenthesized smoke identities can never resolve through a vitest
    // pass line: a singleton unaffected failure stays unknown.
    const singleton = await analyzeCiBaseline('owner/repo', github({ smoke: true, count: 1, pass: true, filePass: true }).gh);
    for (const group of singleton.groups) expect(group).toMatchObject({ classification: 'unknown', action: 'unknown' });
  });
  it('parses pool-bridge verdicts as per-check gate failures', () => {
    // The mac-python workflow's verify-pool-bridge step prints one
    // compact mac-pool-bridge-verify.v1 JSON verdict; each false check
    // is its own failure identity on the verify script.
    const failures = parseBaselineFailures(fixture('pool-bridge-shared'), 'owner/repo');
    expect(failures.map(f => f.testId)).toEqual([
      'contrib/mac/host-integration/verify-pool-bridge.sh > (pool-bridge) agentInside',
      'contrib/mac/host-integration/verify-pool-bridge.sh > (pool-bridge) agentOutsideBlocked',
    ]);
    expect(failures[0]).toMatchObject({
      file: 'contrib/mac/host-integration/verify-pool-bridge.sh',
      names: '(pool-bridge) agentInside',
    });
    expect(failures[0]?.excerpt).toContain('mac-pool-bridge-verify.v1');
    // Timestamped job-log lines keep the verdict row.
    const stamped = fixture('pool-bridge-shared').split('\n').map(l => `2026-01-01T00:00:00.0000000Z ${l}`).join('\n');
    expect(parseBaselineFailures(stamped, 'owner/repo').map(f => f.testId)).toEqual(failures.map(f => f.testId));
    // The mktemp-failure variant carries no schema and a single scratch
    // check; it is the same step's deterministic verdict.
    const scratch = parseBaselineFailures('{"ok":false,"checks":{"scratch":false},"profileSha256s":{}}', 'owner/repo');
    expect(scratch.map(f => f.testId)).toEqual([
      'contrib/mac/host-integration/verify-pool-bridge.sh > (pool-bridge) scratch',
    ]);
  });
  it('keeps unrecognized pool-bridge output unparsed', () => {
    // Only the producer's closed contract parses: the schema literal or
    // the scratch-only variant, ok strictly false, a bounded boolean
    // checks map with a false entry, and exactly one verdict per log.
    const verdict = (checks: string, extra = '') =>
      `{"schema":"mac-pool-bridge-verify.v1","mode":"macos","ok":false,"profileSha256s":{},"checks":{${checks}}${extra}}`;
    for (const log of [
      // Passing verdicts and foreign ok:false shapes.
      '{"schema":"mac-pool-bridge-verify.v1","mode":"macos","ok":true,"profileSha256s":{},"checks":{"agentInside":true}}',
      '{"ok":false,"checks":{"foo":false}}',
      '{"ok":"false","checks":{"scratch":false},"profileSha256s":{}}',
      // Wrong or missing schema on a non-scratch verdict.
      '{"schema":"other.v9","ok":false,"checks":{"agentInside":false}}',
      '{"ok":false,"checks":{"agentInside":false,"agentOutsideBlocked":true},"profileSha256s":{}}',
      // Malformed checks maps.
      verdict('"agentInside":"false"'),
      verdict(''),
      verdict('"agent inside":false'),
      // Two candidate verdicts in one log is not one verdict.
      `${verdict('"agentInside":false')}\n${verdict('"groupCancelled":false')}`,
      // Unrelated JSON.
      '{"unrelated":true,"nested":{"ok":false,"checks":{"x":false}}}',
    ]) {
      expect(parseBaselineFailures(log, 'owner/repo'), log.slice(0, 60)).toEqual([]);
    }
  });
  it('groups pool-bridge failures and attributes their closed input set', async () => {
    const report = await analyzeCiBaseline('owner/repo', github({ poolBridge: true }).gh);
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    expect(report.groups.map(g => g.testId)).toEqual([
      'contrib/mac/host-integration/verify-pool-bridge.sh > (pool-bridge) agentInside',
      'contrib/mac/host-integration/verify-pool-bridge.sh > (pool-bridge) agentOutsideBlocked',
    ]);
    for (const group of report.groups) {
      expect(group).toMatchObject({ classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', prs: [1, 2] });
      expect(group.brief).toContain(group.testId);
    }
    // The verify script, its sandbox profiles, the imported Python
    // modules and the workflow step are pr-caused; everything else
    // stays unattributed baseline evidence.
    for (const [touched, id] of [
      ['contrib/mac/host-integration/verify-pool-bridge.sh', 'contrib/mac/host-integration/verify-pool-bridge.sh > (pool-bridge) agentInside'],
      ['contrib/mac/host-integration/agent.sb', 'contrib/mac/host-integration/verify-pool-bridge.sh > (pool-bridge) agentOutsideBlocked'],
      ['contrib/mac/pool_bridge_reservation.py', 'contrib/mac/host-integration/verify-pool-bridge.sh > (pool-bridge) agentInside'],
      ['contrib/mac/pool_bridge_evidence.py', 'contrib/mac/host-integration/verify-pool-bridge.sh > (pool-bridge) agentOutsideBlocked'],
      ['.github/workflows/mac-python.yml', 'contrib/mac/host-integration/verify-pool-bridge.sh > (pool-bridge) agentInside'],
    ] as const) {
      const caused = await analyzeCiBaseline('owner/repo', github({ poolBridge: true, touched }).gh);
      const byId = new Map(caused.groups.map(g => [g.testId, g.action]));
      expect(byId.get(id), touched).toBe('pr-caused');
    }
    for (const touched of ['docs/README.md', 'contrib/mac/dispatchd.py', 'src/core/status.ts']) {
      const shared = await analyzeCiBaseline('owner/repo', github({ poolBridge: true, touched }).gh);
      expect(shared.groups.every(g => g.action === 'queue-master-fix'), touched).toBe(true);
    }
    // Parenthesized pool-bridge identities can never resolve through a
    // vitest pass line: a singleton unaffected failure stays unknown.
    const singleton = await analyzeCiBaseline('owner/repo', github({ poolBridge: true, count: 1, pass: true, filePass: true }).gh);
    for (const group of singleton.groups) expect(group).toMatchObject({ classification: 'unknown', action: 'unknown' });
  });
  it('emits master-observed failures no open PR reproduced', async () => {
    // The scheduled companion smoke never runs on PR heads, so its FAIL
    // rows are master evidence only: they group with no PR victims and
    // queue a master fix directly rather than hiding behind PR red.
    const report = await analyzeCiBaseline('owner/repo', github({ masterFixture: 'companion-smoke' }).gh);
    expect(report.master.known).toBe(true);
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    const smoke = report.groups.filter(g => g.file === 'scripts/companion-workflow-smoke.mjs');
    expect(smoke.map(g => g.testId)).toEqual([
      'scripts/companion-workflow-smoke.mjs > (companion-smoke) locus:pin-report',
      'scripts/companion-workflow-smoke.mjs > (companion-smoke) stack:phantom-vault',
    ]);
    for (const group of smoke) {
      expect(group).toMatchObject({ classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', prs: [], runs: [], unaffectedPrs: [] });
      expect(group.brief).toContain('master run no open pull request reproduced');
      expect(group.brief).toContain(group.testId);
    }
    // The PR-observed vitest failure keeps its richer evidence group.
    expect(report.groups.find(g => g.file === 'test/example.test.ts')).toMatchObject({ prs: [1, 2] });
    // Master-only groups queue like any shared-baseline fix.
    const dir = mkdtempSync(join(tmpdir(), 'ci-baseline-')); dirs.push(dir);
    const queued = enqueueBaselineFixes(report, join(dir, 'router-queue.md'));
    for (const group of smoke) expect(queued).toContain(group.jobId);
    // With no open PRs at all the same master evidence still groups.
    const empty = await analyzeCiBaseline('owner/repo', github({ count: 0, smoke: true }).gh);
    expect(empty.groups.map(g => g.testId)).toEqual(smoke.map(g => g.testId));
    expect(empty.groups.every(g => g.prs.length === 0 && g.action === 'queue-master-fix')).toBe(true);
  });
  it('parses rust toolchain failures as per-file gate identities', () => {
    // The native broker jobs print rustfmt diffs, rustc/clippy
    // diagnostics, build-script panics and --nocapture cargo test
    // panics; none of them carry a vitest, TAP or tsc shape.
    const failures = parseBaselineFailures(fixture('rust-shared'), 'owner/repo');
    expect(failures.map(f => f.testId)).toEqual([
      'desktop/src-tauri/src/lib.rs > (rust)',
      'desktop/src-tauri/src/voice/mod.rs > (rust)',
      'desktop/src-tauri/build.rs > (rust)',
      'desktop/src-tauri/src/lib.rs > (rust-test)',
      'desktop/src-tauri/src/lib.rs > (rustfmt)',
    ]);
    expect(failures[0]?.excerpt).toContain('error[E0308]: mismatched types');
    expect(failures[0]?.excerpt).toContain('--> src/lib.rs:10:5');
    expect(failures[0]?.excerpt).toContain('expected `i32`, found `&str`');
    expect(failures[1]?.excerpt).toContain('error[E0432]: unresolved import');
    expect(failures[2]?.excerpt).toContain("thread 'main' panicked at build.rs:10:5:");
    expect(failures[3]?.excerpt).toContain("thread 'tests::broken' panicked at src/lib.rs:42:9:");
    expect(failures[4]?.excerpt).toContain('Diff in desktop/src-tauri/src/lib.rs at line 10:');
    // Timestamped job-log lines keep every shape.
    const stamped = fixture('rust-shared').split('\n').map(l => `2026-01-01T00:00:00.0000000Z ${l}`).join('\n');
    expect(parseBaselineFailures(stamped, 'owner/repo').map(f => f.testId)).toEqual(failures.map(f => f.testId));
    // Absolute runner paths resolve through the checkout marker like
    // TAP locations and lint headers.
    const absolute = parseBaselineFailures('error[E0308]: mismatched types\n  --> /home/runner/work/repo/repo/desktop/src-tauri/src/deep/mod.rs:7:3', 'owner/repo');
    expect(absolute.map(f => f.testId)).toEqual(['desktop/src-tauri/src/deep/mod.rs > (rust)']);
  });
  it('keeps unrecognized rust output unparsed', () => {
    for (const log of [
      // cargo's own summaries carry no span.
      'error: could not compile `phantom` (lib) due to 1 previous error',
      // Warnings never fail cargo check/clippy without -D, so their
      // spans stay unattributed like eslint's warning rows.
      'warning: unused variable: `x`\n --> src/lib.rs:20:9\n  |\n20 |     let x = 1;',
      // Dependency and sysroot paths are absolute or ~-rooted and never
      // resolve through the crate-relative shapes.
      'error[E0308]: mismatched types\n  --> /home/runner/.cargo/registry/src/index.crates.io-6f17d22bba15001f/serde-1.0.228/src/lib.rs:1:1',
      'error[E0308]: mismatched types\n  --> ~/.cargo/registry/src/index.crates.io-6f17d22bba15001f/serde-1.0.228/src/lib.rs:1:1',
      // A test panic needs the FAILED verdict and a FAILED test name:
      // a caught panic inside a passing test mints no group.
      "thread 'tests::ok' panicked at src/lib.rs:42:9:\nassertion failed",
      'test result: ok. 4 passed; 0 failed',
      // rustfmt diffs name .rs files only.
      'Diff in README.md at line 3:',
      'Diff in src/styles.css at line 3:',
    ]) {
      expect(parseBaselineFailures(log, 'owner/repo'), log.split('\n')[0]).toEqual([]);
    }
    // A FAILED verdict with no matching test name still attributes the
    // panic when no per-test FAILED lines were printed at all.
    const bare = parseBaselineFailures("test result: FAILED. 0 passed; 1 failed\nthread 'tests::x' panicked at src/lib.rs:9:9:\nboom", 'owner/repo');
    expect(bare.map(f => f.testId)).toEqual(['desktop/src-tauri/src/lib.rs > (rust-test)']);
  });
  it('groups rust toolchain failures and attributes the native input set', async () => {
    const report = await analyzeCiBaseline('owner/repo', github({ rust: true }).gh);
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    expect(report.groups.map(g => g.testId)).toEqual([
      'desktop/src-tauri/build.rs > (rust)',
      'desktop/src-tauri/src/lib.rs > (rust)',
      'desktop/src-tauri/src/lib.rs > (rust-test)',
      'desktop/src-tauri/src/lib.rs > (rustfmt)',
      'desktop/src-tauri/src/voice/mod.rs > (rust)',
    ]);
    for (const group of report.groups) {
      expect(group).toMatchObject({ classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', prs: [1, 2] });
      expect(group.brief).toContain(group.testId);
    }
    // The crate compiles as one unit: every tracked native input -- the
    // exact files and src/capabilities/icons prefixes ci.yml's
    // cargo-inputs step fingerprints -- counts as touched for every rust
    // group. The fixture tree lists only the files the test needs.
    const tree = [
      '.github/workflows/ci.yml', 'Cargo.toml', 'Cargo.lock',
      'desktop/src-tauri/Cargo.toml', 'desktop/src-tauri/Cargo.lock',
      'desktop/src-tauri/build.rs', 'desktop/src-tauri/tauri.conf.json',
      'desktop/src-tauri/Info.plist', 'desktop/src-tauri/Entitlements.plist',
      'desktop/src-tauri/src/lib.rs', 'desktop/src-tauri/src/voice/mod.rs',
      'desktop/src-tauri/src/voice/other.rs', 'desktop/src-tauri/capabilities/main.json',
      'desktop/src-tauri/icons/icon.png',
    ].map(path => ({ path, type: 'blob', mode: '100644' }));
    for (const touched of ['desktop/src-tauri/src/lib.rs', 'desktop/src-tauri/src/voice/other.rs', 'desktop/src-tauri/tauri.conf.json', 'desktop/src-tauri/icons/icon.png', '.github/workflows/ci.yml']) {
      const caused = await analyzeCiBaseline('owner/repo', github({ rust: true, touched, tree }).gh);
      expect(caused.groups.every(g => g.action === 'pr-caused'), touched).toBe(true);
    }
    // Inputs outside the fingerprint stay unattributed: the crate's own
    // tree membership, not every repo file, decides touched.
    for (const touched of ['docs/README.md', 'package.json', 'src/core/status.ts', 'desktop/src-tauri/README.md']) {
      const shared = await analyzeCiBaseline('owner/repo', github({ rust: true, touched, tree }).gh);
      expect(shared.groups.every(g => g.action === 'queue-master-fix'), touched).toBe(true);
    }
    // An unreadable or truncated master tree fails the native-input
    // closure closed: touched stays unknown and no group can classify.
    for (const options of [{ treeError: true }, { treeTruncated: true }] as const) {
      const unknown = await analyzeCiBaseline('owner/repo', github({ rust: true, tree, ...options }).gh);
      expect(unknown.groups.every(g => g.classification === 'unknown'), JSON.stringify(options)).toBe(true);
    }
    // A singleton unaffected failure can never prove a master pass: the
    // parenthesized rust identities are not passable, so it stays unknown.
    const singleton = await analyzeCiBaseline('owner/repo', github({ rust: true, count: 1, pass: true, filePass: true }).gh);
    for (const group of singleton.groups) expect(group).toMatchObject({ classification: 'unknown', action: 'unknown' });
  });

  it('parses unrelated-PR recovery verdicts as gate failures', () => {
    // The scheduled recover workflow runs its script under
    // `set -euo pipefail`, so the ci-script-gate parser never sees it;
    // the script's own verdict lines are the evidence. A fatal mutation
    // result groups per HTTP status; skip/rerun/note/done lines are
    // progress and never parse.
    const failures = parseBaselineFailures(fixture('unrelated-recover'), 'owner/repo');
    expect(failures.map(f => f.testId)).toEqual([
      '.github/scripts/ci-unrelated-recover.mjs > (unrelated-recover) mutation-403',
    ]);
    expect(failures[0]).toMatchObject({ file: '.github/scripts/ci-unrelated-recover.mjs', names: '(unrelated-recover) mutation-403' });
    expect(failures[0]?.excerpt).toContain('status=403');
    // Abort and refuse verdicts group per reason slug -- each failure
    // class is a different repair.
    for (const [line, names] of [
      ['recover abort reason=master-checks-unreadable', '(unrelated-recover) master-checks-unreadable'],
      ['recover abort reason=no-recoverable-required-check', '(unrelated-recover) no-recoverable-required-check'],
      ['recover abort reason=state-unwritable', '(unrelated-recover) state-unwritable'],
      ['recover refuse reason=not-actions', '(unrelated-recover) not-actions'],
      ['recover result rerun pr=7 ok=false status=0', '(unrelated-recover) mutation-0'],
      ['recover result rerun pr=7 ok=false status=401', '(unrelated-recover) mutation-401'],
      ['recover result rerun pr=7 ok=false status=500', '(unrelated-recover) mutation-500'],
      ['recover result rerun pr=7 ok=false status=503', '(unrelated-recover) mutation-503'],
    ] as const) {
      const parsed = parseBaselineFailures(`${line}\n##[error]Process completed with exit code 1.`, 'owner/repo');
      expect(parsed.map(f => f.testId), line).toEqual([`.github/scripts/ci-unrelated-recover.mjs > ${names}`]);
    }
    // Timestamped job-log lines parse identically.
    const stamped = fixture('unrelated-recover').split('\n').map(l => `2026-01-01T00:00:00.0000000Z ${l}`).join('\n');
    expect(parseBaselineFailures(stamped, 'owner/repo').map(f => f.testId)).toEqual(failures.map(f => f.testId));
  });
  it('keeps unrecognized recovery output unparsed', () => {
    // Non-fatal mutation results (the script itself treats only 0, 401,
    // 403 and 5xx as fatal), progress lines and malformed verdicts stay
    // unparsed: the run exits 0 on them, so they are never evidence.
    for (const log of [
      'recover result rerun pr=7 ok=false status=404\nrecover done actions=0',
      'recover result rerun pr=7 ok=false status=422\nrecover done actions=1',
      'recover result rerun pr=7 ok=false status=499\nrecover done actions=0',
      'recover result rerun pr=7 ok=true status=200\nrecover done actions=1',
      'recover skip pr=7 reason=jobs-unknown check=Merge Gate\nrecover done actions=0',
      'recover rerun pr=7 sha=abc1234 run=1 attempt=1 check=Merge Gate\nrecover done actions=1',
      'recover note scan-capped kept=30\nrecover done actions=0',
      'recover abort\nrecover done actions=0',
      'recover abort reason=Has-Caps\n##[error]Process completed with exit code 1.',
      'recover result rerun pr=seven ok=false status=403',
    ]) {
      expect(parseBaselineFailures(log, 'owner/repo'), log.slice(0, 60)).toEqual([]);
    }
  });
  it('groups unrelated-recover failures and attributes their closed input set', async () => {
    const report = await analyzeCiBaseline('owner/repo', github({ recover: true }).gh);
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    expect(report.groups.map(g => g.testId)).toEqual([
      '.github/scripts/ci-unrelated-recover.mjs > (unrelated-recover) mutation-403',
    ]);
    const group = report.groups[0]!;
    expect(group).toMatchObject({ classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', prs: [1, 2] });
    expect(group.brief).toContain(group.testId);
    // The script and the workflow step that sparse-checks it out, wires
    // the token/state env and runs it are pr-caused; everything else
    // stays unattributed baseline evidence.
    for (const [touched, id] of [
      ['.github/scripts/ci-unrelated-recover.mjs', '.github/scripts/ci-unrelated-recover.mjs > (unrelated-recover) mutation-403'],
      ['.github/workflows/unrelated-pr-recover.yml', '.github/scripts/ci-unrelated-recover.mjs > (unrelated-recover) mutation-403'],
    ] as const) {
      const caused = await analyzeCiBaseline('owner/repo', github({ recover: true, touched }).gh);
      const byId = new Map(caused.groups.map(g => [g.testId, g.action]));
      expect(byId.get(id), touched).toBe('pr-caused');
    }
    for (const touched of ['docs/README.md', 'src/core/status.ts', '.github/tests/ci-unrelated-recover.test.mjs']) {
      const shared = await analyzeCiBaseline('owner/repo', github({ recover: true, touched }).gh);
      expect(shared.groups.every(g => g.action === 'queue-master-fix'), touched).toBe(true);
    }
    // Parenthesized recover identities can never resolve through a
    // vitest pass line: a singleton unaffected failure stays unknown.
    const singleton = await analyzeCiBaseline('owner/repo', github({ recover: true, count: 1, pass: true, filePass: true }).gh);
    for (const g of singleton.groups.filter(g => g.file === '.github/scripts/ci-unrelated-recover.mjs')) {
      expect(g).toMatchObject({ classification: 'unknown', action: 'unknown' });
    }
  });
  it('parses preflight predicted-red module verdicts', () => {
    // The scheduled preflight runs vitest with the JSON reporter, so no
    // FAIL lines reach the log; the progress reporter's `end failed`
    // module verdicts are the only per-file evidence, and they count
    // only inside a log carrying the run step's own `preflight run:`
    // closing verdict.
    const failures = parseBaselineFailures(fixture('preflight-reds'), 'owner/repo');
    expect(failures.map(f => f.testId)).toEqual([
      'test/authority-codeowners-310b.test.ts > (preflight)',
      'test/queue-gen.test.ts > (preflight)',
    ]);
    expect(failures[0]).toMatchObject({ file: 'test/authority-codeowners-310b.test.ts', names: '(preflight)' });
    expect(failures[0]?.excerpt).toContain('end failed test/authority-codeowners-310b.test.ts');
    // Timestamped job-log lines parse identically.
    const stamped = fixture('preflight-reds').split('\n').map(l => `2026-01-01T00:00:00.0000000Z ${l}`).join('\n');
    expect(parseBaselineFailures(stamped, 'owner/repo').map(f => f.testId)).toEqual(failures.map(f => f.testId));
  });
  it('keeps preflight progress lines unparsed without the run verdict', () => {
    // The same `[test-ci-progress] end failed` lines appear in every
    // test-ci.mjs run across ci.yml; without the preflight run step's
    // own closing verdict they are not preflight evidence. Truncated
    // runs, killed steps, plan/skipped outcomes and non-suite module
    // ids stay unparsed too.
    for (const log of [
      '[test-ci-progress] end failed test/example.test.ts',
      'preflight plan: fallback (no prior green full run), union 4, run 3, not_run 1\n[test-ci-progress] end failed test/example.test.ts',
      'preflight skipped: release-not-owed\n[test-ci-progress] end failed test/example.test.ts',
      'preflight run: red 0, unparsed true',
      'preflight run: red 2\n[test-ci-progress] end failed test/example.test.ts',
      'preflight run: red 2, unparsed false\n[test-ci-progress] end failed src/core/status.ts',
      'preflight run: red 2, unparsed false\n[test-ci-progress] end failed ../escape.test.ts',
      'preflight run: red 2, unparsed false\n[test-ci-progress] case-completed state=failed example.test.ts completed=3',
      'preflight run: red 2, unparsed false\n[test-ci-progress] end passed test/example.test.ts\n[test-ci-progress] end skipped test/other.test.ts',
    ]) {
      expect(parseBaselineFailures(log, 'owner/repo'), log.slice(0, 60)).toEqual([]);
    }
    // A green prediction emits the verdict but no failed modules.
    expect(parseBaselineFailures('preflight run: red 0, unparsed false\n[test-ci-progress] end passed test/example.test.ts', 'owner/repo')).toEqual([]);
  });
  it('emits preflight predicted reds as master-observed groups', async () => {
    // The preflight workflow runs only on master (schedule and
    // master-pinned dispatch), so its reds are master evidence no open
    // PR reproduced: they group with empty prs/runs and queue a master
    // fix directly.
    const report = await analyzeCiBaseline('owner/repo', github({ masterFixture: 'preflight-reds' }).gh);
    expect(report.master.known).toBe(true);
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    const preflight = report.groups.filter(g => g.names === '(preflight)');
    expect(preflight.map(g => g.testId)).toEqual([
      'test/authority-codeowners-310b.test.ts > (preflight)',
      'test/queue-gen.test.ts > (preflight)',
    ]);
    for (const group of preflight) {
      expect(group).toMatchObject({ classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', prs: [], runs: [], unaffectedPrs: [] });
      expect(group.brief).toContain('master run no open pull request reproduced');
      expect(group.brief).toContain(group.testId);
    }
    // The PR-observed vitest failure keeps its richer evidence group.
    expect(report.groups.find(g => g.file === 'test/example.test.ts')).toMatchObject({ prs: [1, 2] });
    const dir = mkdtempSync(join(tmpdir(), 'ci-baseline-')); dirs.push(dir);
    const queued = enqueueBaselineFixes(report, join(dir, 'router-queue.md'));
    for (const group of preflight) expect(queued).toContain(group.jobId);
  });
  it('attributes the weekly release-metrics script step to its gate', () => {
    // release-flow-metrics.yml runs `node .github/scripts/
    // ci-release-metrics.mjs --write ...` as a pure single-command step
    // on its weekly schedule; an infrastructure exit groups under the
    // script like the other whitelisted ci gates.
    const log = [
      '##[group]Run node .github/scripts/ci-release-metrics.mjs --write .github/metrics/release-flow.json',
      'node .github/scripts/ci-release-metrics.mjs --write .github/metrics/release-flow.json',
      'shell: /usr/bin/bash -e {0}',
      '##[endgroup]',
      'Error: release window unreadable',
      '##[error]Process completed with exit code 1.',
    ].join('\n');
    const failures = parseBaselineFailures(log, 'owner/repo');
    expect(failures.map(f => f.testId)).toEqual(['.github/scripts/ci-release-metrics.mjs > (release-metrics)']);
    expect(failures[0]).toMatchObject({ file: '.github/scripts/ci-release-metrics.mjs', names: '(release-metrics)' });
    // A companion test failure inside the same step still suppresses the
    // gate group.
    const suppressed = [
      '##[group]Run node --test .github/tests/ci-release-metrics.test.mjs',
      'node --test .github/tests/ci-release-metrics.test.mjs',
      'shell: /usr/bin/bash -e {0}',
      '##[endgroup]',
      'TAP version 13',
      'not ok 1 - window math',
      '##[error]Process completed with exit code 1.',
    ].join('\n');
    expect(parseBaselineFailures(suppressed, 'owner/repo')).toEqual([]);
  });
  it('parses cargo check/clippy diagnostics as per-file gate failures', () => {
    // The native-macos-broker-foundation job runs cargo check, clippy
    // -D warnings and test on desktop/src-tauri; rustc diagnostics
    // merge per file under (rust) like (typecheck). Package-relative
    // `src/…` locations gain the crate prefix; the trailing
    // `error: could not compile` carries no file and stays unparsed.
    const failures = parseBaselineFailures(fixture('rust-broker'), 'owner/repo');
    expect(failures.map(f => f.testId)).toEqual([
      'desktop/src-tauri/src/native_launchd_broker.rs > (rust)',
      'desktop/src-tauri/src/lib.rs > (rust)',
    ]);
    expect(failures[0]).toMatchObject({ file: 'desktop/src-tauri/src/native_launchd_broker.rs', names: '(rust)' });
    expect(failures[0]?.excerpt).toContain('error[E0308]');
    expect(failures[0]?.excerpt).toContain('--> src/native_launchd_broker.rs:412:9');
    // Timestamped job-log lines keep the diagnostics.
    const stamped = fixture('rust-broker').split('\n').map(l => `2026-01-01T00:00:00.0000000Z ${l}`).join('\n');
    expect(parseBaselineFailures(stamped, 'owner/repo').map(f => f.testId)).toEqual(failures.map(f => f.testId));
  });
  it('parses rustfmt check diffs and newline-style verdicts per file', () => {
    // rustfmt --check prints `Diff in <file> at line N:` per file needing
    // formatting; `Incorrect newline style in <file>` covers line-ending
    // drift. Absolute runner paths resolve through the checkout marker.
    const failures = parseBaselineFailures(fixture('rust-fmt'), 'owner/repo');
    expect(failures.map(f => f.testId)).toEqual([
      'desktop/src-tauri/src/native_updates.rs > (rustfmt)',
      'desktop/src-tauri/src/lib.rs > (rustfmt)',
      'desktop/src-tauri/src/voice/mod.rs > (rustfmt)',
    ]);
    for (const failure of failures) {
      expect(failure).toMatchObject({ names: '(rustfmt)' });
      expect(failure.testId).toBe(`${failure.file} > (rustfmt)`);
    }
    expect(failures[2]?.excerpt).toContain('Incorrect newline style');
  });
  it('parses cargo test FAILED lines by their panic location', () => {
    // `test <name> ... FAILED` pairs with the `panicked at <path>:l:c`
    // inside that test's capture block -- package-relative or absolute.
    const failures = parseBaselineFailures(fixture('rust-test'), 'owner/repo');
    expect(failures.map(f => f.testId)).toEqual([
      'desktop/src-tauri/src/native_launchd_broker.rs > (rust-test) native_launchd_broker::tests::revoke',
      'desktop/src-tauri/src/native_updates.rs > (rust-test) native_updates::tests::apply',
    ]);
    expect(failures[0]?.excerpt).toContain('panicked at src/native_launchd_broker.rs:412:9');
    expect(failures[1]?.excerpt).toContain('panicked at /home/runner/work/repo/repo/desktop/src-tauri/src/native_updates.rs:57:21');
  });
  it('keeps rustc- and cargo-test-shaped text without cargo context unparsed', () => {
    // A bare rustc span still groups: the earlier per-file parser does not
    // require cargo execution context. Broker-lane context below unlocks the
    // scheduled native job's shapes.
    expect(parseBaselineFailures('error[E0308]: mismatched types\n  --> src/lib.rs:1:1', 'owner/repo').map(f => f.testId)).toEqual(['desktop/src-tauri/src/lib.rs > (rust)']);
    // A vitest excerpt or fixture quoting rustc output must not mint a
    // phantom group: diagnostics and test verdicts require cargo
    // execution markers in the same log. rustfmt's own `Diff in` lines
    // are self-evidencing, but paths outside the crate stay unparsed.
    for (const log of [
            'test foo::bar ... FAILED\n---- foo::bar stdout ----\nthread \'foo::bar\' panicked at src/lib.rs:2:3:',
      'warning: unused variable\n  --> src/lib.rs:9:9\nwarning: `ashlar-desktop` (lib) generated 1 warning',
      'error: could not compile `ashlar-desktop` (lib) due to 2 previous errors',
      'error: test failed, to rerun pass `--lib`',
      'Diff in src/web-ui/pane.ts at line 3:',
      'Diff in ../outside.rs at line 3:',
      'Diff in /cargo/registry/src/index.crates.io-abc/serde-1.0.0/src/lib.rs at line 3:',
      '   Compiling ashlar-desktop v0.1.0\nerror[E0308]: mismatched types\n  --> /cargo/registry/src/index.crates.io-abc/serde-1.0.0/src/lib.rs:1:1',
      '   Compiling ashlar-desktop v0.1.0\ntest foo::bar ... FAILED\n---- foo::bar stdout ----\nnote: test did not panic as expected',
    ]) {
      expect(parseBaselineFailures(log, 'owner/repo'), log.slice(0, 60)).toEqual([]);
    }
    // Cargo context unlocks the same diagnostic shapes.
    const withContext = `   Compiling ashlar-desktop v0.1.0\nerror[E0308]: mismatched types\n  --> src/lib.rs:1:1`;
    expect(parseBaselineFailures(withContext, 'owner/repo').map(f => f.testId)).toEqual(['desktop/src-tauri/src/lib.rs > (rust)']);
  });
  it('groups Rust failures and attributes their closed crate input set', async () => {
    // All three identities group shared-baseline on untouched PRs; the
    // crate's own sources, manifests and toolchain files decide
    // pr-caused.
    const report = await analyzeCiBaseline('owner/repo', github({ rust: 'broker' }).gh);
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    expect(report.groups.map(g => g.testId)).toEqual([
      'desktop/src-tauri/src/lib.rs > (rust)',
      'desktop/src-tauri/src/native_launchd_broker.rs > (rust)',
    ]);
    for (const group of report.groups) {
      expect(group).toMatchObject({ classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', prs: [1, 2] });
      expect(group.brief).toContain(group.testId);
    }
    // The failing file itself and the crate inputs are pr-caused.
    for (const [fixture, touched, id] of [
      ['broker', 'desktop/src-tauri/src/native_launchd_broker.rs', 'desktop/src-tauri/src/native_launchd_broker.rs > (rust)'],
      ['broker', 'desktop/src-tauri/src/lib.rs', 'desktop/src-tauri/src/lib.rs > (rust)'],
      ['broker', 'desktop/src-tauri/Cargo.toml', 'desktop/src-tauri/src/lib.rs > (rust)'],
      ['fmt', 'desktop/src-tauri/src/native_updates.rs', 'desktop/src-tauri/src/native_updates.rs > (rustfmt)'],
      ['test', 'desktop/src-tauri/Cargo.lock', 'desktop/src-tauri/src/native_updates.rs > (rust-test) native_updates::tests::apply'],
    ] as const) {
      const caused = await analyzeCiBaseline('owner/repo', github({ rust: fixture, touched }).gh);
      const byId = new Map(caused.groups.map(g => [g.testId, g.action]));
      expect(byId.get(id), `${fixture} ${touched}`).toBe('pr-caused');
    }
    // rustfmt's input set is narrower: manifests cannot change a format
    // diff, so a Cargo.toml-only PR leaves the (rustfmt) group shared.
    const fmtManifest = await analyzeCiBaseline('owner/repo', github({ rust: 'fmt', touched: 'desktop/src-tauri/Cargo.toml' }).gh);
    expect(fmtManifest.groups.every(g => g.action === 'queue-master-fix')).toBe(true);
    for (const touched of ['docs/README.md', 'src/core/status.ts']) {
      const shared = await analyzeCiBaseline('owner/repo', github({ rust: 'broker', touched }).gh);
      expect(shared.groups.every(g => g.action === 'queue-master-fix'), touched).toBe(true);
    }
    // Parenthesized Rust identities can never resolve through a vitest
    // pass line: a singleton unaffected failure stays unknown.
    const singleton = await analyzeCiBaseline('owner/repo', github({ rust: 'broker', count: 1, pass: true, filePass: true }).gh);
    for (const group of singleton.groups) expect(group).toMatchObject({ classification: 'unknown', action: 'unknown' });
  });
  it('emits master-observed Rust failures no open PR reproduced', async () => {
    // The native broker job only runs on the scheduled master lane, so
    // its diagnostics are master evidence: they group with no PR victims
    // and queue a master fix directly.
    const report = await analyzeCiBaseline('owner/repo', github({ masterFixture: 'rust-broker' }).gh);
    expect(report.master.known).toBe(true);
    const rust = report.groups.filter(g => g.file.startsWith('desktop/src-tauri/'));
    expect(rust.map(g => g.testId)).toEqual([
      'desktop/src-tauri/src/lib.rs > (rust)',
      'desktop/src-tauri/src/native_launchd_broker.rs > (rust)',
    ]);
    for (const group of rust) {
      expect(group).toMatchObject({ classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', prs: [] });
      expect(group.brief).toContain('master run no open pull request reproduced');
    }
  });
  it('emits master-observed failures no open PR reproduced', async () => {
    // The scheduled companion smoke never runs on PR heads, so its FAIL
    // rows are master evidence only: they group with no PR victims and
    // queue a master fix directly rather than hiding behind PR red.
    const report = await analyzeCiBaseline('owner/repo', github({ masterFixture: 'companion-smoke' }).gh);
    expect(report.master.known).toBe(true);
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    const smoke = report.groups.filter(g => g.file === 'scripts/companion-workflow-smoke.mjs');
    expect(smoke.map(g => g.testId)).toEqual([
      'scripts/companion-workflow-smoke.mjs > (companion-smoke) locus:pin-report',
      'scripts/companion-workflow-smoke.mjs > (companion-smoke) stack:phantom-vault',
    ]);
    for (const group of smoke) {
      expect(group).toMatchObject({ classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', prs: [], runs: [], unaffectedPrs: [] });
      expect(group.brief).toContain('master run no open pull request reproduced');
      expect(group.brief).toContain(group.testId);
    }
    // The PR-observed vitest failure keeps its richer evidence group.
    expect(report.groups.find(g => g.file === 'test/example.test.ts')).toMatchObject({ prs: [1, 2] });
    // Master-only groups queue like any shared-baseline fix.
    const dir = mkdtempSync(join(tmpdir(), 'ci-baseline-')); dirs.push(dir);
    const queued = enqueueBaselineFixes(report, join(dir, 'router-queue.md'));
    for (const group of smoke) expect(queued).toContain(group.jobId);
    // With no open PRs at all the same master evidence still groups.
    const empty = await analyzeCiBaseline('owner/repo', github({ count: 0, smoke: true }).gh);
    expect(empty.groups.map(g => g.testId)).toEqual(smoke.map(g => g.testId));
    expect(empty.groups.every(g => g.prs.length === 0 && g.action === 'queue-master-fix')).toBe(true);
  });
  it('parses unittest -v failures under their discovered test modules', () => {
    // mac-python.yml runs `python3 -B -m unittest discover -v` in
    // contrib/mac/tests: one `test (module.Class.test) ... ok|FAIL|ERROR`
    // line per case, then `=`/`FAIL:`/`-` blocks and a
    // `FAILED (failures=…, errors=…)` tally. Each block groups under the
    // test module as `contrib/mac/tests/<module>.py > (unittest) ...`;
    // `unittest.loader._FailedTest.<module>` import errors group under
    // `(unittest)` alone.
    const failures = parseBaselineFailures(fixture('unittest-shared'), 'owner/repo');
    expect(failures.map(f => f.testId)).toEqual([
      'contrib/mac/tests/test_restock.py > (unittest) LeverageTests > test_leveraged',
      'contrib/mac/tests/test_missing_mod.py > (unittest)',
      'contrib/mac/tests/test_dispatchd.py > (unittest) DispatchTests > test_priority',
    ]);
    expect(failures[0]).toMatchObject({ file: 'contrib/mac/tests/test_restock.py', names: '(unittest) LeverageTests > test_leveraged' });
    expect(failures[0]?.excerpt).toContain('FileNotFoundError');
    expect(failures[1]).toMatchObject({ file: 'contrib/mac/tests/test_missing_mod.py', names: '(unittest)' });
    expect(failures[1]?.excerpt).toContain('ModuleNotFoundError');
    // Timestamped job-log lines parse identically.
    const stamped = fixture('unittest-shared').split('\n').map(l => `2026-01-01T00:00:00.0000000Z ${l}`).join('\n');
    expect(parseBaselineFailures(stamped, 'owner/repo').map(f => f.testId)).toEqual(failures.map(f => f.testId));
    // A class-level setUpClass/tearDownClass error carries `module.Class`
    // with no method and groups under the class alone.
    const classLevel = [
      '======================================================================',
      'ERROR: setUpClass (test_dispatchd.DispatchTests)',
      '----------------------------------------------------------------------',
      'Traceback (most recent call last):',
      '  File "test_dispatchd.py", line 9, in setUpClass',
      'RuntimeError: boom',
      '----------------------------------------------------------------------',
      'Ran 0 tests in 0.001s',
      '',
      'FAILED (errors=1)',
    ].join('\n');
    expect(parseBaselineFailures(classLevel, 'owner/repo').map(f => f.testId))
      .toEqual(['contrib/mac/tests/test_dispatchd.py > (unittest) DispatchTests']);
  });
  it('keeps unrecognized unittest output unparsed', () => {
    // Blocks count only inside a log carrying exactly one `Ran N tests`
    // line and one FAILED/OK summary, and a FAILED tally's
    // failure/error/unexpected-success counts must equal the parsed
    // blocks: truncation, a second suite run, an OK suite or a foreign
    // `OK`/`FAILED` line is not one verdict.
    const tally = 'FAILED (failures=1, errors=2)';
    const ran = '----------------------------------------------------------------------\nRan 57 tests in 12.345s\n';
    for (const log of [
      ran + '\nOK\n',
      ran + '\nOK (skipped=3)\n',
      'Ran 5 tests in 0.100s\n\n' + tally + '\n',
      fixture('unittest-shared').replace(tally, 'FAILED (failures=2, errors=2)'),
      fixture('unittest-shared') + '\nOK\n',
      fixture('unittest-shared') + '\nRan 1 tests in 0.001s\n',
      'ERROR: test_x (test_mod.TestX.test_x)\n' + ran + '\n' + tally + '\n',
      'FAIL: test_x (test_mod.TestX.test_x)\n' + ran + '\nFAILED (unexpected successes=1)\n',
    ]) {
      expect(parseBaselineFailures(log, 'owner/repo'), log.slice(0, 60)).toEqual([]);
    }
  });
  it('groups unittest failures and attributes the contrib/mac suite inputs', async () => {
    // The suite's dependency set is the contrib/mac machinery tree minus
    // markdown docs and sibling test modules (each test_*.py is an
    // independent unittest module), plus the workflow and the repo
    // files the suite reads outside contrib/mac.
    const tree = [
      { path: 'contrib/mac/dispatchd.py', type: 'blob', mode: '100644' },
      { path: 'contrib/mac/restock.py', type: 'blob', mode: '100644' },
      { path: 'contrib/mac/install.sh', type: 'blob', mode: '100755' },
      { path: 'contrib/mac/README.md', type: 'blob', mode: '100644' },
      { path: 'contrib/mac/tests/test_restock.py', type: 'blob', mode: '100644' },
      { path: 'contrib/mac/tests/test_other.py', type: 'blob', mode: '100644' },
      { path: 'contrib/mac/tests/fixtures/posture.json', type: 'blob', mode: '100644' },
      { path: 'fleet/manifest.json', type: 'blob', mode: '100644' },
    ];
    const report = await analyzeCiBaseline('owner/repo', github({ unittest: true, tree }).gh);
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    expect(report.master.known).toBe(true);
    const groups = report.groups.filter(g => g.file.startsWith('contrib/mac/tests/'));
    expect(groups.map(g => g.testId)).toEqual([
      'contrib/mac/tests/test_dispatchd.py > (unittest) DispatchTests > test_priority',
      'contrib/mac/tests/test_missing_mod.py > (unittest)',
      'contrib/mac/tests/test_restock.py > (unittest) LeverageTests > test_leveraged',
    ]);
    for (const group of groups) {
      expect(group).toMatchObject({ classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', prs: [1, 2] });
    }
    // Machinery, fixtures, static inputs and the failing module itself
    // are pr-caused; markdown docs and sibling test modules stay
    // unattributed baseline evidence.
    for (const touched of [
      'contrib/mac/dispatchd.py',
      'contrib/mac/tests/fixtures/posture.json',
      'fleet/manifest.json',
      'test/fixtures/lane-capabilities/prompts.json',
      '.github/workflows/mac-python.yml',
    ]) {
      const caused = await analyzeCiBaseline('owner/repo', github({ unittest: true, tree, touched }).gh);
      const byId = new Map(caused.groups.map(g => [g.testId, g.action]));
      for (const group of groups) expect(byId.get(group.testId), touched).toBe('pr-caused');
    }
    // The failing module's own file is pr-caused for its group only:
    // sibling test modules are independent and stay shared-baseline.
    const ownFile = await analyzeCiBaseline('owner/repo', github({ unittest: true, tree, touched: 'contrib/mac/tests/test_restock.py' }).gh);
    const ownById = new Map(ownFile.groups.map(g => [g.testId, g.action]));
    expect(ownById.get('contrib/mac/tests/test_restock.py > (unittest) LeverageTests > test_leveraged')).toBe('pr-caused');
    expect(ownById.get('contrib/mac/tests/test_dispatchd.py > (unittest) DispatchTests > test_priority')).toBe('queue-master-fix');
    expect(ownById.get('contrib/mac/tests/test_missing_mod.py > (unittest)')).toBe('queue-master-fix');
    for (const touched of ['contrib/mac/README.md', 'contrib/mac/tests/test_other.py', 'docs/README.md']) {
      const shared = await analyzeCiBaseline('owner/repo', github({ unittest: true, tree, touched }).gh);
      expect(shared.groups.filter(g => g.file.startsWith('contrib/mac/tests/')).every(g => g.action === 'queue-master-fix'), touched).toBe(true);
    }
    // An unreadable or truncated tree listing fails the dependency set
    // closed: touched stays unknown rather than guessing pr-caused.
    for (const options of [{ treeError: true }, { treeTruncated: true }]) {
      const unknown = await analyzeCiBaseline('owner/repo', github({ unittest: true, tree, touched: 'contrib/mac/dispatchd.py', ...options }).gh);
      for (const group of unknown.groups.filter(g => g.file.startsWith('contrib/mac/tests/'))) {
        expect(group).toMatchObject({ classification: 'unknown', action: 'unknown' });
      }
    }
    // Parenthesized unittest identities can never resolve through a
    // vitest pass line: a singleton unaffected failure stays unknown.
    const singleton = await analyzeCiBaseline('owner/repo', github({ unittest: true, tree, count: 1, pass: true, filePass: true }).gh);
    for (const group of singleton.groups.filter(g => g.file.startsWith('contrib/mac/tests/'))) {
      expect(group).toMatchObject({ classification: 'unknown', action: 'unknown' });
    }
  });
  it('emits unittest failures as master-observed evidence on a red master run', async () => {
    // mac-python.yml's pull_request checkout is unpinned, so its PR runs
    // can never prove head evidence; the parser's reach is master
    // evidence. Before the unittest shape parsed, a red mac-python
    // master run marked masterKnown false and queued no fix.
    const report = await analyzeCiBaseline('owner/repo', github({ masterFixture: 'unittest-shared' }).gh);
    expect(report.master.known).toBe(true);
    expect(report.freshness.map(p => p.state)).toEqual(['fresh', 'fresh']);
    const uni = report.groups.filter(g => g.file.startsWith('contrib/mac/tests/'));
    expect(uni.map(g => g.testId)).toEqual([
      'contrib/mac/tests/test_dispatchd.py > (unittest) DispatchTests > test_priority',
      'contrib/mac/tests/test_missing_mod.py > (unittest)',
      'contrib/mac/tests/test_restock.py > (unittest) LeverageTests > test_leveraged',
    ]);
    for (const group of uni) {
      expect(group).toMatchObject({ classification: 'shared-baseline', action: 'queue-master-fix', master: 'fail', prs: [], runs: [], unaffectedPrs: [] });
      expect(group.brief).toContain('master run no open pull request reproduced');
      expect(group.brief).toContain(group.testId);
    }
  });
  it('keeps TAP indentation on timestamped job-log lines', () => {
    const block = [
      'TAP version 13',
      '# Subtest: outer',
      '    # Subtest: inner',
      '        not ok 1 - leaf',
      '          ---',
      "          type: 'test'",
      "          location: '/home/runner/work/repo/repo/.github/tests/nested.test.mjs:9:1'",
      "          failureType: 'testCodeFailure'",
      '          ...',
      '        1..1',
      '    1..1',
      '1..1',
    ];
    const stamped = block.map(l => `2026-01-01T00:00:00.0000000Z ${l}`).join('\n');
    const failures = parseBaselineFailures(stamped, 'owner/repo');
    expect(failures.map(f => f.testId)).toEqual(['.github/tests/nested.test.mjs > outer > inner > leaf']);
    expect(parseBaselineFailures(block.join('\n'), 'owner/repo').map(f => f.testId)).toEqual(failures.map(f => f.testId));
  });
  it('resolves bundler-style imports across the dependency closure', async () => {
    const contents = {
      'test/example.test.ts': "import './helper.js';\nimport './format';\nimport './panes';\nimport './data.json';\nimport './theme.css';\nimport raw from './snippet.ts?raw';",
      'test/helper.ts': 'export const helper = 1;',
      'test/format.tsx': 'export const format = 1;',
      'test/panes/index.ts': 'export const panes = 1;',
      'test/data.json': '{}',
      'test/theme.css': 'body {}',
      'test/snippet.ts': 'export const snippet = 1;',
    };
    const untouched = await analyzeCiBaseline('owner/repo', github({ contents }).gh);
    expect(untouched.groups[0]?.classification).toBe('shared-baseline');
    for (const dep of ['test/helper.ts', 'test/format.tsx', 'test/panes/index.ts', 'test/data.json', 'test/theme.css', 'test/snippet.ts']) {
      const report = await analyzeCiBaseline('owner/repo', github({ contents, touched: dep }).gh);
      expect(report.groups[0]?.action, dep).toBe('pr-caused');
    }
  });
  it('fails closed when a dependency probe errors instead of 404ing', async () => {
    const contents = { 'test/example.test.ts': "import './helper.js';" };
    const report = await analyzeCiBaseline('owner/repo', github({ contents, contentsMiss: 'error' }).gh);
    expect(report.groups[0]?.classification).toBe('unknown');
  });
  it('groups web-ui suite failures and resolves bundler imports', async () => {
    const contents = {
      'src/web-ui/design/tokens.test.tsx': "import { palette } from './palette.js';\nimport sheet from '../global.css';",
      'src/web-ui/design/palette.ts': "import './palette-extra';",
      'src/web-ui/design/palette-extra.tsx': 'export const extra = 1;',
      'src/web-ui/global.css': 'body {}',
    };
    const report = await analyzeCiBaseline('owner/repo', github({ web: true, contents }).gh);
    expect(report.groups[0]).toMatchObject({ file: 'src/web-ui/design/tokens.test.tsx', classification: 'shared-baseline', action: 'queue-master-fix' });
    for (const dep of ['src/web-ui/design/palette.ts', 'src/web-ui/design/palette-extra.tsx', 'src/web-ui/global.css']) {
      const caused = await analyzeCiBaseline('owner/repo', github({ web: true, contents, touched: dep }).gh);
      expect(caused.groups[0]?.action, dep).toBe('pr-caused');
    }
    const flake = await analyzeCiBaseline('owner/repo', github({ web: true, contents, count: 1, pass: true }).gh);
    expect(flake.groups[0]?.action).toBe('rerun-failed');
  });
  it('counts runner-harness files as dependencies of every governed suite', async () => {
    const contents = {
      'test/example.test.ts': "import { it } from 'vitest';",
      'vitest.config.ts': "export default { test: { setupFiles: ['./test/setup/home.ts'] } };",
      'test/setup/home.ts': "import '../../src/core/real-home.js';",
      'src/core/real-home.ts': 'export const home = 1;',
    };
    // A PR breaking the suite through the injected setup file, its imports, the
    // config itself, or the toolchain config is PR-caused — the test's own
    // import closure never sees any of them, so this used to read as a flake.
    for (const touched of ['vitest.config.ts', 'test/setup/home.ts', 'src/core/real-home.ts', 'tsconfig.json']) {
      const report = await analyzeCiBaseline('owner/repo', github({ count: 1, pass: true, touched, contents }).gh);
      expect(report.groups[0]?.action, touched).toBe('pr-caused');
    }
    const flake = await analyzeCiBaseline('owner/repo', github({ count: 1, pass: true, touched: 'docs/README.md', contents }).gh);
    expect(flake.groups[0]?.action).toBe('rerun-failed');
  });
  it.each(['tsconfig.json', 'jsconfig.json'])('attributes a newly added suite-local %s to the PR', async config => {
    const contents = {
      'src/web-ui/design/tokens.test.tsx': "import { it } from 'vitest';",
      'tsconfig.json': '{}',
    };
    const baseline = { web: true, contents, pass: true, count: 1 };
    const created = await analyzeCiBaseline('owner/repo', github({
      ...baseline, touched: `src/web-ui/design/${config}`,
    }).gh);
    expect(created.groups[0]?.action).toBe('pr-caused');

    const unrelated = await analyzeCiBaseline('owner/repo', github({
      ...baseline, touched: `src/web-ui/other/${config}`,
    }).gh);
    expect(unrelated.groups[0]?.action).toBe('rerun-failed');
  });
  it('scopes harness deps to the config that governs each suite', async () => {
    const contents = {
      'test/example.test.ts': "import { it } from 'vitest';",
      'vitest.config.ts': "export default { test: { include: ['test/**/*.test.ts'], setupFiles: ['./test/setup/home.ts'] } };",
      'test/setup/home.ts': 'export {};',
      'src/web-ui/design/tokens.test.tsx': "import { it } from 'vitest';",
      'vitest.config.web.ts': "export default { test: { include: ['src/web-ui/**/*.test.{ts,tsx}'], setupFiles: ['./src/web-ui/test/setup.ts'] } };",
      'src/web-ui/test/setup.ts': 'export {};',
    };
    // The web suite runs under vitest.config.web.ts only: a PR touching the
    // backend config or its setup file leaves the web failure unattributed.
    for (const touched of ['vitest.config.ts', 'test/setup/home.ts']) {
      const report = await analyzeCiBaseline('owner/repo', github({ web: true, contents, touched }).gh);
      expect(report.groups[0]?.action, touched).toBe('queue-master-fix');
    }
    for (const touched of ['vitest.config.web.ts', 'src/web-ui/test/setup.ts']) {
      const report = await analyzeCiBaseline('owner/repo', github({ web: true, contents, touched }).gh);
      expect(report.groups[0]?.action, touched).toBe('pr-caused');
    }
  });
  it.each([
    { count: 1, pass: true },
    { count: 2, pass: false },
  ])('withholds CI actions when a PR adds a root Vitest config ($count PRs)', async options => {
    const contents = {
      'test/example.test.ts': "import { it } from 'vitest';",
      'vitest.config.ts': "export default { test: { include: ['test/**/*.test.ts'] } };",
    };
    const report = await analyzeCiBaseline('owner/repo', github({
      ...options, touched: 'vitest.config.extra.ts', contents,
    }).gh);
    expect(report.freshness.map(pr => pr.state)).toEqual(Array(options.count).fill('fresh'));
    expect(report.groups).toHaveLength(1);
    expect(report.groups[0]).toMatchObject({ classification: 'unknown', action: 'unknown', unaffectedPrs: [] });
    expect(report.updates).toEqual([]);
  });
  it('fails closed when a harness probe errors or a setup entry is a glob', async () => {
    const contents = {
      'test/example.test.ts': "import { it } from 'vitest';",
      'vitest.config.ts': "export default { test: { setupFiles: ['./test/setup/home.ts'] } };",
      'test/setup/home.ts': 'export {};',
    };
    const errored = await analyzeCiBaseline('owner/repo', github({ count: 1, pass: true, touched: 'test/setup/home.ts', contents, contentsError: ['vitest.config.ts'] }).gh);
    expect(errored.groups[0]?.classification).toBe('unknown');
    const globbed = { ...contents, 'vitest.config.ts': "export default { test: { setupFiles: ['./test/setup/*.ts'] } };" };
    const globbedReport = await analyzeCiBaseline('owner/repo', github({ count: 1, pass: true, touched: 'test/setup/home.ts', contents: globbed }).gh);
    expect(globbedReport.groups[0]?.classification).toBe('unknown');
  });
  it('handles empty PR lists, invalid repositories, and empty logs', async () => {
    expect((await analyzeCiBaseline('owner/repo', github({ count: 0, pass: true }).gh)).groups).toEqual([]);
    await expect(analyzeCiBaseline('../bad', github().gh)).rejects.toThrow('Invalid repository');
    expect(parseBaselineFailures('')).toEqual([]);
  });
  it('caps and scrubs failure summaries', () => {
    const failures = parseBaselineFailures((fixture('shared') + 'AssertionError: ' + 'x'.repeat(4000) + '\n').repeat(150));
    expect(failures).toHaveLength(100);
    expect(failures.every(f => f.excerpt.length <= 2000)).toBe(true);
    const secret = 'ghp_' + 'a'.repeat(36);
    expect(parseBaselineFailures(fixture('shared') + `AssertionError: ${secret}`)[0]?.excerpt).not.toContain(secret);
  });
  it.each([false, true])('withholds a named master pass after a same-file suite-load failure (file summary: %s)', async filePass => {
    for (const count of [1, 2]) {
      const { gh } = github({ count, pass: true, filePass, extraMasterJob: 'failure' });
      const analyze = (file: string) => analyzeCiBaseline('owner/repo', async args => {
        if (args[1]?.endsWith('/jobs/30/logs')) {
          const stdout = `/usr/bin/git log -1 --format=%H\n${master}\n${fixture('suite-shared').replaceAll('test/example.test.ts', file)}`;
          return { ok: true, stdout, stderr: '' };
        }
        return gh(args);
      });
      const conflicted = await analyze('test/example.test.ts');
      expect(conflicted.master.known).toBe(true);
      const named = conflicted.groups.find(g => g.testId === 'test/example.test.ts > owner status > reports delivery');
      expect(named).toMatchObject({
        classification: count === 1 ? 'unknown' : 'shared-baseline',
        action: count === 1 ? 'unknown' : 'queue-master-fix',
        master: 'unknown',
      });
      expect(conflicted.updates.filter(update => update.testId === named?.testId).map(update => update.ready)).toEqual(count === 1 ? [] : [false, false]);
      const unrelated = await analyze('test/other.test.ts');
      const other = unrelated.groups.find(g => g.testId === 'test/example.test.ts > owner status > reports delivery');
      expect(other).toMatchObject({ master: 'pass' });
    }
  });
  it.each([
    ['test/example.test.ts', 'unknown', 'unknown'],
    ['test/other.test.ts', 'pass', 'rerun-failed'],
  ])('checks module pass evidence against a master case failure in %s', async (failedFile, masterVerdict, action) => {
    const { gh } = github({ count: 1, pass: true, filePass: true, extraMasterJob: 'failure' });
    const report = await analyzeCiBaseline('owner/repo', async args => {
      const result = await gh(args);
      return args[1]?.endsWith('/jobs/30/logs')
        ? { ...result, stdout: `/usr/bin/git log -1 --format=%H\n${master}\n${fixture('flaky-shared').replace('test/example.test.ts', failedFile)}` }
        : result;
    });
    expect(report.master.known).toBe(true);
    const named = report.groups.find(g => g.testId === 'test/example.test.ts > owner status > reports delivery');
    expect(named).toMatchObject({ master: masterVerdict, action });
  });
  it.each(['tsconfig.json', 'jsconfig.json'])('attributes a newly added suite-local %s to the PR', async config => {
    const contents = {
      'src/web-ui/design/tokens.test.tsx': "import { it } from 'vitest';",
      'tsconfig.json': '{}',
    };
    const baseline = { web: true, contents, pass: true, count: 1 };
    const created = await analyzeCiBaseline('owner/repo', github({
      ...baseline, touched: `src/web-ui/design/${config}`,
    }).gh);
    expect(created.groups[0]?.action).toBe('pr-caused');
    const unrelated = await analyzeCiBaseline('owner/repo', github({
      ...baseline, touched: `src/web-ui/other/${config}`,
    }).gh);
    expect(unrelated.groups[0]?.action).toBe('rerun-failed');
  });
  it('reads every page of a capped master runs list', async () => {
    const { gh } = github({ count: 1, pass: true });
    let pages = 0;
    const report = await analyzeCiBaseline('owner/repo', async args => {
      const endpoint = args[1] ?? '';
      if (!endpoint.includes('/actions/runs?') || !endpoint.includes(`head_sha=${master}`)) return gh(args);
      pages += 1;
      const pad = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({
        id: from + i, workflow_id: 1, status: 'completed', head_sha: master,
        path: '.github/workflows/ci.yml',
      }));
      const workflow_runs = pages === 1
        ? [{ id: 1, workflow_id: 1, status: 'completed', head_sha: master, path: '.github/workflows/ci.yml' }, ...pad(2, 99)]
        : pad(101, 50);
      return { ok: true, stdout: JSON.stringify({ total_count: 150, workflow_runs }), stderr: '' };
    });
    expect(pages).toBe(2);
    expect(report.master).toEqual({ head: master, known: true });
    expect(report.freshness.map(p => p.state)).toEqual(['fresh']);
  });
  it('marks the master runs list unknown past the page cap', async () => {
    const { gh } = github({ count: 1, pass: true });
    let pages = 0;
    const report = await analyzeCiBaseline('owner/repo', async args => {
      const endpoint = args[1] ?? '';
      if (!endpoint.includes('/actions/runs?') || !endpoint.includes(`head_sha=${master}`)) return gh(args);
      pages += 1;
      const workflow_runs = Array.from({ length: 100 }, (_, i) => ({
        id: pages * 1000 + i, workflow_id: 1, status: 'completed', head_sha: master,
        path: '.github/workflows/ci.yml',
      }));
      return { ok: true, stdout: JSON.stringify({ total_count: 501, workflow_runs }), stderr: '' };
    });
    expect(pages).toBe(5);
    expect(report.master).toEqual({ head: master, known: false });
  });
  it('queues only master-fix briefs at work tier, deduplicated', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ci-baseline-')); dirs.push(dir);
    const path = join(dir, 'router-queue.md');
    const report = await analyzeCiBaseline('owner/repo', github().gh);
    expect(enqueueBaselineFixes(report, path)).toHaveLength(1);
    expect(enqueueBaselineFixes(report, path)).toEqual([]);
    expect(readFileSync(path, 'utf8')).toContain('tier=work, needs=git|gh|node');
    const caused = await analyzeCiBaseline('owner/repo', github({ touched: 'test/example.test.ts' }).gh);
    expect(enqueueBaselineFixes(caused, path)).toEqual([]);
    expect(() => enqueueBaselineFixes(report, 'relative')).toThrow('absolute');
  });
  it('re-queues a persistent shared-baseline failure as the next generation after DONE', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ci-baseline-')); dirs.push(dir);
    const path = join(dir, 'router-queue.md');
    const report = await analyzeCiBaseline('owner/repo', github().gh);
    const jobId = report.groups.find(g => g.action === 'queue-master-fix')!.jobId;
    expect(enqueueBaselineFixes(report, path)).toEqual([jobId]);
    const queued = readFileSync(path, 'utf8');
    writeFileSync(path, queued.replace(`- READY ${jobId} `, `- DONE ${jobId} `));
    expect(enqueueBaselineFixes(report, path)).toEqual([`${jobId}-G2`]);
    const text = readFileSync(path, 'utf8');
    expect(text).toContain(`- READY ${jobId}-G2 (P1, repo=repo, tier=work, needs=git|gh|node): `);
    expect(text).toContain('Stabilization attempt 2');
    expect(text).toContain(`${jobId}-G2`);
    writeFileSync(path, text.replace(`- READY ${jobId}-G2 `, `- DONE ${jobId}-G2 `));
    expect(enqueueBaselineFixes(report, path)).toEqual([`${jobId}-G3`]);
    writeFileSync(path, readFileSync(path, 'utf8').replace(`- READY ${jobId}-G3 `, `- DONE ${jobId}-G3 `));
    expect(enqueueBaselineFixes(report, path)).toEqual([]);
  });
  it('plans updates without mutation, applies only after verified merged fix', async () => {
    const { gh, calls } = github({ pass: true, merged: true });
    const report = await analyzeCiBaseline('owner/repo', gh);
    expect(report.updates).toHaveLength(2);
    expect(calls.some(c => c.includes('PUT'))).toBe(false);
    expect(await applyBaselineUpdates(report, gh)).toEqual([{ pr: 1, state: 'updated' }, { pr: 2, state: 'updated' }]);
    expect(calls.filter(c => c.includes('PUT'))).toHaveLength(2);
    expect(calls.find(c => c.includes('PUT'))).toContain(`expected_head_sha=${head}`);
    const unmerged = github({ pass: true });
    expect((await applyBaselineUpdates(report, unmerged.gh)).every(r => r.state.startsWith('skipped'))).toBe(true);
    expect(unmerged.calls.some(c => c.includes('PUT'))).toBe(false);
  });
  it('rejects malformed CLI arguments before reading GitHub', async () => {
    expect(await cmdCiBaseline(['baseline', '--queue-file', 'relative'])).toBe(2);
    expect(await cmdCiBaseline(['baseline', '--wat'])).toBe(2);
    expect(await cmdCiBaseline(['baseline', '--help'])).toBe(0);
  });
});
