import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdNode } from '../src/cli/node.js';
import { cmdNodeContributor, CONTRIBUTOR_USAGE } from '../src/cli/node-contributor.js';
import { CONTRIBUTOR_GUIDE, CONTRIBUTOR_MIN_FREE_DISK_BYTES, CONTRIBUTOR_NODE_JOIN_COMMAND, CONTRIBUTOR_READINESS_COMMAND, CONTRIBUTOR_REPO_URL, contributorDisk, contributorForkRepo, contributorLocalNodes, contributorMemory, contributorNodeDrift, contributorPhm, contributorPlan, contributorProviderSignIn, contributorSignedOutLanes, contributorVerbAnswer, CONTRIBUTOR_PLAN_COMMAND, CONTRIBUTOR_SPEC, CONTRIBUTOR_WORK_COMMAND, type ContributorLocalNode } from '../src/core/drive/nodes/contributor.js';
import type { HostHeadroom } from '../src/core/run/host-headroom.js';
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
    // The plan names the work-discovery command itself: the bare plan is the
    // first surface a contributor lands on — `phm node join`'s
    // contributorFleet.command points --json callers here — so "where is the
    // work" is a field on the plan, not only inside a doc path's prose.
    expect(plan.workDiscovery).toBe(CONTRIBUTOR_WORK_COMMAND);
    // The works-today list must name the local-model compute path: a
    // contributor whose only hardware is a small Mac has no provider
    // sign-in to detect, so the oMLX lane guide is their compute route.
    expect(plan.today.map((p: { path: string }) => p.path)).toContain('docs/OMLX-SMALL-MACS.md');
    // It must also name the bring-your-own-subscription compute path the
    // plan's custody field promises: a contributor who already pays for
    // Claude Pro, ChatGPT Plus or Google AI has a signed-in lane whose jobs
    // spend that plan's included quota — the capacity table is what tells
    // them which seats are included versus metered before they join.
    const seats = plan.today.find((p: { path: string }) => p.path === 'docs/SUBSCRIPTION-CAPACITY.md');
    expect(seats?.does).toContain('included');
    expect(seats?.does).toContain('metered');
    // It must also name the intelligence path: contributing is tokens,
    // compute AND signal, so the feedback loop that turns reports into
    // agent-ready fleet work belongs beside the code and compute paths.
    const community = plan.today.find((p: { path: string }) => p.path === 'docs/COMMUNITY.md');
    expect(community?.does).toContain('phm fleet supply --contributor');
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

  it('names the work-discovery command in the working-today paths, on the plan and on every verb answer', () => {
    // A contributor who wants code work — not compute — needs the command that
    // lists pickable starter items, not only the guide that mentions it: the
    // plan and every verb's --json answer carry `today`, so the CONTRIBUTE
    // entry names `phm fleet supply --contributor` where the agent lands, and
    // `workDiscovery` names the runnable command itself so a verb-only caller
    // does not have to dig it out of a doc. The plan carries the field too —
    // it is the first surface a contributor lands on, and the verb answers
    // source the same value so the two can never drift.
    const contribute = contributorPlan().today.find(p => p.path === 'docs/CONTRIBUTE-WITH-AN-AGENT.md');
    expect(contribute?.does).toContain('phm fleet supply --contributor');
    expect(contributorPlan()).toMatchObject({ workDiscovery: CONTRIBUTOR_WORK_COMMAND });
    for (const v of ['join', 'status', 'leave'] as const) {
      expect(contributorVerbAnswer(v)).toMatchObject({ workDiscovery: CONTRIBUTOR_WORK_COMMAND });
    }
    expect(CONTRIBUTOR_WORK_COMMAND).toBe('phm fleet supply --contributor --json');
  });

  it('names the contribution-flow guide on the plan and on every verb answer', () => {
    // `today` is the multi-path menu, but a --json consumer that lands on
    // `status` or `leave` first still benefits from the one fetchable doc
    // that walks the primary fork-pull-request flow — the same
    // `guide`/`guideUrl` pairing `phm node join`'s reply and
    // `phm fleet supply --contributor` already carry. The plan carries the
    // field too and the verb answers source the same value, so the two can
    // never name different walkthroughs.
    const guideUrl = `${CONTRIBUTOR_REPO_URL}/blob/master/${CONTRIBUTOR_GUIDE}`;
    expect(contributorPlan()).toMatchObject({ guide: CONTRIBUTOR_GUIDE, guideUrl });
    for (const v of ['join', 'status', 'leave'] as const) {
      expect(contributorVerbAnswer(v)).toMatchObject({ guide: CONTRIBUTOR_GUIDE, guideUrl });
    }
    expect(CONTRIBUTOR_GUIDE).toBe('docs/CONTRIBUTE-WITH-AN-AGENT.md');
  });

  it('names the machine-readiness command on the plan and on every verb answer', () => {
    // `workDiscovery`/`guide`/`today` answer "where is the work" and "how do I
    // contribute", but the first question a contributor's agent asks is "can
    // this machine contribute" — and `status` is the deployed read that
    // answers it, not one of the not-deployed verbs the plan lists. The plan
    // carries `readiness` for the same reason it carries `workDiscovery`, and
    // the verb answers source the same value so the two can never name
    // different commands.
    expect(contributorPlan()).toMatchObject({ readiness: CONTRIBUTOR_READINESS_COMMAND });
    for (const v of ['join', 'status', 'leave'] as const) {
      expect(contributorVerbAnswer(v)).toMatchObject({ readiness: CONTRIBUTOR_READINESS_COMMAND });
    }
    expect(CONTRIBUTOR_READINESS_COMMAND).toBe('phm node contributor status --json');
  });

  it('names the works-today compute join on the plan and on every verb answer', () => {
    // `workDiscovery`/`readiness`/`guide`/`today` answer "where is the work",
    // "is my machine ready" and "how do I contribute", but the one runnable
    // enrollment step — offering this machine's compute through the
    // standalone node join — was named only inside status's text-mode
    // localNodes clause: a --json caller that ran `join` (refused), `leave`
    // or `status` first got `localNodes: []` and no command, and even the
    // plan's `today` entry pointed at a doc, not the join itself. The plan
    // carries `nodeJoin` for the same reason it carries `workDiscovery`, and
    // the verb answers source the same value so the two can never name
    // different commands. The value is the keep-alive join form every other
    // surface prints — a bare join's session dies 30 s after its last beat,
    // so the compute offer only stays live under --watch.
    expect(contributorPlan()).toMatchObject({ nodeJoin: CONTRIBUTOR_NODE_JOIN_COMMAND });
    for (const v of ['join', 'status', 'leave'] as const) {
      expect(contributorVerbAnswer(v)).toMatchObject({ nodeJoin: CONTRIBUTOR_NODE_JOIN_COMMAND });
    }
    expect(CONTRIBUTOR_NODE_JOIN_COMMAND).toBe('phm node join --owner <scope> --watch');
  });

  it('the bare plan prints the compute pointer in text mode', async () => {
    const { log, error } = capture();
    expect(await cmdNode(['contributor'])).toBe(0);
    const out = log.mock.calls.map(([line]) => line).join('\n');
    expect(out).toContain('Offer this machine\'s compute: `phm node join --owner <scope> --watch`');
    expect(error).not.toHaveBeenCalled();
  });

  it('join\'s refusal fix and leave\'s footer name the compute join command', async () => {
    // The literal enrollment command used to appear only inside status's
    // localNodes clause, so the two verbs a first-time contributor is most
    // likely to run first — the refused `join` and the read-only `leave` —
    // named the contribution paths but never the command that offers
    // compute. JOIN_POINTERS now carries it on both.
    const { log, error } = capture();
    expect(await cmdNode(['contributor', 'join'])).toBe(1);
    const joinErr = error.mock.calls.map(([line]) => line).join('\n');
    expect(joinErr).toContain('phm node join --owner <scope> --watch');
    log.mockClear(); error.mockClear();
    expect(await cmdNode(['contributor', 'leave'])).toBe(0);
    const leave = log.mock.calls.map(([line]) => line).join('\n');
    expect(leave).toContain('phm node join --owner <scope> --watch');
  });

  it('the bare plan prints the work-discovery pointer in text mode', async () => {
    const { log, error } = capture();
    expect(await cmdNode(['contributor'])).toBe(0);
    const out = log.mock.calls.map(([line]) => line).join('\n');
    expect(out).toContain('Pickable work: `phm fleet supply --contributor --json`');
    expect(error).not.toHaveBeenCalled();
  });

  it('the bare plan prints the machine-readiness pointer in text mode', async () => {
    const { log, error } = capture();
    expect(await cmdNode(['contributor'])).toBe(0);
    const out = log.mock.calls.map(([line]) => line).join('\n');
    expect(out).toContain('Machine readiness: `phm node contributor status --json`');
    expect(error).not.toHaveBeenCalled();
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
      plan: CONTRIBUTOR_PLAN_COMMAND, workDiscovery: CONTRIBUTOR_WORK_COMMAND, nodeJoin: CONTRIBUTOR_NODE_JOIN_COMMAND,
      today: contributorPlan().today,
    });
    // The fs mock leaves existsSync undefined, so the real local-registry read
    // degrades to null — unknown stays unknown, never a fabricated empty list.
    expect(out).toHaveProperty('localNodes', null);
    // The process/fs mocks leave the default gh probe unable to run, so the
    // verdict degrades to 'unknown' — the check could not complete, never a
    // fabricated sign-in state.
    expect(out).toHaveProperty('ghAuth', 'unknown');
    // The same mocks leave spawnSync itself unresolved, so the default
    // npm-registry probe cannot run `npm ping` — 'unknown', never a
    // fabricated route verdict or a spawned process.
    expect(out).toHaveProperty('npmRegistry', 'unknown');
    // providerSignIn rides every status answer too; under the fs/process
    // mocks the provider probe cannot resolve a binary, so each provider
    // reads 'absent' — or 'unknown' when the probe module itself cannot
    // load — never a fabricated sign-in.
    expect(out).toHaveProperty('providerSignIn');
  });

  it('status --json reports the injected local-registry nodes verbatim', async () => {
    const { log } = capture();
    const nodes: ContributorLocalNode[] = [
      { nodeId: 'mini-8gb', owners: ['mason'], lanes: ['build', 'gh'], session: 7, sessionLive: true, routingLive: true, openJobs: 0, running: 0 },
      { nodeId: 'old-box', owners: [], lanes: [], session: 3, sessionLive: false, routingLive: false, openJobs: 0, running: 0 },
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

  it('status --json marks the localNodes lanes whose provider sign-in reads signed-out', async () => {
    const { log } = capture();
    const nodes: ContributorLocalNode[] = [
      // codex and its pack cap ride the dead sign-in; claude reads 'ok' and
      // pack:shell-check names no provider, so neither marks.
      { nodeId: 'codex-box', owners: ['mason'], lanes: ['build', 'claude', 'codex', 'pack:codex-file', 'pack:shell-check'], session: 7, sessionLive: true, routingLive: true, openJobs: 0, running: 0 },
      { nodeId: 'plain-box', owners: ['mason'], lanes: ['build', 'gh'], session: 3, sessionLive: true, routingLive: true, openJobs: 0, running: 0 },
    ];
    expect(await cmdNodeContributor(['status', '--json'], {
      localNodes: async () => nodes,
      providerSignIn: () => ({ codex: 'signed-out', claude: 'ok' }),
    })).toBe(0);
    const out = JSON.parse(log.mock.calls[0]![0] as string);
    const rows = out['localNodes'] as Record<string, unknown>[];
    expect(rows[0]).toMatchObject({ nodeId: 'codex-box', signedOutLanes: ['codex', 'pack:codex-file'] });
    // The unmarked node keeps no field at all — absent means every provider
    // lane's sign-in serves or could not be proven dead, never a guess.
    expect(rows[1]).not.toHaveProperty('signedOutLanes');
  });

  it('status text names the lanes a dead provider sign-in strands, beside the login fix', async () => {
    const { log } = capture();
    const nodes: ContributorLocalNode[] = [
      { nodeId: 'codex-box', owners: ['mason'], lanes: ['codex', 'build'], session: 7, sessionLive: true, routingLive: true, openJobs: 0, running: 0 },
    ];
    expect(await cmdNodeContributor(['status'], {
      localNodes: async () => nodes,
      providerSignIn: () => ({ codex: 'signed-out' }),
    })).toBe(0);
    const out = log.mock.calls.map(([line]) => line).join('\n');
    // The node row names which advertised lanes the dead sign-in strands;
    // the providerSignIn clause still carries the `codex login` fix itself.
    expect(out).toContain('signed-out lanes codex');
    expect(out).toContain('codex login');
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
      { nodeId: 'mini-8gb', owners: ['mason'], lanes: ['build'], session: 7, sessionLive: true, routingLive: true, openJobs: 0, running: 0 },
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
      { nodeId: 'mini-8gb', owners: ['mason'], lanes: ['build'], session: 7, sessionLive: true, routingLive: true, openJobs: 0, running: 0 },
    ];
    expect(await cmdNodeContributor(['status'], { localNodes: async () => nodes })).toBe(0);
    const out = log.mock.calls.map(([line]) => line).join('\n');
    expect(out).toContain('enrolled:false');
    expect(out).toContain('mini-8gb');
    expect(out).toContain('session 7 live');
    expect(out).toContain('docs/add-a-computer.md');
  });

  it('status text names the plan/pull claim path for the nodes it lists', async () => {
    const { log } = capture();
    const nodes: ContributorLocalNode[] = [
      { nodeId: 'mini-8gb', owners: ['mason'], lanes: ['build'], session: 7, sessionLive: true, routingLive: true, openJobs: 0, running: 0 },
    ];
    expect(await cmdNodeContributor(['status'], { localNodes: async () => nodes })).toBe(0);
    const out = log.mock.calls.map(([line]) => line).join('\n');
    // A listed node earns only when something pulls its jobs: the clause
    // names the two fleet verbs that run the documented claim loop, not
    // only the doc that describes it — a contributor's agent can go from
    // "nodes exist" to "here is how they work" without opening the doc.
    expect(out).toContain('`phm node plan --owner <scope>`');
    expect(out).toContain('`phm node pull --node <nodeId> --session <n>`');
  });

  it('status text qualifies a node the router cannot feed instead of letting "live" overstate it', async () => {
    const { log } = capture();
    const nodes: ContributorLocalNode[] = [
      // Renew-only: session live, heartbeat stale — the router offers nothing.
      { nodeId: 'renew-only', owners: ['mason'], lanes: ['build'], session: 4,
        sessionLive: true, routingLive: false, openJobs: 0, running: 0 },
      // Measured hold + zero bound + one live claim + fenced gh auth + work
      // waiting in scope — running names what the node is actively holding.
      { nodeId: 'held-box', owners: ['mason'], lanes: ['build', 'gh'], session: 9,
        sessionLive: true, routingLive: true, openJobs: 2, running: 1, slots: 0,
        held: 'memory-pressure', auth: 'missing' },
      // An unheld node with nothing waiting and no gh lane stays one clause.
      { nodeId: 'idle-box', owners: [], lanes: ['build'], session: 2,
        sessionLive: false, routingLive: false, openJobs: 0, running: 0 },
    ];
    expect(await cmdNodeContributor(['status'], { localNodes: async () => nodes })).toBe(0);
    const out = log.mock.calls.map(([line]) => line).join('\n');
    expect(out).toContain('renew-only');
    expect(out).toContain('session 4 live (heartbeat stale)');
    expect(out).toContain('held-box');
    expect(out).toContain('session 9 live, held memory-pressure, slots 0, 2 open jobs in scope, 1 job running, gh auth missing');
    expect(out).toContain('idle-box');
    expect(out).toContain('session 2 expired');
    // The quiet node earns no admission qualifiers: its clause runs straight
    // into the sentence's own tail.
    expect(out).toContain('session 2 expired — the compute path');
  });

  it('status text reports the advertised slot bound a live or expired session carries', async () => {
    const { log } = capture();
    const nodes: ContributorLocalNode[] = [
      // A live session's bound is its effective slots — the join/rejoin
      // --slots a capacity sample may have capped. Positive bounds used to
      // print nothing, so "slots 4" read the same as legacy unbounded; the
      // clause now names it like `phm node status`'s slots=.
      { nodeId: 'bounded-live', owners: ['mason'], lanes: ['build'], session: 3,
        sessionLive: true, routingLive: true, openJobs: 0, running: 0, slots: 4 },
      // An expired session's effective slots is stale measured state; the
      // bound a rejoin restores is the durable slotsBound, so that is what
      // the clause prints — matching node status's expired slots= reading.
      { nodeId: 'bounded-expired', owners: ['mason'], lanes: ['build'], session: 2,
        sessionLive: false, routingLive: false, openJobs: 0, running: 0,
        slots: 0, slotsBound: 4 },
      // Neither field is legacy unbounded routing, not a measured zero —
      // the clause stays silent rather than printing a bound that is absent.
      { nodeId: 'unbounded-box', owners: ['mason'], lanes: ['build'], session: 5,
        sessionLive: true, routingLive: true, openJobs: 0, running: 0 },
    ];
    expect(await cmdNodeContributor(['status'], { localNodes: async () => nodes })).toBe(0);
    const out = log.mock.calls.map(([line]) => line).join('\n');
    expect(out).toContain('bounded-live');
    expect(out).toContain('session 3 live, slots 4');
    expect(out).toContain('bounded-expired');
    expect(out).toContain('session 2 expired, slots 4');
    expect(out).toContain('unbounded-box');
    // unbounded-box earns no slots clause — its live session runs straight
    // into the sentence's own tail, the same all-clear slots-absent reads.
    expect(out).toContain('session 5 live — the compute path');
  });

  it('status text names the fenced work an openJobs of zero cannot tell from an empty queue', async () => {
    const { log } = capture();
    const nodes: ContributorLocalNode[] = [
      // openJobs 0 beside a fenced complement: work waits in scope behind a
      // cap, a gh-auth miss and this session's own decline — the clause names
      // the fence kinds and the caps a --caps rejoin could advertise.
      { nodeId: 'fenced-box', owners: ['mason'], lanes: ['build'], session: 5,
        sessionLive: true, routingLive: true, openJobs: 0, running: 0,
        fenced: { jobs: 3, caps: 1, auth: 1, declined: 1, capsNeeded: ['codex', 'gh'] } },
      // No fenced field: the standalone registry always computes the count,
      // so absence reads a verified empty queue and the row stays one clause.
      { nodeId: 'empty-box', owners: ['mason'], lanes: ['build'], session: 2,
        sessionLive: true, routingLive: true, openJobs: 0, running: 0 },
    ];
    expect(await cmdNodeContributor(['status'], { localNodes: async () => nodes })).toBe(0);
    const out = log.mock.calls.map(([line]) => line).join('\n');
    expect(out).toContain('fenced-box');
    expect(out).toContain('3 fenced (caps, auth, declined) needs codex,gh');
    expect(out).toContain('empty-box');
    // empty-box earns no fenced clause — its live session runs straight into
    // the sentence's own tail, the same all-clear the absent field reads.
    expect(out).toContain('session 2 live — the compute path');
  });

  it('status text says plainly when the machine holds no local-registry nodes', async () => {
    const { log } = capture();
    expect(await cmdNodeContributor(['status'], { localNodes: async () => [] })).toBe(0);
    const out = log.mock.calls.map(([line]) => line).join('\n');
    expect(out).toContain('no local-registry nodes');
    // The hint names the keep-alive `join --watch` spelling every other
    // standalone compute-join suggestion prints: a bare join's session dies
    // 30 s after its last beat, so the node it "adds" would already be
    // expired — the compute this line offers — before the next status read.
    // The clause only prints on the standalone path (a pool Mac's
    // localNodes read is null), where `join --watch` is never refused.
    expect(out).toContain('phm node join --owner <scope> --watch');
    // With no node to pull through, the claim verbs would dead-end — the
    // join hint is the only compute pointer this clause carries.
    expect(out).not.toContain('phm node plan');
    expect(out).not.toContain('phm node pull');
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
        sessionLive: true, routingLive: true, openJobs: 0, running: 0 },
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
      plan: CONTRIBUTOR_PLAN_COMMAND, workDiscovery: CONTRIBUTOR_WORK_COMMAND, today: contributorPlan().today,
    });
  });

  it('leave text names the local-registry nodes it does not touch and how to retire them', async () => {
    const { log } = capture();
    const nodes: ContributorLocalNode[] = [
      { nodeId: 'mini-8gb', owners: ['mason'], lanes: ['build'], session: 7, sessionLive: true, routingLive: true, openJobs: 0, running: 0 },
      { nodeId: 'old-box', owners: [], lanes: [], session: 3, sessionLive: false, routingLive: false, openJobs: 0, running: 0 },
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
    // names each record's exact retire command — the same spelling the
    // row's `leave` field carries in --json — not a template to fill in.
    expect(out).toContain('phm node leave --node mini-8gb --session 7');
    expect(out).toContain('phm node leave --node old-box --session 3');
    expect(out).not.toContain('--node <id>');
    expect(out).toContain('docs/add-a-computer.md');
  });

  it('leave text gives the exact retire command when the machine holds one local node', async () => {
    const { log } = capture();
    const nodes: ContributorLocalNode[] = [
      { nodeId: 'mini-8gb', owners: ['mason'], lanes: ['build'], session: 7, sessionLive: true, routingLive: true, openJobs: 0, running: 0 },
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

  it('every verb answer names the plan command, the work-discovery command and the working-today paths so no --json reply dead-ends', () => {
    const today = contributorPlan().today;
    for (const v of ['join', 'status', 'leave'] as const) {
      expect(contributorVerbAnswer(v)).toMatchObject({ verb: v, plan: CONTRIBUTOR_PLAN_COMMAND, workDiscovery: CONTRIBUTOR_WORK_COMMAND, today });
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
    // The work-discovery command rides the same shared fix prose: a text-mode
    // status reports readiness, and the pointer names where the pickable work
    // it could take is listed.
    expect(status).toContain('phm fleet supply --contributor');
    log.mockClear();
    expect(await cmdNode(['contributor', 'leave'])).toBe(0);
    const leave = log.mock.calls.map(([line]) => line).join('\n');
    expect(leave).toContain('no contributor session');
    expect(leave).toContain('docs/CONTRIBUTE-WITH-AN-AGENT.md');
    expect(leave).toContain('docs/add-a-computer.md');
    expect(leave).toContain('docs/NODES.md');
    expect(leave).toContain('phm node contributor --json');
    expect(leave).toContain('phm fleet supply --contributor');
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

  // The read-only contributor commands — the bare plan and `status` — mark
  // their success envelopes readOnly like the sibling node status/list/plan/
  // result reports, so a usage failure on the same invocation carries the
  // marker too: a --json consumer tells a report from an actionable reply
  // without re-running to learn which it almost got. join enrolls and leave
  // revokes, and an unknown verb proves nothing, so those failures stay
  // unmarked.
  it.each([
    [['contributor', 'status', 'extra', '--json'], true],
    [['contributor', 'status', '--json', '--json'], true],
    [['contributor', '--json', '--json'], true],
    [['contributor', '--bogus', '--json'], true],
    [['contributor', '--bogus', 'status', '--json'], true],
    [['contributor', 'join', 'extra', '--json'], false],
    [['contributor', 'leave', 'extra', '--json'], false],
    [['contributor', 'bogus', '--json'], false],
    [['contributor', 'join', '--json', '--json'], false],
  ])('marks the usage envelope readOnly only for read-only invocations %j (%#)', async (args: string[], readOnly: boolean) => {
    const { log, error } = capture();
    expect(await cmdNode(args)).toBe(2);
    expect(log).toHaveBeenCalledTimes(1);
    const parsed = JSON.parse(log.mock.calls[0]![0] as string);
    expect(parsed).toMatchObject({ schemaVersion: 1, command: 'contributor', error: { code: 'usage' } });
    expect(parsed.readOnly).toBe(readOnly ? true : undefined);
    expect(error).not.toHaveBeenCalled();
  });

  // The usage error names the constraint that failed, not a bare "invalid
  // arguments": a first-run contributor's only signal is error.message, and
  // the specific line answers the mistake directly. Argument values are
  // never echoed — only the fixed verb names and the --json spelling.
  it.each([
    [['contributor', 'join', '--owner', 'somescope'], "'join' takes no arguments"],
    [['contributor', 'join', 'status'], "'join' takes no arguments"],
    [['contributor', 'status', 'extra'], "'status' takes no arguments"],
    [['contributor', 'leave', 'extra'], "'leave' takes no arguments"],
    [['contributor', 'bogus', 'extra'], "unknown verb 'bogus'"],
    [['contributor', 'join', '--json', '--json'], 'duplicate --json'],
    [['contributor', '--owner', 'somescope'], 'unexpected arguments'],
    [['contributor', '--bogus'], 'unexpected arguments'],
  ])('names the failed constraint for %j (%#)', async (args: string[], detail: string) => {
    const { log, error } = capture();
    expect(await cmdNode(args)).toBe(2);
    // --json routes the error to stdout as one JSON object; text mode prints
    // it on stderr — either stream may carry the message.
    const out = [...log.mock.calls, ...error.mock.calls].flat().join('\n');
    expect(out).toContain(`Invalid contributor arguments: ${detail}`);
    expect(out).not.toContain('somescope');
  });

  it('names the failed constraint inside the --json error message too', async () => {
    const { log, error } = capture();
    expect(await cmdNode(['contributor', 'join', '--owner', 'somescope', '--json'])).toBe(2);
    const parsed = JSON.parse(log.mock.calls[0]![0] as string);
    expect(parsed.error).toMatchObject({ code: 'usage' });
    expect(parsed.error.message).toContain("'join' takes no arguments");
    expect(parsed.error.message).not.toContain('somescope');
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
      { nodeId: 'alpha', owners: ['solo'], lanes: ['gh'], session: 5, sessionLive: false, routingLive: false, openJobs: 0, running: 0, phmVersion: '0.0.1',
        recovery: 'phm node join --node alpha --owner solo --caps gh --watch',
        leave: 'phm node leave --node alpha --session 5' },
      { nodeId: 'zeta', owners: ['team'], lanes: ['build'], session: 2, sessionLive: true, routingLive: true, openJobs: 0, running: 0, usage: 100, phmVersion: '1.2.3',
        leave: 'phm node leave --node zeta --session 2' },
    ]);
  });

  it('defaults missing owners and caps to empty lists and an empty store to no rows', () => {
    const bare = contributorLocalNodes(state([{ nodeId: 'n1', session: 1, heartbeatAt: 0, expiresAt: 10 }]));
    expect(bare).toEqual([{ nodeId: 'n1', owners: [], lanes: [], session: 1, sessionLive: false, routingLive: false, openJobs: 0, running: 0,
      recovery: 'phm node join --node n1 --owner <scope> --watch',
      leave: 'phm node leave --node n1 --session 1' }]);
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
      { nodeId: 'fresh', owners: ['mason'], lanes: [], session: 9, sessionLive: true, routingLive: true, openJobs: 0, running: 0,
        leave: 'phm node leave --node fresh --session 9' },
      { nodeId: 'renew-only', owners: ['mason'], lanes: [], session: 4, sessionLive: true, routingLive: false, openJobs: 0, running: 0,
        recovery: 'phm node beat --node renew-only --session 4 --watch',
        leave: 'phm node leave --node renew-only --session 4' },
    ]);
  });

  it('names the recovery command a node needs and stays absent when routing-live', () => {
    // The same fixes `phm node status` prints for the same record state: an
    // expired session gets the profile-restoring rejoin (owners, caps and the
    // advertised bound carried back, version caps filtered, --watch so the new
    // session holds), a live session with a stale heartbeat gets the
    // keep-alive beat, and a routing-live node has nothing to restore.
    const out = contributorLocalNodes(state([
      // slots:0 is the effective bound a measured hold zeroed; the rejoin
      // restores the durable slotsBound the operator advertised, never the
      // pinned-zero effective value.
      { nodeId: 'expired-box', session: 2, heartbeatAt: 0, expiresAt: 500,
        owners: ['mason'], caps: ['build', 'phm-1.0.0'], slots: 0, slotsBound: 4 },
      { nodeId: 'stale-box', session: 7, heartbeatAt: 100, expiresAt: 900_000, owners: ['mason'] },
      { nodeId: 'live-box', session: 9, heartbeatAt: 399_000, expiresAt: 500_000, owners: ['mason'] },
    ], 400_000));
    expect(out.find(n => n.nodeId === 'expired-box')).toMatchObject({
      sessionLive: false, routingLive: false,
      recovery: 'phm node join --node expired-box --owner mason --caps build --slots 4 --watch',
    });
    expect(out.find(n => n.nodeId === 'stale-box')).toMatchObject({
      sessionLive: true, routingLive: false,
      recovery: 'phm node beat --node stale-box --session 7 --watch',
    });
    expect(out.find(n => n.nodeId === 'live-box')).not.toHaveProperty('recovery');
    // leave is unconditional, unlike recovery: every record can be retired,
    // routing-live or not, so the command rides every row.
    expect(out.find(n => n.nodeId === 'live-box')).toMatchObject({
      leave: 'phm node leave --node live-box --session 9' });
  });

  it('never pins a measured slot sample into the recovery rejoin', () => {
    // An unbounded join (no --slots, so no slotsBound) whose beats only
    // self-measured carries the sample in the effective `slots` — 0 under a
    // memory-pressure hold, a measured count otherwise. The recovery command
    // is profile-restoring: printing `--slots <sample>` would make checkedProfile
    // write it back as the durable bound, holding the node at the sample's
    // number (the hold's zero included) after rejoin. The hint omits --slots,
    // matching nodeProfile's projection exactly; the row still reports the
    // effective slots and held verdict honestly.
    const out = contributorLocalNodes(state([
      { nodeId: 'held-unbounded', session: 2, heartbeatAt: 0, expiresAt: 500,
        owners: ['mason'], caps: ['build'], slots: 0,
        capacity: { hostId: 'held-unbounded', sampledAtMs: 400, ramBytes: 8 * 1024 ** 3, slots: 0, held: 'memory-pressure' } },
      { nodeId: 'measured-unbounded', session: 3, heartbeatAt: 0, expiresAt: 500,
        owners: ['mason'], caps: ['build'], slots: 6,
        capacity: { hostId: 'measured-unbounded', sampledAtMs: 400, ramBytes: 32 * 1024 ** 3, slots: 6, held: null } },
    ], 400_000));
    expect(out.find(n => n.nodeId === 'held-unbounded')).toMatchObject({
      sessionLive: false, slots: 0, held: 'memory-pressure',
      recovery: 'phm node join --node held-unbounded --owner mason --caps build --watch',
    });
    expect(out.find(n => n.nodeId === 'measured-unbounded')).toMatchObject({
      sessionLive: false, slots: 6, held: null,
      recovery: 'phm node join --node measured-unbounded --owner mason --caps build --watch',
    });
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
        openJobs: 0, running: 0, slots: 2, auth: 'ok', held: null,
        leave: 'phm node leave --node clear-box --session 8' },
      { nodeId: 'held-box', owners: ['mason'], lanes: ['build', 'gh'], session: 3, sessionLive: true, routingLive: true,
        openJobs: 0, running: 0, slots: 0, auth: 'missing', held: 'memory-pressure',
        leave: 'phm node leave --node held-box --session 3' },
    ]);
  });

  it('reports the durable slotsBound beside the effective slots a hold can zero', () => {
    // NodeView carries both slot readings; localNodes must too, or a
    // contributor-status consumer cannot tell "advertised --slots 4, held to
    // 0 by a measured sample" from "advertised --slots 0" — and on a
    // routing-live node there is no recovery command to recover the bound
    // from. slotsBound is join/rejoin profile state only, so it survives the
    // hold that zeroed the effective slots; an unbounded join (no
    // slotsBound) attaches neither field beyond the measured slots.
    const out = contributorLocalNodes(state([
      { nodeId: 'bounded-held', session: 3, heartbeatAt: 900, expiresAt: 2_000, owners: ['mason'],
        caps: ['build'], slots: 0, slotsBound: 4,
        capacity: { hostId: 'bounded-held', sampledAtMs: 950, ramBytes: 8 * 1024 ** 3, slots: 0, held: 'memory-pressure' } },
      { nodeId: 'bounded-clear', session: 8, heartbeatAt: 900, expiresAt: 2_000, owners: ['mason'],
        slots: 2, slotsBound: 4,
        capacity: { hostId: 'bounded-clear', sampledAtMs: 950, ramBytes: 16 * 1024 ** 3, slots: 4, held: null } },
      { nodeId: 'unbounded', session: 9, heartbeatAt: 900, expiresAt: 2_000, owners: ['mason'],
        slots: 6,
        capacity: { hostId: 'unbounded', sampledAtMs: 950, ramBytes: 32 * 1024 ** 3, slots: 6, held: null } },
    ]));
    expect(out).toEqual([
      { nodeId: 'bounded-clear', owners: ['mason'], lanes: [], session: 8, sessionLive: true, routingLive: true,
        openJobs: 0, running: 0, slots: 2, slotsBound: 4, held: null,
        leave: 'phm node leave --node bounded-clear --session 8' },
      { nodeId: 'bounded-held', owners: ['mason'], lanes: ['build'], session: 3, sessionLive: true, routingLive: true,
        openJobs: 0, running: 0, slots: 0, slotsBound: 4, held: 'memory-pressure',
        leave: 'phm node leave --node bounded-held --session 3' },
      { nodeId: 'unbounded', owners: ['mason'], lanes: [], session: 9, sessionLive: true, routingLive: true,
        openJobs: 0, running: 0, slots: 6, held: null,
        leave: 'phm node leave --node unbounded --session 9' },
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

  it('reports the fenced complement beside openJobs, keeping join-managed caps out of capsNeeded', () => {
    // The same `{ jobs, caps, auth, declined, capsNeeded }` block an empty
    // pull, a beat and `phm node status` report, projected per node so a
    // contributor read tells "0 open jobs" fenced-queue from empty-queue.
    // capsNeeded is the sorted union a `--caps` rejoin could advertise, so
    // the join-managed caps — a `phm-<version>` build marker and the omlx
    // lane caps the lane plan owns — count toward the caps fence but never
    // into capsNeeded: no honest --caps list can serve them.
    const out = contributorLocalNodes(state([
      { nodeId: 'worker', session: 1, heartbeatAt: 900, expiresAt: 2_000,
        owners: ['mason'], caps: ['build', 'gh'], auth: 'missing' },
    ], 1_000, [
      // Advertised gh cap but auth 'missing': the auth fence alone.
      { id: 'needs-gh', state: 'pending', owner: 'mason', requires: ['gh'] },
      // A real missing cap joins capsNeeded.
      { id: 'needs-deploy', state: 'pending', owner: 'mason', requires: ['deploy'] },
      // Join-managed caps fence on caps but stay out of capsNeeded: the
      // version marker lands on capsVersion, the lane cap on capsLanePlan.
      { id: 'needs-version', state: 'pending', owner: 'mason', requires: ['phm-99.0.0'] },
      { id: 'needs-omlx', state: 'pending', owner: 'mason', requires: ['omlx'] },
      // This session's own decline fences with no cap or auth kind.
      { id: 'declined-job', state: 'pending', owner: 'mason', declined: [1] },
      // Unfenced: the one open job the count reports.
      { id: 'open-job', state: 'pending', owner: 'mason' },
    ]));
    expect(out).toEqual([
      expect.objectContaining({
        nodeId: 'worker', openJobs: 1,
        fenced: { jobs: 5, caps: 3, auth: 1, declined: 1, capsNeeded: ['deploy'], capsLanePlan: ['omlx'], capsVersion: ['phm-99.0.0'] },
      }),
    ]);
  });

  it('counts live claims as running, apart from the open jobs still waiting', () => {
    // The same actionable-claim fold `phm node status` reports as
    // routerSlots.running: only a claim that can still act — unexpired,
    // under the live leader epoch, on a live session of the node — counts.
    // The lapsed claim's job is routable again, so it reads open, not
    // running; with no leader epoch at all nothing counts as running.
    const s = state([
      { nodeId: 'worker', session: 1, heartbeatAt: 900, expiresAt: 2_000,
        owners: ['mason'], caps: ['build'] },
    ], 1_000, [
      { id: 'held', state: 'running', owner: 'mason',
        claim: { nodeId: 'worker', session: 1, jobId: 'held', token: 7, leaderToken: 3, expiresAt: 5_000 } },
      { id: 'lapsed', state: 'running', owner: 'mason',
        claim: { nodeId: 'worker', session: 1, jobId: 'lapsed', token: 8, leaderToken: 3, expiresAt: 500 } },
      { id: 'pending', state: 'pending', owner: 'mason' },
    ]);
    s.leader = { nodeId: 'worker', session: 1, token: 3, expiresAt: 2_000 };
    expect(contributorLocalNodes(s)).toEqual([
      expect.objectContaining({ nodeId: 'worker', openJobs: 2, running: 1 }),
    ]);
    // The same claims under a dead leader epoch act for nobody.
    s.leader = null;
    expect(contributorLocalNodes(s)[0]).toMatchObject({ openJobs: 2, running: 0 });
  });

  it('names the pull command only on a node the router plan routes work to', () => {
    // `pull` is the claim counterpart to `leave`: present exactly when
    // planRoutes assigns this node a job on this read — the same plan,
    // clock and owner scope `phm node pull` runs — so the field names the
    // command that returns work rather than one that would answer empty.
    const s = state([
      { nodeId: 'worker', session: 1, heartbeatAt: 399_900, expiresAt: 500_000,
        owners: ['mason'], caps: ['build'] },
      { nodeId: 'idle', session: 2, heartbeatAt: 399_900, expiresAt: 500_000,
        owners: ['mason'], caps: ['build'] },
      { nodeId: 'expired', session: 3, heartbeatAt: 100_000, expiresAt: 300_000,
        owners: ['mason'], caps: ['build'] },
      // Session still live but the heartbeat is past NODE_OFFLINE_MS — the
      // renew-only record the router offers nothing.
      { nodeId: 'stale', session: 4, heartbeatAt: 99_000, expiresAt: 500_000,
        owners: ['mason'], caps: ['build'] },
      { nodeId: 'other-scope', session: 5, heartbeatAt: 399_900, expiresAt: 500_000,
        owners: ['team'], caps: ['build'] },
    ], 400_000, [
      { id: 'plain', state: 'pending', owner: 'mason' },
      { id: 'team-job', state: 'pending', owner: 'team' },
    ]);
    const out = contributorLocalNodes(s);
    const byId = new Map(out.map(n => [n.nodeId, n]));
    // worker and idle are both live and in mason's scope, but planRoutes
    // sends each job to exactly one best node: 'plain' goes to the
    // lexicographically-first live candidate and 'team-job' to other-scope,
    // so only those two rows carry the claim command.
    const assigned = out.filter(n => n.pull !== undefined).map(n => n.nodeId).sort();
    expect(assigned).toEqual(expect.arrayContaining(['other-scope']));
    expect(byId.get('other-scope')!.pull).toBe('phm node pull --node other-scope --session 5');
    // The mason-scope job lands on one of worker/idle; whichever wins carries
    // the command and the loser does not — never both, never neither.
    const masonPull = ['worker', 'idle'].filter(id => byId.get(id)!.pull !== undefined);
    expect(masonPull).toHaveLength(1);
    expect(byId.get(masonPull[0]!)!.pull).toBe(`phm node pull --node ${masonPull[0]} --session ${masonPull[0] === 'worker' ? 1 : 2}`);
    // An expired session, a heartbeat-stale node and a live node whose scope
    // the pending jobs never enter are never route targets, so no pull.
    expect(byId.get('expired')!.pull).toBeUndefined();
    expect(byId.get('stale')!.pull).toBeUndefined();
    // Every row still carries its leave command regardless of routing.
    for (const n of out) expect(n.leave).toBe(`phm node leave --node ${n.nodeId} --session ${n.session}`);
  });
});

describe('contributorSignedOutLanes ties provider sign-in drift back to advertised lanes', () => {
  const node = (nodeId: string, lanes: string[]): ContributorLocalNode =>
    ({ nodeId, owners: ['mason'], lanes, session: 1, sessionLive: true, routingLive: true, openJobs: 0, running: 0 });

  it('marks provider lanes and provider pack caps whose provider reads signed-out, sorted and deduped', () => {
    const out = contributorSignedOutLanes([
      node('codex-box', ['pack:codex-worktree', 'build', 'codex', 'pack:codex-file', 'claude']),
      node('claude-box', ['claude', 'pack:claude-file']),
    ], { codex: 'signed-out', claude: 'signed-out' });
    // Both providers read signed-out, so codex-box's claude lane marks too —
    // the field is the node's dead lanes, not one provider's.
    expect(out[0]).toMatchObject({ nodeId: 'codex-box', signedOutLanes: ['claude', 'codex', 'pack:codex-file', 'pack:codex-worktree'] });
    expect(out[1]).toMatchObject({ nodeId: 'claude-box', signedOutLanes: ['claude', 'pack:claude-file'] });
  });

  it('marks nothing for ok, unknown, absent or unprobed providers — unknown stays unknown', () => {
    // Only the CLI's own refusal marks: 'ok' serves, 'absent' is the
    // missing-binary case unverifiedCaps names, 'unknown' is a check that
    // could not complete, and a provider the map never probed has no
    // verdict at all. Non-provider caps — build, gh, runner-declared packs —
    // map to no provider and can never mark.
    const out = contributorSignedOutLanes([
      node('box', ['codex', 'claude', 'pack:codex-file', 'pack:shell-check', 'build', 'gh']),
    ], { codex: 'unknown', claude: 'absent' });
    expect(out[0]).not.toHaveProperty('signedOutLanes');
    const unprobed = contributorSignedOutLanes([node('box', ['codex'])], {});
    expect(unprobed[0]).not.toHaveProperty('signedOutLanes');
    const noVerdicts = contributorSignedOutLanes([node('box', ['codex'])], undefined);
    expect(noVerdicts[0]).not.toHaveProperty('signedOutLanes');
  });

  it('keeps unmarked rows identical and returns a new list when the probe never ran', () => {
    const plain = node('plain', ['build']);
    const out = contributorSignedOutLanes([plain], { codex: 'signed-out' });
    // A row with no marked lane keeps its object identity — the enrichment
    // adds a field only where a verdict proves one.
    expect(out[0]).toBe(plain);
    const input = [plain];
    const copy = contributorSignedOutLanes(input, undefined);
    expect(copy).not.toBe(input);
    expect(copy[0]).toBe(plain);
  });
});

describe('contributorNodeDrift reads each node\'s join-time build cap against the running phm', () => {
  const node = (nodeId: string, phmVersion?: string): ContributorLocalNode =>
    ({ nodeId, owners: ['mason'], lanes: ['build'], session: 1, sessionLive: true, routingLive: true, openJobs: 0, running: 0,
      ...(phmVersion === undefined ? {} : { phmVersion }) });

  it('marks a node advertising an older build behind and a newer one ahead', () => {
    const out = contributorNodeDrift([
      node('old', '1.0.0'), node('new', '3.0.0'),
    ], '2.0.0');
    expect(out[0]).toMatchObject({ nodeId: 'old', phmVersion: '1.0.0', drift: 'behind' });
    expect(out[1]).toMatchObject({ nodeId: 'new', phmVersion: '3.0.0', drift: 'ahead' });
  });

  it('attaches no drift for a matching build, a missing cap, or no comparable target', () => {
    // drift means a CONFIRMED different advertised build: 'current' is the
    // unremarkable match, 'unreported' (no version cap) and 'unknown' (null
    // or unparseable target) are absence-of-data, not drift — none mark, so
    // an absent field never reads as a fabricated verdict.
    for (const [row, target] of [
      [node('same', '2.0.0'), '2.0.0'],
      [node('legacy'), '2.0.0'],
      [node('versioned', '1.0.0'), null],
      [node('versioned', '1.0.0'), 'not-a-version'],
    ] as const) {
      const out = contributorNodeDrift([row], target);
      expect(out[0]).not.toHaveProperty('drift');
    }
  });

  it('keeps unmarked rows identical and returns a new list', () => {
    const plain = node('current', '2.0.0');
    const out = contributorNodeDrift([plain], '2.0.0');
    expect(out[0]).toBe(plain);
    const input = [plain];
    const copy = contributorNodeDrift(input, '2.0.0');
    expect(copy).not.toBe(input);
    expect(copy[0]).toBe(plain);
  });
});

describe('contributorProviderSignIn projects the join probe verdicts', () => {
  it('keeps every probed provider\'s verdict, sorted by name, failed spelled signed-out', () => {
    // The join reply's providerSignIn names only the providers needing a
    // fix; status reports the whole map — 'ok' and 'absent' included — so a
    // contributor sees every lane state before joining. Input order does
    // not matter: the --json field is deterministic.
    expect(contributorProviderSignIn([
      { provider: 'claude', binary: null, signIn: 'absent' },
      { provider: 'codex', binary: '/opt/codex', signIn: 'failed' },
    ])).toEqual({ codex: 'signed-out', claude: 'absent' });
    expect(contributorProviderSignIn([
      { provider: 'codex', binary: '/opt/codex', signIn: 'ok' },
      { provider: 'claude', binary: '/opt/claude', signIn: 'unknown' },
    ])).toEqual({ codex: 'ok', claude: 'unknown' });
    expect(contributorProviderSignIn([])).toEqual({});
  });
});

describe('contributorForkRepo projects the gh api repo document', () => {
  it('answers present only on fork:true with parent the canonical repository', () => {
    // The one shape that proves the documented `gh repo fork` step ran:
    // fork:true and a parent naming ashlrai/phantom — case-insensitively,
    // since GitHub repository names are.
    expect(contributorForkRepo({
      full_name: 'octocat/phantom', fork: true, parent: { full_name: 'ashlrai/phantom' },
    })).toBe('present');
    expect(contributorForkRepo({
      full_name: 'octocat/phantom', fork: true, parent: { full_name: 'ASHLRAI/PHANTOM' },
    })).toBe('present');
    // The upstream parameter lets a non-default repo spelling stay honest.
    expect(contributorForkRepo({
      full_name: 'octocat/x', fork: true, parent: { full_name: 'up/stream' },
    }, 'UP/STREAM')).toBe('present');
  });

  it('answers absent on a real repo that is not the needed fork', () => {
    // fork:false is a completed check with a negative answer — the account
    // owns a repo by the fork name that is not a fork at all.
    expect(contributorForkRepo({ full_name: 'octocat/phantom', fork: false })).toBe('absent');
    // A fork of a different upstream is not the canonical fork either.
    expect(contributorForkRepo({
      full_name: 'octocat/phantom', fork: true, parent: { full_name: 'other/project' },
    })).toBe('absent');
  });

  it('keeps unknown on every malformed document — never a guessed verdict', () => {
    // Non-objects, docs without a repo name, a missing or non-boolean fork
    // flag, and fork:true docs whose parent cannot be proven all mean the
    // check could not complete.
    for (const doc of [
      null, 'octocat/phantom', 42, [], {},
      { full_name: 'octocat/phantom' },
      { full_name: 'octocat/phantom', fork: 'yes' },
      { full_name: 'octocat/phantom', fork: true },
      { full_name: 'octocat/phantom', fork: true, parent: null },
      { full_name: 'octocat/phantom', fork: true, parent: {} },
      { full_name: 'octocat/phantom', fork: true, parent: { full_name: 7 } },
      { full_name: '', fork: true, parent: { full_name: 'ashlrai/phantom' } },
    ]) {
      expect(contributorForkRepo(doc)).toBe('unknown');
    }
  });
});

describe('contributorPhm projects the version drift verdict', () => {
  it('orders the running build against the checkout\'s declared version', () => {
    // The DriftStatus vocabulary `phm node self-update` already speaks:
    // behind means the installed CLI predates this checkout's docs and
    // commands, ahead means a newer build than the clone, current matches.
    expect(contributorPhm('1.2.3', '1.2.3')).toEqual({ running: '1.2.3', checkout: '1.2.3', drift: 'current' });
    expect(contributorPhm('1.2.3', '2.0.0')).toEqual({ running: '1.2.3', checkout: '2.0.0', drift: 'behind' });
    expect(contributorPhm('2.0.0', '1.2.3')).toEqual({ running: '2.0.0', checkout: '1.2.3', drift: 'ahead' });
    // Numeric, not lexical: 3.30.9 is behind 3.30.34.
    expect(contributorPhm('3.30.9', '3.30.34').drift).toBe('behind');
  });

  it('keeps unmeasurable drift unknown, never a guessed current', () => {
    // No checkout target — outside a clone, an unreadable package.json or a
    // probe that could not report — and either spelling outside the release
    // pattern all leave drift unmeasured; compareVersions' 0-for-unparseable
    // must not read as 'current'.
    expect(contributorPhm('1.2.3', null)).toEqual({ running: '1.2.3', checkout: null, drift: 'unknown' });
    expect(contributorPhm('not-a-version', '1.2.3').drift).toBe('unknown');
    expect(contributorPhm('1.2.3', 'not-a-version').drift).toBe('unknown');
    expect(contributorPhm('v1.2.3', '1.2.3').drift).toBe('unknown');
  });

  it('reports unreported when the build cannot name its version', () => {
    // A null running version means this build could not report one — the
    // SEA shim's ASHLR_VERSION or an unresolvable package.json — so drift
    // is unmeasured regardless of the checkout leg.
    expect(contributorPhm(null, '1.2.3')).toEqual({ running: null, checkout: '1.2.3', drift: 'unreported' });
    expect(contributorPhm(null, null)).toEqual({ running: null, checkout: null, drift: 'unreported' });
  });

  it('orders the running build against the published release when no checkout target exists', () => {
    // The published leg is the fallback for exactly the case drift cannot
    // measure — checkout null — and speaks the same DriftStatus vocabulary
    // against the latest release the registry read resolved. published
    // undefined means the read never ran (a checkout target existed), so
    // the fields stay absent entirely.
    expect(contributorPhm('1.2.3', null, '2.0.0')).toEqual({ running: '1.2.3', checkout: null, drift: 'unknown', published: '2.0.0', publishedDrift: 'behind' });
    expect(contributorPhm('3.0.0', null, '2.0.0').publishedDrift).toBe('ahead');
    expect(contributorPhm('2.0.0', null, '2.0.0').publishedDrift).toBe('current');
    expect(contributorPhm('1.2.3', null)).toEqual({ running: '1.2.3', checkout: null, drift: 'unknown' });
  });

  it('keeps the published fallback honest when its read cannot resolve a version', () => {
    // published null is the probe's "could not resolve" — the field still
    // reports the attempt and publishedDrift stays unknown (or
    // unreported when the build cannot name itself), never a guessed
    // verdict; an unparseable spelling orders nothing either.
    expect(contributorPhm('1.2.3', null, null)).toEqual({ running: '1.2.3', checkout: null, drift: 'unknown', published: null, publishedDrift: 'unknown' });
    expect(contributorPhm(null, null, '2.0.0').publishedDrift).toBe('unreported');
    expect(contributorPhm('1.2.3', null, 'not-a-version').publishedDrift).toBe('unknown');
  });
});

describe('contributorDisk projects the free-space verdict', () => {
  it('reads ok at or above the pool\'s 20 GB floor and low below it', () => {
    // The floor is the same bound the node pool's capacity admission holds
    // jobs under (capacity.ts's disk-pressure check): at it the clone,
    // npm ci and test runs have the room the pool already demands.
    expect(CONTRIBUTOR_MIN_FREE_DISK_BYTES).toBe(20_000_000_000);
    expect(contributorDisk(80_000_000_000)).toEqual({ freeBytes: 80_000_000_000, verdict: 'ok' });
    expect(contributorDisk(20_000_000_000)).toEqual({ freeBytes: 20_000_000_000, verdict: 'ok' });
    expect(contributorDisk(19_999_999_999)).toEqual({ freeBytes: 19_999_999_999, verdict: 'low' });
    expect(contributorDisk(0)).toEqual({ freeBytes: 0, verdict: 'low' });
  });

  it('keeps an unmeasurable reading unknown, never a guessed verdict', () => {
    // null is the probe's "could not run"; a negative, NaN or infinite
    // reading is not a measurement either — all degrade to unknown with
    // freeBytes null rather than echoing a number that is not real.
    expect(contributorDisk(null)).toEqual({ freeBytes: null, verdict: 'unknown' });
    expect(contributorDisk(-1)).toEqual({ freeBytes: null, verdict: 'unknown' });
    expect(contributorDisk(NaN)).toEqual({ freeBytes: null, verdict: 'unknown' });
    expect(contributorDisk(Infinity)).toEqual({ freeBytes: null, verdict: 'unknown' });
  });
});

describe('contributorMemory projects the memory-headroom verdict', () => {
  it('reads ok at pressure level 1 and pressure at the held levels', () => {
    // The floor is the pool's own: assessHostHeadroom admits only
    // pressureLevel 1 — the same check assessNodeCapacity pays before
    // advertising slots — so 'pressure' names exactly what a joined node's
    // next capacity sample would hold 'memory-pressure' under, at either
    // held level.
    expect(contributorMemory({ freePercent: 55.4, swapGb: 0.5, pressureLevel: 1 }))
      .toEqual({ freePercent: 55.4, pressureLevel: 1, verdict: 'ok' });
    expect(contributorMemory({ freePercent: 12.2, swapGb: 4, pressureLevel: 2 }))
      .toEqual({ freePercent: 12.2, pressureLevel: 2, verdict: 'pressure' });
    expect(contributorMemory({ freePercent: 3, swapGb: 18, pressureLevel: 4 }))
      .toEqual({ freePercent: 3, pressureLevel: 4, verdict: 'pressure' });
  });

  it('keeps an unmeasurable or invalid reading unknown, never a guessed verdict', () => {
    // null is the probe's "could not run" — a platform with no reader
    // included; a reading that fails assessHostHeadroom's validation (out
    // of range, negative swap, an unlisted level) is 'unmeasured' to the
    // pool too, so all degrade to unknown with both fields null rather
    // than echoing telemetry that is not a measurement.
    expect(contributorMemory(null)).toEqual({ freePercent: null, pressureLevel: null, verdict: 'unknown' });
    const bad = (reading: unknown) => contributorMemory(reading as HostHeadroom | null);
    expect(bad({ freePercent: 150, swapGb: 0, pressureLevel: 1 }))
      .toEqual({ freePercent: null, pressureLevel: null, verdict: 'unknown' });
    expect(bad({ freePercent: -1, swapGb: 0, pressureLevel: 1 }))
      .toEqual({ freePercent: null, pressureLevel: null, verdict: 'unknown' });
    expect(bad({ freePercent: 50, swapGb: -2, pressureLevel: 1 }))
      .toEqual({ freePercent: null, pressureLevel: null, verdict: 'unknown' });
    expect(bad({ freePercent: 50, swapGb: 0, pressureLevel: 3 }))
      .toEqual({ freePercent: null, pressureLevel: null, verdict: 'unknown' });
    expect(bad({ freePercent: NaN, swapGb: 0, pressureLevel: 1 }))
      .toEqual({ freePercent: null, pressureLevel: null, verdict: 'unknown' });
  });
});
