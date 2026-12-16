/**
 * The first compiled families, chosen from real dispatch logs (Dec 2026):
 * the job types whose agent runs most often end empty after a handful of
 * read-only probes. Each template is the deterministic part of what agents did
 * by hand; anything a rule does not settle falls back to the full agent run.
 * pr-rewrite stays a candidate until real runs show its probes settle jobs.
 */
import { CODEMODE_SCRIPT_SCHEMA, type ScriptTemplate } from './types.js';

const PR_JSON = 'number,state,title';

export const PR_DRAIN: ScriptTemplate = {
  schema: CODEMODE_SCRIPT_SCHEMA,
  family: 'pr-drain',
  title: 'Rebase/drain an old PR onto master',
  // RQ-DRAINPH<n> jobs are fresh reworks of closed PRs (a closed PR is their input, not a noop), so they stay out.
  match: '^RQ-DRAIN-',
  params: {
    pr: { from: 'prompt', re: 'Rebase PR #([0-9]+)', required: true },
    repo: { from: 'prompt', re: 'repo=([a-z0-9._-]+)', default: 'phantom' },
  },
  steps: [
    {
      id: 'pr',
      argv: ['gh', 'pr', 'view', '{pr}', '-R', 'ashlrai/{repo}', '--json', 'state,mergedAt,closedAt,mergeStateStatus'],
      timeoutS: 20,
      parse: 'json',
      signature: 'gh pr view [0-9]+',
    },
    {
      id: 'carry',
      argv: ['gh', 'pr', 'list', '-R', 'ashlrai/{repo}', '--state', 'all', '--limit', '30', '--search', '{pr} in:title', '--json', PR_JSON],
      timeoutS: 20,
      parse: 'json',
      signature: 'gh pr list|git log [^\\n]*--grep',
    },
  ],
  rules: [
    { when: [{ step: 'pr', path: 'state', op: 'value', test: { '': { eq: 'MERGED' } } }], outcome: 'noop', reason: 'pr_{pr}_merged' },
    {
      when: [{
        step: 'carry', op: 'some',
        where: {
          state: { eq: 'MERGED' }, number: { gt: '{pr}' },
          title: { re: '\\bDRAIN(?:[A-Za-z]*|-[A-Za-z0-9._-]+-){pr}([^0-9]|$)' },
        },
        capture: { name: 'carry', field: 'number' },
      }],
      outcome: 'noop',
      reason: 'pr_{pr}_carried_by_{carry}',
    },
    { when: [{ step: 'pr', path: 'state', op: 'value', test: { '': { eq: 'CLOSED' } } }], outcome: 'noop', reason: 'pr_{pr}_closed' },
  ],
};

export const PR_REWRITE: ScriptTemplate = {
  schema: CODEMODE_SCRIPT_SCHEMA,
  family: 'pr-rewrite',
  title: 'Rewrite a closed PR fresh on master',
  match: '^RQ-PHX-RW[0-9]+-[0-9]+-',
  params: {
    pr: { from: 'job', re: '^RQ-PHX-RW[0-9]+-([0-9]+)-', required: true },
    repo: { from: 'prompt', re: 'Rewrite of ashlrai/([A-Za-z0-9._-]+) PR #', default: 'phantom' },
  },
  steps: [
    {
      id: 'orig',
      argv: ['gh', 'pr', 'view', '{pr}', '-R', 'ashlrai/{repo}', '--json', 'state,mergedAt'],
      timeoutS: 20,
      parse: 'json',
      signature: 'gh pr view [0-9]+',
    },
    {
      id: 'sib',
      argv: ['gh', 'pr', 'list', '-R', 'ashlrai/{repo}', '--state', 'merged', '--limit', '30', '--search', '{pr} in:title', '--json', PR_JSON],
      timeoutS: 20,
      parse: 'json',
      signature: 'gh pr list',
    },
  ],
  rules: [
    { when: [{ step: 'orig', path: 'state', op: 'value', test: { '': { eq: 'MERGED' } } }], outcome: 'noop', reason: 'original_{pr}_merged' },
    {
      when: [{
        step: 'sib', op: 'some',
        where: { state: { eq: 'MERGED' }, title: { re: '(RW[0-9]+-{pr}-|[Rr]ewrite #?{pr}([^0-9]|$)|REWRITE{pr}([^0-9]|$))', nre: '{job}([^A-Za-z0-9]|$)' } },
        capture: { name: 'sibling', field: 'number' },
      }],
      outcome: 'noop',
      reason: 'rewrite_of_{pr}_merged_as_{sibling}',
    },
  ],
};

export const CI_FIXUP: ScriptTemplate = {
  schema: CODEMODE_SCRIPT_SCHEMA,
  family: 'ci-fixup',
  title: 'Fix a red CI workflow on master',
  // Original red-CI jobs only (id ends in digits). R2 jobs recover or retry finished work (a pushed branch with no PR),
  // so a green run says nothing about them.
  match: '^FIXUP-CI-.+-[0-9]+$',
  params: {
    runId: { from: 'prompt', re: 'failed on [A-Za-z0-9._/-]+ at [0-9a-f]+ \\(run https://github\\.com/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+/actions/runs/([0-9]+)\\)', required: true },
    repo: { from: 'prompt', re: 'repo ([A-Za-z0-9._-]+)\\)', default: 'phantom' },
  },
  steps: [
    {
      id: 'run',
      argv: ['gh', 'run', 'view', '{runId}', '-R', 'ashlrai/{repo}', '--json', 'databaseId,workflowName,headBranch,conclusion'],
      timeoutS: 20,
      parse: 'json',
      signature: 'gh run (view|list)|actions/runs/[0-9]+',
    },
    {
      id: 'later',
      argv: ['gh', 'run', 'list', '-R', 'ashlrai/{repo}', '--workflow', '{run.workflowName}', '--branch', '{run.headBranch}', '--limit', '10', '--json', 'databaseId,status,conclusion,headSha,createdAt'],
      timeoutS: 20,
      parse: 'json',
      signature: 'gh run list',
    },
  ],
  rules: [
    {
      when: [{
        step: 'later', op: 'first',
        where: { status: { eq: 'completed' } },
        test: { conclusion: { eq: 'success' }, databaseId: { gt: '{runId}' } },
        capture: { name: 'healed', field: 'databaseId' },
      }],
      outcome: 'noop',
      reason: 'healed_by_run_{healed}',
    },
  ],
};

export const BUILTIN_TEMPLATES: readonly ScriptTemplate[] = [PR_DRAIN, PR_REWRITE, CI_FIXUP];

export function templateFor(family: string): ScriptTemplate | undefined {
  return BUILTIN_TEMPLATES.find((t) => t.family === family);
}

export function familyForJob(job: string, templates: readonly { family: string; match: string }[] = BUILTIN_TEMPLATES): string | undefined {
  return templates.find((t) => new RegExp(t.match).test(job))?.family;
}
