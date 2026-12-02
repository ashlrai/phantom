import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdNode } from '../src/cli/node.js';
import { cmdNodeContributor, CONTRIBUTOR_USAGE } from '../src/cli/node-contributor.js';
import { contributorLocalNodes, contributorPlan, contributorVerbAnswer, CONTRIBUTOR_PLAN_COMMAND, CONTRIBUTOR_SPEC, type ContributorLocalNode } from '../src/core/drive/nodes/contributor.js';
import { emptyState, type NodesState } from '../src/core/drive/nodes/state.js';

// The plan is pure: no process, file, fetch or store access may happen.
vi.mock('node:child_process', () => ({
  exec: () => { throw new Error('No processes in the contributor plan'); },
  execFile: () => { throw new Error('No processes in the contributor plan'); },
  spawn: () => { throw new Error('No processes in the contributor plan'); },
}));
vi.mock('node:fs', () => ({
  readFileSync: () => { throw new Error('No host reads in the contributor plan'); },
  writeFileSync: () => { throw new Error('No writes in the contributor plan'); },
}));
vi.mock('node:fs/promises', () => ({
  readFile: () => { throw new Error('No host reads in the contributor plan'); },
  writeFile: () => { throw new Error('No writes in the contributor plan'); },
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function capture() {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const fetch = vi.fn(() => { throw new Error('No network in the contributor plan'); });
  vi.stubGlobal('fetch', fetch);
  return { log, error, fetch };
}

describe('node contributor plan', () => {
  it('prints the enrollment contract as a non-executable plan without I/O', async () => {
    const { log, error, fetch } = capture();
    expect(await cmdNode(['contributor'])).toBe(0);
    const output = log.mock.calls.map(([line]) => line).join('\n');
    expect(output).toContain('no public broker is deployed');
    expect(output).toContain('revocable grant');
    expect(output).toContain('Public-only jobs');
    expect(output).toContain('verified-community');
    expect(output).toContain('docs/CONTRIBUTE-WITH-AN-AGENT.md');
    expect(error).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('emits one machine-readable plan that claims no readiness', async () => {
    const { log, fetch } = capture();
    expect(await cmdNode(['contributor', '--json'])).toBe(0);
    expect(log).toHaveBeenCalledTimes(1);
    const plan = JSON.parse(log.mock.calls[0]![0] as string);
    expect(plan).toMatchObject({
      schemaVersion: 1, command: 'contributor', dryRun: true, executable: false,
      broker: { status: 'not-deployed', spec: CONTRIBUTOR_SPEC },
    });
    expect(plan.tiers.map((t: { name: string }) => t.name)).toEqual(['guest', 'verified-community', 'enrolled-team']);
    expect(Object.keys(plan.verbs).sort()).toEqual(['join', 'leave', 'status']);
    expect(plan.today.length).toBeGreaterThanOrEqual(3);
    // The works-today list must name the local-model compute path: a
    // contributor whose only hardware is a small Mac has no provider
    // sign-in to detect, so the oMLX lane guide is their compute route.
    expect(plan.today.map((p: { path: string }) => p.path)).toContain('docs/OMLX-SMALL-MACS.md');
    expect(plan).not.toHaveProperty('enrolled');
    expect(plan).not.toHaveProperty('ready');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('frames the future steps once: no step restates the section phrase', async () => {
    const { log } = capture();
    expect(await cmdNode(['contributor'])).toBe(0);
    const output = log.mock.calls.map(([line]) => line).join('\n');
    // planText prints a "When the broker ships:" header over the steps; a step
    // that opens with the same phrase prints it twice in a row.
    expect(output.match(/When the broker ships/g)).toHaveLength(1);
    for (const step of contributorPlan().steps) {
      expect(step.startsWith('When the broker ships')).toBe(false);
    }
  });

  it('names the work-discovery command in the working-today paths', () => {
    // A contributor who wants code work — not compute — needs the command that
    // lists pickable starter items, not only the guide that mentions it: the
    // plan and every verb's --json answer carry `today`, so the CONTRIBUTE
    // entry names `phm fleet supply --contributor` where the agent lands.
    const contribute = contributorPlan().today.find(p => p.path === 'docs/CONTRIBUTE-WITH-AN-AGENT.md');
    expect(contribute?.does).toContain('phm fleet supply --contributor');
  });

  it('leads the working-today paths with the zero-setup first-change fixture', () => {
    // Every other today path assumes a Phantom install or a sign-in; the
    // first-verified-change sample needs only Node and Git, so a contributor
    // whose agent can run `phm node contributor` but has never touched the
    // repo lands on the README's own "new here" path first — the one that
    // produces shareable EVIDENCE.md without an account.
    const today = contributorPlan().today;
    expect(today[0]).toMatchObject({ path: 'examples/first-verified-change/README.md' });
    expect(today[0]!.does).toContain('EVIDENCE.md');
  });
});

describe('node contributor verbs while the broker is absent', () => {
  it('join refuses to enroll with a truthful unavailable error and today\'s paths', async () => {
    const { log, error, fetch } = capture();
    expect(await cmdNode(['contributor', 'join', '--json'])).toBe(1);
    const out = JSON.parse(log.mock.calls[0]![0] as string);
    expect(out).toMatchObject({
      schemaVersion: 1, command: 'contributor', verb: 'join', registered: false,
      broker: 'not-deployed',
      error: { code: 'unavailable' },
    });
    expect(out.error.fix).toContain('CONTRIBUTE-WITH-AN-AGENT.md');
    expect(error).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('join text mode names the same refusal on stderr', async () => {
    const { log, error } = capture();
    expect(await cmdNode(['contributor', 'join'])).toBe(1);
    expect(log).not.toHaveBeenCalled();
    expect(error.mock.calls.map(([line]) => line).join('\n')).toContain('not deployed');
  });

  it('status truthfully reports no enrollment and names the plan and working paths', async () => {
    const { log } = capture();
    expect(await cmdNode(['contributor', 'status', '--json'])).toBe(0);
    const out = JSON.parse(log.mock.calls[0]![0] as string);
    expect(out).toMatchObject({
      schemaVersion: 1, command: 'contributor', verb: 'status', enrolled: false, broker: 'not-deployed',
      plan: CONTRIBUTOR_PLAN_COMMAND, today: contributorPlan().today,
    });
    // The fs mock leaves existsSync undefined, so the real local-registry read
    // degrades to null — unknown stays unknown, never a fabricated empty list.
    expect(out).toHaveProperty('localNodes', null);
  });

  it('status --json reports the injected local-registry nodes verbatim', async () => {
    const { log } = capture();
    const nodes: ContributorLocalNode[] = [
      { nodeId: 'mini-8gb', owners: ['mason'], lanes: ['build', 'gh'], session: 7, sessionLive: true, routingLive: true, openJobs: 0 },
      { nodeId: 'old-box', owners: [], lanes: [], session: 3, sessionLive: false, routingLive: false, openJobs: 0 },
    ];
    const localNodes = vi.fn(async () => nodes);
    expect(await cmdNodeContributor(['status', '--json'], { localNodes })).toBe(0);
    const out = JSON.parse(log.mock.calls[0]![0] as string);
    expect(out).toMatchObject({ verb: 'status', enrolled: false, localNodes: nodes });
    expect(localNodes).toHaveBeenCalledTimes(1);
  });

  it('status --json carries localNodes:null when the registry cannot be reported', async () => {
    const { log } = capture();
    expect(await cmdNodeContributor(['status', '--json'], { localNodes: async () => null })).toBe(0);
    expect(JSON.parse(log.mock.calls[0]![0] as string)).toHaveProperty('localNodes', null);
  });

  it('join never reads the local registry and carries no localNodes field', async () => {
    const { log } = capture();
    const localNodes = vi.fn(async (): Promise<ContributorLocalNode[] | null> => []);
    expect(await cmdNodeContributor(['join', '--json'], { localNodes })).toBe(1);
    expect(localNodes).not.toHaveBeenCalled();
    expect(JSON.parse(log.mock.calls[0]![0] as string)).not.toHaveProperty('localNodes');
  });

  it('leave reads the local registry like status and carries localNodes', async () => {
    const { log } = capture();
    const nodes: ContributorLocalNode[] = [
      { nodeId: 'mini-8gb', owners: ['mason'], lanes: ['build'], session: 7, sessionLive: true, routingLive: true, openJobs: 0 },
    ];
    const localNodes = vi.fn(async () => nodes);
    expect(await cmdNodeContributor(['leave', '--json'], { localNodes })).toBe(0);
    const out = JSON.parse(log.mock.calls[0]![0] as string);
    expect(out).toMatchObject({ verb: 'leave', left: false, localNodes: nodes });
    expect(localNodes).toHaveBeenCalledTimes(1);
  });

  it('leave --json carries localNodes:null when the registry cannot be reported', async () => {
    const { log } = capture();
    expect(await cmdNodeContributor(['leave', '--json'], { localNodes: async () => null })).toBe(0);
    expect(JSON.parse(log.mock.calls[0]![0] as string)).toHaveProperty('localNodes', null);
  });

  it('status text names each local-registry node it reports', async () => {
    const { log } = capture();
    const nodes: ContributorLocalNode[] = [
      { nodeId: 'mini-8gb', owners: ['mason'], lanes: ['build'], session: 7, sessionLive: true, routingLive: true, openJobs: 0 },
    ];
    expect(await cmdNodeContributor(['status'], { localNodes: async () => nodes })).toBe(0);
    const out = log.mock.calls.map(([line]) => line).join('\n');
    expect(out).toContain('enrolled:false');
    expect(out).toContain('mini-8gb');
    expect(out).toContain('session 7 live');
    expect(out).toContain('docs/add-a-computer.md');
  });

  it('status text qualifies a node the router cannot feed instead of letting "live" overstate it', async () => {
    const { log } = capture();
    const nodes: ContributorLocalNode[] = [
      // Renew-only: session live, heartbeat stale — the router offers nothing.
      { nodeId: 'renew-only', owners: ['mason'], lanes: ['build'], session: 4,
        sessionLive: true, routingLive: false, openJobs: 0 },
      // Measured hold + zero bound + fenced gh auth + work waiting in scope.
      { nodeId: 'held-box', owners: ['mason'], lanes: ['build', 'gh'], session: 9,
        sessionLive: true, routingLive: true, openJobs: 2, slots: 0,
        held: 'memory-pressure', auth: 'missing' },
      // An unheld node with nothing waiting and no gh lane stays one clause.
      { nodeId: 'idle-box', owners: [], lanes: ['build'], session: 2,
        sessionLive: false, routingLive: false, openJobs: 0 },
    ];
    expect(await cmdNodeContributor(['status'], { localNodes: async () => nodes })).toBe(0);
    const out = log.mock.calls.map(([line]) => line).join('\n');
    expect(out).toContain('renew-only');
    expect(out).toContain('session 4 live (heartbeat stale)');
    expect(out).toContain('held-box');
    expect(out).toContain('session 9 live, held memory-pressure, slots 0, 2 open jobs in scope, gh auth missing');
    expect(out).toContain('idle-box');
    expect(out).toContain('session 2 expired');
    // The quiet node earns no admission qualifiers: its clause runs straight
    // into the sentence's own tail.
    expect(out).toContain('session 2 expired — the compute path');
  });

  it('status text says plainly when the machine holds no local-registry nodes', async () => {
    const { log } = capture();
    expect(await cmdNodeContributor(['status'], { localNodes: async () => [] })).toBe(0);
    const out = log.mock.calls.map(([line]) => line).join('\n');
    expect(out).toContain('no local-registry nodes');
    expect(out).toContain('phm node join --owner');
  });

  it('status text stays silent about local nodes when the registry is unreported', async () => {
    const { log } = capture();
    expect(await cmdNodeContributor(['status'], { localNodes: async () => null })).toBe(0);
    const out = log.mock.calls.map(([line]) => line).join('\n');
    expect(out).toContain('enrolled:false');
    expect(out).not.toContain('local-registry');
  });

  it('status text says what a lane-less node can still take instead of letting "lanes none" read as broken', async () => {
    const { log } = capture();
    const nodes: ContributorLocalNode[] = [
      // caps carried only the version stamp: the same verdict join's reply
      // gives for a node no capability job can route to.
      { nodeId: 'bare-box', owners: ['mason'], lanes: [], session: 2,
        sessionLive: true, routingLive: true, openJobs: 0 },
    ];
    expect(await cmdNodeContributor(['status'], { localNodes: async () => nodes })).toBe(0);
    const out = log.mock.calls.map(([line]) => line).join('\n');
    expect(out).toContain('bare-box');
    expect(out).toContain('lanes none — only jobs with no --requires can route to it');
  });

  it('leave truthfully reports there is nothing to revoke and names the plan and working paths', async () => {
    const { log } = capture();
    expect(await cmdNode(['contributor', 'leave', '--json'])).toBe(0);
    const out = JSON.parse(log.mock.calls[0]![0] as string);
    expect(out).toMatchObject({
      schemaVersion: 1, command: 'contributor', verb: 'leave', left: false,
      reason: 'no-contributor-session', broker: 'not-deployed',
      plan: CONTRIBUTOR_PLAN_COMMAND, today: contributorPlan().today,
    });
  });

  it('leave text names the local-registry nodes it does not touch and how to retire them', async () => {
    const { log } = capture();
    const nodes: ContributorLocalNode[] = [
      { nodeId: 'mini-8gb', owners: ['mason'], lanes: ['build'], session: 7, sessionLive: true, routingLive: true, openJobs: 0 },
      { nodeId: 'old-box', owners: [], lanes: [], session: 3, sessionLive: false, routingLive: false, openJobs: 0 },
    ];
    expect(await cmdNodeContributor(['leave'], { localNodes: async () => nodes })).toBe(0);
    const out = log.mock.calls.map(([line]) => line).join('\n');
    expect(out).toContain('no contributor session');
    expect(out).toContain('does not touch');
    expect(out).toContain('mini-8gb');
    expect(out).toContain('session 7 live');
    expect(out).toContain('old-box');
    expect(out).toContain('session 3 expired');
    // Several records each carry their own session number, so the clause
    // gives the flag form rather than one stale exact command.
    expect(out).toContain('phm node leave --node <id> --session <n>');
    expect(out).toContain('docs/add-a-computer.md');
  });

  it('leave text gives the exact retire command when the machine holds one local node', async () => {
    const { log } = capture();
    const nodes: ContributorLocalNode[] = [
      { nodeId: 'mini-8gb', owners: ['mason'], lanes: ['build'], session: 7, sessionLive: true, routingLive: true, openJobs: 0 },
    ];
    expect(await cmdNodeContributor(['leave'], { localNodes: async () => nodes })).toBe(0);
    const out = log.mock.calls.map(([line]) => line).join('\n');
    expect(out).toContain('a node this leave does not touch');
    expect(out).toContain('phm node leave --node mini-8gb --session 7');
  });

  it('leave text stays silent about local nodes when none exist or the registry is unreported', async () => {
    for (const localNodes of [async () => [] as ContributorLocalNode[], async () => null]) {
      const { log } = capture();
      expect(await cmdNodeContributor(['leave'], { localNodes })).toBe(0);
      const out = log.mock.calls.map(([line]) => line).join('\n');
      expect(out).toContain('no contributor session');
      expect(out).not.toContain('local-registry');
      expect(out).not.toContain('does not touch');
    }
  });

  it('every verb answer names the plan command and the working-today paths so no --json reply dead-ends', () => {
    const today = contributorPlan().today;
    for (const v of ['join', 'status', 'leave'] as const) {
      expect(contributorVerbAnswer(v)).toMatchObject({ verb: v, plan: CONTRIBUTOR_PLAN_COMMAND, today });
    }
    expect(CONTRIBUTOR_PLAN_COMMAND).toBe('phm node contributor --json');
    // status/leave carry the same paths join's fix names: a --json caller that
    // tries a read verb first still lands on what works today without a
    // second call to the plan command.
    expect(today.map((p: { path: string }) => p.path)).toContain('docs/add-a-computer.md');
  });

  it('status and leave name the working-today paths, not a dead end', async () => {
    const { log } = capture();
    expect(await cmdNode(['contributor', 'status'])).toBe(0);
    const status = log.mock.calls.map(([line]) => line).join('\n');
    expect(status).toContain('enrolled:false');
    expect(status).toContain('docs/CONTRIBUTE-WITH-AN-AGENT.md');
    expect(status).toContain('docs/add-a-computer.md');
    expect(status).toContain('docs/NODES.md');
    log.mockClear();
    expect(await cmdNode(['contributor', 'leave'])).toBe(0);
    const leave = log.mock.calls.map(([line]) => line).join('\n');
    expect(leave).toContain('no contributor session');
    expect(leave).toContain('docs/CONTRIBUTE-WITH-AN-AGENT.md');
    expect(leave).toContain('docs/add-a-computer.md');
    expect(leave).toContain('docs/NODES.md');
    expect(leave).toContain('phm node contributor --json');
  });
});

describe('node contributor argument handling', () => {
  it.each([
    ['contributor', 'bogus'], ['contributor', 'join', 'status'], ['contributor', '--owner', 'ZZZVALUE'],
    ['contributor', 'join', '--json', '--json'], ['contributor', '--slots', 'ZZZNUM'],
    ['contributor', 'join', 'extra'],
  ])('refuses invalid invocation %j without echoing values (%#)', async (...args: string[]) => {
    const { log, error } = capture();
    expect(await cmdNode(args)).toBe(2);
    const out = [...log.mock.calls, ...error.mock.calls].flat().join(' ');
    expect(out).not.toContain('ZZZVALUE');
    expect(out).not.toContain('ZZZNUM');
  });

  it('returns a structured usage error under --json', async () => {
    const { log, error } = capture();
    expect(await cmdNode(['contributor', 'bogus', '--json'])).toBe(2);
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(log.mock.calls[0]![0] as string)).toMatchObject({
      schemaVersion: 1, command: 'contributor', error: { code: 'usage' },
    });
    expect(error).not.toHaveBeenCalled();
  });

  it.each([['contributor', '--help'], ['contributor', 'join', '-h'], ['contributor', '--help', '--json']])(
    'help never acts: %j (%#)', async (...args: string[]) => {
      const { log, error, fetch } = capture();
      expect(await cmdNode(args)).toBe(0);
      expect(log.mock.calls.flat().join('\n')).toContain('Usage: phm node contributor');
      expect(error).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it('the plan module itself stays pure and total', async () => {
    capture();
    const plan = contributorPlan();
    expect(plan.dryRun).toBe(true);
    expect(plan.executable).toBe(false);
    expect(plan.broker.status).toBe('not-deployed');
    for (const v of ['join', 'status', 'leave'] as const) {
      // status's only I/O is the injected-or-real local-registry read; under
      // the fs mocks above it degrades to localNodes:null without throwing.
      await expect(cmdNodeContributor([v, '--json'])).resolves.toBeTypeOf('number');
    }
    expect(CONTRIBUTOR_USAGE).toContain('not deployed');
  });
});

describe('contributorLocalNodes projects the local registry snapshot', () => {
  const state = (nodes: NodesState['nodes'], observedAt = 1_000, jobs: NodesState['jobs'] = []): NodesState => ({
    ...emptyState(), observedAt, nodes, jobs,
  });

  it('reports every record live or expired, sorted by node id, version caps filtered', () => {
    const out = contributorLocalNodes(state([
      { nodeId: 'zeta', session: 2, heartbeatAt: 900, expiresAt: 2_000,
        owners: ['team'], caps: ['build', 'phm-1.2.3'], usage: 100 },
      { nodeId: 'alpha', session: 5, heartbeatAt: 100, expiresAt: 500,
        owners: ['solo'], caps: ['gh', 'phm-0.0.1'] },
    ]));
    expect(out).toEqual([
      { nodeId: 'alpha', owners: ['solo'], lanes: ['gh'], session: 5, sessionLive: false, routingLive: false, openJobs: 0 },
      { nodeId: 'zeta', owners: ['team'], lanes: ['build'], session: 2, sessionLive: true, routingLive: true, openJobs: 0 },
    ]);
  });

  it('defaults missing owners and caps to empty lists and an empty store to no rows', () => {
    const bare = contributorLocalNodes(state([{ nodeId: 'n1', session: 1, heartbeatAt: 0, expiresAt: 10 }]));
    expect(bare).toEqual([{ nodeId: 'n1', owners: [], lanes: [], session: 1, sessionLive: false, routingLive: false, openJobs: 0 }]);
    expect(contributorLocalNodes(state([]))).toEqual([]);
  });

  it('splits session liveness from routing liveness on a heartbeat-stale node', () => {
    // The renew-only case `phm node status` names: claim renewals re-arm
    // expiresAt without refreshing heartbeatAt, so the session reads live
    // while the router's freshness rule offers the node nothing.
    const out = contributorLocalNodes(state([
      { nodeId: 'renew-only', session: 4, heartbeatAt: 50_000, expiresAt: 900_000, owners: ['mason'] },
      { nodeId: 'fresh', session: 9, heartbeatAt: 399_000, expiresAt: 500_000, owners: ['mason'] },
    ], 400_000));
    expect(out).toEqual([
      { nodeId: 'fresh', owners: ['mason'], lanes: [], session: 9, sessionLive: true, routingLive: true, openJobs: 0 },
      { nodeId: 'renew-only', owners: ['mason'], lanes: [], session: 4, sessionLive: true, routingLive: false, openJobs: 0 },
    ]);
  });

  it('carries the advertised bound, measured hold and auth verdict a beat recorded', () => {
    const out = contributorLocalNodes(state([
      { nodeId: 'held-box', session: 3, heartbeatAt: 900, expiresAt: 2_000, owners: ['mason'],
        caps: ['build', 'gh'], slots: 0, auth: 'missing',
        capacity: { hostId: 'held-box', sampledAtMs: 950, ramBytes: 8 * 1024 ** 3, slots: 0, held: 'memory-pressure' } },
      { nodeId: 'clear-box', session: 8, heartbeatAt: 900, expiresAt: 2_000, owners: ['mason'],
        slots: 2, auth: 'ok',
        capacity: { hostId: 'clear-box', sampledAtMs: 950, ramBytes: 16 * 1024 ** 3, slots: 4, held: null } },
    ]));
    expect(out).toEqual([
      { nodeId: 'clear-box', owners: ['mason'], lanes: [], session: 8, sessionLive: true, routingLive: true,
        openJobs: 0, slots: 2, auth: 'ok', held: null },
      { nodeId: 'held-box', owners: ['mason'], lanes: ['build', 'gh'], session: 3, sessionLive: true, routingLive: true,
        openJobs: 0, slots: 0, auth: 'missing', held: 'memory-pressure' },
    ]);
  });

  it('counts the open jobs beat and pull would report, honoring scope and fences', () => {
    const out = contributorLocalNodes(state([
      { nodeId: 'worker', session: 1, heartbeatAt: 900, expiresAt: 2_000,
        owners: ['mason'], caps: ['build'] },
      { nodeId: 'other-scope', session: 2, heartbeatAt: 900, expiresAt: 2_000,
        owners: ['team'], caps: ['build', 'gh'], auth: 'missing' },
    ], 1_000, [
      { id: 'plain', state: 'pending', owner: 'mason' },
      { id: 'needs-gh', state: 'pending', owner: 'mason', requires: ['gh'] },
      { id: 'elsewhere', state: 'pending', owner: 'other-org' },
      { id: 'team-gh', state: 'pending', owner: 'team', requires: ['gh'] },
      { id: 'claimed', state: 'running', owner: 'mason',
        claim: { nodeId: 'worker', session: 1, jobId: 'claimed', token: 7, leaderToken: 3, expiresAt: 5_000 } },
    ]));
    // worker sees the plain job only: needs-gh fails its caps, elsewhere is
    // out of scope, claimed is not routable. other-scope advertises gh but
    // its missing auth verdict fences team-gh — the same fence pull applies.
    expect(out.find(n => n.nodeId === 'worker')).toMatchObject({ openJobs: 1 });
    expect(out.find(n => n.nodeId === 'other-scope')).toMatchObject({ openJobs: 0 });
  });
});
