import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runCodemodeCli } from '../src/cli/codemode.js';
import { CI_FIXUP, PR_DRAIN, PR_REWRITE, familyForJob } from '../src/core/codemode/builtin.js';
import { candidates, extractCommands, gatherEvidence, jobType, normalizeCommand } from '../src/core/codemode/evidence.js';
import { isReadOnlyArgv, replay } from '../src/core/codemode/replay.js';
import { readCodemodeFeed } from '../src/core/codemode/feed.js';
import { cheapestLane, parseRoster } from '../src/core/codemode/route.js';
import { DRIFT_DEMOTE, isDemoted, nextCompiled, readLedger, savings, type LedgerRow } from '../src/core/codemode/store.js';
import type { CompileEvidence, CompiledScript, Runner, ScriptTemplate } from '../src/core/codemode/types.js';

const EVIDENCE: CompileEvidence = {
  windowDays: 14,
  minRuns: 3,
  runs: 3,
  jobs: [],
  signatureHits: {},
  logsRead: 3,
  baseline: { runs: 19, emptyRuns: 14, medianWallS: 400, medianEmptyWallS: 265, medianEmptyTokens: 90000, tokenSamples: 5 },
};

function compiled(t: ScriptTemplate, version = 1): CompiledScript {
  return { ...t, version, sha256: 'x', status: 'promoted', compiledAt: '2026-12-15T00:00:00Z', evidence: EVIDENCE };
}

function fake(map: Record<string, [number, unknown]>): Runner & { calls: string[][] } {
  const calls: string[][] = [];
  const r = (async (argv: string[]) => {
    calls.push(argv);
    const hit = map[argv.slice(0, 3).join(' ')];
    if (!hit) return { exit: 1, stdout: '' };
    return { exit: hit[0], stdout: typeof hit[1] === 'string' ? hit[1] : JSON.stringify(hit[1]) };
  }) as unknown as Runner & { calls: string[][] };
  r.calls = calls;
  return r;
}

const DRAIN_PROMPT = 'RQ-DRAIN-phantom-1010-R2 (P1, pool=codex-local, repo=phantom): Rebase PR #1010 onto master\n- codex-local: live 3 / target 3\n- codex-personal: live 0 / target 20\n';

describe('code mode replay', () => {
  it('settles a closed drain PR with read-only probes and no model', async () => {
    const r = fake({ 'gh pr view': [0, { state: 'CLOSED' }], 'gh pr list': [0, []] });
    const res = await replay(compiled(PR_DRAIN), { job: 'RQ-DRAIN-phantom-1010-R2', prompt: DRAIN_PROMPT }, r);
    expect(res).toMatchObject({ verdict: 'noop', reason: 'pr_1010_closed', drift: false });
    expect(r.calls.every((a) => isReadOnlyArgv(a))).toBe(true);
    expect(r.calls[0]).toEqual(['gh', 'pr', 'view', '1010', '-R', 'ashlrai/phantom', '--json', 'state,mergedAt,closedAt,mergeStateStatus']);
  });

  it('stops at the first rule that settles (merged PR needs one probe)', async () => {
    const r = fake({ 'gh pr view': [0, { state: 'MERGED' }] });
    const res = await replay(compiled(PR_DRAIN), { job: 'RQ-DRAIN-phantom-1010-R2', prompt: DRAIN_PROMPT }, r);
    expect(res.reason).toBe('pr_1010_merged');
    expect(r.calls).toHaveLength(1);
  });

  it('matches the whole target PR number in a merged carry title', async () => {
    const carry = [
      { number: 1400, state: 'MERGED', title: 'bridge(RQ-DRAINPH10100Q7)' },
      { number: 1401, state: 'MERGED', title: 'bridge(RQ-DRAINPH11010Q7)' },
      { number: 1402, state: 'MERGED', title: 'bridge: RQ-DRAIN-phantom-11010-R2' },
      { number: 990, state: 'MERGED', title: 'bridge: RQ-DRAIN-phantom-1010' },
      { number: 1432, state: 'MERGED', title: 'bridge(RQ-DRAINPH1010Q7) carry' },
    ];
    const res = await replay(compiled(PR_DRAIN), { job: 'RQ-DRAIN-phantom-1010-R2', prompt: DRAIN_PROMPT }, fake({ 'gh pr view': [0, { state: 'OPEN' }], 'gh pr list': [0, carry] }));
    expect(res.reason).toBe('pr_1010_carried_by_1432');
  });

  it('falls back with facts when the PR is live work', async () => {
    const res = await replay(compiled(PR_DRAIN), { job: 'RQ-DRAIN-phantom-1010-R2', prompt: DRAIN_PROMPT }, fake({ 'gh pr view': [0, { state: 'OPEN', mergeStateStatus: 'DIRTY' }], 'gh pr list': [0, []] }));
    expect(res).toMatchObject({ verdict: 'fallback', reason: 'no_rule_matched', drift: false });
    expect(res.facts['pr']).toEqual({ state: 'OPEN', mergeStateStatus: 'DIRTY' });
  });

  it('treats a failed or unreadable probe as drift', async () => {
    const failed = await replay(compiled(PR_DRAIN), { job: 'RQ-DRAIN-phantom-1010-R2', prompt: DRAIN_PROMPT }, fake({}));
    expect(failed).toMatchObject({ verdict: 'fallback', reason: 'step_failed:pr', drift: true });
    const garbled = await replay(compiled(PR_DRAIN), { job: 'RQ-DRAIN-phantom-1010-R2', prompt: DRAIN_PROMPT }, fake({ 'gh pr view': [0, 'not json'] }));
    expect(garbled).toMatchObject({ reason: 'unparseable:pr', drift: true });
  });

  it('either-params read the job id first, then the prompt', async () => {
    const t: ScriptTemplate = { ...PR_DRAIN, params: { ...PR_DRAIN.params, pr: { from: 'either', re: '(?:^RQ-X|Rebase PR #)([0-9]+)', required: true } } };
    const r = fake({ 'gh pr view': [0, { state: 'MERGED' }] });
    expect((await replay(compiled(t), { job: 'RQ-X1248Q7', prompt: 'Rebase PR #7' }, r)).reason).toBe('pr_1248_merged');
    expect((await replay(compiled(t), { job: 'RQ-Y', prompt: 'Rebase PR #7' }, r)).reason).toBe('pr_7_merged');
  });

  it('falls back without probing when the job does not fit the script', async () => {
    const r = fake({});
    const res = await replay(compiled(PR_DRAIN), { job: 'RQ-DRAIN-phantom-1', prompt: 'no target' }, r);
    expect(res.reason).toBe('param_missing:pr');
    expect(r.calls).toEqual([]);
  });

  it('refuses any step that is not a read-only probe', async () => {
    const bad: ScriptTemplate = { ...PR_DRAIN, steps: [{ ...PR_DRAIN.steps[0]!, argv: ['gh', 'pr', 'merge', '{pr}'] }] };
    const r = fake({});
    const res = await replay(compiled(bad), { job: 'RQ-DRAIN-phantom-1010-R2', prompt: DRAIN_PROMPT }, r);
    expect(res).toMatchObject({ reason: 'refused_write:pr', drift: true });
    expect(r.calls).toEqual([]);
    expect(() => nextCompiled(bad, EVIDENCE, null, false)).toThrow(/read-only/);
    expect(isReadOnlyArgv(['git', 'push'])).toBe(false);
    expect(isReadOnlyArgv(['git', '-C', '/r', 'log'])).toBe(true);
  });

  it('hardens read-only checks like the host replayer', () => {
    for (const f of ['-c', '-ccore.pager=x', '--output=/tmp/x', '-o', '--ext-diff', '--textconv', '--filters', '--exec=sh', '--upload-pack=x', '--git-dir=/x', '--work-tree=/x', '--namespace=n', '--config=a=b']) {
      expect(isReadOnlyArgv(['git', 'log', f]), f).toBe(false);
    }
    expect(isReadOnlyArgv(['git', '-C', '/r', 'log', '--oneline', '-n', '5'])).toBe(true);
    for (const f of ['-w', '--web', '--web=1', '-sw']) expect(isReadOnlyArgv(['gh', 'pr', 'view', '1', f]), f).toBe(false);
    for (const v of ['phantom', 'a/b/c', 'github.com/a/b', 'https://github.com/a/b', '', '/b', 'a/']) {
      expect(isReadOnlyArgv(['gh', 'pr', 'view', '1', '-R', v]), v).toBe(false);
    }
    expect(isReadOnlyArgv(['gh', 'pr', 'view', '1', '--repo=github.com/a/b'])).toBe(false);
    expect(isReadOnlyArgv(['gh', 'pr', 'view', '1', '-R', 'ashlrai/phantom'])).toBe(true);
    for (const bad of ['a\0b', 'a\nb', 'a\rb']) {
      expect(isReadOnlyArgv(['gh', 'pr', 'view', bad])).toBe(false);
      expect(isReadOnlyArgv(['git', 'log', bad])).toBe(false);
    }
  });

  it('a probe timeout falls back without counting as drift', async () => {
    const slow: Runner = async () => ({ exit: null, stdout: '', error: 'timeout' });
    const res = await replay(compiled(PR_DRAIN), { job: 'RQ-DRAIN-phantom-1010-R2', prompt: DRAIN_PROMPT }, slow);
    expect(res).toMatchObject({ verdict: 'fallback', reason: 'step_timeout:pr', drift: false });
  });

  it('ci-fixup: a later green run of the same workflow heals the job', async () => {
    const prompt = "Job FIXUP-CI-phantom-docs-336363 (tier work, repo phantom). the daily CI workflow 'Regenerate reference docs' failed on master at 8cd0e9eac0 (run https://github.com/ashlrai/phantom/actions/runs/49606336363).";
    const r = fake({
      'gh run view': [0, { databaseId: 49606336363, workflowName: 'Regenerate reference docs', headBranch: 'master', conclusion: 'failure' }],
      'gh run list': [0, [{ databaseId: 49609999999, status: 'in_progress', conclusion: '' }, { databaseId: 49608888888, status: 'completed', conclusion: 'success' }]],
    });
    const res = await replay(compiled(CI_FIXUP), { job: 'FIXUP-CI-phantom-docs-336363', prompt }, r);
    expect(res).toMatchObject({ verdict: 'noop', reason: 'healed_by_run_49608888888' });
    expect(r.calls[1]).toContain('Regenerate reference docs');
    const red = fake({
      'gh run view': [0, { databaseId: 49606336363, workflowName: 'W', headBranch: 'master' }],
      'gh run list': [0, [{ databaseId: 49608888888, status: 'completed', conclusion: 'failure' }]],
    });
    expect((await replay(compiled(CI_FIXUP), { job: 'FIXUP-CI-phantom-docs-336363', prompt }, red)).verdict).toBe('fallback');
  });

  it('ci-fixup: a recovery prompt that merely mentions a run has no run id to replay', async () => {
    const recover = 'Job FIXUP-CI-x-429600 finished and pushed branch b. See https://github.com/ashlrai/x/actions/runs/49251276722 for context.';
    const r = fake({});
    const res = await replay(compiled(CI_FIXUP), { job: 'FIXUP-CI-x-429600', prompt: recover }, r);
    expect(res.reason).toBe('param_missing:runId');
    expect(r.calls).toEqual([]);
  });

  it('pr-rewrite: a merged sibling rewrite settles the job', async () => {
    const r = fake({ 'gh pr view': [0, { state: 'CLOSED' }], 'gh pr list': [0, [{ number: 13984, state: 'MERGED', title: 'bridge: RQ-PHX-RW3-13553-CL' }]] });
    const res = await replay(compiled(PR_REWRITE), { job: 'RQ-PHX-RW3-13553-CP', prompt: 'Rewrite of ashlrai/phantom PR #13553.' }, r);
    expect(res.reason).toBe('rewrite_of_13553_merged_as_13984');
    const self = fake({ 'gh pr view': [0, { state: 'CLOSED' }], 'gh pr list': [0, [{ number: 14046, state: 'MERGED', title: 'bridge: RQ-PHX-RW3-13553-CP' }]] });
    expect((await replay(compiled(PR_REWRITE), { job: 'RQ-PHX-RW3-13553-CP', prompt: '' }, self)).verdict).toBe('fallback');
  });

  it('maps job ids to families', () => {
    expect(familyForJob('RQ-DRAIN-phantom-1014-R2')).toBe('pr-drain');
    expect(familyForJob('RQ-PHX-RW3-13093-CP')).toBe('pr-rewrite');
    expect(familyForJob('FIXUP-CI-ashlr-stack-ci-911427')).toBe('ci-fixup');
    // R2 jobs recover or retry finished work; a green run must not settle them.
    expect(familyForJob('FIXUP-CI-ashlr-md-assemble-verified-md-429600R2')).toBeUndefined();
    expect(familyForJob('RQ-LEXICON4A1215Q8')).toBeUndefined();
    // DRAINPH jobs rework a closed PR: a closed PR is their input, not a noop.
    expect(familyForJob('RQ-DRAINPH1248Q7')).toBeUndefined();
  });
});

describe('the host replayer reads the same script', () => {
  it('contrib fixture matches the pr-drain template', () => {
    const fx = JSON.parse(readFileSync(fileURLToPath(new URL('../contrib/mac/tests/fixtures/codemode/pr-drain.json', import.meta.url)), 'utf8')) as CompiledScript;
    for (const k of ['schema', 'family', 'match', 'params', 'steps', 'rules'] as const) expect(fx[k]).toEqual(PR_DRAIN[k]);
  });
});

describe('compile, ledger and savings', () => {
  let runs: string;
  beforeEach(() => {
    runs = mkdtempSync(join(tmpdir(), 'codemode-'));
    mkdirSync(join(runs, 'metrics'), { recursive: true });
  });
  afterEach(() => rmSync(runs, { recursive: true, force: true }));

  it('extracts and normalizes agent commands from goose, codex and claude logs', () => {
    const log = '  command: gh pr view 1014 --repo ashlrai/phantom\n{"type":"tool_use","name":"Bash","input":{"command":"git log --oneline -n 5"}}\n{"command":["bash","-lc","gh pr list --search 1014"]}';
    expect(extractCommands(log)).toEqual(['gh pr view 1014 --repo ashlrai/phantom', 'git log --oneline -n 5', 'gh pr list --search 1014']);
    expect(normalizeCommand('git show 0e60e712e48 #1432')).toBe('git show <sha> #<n>');
    expect(jobType('RQ-DRAIN-phantom-1014-R2')).toBe('RQ-DRAIN-phantom');
    expect(jobType('RQ-LEXICON4A1215Q8')).toBe('RQ-LEXICON#A#Q#');
  });

  it('promotes only after enough real runs show the probe, and baselines empty runs', () => {
    const rows = [
      { job: 'RQ-DRAIN-phantom-1-R2', wall_s: 100, empty: true, tokens_total: 1000 },
      { job: 'RQ-DRAIN-phantom-2-R2', wall_s: 300, empty: true, tokens_total: 3000 },
      { job: 'RQ-DRAIN-phantom-3-R2', wall_s: 900, empty: false, tokens_total: null },
      { job: 'RQ-OTHER-9', wall_s: 5, empty: true, tokens_total: 1 },
    ];
    writeFileSync(join(runs, 'metrics', 'jobs.jsonl'), rows.map((r) => JSON.stringify({ event: 'finish', exit_code: 0, ts: '2026-12-15T10:00:00-0500', lane: 'claude', ...r })).join('\n') + '\n');
    writeFileSync(join(runs, 'RQ-DRAIN-phantom-1-R2.log'), '  command: gh pr view 1 --json state\n');
    writeFileSync(join(runs, 'RQ-DRAIN-phantom-2-R2.log'), '  command: gh pr view 2\n  command: gh pr list --search 2\n');
    const now = new Date('2026-12-15T20:00:00Z');
    const ev = gatherEvidence(PR_DRAIN, { runsDir: runs, windowDays: 7, minRuns: 3, now });
    expect(ev).toMatchObject({ runs: 2, logsRead: 2, signatureHits: { pr: 2, carry: 1 } });
    expect(ev.baseline).toEqual({ runs: 3, emptyRuns: 2, medianWallS: 300, medianEmptyWallS: 200, medianEmptyTokens: 2000, tokenSamples: 2 });
    const first = nextCompiled(PR_DRAIN, ev, null, false, now);
    expect(first.script).toMatchObject({ version: 1, status: 'candidate' });
    const promoted = nextCompiled(PR_DRAIN, { ...ev, runs: 3 }, first.script, false, now);
    expect(promoted.script).toMatchObject({ version: 1, status: 'promoted' });
    expect(promoted.changed).toBe(true);
    expect(nextCompiled(PR_DRAIN, ev, promoted.script, true, now).script.version).toBe(2);
    expect(nextCompiled({ ...PR_DRAIN, match: '^RQ-DRAIN-x' }, ev, promoted.script, false, now).script.version).toBe(2);
    const groups = candidates([{ job: 'RQ-DRAIN-phantom-1-R2', lane: 'claude', ts: '', wallS: 3600, exit: 0, empty: true, tokens: 5 }]);
    expect(groups[0]).toMatchObject({ type: 'RQ-DRAIN-phantom', runs: 1, emptyRuns: 1, wallH: 1 });
  });

  it('counts each job log once and ignores probe names in narrative output', () => {
    const job = 'RQ-DRAIN-phantom-1-R2';
    const other = 'RQ-DRAIN-phantom-2-R2';
    const finish = { job, lane: null, ts: '', wallS: 1, exit: 0, empty: true, tokens: null };
    writeFileSync(join(runs, job + '.log'), '  command: gh pr view 1\nResult: try gh pr list next\n');
    writeFileSync(join(runs, other + '.log'), 'Skipped gh pr view 2 because the job was cancelled.\n');
    const options = { runsDir: runs, windowDays: 7, minRuns: 2, finishes: [finish, finish, { ...finish, job: other }] };
    const ev = gatherEvidence(PR_DRAIN, options);
    expect(ev).toMatchObject({ runs: 1, jobs: [job], logsRead: 2, signatureHits: { pr: 1, carry: 0 } });
    expect(nextCompiled(PR_DRAIN, ev, null, false).script.status).toBe('candidate');
    expect(gatherEvidence(PR_DRAIN, { ...options, maxLogs: 0 }).logsRead).toBe(0);
    expect(gatherEvidence(PR_DRAIN, { ...options, finishes: [...options.finishes, { ...finish, exit: 1 }] }).runs).toBe(0);
  });

  it('only counts regular job logs directly under the runs directory', () => {
    const dir = 'RQ-DRAIN-archive';
    mkdirSync(join(runs, dir));
    writeFileSync(join(runs, dir, 'old.log'), '  command: gh pr view 1\n');
    mkdirSync(join(runs, 'RQ-DRAIN-directory.log'));
    const jobs = [dir + '/old', 'RQ-DRAIN-directory'];
    if (process.platform !== 'win32') {
      symlinkSync(join(runs, dir, 'old.log'), join(runs, 'RQ-DRAIN-link.log'));
      jobs.push('RQ-DRAIN-link');
    }
    const finishes = jobs.map(job => ({ job, lane: null, ts: '', wallS: 1, exit: 0, empty: true, tokens: null }));
    const ev = gatherEvidence(PR_DRAIN, { runsDir: runs, windowDays: 7, minRuns: 1, finishes });
    expect(ev).toMatchObject({ logsRead: 0, runs: 0, jobs: [] });
  });

  it('demotes a version after repeated drift and sums savings from settled replays only', () => {
    const s = compiled(PR_DRAIN);
    const row = (drift: boolean, verdict: 'noop' | 'fallback' = 'fallback'): LedgerRow => ({ ts: '', job: 'j', family: 'pr-drain', version: 1, verdict, reason: '', drift, wallMs: 2000, baselineWallS: 265, baselineTokens: 90000, runner: 'phm' });
    expect(isDemoted(s, Array.from({ length: DRIFT_DEMOTE }, () => row(true)))).toBe(true);
    expect(isDemoted(s, [row(false), row(true), row(true), row(true)])).toBe(true);
    expect(isDemoted(s, [row(true), row(false), row(true), row(true)])).toBe(false);
    expect(isDemoted(s, [row(true), row(true), row(false)])).toBe(false);
    expect(savings([row(false, 'noop'), row(false, 'noop'), row(false)])).toEqual([
      { family: 'pr-drain', replays: 3, noops: 2, fallbacks: 1, drifts: 0, wallSavedS: 526, tokensSaved: 180000, medianReplayMs: 2000 },
    ]);
  });

  it('routes leftover model work to the cheapest lane with a free slot', () => {
    const cap = parseRoster(DRAIN_PROMPT + '- claude-api: live 0 / target 2\n- zai: live 0 / target 3 (held)\n');
    expect(cap['zai']).toEqual({ live: 0, target: 3, held: true });
    expect(cheapestLane(cap)).toMatchObject({ lane: 'codex-personal', tier: 'subscription' });
    expect(cheapestLane({ 'codex-local': { live: 1, target: 3, held: false } })).toMatchObject({ lane: 'codex-local', tier: 'local' });
    expect(cheapestLane({ 'claude-api': { live: 0, target: 2, held: false } })?.tier).toBe('org-credit');
    expect(cheapestLane({})).toBeNull();
  });

  it('phm codemode: compile, replay exit codes, ledger, savings and help', async () => {
    const out: string[] = [];
    const io = { runs, out: (s: string) => out.push(s), err: (s: string) => out.push(s), now: () => new Date('2026-12-15T20:00:00Z') };
    expect(await runCodemodeCli(['--help'], io)).toBe(0);
    expect(out.join('\n')).toContain('phm codemode replay');
    writeFileSync(join(runs, 'RQ-DRAIN-phantom-1010-R2.prompt'), DRAIN_PROMPT);
    expect(await runCodemodeCli(['replay', '--job', 'RQ-DRAIN-phantom-1010-R2'], io)).toBe(3);
    expect(await runCodemodeCli(['compile', '--min-runs', '0', '--json'], io)).toBe(0);
    const r = fake({ 'gh pr view': [0, { state: 'CLOSED' }], 'gh pr list': [0, []] });
    expect(await runCodemodeCli(['replay', '--job', 'RQ-DRAIN-phantom-1010-R2', '--json'], { ...io, runner: r })).toBe(0);
    const open = fake({ 'gh pr view': [0, { state: 'OPEN' }], 'gh pr list': [0, []] });
    out.length = 0;
    expect(await runCodemodeCli(['replay', '--job', 'RQ-DRAIN-phantom-1010-R2', '--json'], { ...io, runner: open })).toBe(20);
    expect(JSON.parse(out.join('\n')).route).toMatchObject({ lane: 'codex-personal' });
    expect(readLedger(runs).map((x) => x.verdict)).toEqual(['noop', 'fallback']);
    expect(await runCodemodeCli(['replay', '--job', 'bad id;rm'], io)).toBe(2);
    expect(await runCodemodeCli(['savings', '--json'], io)).toBe(0);
    expect(await runCodemodeCli(['status', '--json'], io)).toBe(0);
    expect(await runCodemodeCli(['nope'], io)).toBe(2);
    const feed = readCodemodeFeed(runs, new Date('2026-12-15T20:00:00Z'));
    expect(feed.schema).toBe('codemode.v1');
    expect(feed.totals).toMatchObject({ replays: 2, settled: 1 });
    expect(feed.families.find((f) => f.family === 'pr-drain')?.compiled).toMatchObject({ status: 'promoted', demoted: false });
  });
});
