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
      { nodeId: 'mini-8gb', owners: ['mason'], lanes: ['build', 'gh'], session: 7, sessionLive: true },
      { nodeId: 'old-box', owners: [], lanes: [], session: 3, sessionLive: false },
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

  it('join and leave never read the local registry and carry no localNodes field', async () => {
    const { log } = capture();
    const localNodes = vi.fn(async (): Promise<ContributorLocalNode[] | null> => []);
    expect(await cmdNodeContributor(['join', '--json'], { localNodes })).toBe(1);
    expect(await cmdNodeContributor(['leave', '--json'], { localNodes })).toBe(0);
    expect(localNodes).not.toHaveBeenCalled();
    for (const call of log.mock.calls) {
      expect(JSON.parse(call[0] as string)).not.toHaveProperty('localNodes');
    }
  });

  it('status text names each local-registry node it reports', async () => {
    const { log } = capture();
    const nodes: ContributorLocalNode[] = [
      { nodeId: 'mini-8gb', owners: ['mason'], lanes: ['build'], session: 7, sessionLive: true },
    ];
    expect(await cmdNodeContributor(['status'], { localNodes: async () => nodes })).toBe(0);
    const out = log.mock.calls.map(([line]) => line).join('\n');
    expect(out).toContain('enrolled:false');
    expect(out).toContain('mini-8gb');
    expect(out).toContain('session 7 live');
    expect(out).toContain('docs/add-a-computer.md');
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
  const state = (nodes: NodesState['nodes'], observedAt = 1_000): NodesState => ({
    ...emptyState(), observedAt, nodes,
  });

  it('reports every record live or expired, sorted by node id, version caps filtered', () => {
    const out = contributorLocalNodes(state([
      { nodeId: 'zeta', session: 2, heartbeatAt: 900, expiresAt: 2_000,
        owners: ['team'], caps: ['build', 'phm-1.2.3'], usage: 100 },
      { nodeId: 'alpha', session: 5, heartbeatAt: 100, expiresAt: 500,
        owners: ['solo'], caps: ['gh', 'phm-0.0.1'] },
    ]));
    expect(out).toEqual([
      { nodeId: 'alpha', owners: ['solo'], lanes: ['gh'], session: 5, sessionLive: false },
      { nodeId: 'zeta', owners: ['team'], lanes: ['build'], session: 2, sessionLive: true },
    ]);
  });

  it('defaults missing owners and caps to empty lists and an empty store to no rows', () => {
    const bare = contributorLocalNodes(state([{ nodeId: 'n1', session: 1, heartbeatAt: 0, expiresAt: 10 }]));
    expect(bare).toEqual([{ nodeId: 'n1', owners: [], lanes: [], session: 1, sessionLive: false }]);
    expect(contributorLocalNodes(state([]))).toEqual([]);
  });
});
