/**
 * `phm node contributor status` reports this machine's compute contribution:
 * the real LocalNodesStore read behind $ASHLR_HOME (no fs mocks) names a
 * joined node with its owners, lanes and session state, answers [] without
 * creating the store on a never-joined machine, and answers null (unknown
 * stays unknown) on a pool config or a corrupt store — `nodePool` then
 * disambiguates the pool case as a known state, absent on every non-pool
 * machine; `enrolled` stays false
 * — a local node is compute contributed, not a contributor-fleet session.
 * Status also reports `installedClis`, the community agent CLIs --caps could
 * advertise, through the installedClis/cliBinaryDeps seams, `git`, this
 * machine's git verdict through the git seam, `gitIdentity`, this
 * machine's git author-identity verdict (`git config --get user.name`/
 * `user.email`) through the gitIdentity seam, `gitSigning`, this
 * machine's commit-signing verdict (`commit.gpgsign` → gpg/ssh-keygen)
 * through the gitSigning seam, `npm`, this machine's npm
 * verdict through the npm seam, `npmRegistry`, the configured registry's
 * route verdict (`npm ping`) through the npmRegistry seam, `githubGit`,
 * the github.com git-route verdict (`git clone`/`fetch`/`push`'s host)
 * through the githubGit seam, `githubApi`, the api.github.com route
 * verdict through the githubApi seam, `ghAuth`,
 * this machine's gh verdict — the join's sign-in states plus 'absent' —
 * through the ghAuth seam, `ghScopes`, the gh credential's repo-scope
 * verdict (`gh auth status --json hosts`'s active entry) through the
 * ghScopes seam — emitted only beside a ghAuth 'ok', the same gate
 * ghFork follows — or, when neither per-verdict seam is stubbed, both
 * verdicts through the one combined `ghAuthScopes` read that pays gh's
 * API-validating `auth status` call once instead of twice —
 * `providerSignIn`, the codex/claude sign-in verdicts through the
 * providerSignIn seam, `runtime`, the Node.js engines-floor verdict
 * through the nodeVersion seam, `phm`, this build's version and its drift
 * against the checkout's declared package.json version — or, when no
 * checkout version exists to compare, against the latest published
 * release — through the phm, phmVersion, phmPublished and checkout seams,
 * `checkout`, the working-directory
 * phantom-checkout verdict through the checkout seam, `gitRepo`, the
 * checkout's repo-access verdict (`git -C <root> rev-parse
 * --is-inside-work-tree`) through the gitRepo seam — emitted only beside a
 * present checkout root — `upstreamRemote`, the checkout's upstream-remote
 * verdict (`git -C <root> remote -v` classified for the remote named
 * `origin` fetching the canonical repo — the fetch half forkRemote's push
 * half complements) through the upstreamRemote seam — emitted only beside
 * a present checkout root whose gitRepo read 'ok' — `forkRemote`, the
 * checkout's fork-remote verdict
 * (`git -C <root> remote -v` classified for the github.com/<owner>/phantom
 * push shape) through the forkRemote seam — emitted only beside a present
 * checkout root whose gitRepo read 'ok' — `originSync`, the checkout's
 * origin-sync verdict (`git rev-parse`'s local `refs/remotes/origin/master`
 * sha against the head `git ls-remote origin refs/heads/master` advertises
 * — the freshness every remote verdict can pass stale) through the
 * originSync seam — emitted only beside a present checkout root whose
 * gitRepo read 'ok' — `disk`, the
 * home filesystem's free-space verdict through the disk seam, and
 * `memory`, the platform memory-headroom verdict through the memory seam —
 * the probes
 * are injected everywhere they run so no
 * test spawns a real `git --version`, `git config --get`, `git -C <root>
 * rev-parse`, `git -C <root> remote -v`, `git -C <root> ls-remote`,
 * `npm --version`,
 * `npm ping`, `gh auth status`,
 * `codex login status`
 * or `claude auth status`, no test fetches the real registry.npmjs.org
 * `/latest` packument, and no test walks the real filesystem for a
 * phantom checkout.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdNodeContributor, checkoutDepsState, checkoutPackageVersion, probeCheckoutTree, probeForkRemote, probeGhFork, probeGitRepo, probeGitSigning, probeGithubApi, probeGithubGit, probeNpm, probeNpmRegistry, probeOriginSync, probePnpm, probePushAuth, probeUpstreamRemote, type ContributorDeps } from '../src/cli/node-contributor.js';
import { checkoutElsewhereCandidates, probeCheckoutElsewhere } from '../src/core/fleet/supply.js';
import { contributorAutoCapsHint, contributorCapsHint, contributorCheckout, contributorForkPushUrl, contributorForkRemote, contributorGitSigningVerdict, contributorGitVersion, contributorOriginSync, contributorPnpmVersion, contributorPushTransport, contributorUpstreamRemote, PNPM_WORKTREE_PIN, type ContributorGitSigningRead } from '../src/core/drive/nodes/contributor.js';
import { PNPM_VERSION } from '../scripts/worktree-install.mjs';
import type { LocalLaneProbeDeps } from '../src/core/drive/nodes/local-model-caps.js';
import type { NodeCapacity } from '../src/core/drive/nodes/capacity.js';
import { DriveNodes, LocalNodesStore } from '../src/core/drive/nodes/index.js';
import { canonicalPath, privateDirectory } from '../src/core/universe/artifacts.js';

let dir: string;
let home: string;
let priorHome: string | undefined;

/** The exact directory readLocalNodes resolves for this scratch $ASHLR_HOME. */
const nodesDir = () => privateDirectory(canonicalPath(join(home, 'nodes')));

const statusJson = async (deps: ContributorDeps = {}) => {
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
  try {
    // ghAuth, git, gitIdentity, gitSigning, npm, pnpm, npmRegistry, githubGit, githubApi, fork and providerSignIn default to fixed verdicts so no
    // status call spawns a real `git --version`, `git config --get`, `git config --bool --get`, gpg/ssh-keygen signing probe, `npm --version`, `pnpm --version`, `npm ping`, github.com or api.github.com fetch, `gh auth status`, `gh api`
    // fork read, `codex login status` or `claude auth status`; checkout
    // defaults to the unknown state so no status call walks the real
    // filesystem for a phantom checkout; gitRepo defaults to 'ok' so a test
    // handing status a present checkout never spawns a real `git -C <root>
    // rev-parse`; forkRemote defaults to 'ok' for the same reason — a
    // present checkout with a working repo would otherwise spawn a real
    // `git -C <root> remote -v`; pushAuth defaults to 'ok' for the same
    // reason — a present checkout with a fork remote would otherwise spawn
    // a real `git credential fill`/`ssh -T`; originSync defaults to
    // 'current' for the same reason — a present checkout with a working
    // repo would otherwise spawn a real `git rev-parse`/`git ls-remote`;
    // tree defaults to 'complete' for the same reason — a present checkout
    // would otherwise stat the real root's required directories and
    // spawn a real `git sparse-checkout list`; disk defaults to a fixed
    // above-floor reading so no status call statfs's the real home
    // filesystem; memory defaults to a fixed normal-pressure reading so no
    // status call reads the real host's memory telemetry; localLanes
    // defaults to an unsupported platform over a never-written config so no
    // status call reads the real local-lanes.json, host RAM or oMLX
    // endpoint — the endpoint leg is stubbed to a non-answering 'unknown'
    // verdict so a node advertising local caps never dials the real
    // loopback port either; a test exercising a lane or endpoint state
    // passes its own. fork stays
    // 'unknown' — the check could not complete — since ghAuth's 'ok'
    // default would otherwise let the real gh api probe run. phmPublished
    // defaults to null — the published-release read could not resolve one —
    // so no status call fetches the real registry.npmjs.org /latest
    // packument; a test exercising the published drift leg passes its own.
    const code = await cmdNodeContributor(['status', '--json'],
      { git: () => 'ok', gitIdentity: () => 'ok', gitSigning: () => 'ok', npm: () => 'ok', pnpm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}), checkout: async () => null, phmPublished: () => null, gitRepo: () => 'ok', tree: () => 'complete', upstreamRemote: () => 'ok', forkRemote: () => 'ok', pushAuth: () => 'ok', originSync: () => 'current', disk: () => 80_000_000_000, memory: () => ({ freePercent: 55, swapGb: 0, pressureLevel: 1 }), localLanes: { platform: 'linux', configPath: join(dir, 'absent-local-lanes.json'),
          endpoint: { fetch: (async () => new Response('nope', { status: 503 })) as unknown as typeof fetch } }, ...deps });
    return { code, out: JSON.parse(lines.at(-1)!) as Record<string, unknown> };
  } finally { vi.restoreAllMocks(); }
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'phm-contributor-status-'));
  home = join(dir, 'home');
  mkdirSync(home, { recursive: true });
  priorHome = process.env['ASHLR_HOME'];
  process.env['ASHLR_HOME'] = home;
});
afterEach(() => {
  if (priorHome === undefined) delete process.env['ASHLR_HOME']; else process.env['ASHLR_HOME'] = priorHome;
  rmSync(dir, { recursive: true, force: true });
});

describe('phm node contributor status reads the local registry', () => {
  it('answers localNodes:[] on a never-joined machine without creating the store', async () => {
    const { code, out } = await statusJson();
    expect(code).toBe(0);
    expect(out).toMatchObject({ verb: 'status', enrolled: false, broker: 'not-deployed', localNodes: [] });
    // The existsSync probe must not create nodes.json — every store
    // transaction writes the file back, so an unguarded read would leave a
    // registry on a machine that never joined.
    expect(existsSync(join(home, 'nodes', 'nodes.json'))).toBe(false);
  });

  it('names a joined node with owners, lanes minus the version cap, and session state', async () => {
    const session = new DriveNodes(new LocalNodesStore(nodesDir()))
      .join('mini-8gb', { owners: ['mason'], caps: ['build', 'gh', 'phm-3.30.42'] });
    expect(session).not.toBeNull();
    const { out } = await statusJson();
    // enrolled stays false: the local node is compute contributed through the
    // standalone registry, not a session with the public contributor broker.
    // A fresh join beats on the real clock, so the router's own freshness
    // rule reads it live and its empty scope holds no open jobs.
    expect(out).toMatchObject({ enrolled: false, localNodes: [{
      nodeId: 'mini-8gb', owners: ['mason'], lanes: ['build', 'gh'],
      session: session!.session, sessionLive: true, routingLive: true, openJobs: 0, running: 0,
      // The advertised phm-3.30.42 cap stays out of lanes but surfaces as
      // phmVersion, and against this checkout's running build it reads
      // 'behind' — the join-time drift phm.drift cannot see.
      phmVersion: '3.30.42', drift: 'behind',
    }] });
  });

  it('reports the admission truth a beat recorded: held capacity, slots bound, auth and open jobs', async () => {
    const nodes = new DriveNodes(new LocalNodesStore(nodesDir()));
    const session = nodes.join('mini-8gb',
      { owners: ['mason'], caps: ['build', 'gh'], slots: 2, auth: 'ok' });
    expect(session).not.toBeNull();
    // A measured hold zeroes the advertised bound; a gh-fenced job stays out
    // of the open count while a plain in-scope job counts — the same verdicts
    // beat and pull report.
    nodes.heartbeat(session!, { capacity: {
      hostId: 'mini-8gb', sampledAtMs: Date.now(), ramBytes: 8 * 1024 ** 3, slots: 0, held: 'memory-pressure',
    } });
    nodes.enqueue('plain-job', { owner: 'mason' });
    nodes.enqueue('gh-job', { owner: 'mason', requires: ['gh'] });
    const { out } = await statusJson();
    expect(out['localNodes']).toEqual([{
      nodeId: 'mini-8gb', owners: ['mason'], lanes: ['build', 'gh'],
      session: session!.session, sessionLive: true, routingLive: true,
      // slots is the effective bound the hold zeroed; slotsBound keeps the
      // durable --slots 2 the join advertised — the pair NodeView carries.
      openJobs: 2, running: 0, slots: 0, slotsBound: 2, auth: 'ok', held: 'memory-pressure',
      // Every record can be left, so the retire command rides the row too.
      leave: `phm node leave --node mini-8gb --session ${session!.session}`,
    }]);
  });

  it('reports the fenced complement beside openJobs: cap, auth and decline fences with the caps they need', async () => {
    const nodes = new DriveNodes(new LocalNodesStore(nodesDir()));
    // gh is advertised but gh auth was never reported ok, so a gh job fences
    // on auth alone; codex is a cap the node never advertised.
    const session = nodes.join('mini-8gb', { owners: ['mason'], caps: ['build', 'gh'] });
    expect(session).not.toBeNull();
    const beat = nodes.heartbeat(session!, {});
    nodes.enqueue('plain-job', { owner: 'mason' });
    nodes.enqueue('codex-job', { owner: 'mason', requires: ['codex'] });
    nodes.enqueue('gh-job', { owner: 'mason', requires: ['gh'] });
    nodes.enqueue('declined-job', { owner: 'mason' });
    // Claim then release declined-job unrun: the session's decline fences it
    // for this node while it stays routable for everyone else — the same
    // verdicts beat, pull and `phm node status` report.
    const claim = nodes.claim(beat!.leader!, session!, 'declined-job');
    expect(claim).not.toBeNull();
    expect(nodes.release(claim!, true)).toBe(true);
    const { out } = await statusJson();
    // openJobs counts only the unfenced plain job; fenced names the three
    // jobs this node cannot take — codex on caps, gh on auth (the cap is
    // advertised), declined-job on the session's own decline — and capsNeeded
    // is the union a --caps rejoin could advertise.
    expect(out['localNodes']).toEqual([expect.objectContaining({
      nodeId: 'mini-8gb', openJobs: 1, running: 0,
      fenced: { jobs: 3, caps: 1, auth: 1, declined: 1, capsNeeded: ['codex'] },
    })]);
  });

  it('omits fenced on a localNodes row when no job waits behind a fence', async () => {
    const nodes = new DriveNodes(new LocalNodesStore(nodesDir()));
    const session = nodes.join('mini-8gb', { owners: ['mason'], caps: ['build'] });
    expect(session).not.toBeNull();
    // An unfenced job and an empty queue both read fenced-absent: the
    // standalone registry always computes the count, so absence is a
    // verified empty, never an unmeasured zero.
    nodes.enqueue('plain-job', { owner: 'mason' });
    const { out } = await statusJson();
    expect(out['localNodes']).toEqual([expect.objectContaining({
      nodeId: 'mini-8gb', openJobs: 1,
    })]);
    expect((out['localNodes'] as Record<string, unknown>[])[0]).not.toHaveProperty('fenced');
  });

  it('projects the self-reported heartbeat usage a node last beat with, absent when never reported', async () => {
    const nodes = new DriveNodes(new LocalNodesStore(nodesDir()));
    const loaded = nodes.join('busy-box', { owners: ['mason'], caps: ['build'] });
    const quiet = nodes.join('idle-box', { owners: ['mason'], caps: ['build'] });
    expect(loaded).not.toBeNull();
    expect(quiet).not.toBeNull();
    // Only the busy node's heartbeat self-reports a load: the router seeds its
    // placement load with this permille beside the claim load, so status
    // carries it for the same "why does this node win less work" read
    // `phm node status` gives. The quiet node's join beat reported none, so
    // its row omits the field — unreported stays unknown, never a 0.
    nodes.heartbeat(loaded!, { usage: 700 });
    const { out } = await statusJson();
    const byId = new Map((out['localNodes'] as Record<string, unknown>[]).map(n => [n['nodeId'], n]));
    expect(byId.get('busy-box')).toEqual(expect.objectContaining({ usage: 700 }));
    expect(byId.get('idle-box')).not.toHaveProperty('usage');
  });

  it('counts a job whose claim the node still holds as running, apart from openJobs', async () => {
    const nodes = new DriveNodes(new LocalNodesStore(nodesDir()));
    const session = nodes.join('mini-8gb', { owners: ['mason'], caps: ['build'] });
    expect(session).not.toBeNull();
    const beat = nodes.heartbeat(session!, {});
    nodes.enqueue('held-job', { owner: 'mason' });
    nodes.enqueue('waiting-job', { owner: 'mason' });
    // One claim in flight under the live leader epoch; the second job still
    // waits — openJobs counts only routable unfenced work, so the claimed
    // job leaves that count while running names what the node holds.
    expect(nodes.claim(beat!.leader!, session!, 'held-job')).not.toBeNull();
    const { out } = await statusJson();
    expect(out['localNodes']).toEqual([expect.objectContaining({
      nodeId: 'mini-8gb', openJobs: 1, running: 1,
    })]);
  });

  it('lists an expired node as sessionLive:false rather than hiding it', async () => {
    // A join stamped at clock 0 expires 30 s later; the status read runs on the
    // real clock, so the record is present but its session is dead.
    const joined = new DriveNodes(new LocalNodesStore(nodesDir()), { now: () => 0 })
      .join('old-box', { owners: ['mason'], caps: ['build'] });
    expect(joined).not.toBeNull();
    const { out } = await statusJson();
    expect(out['localNodes']).toEqual([
      { nodeId: 'old-box', owners: ['mason'], lanes: ['build'], session: expect.any(Number),
        sessionLive: false, routingLive: false, openJobs: 0, running: 0,
        // The expired session names the profile-restoring rejoin — the same
        // keep-alive join hint `phm node status` prints for the dead record.
        recovery: 'phm node join --node old-box --owner mason --caps build --watch',
        // And the retire command that clears the dead record — leave matches
        // it without a liveness check.
        leave: `phm node leave --node old-box --session ${joined!.session}` },
    ]);
  });

  it('unions the fenced jobs\' needed caps into an expired node\'s rejoin recovery', async () => {
    // 'old-box' advertises build only; two queued jobs need caps it lacks, so
    // they fence on caps. The expired session's recovery rejoin must carry
    // those caps — the same union `phm node status`/`list` prints — so one
    // join --watch restores the session AND picks the fenced work up, rather
    // than leaving a second leave-then-rejoin for the caps alone.
    const nodes = new DriveNodes(new LocalNodesStore(nodesDir()), { now: () => 0 });
    nodes.join('old-box', { owners: ['mason'], caps: ['build'] });
    nodes.enqueue('codex-job', { owner: 'mason', requires: ['codex'] });
    nodes.enqueue('gemini-job', { owner: 'mason', requires: ['gemini'] });
    const { out } = await statusJson();
    expect(out['localNodes']).toEqual([expect.objectContaining({
      nodeId: 'old-box', sessionLive: false, routingLive: false,
      fenced: { jobs: 2, caps: 2, auth: 0, declined: 0, capsNeeded: ['codex', 'gemini'] },
      recovery: 'phm node join --node old-box --owner mason --caps build,codex,gemini --watch',
    })]);
  });

  it('keeps an expired bounded node\'s durable slots bound — never the stale measured zero — in text', async () => {
    // A join advertised --slots 2; a later capacity hold zeroed the effective
    // bound, then the session lapsed. The JSON keeps the measured pair
    // (slots 0, slotsBound 2, held) but the text clause must name the bound a
    // rejoin restores — slotsBound — the same rule `phm node status`'s
    // expired line follows (node-status-slots-bound.test.ts). Without it a
    // held-then-expired node reads "slots 0" as if zero were its configured
    // capacity — the honest-capacity lie the bound split exists to prevent.
    const realNow = Date.now();
    const nodes = new DriveNodes(new LocalNodesStore(nodesDir()), { now: () => realNow - 40_000 });
    const session = nodes.join('old-box', { owners: ['mason'], caps: ['build'], slots: 2 });
    expect(session).not.toBeNull();
    nodes.heartbeat(session!, { capacity: {
      hostId: 'old-box', sampledAtMs: realNow - 40_000, ramBytes: 8 * 1024 ** 3, slots: 0, held: 'memory-pressure',
    } });
    const { out } = await statusJson();
    expect(out['localNodes']).toEqual([expect.objectContaining({
      nodeId: 'old-box', sessionLive: false, routingLive: false,
      slots: 0, slotsBound: 2, held: 'memory-pressure',
      // The rejoin hint restores the advertised bound, never the measured 0.
      recovery: 'phm node join --node old-box --owner mason --caps build --slots 2 --watch',
    })]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      expect(await cmdNodeContributor(['status'], { git: () => 'ok', gitIdentity: () => 'ok', gitSigning: () => 'ok', npm: () => 'ok', pnpm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}), checkout: async () => null, phmPublished: () => null, gitRepo: () => 'ok', tree: () => 'complete', upstreamRemote: () => 'ok', forkRemote: () => 'ok', pushAuth: () => 'ok', originSync: () => 'current', disk: () => 80_000_000_000, memory: () => ({ freePercent: 55, swapGb: 0, pressureLevel: 1 }), localLanes: { platform: 'linux', configPath: join(dir, 'absent-local-lanes.json'),
          endpoint: { fetch: (async () => new Response('nope', { status: 503 })) as unknown as typeof fetch } } })).toBe(0);
    } finally { vi.restoreAllMocks(); }
    const body = lines.join('\n');
    // The expired session's durable bound is 2 — the measured hold's 0 is
    // stale state a rejoin does not restore, so "slots 0" must not appear.
    expect(body).toContain('slots 2');
    expect(body).not.toContain('slots 0');
  });

  it('names the beat --watch recovery for a session-live node whose heartbeat went stale', async () => {
    // renewClaim re-arms expiresAt without touching heartbeatAt, so a node kept
    // alive only by claim renewals stays session-live while the router's
    // freshness window closes — the same renew-only state `phm node status`
    // marks "live (heartbeat stale)" (node-status-heartbeat-stale.test.ts).
    // contributor status's localNodes must name the restoring beat, not the
    // expired-session rejoin a bare `join --watch` would print.
    const realNow = Date.now();
    let now = realNow - 320_000; // heartbeatAt lands past NODE_OFFLINE_MS
    const nodes = new DriveNodes(new LocalNodesStore(nodesDir()), { now: () => now });
    const session = nodes.join('mini-8gb', { owners: ['mason'], caps: ['build'] });
    expect(session).not.toBeNull();
    const beat = nodes.heartbeat(session!, {});
    nodes.enqueue('held-job', { owner: 'mason' });
    const claim = nodes.claim(beat!.leader!, session!, 'held-job');
    expect(claim).not.toBeNull();
    // Renew the claim every 25 s: session and claim stay live, heartbeatAt
    // stays at the join — past NODE_OFFLINE_MS the node stops routing new work.
    while (now < realNow - 20_000) {
      now += 25_000;
      expect(nodes.renewClaim(claim!)).not.toBeNull();
    }
    const { out } = await statusJson();
    expect(out['localNodes']).toEqual([expect.objectContaining({
      nodeId: 'mini-8gb', sessionLive: true, routingLive: false,
      recovery: `phm node beat --node mini-8gb --session ${session!.session} --watch`,
    })]);
    // Text mode renders the same verdict the status/list node line prints.
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      expect(await cmdNodeContributor(['status'], { git: () => 'ok', gitIdentity: () => 'ok', gitSigning: () => 'ok', npm: () => 'ok', pnpm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}), checkout: async () => null, phmPublished: () => null, gitRepo: () => 'ok', tree: () => 'complete', upstreamRemote: () => 'ok', forkRemote: () => 'ok', pushAuth: () => 'ok', originSync: () => 'current', disk: () => 80_000_000_000, memory: () => ({ freePercent: 55, swapGb: 0, pressureLevel: 1 }), localLanes: { platform: 'linux', configPath: join(dir, 'absent-local-lanes.json'),
        endpoint: { fetch: (async () => new Response('nope', { status: 503 })) as unknown as typeof fetch } } })).toBe(0);
    } finally { vi.restoreAllMocks(); }
    const body = lines.join('\n');
    expect(body).toContain('live (heartbeat stale)');
    expect(body).toContain(`run: phm node beat --node mini-8gb --session ${session!.session} --watch`);
  });

  it('carries --probe-auth on the stale-heartbeat beat recovery of a gh-advertising node', async () => {
    // The same renew-only stale-heartbeat state as the test above, but the
    // node advertises gh: a bare `beat --watch` refreshes the heartbeat yet
    // never re-checks the stored login verdict, so gh jobs would stay fenced
    // on a stale auth even after routing returns. Every other surface that
    // names this recovery — join's `next` keep-alive, status/list's
    // staleBeats, an empty pull and pull's `next` — already adds
    // --probe-auth; localNodes' recovery must spell the same command.
    const realNow = Date.now();
    let now = realNow - 320_000; // heartbeatAt lands past NODE_OFFLINE_MS
    const nodes = new DriveNodes(new LocalNodesStore(nodesDir()), { now: () => now });
    const session = nodes.join('mini-8gb', { owners: ['mason'], caps: ['build', 'gh'] });
    expect(session).not.toBeNull();
    const beat = nodes.heartbeat(session!, {});
    nodes.enqueue('held-job', { owner: 'mason' });
    const claim = nodes.claim(beat!.leader!, session!, 'held-job');
    expect(claim).not.toBeNull();
    while (now < realNow - 20_000) {
      now += 25_000;
      expect(nodes.renewClaim(claim!)).not.toBeNull();
    }
    const { out } = await statusJson();
    expect(out['localNodes']).toEqual([expect.objectContaining({
      nodeId: 'mini-8gb', sessionLive: true, routingLive: false,
      recovery: `phm node beat --node mini-8gb --session ${session!.session} --probe-auth --watch`,
    })]);
    // Text mode renders the same command the --json recovery field carries.
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      expect(await cmdNodeContributor(['status'], { git: () => 'ok', gitIdentity: () => 'ok', gitSigning: () => 'ok', npm: () => 'ok', pnpm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}), checkout: async () => null, phmPublished: () => null, gitRepo: () => 'ok', tree: () => 'complete', upstreamRemote: () => 'ok', forkRemote: () => 'ok', pushAuth: () => 'ok', originSync: () => 'current', disk: () => 80_000_000_000, memory: () => ({ freePercent: 55, swapGb: 0, pressureLevel: 1 }), localLanes: { platform: 'linux', configPath: join(dir, 'absent-local-lanes.json'),
          endpoint: { fetch: (async () => new Response('nope', { status: 503 })) as unknown as typeof fetch } } })).toBe(0);
    } finally { vi.restoreAllMocks(); }
    expect(lines.join('\n')).toContain(`run: phm node beat --node mini-8gb --session ${session!.session} --probe-auth --watch`);
  });

  it('answers localNodes:null when the store file is corrupt — unknown, never []', async () => {
    mkdirSync(nodesDir(), { recursive: true });
    writeFileSync(join(nodesDir(), 'nodes.json'), 'not a nodes state', { mode: 0o600 });
    const { out } = await statusJson();
    expect(out).toMatchObject({ enrolled: false, localNodes: null });
  });

  it('names the broken store as localNodesStore when nodes.json is damaged', async () => {
    // Build a real store so the directory passes privateDirectory's 0700
    // check, then damage the state file — the read fails integrity, not
    // permissions, so the reason is 'corrupt' and not the pool witness's
    // silent null or the unsafe-directory verdict.
    new DriveNodes(new LocalNodesStore(nodesDir()))
      .join('mini-8gb', { owners: ['mason'], caps: ['build'] });
    writeFileSync(join(nodesDir(), 'nodes.json'), 'not a nodes state', { mode: 0o600 });
    const { out } = await statusJson();
    expect(out).toMatchObject({ enrolled: false, localNodes: null, localNodesStore: 'corrupt' });
    // The pool field stays absent — this is a standalone machine whose store
    // failed, the one null localNodesStore exists to disambiguate.
    expect(out).not.toHaveProperty('nodePool');
  });

  it('keeps localNodesStore absent on a healthy store and on a pool Mac', async () => {
    // A readable store — joined or never-joined — reports its nodes and no
    // store verdict; the field's presence is always a real broken registry.
    const joined = await statusJson();
    expect(joined.out['localNodes']).toEqual([]);
    expect(joined.out).not.toHaveProperty('localNodesStore');
    mkdirSync(join(home, 'node-pool'), { recursive: true });
    writeFileSync(join(home, 'node-pool', 'config.json'), '{}');
    const pooled = await statusJson();
    expect(pooled.out).toMatchObject({ localNodes: null, nodePool: true });
    expect(pooled.out).not.toHaveProperty('localNodesStore');
  });

  it('prints the broken-store clause and repair in text mode', async () => {
    new DriveNodes(new LocalNodesStore(nodesDir()))
      .join('mini-8gb', { owners: ['mason'], caps: ['build'] });
    writeFileSync(join(nodesDir(), 'nodes.json'), 'not a nodes state', { mode: 0o600 });
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      expect(await cmdNodeContributor(['status'], { gitIdentity: () => 'ok', npm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}), checkout: async () => null, phmPublished: () => null })).toBe(0);
    } finally { vi.restoreAllMocks(); }
    const body = lines.join('\n');
    // The clause names the damaged store and the repair the fleet verbs print,
    // where the silent null previously read as "no nodes" with no signal the
    // compute path is down.
    expect(body).toContain('local node registry could not be read (nodes.json is damaged)');
    expect(body).toContain('move it aside and rejoin');
  });

  it('names the real $ASHLR_HOME store path in the broken-store repair, not ~/.ashlr', async () => {
    new DriveNodes(new LocalNodesStore(nodesDir()))
      .join('mini-8gb', { owners: ['mason'], caps: ['build'] });
    writeFileSync(join(nodesDir(), 'nodes.json'), 'not a nodes state', { mode: 0o600 });
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      expect(await cmdNodeContributor(['status'], { gitIdentity: () => 'ok', npm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}), checkout: async () => null, phmPublished: () => null })).toBe(0);
    } finally { vi.restoreAllMocks(); }
    const body = lines.join('\n');
    // docs/add-a-computer.md's scratch-home exercise sets ASHLR_HOME, so the
    // repair must name that store — the default ~/.ashlr spelling would send
    // the contributor to inspect a different (or absent) registry. The fleet
    // verbs' store failures already print the home-contracted path; this
    // clause now spells it the same way.
    expect(body).toContain(`inspect ${join(home, 'nodes', 'nodes.json')}`);
    expect(body).not.toContain('~/.ashlr/nodes');
  });

  it('answers localNodes:null on a pool-configured Mac even with a joined node', async () => {
    new DriveNodes(new LocalNodesStore(nodesDir()))
      .join('mini-8gb', { owners: ['mason'], caps: ['build'] });
    // A pool Mac's nodes live on the primary's witness; this store is not
    // their authority, so reporting its rows would name the wrong machine.
    mkdirSync(join(home, 'node-pool'), { recursive: true });
    writeFileSync(join(home, 'node-pool', 'config.json'), '{}');
    const { out } = await statusJson();
    expect(out).toMatchObject({ localNodes: null });
    // nodePool disambiguates that null: the pool config is a known state —
    // this machine's compute path is the pool, not this store — where a
    // corrupt store's null stays the unknown it always was.
    expect(out).toMatchObject({ nodePool: true });
  });

  it('keeps nodePool absent on a machine with no pool config', async () => {
    const { out } = await statusJson();
    // existsSync is definitive for "no pool", so the field's absence is a
    // verified negative — localNodes' [] already proves the read ran.
    expect(out).toMatchObject({ localNodes: [] });
    expect(out).not.toHaveProperty('nodePool');
  });

  it('names the pool compute path and drops the refused --watch pointer in text mode', async () => {
    mkdirSync(join(home, 'node-pool'), { recursive: true });
    writeFileSync(join(home, 'node-pool', 'config.json'), '{}');
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      expect(await cmdNodeContributor(['status'], { gitIdentity: () => 'ok', npm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}), checkout: async () => null, phmPublished: () => null })).toBe(0);
    } finally { vi.restoreAllMocks(); }
    const body = lines.join('\n');
    // The clause explains why localNodes stays silent; the footer swaps the
    // standalone keep-alive offer — which join --watch refuses on a pool
    // Mac — for the pool verbs the refusal itself names.
    expect(body).toContain('configured into the team node pool');
    expect(body).toContain('phm node worker --runner');
    expect(body).not.toContain('`phm node join --owner <scope> --watch` joins it as a node');
  });

  it('keeps the standalone compute pointer and no pool clause without a pool config', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      expect(await cmdNodeContributor(['status'], { gitIdentity: () => 'ok', npm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}), checkout: async () => null, phmPublished: () => null })).toBe(0);
    } finally { vi.restoreAllMocks(); }
    const body = lines.join('\n');
    expect(body).not.toContain('configured into the team node pool');
    expect(body).toContain('`phm node join --owner <scope> --watch` joins it as a node');
  });

  it('names an advertised agent-CLI cap with no binary as unverifiedCaps', async () => {
    new DriveNodes(new LocalNodesStore(nodesDir()))
      .join('mini-8gb', { owners: ['mason'], caps: ['build', 'aider'] });
    // executable:false fails every allowlisted-path probe, so the advertised
    // aider lane has no binary behind it — the same verdict node status
    // prints as unverified-caps= and phm nodes as "unverified caps".
    const { out } = await statusJson({ cliBinaryDeps: { executable: () => false } });
    expect(out['localNodes']).toEqual([expect.objectContaining({
      nodeId: 'mini-8gb', lanes: ['aider', 'build'], unverifiedCaps: ['aider'],
    })]);
  });

  it('omits unverifiedCaps when every advertised agent-CLI cap resolves', async () => {
    new DriveNodes(new LocalNodesStore(nodesDir()))
      .join('mini-8gb', { owners: ['mason'], caps: ['build', 'aider'] });
    const { out } = await statusJson({ cliBinaryDeps: { executable: () => true } });
    const node = (out['localNodes'] as Record<string, unknown>[])[0]!;
    expect(node).not.toHaveProperty('unverifiedCaps');
  });

  it('leaves dep-injected localNodes rows untouched — the seam owns the answer', async () => {
    // deps.localNodes replaces the whole registry read, so the binary probe
    // never runs on its rows: a lane the real check would flag stays bare
    // rather than being annotated behind the seam's back.
    const { out } = await statusJson({
      localNodes: async () => [{
        nodeId: 'stub', owners: ['mason'], lanes: ['aider'], session: 1,
        sessionLive: true, routingLive: true, openJobs: 0, running: 0,
      }],
      cliBinaryDeps: { executable: () => false },
    });
    const node = (out['localNodes'] as Record<string, unknown>[])[0]!;
    expect(node).not.toHaveProperty('unverifiedCaps');
  });

  it('prints the unverified-caps clause in text mode', async () => {
    new DriveNodes(new LocalNodesStore(nodesDir()))
      .join('mini-8gb', { owners: ['mason'], caps: ['build', 'aider'] });
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      expect(await cmdNodeContributor(['status'], { cliBinaryDeps: { executable: () => false }, gitIdentity: () => 'ok', npm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}), checkout: async () => null, phmPublished: () => null })).toBe(0);
    } finally { vi.restoreAllMocks(); }
    expect(lines.join('\n')).toContain('unverified-caps=aider');
  });

  it('carries capSuggestions on a localNodes row whose advertised caps near-miss known lanes', async () => {
    // The join reply's capSuggestions warning is a one-shot field and caps
    // are frozen at join — without the projection field a `--caps claudee`
    // node reads ready here forever while jobs requiring 'claude' never
    // route to it. The check is the same pure vocabulary match (no probe),
    // derived from the advertised names alone, so live and expired records
    // mark alike.
    new DriveNodes(new LocalNodesStore(nodesDir()))
      .join('mini-8gb', { owners: ['mason'], caps: ['build', 'claudee', 'gkemini'] });
    const { out } = await statusJson({ cliBinaryDeps: { executable: () => true } });
    expect(out['localNodes']).toEqual([expect.objectContaining({
      nodeId: 'mini-8gb', lanes: ['build', 'claudee', 'gkemini'],
      capSuggestions: { claudee: 'claude', gkemini: 'gemini' },
    })]);
  });

  it('omits capSuggestions when every advertised cap is a known spelling or a custom name', async () => {
    new DriveNodes(new LocalNodesStore(nodesDir()))
      .join('mini-8gb', { owners: ['mason'], caps: ['build', 'codex', 'custom-lane'] });
    const { out } = await statusJson({ cliBinaryDeps: { executable: () => true } });
    const node = (out['localNodes'] as Record<string, unknown>[])[0]!;
    expect(node).not.toHaveProperty('capSuggestions');
  });

  it('prints the cap-suggest clause in text mode', async () => {
    new DriveNodes(new LocalNodesStore(nodesDir()))
      .join('mini-8gb', { owners: ['mason'], caps: ['build', 'claudee', 'gkemini'] });
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      expect(await cmdNodeContributor(['status'], { cliBinaryDeps: { executable: () => true }, gitIdentity: () => 'ok', npm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}), checkout: async () => null, phmPublished: () => null })).toBe(0);
    } finally { vi.restoreAllMocks(); }
    expect(lines.join('\n')).toContain('cap-suggest=claudee->claude,gkemini->gemini');
  });

  it('marks localNodes lanes whose provider sign-in reads signed-out', async () => {
    new DriveNodes(new LocalNodesStore(nodesDir()))
      .join('mini-8gb', { owners: ['mason'], caps: ['build', 'codex', 'pack:codex-file', 'claude'] });
    const { out } = await statusJson({
      // Every binary resolves so unverifiedCaps stays out of the row — only
      // the sign-in verdict decides which advertised provider lanes mark.
      cliBinaryDeps: { executable: () => true },
      providerSignIn: () => ({ codex: 'signed-out', claude: 'ok' }),
    });
    // codex and its provider pack cap ride the dead sign-in; the claude lane
    // reads 'ok' and build names no provider, so neither marks.
    expect(out['localNodes']).toEqual([expect.objectContaining({
      nodeId: 'mini-8gb', signedOutLanes: ['codex', 'pack:codex-file'],
    })]);
  });

  it('keeps signedOutLanes absent while every provider sign-in serves or is unproven', async () => {
    new DriveNodes(new LocalNodesStore(nodesDir()))
      .join('mini-8gb', { owners: ['mason'], caps: ['build', 'codex'] });
    // 'unknown' is a check that could not complete and 'absent' is the
    // missing-binary case unverifiedCaps names — neither is the CLI's own
    // refusal, so no lane marks.
    for (const verdict of ['unknown', 'absent', 'ok'] as const) {
      const { out } = await statusJson({
        cliBinaryDeps: { executable: () => true },
        providerSignIn: () => ({ codex: verdict }),
      });
      const node = (out['localNodes'] as Record<string, unknown>[])[0]!;
      expect(node).not.toHaveProperty('signedOutLanes');
    }
  });

  it('prints the signed-out lanes clause in text mode beside the login fix', async () => {
    new DriveNodes(new LocalNodesStore(nodesDir()))
      .join('mini-8gb', { owners: ['mason'], caps: ['build', 'codex', 'pack:codex-file'] });
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      expect(await cmdNodeContributor(['status'], { cliBinaryDeps: { executable: () => true }, gitIdentity: () => 'ok', npm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({ codex: 'signed-out' }), checkout: async () => null, phmPublished: () => null })).toBe(0);
    } finally { vi.restoreAllMocks(); }
    const body = lines.join('\n');
    // The node row names which advertised lanes the dead sign-in strands;
    // the providerSignIn clause still carries the `codex login` fix itself.
    expect(body).toContain('signed-out lanes codex,pack:codex-file');
    expect(body).toContain('codex login');
  });

  it('names the local-registry nodes in text mode', async () => {
    new DriveNodes(new LocalNodesStore(nodesDir()))
      .join('mini-8gb', { owners: ['mason'], caps: ['build'] });
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      expect(await cmdNodeContributor(['status'], { gitIdentity: () => 'ok', npm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}), checkout: async () => null, phmPublished: () => null })).toBe(0);
    } finally { vi.restoreAllMocks(); }
    const body = lines.join('\n');
    expect(body).toContain('enrolled:false');
    expect(body).toContain('mini-8gb');
    expect(body).toContain('owner mason');
    expect(body).toContain('session');
    expect(body).toContain('live');
  });

  it('reports each local node\'s advertised build and its drift against the running phm', async () => {
    // The join-time phm-<version> cap is frozen on the record and beats never
    // re-stamp it, so a node that joined under another build keeps claiming
    // it after this install moved on — phm.drift compares running-vs-checkout
    // and cannot see that. contributorNodeDrift reads each advertised cap
    // against the same running version the phm verdict reports (here pinned
    // to 2.0.0 through the phmVersion seam) and marks only a confirmed
    // different build.
    const nodes = new DriveNodes(new LocalNodesStore(nodesDir()));
    nodes.join('old-box', { owners: ['mason'], caps: ['build', 'phm-1.0.0'] });
    nodes.join('new-box', { owners: ['mason'], caps: ['build', 'phm-3.0.0'] });
    nodes.join('same-box', { owners: ['mason'], caps: ['build', 'phm-2.0.0'] });
    nodes.join('legacy-box', { owners: ['mason'], caps: ['build'] });
    const { out } = await statusJson({ phmVersion: () => '2.0.0' });
    const byId = Object.fromEntries(
      (out['localNodes'] as Record<string, unknown>[]).map(n => [n['nodeId'] as string, n]));
    expect(byId['old-box']).toMatchObject({ phmVersion: '1.0.0', drift: 'behind' });
    expect(byId['new-box']).toMatchObject({ phmVersion: '3.0.0', drift: 'ahead' });
    // A matching build is not confirmed drift — the drift field stays absent
    // rather than printing a no-op verdict, while phmVersion still names the
    // advertised build.
    expect(byId['same-box']).toMatchObject({ phmVersion: '2.0.0' });
    expect(byId['same-box']).not.toHaveProperty('drift');
    // No version cap means the node predates version reporting — absence of
    // data, not a confirmed different build, so neither field marks it.
    expect(byId['legacy-box']).not.toHaveProperty('drift');
    expect(byId['legacy-box']).not.toHaveProperty('phmVersion');
  });

  it('prints the per-node phm drift clause and the self-update pointer in text mode', async () => {
    const nodes = new DriveNodes(new LocalNodesStore(nodesDir()));
    nodes.join('old-box', { owners: ['mason'], caps: ['build', 'phm-1.0.0'] });
    nodes.join('new-box', { owners: ['mason'], caps: ['build', 'phm-3.0.0'] });
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      expect(await cmdNodeContributor(['status'], { phmVersion: () => '2.0.0', gitIdentity: () => 'ok', npm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}), checkout: async () => null, phmPublished: () => null })).toBe(0);
    } finally { vi.restoreAllMocks(); }
    const body = lines.join('\n');
    // Each drifted node names its advertised build and verdict; only the
    // behind node is self-update's rejoin case, so the footer fires on it —
    // 'ahead' is newer, not stale — under the shared owner scope.
    expect(body).toContain('phm 1.0.0 behind');
    expect(body).toContain('phm 3.0.0 ahead');
    expect(body).toContain('phm node self-update --owner mason');
  });

  it('reports installedClis — the community CLIs --caps could advertise — on status', async () => {
    const { code, out } = await statusJson({ installedClis: () => ['cursor', 'devin'] });
    expect(code).toBe(0);
    // The dep seam owns the answer: the field is the injected list verbatim,
    // a read-only preview of what a mutating `phm node join` would name.
    expect(out).toMatchObject({ verb: 'status', installedClis: ['cursor', 'devin'] });
  });

  it('reports capsHint — the --caps value keeping auto-detected lanes plus the installed CLIs — on a never-joined machine', async () => {
    // localNodes reads [] (hermetic HOME, no nodes.json), so the keep-set is
    // what a bare join auto-detects: the ghAuth 'ok' default contributes 'gh'
    // and providerSignIn's empty map contributes no provider lanes — the
    // same union the join reply's capsHint prints, under the same field name.
    const { code, out } = await statusJson({
      installedClis: () => ['cursor', 'devin'],
      providerSignIn: () => ({ codex: 'ok', claude: 'signed-out' }),
    });
    expect(code).toBe(0);
    // 'codex' is the only 'ok' provider; 'claude' reads signed-out and 'gh'
    // rides the ghAuth 'ok' default — sorted union, CLIs included.
    expect(out['capsHint']).toBe('codex,cursor,devin,gh');
  });

  it('keeps a joined node\'s advertised lanes — plan caps excluded — in capsHint', async () => {
    new DriveNodes(new LocalNodesStore(nodesDir()))
      .join('mini-8gb', { owners: ['mason'], caps: ['build', 'gh', 'omlx', 'pack:codex-file', 'phm-3.30.42'] });
    const { out } = await statusJson({ installedClis: () => ['cursor'] });
    // 'omlx' is plan-owned (join re-derives it from local-lanes.json) and
    // 'phm-3.30.42' is the version marker lanes already filters — the hint
    // carries exactly the operator-chosen caps plus the installed CLI.
    expect(out['capsHint']).toBe('build,cursor,gh,pack:codex-file');
  });

  it('omits capsHint when the registry cannot be reported — the keep-set stays unknown', async () => {
    const { out } = await statusJson({
      installedClis: () => ['cursor'],
      localNodes: async () => null,
    });
    expect(out).not.toHaveProperty('capsHint');
  });

  it('reports autoCapsHint beside an absent capsHint when the registry cannot be reported — the auto-detect keep-set never depended on it', async () => {
    // localNodes null leaves capsHint absent (the joined-node keep-set is
    // unknown), but the lanes a bare join auto-detects — providerSignIn 'ok'
    // providers plus 'gh' on an 'ok' ghAuth — do not read the registry, so
    // autoCapsHint still names them unioned with the installed CLIs for the
    // --caps fallback.
    const { code, out } = await statusJson({
      installedClis: () => ['cursor', 'devin'],
      localNodes: async () => null,
      providerSignIn: () => ({ codex: 'ok', claude: 'signed-out' }),
    });
    expect(code).toBe(0);
    expect(out).not.toHaveProperty('capsHint');
    expect(out['autoCapsHint']).toBe('codex,cursor,devin,gh');
  });

  it('omits autoCapsHint when capsHint resolves or no community CLI is installed', async () => {
    // A reportable registry resolves capsHint, so the auto-detect fallback
    // never emits beside it; an empty installedClis leaves nothing to
    // advertise under either hint.
    const reported = await statusJson({ installedClis: () => ['cursor'] });
    expect(reported.out).toHaveProperty('capsHint');
    expect(reported.out).not.toHaveProperty('autoCapsHint');
    const none = await statusJson({ installedClis: () => [], localNodes: async () => null });
    expect(none.out).not.toHaveProperty('capsHint');
    expect(none.out).not.toHaveProperty('autoCapsHint');
  });

  it('omits capsHint when no community CLI is installed — there is nothing to add', async () => {
    const { out } = await statusJson({ installedClis: () => [] });
    expect(out).not.toHaveProperty('capsHint');
  });

  describe('contributorCapsHint', () => {
    const node = (lanes: string[]) => ({
      nodeId: 'n', owners: ['mason'], lanes, session: 1,
      sessionLive: true, routingLive: true, openJobs: 0, running: 0,
    });

    it('unions every joined node\'s lanes minus plan caps, deduped and sorted, with the installed CLIs', () => {
      expect(contributorCapsHint(
        [node(['build', 'gh', 'omlx-work']), node(['gh', 'aider', 'omlx'])],
        { codex: 'ok' }, 'ok', ['cursor', 'aider'],
      )).toBe('aider,build,cursor,gh');
    });

    it('auto-detects the bare-join lanes only when the registry proves no joined node', () => {
      // providerSignIn 'ok' providers and an 'ok' gh verdict are exactly the
      // lanes joinSignInLanes would advertise — 'signed-out'/'unknown'/
      // 'absent' contribute nothing, matching the join's own filter.
      expect(contributorCapsHint([], { codex: 'ok', claude: 'signed-out' }, 'ok', ['devin']))
        .toBe('codex,devin,gh');
      expect(contributorCapsHint([], { codex: 'unknown', claude: 'absent' }, 'missing', ['devin']))
        .toBe('devin');
    });

    it('answers undefined for an unreportable registry or an empty installed-CLI list', () => {
      expect(contributorCapsHint(null, { codex: 'ok' }, 'ok', ['devin'])).toBeUndefined();
      expect(contributorCapsHint([], { codex: 'ok' }, 'ok', [])).toBeUndefined();
      expect(contributorCapsHint([node(['build'])], undefined, undefined, ['devin'])).toBe('build,devin');
    });
  });

  describe('contributorAutoCapsHint', () => {
    it('unions the auto-detected lanes — ok providers plus ok gh — with the installed CLIs, deduped and sorted', () => {
      // The same keep-set contributorCapsHint uses for a verified never-joined
      // machine, but reachable when the registry cannot be reported: 'ok'
      // providers and an 'ok' gh verdict only — 'signed-out'/'unknown'/
      // 'absent' contribute nothing.
      expect(contributorAutoCapsHint({ codex: 'ok', claude: 'signed-out' }, 'ok', ['cursor', 'devin']))
        .toBe('codex,cursor,devin,gh');
      expect(contributorAutoCapsHint({ codex: 'unknown', claude: 'absent' }, 'missing', ['devin']))
        .toBe('devin');
    });

    it('answers undefined only for an empty installed-CLI list — the registry never gates it', () => {
      expect(contributorAutoCapsHint({ codex: 'ok' }, 'ok', [])).toBeUndefined();
      expect(contributorAutoCapsHint(undefined, undefined, ['aider'])).toBe('aider');
    });
  });

  it('defaults installedClis to the installedAgentClis probe over cliBinaryDeps', async () => {
    // executable:false fails every allowlisted-path presence check, so the
    // community-CLI probe finds nothing — a positive "none installed", not
    // an unknown.
    const { out } = await statusJson({ cliBinaryDeps: { executable: () => false } });
    expect(out['installedClis']).toEqual([]);
  });

  it('prints the installed-CLI clause in text mode only when the list is non-empty', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      expect(await cmdNodeContributor(['status'], { installedClis: () => ['aider', 'cursor'], gitIdentity: () => 'ok', npm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}), checkout: async () => null, phmPublished: () => null })).toBe(0);
    } finally { vi.restoreAllMocks(); }
    const body = lines.join('\n');
    expect(body).toContain('aider, cursor');
    expect(body).toContain('--caps');
    expect(body).toContain('not signed in');
    // The clause spells the full --caps value — the join reply's capsHint
    // union of auto-detected lanes and installed CLIs — so a paste cannot
    // silently drop a lane the way naming only the CLIs would. With no
    // joined node the keep-set is what a bare join auto-detects: ghAuth's
    // 'ok' default contributes 'gh', the empty providerSignIn map none.
    expect(body).toContain('join with `--caps aider,cursor,gh`');
    expect(body).toContain('replaces auto-detection');
  });

  it('prints the re-join capsHint — the joined node\'s lanes plus the CLIs — in text mode', async () => {
    new DriveNodes(new LocalNodesStore(nodesDir()))
      .join('mini-8gb', { owners: ['mason'], caps: ['build', 'gh'] });
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      expect(await cmdNodeContributor(['status'], { installedClis: () => ['aider'], gitIdentity: () => 'ok', npm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}), checkout: async () => null, phmPublished: () => null })).toBe(0);
    } finally { vi.restoreAllMocks(); }
    const body = lines.join('\n');
    // The keep-set is the node's advertised lanes, so the suggested --caps
    // carries build,gh plus the installed CLI — 're-join', not 'join', and
    // the whole-set warning names what --caps replaces.
    expect(body).toContain('re-join with `--caps aider,build,gh`');
    expect(body).toContain('replaces the whole set');
  });

  it('prints the auto-detect --caps fallback in text mode when the registry cannot be reported', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      // localNodes null leaves capsHint absent, but the auto-detected lanes —
      // codex 'ok' plus gh's 'ok' default — never read the registry, so the
      // clause's --caps fallback still names them unioned with the CLIs
      // rather than dropping them the way naming only the CLIs would.
      expect(await cmdNodeContributor(['status'], { installedClis: () => ['cursor'], localNodes: async () => null, gitIdentity: () => 'ok', npm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({ codex: 'ok' }), checkout: async () => null, phmPublished: () => null })).toBe(0);
    } finally { vi.restoreAllMocks(); }
    const body = lines.join('\n');
    expect(body).toContain('re-join with `--caps codex,cursor,gh` plus any lanes to keep');
    expect(body).toContain('keeps the lanes a bare join auto-detects');
  });

  it('stays silent on installed CLIs in text mode when none are installed', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      expect(await cmdNodeContributor(['status'], { installedClis: () => [], gitIdentity: () => 'ok', npm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}), checkout: async () => null, phmPublished: () => null })).toBe(0);
    } finally { vi.restoreAllMocks(); }
    expect(lines.join('\n')).not.toContain('could advertise');
  });

  it('prints one readiness clause per line in text mode', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      expect(await cmdNodeContributor(['status'], { gitIdentity: () => 'missing', npm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}), checkout: async () => null, phmPublished: () => null })).toBe(0);
    } finally { vi.restoreAllMocks(); }
    const out = lines.join('\n');
    // The report is a scannable list, not one paragraph: the enrollment
    // sentence closes its own line, a verdict clause stands alone, nextStep
    // leads with 'Next:' on its own line, and each pointer of the
    // works-today footer gets a line of its own — the plan's layout.
    expect(out).toContain('(enrolled:false).\n');
    expect(out).toContain('\nGit has no author identity configured');
    expect(out).toContain('\nNext: Set the git author identity once');
    expect(out).toContain('\nContribute code via a fork pull request');
    expect(out).toContain('\nPickable work: `phm fleet supply --contributor --json`');
    expect(out).toContain('\nMachine readiness: `phm node contributor status --json`');
    expect(out.trimEnd().endsWith('The full plan: phm node contributor --json')).toBe(true);
    expect(out.split('\n').filter(l => l.trim().length > 0).length).toBeGreaterThan(8);
  });

  it('prints the leave answer one sentence per line in text mode', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      expect(await cmdNodeContributor(['leave'], {})).toBe(0);
    } finally { vi.restoreAllMocks(); }
    const out = lines.join('\n');
    expect(out).toContain('Nothing to revoke: no contributor session exists and the public broker is not deployed.\n');
    expect(out).toContain('\nPickable work:');
    expect(out.trimEnd().endsWith('The full plan: phm node contributor --json')).toBe(true);
  });

  it('does not run the installed-CLI probe on join or leave', async () => {
    // installedClis is a status-only read: the public-session verbs never
    // touch this machine's CLI presence, so a throwing seam would surface if
    // either verb reached for it.
    const boom = () => { throw new Error('installedClis must not run on join/leave'); };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await cmdNodeContributor(['join', '--json'], { installedClis: boom })).toBe(1);
      expect(await cmdNodeContributor(['leave', '--json'], { installedClis: boom })).toBe(0);
    } finally { vi.restoreAllMocks(); }
  });

  it('marks the read-only contributor reports readOnly and leaves mutations unmarked', async () => {
    // status and the bare plan only read this machine's probes, registry and
    // checkout — they enroll, join or write nothing — so their --json replies
    // carry readOnly like the sibling node-fleet reports. leave shares status's
    // envelope but revokes the session, so the marker is status/plan-only.
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    const deps: ContributorDeps = { localNodes: async () => [], ghAuth: () => 'ok', ghScopes: () => 'unknown',
      fork: () => 'unknown', providerSignIn: () => ({}), npmRegistry: () => 'ok',
      githubGit: () => 'ok', githubApi: () => 'ok',
      // Without this seam status probes the real checkout's dependencies, which
      // can outlast the 5s budget under load; the timed-out run then logs into
      // the next test's console spy (its real root replaced '/work/phantom').
      checkout: async () => ({ present: false, root: null, deps: 'missing' as const }) };
    try {
      expect(await cmdNodeContributor(['status', '--json'], deps)).toBe(0);
      expect(JSON.parse(lines.at(-1)!)).toMatchObject({ verb: 'status', readOnly: true });
      lines.length = 0;
      expect(await cmdNodeContributor(['leave', '--json'], deps)).toBe(0);
      const left = JSON.parse(lines.at(-1)!);
      expect(left.verb).toBe('leave');
      expect(left.readOnly).toBeUndefined();
    } finally { vi.restoreAllMocks(); }
  });

  it('reports runtime — this machine\'s Node.js floor verdict — on status --json', async () => {
    // The dep seam owns the spelling; supported is nodeRuntimeSupported's
    // verdict on it — the engines floor package.json declares and `phm node
    // join` refuses below, so an all-green status on an older runtime would
    // still dead-end at the first mutating step. The floor boundary itself
    // passes; one minor under and a prerelease spelling do not.
    for (const [version, supported] of [
      ['v22.15.0', true], ['v24.1.0', true], ['v22.14.0', false], ['v20.11.0', false],
      ['v23.0.0-pre', false],
    ] as const) {
      const { code, out } = await statusJson({ nodeVersion: () => version });
      expect(code).toBe(0);
      expect(out).toMatchObject({ verb: 'status', runtime: { version, supported } });
    }
  });

  it('defaults runtime to the real process.version — always known, never unknown', async () => {
    // No probe can fail: process.version is the running runtime, so the
    // field is always present on status with a definitive verdict — unlike
    // git/ghAuth there is no 'unknown' state to degrade to.
    const { out } = await statusJson();
    expect(out['runtime']).toEqual({ version: process.version, supported: expect.any(Boolean) });
  });

  it('prints the runtime clause per verdict in text mode', async () => {
    const run = async (version: string) => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
      try {
        expect(await cmdNodeContributor(['status'], {
          nodeVersion: () => version, gitIdentity: () => 'ok', npm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}),
          checkout: async () => null, phmPublished: () => null,
        })).toBe(0);
      } finally { vi.restoreAllMocks(); }
      return lines.join('\n');
    };
    const ok = await run('v22.15.0');
    expect(ok).toContain('Node.js v22.15.0 meets the stable Node.js 22.15.0+ floor');
    const old = await run('v20.11.0');
    expect(old).toContain('Node.js v20.11.0 is not a supported runtime');
    expect(old).toContain('stable Node.js 22.15.0 or newer');
    expect(old).toContain('phm node join');
  });

  it('does not read the runtime on join or leave', async () => {
    // runtime is a status-only read: the public-session verbs never consult
    // it, so a throwing seam would surface if either reached.
    const boom = () => { throw new Error('nodeVersion must not run on join/leave'); };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await cmdNodeContributor(['join', '--json'], { nodeVersion: boom })).toBe(1);
      expect(await cmdNodeContributor(['leave', '--json'], { nodeVersion: boom })).toBe(0);
    } finally { vi.restoreAllMocks(); }
  });

  it('reports git — this machine\'s git verdict — on status --json', async () => {
    // The dep seam owns the answer verbatim: the same ok/missing/unknown
    // vocabulary ghAuth reports, so a script reads one verdict shape across
    // both tool checks — git is the one every contribution path needs first.
    for (const git of ['ok', 'missing', 'unknown'] as const) {
      const { code, out } = await statusJson({ git: () => git });
      expect(code).toBe(0);
      expect(out).toMatchObject({ verb: 'status', git });
    }
  });

  it('prints the git clause per verdict in text mode', async () => {
    const run = async (git: 'ok' | 'missing' | 'unknown') => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
      try {
        expect(await cmdNodeContributor(['status'], { git: () => git, gitIdentity: () => 'ok', npm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}), checkout: async () => null, phmPublished: () => null })).toBe(0);
      } finally { vi.restoreAllMocks(); }
      return lines.join('\n');
    };
    expect(await run('ok')).toContain('Git is installed');
    const missing = await run('missing');
    expect(missing).toContain('Git is not installed');
    expect(missing).toContain('git clone');
    const unknown = await run('unknown');
    expect(unknown).toContain('Git could not be checked');
    expect(unknown).toContain('git clone');
  });

  it('does not run the git probe on join or leave', async () => {
    // git is a status-only read: the public-session verbs never spawn
    // `git --version`, so a throwing seam would surface if either reached.
    const boom = () => { throw new Error('git must not run on join/leave'); };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await cmdNodeContributor(['join', '--json'], { git: boom })).toBe(1);
      expect(await cmdNodeContributor(['leave', '--json'], { git: boom })).toBe(0);
    } finally { vi.restoreAllMocks(); }
  });

  it('reports gitVersion — the git --version release and its git-switch floor — on status --json', async () => {
    // The object-form git seam carries the version read the real probe also
    // returns: a release at or above the documented 2.23 floor reads
    // supportsSwitch:true, below it false — the `git checkout -b` fallback
    // the doc names, informational and never a blocker.
    const { code, out } = await statusJson({ git: () => ({ verdict: 'ok', version: { version: '2.39.3', supportsSwitch: true } }) });
    expect(code).toBe(0);
    expect(out).toMatchObject({ verb: 'status', git: 'ok', gitVersion: { version: '2.39.3', supportsSwitch: true } });
  });

  it('leaves gitVersion unreported on a bare verdict stub, a null version or a non-ok git', async () => {
    // A bare verdict string reports presence only — the same absent-on-
    // unparsed rule a `git --version` output the parser rejects follows —
    // and every non-'ok' git state means no version could be read, so the
    // field stays absent rather than claiming a check that never ran.
    const bare = await statusJson({ git: () => 'ok' });
    expect(bare.out['git']).toBe('ok');
    expect(bare.out['gitVersion']).toBeUndefined();
    const nullVersion = await statusJson({ git: () => ({ verdict: 'ok', version: null }) });
    expect(nullVersion.out['gitVersion']).toBeUndefined();
    const missing = await statusJson({ git: () => ({ verdict: 'missing', version: null }) });
    expect(missing.out['git']).toBe('missing');
    expect(missing.out['gitVersion']).toBeUndefined();
  });

  it('prints the git version and the git-switch floor caveat in text mode', async () => {
    const run = async (gitVersion?: { version: string; supportsSwitch: boolean }) => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
      try {
        expect(await cmdNodeContributor(['status'], { git: () => gitVersion === undefined ? 'ok' : { verdict: 'ok', version: gitVersion }, gitIdentity: () => 'ok', npm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}), checkout: async () => null, phmPublished: () => null })).toBe(0);
      } finally { vi.restoreAllMocks(); }
      return lines.join('\n');
    };
    expect(await run({ version: '2.39.3', supportsSwitch: true })).toContain('Git 2.39.3 is installed');
    expect(await run()).toContain('Git is installed');
    const old = await run({ version: '2.20.1', supportsSwitch: false });
    expect(old).toContain('Git 2.20.1 is installed');
    expect(old).toContain('git switch');
    expect(old).toContain('git checkout -b');
  });

  it('reports gitIdentity — this machine\'s git author-identity verdict — on status --json', async () => {
    // The dep seam owns the answer verbatim: the same ok/missing/unknown
    // vocabulary git reports, so a script reads one verdict shape across
    // both git checks — presence passes on a machine whose first `git
    // commit` still dies at "Author identity unknown".
    for (const gitIdentity of ['ok', 'missing', 'unknown'] as const) {
      const { code, out } = await statusJson({ gitIdentity: () => gitIdentity });
      expect(code).toBe(0);
      expect(out).toMatchObject({ verb: 'status', gitIdentity });
    }
  });

  it('prints the git-identity clause per verdict in text mode', async () => {
    const run = async (gitIdentity: 'ok' | 'missing' | 'unknown') => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
      try {
        expect(await cmdNodeContributor(['status'], { gitIdentity: () => gitIdentity, npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}), checkout: async () => null, phmPublished: () => null })).toBe(0);
      } finally { vi.restoreAllMocks(); }
      return lines.join('\n');
    };
    expect(await run('ok')).toContain('Git author identity is configured');
    const missing = await run('missing');
    expect(missing).toContain('no author identity configured');
    expect(missing).toContain('user.name');
    expect(missing).toContain('git config --global');
    const unknown = await run('unknown');
    expect(unknown).toContain('author identity could not be checked');
    expect(unknown).toContain('git config --global');
  });

  it('does not run the git-identity probe on join or leave', async () => {
    // gitIdentity is a status-only read: the public-session verbs never
    // spawn `git config --get`, so a throwing seam would surface if either
    // reached.
    const boom = () => { throw new Error('gitIdentity must not run on join/leave'); };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await cmdNodeContributor(['join', '--json'], { gitIdentity: boom })).toBe(1);
      expect(await cmdNodeContributor(['leave', '--json'], { gitIdentity: boom })).toBe(0);
    } finally { vi.restoreAllMocks(); }
  });

  it('gitIdentity honors a complete GIT_AUTHOR_*/GIT_COMMITTER_* env identity', async () => {
    // The real probe runs with no gitIdentity seam: git resolves each ident
    // field env-first then config, so the documented GIT_AUTHOR_NAME /
    // GIT_COMMITTER_NAME export alternative must clear 'missing' the
    // same way the config pair does — a partial env still auto-detects the
    // uncovered role and stays 'missing'. Config reads are pinned empty
    // (GIT_CONFIG_NOSYSTEM + GIT_CONFIG_GLOBAL=/dev/null) so the verdict
    // isolates the env leg; the identity values themselves never print.
    const KEYS = ['GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL',
      'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL'] as const;
    const saved = new Map(KEYS.map(k => [k, process.env[k]]));
    const setEnv = (vars: Record<string, string | undefined>) => {
      for (const k of KEYS) {
        const v = vars[k];
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    };
    const isolated = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
    const read = async () => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
      try {
        // gitIdentity stays unset so the real probeGitIdentity runs; every
        // other probe keeps its fixed verdict so nothing else is measured.
        expect(await cmdNodeContributor(['status', '--json'], {
          git: () => 'ok', gitSigning: () => 'ok', npm: () => 'ok', pnpm: () => 'ok',
          npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok',
          ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown',
          providerSignIn: () => ({}), checkout: async () => null, phmPublished: () => null,
          gitRepo: () => 'ok', upstreamRemote: () => 'ok', forkRemote: () => 'ok',
          pushAuth: () => 'ok', originSync: () => 'current',
          disk: () => 80_000_000_000, memory: () => ({ freePercent: 55, swapGb: 0, pressureLevel: 1 }),
          localLanes: { platform: 'linux', configPath: join(dir, 'absent-local-lanes.json') },
        })).toBe(0);
      } finally { vi.restoreAllMocks(); }
      return (JSON.parse(lines.at(-1)!) as Record<string, unknown>)['gitIdentity'];
    };
    try {
      setEnv(isolated);
      expect(await read()).toBe('missing');
      // Author vars alone leave the committer role on auto-detect.
      setEnv({ ...isolated, GIT_AUTHOR_NAME: 'A U Thor', GIT_AUTHOR_EMAIL: 'author@example.invalid' });
      expect(await read()).toBe('missing');
      // The complete env identity is attributable end to end.
      setEnv({ ...isolated, GIT_AUTHOR_NAME: 'A U Thor', GIT_AUTHOR_EMAIL: 'author@example.invalid',
        GIT_COMMITTER_NAME: 'C O Mitter', GIT_COMMITTER_EMAIL: 'committer@example.invalid' });
      expect(await read()).toBe('ok');
      // An empty export is no identity — git treats it as unset.
      setEnv({ ...isolated, GIT_AUTHOR_NAME: '   ', GIT_AUTHOR_EMAIL: 'author@example.invalid',
        GIT_COMMITTER_NAME: 'C O Mitter', GIT_COMMITTER_EMAIL: 'committer@example.invalid' });
      expect(await read()).toBe('missing');
    } finally {
      for (const k of KEYS) {
        const v = saved.get(k);
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    }
  });

  it('reports gitSigning — this machine\'s commit-signing verdict — on status --json', async () => {
    // The dep seam owns the answer verbatim: the same ok/missing/unknown
    // vocabulary gitIdentity reports, so a script reads one verdict shape
    // across both first-commit checks — the author keys can be configured
    // while a `commit.gpgsign=true` still routes the commit through a
    // signing program or key that is not there.
    for (const gitSigning of ['ok', 'missing', 'unknown'] as const) {
      const { code, out } = await statusJson({ gitSigning: () => gitSigning });
      expect(code).toBe(0);
      expect(out).toMatchObject({ verb: 'status', gitSigning });
    }
  });

  it('prints the git-signing clause per verdict in text mode', async () => {
    const run = async (gitSigning: 'ok' | 'missing' | 'unknown') => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
      try {
        expect(await cmdNodeContributor(['status'], { gitSigning: () => gitSigning, npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}), checkout: async () => null, phmPublished: () => null })).toBe(0);
      } finally { vi.restoreAllMocks(); }
      return lines.join('\n');
    };
    expect(await run('ok')).toContain('commit signing is ready');
    const missing = await run('missing');
    expect(missing).toContain('sign commits');
    expect(missing).toContain('commit.gpgsign false');
    expect(missing).toContain('user.signingkey');
    const unknown = await run('unknown');
    expect(unknown).toContain('could not be fully checked');
    expect(unknown).toContain('commit.gpgsign');
  });

  it('does not run the git-signing probe on join or leave', async () => {
    // gitSigning is a status-only read: the public-session verbs never
    // spawn `git config --bool --get` or the signing programs, so a
    // throwing seam would surface if either reached.
    const boom = () => { throw new Error('gitSigning must not run on join/leave'); };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await cmdNodeContributor(['join', '--json'], { gitSigning: boom })).toBe(1);
      expect(await cmdNodeContributor(['leave', '--json'], { gitSigning: boom })).toBe(0);
    } finally { vi.restoreAllMocks(); }
  });

  it('reports npm — this machine\'s npm verdict — on status --json', async () => {
    // The dep seam owns the answer verbatim: the same ok/missing/unknown
    // vocabulary git reports, so a script reads one verdict shape across
    // the toolchain checks — the runtime verdict proves the Node.js floor
    // but a Node install without npm still passes it, and every post-clone
    // step (`npm ci`, `npm run dev`, `npx tsx`, the test suites) needs the
    // package manager.
    for (const npm of ['ok', 'missing', 'unknown'] as const) {
      const { code, out } = await statusJson({ npm: () => npm });
      expect(code).toBe(0);
      expect(out).toMatchObject({ verb: 'status', npm });
    }
  });

  it('defaults npm to the real spawn probe on this machine', async () => {
    // No npm seam: probeNpm runs `npm --version` through this process's PATH
    // — a real reading or the measured-unknown, never a guessed verdict —
    // so the field is always present on status with a definitive answer.
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      expect(await cmdNodeContributor(['status', '--json'],
        { git: () => 'ok', gitIdentity: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}), checkout: async () => null, phmPublished: () => null, disk: () => 80_000_000_000 })).toBe(0);
    } finally { vi.restoreAllMocks(); }
    const npm = (JSON.parse(lines.at(-1)!) as Record<string, unknown>)['npm'];
    expect(['ok', 'missing', 'unknown']).toContain(npm);
  });

  it('prints the npm clause per verdict in text mode', async () => {
    const run = async (npm: 'ok' | 'missing' | 'unknown') => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
      try {
        expect(await cmdNodeContributor(['status'], { git: () => 'ok', gitIdentity: () => 'ok', npm: () => npm, npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}), checkout: async () => null, phmPublished: () => null, disk: () => 80_000_000_000 })).toBe(0);
      } finally { vi.restoreAllMocks(); }
      return lines.join('\n');
    };
    const ok = await run('ok');
    expect(ok).toContain('npm and npx are installed');
    expect(ok).toContain('npm ci');
    const missing = await run('missing');
    expect(missing).toContain('npm is not installed');
    expect(missing).toContain('npx tsx');
    const unknown = await run('unknown');
    expect(unknown).toContain('npm could not be checked');
    expect(unknown).toContain('command not found');
  });

  it('does not run the npm probe on join or leave', async () => {
    // npm is a status-only read: the public-session verbs never spawn
    // `npm --version`, so a throwing seam would surface if either reached.
    const boom = () => { throw new Error('npm must not run on join/leave'); };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await cmdNodeContributor(['join', '--json'], { npm: boom })).toBe(1);
      expect(await cmdNodeContributor(['leave', '--json'], { npm: boom })).toBe(0);
    } finally { vi.restoreAllMocks(); }
  });

  it('reports pnpm — this machine\'s pnpm verdict — on status --json', async () => {
    // The dep seam owns the answer verbatim: the same ok/missing/unknown
    // vocabulary npm reports, for the package manager `npm run
    // install:worktree` needs — advisory like gitVersion, so a 'missing'
    // verdict names the optional parallel-worktree path's tool and never
    // blocks nextStep the way a missing prerequisite does.
    for (const pnpm of ['ok', 'missing', 'unknown'] as const) {
      const { code, out } = await statusJson({ pnpm: () => pnpm });
      expect(code).toBe(0);
      expect(out).toMatchObject({ verb: 'status', pnpm });
    }
  });

  it('defaults pnpm to the real spawn probe on this machine', async () => {
    // No pnpm seam: probePnpm runs `pnpm --version` through this process's
    // PATH — a real reading or the measured-unknown, never a guessed
    // verdict — so the field is always present on status with a definitive
    // answer.
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      expect(await cmdNodeContributor(['status', '--json'],
        { git: () => 'ok', gitIdentity: () => 'ok', npm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}), checkout: async () => null, phmPublished: () => null, disk: () => 80_000_000_000 })).toBe(0);
    } finally { vi.restoreAllMocks(); }
    const pnpm = (JSON.parse(lines.at(-1)!) as Record<string, unknown>)['pnpm'];
    expect(['ok', 'missing', 'unknown']).toContain(pnpm);
  });

  it('prints the pnpm clause per verdict in text mode', async () => {
    const run = async (pnpm: 'ok' | 'missing' | 'unknown') => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
      try {
        expect(await cmdNodeContributor(['status'], { git: () => 'ok', gitIdentity: () => 'ok', npm: () => 'ok', pnpm: () => pnpm, npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}), checkout: async () => null, phmPublished: () => null, disk: () => 80_000_000_000 })).toBe(0);
      } finally { vi.restoreAllMocks(); }
      return lines.join('\n');
    };
    const ok = await run('ok');
    expect(ok).toContain('pnpm is installed');
    expect(ok).toContain('install:worktree');
    const missing = await run('missing');
    expect(missing).toContain('pnpm is not installed');
    expect(missing).toContain('npm ci');
    const unknown = await run('unknown');
    expect(unknown).toContain('pnpm could not be checked');
    expect(unknown).toContain('install:worktree');
  });

  it('does not run the pnpm probe on join or leave', async () => {
    // pnpm is a status-only read: the public-session verbs never spawn
    // `pnpm --version`, so a throwing seam would surface if either reached.
    const boom = () => { throw new Error('pnpm must not run on join/leave'); };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await cmdNodeContributor(['join', '--json'], { pnpm: boom })).toBe(1);
      expect(await cmdNodeContributor(['leave', '--json'], { pnpm: boom })).toBe(0);
    } finally { vi.restoreAllMocks(); }
  });

  it('reports pnpmVersion — the pnpm --version release and its worktree-pin verdict — on status --json', async () => {
    // The object-form pnpm seam carries the version read the real probe also
    // returns: the release install:worktree's exact `pnpm --version` compare
    // would see, beside the pinned spelling it must equal — supported:false
    // names the fix `pnpm: 'ok'` alone cannot (pnpm installed, wrong release).
    const { code, out } = await statusJson({ pnpm: () => ({ verdict: 'ok', version: { version: '10.28.1', pinned: '10.28.2', supported: false } }) });
    expect(code).toBe(0);
    expect(out).toMatchObject({ verb: 'status', pnpm: 'ok', pnpmVersion: { version: '10.28.1', pinned: '10.28.2', supported: false } });
  });

  it('leaves pnpmVersion unreported on a bare verdict stub, a null version or a non-ok pnpm', async () => {
    // A bare verdict string reports presence only — the same absent-on-
    // unparsed rule a `pnpm --version` output the parser rejects follows —
    // and every non-'ok' pnpm state means no version could be read, so the
    // field stays absent rather than claiming a check that never ran.
    const bare = await statusJson({ pnpm: () => 'ok' });
    expect(bare.out['pnpm']).toBe('ok');
    expect(bare.out['pnpmVersion']).toBeUndefined();
    const nullVersion = await statusJson({ pnpm: () => ({ verdict: 'ok', version: null }) });
    expect(nullVersion.out['pnpmVersion']).toBeUndefined();
    const missing = await statusJson({ pnpm: () => ({ verdict: 'missing', version: null }) });
    expect(missing.out['pnpm']).toBe('missing');
    expect(missing.out['pnpmVersion']).toBeUndefined();
  });

  it('prints the pnpm pin-mismatch clause in text mode only when the release is not the pin', async () => {
    const run = async (pnpmVersion?: { version: string; pinned: string; supported: boolean }) => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
      try {
        expect(await cmdNodeContributor(['status'], { git: () => 'ok', gitIdentity: () => 'ok', npm: () => 'ok', pnpm: () => pnpmVersion === undefined ? 'ok' : { verdict: 'ok' as const, version: pnpmVersion }, npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}), checkout: async () => null, phmPublished: () => null, disk: () => 80_000_000_000 })).toBe(0);
      } finally { vi.restoreAllMocks(); }
      return lines.join('\n');
    };
    const mismatch = await run({ version: '10.28.1', pinned: '10.28.2', supported: false });
    expect(mismatch).toContain('pnpm 10.28.1 is installed');
    expect(mismatch).toContain('pins pnpm 10.28.2');
    expect(mismatch).toContain('npm install -g pnpm@10.28.2');
    expect(mismatch).toContain('npm ci');
    // The pinned release and the unversioned 'ok' keep the readiness clause —
    // only a proven mismatch earns the fix text.
    expect(await run({ version: '10.28.2', pinned: '10.28.2', supported: true })).toContain('pnpm is installed');
    expect(await run()).toContain('pnpm is installed');
  });

  it('reports npmRegistry — the configured registry\'s route verdict — on status --json', async () => {
    // The dep seam owns the answer verbatim: ok means `npm ping` completed
    // against the registry npm's own config resolves, unreachable a
    // completed network/TLS-class failure `npm ci` hits identically, and
    // unknown a check that could not complete — the route half of the
    // install step the npm presence verdict cannot see, reported on every
    // status since no other verdict gates it.
    for (const npmRegistry of ['ok', 'unreachable', 'unknown'] as const) {
      const { code, out } = await statusJson({ npmRegistry: () => npmRegistry });
      expect(code).toBe(0);
      expect(out).toMatchObject({ verb: 'status', npmRegistry });
    }
  });

  it('prints the npm-registry clause per verdict in text mode', async () => {
    const run = async (npmRegistry: 'ok' | 'unreachable' | 'unknown') => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
      try {
        expect(await cmdNodeContributor(['status'], { git: () => 'ok', gitIdentity: () => 'ok', npm: () => 'ok', npmRegistry: () => npmRegistry, githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}), checkout: async () => null, phmPublished: () => null, disk: () => 80_000_000_000 })).toBe(0);
      } finally { vi.restoreAllMocks(); }
      return lines.join('\n');
    };
    const ok = await run('ok');
    expect(ok).toContain('\nThe configured npm registry answered `npm ping`');
    expect(ok).toContain('npm registry answered `npm ping`');
    expect(ok).toContain('npm ci');
    const unreachable = await run('unreachable');
    expect(unreachable).toContain('\nThe configured npm registry is unreachable');
    expect(unreachable).toContain('npm registry is unreachable');
    expect(unreachable).toContain('npm_config_registry');
    const unknown = await run('unknown');
    expect(unknown).toContain('\nThe npm registry route could not be checked');
    expect(unknown).toContain('npm registry route could not be checked');
    expect(unknown).toContain('npm_config_registry');
  });

  it('does not run the npm-registry probe on join or leave', async () => {
    // npmRegistry is a status-only read: the public-session verbs never
    // spawn `npm ping`, so a throwing seam would surface if either reached.
    const boom = () => { throw new Error('npmRegistry must not run on join/leave'); };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await cmdNodeContributor(['join', '--json'], { npmRegistry: boom })).toBe(1);
      expect(await cmdNodeContributor(['leave', '--json'], { npmRegistry: boom })).toBe(0);
    } finally { vi.restoreAllMocks(); }
  });

  it('reports githubApi — the api.github.com route verdict — on status --json', async () => {
    // The dep seam owns the answer verbatim: ok means the probe's
    // unauthenticated GET /rate_limit came back carrying GitHub's
    // X-GitHub-Request-Id — the edge's own stamp — unreachable a
    // completed network/TLS-class failure the supply scan's fetch and
    // `gh api` die on identically, and unknown a check that could not
    // complete — the route half of work discovery and every gh api call
    // the github.com git route and npm-registry verdicts do not cover,
    // reported on every status since no other verdict gates it.
    for (const githubApi of ['ok', 'unreachable', 'unknown'] as const) {
      const { code, out } = await statusJson({ githubApi: () => githubApi });
      expect(code).toBe(0);
      expect(out).toMatchObject({ verb: 'status', githubApi });
    }
  });

  it('prints the api.github.com clause per verdict in text mode', async () => {
    const run = async (githubApi: 'ok' | 'unreachable' | 'unknown') => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
      try {
        expect(await cmdNodeContributor(['status'], { git: () => 'ok', gitIdentity: () => 'ok', npm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => githubApi, ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}), checkout: async () => null, phmPublished: () => null, disk: () => 80_000_000_000 })).toBe(0);
      } finally { vi.restoreAllMocks(); }
      return lines.join('\n');
    };
    const ok = await run('ok');
    expect(ok).toContain('\nThe route to api.github.com answered');
    expect(ok).toContain('api.github.com answered');
    expect(ok).toContain('gh pr create');
    const unreachable = await run('unreachable');
    expect(unreachable).toContain('\nThe route to api.github.com is unreachable');
    expect(unreachable).toContain('api.github.com is unreachable');
    expect(unreachable).toContain('SSL-inspection');
    const unknown = await run('unknown');
    expect(unknown).toContain('\nThe api.github.com route could not be checked');
    expect(unknown).toContain('api.github.com route could not be checked');
    expect(unknown).toContain('GitHub sources unknown');
  });

  it('does not run the api.github.com probe on join or leave', async () => {
    // githubApi is a status-only read: the public-session verbs never
    // fetch api.github.com, so a throwing seam would surface if either
    // reached.
    const boom = () => { throw new Error('githubApi must not run on join/leave'); };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await cmdNodeContributor(['join', '--json'], { githubApi: boom })).toBe(1);
      expect(await cmdNodeContributor(['leave', '--json'], { githubApi: boom })).toBe(0);
    } finally { vi.restoreAllMocks(); }
  });

  it('reports githubGit — the github.com git-route verdict — on status --json', async () => {
    // The dep seam owns the answer verbatim: ok means the probe's
    // unauthenticated GET <repo>.git/info/refs?service=git-upload-pack
    // returned git's smart-HTTP service advertisement — the front door
    // `git clone`, `git fetch`/`git pull` and an https `git push` share —
    // unreachable a completed network/TLS-class failure `git clone` dies
    // on identically, and unknown a check that could not complete — the
    // route half of the documented flow's first mutating step that the
    // api.github.com verdict does not cover, reported on every status
    // since no other verdict gates it.
    for (const githubGit of ['ok', 'unreachable', 'unknown'] as const) {
      const { code, out } = await statusJson({ githubGit: () => githubGit });
      expect(code).toBe(0);
      expect(out).toMatchObject({ verb: 'status', githubGit });
    }
  });

  it('prints the github.com clause per verdict in text mode', async () => {
    const run = async (githubGit: 'ok' | 'unreachable' | 'unknown') => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
      try {
        expect(await cmdNodeContributor(['status'], { git: () => 'ok', gitIdentity: () => 'ok', npm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => githubGit, githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}), checkout: async () => null, phmPublished: () => null, disk: () => 80_000_000_000 })).toBe(0);
      } finally { vi.restoreAllMocks(); }
      return lines.join('\n');
    };
    const ok = await run('ok');
    expect(ok).toContain('\nThe route to github.com answered git\'s smart-HTTP protocol');
    expect(ok).toContain('github.com answered git\'s smart-HTTP protocol');
    expect(ok).toContain('git clone');
    const unreachable = await run('unreachable');
    expect(unreachable).toContain('\nThe route to github.com is unreachable');
    expect(unreachable).toContain('github.com is unreachable');
    expect(unreachable).toContain('SSL-inspection');
    expect(unreachable).toContain('github.com:22');
    const unknown = await run('unknown');
    expect(unknown).toContain('\nThe github.com git route could not be checked');
    expect(unknown).toContain('github.com git route could not be checked');
  });

  it('does not run the github.com git-route probe on join or leave', async () => {
    // githubGit is a status-only read: the public-session verbs never
    // fetch github.com, so a throwing seam would surface if either
    // reached.
    const boom = () => { throw new Error('githubGit must not run on join/leave'); };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await cmdNodeContributor(['join', '--json'], { githubGit: boom })).toBe(1);
      expect(await cmdNodeContributor(['leave', '--json'], { githubGit: boom })).toBe(0);
    } finally { vi.restoreAllMocks(); }
  });

  it('reports ghAuth — this machine\'s gh verdict — on status --json', async () => {
    // The dep seam owns the answer verbatim: the join's ok/missing/unknown
    // ghAuth vocabulary plus 'absent' — no gh binary resolved on PATH or at
    // the checked install paths — the same absence state providerSignIn
    // reports, so a script reads one verdict shape across both fields.
    for (const ghAuth of ['ok', 'missing', 'unknown', 'absent'] as const) {
      const { code, out } = await statusJson({ ghAuth: () => ghAuth });
      expect(code).toBe(0);
      expect(out).toMatchObject({ verb: 'status', ghAuth });
    }
  });

  it('prints the gh clause per verdict in text mode', async () => {
    const run = async (ghAuth: 'ok' | 'missing' | 'unknown' | 'absent') => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
      try {
        expect(await cmdNodeContributor(['status'], { gitIdentity: () => 'ok', npm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => ghAuth, ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}), checkout: async () => null, phmPublished: () => null })).toBe(0);
      } finally { vi.restoreAllMocks(); }
      return lines.join('\n');
    };
    expect(await run('ok')).toContain('gh) is signed in');
    const missing = await run('missing');
    expect(missing).toContain('not signed in');
    expect(missing).toContain('gh auth login');
    const unknown = await run('unknown');
    expect(unknown).toContain('could not be checked');
    expect(unknown).toContain('gh auth login');
    expect(unknown).toContain('cli.github.com');
    // 'absent' names the install fix outright — the same shape git's
    // 'missing' clause takes — instead of 'unknown's could-not-check hedge,
    // and names where gh comes from so a gh-less machine need not guess.
    const absent = await run('absent');
    expect(absent).toContain('gh) is not installed');
    expect(absent).toContain('gh auth login');
    expect(absent).toContain('cli.github.com');
    expect(absent).not.toContain('gh) could not be checked');
  });

  it('does not run the gh sign-in probe on join or leave', async () => {
    // ghAuth is a status-only read: the public-session verbs never spawn
    // `gh auth status`, so a throwing seam would surface if either reached.
    const boom = () => { throw new Error('ghAuth must not run on join/leave'); };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await cmdNodeContributor(['join', '--json'], { ghAuth: boom })).toBe(1);
      expect(await cmdNodeContributor(['leave', '--json'], { ghAuth: boom })).toBe(0);
    } finally { vi.restoreAllMocks(); }
  });

  it('reports ghFork — the signed-in account\'s fork verdict — on status --json', async () => {
    // The dep seam owns the answer verbatim: 'present' | 'absent' | 'unknown'
    // is the whole vocabulary — no owner or repo handle ever leaves the read.
    for (const ghFork of ['present', 'absent', 'unknown'] as const) {
      const { code, out } = await statusJson({ fork: () => ghFork });
      expect(code).toBe(0);
      expect(out).toMatchObject({ verb: 'status', ghFork });
    }
  });

  it('omits ghFork and never calls the fork seam unless ghAuth reads ok', async () => {
    // gh api can only answer under a working sign-in: every other gh verdict
    // means the check cannot run, so the field stays absent rather than
    // claiming a check that never ran — and the seam must not even fire.
    const fork = vi.fn(() => 'present' as const);
    for (const ghAuth of ['missing', 'unknown', 'absent'] as const) {
      const { out } = await statusJson({ ghAuth: () => ghAuth, fork });
      expect(out).not.toHaveProperty('ghFork');
    }
    expect(fork).not.toHaveBeenCalled();
  });

  it('prints the fork clause per verdict in text mode', async () => {
    const run = async (ghAuth: 'ok' | 'missing', fork: 'present' | 'absent' | 'unknown') => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
      try {
        expect(await cmdNodeContributor(['status'], { gitIdentity: () => 'ok', npm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => ghAuth, ghScopes: () => 'unknown', fork: () => fork, providerSignIn: () => ({}), checkout: async () => null, phmPublished: () => null })).toBe(0);
      } finally { vi.restoreAllMocks(); }
      return lines.join('\n');
    };
    const present = await run('ok', 'present');
    expect(present).toContain('fork of ashlrai/phantom exists');
    expect(present).toContain('git remote add fork');
    const absent = await run('ok', 'absent');
    expect(absent).toContain('No fork of ashlrai/phantom is visible');
    expect(absent).toContain('gh repo fork ashlrai/phantom --clone=false');
    const unknown = await run('ok', 'unknown');
    expect(unknown).toContain('fork state could not be checked');
    expect(unknown).toContain('gh repo fork ashlrai/phantom --clone=false');
    // A gh verdict that cannot answer suppresses the clause entirely — the
    // same absent-field rule the --json output follows.
    const missing = await run('missing', 'present');
    expect(missing).not.toContain('fork of ashlrai/phantom exists');
    expect(missing).not.toContain('fork state could not be checked');
  });

  it('does not run the fork probe on join or leave', async () => {
    // The fork read is a status-only probe gated on ghAuth 'ok': the
    // public-session verbs never spawn `gh api`, so a throwing seam would
    // surface if either reached.
    const boom = () => { throw new Error('fork must not run on join/leave'); };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await cmdNodeContributor(['join', '--json'], { ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: boom })).toBe(1);
      expect(await cmdNodeContributor(['leave', '--json'], { ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: boom })).toBe(0);
    } finally { vi.restoreAllMocks(); }
  });

  it('reports ghScopes — the gh credential\'s repo-scope verdict — on status --json', async () => {
    // The dep seam owns the answer verbatim: 'ok' | 'missing' | 'unknown'
    // is the whole vocabulary — whether the credential gh resolves for
    // github.com carries the repo/public_repo scope `gh repo fork` and
    // `gh pr create` need, the authorization half ghAuth cannot see.
    for (const ghScopes of ['ok', 'missing', 'unknown'] as const) {
      const { code, out } = await statusJson({ ghScopes: () => ghScopes });
      expect(code).toBe(0);
      expect(out).toMatchObject({ verb: 'status', ghScopes });
    }
  });

  it('omits ghScopes and never calls the scope seam unless ghAuth reads ok', async () => {
    // gh auth status can only answer what its credential may do under a
    // working sign-in: every other gh verdict means the check cannot run,
    // so the field stays absent rather than claiming a check that never
    // ran — and the seam must not even fire, the same gate ghFork follows.
    const ghScopes = vi.fn(() => 'missing' as const);
    for (const ghAuth of ['missing', 'unknown', 'absent'] as const) {
      const { out } = await statusJson({ ghAuth: () => ghAuth, ghScopes });
      expect(out).not.toHaveProperty('ghScopes');
    }
    expect(ghScopes).not.toHaveBeenCalled();
  });

  it('prints the gh-scope clause per verdict in text mode', async () => {
    const run = async (ghAuth: 'ok' | 'missing', ghScopes: 'ok' | 'missing' | 'unknown') => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
      try {
        expect(await cmdNodeContributor(['status'], { gitIdentity: () => 'ok', npm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => ghAuth, ghScopes: () => ghScopes, fork: () => 'unknown', providerSignIn: () => ({}), checkout: async () => null, phmPublished: () => null })).toBe(0);
      } finally { vi.restoreAllMocks(); }
      return lines.join('\n');
    };
    const ok = await run('ok', 'ok');
    expect(ok).toContain('carries the `repo` scope');
    const missing = await run('ok', 'missing');
    expect(missing).toContain('lacks the `repo` scope');
    // The env-token shadow is named first: `gh auth login` cannot help
    // while GH_TOKEN/GITHUB_TOKEN overrides the stored login.
    expect(missing).toContain('GH_TOKEN or GITHUB_TOKEN');
    expect(missing).toContain('gh auth login');
    const unknown = await run('ok', 'unknown');
    expect(unknown).toContain('could not be scope-checked');
    // A gh verdict that cannot answer suppresses the clause entirely —
    // the same absent-field rule the --json output follows.
    const gated = await run('missing', 'missing');
    expect(gated).not.toContain('lacks the `repo` scope');
    expect(gated).not.toContain('could not be scope-checked');
  });

  it('does not run the scope probe on join or leave', async () => {
    // The scope read is a status-only probe gated on ghAuth 'ok': the
    // public-session verbs never spawn `gh auth status`, so a throwing
    // seam would surface if either reached.
    const boom = () => { throw new Error('ghScopes must not run on join/leave'); };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await cmdNodeContributor(['join', '--json'], { ghAuth: () => 'ok', ghScopes: boom })).toBe(1);
      expect(await cmdNodeContributor(['leave', '--json'], { ghAuth: () => 'ok', ghScopes: boom })).toBe(0);
    } finally { vi.restoreAllMocks(); }
  });

  it('reports ghAuth and ghScopes from the one combined gh read when neither per-verdict seam is stubbed', async () => {
    // `gh auth status` validates the credential against GitHub's API on
    // every call, so the default status path pays it ONCE: the
    // ghAuthScopes seam owns both verdicts — the sign-in state ghAuth
    // reports and the credential's repo-scope verdict ghScopes reports —
    // exactly as the two per-verdict probes classified the same body.
    const ghAuthScopes = vi.fn(() => ({ auth: 'ok' as const, scopes: 'missing' as const }));
    const { code, out } = await statusJson({ ghAuthScopes, ghAuth: undefined, ghScopes: undefined });
    expect(code).toBe(0);
    expect(out).toMatchObject({ verb: 'status', ghAuth: 'ok', ghScopes: 'missing' });
    expect(ghAuthScopes).toHaveBeenCalledTimes(1);
  });

  it('keeps the ghScopes emission gate on the combined read — a non-ok auth verdict suppresses the field', async () => {
    // The combined report always carries a scopes half (the same body
    // classifies both), but ghScopes still emits only beside a ghAuth
    // 'ok': every other sign-in verdict means gh cannot answer what its
    // credential may do, so the field stays absent exactly as the
    // per-verdict gate left it.
    for (const auth of ['missing', 'unknown', 'absent'] as const) {
      const { out } = await statusJson({ ghAuthScopes: () => ({ auth, scopes: 'ok' as const }), ghAuth: undefined, ghScopes: undefined });
      expect(out).toMatchObject({ ghAuth: auth });
      expect(out).not.toHaveProperty('ghScopes');
    }
  });

  it('ignores the combined seam when either per-verdict seam is stubbed', async () => {
    // The per-verdict deps stay authoritative: a stubbed ghAuth or
    // ghScopes keeps that seam's answer and its own probe for the
    // unstubbed sibling — the combined read is consulted only when BOTH
    // are absent. A ghAuth stub alone disables it (the unstubbed ghScopes
    // side stays gated off under a non-ok auth, so nothing real spawns);
    // a ghScopes stub alone does the same under an 'ok' ghAuth.
    const ghAuthScopes = vi.fn(() => ({ auth: 'absent' as const, scopes: 'ok' as const }));
    const { out: authStubbed } = await statusJson({ ghAuthScopes, ghAuth: () => 'missing', ghScopes: undefined });
    expect(authStubbed).toMatchObject({ ghAuth: 'missing' });
    expect(authStubbed).not.toHaveProperty('ghScopes');
    const { out: scopesStubbed } = await statusJson({ ghAuthScopes, ghScopes: () => 'missing' });
    expect(scopesStubbed).toMatchObject({ ghAuth: 'ok', ghScopes: 'missing' });
    expect(ghAuthScopes).not.toHaveBeenCalled();
  });

  it('does not run the combined gh read on join or leave', async () => {
    // The combined read is a status-only probe like the per-verdict ones:
    // the public-session verbs never spawn `gh auth status`, so a throwing
    // seam would surface if either reached.
    const boom = () => { throw new Error('ghAuthScopes must not run on join/leave'); };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await cmdNodeContributor(['join', '--json'], { ghAuthScopes: boom })).toBe(1);
      expect(await cmdNodeContributor(['leave', '--json'], { ghAuthScopes: boom })).toBe(0);
    } finally { vi.restoreAllMocks(); }
  });

  it('reports providerSignIn — every probed provider\'s sign-in verdict — on status --json', async () => {
    // The dep seam owns the answer verbatim: the join reply's providerSignIn
    // vocabulary extended with 'ok' and 'absent', so a contributor previews
    // every codex/claude lane state before the mutating join names the same
    // verdicts for the providers that need a fix.
    const signIn = { codex: 'ok', claude: 'signed-out' } as const;
    const { code, out } = await statusJson({ providerSignIn: () => ({ ...signIn }) });
    expect(code).toBe(0);
    expect(out).toMatchObject({ verb: 'status', providerSignIn: signIn });
  });

  it('keeps unknown and absent provider verdicts distinct on status --json', async () => {
    // 'unknown' is a check that could not complete — never a sign-out verdict;
    // 'absent' means no allowlisted binary, so there is no lane to advertise.
    // Collapsing either into the other would misreport what the machine could
    // serve once its CLIs are fixed.
    const { out } = await statusJson({
      providerSignIn: () => ({ codex: 'unknown', claude: 'absent' }),
    });
    expect(out['providerSignIn']).toEqual({ codex: 'unknown', claude: 'absent' });
  });

  it('reports providerLogin — the per-provider sign-in command — beside providerSignIn on status --json', async () => {
    // providerLogin is providerSignIn's action half: each 'signed-out' or
    // 'unknown' provider maps to the login command its own CLI documents, so
    // a scripted contributor fixes the verdict without re-deriving the
    // command (claude's is `claude auth login`, not `claude login`). 'ok'
    // needs no login and 'absent' needs the install first, so neither gets
    // an entry — and a provider the probe never reported gets none either.
    const { out } = await statusJson({
      providerSignIn: () => ({ codex: 'signed-out', claude: 'ok' }),
    });
    expect(out['providerSignIn']).toEqual({ codex: 'signed-out', claude: 'ok' });
    expect(out['providerLogin']).toEqual({ codex: 'codex login' });

    const absent = await statusJson({
      providerSignIn: () => ({ codex: 'absent', claude: 'unknown' }),
    });
    // 'unknown' still names its login command — the check could not complete,
    // so signing in is the fix to try — while 'absent' waits on the install.
    expect(absent.out['providerLogin']).toEqual({ claude: 'claude auth login' });
  });

  it('omits providerLogin when no reported provider needs a login', async () => {
    // An empty verdict map — or one whose every provider reads 'ok' or
    // 'absent' — leaves nothing a login command answers, so the field stays
    // absent rather than emitting an empty object a consumer must special-case.
    const { out } = await statusJson({ providerSignIn: () => ({}) });
    expect(out).not.toHaveProperty('providerLogin');
    const allServed = await statusJson({ providerSignIn: () => ({ codex: 'ok', claude: 'absent' }) });
    expect(allServed.out).not.toHaveProperty('providerLogin');
  });

  it('reports ghLogin — the gh sign-in command — beside ghAuth on status --json', async () => {
    // ghLogin is ghAuth's action half, the same field the join reply carries:
    // a 'missing' or 'unknown' verdict maps to `gh auth login`, so a scripted
    // contributor fixes the sign-in without re-deriving the command or
    // scanning blockers for it — the same convenience providerLogin gives
    // each provider lane, for the credential the fork pull-request path
    // needs most.
    const { out } = await statusJson({ ghAuth: () => 'missing' });
    expect(out['ghAuth']).toBe('missing');
    expect(out['ghLogin']).toBe('gh auth login');

    const unknown = await statusJson({ ghAuth: () => 'unknown' });
    // 'unknown' still names its login command — the check could not complete,
    // so signing in is the fix to try.
    expect(unknown.out['ghLogin']).toBe('gh auth login');
  });

  it('omits ghLogin when gh needs no login or cannot take one', async () => {
    // 'ok' is already signed in and 'absent' waits on the gh install, so
    // neither carries a login command — the same verdicts providerLogin
    // withholds. The field also stays absent rather than emitting an empty
    // value a consumer must special-case.
    const signedIn = await statusJson({ ghAuth: () => 'ok' });
    expect(signedIn.out).not.toHaveProperty('ghLogin');
    const notInstalled = await statusJson({ ghAuth: () => 'absent' });
    expect(notInstalled.out['ghAuth']).toBe('absent');
    expect(notInstalled.out).not.toHaveProperty('ghLogin');
  });

  it('prints the provider clause per verdict in text mode', async () => {
    const run = async (providerSignIn: Record<string, 'ok' | 'signed-out' | 'unknown' | 'absent'>) => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
      try {
        expect(await cmdNodeContributor(['status'], { gitIdentity: () => 'ok', npm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => providerSignIn, checkout: async () => null, phmPublished: () => null })).toBe(0);
      } finally { vi.restoreAllMocks(); }
      return lines.join('\n');
    };
    const ok = await run({ codex: 'ok', claude: 'absent' });
    expect(ok).toContain('codex is signed in');
    expect(ok).toContain('claude is not installed');
    const signedOut = await run({ codex: 'signed-out', claude: 'ok' });
    expect(signedOut).toContain('codex is installed but not signed in');
    expect(signedOut).toContain('codex login');
    expect(signedOut).toContain('claude is signed in');
    const unknown = await run({ codex: 'unknown', claude: 'signed-out' });
    expect(unknown).toContain('codex is installed but its sign-in check could not complete');
    expect(unknown).toContain('claude auth login');
  });

  it('does not run the provider sign-in probe on join or leave', async () => {
    // providerSignIn is a status-only read: the public-session verbs never
    // spawn `codex login status` or `claude auth status`, so a throwing seam
    // would surface if either reached.
    const boom = () => { throw new Error('providerSignIn must not run on join/leave'); };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await cmdNodeContributor(['join', '--json'], { providerSignIn: boom })).toBe(1);
      expect(await cmdNodeContributor(['leave', '--json'], { providerSignIn: boom })).toBe(0);
    } finally { vi.restoreAllMocks(); }
  });

  it('reports checkout — the working-directory phantom-checkout verdict — on status --json', async () => {
    // The dep seam owns the answer verbatim: present carries the resolved
    // checkout root so a --json consumer can tell which clone — upstream,
    // fork or worktree — status judged; absent keeps root null rather than
    // guessing a path the walk never found.
    const { code, out } = await statusJson({
      checkout: async () => ({ present: true, root: '/work/phantom' }),
    });
    expect(code).toBe(0);
    expect(out).toMatchObject({ verb: 'status', checkout: { present: true, root: '/work/phantom' } });
    const absent = await statusJson({ checkout: async () => ({ present: false, root: null }) });
    expect(absent.out).toMatchObject({ checkout: { present: false, root: null } });
  });

  it('carries checkout:null on status --json when the probe cannot report', async () => {
    // A checkout read that cannot complete is unknown, never a guessed
    // verdict — the same null the local-registry read uses.
    const { out } = await statusJson({ checkout: async () => null, phmPublished: () => null });
    expect(out).toHaveProperty('checkout', null);
  });

  it('prints the checkout clause per verdict in text mode', async () => {
    const run = async (checkout: { present: boolean; root: string | null } | null) => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
      try {
        expect(await cmdNodeContributor(['status'], {
          git: () => 'ok', gitIdentity: () => 'ok', npm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}), checkout: async () => checkout, phmPublished: () => null, gitRepo: () => 'ok', tree: () => 'complete', upstreamRemote: () => 'ok', forkRemote: () => 'ok', pushAuth: () => 'ok', originSync: () => 'current',
        })).toBe(0);
      } finally { vi.restoreAllMocks(); }
      return lines.join('\n');
    };
    const present = await run({ present: true, root: '/work/phantom' });
    expect(present).toContain('/work/phantom');
    expect(present).toContain('checkout-local sources');
    const absent = await run({ present: false, root: null });
    expect(absent).toContain('No phantom checkout');
    expect(absent).toContain('git clone https://github.com/ashlrai/phantom.git');
    // null is the unreported probe: the clause stays silent rather than
    // claiming a verdict it cannot prove.
    expect(await run(null)).not.toContain('phantom checkout');
  });

  it('does not run the checkout probe on join or leave', async () => {
    // checkout is a status-only read: the public-session verbs never walk
    // the filesystem for a phantom checkout, so a throwing seam would
    // surface if either reached.
    const boom = () => { throw new Error('checkout must not run on join/leave'); };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await cmdNodeContributor(['join', '--json'], { checkout: boom })).toBe(1);
      expect(await cmdNodeContributor(['leave', '--json'], { checkout: boom })).toBe(0);
    } finally { vi.restoreAllMocks(); }
  });

  it('carries the checkout deps verdict on status --json only beside a present checkout', async () => {
    // deps rides the checkout object verbatim: a present checkout reports
    // the dependency state the probe measured, an absent one has nothing
    // to install into so the field stays off rather than guessing.
    for (const deps of ['installed', 'stale', 'missing', 'unknown'] as const) {
      const { out } = await statusJson({ checkout: async () => ({ present: true, root: '/work/phantom', deps }) });
      expect(out).toMatchObject({ checkout: { present: true, root: '/work/phantom', deps } });
    }
    const absent = await statusJson({ checkout: async () => ({ present: false, root: null, deps: 'missing' as const }) });
    // The seam owns the answer verbatim, but the projection contract is
    // that deps never rides an absent checkout — assert the emitted shape
    // a conforming probe produces instead.
    expect(absent.out).toMatchObject({ checkout: { present: false, root: null } });
    const bare = await statusJson({ checkout: async () => ({ present: true, root: '/work/phantom' }) });
    expect(bare.out['checkout']).toEqual({ present: true, root: '/work/phantom' });
  });

  it('prints the checkout deps clause per verdict in text mode', async () => {
    const run = async (checkout: { present: boolean; root: string | null; deps?: 'installed' | 'stale' | 'missing' | 'unknown' } | null) => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
      try {
        expect(await cmdNodeContributor(['status'], {
          git: () => 'ok', gitIdentity: () => 'ok', npm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}), checkout: async () => checkout, phmPublished: () => null, gitRepo: () => 'ok', tree: () => 'complete', upstreamRemote: () => 'ok', forkRemote: () => 'ok', pushAuth: () => 'ok', originSync: () => 'current',
        })).toBe(0);
      } finally { vi.restoreAllMocks(); }
      return lines.join('\n');
    };
    const installed = await run({ present: true, root: '/work/phantom', deps: 'installed' });
    expect(installed).toContain('Dependencies are installed');
    const missing = await run({ present: true, root: '/work/phantom', deps: 'missing' });
    expect(missing).toContain('Dependencies are not installed');
    expect(missing).toContain('npm ci');
    const stale = await run({ present: true, root: '/work/phantom', deps: 'stale' });
    expect(stale).toContain('lockfile changed after the last install');
    expect(stale).toContain('npm ci');
    const unknown = await run({ present: true, root: '/work/phantom', deps: 'unknown' });
    expect(unknown).toContain('could not be verified');
    // A present checkout whose probe reported no deps state keeps the
    // location clause alone — the field's absence is not a verdict.
    const bare = await run({ present: true, root: '/work/phantom' });
    expect(bare).toContain('phantom checkout at /work/phantom');
    expect(bare).not.toContain('Dependencies');
  });

  it('carries checkout.foundElsewhere on status --json only beside an absent checkout', async () => {
    // The elsewhere hint rides only the absent leg — a present checkout IS
    // the answer, so the field has nothing to add there. On absent it names
    // the conventional-location clone the fix should `cd` into instead of
    // prescribing a second `git clone`.
    const elsewhere = await statusJson({ checkout: async () => ({ present: false, root: null, foundElsewhere: '/work/phantom' }) });
    expect(elsewhere.out).toMatchObject({ checkout: { present: false, root: null, foundElsewhere: '/work/phantom' } });
    expect(elsewhere.out['nextStep']).toContain('/work/phantom');
    expect(elsewhere.out['nextStep']).toContain('cd /work/phantom');
    expect(elsewhere.out['nextStep']).not.toContain('Clone https');
    const bare = await statusJson({ checkout: async () => ({ present: false, root: null }) });
    expect(bare.out['checkout']).toEqual({ present: false, root: null });
    expect(bare.out['nextStep']).toContain('Clone https://github.com/ashlrai/phantom.git');
  });

  it('prints the elsewhere-checkout clause in text mode', async () => {
    const run = async (checkout: { present: boolean; root: string | null; foundElsewhere?: string } | null) => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
      try {
        expect(await cmdNodeContributor(['status'], {
          git: () => 'ok', gitIdentity: () => 'ok', npm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}), checkout: async () => checkout, phmPublished: () => null, gitRepo: () => 'ok', tree: () => 'complete', upstreamRemote: () => 'ok', forkRemote: () => 'ok', pushAuth: () => 'ok', originSync: () => 'current',
        })).toBe(0);
      } finally { vi.restoreAllMocks(); }
      return lines.join('\n');
    };
    const elsewhere = await run({ present: false, root: null, foundElsewhere: '/work/phantom' });
    expect(elsewhere).toContain('one exists at /work/phantom');
    expect(elsewhere).toContain('cd /work/phantom');
    // No clause prescribes a fresh clone — the route verdicts may name
    // `git clone` as covered work, but the fix stays `cd` into the clone
    // that already exists.
    expect(elsewhere).not.toContain('Clone https://github.com');
    const bare = await run({ present: false, root: null });
    expect(bare).toContain('git clone https://github.com/ashlrai/phantom.git');
  });

  it('reports gitRepo — the checkout repo-access verdict — on status --json only beside a present checkout', async () => {
    // The seam owns the verdict verbatim; the field exists only when the
    // checkout resolved a present root — an absent, unreported or rootless
    // checkout gives the probe no repository to run against, so gitRepo
    // stays off the reply rather than claiming a check that never ran.
    for (const gitRepo of ['ok', 'unsafe', 'no-repo', 'blocked', 'unknown'] as const) {
      const { out } = await statusJson({
        checkout: async () => ({ present: true, root: '/work/phantom' }),
        gitRepo: () => gitRepo,
      });
      expect(out).toMatchObject({ gitRepo });
    }
    const absent = await statusJson({
      checkout: async () => ({ present: false, root: null }),
      gitRepo: () => 'ok',
    });
    expect(absent.out).not.toHaveProperty('gitRepo');
    const unreported = await statusJson({ checkout: async () => null, phmPublished: () => null, gitRepo: () => 'ok' });
    expect(unreported.out).not.toHaveProperty('gitRepo');
    // The seam never fires without a resolved root: a throwing dep proves
    // the absent and rootless-checkout paths never reach the probe.
    const boom = () => { throw new Error('gitRepo must not run without a checkout root'); };
    for (const checkout of [async () => ({ present: false as const, root: null }), async () => ({ present: true as const, root: null })]) {
      const { code, out } = await statusJson({ checkout, gitRepo: boom });
      expect(code).toBe(0);
      expect(out).not.toHaveProperty('gitRepo');
    }
  });

  it('prints the gitRepo clause per verdict in text mode', async () => {
    const run = async (gitRepo: 'ok' | 'unsafe' | 'no-repo' | 'blocked' | 'unknown',
      checkout: { present: boolean; root: string | null } | null = { present: true, root: '/work/phantom' }) => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
      try {
        expect(await cmdNodeContributor(['status'], {
          git: () => 'ok', gitIdentity: () => 'ok', npm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}),
          checkout: async () => checkout, phmPublished: () => null, gitRepo: () => gitRepo, tree: () => 'complete', upstreamRemote: () => 'ok', forkRemote: () => 'ok', pushAuth: () => 'ok', originSync: () => 'current', disk: () => 80_000_000_000,
        })).toBe(0);
      } finally { vi.restoreAllMocks(); }
      return lines.join('\n');
    };
    expect(await run('ok')).toContain('Git can run repository commands inside the checkout at /work/phantom');
    const unsafe = await run('unsafe');
    expect(unsafe).toContain('detected dubious ownership');
    expect(unsafe).toContain('safe.directory /work/phantom');
    const noRepo = await run('no-repo');
    expect(noRepo).toContain('not a git repository');
    expect(noRepo).toContain('git clone https://github.com/ashlrai/phantom.git');
    const blocked = await run('blocked');
    expect(blocked).toContain('could not complete a repository command');
    expect(blocked).toContain('git status');
    expect(await run('unknown')).toContain('could not be checked');
    // The clause stays silent when the field is absent — no checkout means
    // no repository to probe, so nothing prints even if a verdict arrived.
    expect(await run('ok', { present: false, root: null })).not.toContain('repository commands');
  });

  it('quotes a checkout path with spaces in the commands the fixes print', async () => {
    // A checkout under a path with spaces — a user directory like
    // "/Users/Mason Wyatt/phantom" — must still produce runnable commands:
    // an unquoted path argument splits at the space and `cd`,
    // `safe.directory` and `git -C` all fail on the first piece. The
    // prose mentions of the same path stay bare; only the command
    // arguments quote.
    const spaced = '/work/my phantom';
    // --json: nextStep and blockers[].fix carry the same quoted commands.
    const absent = await statusJson({ checkout: async () => ({ present: false, root: null, foundElsewhere: spaced }) });
    expect(absent.out['nextStep']).toContain(`cd '${spaced}'`);
    const absentBlockers = absent.out['blockers'] as { verdict: string; fix: string }[];
    expect(absentBlockers.find(b => b.verdict === 'checkout')?.fix).toContain(`cd '${spaced}'`);
    for (const [gitRepo, command] of [['unsafe', `safe.directory '${spaced}'`], ['blocked', `git -C '${spaced}' status`]] as const) {
      const { out } = await statusJson({
        checkout: async () => ({ present: true, root: spaced }),
        gitRepo: () => gitRepo,
      });
      const blockers = out['blockers'] as { verdict: string; fix: string }[];
      expect(blockers.find(b => b.verdict === 'gitRepo')?.fix).toContain(command);
    }
    // Text mode: the checkout and gitRepo clauses print the same quoting.
    const run = async (checkout: { present: boolean; root: string | null; foundElsewhere?: string },
      gitRepo: 'ok' | 'unsafe' | 'blocked') => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
      try {
        expect(await cmdNodeContributor(['status'], {
          git: () => 'ok', gitIdentity: () => 'ok', npm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}),
          checkout: async () => checkout, phmPublished: () => null, gitRepo: () => gitRepo, tree: () => 'complete', upstreamRemote: () => 'ok', forkRemote: () => 'ok', pushAuth: () => 'ok', originSync: () => 'current', disk: () => 80_000_000_000,
        })).toBe(0);
      } finally { vi.restoreAllMocks(); }
      return lines.join('\n');
    };
    const elsewhere = await run({ present: false, root: null, foundElsewhere: spaced }, 'ok');
    expect(elsewhere).toContain(`cd '${spaced}'`);
    // The prose mention of the same path stays unquoted — only the command
    // argument is shell-quoted.
    expect(elsewhere).toContain(`one exists at ${spaced}`);
    expect(await run({ present: true, root: spaced }, 'unsafe')).toContain(`safe.directory '${spaced}'`);
  });

  it('does not run the gitRepo probe on join or leave', async () => {
    // gitRepo is a status-only read: the public-session verbs never spawn a
    // `git -C <root> rev-parse`, so a throwing seam would surface if either
    // reached.
    const boom = () => { throw new Error('gitRepo must not run on join/leave'); };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await cmdNodeContributor(['join', '--json'], { gitRepo: boom })).toBe(1);
      expect(await cmdNodeContributor(['leave', '--json'], { gitRepo: boom })).toBe(0);
    } finally { vi.restoreAllMocks(); }
  });

  it('reports tree — the checkout source-tree verdict — on status --json only beside a working checkout repo', async () => {
    // The seam owns the verdict verbatim; the field exists only when the
    // checkout resolved a present root AND gitRepo read 'ok' — every other
    // state has no repository git will operate in, so tree stays off the
    // reply rather than claiming a check that never ran.
    const checkout = async () => ({ present: true, root: '/work/phantom' });
    for (const tree of ['complete', 'sparse', 'partial', 'unknown'] as const) {
      const { out } = await statusJson({ checkout, tree: () => tree });
      expect(out).toMatchObject({ tree });
    }
    // A gitRepo verdict other than 'ok' means git cannot be trusted to
    // answer inside the checkout, so the tree read never runs and the
    // field stays absent even when the seam would report one.
    for (const gitRepo of ['unsafe', 'no-repo', 'blocked', 'unknown'] as const) {
      const { out } = await statusJson({ checkout, gitRepo: () => gitRepo, tree: () => 'sparse' });
      expect(out).not.toHaveProperty('tree');
    }
    const absent = await statusJson({
      checkout: async () => ({ present: false, root: null }), tree: () => 'sparse',
    });
    expect(absent.out).not.toHaveProperty('tree');
    const unreported = await statusJson({ checkout: async () => null, phmPublished: () => null, tree: () => 'sparse' });
    expect(unreported.out).not.toHaveProperty('tree');
    // The seam never fires without a resolved root or a working repo: a
    // throwing dep proves the gated paths never reach the probe.
    const boom = () => { throw new Error('tree must not run without a working checkout repo'); };
    for (const deps of [
      { checkout: async () => ({ present: false as const, root: null }), gitRepo: () => 'ok' as const },
      { checkout: async () => ({ present: true as const, root: null }), gitRepo: () => 'ok' as const },
      { checkout: async () => ({ present: true as const, root: '/co' }), gitRepo: () => 'unsafe' as const },
    ]) {
      const { code, out } = await statusJson({ ...deps, tree: boom });
      expect(code).toBe(0);
      expect(out).not.toHaveProperty('tree');
    }
  });

  it('prints the tree clause per verdict in text mode', async () => {
    const run = async (tree: 'complete' | 'sparse' | 'partial' | 'unknown',
      checkout: { present: boolean; root: string | null } | null = { present: true, root: '/work/phantom' }) => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
      try {
        expect(await cmdNodeContributor(['status'], {
          git: () => 'ok', gitIdentity: () => 'ok', npm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}),
          checkout: async () => checkout, phmPublished: () => null, gitRepo: () => 'ok', tree: () => tree, upstreamRemote: () => 'ok', forkRemote: () => 'ok', pushAuth: () => 'ok', originSync: () => 'current', disk: () => 80_000_000_000,
        })).toBe(0);
      } finally { vi.restoreAllMocks(); }
      return lines.join('\n');
    };
    const complete = await run('complete');
    expect(complete).toContain('carries the source-tree entries the documented commands run from');
    expect(complete).toContain('/work/phantom');
    const sparse = await run('sparse');
    expect(sparse).toContain('sparse clone missing source-tree entries');
    expect(sparse).toContain('git sparse-checkout disable');
    const partial = await run('partial');
    expect(partial).toContain('missing source-tree entries');
    expect(partial).toContain('sparse-checkout does not explain it');
    expect(partial).toContain('git clone https://github.com/ashlrai/phantom.git');
    expect(await run('unknown')).toContain('source-tree completeness could not be checked');
    // The clause stays silent when the field is absent — no checkout or no
    // working repo means no tree to read, so nothing prints even if a
    // verdict arrived.
    expect(await run('sparse', { present: false, root: null })).not.toContain('sparse clone');
    expect(await run('sparse', { present: false, root: null })).not.toContain('source-tree entries');
  });

  it('does not run the tree probe on join or leave', async () => {
    // tree is a status-only read: the public-session verbs never stat the
    // checkout's entries or spawn `git sparse-checkout list`, so a
    // throwing seam would surface if either reached.
    const boom = () => { throw new Error('tree must not run on join/leave'); };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await cmdNodeContributor(['join', '--json'], { tree: boom })).toBe(1);
      expect(await cmdNodeContributor(['leave', '--json'], { tree: boom })).toBe(0);
    } finally { vi.restoreAllMocks(); }
  });

  it('reports forkRemote — the checkout fork-remote verdict — on status --json only beside a working checkout repo', async () => {
    // The seam owns the verdict verbatim; the field exists only when the
    // checkout resolved a present root AND gitRepo read 'ok' — every other
    // state has no repository git will operate in, so forkRemote stays off
    // the reply rather than claiming a check that never ran.
    const checkout = async () => ({ present: true, root: '/work/phantom' });
    for (const forkRemote of ['ok', 'missing', 'unknown'] as const) {
      const { out } = await statusJson({ checkout, forkRemote: () => forkRemote });
      expect(out).toMatchObject({ forkRemote });
    }
    // A gitRepo verdict other than 'ok' means git cannot be trusted to
    // answer inside the checkout, so the remote read never runs and the
    // field stays absent even when the seam would report one.
    for (const gitRepo of ['unsafe', 'no-repo', 'blocked', 'unknown'] as const) {
      const { out } = await statusJson({ checkout, gitRepo: () => gitRepo, forkRemote: () => 'ok' });
      expect(out).not.toHaveProperty('forkRemote');
    }
    const absent = await statusJson({
      checkout: async () => ({ present: false, root: null }), forkRemote: () => 'ok',
    });
    expect(absent.out).not.toHaveProperty('forkRemote');
    const unreported = await statusJson({ checkout: async () => null, phmPublished: () => null, forkRemote: () => 'ok' });
    expect(unreported.out).not.toHaveProperty('forkRemote');
    // The seam never fires without a resolved root or a working repo: a
    // throwing dep proves the gated paths never reach the probe.
    const boom = () => { throw new Error('forkRemote must not run without a working checkout repo'); };
    for (const deps of [
      { checkout: async () => ({ present: false as const, root: null }), gitRepo: () => 'ok' as const },
      { checkout: async () => ({ present: true as const, root: null }), gitRepo: () => 'ok' as const },
      { checkout: async () => ({ present: true as const, root: '/co' }), gitRepo: () => 'unsafe' as const },
    ]) {
      const { code, out } = await statusJson({ ...deps, forkRemote: boom });
      expect(code).toBe(0);
      expect(out).not.toHaveProperty('forkRemote');
    }
  });

  it('prints the forkRemote clause per verdict in text mode', async () => {
    const run = async (forkRemote: 'ok' | 'missing' | 'unknown',
      checkout: { present: boolean; root: string | null } | null = { present: true, root: '/work/phantom' }) => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
      try {
        expect(await cmdNodeContributor(['status'], {
          git: () => 'ok', gitIdentity: () => 'ok', npm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}),
          checkout: async () => checkout, phmPublished: () => null, gitRepo: () => 'ok', tree: () => 'complete', upstreamRemote: () => 'ok', forkRemote: () => forkRemote, pushAuth: () => 'ok', originSync: () => 'current', disk: () => 80_000_000_000,
        })).toBe(0);
      } finally { vi.restoreAllMocks(); }
      return lines.join('\n');
    };
    const ok = await run('ok');
    expect(ok).toContain('pushes to a GitHub fork of ashlrai/phantom');
    expect(ok).toContain('git remote -v');
    const missing = await run('missing');
    expect(missing).toContain('No remote in this checkout pushes to a GitHub fork of ashlrai/phantom');
    expect(missing).toContain('git remote add fork https://github.com/<you>/phantom.git');
    const unknown = await run('unknown');
    expect(unknown).toContain('git remotes could not be read');
    expect(unknown).toContain('git remote -v');
    // The clause stays silent when the field is absent — no checkout or no
    // working repo means no remote set to read, so nothing prints even if
    // a verdict arrived.
    const absent = await run('ok', { present: false, root: null });
    expect(absent).not.toContain('GitHub fork of ashlrai/phantom');
    expect(absent).not.toContain('git remote add fork');
    expect(absent).not.toContain('git remotes could not be read');
  });

  it('does not run the forkRemote probe on join or leave', async () => {
    // forkRemote is a status-only read: the public-session verbs never
    // spawn a `git -C <root> remote -v`, so a throwing seam would surface
    // if either reached.
    const boom = () => { throw new Error('forkRemote must not run on join/leave'); };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await cmdNodeContributor(['join', '--json'], { forkRemote: boom })).toBe(1);
      expect(await cmdNodeContributor(['leave', '--json'], { forkRemote: boom })).toBe(0);
    } finally { vi.restoreAllMocks(); }
  });

  it('reports upstreamRemote — the checkout upstream-remote verdict — on status --json only beside a working checkout repo', async () => {
    // The seam owns the verdict verbatim; the field exists only when the
    // checkout resolved a present root AND gitRepo read 'ok' — every
    // other state has no repository git will operate in, so
    // upstreamRemote stays off the reply rather than claiming a check
    // that never ran.
    const checkout = async () => ({ present: true, root: '/work/phantom' });
    for (const upstreamRemote of ['ok', 'missing', 'unknown'] as const) {
      const { out } = await statusJson({ checkout, upstreamRemote: () => upstreamRemote });
      expect(out).toMatchObject({ upstreamRemote });
    }
    // A gitRepo verdict other than 'ok' means git cannot be trusted to
    // answer inside the checkout, so the remote read never runs and the
    // field stays absent even when the seam would report one.
    for (const gitRepo of ['unsafe', 'no-repo', 'blocked', 'unknown'] as const) {
      const { out } = await statusJson({ checkout, gitRepo: () => gitRepo, upstreamRemote: () => 'ok' });
      expect(out).not.toHaveProperty('upstreamRemote');
    }
    const absent = await statusJson({
      checkout: async () => ({ present: false, root: null }), upstreamRemote: () => 'ok',
    });
    expect(absent.out).not.toHaveProperty('upstreamRemote');
    const unreported = await statusJson({ checkout: async () => null, phmPublished: () => null, upstreamRemote: () => 'ok' });
    expect(unreported.out).not.toHaveProperty('upstreamRemote');
    // The seam never fires without a resolved root or a working repo: a
    // throwing dep proves the gated paths never reach the probe.
    const boom = () => { throw new Error('upstreamRemote must not run without a working checkout repo'); };
    for (const deps of [
      { checkout: async () => ({ present: false as const, root: null }), gitRepo: () => 'ok' as const },
      { checkout: async () => ({ present: true as const, root: null }), gitRepo: () => 'ok' as const },
      { checkout: async () => ({ present: true as const, root: '/co' }), gitRepo: () => 'unsafe' as const },
    ]) {
      const { code, out } = await statusJson({ ...deps, upstreamRemote: boom });
      expect(code).toBe(0);
      expect(out).not.toHaveProperty('upstreamRemote');
    }
  });

  it('prints the upstreamRemote clause per verdict in text mode', async () => {
    const run = async (upstreamRemote: 'ok' | 'missing' | 'unknown',
      checkout: { present: boolean; root: string | null } | null = { present: true, root: '/work/phantom' }) => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
      try {
        expect(await cmdNodeContributor(['status'], {
          git: () => 'ok', gitIdentity: () => 'ok', npm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', fork: () => 'unknown', providerSignIn: () => ({}),
          checkout: async () => checkout, phmPublished: () => null, gitRepo: () => 'ok', tree: () => 'complete', upstreamRemote: () => upstreamRemote, forkRemote: () => 'ok', pushAuth: () => 'ok', originSync: () => 'current', disk: () => 80_000_000_000,
        })).toBe(0);
      } finally { vi.restoreAllMocks(); }
      return lines.join('\n');
    };
    const ok = await run('ok');
    expect(ok).toContain('`origin` remote fetches the canonical ashlrai/phantom repository');
    const missing = await run('missing');
    expect(missing).toContain('`origin` remote does not fetch the canonical ashlrai/phantom repository');
    expect(missing).toContain('git remote rename origin fork && git remote add origin https://github.com/ashlrai/phantom.git');
    // The fix must cover every 'missing' layout, not just a fork `origin` —
    // `git remote rename origin fork` errors when no `origin` exists, so the
    // clause names `git remote -v` first and maps each layout to its command.
    expect(missing).toContain('git remote -v');
    expect(missing).toContain('git remote rename <that-remote> origin');
    expect(missing).toContain('git remote set-url origin https://github.com/ashlrai/phantom.git');
    expect(missing).toContain('git remote add origin https://github.com/ashlrai/phantom.git');
    const unknown = await run('unknown');
    expect(unknown).toContain('git remotes could not be fully read');
    expect(unknown).toContain('git remote -v');
    // The clause stays silent when the field is absent — no checkout or no
    // working repo means no remote set to read, so nothing prints even if
    // a verdict arrived.
    const absent = await run('ok', { present: false, root: null });
    expect(absent).not.toContain('canonical ashlrai/phantom repository');
    expect(absent).not.toContain('git remote rename origin fork');
    expect(absent).not.toContain('git remotes could not be fully read');
  });

  it('does not run the upstreamRemote probe on join or leave', async () => {
    // upstreamRemote is a status-only read: the public-session verbs never
    // spawn a `git -C <root> remote -v`, so a throwing seam would surface
    // if either reached.
    const boom = () => { throw new Error('upstreamRemote must not run on join/leave'); };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await cmdNodeContributor(['join', '--json'], { upstreamRemote: boom })).toBe(1);
      expect(await cmdNodeContributor(['leave', '--json'], { upstreamRemote: boom })).toBe(0);
    } finally { vi.restoreAllMocks(); }
  });

  it('reports disk — the home filesystem\'s free-space verdict — on status --json', async () => {
    // The dep seam owns the byte reading; contributorDisk projects it to
    // {freeBytes, verdict} against the pool's 20 GB floor — the same bound
    // capacity admission holds jobs under, so 'low' names the space before
    // `npm ci` or a clone hits ENOSPC on an otherwise all-green machine.
    const ok = await statusJson({ disk: () => 80_000_000_000 });
    expect(ok.out).toMatchObject({ verb: 'status', disk: { freeBytes: 80_000_000_000, verdict: 'ok' } });
    const low = await statusJson({ disk: () => 5_000_000_000 });
    expect(low.out).toMatchObject({ disk: { freeBytes: 5_000_000_000, verdict: 'low' } });
    const unknown = await statusJson({ disk: () => null });
    expect(unknown.out).toMatchObject({ disk: { freeBytes: null, verdict: 'unknown' } });
  });

  it('defaults disk to the real statfs probe on the home filesystem', async () => {
    // No disk seam: probeDiskFree statfs's os.homedir() — relocated to the
    // scratch HOME by the suite setup — and the verdict is always present,
    // never an 'unknown' the field cannot carry: a real reading or the
    // measured-unknown {freeBytes:null}.
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      expect(await cmdNodeContributor(['status', '--json'],
        { git: () => 'ok', gitIdentity: () => 'ok', npm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}), checkout: async () => null, phmPublished: () => null })).toBe(0);
    } finally { vi.restoreAllMocks(); }
    const disk = (JSON.parse(lines.at(-1)!) as Record<string, unknown>)['disk'] as Record<string, unknown>;
    expect(['ok', 'low', 'unknown']).toContain(disk['verdict']);
    if (disk['verdict'] === 'unknown') expect(disk['freeBytes']).toBeNull();
    else expect(disk['freeBytes']).toEqual(expect.any(Number));
  });

  it('prints the disk clause per verdict in text mode', async () => {
    const run = async (disk: number | null) => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
      try {
        expect(await cmdNodeContributor(['status'], {
          git: () => 'ok', gitIdentity: () => 'ok', npm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}),
          checkout: async () => null, phmPublished: () => null, disk: () => disk,
        })).toBe(0);
      } finally { vi.restoreAllMocks(); }
      return lines.join('\n');
    };
    const ok = await run(80_000_000_000);
    expect(ok).toContain('Free disk on this machine\'s home filesystem is about 80 GB');
    expect(ok).toContain('20 GB floor');
    const low = await run(5_000_000_000);
    expect(low).toContain('only about 5 GB');
    expect(low).toContain('free space before');
    expect(low).toContain('disk-pressure');
    const unknown = await run(null);
    expect(unknown).toContain('could not be measured');
    expect(unknown).toContain('ENOSPC');
  });

  it('does not run the disk probe on join or leave', async () => {
    // disk is a status-only read: the public-session verbs never statfs the
    // home filesystem, so a throwing seam would surface if either reached.
    const boom = () => { throw new Error('disk must not run on join/leave'); };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await cmdNodeContributor(['join', '--json'], { disk: boom })).toBe(1);
      expect(await cmdNodeContributor(['leave', '--json'], { disk: boom })).toBe(0);
    } finally { vi.restoreAllMocks(); }
  });

  it('reports memory — the host memory-headroom verdict — on status --json', async () => {
    // The dep seam owns the platform reading; contributorMemory projects it
    // through the pool's own assessHostHeadroom floor — pressureLevel 1
    // admits, 2 and 4 hold — so 'pressure' names the headroom before
    // `npm ci`, a test run or verify-changed.mjs thrashes on an otherwise
    // all-green machine.
    const ok = await statusJson({ memory: () => ({ freePercent: 55.4, swapGb: 0.5, pressureLevel: 1 }) });
    expect(ok.out).toMatchObject({ verb: 'status', memory: { freePercent: 55.4, pressureLevel: 1, verdict: 'ok' } });
    const warning = await statusJson({ memory: () => ({ freePercent: 12.2, swapGb: 4, pressureLevel: 2 }) });
    expect(warning.out).toMatchObject({ memory: { freePercent: 12.2, pressureLevel: 2, verdict: 'pressure' } });
    const critical = await statusJson({ memory: () => ({ freePercent: 3, swapGb: 18, pressureLevel: 4 }) });
    expect(critical.out).toMatchObject({ memory: { freePercent: 3, pressureLevel: 4, verdict: 'pressure' } });
    const unknown = await statusJson({ memory: () => null });
    expect(unknown.out).toMatchObject({ memory: { freePercent: null, pressureLevel: null, verdict: 'unknown' } });
  });

  it('defaults memory to the real platform headroom probe on status', async () => {
    // No memory seam: probeMemoryHeadroom reads this host's real telemetry
    // through allocatableMemoryHeadroom — relocated HOME does not move it,
    // so the verdict is always present, never an 'unknown' the field
    // cannot carry: a real reading or the measured-unknown nulls.
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      expect(await cmdNodeContributor(['status', '--json'],
        { git: () => 'ok', gitIdentity: () => 'ok', npm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}), checkout: async () => null, phmPublished: () => null, disk: () => 80_000_000_000 })).toBe(0);
    } finally { vi.restoreAllMocks(); }
    const memory = (JSON.parse(lines.at(-1)!) as Record<string, unknown>)['memory'] as Record<string, unknown>;
    expect(['ok', 'pressure', 'unknown']).toContain(memory['verdict']);
    if (memory['verdict'] === 'unknown') {
      expect(memory['freePercent']).toBeNull();
      expect(memory['pressureLevel']).toBeNull();
    } else {
      expect(memory['freePercent']).toEqual(expect.any(Number));
      expect([1, 2, 4]).toContain(memory['pressureLevel']);
    }
  });

  it('prints the memory clause per verdict in text mode', async () => {
    const run = async (memory: { freePercent: number; swapGb: number; pressureLevel: 1 | 2 | 4 } | null) => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
      try {
        expect(await cmdNodeContributor(['status'], {
          git: () => 'ok', gitIdentity: () => 'ok', npm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}),
          checkout: async () => null, phmPublished: () => null, disk: () => 80_000_000_000, memory: () => memory,
        })).toBe(0);
      } finally { vi.restoreAllMocks(); }
      return lines.join('\n');
    };
    const ok = await run({ freePercent: 55.4, swapGb: 0, pressureLevel: 1 });
    expect(ok).toContain('Memory headroom on this machine is normal');
    expect(ok).toContain('55% of RAM allocatable');
    expect(ok).toContain('pressure level 1');
    const pressure = await run({ freePercent: 12.2, swapGb: 4, pressureLevel: 2 });
    expect(pressure).toContain('Memory pressure on this machine is high');
    expect(pressure).toContain('level 2');
    expect(pressure).toContain('close memory-heavy apps');
    expect(pressure).toContain('memory-pressure');
    const critical = await run({ freePercent: 3, swapGb: 18, pressureLevel: 4 });
    expect(critical).toContain('level 4');
    const unknown = await run(null);
    expect(unknown).toContain('could not be measured');
    expect(unknown).toContain('verify-changed.mjs');
  });

  it('does not run the memory probe on join or leave', async () => {
    // memory is a status-only read: the public-session verbs never read the
    // host's memory telemetry, so a throwing seam would surface if either
    // reached.
    const boom = () => { throw new Error('memory must not run on join/leave'); };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await cmdNodeContributor(['join', '--json'], { memory: boom })).toBe(1);
      expect(await cmdNodeContributor(['leave', '--json'], { memory: boom })).toBe(0);
    } finally { vi.restoreAllMocks(); }
  });

  it('reports capacity — the compute offer — on status --json', async () => {
    // The capacity seam owns the whole {slots, ramBytes, held} read, the
    // same shape `phm node pool status --json` emits: held null offers the
    // slots a join starts from, a held code names why it offers nothing.
    const ok = await statusJson({ capacity: () => ({ slots: 6, ramBytes: 32 * 1024 ** 3, held: null }) });
    expect(ok.out).toMatchObject({ verb: 'status', capacity: { slots: 6, ramBytes: 32 * 1024 ** 3, held: null } });
    const held = await statusJson({ capacity: () => ({ slots: 0, ramBytes: 8 * 1024 ** 3, held: 'memory-pressure' }) });
    expect(held.out).toMatchObject({ capacity: { slots: 0, held: 'memory-pressure' } });
    // Advisory like gitVersion: the offer rides --json beside the verdicts
    // but never enters `readiness` or gates nextStep — offering compute is
    // optional, so a held offer must not read as a contribution blocker.
    expect(JSON.stringify(held.out['blockers'])).not.toContain('capacity');
  });

  it('derives capacity from the same memory and disk readings status already pays for', async () => {
    // No capacity seam: assessNodeCapacity(totalmem(), memory, disk) folds
    // the resolved probes — a pressure-level-4 memory reading holds the
    // offer under the pool's own floor whatever this machine's RAM reads.
    const { out } = await statusJson({ memory: () => ({ freePercent: 3, swapGb: 18, pressureLevel: 4 }) });
    expect(out).toMatchObject({ capacity: { slots: 0, held: 'memory-pressure' } });
    // And the healthy default the other statusJson tests ride: pressure
    // level 1 plus the above-floor disk seam leaves the offer unheld on any
    // machine with RAM to spare — slots is the machine's own count, so only
    // its shape is pinned.
    const ok = await statusJson();
    const capacity = ok.out['capacity'] as { slots: number; held: string | null };
    expect(Number.isSafeInteger(capacity.slots)).toBe(true);
    expect(capacity.slots).toBeGreaterThanOrEqual(0);
    expect(capacity.held === null || typeof capacity.held === 'string').toBe(true);
  });

  it('leaves capacity unreported when its probe cannot run', async () => {
    const { out } = await statusJson({ capacity: () => null });
    expect(out['capacity']).toBeUndefined();
  });

  it('prints the capacity clause per verdict in text mode', async () => {
    const run = async (capacity: NodeCapacity | null) => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
      try {
        expect(await cmdNodeContributor(['status'], {
          git: () => 'ok', gitIdentity: () => 'ok', npm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}),
          checkout: async () => null, phmPublished: () => null, disk: () => 80_000_000_000,
          memory: () => ({ freePercent: 55, swapGb: 0, pressureLevel: 1 }), capacity: () => capacity,
        })).toBe(0);
      } finally { vi.restoreAllMocks(); }
      return lines.join('\n');
    };
    const ok = await run({ slots: 6, ramBytes: 32 * 1024 ** 3, held: null });
    expect(ok).toContain('Compute capacity on this machine offers 6 slots');
    expect(ok).toContain('could take compute work today');
    const held = await run({ slots: 0, ramBytes: 8 * 1024 ** 3, held: 'memory-pressure' });
    expect(held).toContain('Compute capacity on this machine is held (memory pressure)');
    expect(held).toContain('offers no slots until the hold clears');
    const unknown = await run(null);
    expect(unknown).not.toContain('Compute capacity');
  });

  it('does not run the capacity probe on join or leave', async () => {
    // capacity is a status-only read: the public-session verbs never assess
    // this machine's compute offer, so a throwing seam would surface if
    // either reached.
    const boom = () => { throw new Error('capacity must not run on join/leave'); };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await cmdNodeContributor(['join', '--json'], { capacity: boom })).toBe(1);
      expect(await cmdNodeContributor(['leave', '--json'], { capacity: boom })).toBe(0);
    } finally { vi.restoreAllMocks(); }
  });

  it('starts the async status probes before the spawnSync chain runs', async () => {
    // The four probes whose default does real async I/O — the local-registry
    // read, the github.com and api.github.com fetches and the checkout walk —
    // are independent of every ungated probe, so status starts them before
    // the first await and lets their I/O overlap the spawnSync chain
    // (`git --version`, the config reads, `npm`/`pnpm --version`, `npm
    // ping`, `gh auth status`) instead of queueing serially behind it —
    // the first-run readiness read no longer pays every probe's latency
    // summed. Recording seam invocations proves the start: each async
    // probe must already have run by the time the first synchronous probe
    // (git's seam) does, and each verdict must still land on the row.
    const calls: string[] = [];
    const { code, out } = await statusJson({
      localNodes: async () => { calls.push('localNodes'); return []; },
      githubGit: async () => { calls.push('githubGit'); return 'ok' as const; },
      githubApi: async () => { calls.push('githubApi'); return 'ok' as const; },
      checkout: async () => { calls.push('checkout'); return null; },
      git: () => { calls.push('git'); return 'ok' as const; },
      npmRegistry: () => { calls.push('npmRegistry'); return 'ok' as const; },
    });
    expect(code).toBe(0);
    const firstSync = calls.indexOf('git');
    expect(firstSync).toBeGreaterThan(-1);
    for (const name of ['localNodes', 'githubGit', 'githubApi', 'checkout']) {
      expect(calls.filter(c => c === name)).toHaveLength(1);
      expect(calls.indexOf(name)).toBeLessThan(firstSync);
    }
    expect(out).toMatchObject({ localNodes: [], githubGit: 'ok', githubApi: 'ok', checkout: null });
  });
});

describe('local-model lane state on contributor status', () => {
  const GiB = 1024 ** 3;
  /** A fetch stub that rejects the way undici does when nothing listens on
   *  the oMLX port: TypeError('fetch failed') with the system error under
   *  .cause — the same shape node-local-lanes.test.ts stubs. */
  const refusedFetch = () => vi.fn(async () => {
    throw Object.assign(new TypeError('fetch failed'),
      { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8000'), { code: 'ECONNREFUSED' }) });
  });
  const okHeadroom = () => ({ freePercent: 60, swapGb: 0, pressureLevel: 1 as const });
  /** The lane deps `phm node lanes`/`join` take, pinned to a scratch config
   *  path and a 16 GB Apple-Silicon plan — the same fixture shape
   *  node-local-lanes.test.ts uses, so a state asserted here is the state
   *  those surfaces would report on the same machine. The cli seam finds
   *  no executable at any candidate path, so a proven-down endpoint's fix
   *  deterministically names the commissioning install, never this host's
   *  real omlx. */
  const laneDeps = (over: Partial<LocalLaneProbeDeps> = {}): LocalLaneProbeDeps => ({
    configPath: join(dir, 'local-lanes.json'), totalBytes: () => 16 * GiB,
    platform: 'darwin', arch: 'arm64', headroom: okHeadroom,
    endpoint: { fetch: refusedFetch() as unknown as typeof fetch },
    cli: { executable: () => false }, ...over,
  });
  const enableLanes = () => writeFileSync(join(dir, 'local-lanes.json'), JSON.stringify({ schemaVersion: 1, enabled: true }));

  it('reports localLaneInit — the sign-in-free compute path — when a supported machine has no local-lanes.json', async () => {
    // The readiness read's biggest first-run gap: a Mac with no provider
    // sign-ins and no local-lanes.json yet can still serve omlx caps with
    // zero credentials, but every other verdict reads signed-out/absent.
    // localLaneInit names the one command that enables the path — the same
    // field the bare join reply carries.
    const { code, out } = await statusJson({ localLanes: laneDeps() });
    expect(code).toBe(0);
    expect(out['localLaneInit']).toBe('phm node lanes --init');
    expect(out['localLanes']).toBeUndefined();
  });

  it('reports neither lane field on an unsupported platform with no config', async () => {
    // `phm node lanes --init` is not the fix on a machine oMLX cannot run
    // on, so the reply stays silent rather than name a dead end — the same
    // silence the join reply keeps.
    const { out } = await statusJson({ localLanes: laneDeps({ platform: 'linux' }) });
    expect(out['localLanes']).toBeUndefined();
    expect(out['localLaneInit']).toBeUndefined();
  });

  it('reports neither lane field when local-lanes.json disables the lane', async () => {
    // An explicit {"enabled":false} is a configured choice, not an absent
    // file — no init hint, and the plan's 'disabled' backoff is not a
    // 'held' state worth a clause.
    writeFileSync(join(dir, 'local-lanes.json'), JSON.stringify({ schemaVersion: 1, enabled: false }));
    const { out } = await statusJson({ localLanes: laneDeps() });
    expect(out['localLanes']).toBeUndefined();
    expect(out['localLaneInit']).toBeUndefined();
  });

  it('reports localLanes invalid with the parse error and the phm node lanes fix', async () => {
    // A malformed file is the one config state that silently costs the node
    // its lane caps at join — status names the broken file instead of
    // letting it look never-configured.
    writeFileSync(join(dir, 'local-lanes.json'), 'not json');
    const { out } = await statusJson({ localLanes: laneDeps() });
    expect(out['localLanes']).toEqual({
      state: 'invalid', error: expect.stringContaining('not valid JSON'), fix: 'Run: phm node lanes',
    });
    expect(out['localLaneInit']).toBeUndefined();
  });

  it('reports localLanes advertised — model, slots, caps — with the endpoint and cli verdicts', async () => {
    // The deps() endpoint stub refuses the way an absent oMLX server does:
    // advertised caps that cannot serve jobs yet read 'down', never 'up' —
    // the same honesty check `phm node lanes` and the join reply run. The
    // cli stub finds no `omlx` executable, so the reply carries 'missing' —
    // the verdict the install-first fix reads.
    enableLanes();
    const { out } = await statusJson({ localLanes: laneDeps() });
    expect(out['localLanes']).toEqual({
      state: 'advertised',
      model: 'qwen2.5-coder-7b-instruct-4bit',
      slots: 2,
      caps: ['omlx', 'omlx-work'],
      endpoint: 'down',
      cli: 'missing',
    });
    expect(out['localLaneInit']).toBeUndefined();
  });

  it('reports the endpoint verdict the probe proves — up and unknown included', async () => {
    enableLanes();
    const upFetch = vi.fn(async () => new Response(JSON.stringify({ data: [{ id: 'm' }] }), { status: 200 }));
    let r = await statusJson({ localLanes: laneDeps({ endpoint: { fetch: upFetch as unknown as typeof fetch } }) });
    expect((r.out['localLanes'] as { endpoint?: string }).endpoint).toBe('up');
    const unknownFetch = vi.fn(async () => new Response('nope', { status: 503 }));
    r = await statusJson({ localLanes: laneDeps({ endpoint: { fetch: unknownFetch as unknown as typeof fetch } }) });
    expect((r.out['localLanes'] as { endpoint?: string }).endpoint).toBe('unknown');
  });

  it('reports localLanes held with the plan\'s backoff reason', async () => {
    // An enabled config under kernel memory pressure holds the lane: the
    // node could not serve the caps right now, and the reply says why
    // instead of reading as never-configured.
    enableLanes();
    const { out } = await statusJson({ localLanes: laneDeps({
      headroom: () => ({ freePercent: 60, swapGb: 0, pressureLevel: 4 as const }),
    }) });
    expect(out['localLanes']).toEqual({ state: 'held', reason: expect.stringContaining('memory') });
  });

  it('reports neither lane field when the lane probe itself fails', async () => {
    // A headroom reader that throws takes the whole plan probe down —
    // probeLocalLanePlan's never-throw contract degrades it to null, and
    // status reports nothing rather than claiming a check that never ran.
    enableLanes();
    const { out } = await statusJson({ localLanes: laneDeps({
      headroom: () => { throw new Error('telemetry down'); },
    }) });
    expect(out['localLanes']).toBeUndefined();
    expect(out['localLaneInit']).toBeUndefined();
  });

  it('defaults the lane probe to this machine\'s real local-lanes state', async () => {
    // An empty deps object runs the real probeLocalLanePlan over the
    // scratch $ASHLR_HOME — whatever this host's platform and config say,
    // the fields are either absent (unsupported platform, disabled or
    // absent config) or a well-formed reply; never a fabricated verdict.
    const { code, out } = await statusJson({ localLanes: {} });
    expect(code).toBe(0);
    if (out['localLaneInit'] !== undefined) expect(out['localLaneInit']).toBe('phm node lanes --init');
    const lanes = out['localLanes'] as { state?: string } | undefined;
    if (lanes !== undefined) expect(['invalid', 'advertised', 'held']).toContain(lanes.state);
  });

  it('does not run the lane probe on join or leave', async () => {
    // The lane read is a status-only probe: contributor join is the
    // not-deployed stub and leave revokes nothing, so an enabled config's
    // fields stay off their replies even though status would report them.
    enableLanes();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await cmdNodeContributor(['join', '--json'], { localLanes: laneDeps() })).toBe(1);
      expect(await cmdNodeContributor(['leave', '--json'], { localLanes: laneDeps() })).toBe(0);
    } finally { vi.restoreAllMocks(); }
  });

  it('prints the local-lane clause per state in text mode', async () => {
    const text = async (deps: ContributorDeps = {}) => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
      try {
        expect(await cmdNodeContributor(['status'], {
          git: () => 'ok', gitIdentity: () => 'ok', gitSigning: () => 'ok', npm: () => 'ok', pnpm: () => 'ok',
          npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok',
          ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}), checkout: async () => null,
          phmPublished: () => null, gitRepo: () => 'ok', tree: () => 'complete', upstreamRemote: () => 'ok', forkRemote: () => 'ok',
          pushAuth: () => 'ok', originSync: () => 'current', disk: () => 80_000_000_000,
          memory: () => ({ freePercent: 55, swapGb: 0, pressureLevel: 1 }), ...deps,
        })).toBe(0);
      } finally { vi.restoreAllMocks(); }
      return lines.join('\n');
    };
    // No config on a supported machine: the init hint names the
    // sign-in-free path in plain words.
    expect(await text({ localLanes: laneDeps() })).toContain('local model lanes with no provider sign-in');
    expect(await text({ localLanes: laneDeps() })).toContain('phm node lanes --init');
    // Advertised with a refused endpoint and no `omlx` CLI: the clause
    // names the caps and the install-first fix, never reads them as
    // verified capacity.
    enableLanes();
    const advertised = await text({ localLanes: laneDeps() });
    expect(advertised).toContain('Local model lanes advertised: omlx, omlx-work');
    expect(advertised).toContain('until the `omlx` CLI is installed and `omlx serve` runs');
    // Held and invalid name their reasons; a disabled config and an
    // unsupported platform print no lane clause at all.
    writeFileSync(join(dir, 'local-lanes.json'), 'not json');
    expect(await text({ localLanes: laneDeps() })).toContain('Local model lanes not advertised');
    writeFileSync(join(dir, 'local-lanes.json'), JSON.stringify({ schemaVersion: 1, enabled: true }));
    expect(await text({ localLanes: laneDeps({ headroom: () => ({ freePercent: 60, swapGb: 0, pressureLevel: 4 as const }) }) }))
      .toContain('enabled but not advertised');
    writeFileSync(join(dir, 'local-lanes.json'), JSON.stringify({ schemaVersion: 1, enabled: false }));
    expect(await text({ localLanes: laneDeps() })).not.toContain('Local model lanes');
    expect(await text({ localLanes: laneDeps({ platform: 'linux' }) })).not.toContain('local model lanes');
  });

  it('marks a joined node\'s advertised local caps stale when the plan produces none', async () => {
    // Caps are join-time state: a node that advertised omlx lanes keeps them
    // after local-lanes.json is gone or the plan backs off. The default
    // unsupported-platform probe produces no caps, so the node's advertised
    // omlx set reads 'stale' — the verdict `phm node lanes` prints per node.
    new DriveNodes(new LocalNodesStore(nodesDir()))
      .join('mini-8gb', { owners: ['mason'], caps: ['build', 'omlx', 'omlx-work'] });
    const { out } = await statusJson();
    expect(out['localNodes']).toEqual([expect.objectContaining({
      nodeId: 'mini-8gb', lanes: ['build', 'omlx', 'omlx-work'], localLaneState: 'stale',
    })]);
  });

  it('marks a joined node\'s advertised local caps differs when the plan produces a different set', async () => {
    // The enabled 16 GB plan advertises ['omlx','omlx-work']; a node that
    // joined advertising only ['omlx'] reads 'differs' — a re-join picks up
    // the cap it lacks.
    enableLanes();
    new DriveNodes(new LocalNodesStore(nodesDir()))
      .join('mini-8gb', { owners: ['mason'], caps: ['build', 'omlx'] });
    const { out } = await statusJson({ localLanes: laneDeps() });
    expect(out['localNodes']).toEqual([expect.objectContaining({
      nodeId: 'mini-8gb', localLaneState: 'differs',
    })]);
  });

  it('keeps localLaneState absent when the advertised local caps match the plan', async () => {
    // 'current' is the unremarkable match — the node advertises exactly the
    // set the plan produces, so the field stays absent rather than reading
    // as a verdict.
    enableLanes();
    new DriveNodes(new LocalNodesStore(nodesDir()))
      .join('mini-8gb', { owners: ['mason'], caps: ['build', 'omlx', 'omlx-work'] });
    const { out } = await statusJson({ localLanes: laneDeps() });
    const node = (out['localNodes'] as Record<string, unknown>[])[0]!;
    expect(node).not.toHaveProperty('localLaneState');
  });

  it('keeps localLaneState absent under a transient memory-pressure hold', async () => {
    // A passing memory-pressure hold is designed behavior, not staleness:
    // the plan produces no caps but the node keeping its advertised set is
    // correct, so 'transient' attaches nothing.
    enableLanes();
    new DriveNodes(new LocalNodesStore(nodesDir()))
      .join('mini-8gb', { owners: ['mason'], caps: ['build', 'omlx'] });
    const { out } = await statusJson({ localLanes: laneDeps({
      headroom: () => ({ freePercent: 60, swapGb: 0, pressureLevel: 4 as const }),
    }) });
    const node = (out['localNodes'] as Record<string, unknown>[])[0]!;
    expect(node).not.toHaveProperty('localLaneState');
  });

  it('keeps localLaneState absent on an expired node — its rejoin already refreshes caps', async () => {
    // An expired session's recovery names the profile-restoring rejoin, which
    // re-derives caps anyway, so the staleness flag would repeat a fix the
    // row already carries.
    new DriveNodes(new LocalNodesStore(nodesDir()), { now: () => 0 })
      .join('old-box', { owners: ['mason'], caps: ['build', 'omlx'] });
    const { out } = await statusJson();
    const node = (out['localNodes'] as Record<string, unknown>[])[0]!;
    expect(node).toMatchObject({ nodeId: 'old-box', sessionLive: false });
    expect(node).not.toHaveProperty('localLaneState');
  });

  it('keeps localLaneState absent when the lane probe itself fails', async () => {
    // An enabled config whose headroom read throws takes the whole plan probe
    // down — probeLocalLanePlan's never-throw contract degrades it to null,
    // and the staleness cross-check marks nothing rather than guessing.
    enableLanes();
    new DriveNodes(new LocalNodesStore(nodesDir()))
      .join('mini-8gb', { owners: ['mason'], caps: ['build', 'omlx'] });
    const { out } = await statusJson({ localLanes: laneDeps({
      headroom: () => { throw new Error('telemetry down'); },
    }) });
    const node = (out['localNodes'] as Record<string, unknown>[])[0]!;
    expect(node).not.toHaveProperty('localLaneState');
  });

  it('marks localLaneEndpoint down on a node whose advertised local caps the plan still produces', async () => {
    // The plan-drift read stays quiet — the node advertises exactly the caps
    // the enabled 16 GB plan produces — but caps are join-time state and the
    // endpoint is machine state: `omlx serve` stopped (or never started)
    // after the join, so the refused loopback probe marks the row 'down' —
    // the dishonest-capacity verdict localLaneState cannot see.
    enableLanes();
    new DriveNodes(new LocalNodesStore(nodesDir()))
      .join('mini-8gb', { owners: ['mason'], caps: ['build', 'omlx', 'omlx-work'] });
    const { out } = await statusJson({ localLanes: laneDeps() });
    const node = (out['localNodes'] as Record<string, unknown>[])[0]!;
    expect(node).not.toHaveProperty('localLaneState');
    expect(node).toMatchObject({ nodeId: 'mini-8gb', localLaneEndpoint: 'down' });
  });

  it('marks localLaneEndpoint down even while a transient hold keeps the plan quiet', async () => {
    // A passing memory-pressure hold is the designed keep-caps behavior:
    // localLaneState attaches nothing ('transient'), but the endpoint leg is
    // independent of the plan — the refused probe still proves the
    // advertised caps cannot serve, so the row marks 'down' where the plan
    // read stayed silent. This is the case the lane-reply endpoint cannot
    // cover: the plan held, so localLanes never advertised and its own
    // endpoint field was never paid.
    enableLanes();
    new DriveNodes(new LocalNodesStore(nodesDir()))
      .join('mini-8gb', { owners: ['mason'], caps: ['build', 'omlx'] });
    const { out } = await statusJson({ localLanes: laneDeps({
      headroom: () => ({ freePercent: 60, swapGb: 0, pressureLevel: 4 as const }),
    }) });
    const node = (out['localNodes'] as Record<string, unknown>[])[0]!;
    expect(node).not.toHaveProperty('localLaneState');
    expect(node).toMatchObject({ localLaneEndpoint: 'down' });
  });

  it('keeps localLaneEndpoint absent when the endpoint answers or cannot be judged', async () => {
    // 'up' serves and 'unknown' is a check that could not complete — neither
    // is a proven dead lane, so the field stays absent on both.
    enableLanes();
    new DriveNodes(new LocalNodesStore(nodesDir()))
      .join('mini-8gb', { owners: ['mason'], caps: ['build', 'omlx', 'omlx-work'] });
    const upFetch = vi.fn(async () => new Response(JSON.stringify({ data: [{ id: 'm' }] }), { status: 200 }));
    let r = await statusJson({ localLanes: laneDeps({ endpoint: { fetch: upFetch as unknown as typeof fetch } }) });
    expect((r.out['localNodes'] as Record<string, unknown>[])[0]!).not.toHaveProperty('localLaneEndpoint');
    const unknownFetch = vi.fn(async () => new Response('nope', { status: 503 }));
    r = await statusJson({ localLanes: laneDeps({ endpoint: { fetch: unknownFetch as unknown as typeof fetch } }) });
    expect((r.out['localNodes'] as Record<string, unknown>[])[0]!).not.toHaveProperty('localLaneEndpoint');
  });

  it('keeps localLaneEndpoint absent on an expired node — and never probes one', async () => {
    // An expired session's recovery re-join re-advertises caps regardless,
    // the same skip localLaneState applies — and with no session-live node
    // advertising a local cap the endpoint probe is never paid at all.
    new DriveNodes(new LocalNodesStore(nodesDir()), { now: () => 0 })
      .join('old-box', { owners: ['mason'], caps: ['build', 'omlx'] });
    const endpointSpy = vi.fn(async () => new Response('nope', { status: 503 }));
    const { out } = await statusJson({ localLanes: {
      platform: 'linux', configPath: join(dir, 'absent-local-lanes.json'),
      endpoint: { fetch: endpointSpy as unknown as typeof fetch },
    } });
    const node = (out['localNodes'] as Record<string, unknown>[])[0]!;
    expect(node).toMatchObject({ nodeId: 'old-box', sessionLive: false });
    expect(node).not.toHaveProperty('localLaneEndpoint');
    expect(endpointSpy).not.toHaveBeenCalled();
  });

  it('never pays the endpoint probe for a node advertising no local-model cap', async () => {
    // A registry whose live nodes claim no omlx-family cap costs the read
    // nothing: the probe runs only when a session-live node actually
    // advertises one, so an all-provider fleet never dials the loopback port.
    new DriveNodes(new LocalNodesStore(nodesDir()))
      .join('plain-box', { owners: ['mason'], caps: ['build', 'codex'] });
    const endpointSpy = vi.fn(async () => new Response('nope', { status: 503 }));
    const { out } = await statusJson({ localLanes: {
      platform: 'linux', configPath: join(dir, 'absent-local-lanes.json'),
      endpoint: { fetch: endpointSpy as unknown as typeof fetch },
    } });
    const node = (out['localNodes'] as Record<string, unknown>[])[0]!;
    expect(node).toMatchObject({ nodeId: 'plain-box' });
    expect(node).not.toHaveProperty('localLaneEndpoint');
    expect(endpointSpy).not.toHaveBeenCalled();
  });

  it('prints the localLaneEndpoint clause in text mode', async () => {
    const text = async (deps: ContributorDeps = {}) => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
      try {
        expect(await cmdNodeContributor(['status'], {
          git: () => 'ok', gitIdentity: () => 'ok', gitSigning: () => 'ok', npm: () => 'ok', pnpm: () => 'ok',
          npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok',
          ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}), checkout: async () => null,
          phmPublished: () => null, gitRepo: () => 'ok', tree: () => 'complete', upstreamRemote: () => 'ok', forkRemote: () => 'ok',
          pushAuth: () => 'ok', originSync: () => 'current', disk: () => 80_000_000_000,
          memory: () => ({ freePercent: 55, swapGb: 0, pressureLevel: 1 }), ...deps,
        })).toBe(0);
      } finally { vi.restoreAllMocks(); }
      return lines.join('\n');
    };
    // The plan matches the advertised caps, so only the endpoint leg can
    // mark the node row — and it does: the refused probe names the dead
    // lane in plain words on the same line the staleness clause would use.
    enableLanes();
    new DriveNodes(new LocalNodesStore(nodesDir()))
      .join('mini-8gb', { owners: ['mason'], caps: ['build', 'omlx', 'omlx-work'] });
    const out = await text({ localLanes: laneDeps() });
    expect(out).toContain('mini-8gb');
    expect(out).toContain('local lanes cannot serve — no oMLX server answered on this machine');
  });

  it('prints the local-lane staleness clause per verdict in text mode', async () => {
    const text = async (deps: ContributorDeps = {}) => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
      try {
        expect(await cmdNodeContributor(['status'], {
          git: () => 'ok', gitIdentity: () => 'ok', gitSigning: () => 'ok', npm: () => 'ok', pnpm: () => 'ok',
          npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok',
          ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}), checkout: async () => null,
          phmPublished: () => null, gitRepo: () => 'ok', tree: () => 'complete', upstreamRemote: () => 'ok', forkRemote: () => 'ok',
          pushAuth: () => 'ok', originSync: () => 'current', disk: () => 80_000_000_000,
          memory: () => ({ freePercent: 55, swapGb: 0, pressureLevel: 1 }), ...deps,
        })).toBe(0);
      } finally { vi.restoreAllMocks(); }
      return lines.join('\n');
    };
    // 'stale': an absent config on a supported machine produces no caps, so a
    // node still advertising omlx reads "the plan no longer produces".
    new DriveNodes(new LocalNodesStore(nodesDir()))
      .join('mini-8gb', { owners: ['mason'], caps: ['build', 'omlx'] });
    const stale = await text({ localLanes: laneDeps() });
    expect(stale).toContain('local lanes the plan no longer produces');
    expect(stale).toContain('phm node lanes');
    // 'differs': the enabled plan produces ['omlx','omlx-work'] while the node
    // advertises only ['omlx'] — a different set, named as such.
    rmSync(nodesDir(), { recursive: true, force: true });
    enableLanes();
    new DriveNodes(new LocalNodesStore(nodesDir()))
      .join('mini-8gb', { owners: ['mason'], caps: ['build', 'omlx'] });
    const differs = await text({ localLanes: laneDeps() });
    expect(differs).toContain('local lanes differ from the plan');
    expect(differs).toContain('phm node lanes');
  });
});

describe('phm version verdict on contributor status', () => {
  it('reports phm — the running build\'s version and checkout drift — on status --json', async () => {
    // The dep seam owns the answer verbatim: running is this build's own
    // version, checkout the resolved clone's declared package.json version
    // (null with no comparable target), drift the DriftStatus verdict
    // `phm node self-update` already speaks.
    const { code, out } = await statusJson({
      phm: () => ({ running: '1.2.3', checkout: '2.0.0', drift: 'behind' }),
    });
    expect(code).toBe(0);
    expect(out).toMatchObject({ verb: 'status', phm: { running: '1.2.3', checkout: '2.0.0', drift: 'behind' } });
  });

  it('measures drift against the resolved checkout\'s declared version through the real path', async () => {
    // A temp checkout whose package.json declares 9.9.9: the injected
    // running version pins each drift direction without depending on this
    // repo's real package.json — checkoutPackageVersion does the real read.
    const root = join(dir, 'co-version');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@ashlr/phantom', version: '9.9.9' }));
    const checkout = async () => ({ present: true, root, deps: 'installed' as const });
    const behind = await statusJson({ checkout, phmVersion: () => '1.2.3' });
    expect(behind.out['phm']).toEqual({ running: '1.2.3', checkout: '9.9.9', drift: 'behind' });
    const ahead = await statusJson({ checkout, phmVersion: () => '10.0.0' });
    expect(ahead.out['phm']).toEqual({ running: '10.0.0', checkout: '9.9.9', drift: 'ahead' });
    const current = await statusJson({ checkout, phmVersion: () => '9.9.9' });
    expect(current.out['phm']).toEqual({ running: '9.9.9', checkout: '9.9.9', drift: 'current' });
  });

  it('keeps drift unknown when no checkout version can be compared', async () => {
    // The default checkout:null leaves the checkout leg null; an absent
    // checkout verdict and a present checkout whose package.json cannot be
    // read land the same way — the walk proved a checkout, not a version.
    const { out } = await statusJson({ phmVersion: () => '1.2.3' });
    expect(out['phm']).toEqual({ running: '1.2.3', checkout: null, drift: 'unknown', published: null, publishedDrift: 'unknown' });
    const absent = await statusJson({
      phmVersion: () => '1.2.3',
      checkout: async () => ({ present: false, root: null }),
    });
    expect(absent.out['phm']).toEqual({ running: '1.2.3', checkout: null, drift: 'unknown', published: null, publishedDrift: 'unknown' });
    const bare = join(dir, 'co-bare');
    mkdirSync(bare, { recursive: true });
    const noPkg = await statusJson({
      phmVersion: () => '1.2.3',
      checkout: async () => ({ present: true, root: bare }),
    });
    expect(noPkg.out['phm']).toEqual({ running: '1.2.3', checkout: null, drift: 'unknown', published: null, publishedDrift: 'unknown' });
    // An unparseable running spelling cannot be ordered either — unknown
    // stays unknown, never a fabricated 'current' off compareVersions' 0.
    const junk = await statusJson({ phmVersion: () => 'not-a-version' });
    expect(junk.out['phm']).toEqual({ running: 'not-a-version', checkout: null, drift: 'unknown', published: null, publishedDrift: 'unknown' });
  });

  it('reports unreported when the build cannot name its version', async () => {
    const { out } = await statusJson({ phmVersion: () => null });
    expect(out['phm']).toEqual({ running: null, checkout: null, drift: 'unreported', published: null, publishedDrift: 'unreported' });
  });

  it('defaults the running leg to the build\'s own localPhmVersion', async () => {
    // No phm/phmVersion seam: localPhmVersion reads this checkout's real
    // package.json — the same version `phm version` prints — while the
    // default checkout:null keeps the comparison target honestly absent
    // and the default phmPublished:null keeps the published fallback
    // honestly unresolved.
    const { out } = await statusJson();
    expect(out['phm']).toEqual({ running: expect.any(String), checkout: null, drift: 'unknown', published: null, publishedDrift: 'unknown' });
  });

  it('measures publishedDrift against the latest release when no checkout version exists', async () => {
    // The first-run shape the checkout comparison cannot serve — a global
    // install on a machine that has not cloned — gets the same DriftStatus
    // vocabulary measured against the published release instead: behind
    // names the stale-install fix, ahead a dev or pre-release build,
    // current a matching release.
    const checkoutNull = { phmVersion: () => '1.2.3' };
    const behind = await statusJson({ ...checkoutNull, phmPublished: () => '2.0.0' });
    expect(behind.out['phm']).toEqual({ running: '1.2.3', checkout: null, drift: 'unknown', published: '2.0.0', publishedDrift: 'behind' });
    const ahead = await statusJson({ ...checkoutNull, phmPublished: () => '0.9.0' });
    expect(ahead.out['phm']).toEqual({ running: '1.2.3', checkout: null, drift: 'unknown', published: '0.9.0', publishedDrift: 'ahead' });
    const current = await statusJson({ ...checkoutNull, phmPublished: () => '1.2.3' });
    expect(current.out['phm']).toEqual({ running: '1.2.3', checkout: null, drift: 'unknown', published: '1.2.3', publishedDrift: 'current' });
    // An unparseable published spelling cannot be ordered either — the
    // field still reports what the registry read resolved, but the drift
    // stays unknown rather than fabricating a verdict.
    const junk = await statusJson({ ...checkoutNull, phmPublished: () => 'not-a-version' });
    expect(junk.out['phm']).toEqual({ running: '1.2.3', checkout: null, drift: 'unknown', published: 'not-a-version', publishedDrift: 'unknown' });
  });

  it('never pays the published read when a checkout version resolves', async () => {
    // A resolved checkout target already answers the freshness question —
    // the registry read is the fallback for exactly the case it cannot
    // serve, so a present checkout with a readable package.json leaves
    // published/publishedDrift absent and the seam uncalled.
    const root = join(dir, 'co-published-skip');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@ashlr/phantom', version: '9.9.9' }));
    const phmPublished = vi.fn(() => '8.8.8');
    const { out } = await statusJson({
      checkout: async () => ({ present: true, root, deps: 'installed' as const }),
      phmVersion: () => '9.9.9', phmPublished,
    });
    expect(phmPublished).not.toHaveBeenCalled();
    expect(out['phm']).toEqual({ running: '9.9.9', checkout: '9.9.9', drift: 'current' });
  });

  it('prints the published clause per publishedDrift verdict in text mode', async () => {
    // The published fallback is what a first-run global install actually
    // reads: drift against a checkout could not be measured, but the
    // release comparison still names behind/ahead/current — and an
    // unresolved published read keeps the honest could-not-be-measured.
    const run = async (phmPublished: string | null, running = '1.2.3') => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
      try {
        expect(await cmdNodeContributor(['status'], {
          git: () => 'ok', gitIdentity: () => 'ok', npm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}),
          checkout: async () => null, phmPublished: () => phmPublished, phmVersion: () => running,
        })).toBe(0);
      } finally { vi.restoreAllMocks(); }
      return lines.join('\n');
    };
    const behind = await run('2.0.0');
    expect(behind).toContain('drift against a checkout could not be measured');
    expect(behind).toContain('latest published @ashlr/phantom is 2.0.0');
    expect(behind).toContain('reinstall @ashlr/phantom');
    const ahead = await run('0.9.0');
    expect(ahead).toContain('ahead of the latest published 0.9.0');
    const current = await run('1.2.3');
    expect(current).toContain('matches the latest published 1.2.3');
    const unresolved = await run(null);
    expect(unresolved).toContain('drift against a checkout could not be measured.');
    expect(unresolved).not.toContain('latest published');
  });

  it('prints the phm clause per drift verdict in text mode', async () => {
    const run = async (phm: { running: string | null; checkout: string | null; drift: 'current' | 'behind' | 'ahead' | 'unreported' | 'unknown' }) => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
      try {
        expect(await cmdNodeContributor(['status'], {
          git: () => 'ok', gitIdentity: () => 'ok', npm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}),
          checkout: async () => null, phmPublished: () => null, phm: () => phm,
        })).toBe(0);
      } finally { vi.restoreAllMocks(); }
      return lines.join('\n');
    };
    const behind = await run({ running: '1.2.3', checkout: '2.0.0', drift: 'behind' });
    expect(behind).toContain('This phm is version 1.2.3 but the checkout declares 2.0.0');
    expect(behind).toContain('reinstall @ashlr/phantom');
    expect(behind).toContain('npm run dev');
    const ahead = await run({ running: '3.0.0', checkout: '2.0.0', drift: 'ahead' });
    expect(ahead).toContain('ahead of the checkout');
    const current = await run({ running: '2.0.0', checkout: '2.0.0', drift: 'current' });
    expect(current).toContain('matching the checkout');
    const unknown = await run({ running: '1.2.3', checkout: null, drift: 'unknown' });
    expect(unknown).toContain('drift against a checkout could not be measured');
    const unreported = await run({ running: null, checkout: '2.0.0', drift: 'unreported' });
    expect(unreported).toContain('cannot name its phm version');
  });

  it('does not run the phm probe on join or leave', async () => {
    // phm is a status-only read: the public-session verbs never compare
    // versions — the checkout drift or the published-release fallback —
    // so a throwing seam would surface if either reached.
    const boom = () => { throw new Error('phm must not run on join/leave'); };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await cmdNodeContributor(['join', '--json'], { phm: boom, phmPublished: boom })).toBe(1);
      expect(await cmdNodeContributor(['leave', '--json'], { phm: boom, phmPublished: boom })).toBe(0);
    } finally { vi.restoreAllMocks(); }
  });
});

describe('checkoutPackageVersion reads the checkout\'s declared version', () => {
  it('answers the package.json version string', async () => {
    const root = join(dir, 'co-v');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@ashlr/phantom', version: '1.2.3' }));
    await expect(checkoutPackageVersion(root)).resolves.toBe('1.2.3');
  });

  it('answers null on missing, unparseable or versionless package.json', async () => {
    // Every failure degrades to the "no comparable target" the drift
    // verdict reports as unknown — never a guessed version.
    await expect(checkoutPackageVersion(join(dir, 'co-absent'))).resolves.toBeNull();
    const bad = join(dir, 'co-bad');
    mkdirSync(bad, { recursive: true });
    writeFileSync(join(bad, 'package.json'), 'not json');
    await expect(checkoutPackageVersion(bad)).resolves.toBeNull();
    for (const [name, pkg] of [
      ['co-noversion', { name: '@ashlr/phantom' }],
      ['co-nonstring', { name: '@ashlr/phantom', version: 42 }],
      ['co-emptyversion', { name: '@ashlr/phantom', version: '' }],
      ['co-array', ['1.2.3']],
    ] as const) {
      const root = join(dir, name);
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, 'package.json'), JSON.stringify(pkg));
      await expect(checkoutPackageVersion(root)).resolves.toBeNull();
    }
  });
});

describe('checkoutDepsState reads the checkout dependency markers', () => {
  const checkout = (nm?: 'none' | 'empty' | 'npm' | 'pnpm' | 'yarn' | 'foreign') => {
    const root = join(dir, `co-${nm ?? 'none'}`);
    mkdirSync(root, { recursive: true });
    if (nm === 'npm' || nm === 'pnpm' || nm === 'yarn' || nm === 'foreign') {
      mkdirSync(join(root, 'node_modules'), { recursive: true });
      if (nm === 'npm') writeFileSync(join(root, 'node_modules', '.package-lock.json'), '{}');
      if (nm === 'pnpm') writeFileSync(join(root, 'node_modules', '.modules.yaml'), '');
      if (nm === 'yarn') writeFileSync(join(root, 'node_modules', '.yarn-integrity'), '');
      if (nm === 'foreign') writeFileSync(join(root, 'node_modules', 'leftover.txt'), '');
    } else if (nm === 'empty') {
      mkdirSync(join(root, 'node_modules'), { recursive: true });
    }
    return root;
  };

  it('answers missing when the checkout has no node_modules', async () => {
    await expect(checkoutDepsState(checkout('none'))).resolves.toBe('missing');
    await expect(checkoutDepsState(checkout('empty'))).resolves.toBe('unknown');
  });

  it('answers installed on each recognized install marker', async () => {
    await expect(checkoutDepsState(checkout('npm'))).resolves.toBe('installed');
    await expect(checkoutDepsState(checkout('pnpm'))).resolves.toBe('installed');
    await expect(checkoutDepsState(checkout('yarn'))).resolves.toBe('installed');
  });

  it('answers unknown for a node_modules no marker vouches for', async () => {
    await expect(checkoutDepsState(checkout('foreign'))).resolves.toBe('unknown');
    // A node_modules that is not a directory cannot hold an install either.
    const root = join(dir, 'co-file');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'node_modules'), 'not a dir');
    await expect(checkoutDepsState(root)).resolves.toBe('unknown');
  });

  it('answers stale when the lockfile postdates the install marker', async () => {
    // A `git pull`/rebase that moved package-lock.json (or pnpm-lock.yaml,
    // yarn.lock) past the last install leaves every other probe green while
    // `npm test` dies on packages node_modules no longer matches — the
    // freshness half of the deps verdict. utimesSync backdates the marker
    // to before the lockfile write, the same ordering a pull produces.
    const backdate = (file: string, msAgo: number) => {
      const t = new Date(Date.now() - msAgo);
      utimesSync(file, t, t);
    };
    for (const [nm, lockfile] of [
      ['npm-stale', 'package-lock.json'],
      ['pnpm-stale', 'pnpm-lock.yaml'],
      ['yarn-stale', 'yarn.lock'],
    ] as const) {
      const root = checkout(nm.startsWith('npm') ? 'npm' : nm.startsWith('pnpm') ? 'pnpm' : 'yarn');
      writeFileSync(join(root, lockfile), '{}');
      backdate(join(root, 'node_modules', nm.startsWith('npm') ? '.package-lock.json' : nm.startsWith('pnpm') ? '.modules.yaml' : '.yarn-integrity'), 60_000);
      await expect(checkoutDepsState(root)).resolves.toBe('stale');
    }
  });

  it('answers installed when the lockfile is not newer than the marker', async () => {
    // The package manager writes its lockfile BEFORE the install marker,
    // so an install that just ran reads installed — the freshness check
    // must not flag npm's own write order. Backdate the lockfile to
    // reproduce that ordering: a lockfile older than the marker is the
    // ordinary fresh-install case.
    const root = checkout('npm');
    writeFileSync(join(root, 'package-lock.json'), '{}');
    const past = new Date(Date.now() - 60_000);
    utimesSync(join(root, 'package-lock.json'), past, past);
    await expect(checkoutDepsState(root)).resolves.toBe('installed');
    // Equal mtimes prove nothing either way, so they stay installed,
    // never a guessed stale.
    const same = new Date();
    utimesSync(join(root, 'package-lock.json'), same, same);
    utimesSync(join(root, 'node_modules', '.package-lock.json'), same, same);
    await expect(checkoutDepsState(root)).resolves.toBe('installed');
  });

  it('answers installed when no lockfile exists to compare', async () => {
    // The existing marker fixtures carry no lockfile at the checkout
    // root — an absent manifest cannot prove staleness, so the proven
    // install verdict stands rather than guessing stale.
    await expect(checkoutDepsState(checkout('npm'))).resolves.toBe('installed');
    await expect(checkoutDepsState(checkout('pnpm'))).resolves.toBe('installed');
    await expect(checkoutDepsState(checkout('yarn'))).resolves.toBe('installed');
  });

  it('keys freshness on the newest install marker when markers mix', async () => {
    // `npm ci` then `npm run install:worktree`'s pnpm install leaves both
    // markers — pnpm does not remove npm's `.package-lock.json`. The newest
    // marker names the install that owns the tree, so only its lockfile can
    // prove 'stale': an older leftover marker's fresh lockfile must not mask
    // a stale current install (the fabricated-fresh verdict this guards),
    // and a moved lockfile belonging to a non-owner marker must not invent
    // one either.
    const backdate = (file: string, msAgo: number) => {
      const t = new Date(Date.now() - msAgo);
      utimesSync(file, t, t);
    };
    const mixed = (name: string) => {
      const root = join(dir, name);
      mkdirSync(join(root, 'node_modules'), { recursive: true });
      writeFileSync(join(root, 'node_modules', '.package-lock.json'), '{}');
      writeFileSync(join(root, 'node_modules', '.modules.yaml'), '');
      return root;
    };
    // pnpm installed last (.modules.yaml newest) and pnpm-lock.yaml moved
    // past it — 'stale' even though the older npm marker's lockfile is fresh.
    const pnpmOwns = mixed('co-mixed-pnpm');
    backdate(join(pnpmOwns, 'node_modules', '.package-lock.json'), 120_000);
    backdate(join(pnpmOwns, 'node_modules', '.modules.yaml'), 60_000);
    writeFileSync(join(pnpmOwns, 'package-lock.json'), '{}');
    backdate(join(pnpmOwns, 'package-lock.json'), 130_000);
    writeFileSync(join(pnpmOwns, 'pnpm-lock.yaml'), '{}');
    await expect(checkoutDepsState(pnpmOwns)).resolves.toBe('stale');
    // npm installed last (.package-lock.json newest) — a pnpm-lock.yaml
    // that moved past the leftover .modules.yaml is not the owner's
    // manifest, so the fresh package-lock.json keeps 'installed'.
    const npmOwns = mixed('co-mixed-npm');
    backdate(join(npmOwns, 'node_modules', '.modules.yaml'), 120_000);
    backdate(join(npmOwns, 'node_modules', '.package-lock.json'), 60_000);
    writeFileSync(join(npmOwns, 'pnpm-lock.yaml'), '{}');
    writeFileSync(join(npmOwns, 'package-lock.json'), '{}');
    backdate(join(npmOwns, 'package-lock.json'), 90_000);
    await expect(checkoutDepsState(npmOwns)).resolves.toBe('installed');
  });
});

describe('contributorCheckout projects the elsewhere hint only on an absent verdict', () => {
  it('emits foundElsewhere beside present:false and nowhere else', () => {
    expect(contributorCheckout(null, undefined, '/work/phantom'))
      .toEqual({ present: false, root: null, foundElsewhere: '/work/phantom' });
    // No find and an empty path both leave the field off — the clone fix
    // stands alone rather than naming a path that is not one.
    expect(contributorCheckout(null)).toEqual({ present: false, root: null });
    expect(contributorCheckout(null, undefined, '')).toEqual({ present: false, root: null });
    // A present checkout IS the answer — the hint has no leg to ride.
    expect(contributorCheckout('/work/phantom', 'installed', '/other/phantom'))
      .toEqual({ present: true, root: '/work/phantom', deps: 'installed' });
  });
});

describe('checkoutElsewhereCandidates and probeCheckoutElsewhere find a conventional-location clone', () => {
  const phantomPkg = (dir: string) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@ashlr/phantom', version: '0.0.0' }));
  };
  // cwd sits outside every candidate parent so only the sibling rule
  // (dirname(cwd)/phantom) and the explicit home/cwd arguments decide.
  const cwd = () => join(dir, 'elsewhere-cwd');

  it('lists phantom and org-nested phantom children of each conventional parent plus the cwd sibling', () => {
    const probeHome = join(dir, 'probehome');
    const candidates = checkoutElsewhereCandidates(probeHome, cwd());
    expect(candidates).toContain(join(probeHome, 'phantom'));
    expect(candidates).toContain(join(probeHome, 'Projects', 'phantom'));
    expect(candidates).toContain(join(probeHome, 'Projects', 'ashlrai', 'phantom'));
    expect(candidates).toContain(join(probeHome, 'code', 'phantom'));
    expect(candidates).toContain(join(probeHome, 'gh', 'ashlrai', 'phantom'));
    expect(candidates).toContain(join(probeHome, 'github', 'phantom'));
    expect(candidates).toContain(join(probeHome, 'workspace', 'ashlrai', 'phantom'));
    expect(candidates).toContain(join(probeHome, 'opensource', 'phantom'));
    // The OS-default clone roots a flat project-dir list cannot spell:
    // Visual Studio's Windows source/repos and GitHub Desktop's
    // Documents/GitHub — each contributes the same phantom and
    // org-nested phantom children every other parent does.
    expect(candidates).toContain(join(probeHome, 'source', 'repos', 'phantom'));
    expect(candidates).toContain(join(probeHome, 'source', 'repos', 'ashlrai', 'phantom'));
    expect(candidates).toContain(join(probeHome, 'Documents', 'GitHub', 'phantom'));
    expect(candidates).toContain(join(probeHome, 'Documents', 'GitHub', 'ashlrai', 'phantom'));
    expect(candidates).toContain(join(dir, 'phantom')); // dirname(cwd) sibling
    expect(new Set(candidates).size).toBe(candidates.length);
  });

  it('finds a phantom clone under a conventional parent when cwd sits outside it', async () => {
    const probeHome = join(dir, 'probehome');
    const found = join(probeHome, 'Projects', 'phantom');
    phantomPkg(found);
    // The probe reports the realpath'd candidate — the tmpdir's /var symlink
    // resolves to /private/var, so expectations compare canonical paths.
    await expect(probeCheckoutElsewhere(probeHome, cwd())).resolves.toBe(realpathSync(found));
  });

  it('finds the home-level and org-nested layouts', async () => {
    const probeHome = join(dir, 'probehome');
    phantomPkg(join(probeHome, 'phantom'));
    await expect(probeCheckoutElsewhere(probeHome, cwd())).resolves.toBe(realpathSync(join(probeHome, 'phantom')));
    rmSync(probeHome, { recursive: true, force: true });
    phantomPkg(join(probeHome, 'code', 'ashlrai', 'phantom'));
    await expect(probeCheckoutElsewhere(probeHome, cwd())).resolves.toBe(realpathSync(join(probeHome, 'code', 'ashlrai', 'phantom')));
  });

  it('finds a clone under a lowercase github, workspace or opensource parent', async () => {
    // The lowercase 'github' spelling is a distinct directory on a
    // case-sensitive filesystem, and 'workspace'/'opensource' are common
    // first-run clone parents — each must resolve the same foundElsewhere
    // hint the capitalized and project-dir spellings already give.
    const probeHome = join(dir, 'probehome');
    for (const parent of ['github', 'workspace', 'opensource']) {
      rmSync(probeHome, { recursive: true, force: true });
      const found = join(probeHome, parent, 'phantom');
      phantomPkg(found);
      await expect(probeCheckoutElsewhere(probeHome, cwd())).resolves.toBe(realpathSync(found));
    }
  });

  it('finds a clone under the nested OS-default roots source/repos and Documents/GitHub', async () => {
    // Visual Studio clones under source/repos and GitHub Desktop under
    // Documents/GitHub on Windows — the two-level parents a flat project-dir
    // list never spelled, so a contributor whose only clone sits in either
    // standard spot used to get the clone-again fix instead of the cd hint.
    const probeHome = join(dir, 'probehome');
    for (const parent of [join('source', 'repos'), join('Documents', 'GitHub')]) {
      rmSync(probeHome, { recursive: true, force: true });
      const found = join(probeHome, parent, 'phantom');
      phantomPkg(found);
      await expect(probeCheckoutElsewhere(probeHome, cwd())).resolves.toBe(realpathSync(found));
    }
  });

  it('finds a clone beside the directory status ran from', async () => {
    const probeHome = join(dir, 'probehome');
    const session = join(dir, 'session', 'deep');
    const found = join(dir, 'session', 'phantom');
    phantomPkg(found);
    await expect(probeCheckoutElsewhere(probeHome, session)).resolves.toBe(realpathSync(found));
  });

  it('answers the first match sorted by path when several clones exist', async () => {
    const probeHome = join(dir, 'probehome');
    phantomPkg(join(probeHome, 'dev', 'phantom'));
    phantomPkg(join(probeHome, 'code', 'phantom'));
    await expect(probeCheckoutElsewhere(probeHome, cwd())).resolves.toBe(realpathSync(join(probeHome, 'code', 'phantom')));
  });

  it('prefers a git-bearing clone over a bare tree that sorts first', async () => {
    // 'code' sorts before 'dev', so the bare tree (a tarball extraction or
    // copied directory — package.json but no .git) would win the plain path
    // order while every git step the hint exists to shortcut dead-ends in
    // it. The probe prefers the candidate git can operate in.
    const probeHome = join(dir, 'probehome');
    phantomPkg(join(probeHome, 'code', 'phantom'));
    const clone = join(probeHome, 'dev', 'phantom');
    phantomPkg(clone);
    mkdirSync(join(clone, '.git'));
    await expect(probeCheckoutElsewhere(probeHome, cwd())).resolves.toBe(realpathSync(clone));
  });

  it('counts a .git file — the worktree and submodule form — as a checkout', async () => {
    const probeHome = join(dir, 'probehome');
    phantomPkg(join(probeHome, 'code', 'phantom'));
    const worktree = join(probeHome, 'dev', 'phantom');
    phantomPkg(worktree);
    writeFileSync(join(worktree, '.git'), 'gitdir: /elsewhere/.git/worktrees/phantom\n');
    await expect(probeCheckoutElsewhere(probeHome, cwd())).resolves.toBe(realpathSync(worktree));
  });

  it('still answers a bare tree when no match carries .git', async () => {
    // The fallback preserves the lone-tarball find: a phantom tree with no
    // clone anywhere still names where it sits rather than answering null.
    const probeHome = join(dir, 'probehome');
    phantomPkg(join(probeHome, 'Downloads', 'phantom'));
    phantomPkg(join(probeHome, 'code', 'phantom'));
    await expect(probeCheckoutElsewhere(probeHome, cwd())).resolves.toBe(realpathSync(join(probeHome, 'Downloads', 'phantom')));
  });

  it('dedupes case-variant spellings of one clone on a case-insensitive filesystem', async () => {
    // 'code' and 'Code' are the same directory on APFS: both candidates
    // match, realpath collapses them, and the report is one canonical path.
    const probeHome = join(dir, 'probehome');
    phantomPkg(join(probeHome, 'code', 'phantom'));
    await expect(probeCheckoutElsewhere(probeHome, cwd())).resolves.toBe(realpathSync(join(probeHome, 'code', 'phantom')));
  });

  it('answers null on a foreign package, an unreadable or absent package.json, and an empty home', async () => {
    const probeHome = join(dir, 'probehome');
    // A phantom-named dir whose package.json is another project is a
    // non-match — the identity test is the package name, not the dirname.
    mkdirSync(join(probeHome, 'Projects', 'phantom'), { recursive: true });
    writeFileSync(join(probeHome, 'Projects', 'phantom', 'package.json'), JSON.stringify({ name: 'not-phantom' }));
    mkdirSync(join(probeHome, 'code', 'phantom'), { recursive: true });
    writeFileSync(join(probeHome, 'code', 'phantom', 'package.json'), '{ not json');
    await expect(probeCheckoutElsewhere(probeHome, cwd())).resolves.toBeNull();
    // Nothing at all under the candidates is the same honest null.
    rmSync(probeHome, { recursive: true, force: true });
    await expect(probeCheckoutElsewhere(join(dir, 'never-made'), cwd())).resolves.toBeNull();
  });
});

describe('probeGhFork reads the signed-in account\'s fork through gh api', () => {
  const enoent = () => Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' });
  const ok = (stdout: string) => ({ status: 0, stdout, stderr: '', error: undefined });
  const fail = (status: number | null, stderr = '', stdout = '') => ({ status, stdout, stderr, error: undefined });
  const LOGIN = JSON.stringify({ login: 'octocat' });
  const FORK = JSON.stringify({ full_name: 'octocat/phantom', fork: true, parent: { full_name: 'ashlrai/phantom' } });
  // gh api's two-call shape: `user` resolves the login, then
  // `repos/<login>/phantom` answers the fork document. `repo` may be a
  // function of the resolved endpoint so tests can inspect the call order.
  const ghRun = (user: unknown, repo: unknown | ((endpoint: string) => unknown)) =>
    ((bin: string, args: string[]) => {
      const endpoint = String(args[1]);
      return endpoint === 'user' ? user : typeof repo === 'function' ? repo(endpoint) : repo;
    }) as never;
  const noBinary = { executable: () => false };

  it('answers present only when the account visibly holds the canonical fork', () => {
    expect(probeGhFork(ghRun(ok(LOGIN), ok(FORK)), noBinary)).toBe('present');
    // The repo endpoint names the documented default fork — <login>/phantom.
    let seen = '';
    probeGhFork(ghRun(ok(LOGIN), (endpoint: string) => { seen = endpoint; return ok(FORK); }), noBinary);
    expect(seen).toBe('repos/octocat/phantom');
  });

  it('answers absent on gh\'s 404 — no fork by the documented name is visible', () => {
    // gh reports a missing repo as exit 1 with `HTTP 404` on stderr; the API
    // body itself can also carry the status when gh echoes it on stdout.
    expect(probeGhFork(ghRun(ok(LOGIN), fail(1, 'gh: Not Found (HTTP 404)\n')), noBinary)).toBe('absent');
    expect(probeGhFork(ghRun(ok(LOGIN), fail(1, '', '{"message":"Not Found","status":"404"}')), noBinary)).toBe('absent');
    // A real repo that is not the needed fork — fork:false, or a fork of a
    // different upstream — is the same completed check with a negative answer.
    expect(probeGhFork(ghRun(ok(LOGIN), ok(JSON.stringify({ full_name: 'octocat/phantom', fork: false }))), noBinary)).toBe('absent');
    expect(probeGhFork(ghRun(ok(LOGIN), ok(JSON.stringify({ full_name: 'octocat/phantom', fork: true, parent: { full_name: 'other/project' } }))), noBinary)).toBe('absent');
  });

  it('answers unknown when either api call cannot complete', () => {
    // A refused sign-in read, an unparseable login, a non-404 repo failure
    // and an unparseable repo document are all checks that could not
    // complete — never a guessed verdict either way.
    expect(probeGhFork(ghRun(fail(1, 'gh: auth login required'), ok(FORK)), noBinary)).toBe('unknown');
    expect(probeGhFork(ghRun(ok('not json'), ok(FORK)), noBinary)).toBe('unknown');
    expect(probeGhFork(ghRun(ok(JSON.stringify({})), ok(FORK)), noBinary)).toBe('unknown');
    expect(probeGhFork(ghRun(ok(LOGIN), fail(1, 'gh: API rate limit exceeded')), noBinary)).toBe('unknown');
    expect(probeGhFork(ghRun(ok(LOGIN), ok('not json')), noBinary)).toBe('unknown');
    // A fork:true doc whose parent cannot be proven is unknown, not absent.
    expect(probeGhFork(ghRun(ok(LOGIN), ok(JSON.stringify({ full_name: 'octocat/phantom', fork: true }))), noBinary)).toBe('unknown');
  });

  it('answers unknown when no gh binary resolves or a spawn fails', () => {
    // PATH found no gh and the allowlist resolved nothing executable: the
    // probe cannot run — ghAuth's gate should have kept it from firing, but
    // a raced sign-out still degrades to unknown, never absent.
    expect(probeGhFork((() => ({ error: enoent() })) as never, noBinary)).toBe('unknown');
    expect(probeGhFork((() => ({ error: Object.assign(new Error('spawn gh EACCES'), { code: 'EACCES' }) })) as never, noBinary)).toBe('unknown');
    expect(probeGhFork((() => ({ status: null, signal: 'SIGTERM', error: undefined })) as never, noBinary)).toBe('unknown');
  });

  it('falls back to an allowlisted gh when PATH found none', () => {
    // A PATH-stripped agent session still gets a verdict: the first ENOENT
    // on the bare name re-spawns against the allowlisted install path.
    const deps = { executable: (path: string) => path === '/opt/homebrew/bin/gh' };
    const calls: string[] = [];
    const run = ((bin: string, args: string[]) => {
      calls.push(bin);
      if (bin === 'gh') return { error: enoent() };
      const endpoint = String(args[1]);
      return endpoint === 'user' ? ok(LOGIN) : ok(FORK);
    }) as never;
    expect(probeGhFork(run, deps)).toBe('present');
    expect(calls[0]).toBe('gh');
    expect(calls.slice(1)).toEqual(['/opt/homebrew/bin/gh', '/opt/homebrew/bin/gh']);
  });
});

describe('probeNpm reads the package-manager verdict through npm --version', () => {
  const okRun = (() => ({ status: 0, stdout: '10.9.2\n', stderr: '', error: undefined })) as never;
  const failRun = (status: number | null, stderr = '') =>
    (() => ({ status, stdout: '', stderr, error: undefined })) as never;
  const errRun = (code: string) => (() => ({ status: null, stdout: '', stderr: '', error: Object.assign(new Error(`spawn npm ${code}`), { code }) })) as never;
  const noBinary = { executable: () => false };

  it('answers ok when npm --version exits clean', () => {
    expect(probeNpm(okRun, noBinary)).toBe('ok');
  });

  it('answers unknown when the check cannot complete — never a verdict', () => {
    // A nonzero exit (a broken npm), a killed or timed-out probe and a
    // spawn failure that is not ENOENT are all checks that could not
    // complete — the same unknown git reports.
    expect(probeNpm(failRun(1), noBinary)).toBe('unknown');
    expect(probeNpm((() => ({ status: null, signal: 'SIGTERM', stdout: '', stderr: '', error: undefined })) as never, noBinary)).toBe('unknown');
    expect(probeNpm(errRun('EACCES'), noBinary)).toBe('unknown');
  });

  it('answers missing only when PATH and the allowlist both find no npm', () => {
    // ENOENT on the bare name earns the allowlisted install paths the same
    // PATH-stripped-session fallback probeGit gives: an executable shim
    // there is 'ok', nothing anywhere checked is 'missing'.
    expect(probeNpm(errRun('ENOENT'), noBinary)).toBe('missing');
    expect(probeNpm(errRun('ENOENT'), { executable: () => true })).toBe('ok');
  });

  it('spawns the bare npm without a shell off Windows', () => {
    // POSIX npm is a real shebanged script: spawnSync resolves it through
    // PATH directly, and no shell option rides the call.
    const seen: { shell?: unknown }[] = [];
    const run = ((bin: string, args: string[], opts: { shell?: unknown }) => {
      seen.push(opts ?? {});
      return { status: 0, stdout: '', stderr: '', error: undefined };
    }) as never;
    expect(probeNpm(run, { platform: 'darwin' })).toBe('ok');
    expect(seen[0]?.['shell']).toBeUndefined();
  });

  it('spawns through the shell on Windows and reads "not recognized" as absence', () => {
    // npm is a .cmd/.ps1 shim pair on Windows: spawnSync does not consult
    // PATHEXT, so the bare name needs the shell (verify-commands.ts's
    // WINDOWS_SHIM_BINS rule) — and a shell that finds no npm exits nonzero
    // with "not recognized" on stderr, the Windows spelling of ENOENT that
    // earns the allowlist fallback rather than a guessed 'unknown'.
    const win = { platform: 'win32' as const, executable: () => false };
    const seen: { shell?: unknown }[] = [];
    const unrecognized = ((bin: string, args: string[], opts: { shell?: unknown }) => {
      seen.push(opts ?? {});
      return { status: 1, stdout: '', stderr: "'npm' is not recognized as an internal or external command", error: undefined };
    }) as never;
    expect(probeNpm(unrecognized, win)).toBe('missing');
    expect(seen[0]?.['shell']).toBe(true);
    // The same nonzero exit without the absence wording is a check that
    // could not complete — a broken npm is 'unknown', never 'missing'.
    expect(probeNpm(failRun(1, 'npm ERR! code ELIFECYCLE'), win)).toBe('unknown');
  });

  it('finds the Windows shim spellings at allowlisted paths', () => {
    // The extensionless name binaryCandidates builds never exists on
    // Windows — npm ships as npm.cmd (and npm.exe under version managers) —
    // so the fallback checks those spellings too: PATH-stripped session,
    // installed npm still reads 'ok'.
    const deps = {
      platform: 'win32' as const,
      execPath: '/opt/nodejs/node.exe',
      executable: (path: string) => path === '/opt/nodejs/npm.cmd',
    };
    expect(probeNpm(errRun('ENOENT'), deps)).toBe('ok');
    expect(probeNpm(failRun(1, "'npm' is not recognized as an internal or external command"), deps)).toBe('ok');
  });
});

describe('probePnpm reads the worktree-install verdict through pnpm --version', () => {
  const okRun = (() => ({ status: 0, stdout: `${PNPM_WORKTREE_PIN}\n`, stderr: '', error: undefined })) as never;
  const failRun = (status: number | null, stderr = '') =>
    (() => ({ status, stdout: '', stderr, error: undefined })) as never;
  const errRun = (code: string) => (() => ({ status: null, stdout: '', stderr: '', error: Object.assign(new Error(`spawn pnpm ${code}`), { code }) })) as never;
  const noBinary = { executable: () => false };

  it('answers ok with the parsed release when pnpm --version exits clean', () => {
    // The same spawn's stdout feeds contributorPnpmVersion: the pin's own
    // spelling trims to the compare install:worktree runs, and any other
    // release parses beside it — supported:false is the wrong-version read
    // `pnpm: 'ok'` alone cannot carry.
    expect(probePnpm(okRun, noBinary)).toEqual({ verdict: 'ok', version: { version: PNPM_WORKTREE_PIN, pinned: PNPM_WORKTREE_PIN, supported: true } });
    const other = ((() => ({ status: 0, stdout: '10.28.1\n', stderr: '', error: undefined })) as never);
    expect(probePnpm(other, noBinary)).toEqual({ verdict: 'ok', version: { version: '10.28.1', pinned: PNPM_WORKTREE_PIN, supported: false } });
  });

  it('answers unknown when the check cannot complete — never a verdict, never a version', () => {
    // A nonzero exit (a broken pnpm), a killed or timed-out probe and a
    // spawn failure that is not ENOENT are all checks that could not
    // complete — the same unknown npm reports.
    expect(probePnpm(failRun(1), noBinary)).toEqual({ verdict: 'unknown', version: null });
    expect(probePnpm((() => ({ status: null, signal: 'SIGTERM', stdout: '', stderr: '', error: undefined })) as never, noBinary)).toEqual({ verdict: 'unknown', version: null });
    expect(probePnpm(errRun('EACCES'), noBinary)).toEqual({ verdict: 'unknown', version: null });
  });

  it('answers missing only when PATH and the allowlist both find no pnpm — the fallback proves presence, not a version', () => {
    // ENOENT on the bare name earns the allowlisted install paths the same
    // PATH-stripped-session fallback probeNpm gives: an executable shim
    // there is 'ok' but its release was never read, so version stays null —
    // the same absent-on-unrun rule gitVersion follows.
    expect(probePnpm(errRun('ENOENT'), noBinary)).toEqual({ verdict: 'missing', version: null });
    expect(probePnpm(errRun('ENOENT'), { executable: () => true })).toEqual({ verdict: 'ok', version: null });
  });
});

describe('probeGitRepo reads the checkout repo-access verdict through git rev-parse', () => {
  const okRun = (() => ({ status: 0, stdout: 'true\n', stderr: '', error: undefined })) as never;
  const failRun = (status: number | null, stderr = '', stdout = '') =>
    (() => ({ status, stdout, stderr, error: undefined })) as never;
  const errRun = (code: string) => (() => ({ status: null, stdout: '', stderr: '', error: Object.assign(new Error(`spawn git ${code}`), { code }) })) as never;
  const noBinary = { executable: () => false };

  it('spawns `git -C <root> rev-parse --is-inside-work-tree` — the read-only repository check', () => {
    // rev-parse discovers the repository (hitting the same ownership check
    // every repo command does) without writing anything — `git status`
    // could refresh the index, so it is never the probe.
    const seen: { bin: string; args: string[] }[] = [];
    const run = ((bin: string, args: string[]) => {
      seen.push({ bin, args });
      return { status: 0, stdout: 'true\n', stderr: '', error: undefined };
    }) as never;
    expect(probeGitRepo('/work/phantom', run, noBinary)).toBe('ok');
    expect(seen).toEqual([{ bin: 'git', args: ['-C', '/work/phantom', 'rev-parse', '--is-inside-work-tree'] }]);
  });

  it('answers ok when rev-parse completes inside the checkout', () => {
    expect(probeGitRepo('/work/phantom', okRun, noBinary)).toBe('ok');
  });

  it('classifies each completed refusal by stderr', () => {
    // 'unsafe' is the dubious-ownership refusal container and multi-user
    // filesystems raise; 'no-repo' is git's own "not a git repository" —
    // the tarball/copy case; every other completed nonzero exit is a
    // refusal the report cannot name, honestly 'blocked' rather than
    // guessed.
    expect(probeGitRepo('/work/phantom', failRun(128, "fatal: detected dubious ownership in repository at '/work/phantom'\n"), noBinary)).toBe('unsafe');
    expect(probeGitRepo('/work/phantom', failRun(128, 'fatal: not a git repository (or any of the parent directories): .git\n'), noBinary)).toBe('no-repo');
    expect(probeGitRepo('/work/phantom', failRun(128, "fatal: cannot change to '/work/phantom': No such file or directory"), noBinary)).toBe('blocked');
    expect(probeGitRepo('/work/phantom', failRun(1, ''), noBinary)).toBe('blocked');
  });

  it('answers unknown when the check cannot complete — never a verdict', () => {
    // A killed or timed-out probe reports null status with no error; a
    // spawn failure that is not ENOENT and an ENOENT with nothing
    // resolvable on the allowlist are all checks that could not run.
    expect(probeGitRepo('/work/phantom', failRun(null), noBinary)).toBe('unknown');
    expect(probeGitRepo('/work/phantom', errRun('EACCES'), noBinary)).toBe('unknown');
    expect(probeGitRepo('/work/phantom', errRun('ENOENT'), noBinary)).toBe('unknown');
  });

  it('falls back to an allowlisted git when PATH found none', () => {
    // A PATH-stripped agent session still gets a verdict: the first ENOENT
    // on the bare name re-spawns against the allowlisted install path —
    // the same fallback probeGitIdentity gives git.
    const deps = { executable: (path: string) => path === '/opt/homebrew/bin/git' };
    const calls: string[] = [];
    const run = ((bin: string) => {
      calls.push(bin);
      if (bin === 'git') return { error: Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' }) };
      return { status: 0, stdout: 'true\n', stderr: '', error: undefined };
    }) as never;
    expect(probeGitRepo('/work/phantom', run, deps)).toBe('ok');
    expect(calls).toEqual(['git', '/opt/homebrew/bin/git']);
  });
});

describe('probeCheckoutTree reads the checkout source-tree verdict', () => {
  const noBinary = { executable: () => false };
  const notSparseRun = (() => ({ status: 128, stdout: '', stderr: 'fatal: this worktree is not sparse\n', error: undefined })) as never;
  const emptySparseRun = (() => ({ status: 0, stdout: '', stderr: '', error: undefined })) as never;
  const errRun = (code: string) => (() => ({ status: null, stdout: '', stderr: '', error: Object.assign(new Error(`spawn git ${code}`), { code }) })) as never;
  const failRun = (status: number | null, stderr = '', stdout = '') =>
    (() => ({ status, stdout, stderr, error: undefined })) as never;
  // A checkout root carrying all six required directories and the eleven
  // required root files; `with_` drops the named directories and `without`
  // drops the named files so the probe sees a partial tree.
  const TREE_FILES = ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'tsconfig.json', 'vitest.config.ts', 'vitest.config.mock-compat.ts', 'vitest.config.web.ts', 'vite.config.web.ts', 'eslint.config.js', '.mcp.json'];
  const checkout = (with_: string[] = ['src', 'test', 'scripts', 'docs', 'site', 'queue'], without: string[] = []): string => {
    const root = mkdtempSync(join(tmpdir(), 'phm-tree-'));
    for (const dir of with_) mkdirSync(join(root, dir), { recursive: true });
    for (const file of TREE_FILES) if (!without.includes(file)) writeFileSync(join(root, file), '{}\n');
    return root;
  };

  it('answers complete without spawning git when every required entry is present', () => {
    // The common full-clone case short-circuits on the stats alone — no
    // subprocess, so a throwing run proves git never runs.
    const boom = () => { throw new Error('git must not run on a complete tree'); };
    expect(probeCheckoutTree(checkout(), boom as never, noBinary)).toBe('complete');
  });

  it('flags a checkout carrying only src/, test/ and scripts/ — verify-changed also reads docs/, site/ and queue/', () => {
    // doc-facts scans docs/ and site/ on every src/-touching diff and the
    // quarantine-ledger check reads queue/ on test diffs, so a sparse
    // clone of just the original three directories installs dependencies
    // yet still fails verification — the probe must not call it complete.
    const root = checkout(['src', 'test', 'scripts']);
    expect(probeCheckoutTree(root, notSparseRun, noBinary)).toBe('partial');
    const seen: string[] = [];
    const run = ((bin: string) => { seen.push(bin); return { status: 0, stdout: '/src/\n/test/\n/scripts/\n', stderr: '', error: undefined }; }) as never;
    expect(probeCheckoutTree(root, run, noBinary)).toBe('sparse');
    expect(seen).toEqual(['git']);
  });

  it('treats a required path that is not a directory as missing', () => {
    // A file named src/ is not the source directory — its presence cannot
    // satisfy the commands, so it reads missing and the sparse check runs.
    const root = checkout(['test', 'scripts']);
    writeFileSync(join(root, 'src'), 'not a dir');
    expect(probeCheckoutTree(root, notSparseRun, noBinary)).toBe('partial');
  });

  it('flags a full-directory checkout missing package-lock.json — npm ci refuses without it', () => {
    // Every directory can be present while a non-cone sparse pattern or a
    // partial copy drops the lockfile `npm ci` hard-requires: the tree is
    // not complete, and sparse-checkout's answer names the cause the same
    // way a missing directory does.
    const root = checkout(undefined, ['package-lock.json']);
    expect(probeCheckoutTree(root, notSparseRun, noBinary)).toBe('partial');
    const run = (() => ({ status: 0, stdout: '/package.json\n/src/\n', stderr: '', error: undefined })) as never;
    expect(probeCheckoutTree(root, run, noBinary)).toBe('sparse');
  });

  it('flags a full-directory checkout missing either pnpm file — install:worktree refuses without them', () => {
    // `npm run install:worktree`, the documented install for parallel
    // trusted worktrees, runs `pnpm install --frozen-lockfile`: it
    // refuses without pnpm-lock.yaml and fails
    // ERR_PNPM_LOCKFILE_CONFIG_MISMATCH when pnpm-workspace.yaml — the
    // manifest carrying the `overrides` the lockfile records — is
    // absent. A sparse pattern set covering the JSON/TS/JS configs but
    // not the YAML manifests keeps every previously required file and
    // still dead-ends the documented install, so both take the same
    // missing-entry verdict package-lock.json does.
    expect(probeCheckoutTree(checkout(undefined, ['pnpm-lock.yaml']), notSparseRun, noBinary)).toBe('partial');
    expect(probeCheckoutTree(checkout(undefined, ['pnpm-workspace.yaml']), notSparseRun, noBinary)).toBe('partial');
    const run = (() => ({ status: 0, stdout: '/package.json\n/src/\n', stderr: '', error: undefined })) as never;
    expect(probeCheckoutTree(checkout(undefined, ['pnpm-lock.yaml']), run, noBinary)).toBe('sparse');
  });

  it('flags a full-directory checkout missing the vitest configs — npm test loses its hermetic setup', () => {
    // vitest.config.ts carries the lane partition and the HOME-isolation
    // setupFiles; without it `npm test` runs the suites against the real
    // home, and without vitest.config.mock-compat.ts the config itself
    // fails to load — both dead-end the documented test command.
    expect(probeCheckoutTree(checkout(undefined, ['vitest.config.ts']), notSparseRun, noBinary)).toBe('partial');
    expect(probeCheckoutTree(checkout(undefined, ['vitest.config.mock-compat.ts']), notSparseRun, noBinary)).toBe('partial');
  });

  it('flags a full-directory checkout missing the web-lane configs — test:web, build:web and verify-changed\'s web leg cannot run', () => {
    // vitest.config.web.ts is `npm run test:web`'s lane and the config
    // verify-changed's changed-suite step passes to scripts/test-ci.mjs on
    // any src/web-ui or desktop test diff — the required pre-PR check for
    // web-touching changes. vite.config.web.ts is `npm run build:web`'s
    // (and dev:web's) bundle config, the documented console-UI asset build.
    // A sparse pattern set covering the backend configs but not the web
    // pair keeps every previously required file and still dead-ends those
    // commands, so both take the same missing-entry verdict.
    expect(probeCheckoutTree(checkout(undefined, ['vitest.config.web.ts']), notSparseRun, noBinary)).toBe('partial');
    expect(probeCheckoutTree(checkout(undefined, ['vite.config.web.ts']), notSparseRun, noBinary)).toBe('partial');
    const run = (() => ({ status: 0, stdout: '/package.json\n/src/\n', stderr: '', error: undefined })) as never;
    expect(probeCheckoutTree(checkout(undefined, ['vitest.config.web.ts']), run, noBinary)).toBe('sparse');
  });

  it('treats a required file that is a directory as missing', () => {
    // A directory named package-lock.json is not the lockfile — npm ci
    // cannot read it, so it reads missing like any absent entry.
    const root = checkout();
    rmSync(join(root, 'package-lock.json'));
    mkdirSync(join(root, 'package-lock.json'));
    expect(probeCheckoutTree(root, notSparseRun, noBinary)).toBe('partial');
  });

  it('answers sparse when a required directory is absent and sparse-checkout lists patterns', () => {
    // The docs-recommended sparse clone materializes only cone patterns —
    // a missing src/ plus a clean `sparse-checkout list` names the cause.
    const seen: { bin: string; args: string[] }[] = [];
    const run = ((bin: string, args: string[]) => {
      seen.push({ bin, args });
      return { status: 0, stdout: '/src/\n/docs/\n', stderr: '', error: undefined };
    }) as never;
    expect(probeCheckoutTree(checkout(['docs']), run, noBinary)).toBe('sparse');
    expect(seen).toEqual([{ bin: 'git', args: ['-C', expect.any(String), 'sparse-checkout', 'list'] }]);
  });

  it('answers partial when sparse-checkout cannot be proven — the tarball/copy/deleted-files case', () => {
    // A nonzero `sparse-checkout list` ("this worktree is not sparse", a git
    // too old for the subcommand, or any refusal) leaves sparse unproven,
    // and an empty listing proves nothing either — both read 'partial',
    // never a guessed 'sparse'.
    expect(probeCheckoutTree(checkout(['docs']), notSparseRun, noBinary)).toBe('partial');
    expect(probeCheckoutTree(checkout(['docs']), emptySparseRun, noBinary)).toBe('partial');
    expect(probeCheckoutTree(checkout(['docs']), failRun(null), noBinary)).toBe('partial');
  });

  it('keeps partial when the sparse read cannot spawn — a proven-missing directory already doomed completeness', () => {
    // A spawn failure is not ENOENT so there is no fallback, and even an
    // unresolvable ENOENT cannot overturn the proven-absent directory:
    // 'partial' already covers "sparse not proven".
    expect(probeCheckoutTree(checkout(['docs']), errRun('EACCES'), noBinary)).toBe('partial');
    expect(probeCheckoutTree(checkout(['docs']), errRun('ENOENT'), noBinary)).toBe('partial');
  });

  it('falls back to an allowlisted git when PATH found none', () => {
    // A PATH-stripped agent session still gets a verdict: the first ENOENT
    // on the bare name re-spawns against the allowlisted install path —
    // the same fallback probeGitRepo gives git.
    const deps = { executable: (path: string) => path === '/opt/homebrew/bin/git' };
    const calls: string[] = [];
    const run = ((bin: string) => {
      calls.push(bin);
      if (bin === 'git') return { error: Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' }) };
      return { status: 0, stdout: '/src/\n', stderr: '', error: undefined };
    }) as never;
    expect(probeCheckoutTree(checkout(['docs']), run, deps)).toBe('sparse');
    expect(calls).toEqual(['git', '/opt/homebrew/bin/git']);
  });

  it('answers unknown when a required directory cannot be stat-read and nothing is proven missing', () => {
    // A regular file as the checkout root makes every child stat fail
    // ENOTDIR — not ENOENT — so nothing is proven missing and the presence
    // question itself is unanswered: 'unknown', and git never runs.
    const root = join(mkdtempSync(join(tmpdir(), 'phm-tree-file-')), 'checkout');
    writeFileSync(root, 'not a dir');
    const boom = () => { throw new Error('git must not run when presence is unanswered'); };
    expect(probeCheckoutTree(root, boom as never, noBinary)).toBe('unknown');
  });
});

describe('contributorGitSigningVerdict classifies the probe\'s per-leg read', () => {
  const read = (over: Partial<ContributorGitSigningRead>): ContributorGitSigningRead => ({
    required: 'unset', format: 'unknown', program: 'unchecked', key: 'unchecked', ...over,
  });

  it('answers ok when no signature is required — the common case', () => {
    // commit.gpgsign unset or false needs no signature at all, so the
    // format legs never decide anything.
    expect(contributorGitSigningVerdict(read({ required: 'unset' }))).toBe('ok');
    expect(contributorGitSigningVerdict(read({ required: 'false' }))).toBe('ok');
  });

  it('answers unknown when the gpgsign read itself could not complete', () => {
    expect(contributorGitSigningVerdict(read({ required: 'unknown' }))).toBe('unknown');
  });

  it('answers unknown on an unrecognized or unreadable gpg.format', () => {
    expect(contributorGitSigningVerdict(read({ required: 'true', format: 'unknown' }))).toBe('unknown');
  });

  it('openpgp: ok only when the program and the key are both proven', () => {
    expect(contributorGitSigningVerdict(read({ required: 'true', format: 'openpgp', program: 'present', key: 'present' }))).toBe('ok');
    expect(contributorGitSigningVerdict(read({ required: 'true', format: 'openpgp', program: 'missing', key: 'unchecked' }))).toBe('missing');
    expect(contributorGitSigningVerdict(read({ required: 'true', format: 'openpgp', program: 'unknown', key: 'unchecked' }))).toBe('unknown');
    expect(contributorGitSigningVerdict(read({ required: 'true', format: 'openpgp', program: 'present', key: 'absent' }))).toBe('missing');
    expect(contributorGitSigningVerdict(read({ required: 'true', format: 'openpgp', program: 'present', key: 'unknown' }))).toBe('unknown');
    expect(contributorGitSigningVerdict(read({ required: 'true', format: 'openpgp', program: 'present', key: 'unchecked' }))).toBe('unknown');
  });

  it('ssh: the one ssh-keygen spawn proves program and key together', () => {
    expect(contributorGitSigningVerdict(read({ required: 'true', format: 'ssh', program: 'present', key: 'present' }))).toBe('ok');
    expect(contributorGitSigningVerdict(read({ required: 'true', format: 'ssh', program: 'missing', key: 'unchecked' }))).toBe('missing');
    expect(contributorGitSigningVerdict(read({ required: 'true', format: 'ssh', program: 'unchecked', key: 'absent' }))).toBe('missing');
    expect(contributorGitSigningVerdict(read({ required: 'true', format: 'ssh', program: 'unchecked', key: 'unknown' }))).toBe('unknown');
    expect(contributorGitSigningVerdict(read({ required: 'true', format: 'ssh', program: 'present', key: 'unknown' }))).toBe('unknown');
    expect(contributorGitSigningVerdict(read({ required: 'true', format: 'ssh', program: 'unchecked', key: 'unchecked' }))).toBe('unknown');
  });

  it('x509: a running gpgsm never guesses ok — its keyring is not probed', () => {
    expect(contributorGitSigningVerdict(read({ required: 'true', format: 'x509', program: 'present', key: 'unchecked' }))).toBe('unknown');
    expect(contributorGitSigningVerdict(read({ required: 'true', format: 'x509', program: 'missing', key: 'unchecked' }))).toBe('missing');
    expect(contributorGitSigningVerdict(read({ required: 'true', format: 'x509', program: 'unknown', key: 'unchecked' }))).toBe('unknown');
  });
});

describe('probeGitSigning reads the commit-signing verdict through git config and the signing programs', () => {
  const noBinary = { executable: () => false };
  type SpawnResult = { status: number | null; stdout: string; stderr: string; error?: NodeJS.ErrnoException };
  const ok = (stdout = ''): SpawnResult => ({ status: 0, stdout, stderr: '', error: undefined });
  const enoent = (): SpawnResult => ({ status: null, stdout: '', stderr: '', error: Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }) });

  /** A git-config + program-spawn fake: `config` maps each `git config
   *  --get <key>` to its value (an absent key answers exit 1, unset);
   *  `--bool` reads canonicalize to true/false like git does. `programs`
   *  maps a binary basename to a result or an args-aware handler; an
   *  unlisted binary answers ENOENT so an unstabbed leg can never fake a
   *  pass. */
  const fixture = (
    config: Record<string, string>,
    programs: Record<string, SpawnResult | ((args: string[]) => SpawnResult)> = {},
  ) => {
    const calls: { bin: string; args: string[] }[] = [];
    const run = ((bin: string, args: string[]) => {
      calls.push({ bin, args: [...args] });
      const base = bin.split('/').pop() ?? bin;
      if (base === 'git' && args[0] === 'config') {
        const key = args[args.length - 1]!;
        const v = config[key];
        if (v === undefined) return { status: 1, stdout: '', stderr: '', error: undefined };
        if (args.includes('--bool')) {
          return { status: 0, stdout: /^(true|yes|on|1)$/i.test(v.trim()) ? 'true\n' : 'false\n', stderr: '', error: undefined };
        }
        return { status: 0, stdout: `${v}\n`, stderr: '', error: undefined };
      }
      const handler = programs[base];
      if (handler === undefined) return enoent();
      return typeof handler === 'function' ? handler(args) : handler;
    }) as never;
    return { run, calls };
  };
  const verdict = (run: never, deps: { executable: (path: string) => boolean } = noBinary) =>
    contributorGitSigningVerdict(probeGitSigning(run, deps));

  it('answers ok without touching the signing programs when commit.gpgsign is unset or false', () => {
    // The gate leg decides alone: unset and false both need no signature,
    // so the probe stops after the one --bool read — no gpg.format, no
    // program spawn.
    const configs: Record<string, string>[] = [{}, { 'commit.gpgsign': 'false' }];
    for (const config of configs) {
      const { run, calls } = fixture(config);
      expect(verdict(run)).toBe('ok');
      expect(calls).toEqual([{ bin: 'git', args: ['config', '--bool', '--get', 'commit.gpgsign'] }]);
    }
  });

  it('answers ok for a proven openpgp setup — gpg runs and the keyring lists a secret key', () => {
    const { run, calls } = fixture(
      { 'commit.gpgsign': 'true' },
      { gpg: (args) => args.includes('--version') ? ok('gpg (GnuPG) 2.4.5\n') : ok('sec:3AA5C34371567BD2:1:0:-:x\n') });
    expect(verdict(run)).toBe('ok');
    // The reads walk gpg.format → gpg.openpgp.program → gpg.program before
    // `gpg --version` proves the program, then user.signingkey scopes the
    // key listing — the program is proven before the keyring is touched.
    expect(calls.map(c => c.bin)).toEqual(['git', 'git', 'git', 'git', 'gpg', 'git', 'gpg']);
    const keyList = calls.find(c => c.args.includes('--list-secret-keys'));
    expect(keyList?.args).toEqual(['--batch', '--with-colons', '--list-secret-keys']);
  });

  it('scopes the openpgp key listing to user.signingkey when configured', () => {
    const { run, calls } = fixture(
      { 'commit.gpgsign': 'true', 'user.signingkey': '3AA5C34371567BD2' },
      { gpg: (args) => args.includes('--version') ? ok() : ok('sec:3AA5C34371567BD2:1:0:-:x\n') });
    expect(verdict(run)).toBe('ok');
    const keyList = calls.find(c => c.args.includes('--list-secret-keys'));
    expect(keyList?.args.at(-1)).toBe('3AA5C34371567BD2');
  });

  it('answers missing when the signing program provably does not resolve', () => {
    // gpg ENOENTs on PATH and nothing executable sits on the allowlist —
    // the same 'missing' evidence git itself reports for its own binary.
    const { run } = fixture({ 'commit.gpgsign': 'true' });
    expect(verdict(run)).toBe('missing');
  });

  it('answers missing when the openpgp keyring proves no usable secret key', () => {
    // An empty listing (exit 0, no `sec` line) and gpg's exit 2 on an
    // unmatched pattern are both completed reads proving the key absent.
    const empty = fixture({ 'commit.gpgsign': 'true' },
      { gpg: (args) => args.includes('--version') ? ok() : ok('') });
    expect(verdict(empty.run)).toBe('missing');
    const unmatched = fixture({ 'commit.gpgsign': 'true', 'user.signingkey': 'DEADBEEF' },
      { gpg: (args) => args.includes('--version') ? ok() : { status: 2, stdout: '', stderr: 'gpg: error reading key: No public key', error: undefined } });
    expect(verdict(unmatched.run)).toBe('missing');
  });

  it('answers unknown when a leg cannot complete — never a guessed verdict', () => {
    // A killed --version, an unparseable gpg.format and a failed git
    // config read are all checks that could not complete.
    const killed = fixture({ 'commit.gpgsign': 'true' },
      { gpg: (args) => args.includes('--version') ? { status: null, stdout: '', stderr: '', error: undefined } : ok() });
    expect(verdict(killed.run)).toBe('unknown');
    expect(verdict(fixture({ 'commit.gpgsign': 'true', 'gpg.format': 'bogus' }).run)).toBe('unknown');
    const gitDown = ((bin: string) => bin === 'git'
      ? { status: null, stdout: '', stderr: '', error: undefined }
      : enoent()) as never;
    expect(verdict(gitDown)).toBe('unknown');
  });

  it('ssh format: answers missing when neither user.signingkey nor gpg.ssh.defaultKeyCommand exists', () => {
    const { run, calls } = fixture({ 'commit.gpgsign': 'true', 'gpg.format': 'ssh' });
    expect(verdict(run)).toBe('missing');
    // The deterministic git error needs no ssh-keygen spawn to prove.
    expect(calls.some(c => c.bin === 'ssh-keygen')).toBe(false);
  });

  it('ssh format: answers unknown when the key is agent-held, command-produced or custom-programmed', () => {
    // key:: specs, gpg.ssh.defaultKeyCommand output and a custom
    // gpg.ssh.program all leave key material the probe cannot list.
    expect(verdict(fixture({ 'commit.gpgsign': 'true', 'gpg.format': 'ssh', 'user.signingkey': 'key::ssh-ed25519 AAAA' }).run)).toBe('unknown');
    expect(verdict(fixture({ 'commit.gpgsign': 'true', 'gpg.format': 'ssh', 'gpg.ssh.defaultKeyCommand': 'ssh-add -L' }).run)).toBe('unknown');
    expect(verdict(fixture({ 'commit.gpgsign': 'true', 'gpg.format': 'ssh', 'gpg.ssh.program': '/opt/custom/sign' }).run)).toBe('unknown');
  });

  it('ssh format: proves an absolute key path through ssh-keygen -l -f', () => {
    // statSync is the real filesystem — the fixture writes an actual file
    // so the path leg resolves; only the ssh-keygen spawn is faked.
    const keyPath = join(dir, 'id_ed25519');
    writeFileSync(keyPath, 'fake-key\n');
    const { run, calls } = fixture(
      { 'commit.gpgsign': 'true', 'gpg.format': 'ssh', 'user.signingkey': keyPath },
      { 'ssh-keygen': ok('256 SHA256:abc comment (ED25519)\n') });
    expect(verdict(run)).toBe('ok');
    const lf = calls.find(c => c.bin === 'ssh-keygen');
    expect(lf?.args).toEqual(['-l', '-f', keyPath]);
  });

  it('ssh format: answers missing when the signingkey path does not exist', () => {
    const { run, calls } = fixture({ 'commit.gpgsign': 'true', 'gpg.format': 'ssh', 'user.signingkey': join(dir, 'no-such-key') });
    expect(verdict(run)).toBe('missing');
    expect(calls.some(c => c.bin === 'ssh-keygen')).toBe(false);
  });

  it('ssh format: answers missing when ssh-keygen provably does not resolve', () => {
    const keyPath = join(dir, 'id_ed25519');
    writeFileSync(keyPath, 'fake-key\n');
    const { run } = fixture({ 'commit.gpgsign': 'true', 'gpg.format': 'ssh', 'user.signingkey': keyPath });
    // ssh-keygen unlisted → ENOENT with nothing executable on the
    // allowlist — the program leg's provable 'missing'.
    expect(verdict(run)).toBe('missing');
  });

  it('x509 format: a running gpgsm stays unknown — its keyring is not probed', () => {
    expect(verdict(fixture({ 'commit.gpgsign': 'true', 'gpg.format': 'x509' }, { gpgsm: ok('gpgsm (GnuPG) 2.4.5\n') }).run)).toBe('unknown');
    expect(verdict(fixture({ 'commit.gpgsign': 'true', 'gpg.format': 'x509' }).run)).toBe('missing');
  });

  it('falls back to an allowlisted program when PATH found none', () => {
    // The same PATH-stripped-session fallback the git reads get: gpg
    // ENOENTs on the bare name, the allowlisted install path answers, and
    // both program spawns run against it.
    const deps = { executable: (path: string) => path === '/opt/homebrew/bin/gpg' };
    const calls: string[] = [];
    const run = ((bin: string, args: string[]) => {
      calls.push(bin);
      const base = bin.split('/').pop();
      if (base === 'git' && args[0] === 'config') {
        const key = args[args.length - 1]!;
        return key === 'commit.gpgsign'
          ? { status: 0, stdout: 'true\n', stderr: '', error: undefined }
          : { status: 1, stdout: '', stderr: '', error: undefined };
      }
      if (base === 'gpg') {
        if (bin === 'gpg') return enoent();
        return args.includes('--version')
          ? { status: 0, stdout: 'gpg 2.4\n', stderr: '', error: undefined }
          : { status: 0, stdout: 'sec:abc:1:0:-:x\n', stderr: '', error: undefined };
      }
      return enoent();
    }) as never;
    expect(verdict(run, deps)).toBe('ok');
    expect(calls.filter(b => b === '/opt/homebrew/bin/gpg')).toHaveLength(2);
  });
});

describe('contributorForkRemote classifies git remote -v output for the fork push shape', () => {
  it('answers ok when a push url addresses a GitHub fork of the canonical repo', () => {
    // https, ssh://, scp-like and git@ spellings carry the same
    // github.com/<owner>/phantom shape, matched case-insensitively; the
    // remote name is irrelevant — `fork` per the doc, `origin` when the
    // contributor cloned their fork directly.
    for (const out of [
      'fork\thttps://github.com/octocat/phantom.git (fetch)\nfork\thttps://github.com/octocat/phantom.git (push)\n',
      'origin\thttps://github.com/octocat/phantom (fetch)\norigin\thttps://github.com/octocat/phantom (push)\n',
      'fork\tgit@github.com:octocat/phantom.git (fetch)\nfork\tgit@github.com:octocat/phantom.git (push)\n',
      'fork\tssh://git@github.com/octocat/phantom.git (fetch)\nfork\tssh://git@github.com/octocat/phantom.git (push)\n',
      'fork\thttps://github.com/OctoCat/Phantom.GIT (fetch)\nfork\thttps://github.com/OctoCat/Phantom.GIT (push)\n',
      'fork\thttps://github.com/octocat/phantom/ (fetch)\nfork\thttps://github.com/octocat/phantom/ (push)\n',
      // A partial clone (`git clone --filter=blob:none`, the documented
      // sparse-checkout path) appends git's ` [<filter>]` promisor
      // annotation to each fetch line — parsed output, not a malformed
      // line that would degrade the verdict to 'unknown'.
      'fork\thttps://github.com/octocat/phantom.git (fetch) [blob:none]\nfork\thttps://github.com/octocat/phantom.git (push)\n',
      'origin\thttps://github.com/octocat/phantom.git (fetch) [tree:0]\norigin\thttps://github.com/octocat/phantom.git (push) [blob:none]\n',
    ]) {
      expect(contributorForkRemote(out)).toBe('ok');
    }
  });

  it('answers missing when the read completed with no fork-shaped push url', () => {
    // Upstream-only remotes (the ashlrai/phantom clone the doc warns
    // about), unrelated hosts, sibling or renamed repositories, a
    // pushurl pinned to upstream behind a fork fetch url, fetch-only
    // output and the remote-less checkout's empty output are all the
    // positive 'missing': git ran and listed no push target that is a
    // fork of the canonical repo.
    for (const out of [
      'origin\thttps://github.com/ashlrai/phantom.git (fetch)\norigin\thttps://github.com/ashlrai/phantom.git (push)\n',
      'origin\thttps://gitlab.com/octocat/phantom.git (fetch)\norigin\thttps://gitlab.com/octocat/phantom.git (push)\n',
      'origin\thttps://github.com.evil.com/octocat/phantom.git (fetch)\norigin\thttps://github.com.evil.com/octocat/phantom.git (push)\n',
      'origin\thttps://github.com/octocat/other.git (fetch)\norigin\thttps://github.com/octocat/other.git (push)\n',
      'origin\thttps://github.com/octocat/phantom-old.git (fetch)\norigin\thttps://github.com/octocat/phantom-old.git (push)\n',
      'origin\thttps://github.com/octocat/phantom/tree/main (fetch)\norigin\thttps://github.com/octocat/phantom/tree/main (push)\n',
      'fork\thttps://github.com/octocat/phantom.git (fetch)\nfork\thttps://github.com/ashlrai/phantom.git (push)\n',
      'origin\thttps://github.com/ashlrai/phantom.git (fetch)\n',
      // The same partial-clone annotation on an upstream-only listing —
      // the positive 'missing' still answers, the filter suffix is not
      // an unparseable line.
      'origin\thttps://github.com/ashlrai/phantom.git (fetch) [blob:none]\norigin\thttps://github.com/ashlrai/phantom.git (push)\n',
      '',
      '\n\n',
    ]) {
      expect(contributorForkRemote(out)).toBe('missing');
    }
  });

  it('answers unknown when a non-blank line does not parse as remote -v output', () => {
    // A line the parser cannot account for means the remote set cannot be
    // fully read — honestly 'unknown', never a guessed 'missing' that
    // would prescribe `git remote add fork` over a remote that exists.
    // The unparseable line must precede any fork push url: a valid fork
    // push line already proves 'ok' on its own, so garbage after it
    // cannot un-prove the remote that was found.
    expect(contributorForkRemote('garbage line\n')).toBe('unknown');
    expect(contributorForkRemote('trailing junk\nfork\thttps://github.com/octocat/phantom.git (push)\n')).toBe('unknown');
    // The promisor annotation is exactly one bracketed suffix: trailing
    // text without brackets, or a second bracketed suffix git never
    // emits, is still a line the remote set cannot be accounted for.
    expect(contributorForkRemote('fork\thttps://github.com/octocat/phantom.git (push) trailing\n')).toBe('unknown');
    expect(contributorForkRemote('fork\thttps://github.com/octocat/phantom.git (push) [a] [b]\n')).toBe('unknown');
  });
});

describe('contributorUpstreamRemote classifies git remote -v output for the canonical origin fetch', () => {
  it('answers ok when origin\'s fetch url addresses the canonical repo', () => {
    // https, ssh://, scp-like and git@ spellings carry the same
    // github.com/ashlrai/phantom shape, matched case-insensitively; the
    // documented layout pairs it with a fork remote, and the set-url
    // --push layout (canonical fetch, fork push through `origin`) reads
    // 'ok' on the fetch line alone — only `(fetch)` lines count.
    for (const out of [
      'origin\thttps://github.com/ashlrai/phantom.git (fetch)\norigin\thttps://github.com/ashlrai/phantom.git (push)\nfork\thttps://github.com/octocat/phantom.git (fetch)\nfork\thttps://github.com/octocat/phantom.git (push)\n',
      'origin\thttps://github.com/ashlrai/phantom (fetch)\norigin\thttps://github.com/ashlrai/phantom (push)\n',
      'origin\tgit@github.com:ashlrai/phantom.git (fetch)\norigin\tgit@github.com:ashlrai/phantom.git (push)\n',
      'origin\tssh://git@github.com/ashlrai/phantom.git (fetch)\norigin\tssh://git@github.com/ashlrai/phantom.git (push)\n',
      'origin\thttps://github.com/Ashlrai/Phantom.GIT (fetch)\norigin\thttps://github.com/Ashlrai/Phantom.GIT (push)\n',
      'origin\thttps://github.com/ashlrai/phantom/ (fetch)\norigin\thttps://github.com/ashlrai/phantom/ (push)\n',
      'origin\thttps://github.com/ashlrai/phantom.git (fetch)\norigin\thttps://github.com/octocat/phantom.git (push)\n',
      // A multi-valued remote.origin.url lists a second fetch line —
      // either one naming canonical proves `git fetch origin` reaches
      // upstream.
      'origin\thttps://github.com/octocat/phantom.git (fetch)\norigin\thttps://github.com/ashlrai/phantom.git (fetch)\n',
      // A partial clone's ` [<filter>]` promisor annotation rides the
      // fetch lines — the documented sparse-checkout clone shape still
      // proves 'ok' (and 'missing' below) instead of degrading to
      // 'unknown' on output git completed fine.
      'origin\thttps://github.com/ashlrai/phantom.git (fetch) [blob:none]\norigin\thttps://github.com/ashlrai/phantom.git (push)\nfork\thttps://github.com/octocat/phantom.git (fetch) [blob:none]\nfork\thttps://github.com/octocat/phantom.git (push)\n',
    ]) {
      expect(contributorUpstreamRemote(out)).toBe('ok');
    }
  });

  it('answers missing when the read completed with no canonical origin fetch url', () => {
    // The trap cases first: a fork-first clone (GitHub's default —
    // forkRemote reads 'ok' on this exact listing since origin's push
    // url IS the fork shape) and the sibling repos' taught layout
    // (fork `origin` plus canonical `upstream` — `git fetch upstream`
    // works but verify-changed still diffs the fork's origin/master).
    // Then unrelated or absent origins, canonical urls under other
    // remote names or on push lines only, fetch-only output and the
    // remote-less checkout's empty output — all the positive 'missing':
    // git ran and `origin` does not fetch upstream.
    for (const out of [
      'origin\thttps://github.com/octocat/phantom.git (fetch)\norigin\thttps://github.com/octocat/phantom.git (push)\n',
      'origin\thttps://github.com/octocat/phantom.git (fetch)\norigin\thttps://github.com/octocat/phantom.git (push)\nupstream\thttps://github.com/ashlrai/phantom.git (fetch)\nupstream\thttps://github.com/ashlrai/phantom.git (push)\n',
      'origin\thttps://github.com/octocat/other.git (fetch)\norigin\thttps://github.com/octocat/other.git (push)\n',
      'origin\thttps://gitlab.com/ashlrai/phantom.git (fetch)\norigin\thttps://gitlab.com/ashlrai/phantom.git (push)\n',
      'origin\thttps://github.com.evil.com/ashlrai/phantom.git (fetch)\norigin\thttps://github.com.evil.com/ashlrai/phantom.git (push)\n',
      'origin\thttps://github.com/ashlrai/phantom-old.git (fetch)\norigin\thttps://github.com/ashlrai/phantom-old.git (push)\n',
      'origin\thttps://github.com/ashlrai/phantom/tree/main (fetch)\norigin\thttps://github.com/ashlrai/phantom/tree/main (push)\n',
      // Fetch is what `git fetch origin` reads: a canonical PUSH url
      // behind a fork fetch url does not satisfy the check.
      'origin\thttps://github.com/octocat/phantom.git (fetch)\norigin\thttps://github.com/ashlrai/phantom.git (push)\n',
      'upstream\thttps://github.com/ashlrai/phantom.git (fetch)\nupstream\thttps://github.com/ashlrai/phantom.git (push)\n',
      'origin\thttps://github.com/ashlrai/phantom.git (push)\n',
      'fork\thttps://github.com/octocat/phantom.git (fetch)\nfork\thttps://github.com/octocat/phantom.git (push)\n',
      // Partial-clone fetch annotations (` [<filter>]`) on a fork-first
      // clone — still the positive 'missing': origin does not fetch
      // upstream.
      'origin\thttps://github.com/octocat/phantom.git (fetch) [blob:none]\norigin\thttps://github.com/octocat/phantom.git (push)\n',
      '',
      '\n\n',
    ]) {
      expect(contributorUpstreamRemote(out)).toBe('missing');
    }
  });

  it('answers unknown when a non-blank line does not parse before a canonical origin fetch proves ok', () => {
    // A line the parser cannot account for means the remote set cannot
    // be fully read — honestly 'unknown', never a guessed 'missing'
    // that would prescribe a remote fix over a remote that exists. The
    // unparseable line must precede the canonical origin fetch url: a
    // valid one already proves 'ok' on its own, so garbage after it
    // cannot un-prove the remote that was found.
    expect(contributorUpstreamRemote('garbage line\n')).toBe('unknown');
    expect(contributorUpstreamRemote('trailing junk\norigin\thttps://github.com/ashlrai/phantom.git (fetch)\n')).toBe('unknown');
    expect(contributorUpstreamRemote('origin\thttps://github.com/octocat/phantom.git (fetch)\ngarbage\n')).toBe('unknown');
    expect(contributorUpstreamRemote('origin\thttps://github.com/ashlrai/phantom.git (fetch)\ngarbage\n')).toBe('ok');
    // One bracketed promisor suffix parses; anything more does not.
    expect(contributorUpstreamRemote('origin\thttps://github.com/ashlrai/phantom.git (fetch) [a] [b]\n')).toBe('unknown');
  });
});

describe('probeForkRemote reads the checkout fork-remote verdict through git remote -v', () => {
  const noBinary = { executable: () => false };
  const forkOut = 'fork\thttps://github.com/octocat/phantom.git (fetch)\nfork\thttps://github.com/octocat/phantom.git (push)\n';
  const upstreamOut = 'origin\thttps://github.com/ashlrai/phantom.git (fetch)\norigin\thttps://github.com/ashlrai/phantom.git (push)\n';

  it('spawns `git -C <root> remote -v` — the read-only remote listing', () => {
    // remote -v lists each remote's fetch and push urls — the push url is
    // remote.<name>.pushurl when set, else the fetch url, exactly what
    // `git push <remote>` targets — and writes nothing.
    const seen: { bin: string; args: string[] }[] = [];
    const run = ((bin: string, args: string[]) => {
      seen.push({ bin, args });
      return { status: 0, stdout: forkOut, stderr: '', error: undefined };
    }) as never;
    expect(probeForkRemote('/work/phantom', run, noBinary)).toBe('ok');
    expect(seen).toEqual([{ bin: 'git', args: ['-C', '/work/phantom', 'remote', '-v'] }]);
  });

  it('answers ok or missing per the push urls the listing carried', () => {
    const okRun = (() => ({ status: 0, stdout: forkOut, stderr: '', error: undefined })) as never;
    const missingRun = (() => ({ status: 0, stdout: upstreamOut, stderr: '', error: undefined })) as never;
    const emptyRun = (() => ({ status: 0, stdout: '', stderr: '', error: undefined })) as never;
    expect(probeForkRemote('/work/phantom', okRun, noBinary)).toBe('ok');
    expect(probeForkRemote('/work/phantom', missingRun, noBinary)).toBe('missing');
    // A remote-less checkout lists nothing — the positive 'missing'.
    expect(probeForkRemote('/work/phantom', emptyRun, noBinary)).toBe('missing');
    // A partial clone's ` [<filter>]` promisor annotation on the fetch
    // lines is parsed output — the documented sparse-checkout shape
    // still answers 'missing' on an upstream-only listing.
    const partialRun = (() => ({
      status: 0,
      stdout: 'origin\thttps://github.com/ashlrai/phantom.git (fetch) [blob:none]\norigin\thttps://github.com/ashlrai/phantom.git (push)\n',
      stderr: '', error: undefined,
    })) as never;
    expect(probeForkRemote('/work/phantom', partialRun, noBinary)).toBe('missing');
  });

  it('answers unknown when the check cannot complete — never a verdict', () => {
    // A killed or timed-out probe reports null status with no error; any
    // nonzero exit means git ran and refused, so the remote set was never
    // read; a spawn failure that is not ENOENT and an ENOENT with nothing
    // resolvable on the allowlist are all checks that could not run; and
    // output the classifier cannot fully parse is the same honest
    // 'unknown', never a guessed 'missing'.
    const failRun = (status: number | null, stdout = '') =>
      (() => ({ status, stdout, stderr: '', error: undefined })) as never;
    const errRun = (code: string) => (() => ({ status: null, stdout: '', stderr: '', error: Object.assign(new Error(`spawn git ${code}`), { code }) })) as never;
    expect(probeForkRemote('/work/phantom', failRun(null), noBinary)).toBe('unknown');
    expect(probeForkRemote('/work/phantom', failRun(128), noBinary)).toBe('unknown');
    expect(probeForkRemote('/work/phantom', errRun('EACCES'), noBinary)).toBe('unknown');
    expect(probeForkRemote('/work/phantom', errRun('ENOENT'), noBinary)).toBe('unknown');
    expect(probeForkRemote('/work/phantom', failRun(0, 'not a remote -v line\n'), noBinary)).toBe('unknown');
  });

  it('falls back to an allowlisted git when PATH found none', () => {
    // A PATH-stripped agent session still gets a verdict: the first ENOENT
    // on the bare name re-spawns against the allowlisted install path —
    // the same fallback probeGitRepo gives git.
    const deps = { executable: (path: string) => path === '/opt/homebrew/bin/git' };
    const calls: string[] = [];
    const run = ((bin: string) => {
      calls.push(bin);
      if (bin === 'git') return { error: Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' }) };
      return { status: 0, stdout: forkOut, stderr: '', error: undefined };
    }) as never;
    expect(probeForkRemote('/work/phantom', run, deps)).toBe('ok');
    expect(calls).toEqual(['git', '/opt/homebrew/bin/git']);
  });
});

describe('probeUpstreamRemote reads the checkout upstream-remote verdict through git remote -v', () => {
  const noBinary = { executable: () => false };
  const upstreamOut = 'origin\thttps://github.com/ashlrai/phantom.git (fetch)\norigin\thttps://github.com/ashlrai/phantom.git (push)\nfork\thttps://github.com/octocat/phantom.git (fetch)\nfork\thttps://github.com/octocat/phantom.git (push)\n';
  const forkCloneOut = 'origin\thttps://github.com/octocat/phantom.git (fetch)\norigin\thttps://github.com/octocat/phantom.git (push)\n';
  const siblingOut = 'origin\thttps://github.com/octocat/phantom.git (fetch)\norigin\thttps://github.com/octocat/phantom.git (push)\nupstream\thttps://github.com/ashlrai/phantom.git (fetch)\nupstream\thttps://github.com/ashlrai/phantom.git (push)\n';

  it('spawns `git -C <root> remote -v` — the same read-only remote listing', () => {
    // remote -v lists each remote's fetch and push urls; the fetch url
    // is remote.<name>.url, exactly what `git fetch <name>` reads — and
    // writes nothing.
    const seen: { bin: string; args: string[] }[] = [];
    const run = ((bin: string, args: string[]) => {
      seen.push({ bin, args });
      return { status: 0, stdout: upstreamOut, stderr: '', error: undefined };
    }) as never;
    expect(probeUpstreamRemote('/work/phantom', run, noBinary)).toBe('ok');
    expect(seen).toEqual([{ bin: 'git', args: ['-C', '/work/phantom', 'remote', '-v'] }]);
  });

  it('answers ok or missing per the fetch urls the listing carried', () => {
    const okRun = (() => ({ status: 0, stdout: upstreamOut, stderr: '', error: undefined })) as never;
    const missingRun = (() => ({ status: 0, stdout: forkCloneOut, stderr: '', error: undefined })) as never;
    // The sibling repos' layout — canonical under `upstream`, fork under
    // `origin` — is the positive 'missing': `git fetch upstream` works
    // but verify-changed still diffs the fork's origin/master.
    const siblingRun = (() => ({ status: 0, stdout: siblingOut, stderr: '', error: undefined })) as never;
    const emptyRun = (() => ({ status: 0, stdout: '', stderr: '', error: undefined })) as never;
    expect(probeUpstreamRemote('/work/phantom', okRun, noBinary)).toBe('ok');
    expect(probeUpstreamRemote('/work/phantom', missingRun, noBinary)).toBe('missing');
    expect(probeUpstreamRemote('/work/phantom', siblingRun, noBinary)).toBe('missing');
    // A remote-less checkout lists nothing — the positive 'missing'.
    expect(probeUpstreamRemote('/work/phantom', emptyRun, noBinary)).toBe('missing');
    // The partial-clone ` [<filter>]` annotation on origin's fetch line
    // still proves 'ok' — the documented sparse-checkout clone shape.
    const partialRun = (() => ({
      status: 0,
      stdout: 'origin\thttps://github.com/ashlrai/phantom.git (fetch) [blob:none]\norigin\thttps://github.com/ashlrai/phantom.git (push)\nfork\thttps://github.com/octocat/phantom.git (fetch) [blob:none]\nfork\thttps://github.com/octocat/phantom.git (push)\n',
      stderr: '', error: undefined,
    })) as never;
    expect(probeUpstreamRemote('/work/phantom', partialRun, noBinary)).toBe('ok');
  });

  it('answers unknown when the check cannot complete — never a verdict', () => {
    // A killed or timed-out probe reports null status with no error; any
    // nonzero exit means git ran and refused, so the remote set was never
    // read; a spawn failure that is not ENOENT and an ENOENT with nothing
    // resolvable on the allowlist are all checks that could not run; and
    // output the classifier cannot fully parse is the same honest
    // 'unknown', never a guessed 'missing'.
    const failRun = (status: number | null, stdout = '') =>
      (() => ({ status, stdout, stderr: '', error: undefined })) as never;
    const errRun = (code: string) => (() => ({ status: null, stdout: '', stderr: '', error: Object.assign(new Error(`spawn git ${code}`), { code }) })) as never;
    expect(probeUpstreamRemote('/work/phantom', failRun(null), noBinary)).toBe('unknown');
    expect(probeUpstreamRemote('/work/phantom', failRun(128), noBinary)).toBe('unknown');
    expect(probeUpstreamRemote('/work/phantom', errRun('EACCES'), noBinary)).toBe('unknown');
    expect(probeUpstreamRemote('/work/phantom', errRun('ENOENT'), noBinary)).toBe('unknown');
    expect(probeUpstreamRemote('/work/phantom', failRun(0, 'not a remote -v line\n'), noBinary)).toBe('unknown');
  });

  it('falls back to an allowlisted git when PATH found none', () => {
    // A PATH-stripped agent session still gets a verdict: the first ENOENT
    // on the bare name re-spawns against the allowlisted install path —
    // the same fallback probeForkRemote gives git.
    const deps = { executable: (path: string) => path === '/opt/homebrew/bin/git' };
    const calls: string[] = [];
    const run = ((bin: string) => {
      calls.push(bin);
      if (bin === 'git') return { error: Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' }) };
      return { status: 0, stdout: upstreamOut, stderr: '', error: undefined };
    }) as never;
    expect(probeUpstreamRemote('/work/phantom', run, deps)).toBe('ok');
    expect(calls).toEqual(['git', '/opt/homebrew/bin/git']);
  });
});

describe('contributorForkPushUrl and contributorPushTransport isolate the fork push target', () => {
  it('returns the first fork-shaped push url and null when none parses', () => {
    // Only (push) lines count — a fork fetch url behind an upstream push
    // url is not a push target — and the first fork push url wins, in
    // every spelling isForkRemoteUrl accepts.
    expect(contributorForkPushUrl(
      'fork\thttps://github.com/octocat/phantom.git (fetch)\nfork\thttps://github.com/octocat/phantom.git (push)\n',
    )).toBe('https://github.com/octocat/phantom.git');
    // The partial-clone ` [<filter>]` annotation on the fetch line does
    // not hide the fork push url behind it.
    expect(contributorForkPushUrl(
      'fork\thttps://github.com/octocat/phantom.git (fetch) [blob:none]\nfork\thttps://github.com/octocat/phantom.git (push)\n',
    )).toBe('https://github.com/octocat/phantom.git');
    expect(contributorForkPushUrl(
      'fork\thttps://github.com/octocat/phantom.git (fetch)\nfork\thttps://github.com/ashlrai/phantom.git (push)\n',
    )).toBeNull();
    expect(contributorForkPushUrl(
      'origin\thttps://github.com/ashlrai/phantom.git (fetch)\norigin\thttps://github.com/ashlrai/phantom.git (push)\n',
    )).toBeNull();
    // An unparseable line before any fork push url means the remote set
    // cannot be fully accounted — null, never a guessed url.
    expect(contributorForkPushUrl('garbage\nfork\thttps://github.com/octocat/phantom.git (push)\n')).toBeNull();
  });

  it('classifies https, ssh and other transports', () => {
    expect(contributorPushTransport('https://github.com/octocat/phantom.git')).toBe('https');
    expect(contributorPushTransport('http://github.com/octocat/phantom')).toBe('https');
    expect(contributorPushTransport('ssh://git@github.com/octocat/phantom.git')).toBe('ssh');
    expect(contributorPushTransport('ssh://git@github.com:22/octocat/phantom.git')).toBe('ssh');
    expect(contributorPushTransport('git@github.com:octocat/phantom.git')).toBe('ssh');
    expect(contributorPushTransport('git://github.com/octocat/phantom.git')).toBe('other');
    expect(contributorPushTransport('/local/path/phantom')).toBe('other');
  });
});

describe('probePushAuth proves push authentication through the fork remote transport', () => {
  const noBinary = { executable: () => false };
  const httpsOut = 'fork\thttps://github.com/octocat/phantom.git (fetch)\nfork\thttps://github.com/octocat/phantom.git (push)\n';
  const sshOut = 'fork\tgit@github.com:octocat/phantom.git (fetch)\nfork\tgit@github.com:octocat/phantom.git (push)\n';
  const upstreamOut = 'origin\thttps://github.com/ashlrai/phantom.git (fetch)\norigin\thttps://github.com/ashlrai/phantom.git (push)\n';
  const gitOut = 'fork\tgit://github.com/octocat/phantom.git (fetch)\nfork\tgit://github.com/octocat/phantom.git (push)\n';
  /** A fake spawn answering `git remote -v` with `remoteOut`, then the
   *  transport check with `check`: records every call for assertions. */
  const runFor = (remoteOut: string, check: (bin: string, args: string[], opts: Record<string, unknown>) => unknown) => {
    const calls: { bin: string; args: string[]; opts: Record<string, unknown> }[] = [];
    const run = ((bin: string, args: string[], opts: Record<string, unknown> = {}) => {
      calls.push({ bin, args, opts });
      if (args[0] === '-C') return { status: 0, stdout: remoteOut, stderr: '', error: undefined };
      return check(bin, args, opts);
    }) as never;
    return { run, calls };
  };

  it('spawns `git remote -v` then `git credential fill` for an https fork remote', () => {
    // The fill feeds the same query `git push https://github.com/...`
    // consults — protocol/host, blank line — with terminal prompts
    // disabled so a prompting helper cannot hang status, and a stored
    // password answers 'ok'.
    const { run, calls } = runFor(httpsOut, () => ({ status: 0, stdout: 'username=octocat\npassword=secret-token\n', stderr: '', error: undefined }));
    expect(probePushAuth('/work/phantom', run, noBinary)).toBe('ok');
    // The partial-clone ` [<filter>]` annotation on the fetch line does
    // not hide the fork push url: the transport check still runs.
    const partial = runFor(
      'fork\thttps://github.com/octocat/phantom.git (fetch) [blob:none]\nfork\thttps://github.com/octocat/phantom.git (push)\n',
      () => ({ status: 0, stdout: 'password=token\n', stderr: '', error: undefined }));
    expect(probePushAuth('/work/phantom', partial.run, noBinary)).toBe('ok');
    expect(calls.map(c => [c.bin, c.args.join(' ')])).toEqual([
      ['git', '-C /work/phantom remote -v'],
      ['git', 'credential fill'],
    ]);
    const fill = calls[1]!;
    expect(fill.opts?.['input']).toBe('protocol=https\nhost=github.com\n\n');
    expect((fill.opts?.['env'] as Record<string, string>)['GIT_TERMINAL_PROMPT']).toBe('0');
    expect(fill.opts?.['timeout']).toBe(10_000);
  });

  it('answers missing when the https credential fill completes with no stored password', () => {
    // A clean fill that carries no password= field is the positive
    // 'missing': git push would hit the same empty helper chain and die
    // on the credential prompt. A username alone does not authenticate.
    for (const stdout of ['', 'username=octocat\n', 'password=\n']) {
      const { run } = runFor(httpsOut, () => ({ status: 0, stdout, stderr: '', error: undefined }));
      expect(probePushAuth('/work/phantom', run, noBinary), JSON.stringify(stdout)).toBe('missing');
    }
  });

  it('answers ok or missing per the ssh handshake text, never the exit code', () => {
    // GitHub's `ssh -T` exits 1 even on success, so the verdict reads the
    // answer: "successfully authenticated" proves the key, "Permission
    // denied" is the completed refusal push would hit.
    const authed = runFor(sshOut, () => ({ status: 1, stdout: '', stderr: "Hi octocat! You've successfully authenticated, but GitHub does not provide shell access.\n", error: undefined }));
    expect(probePushAuth('/work/phantom', authed.run, noBinary)).toBe('ok');
    const denied = runFor(sshOut, () => ({ status: 255, stdout: '', stderr: 'git@github.com: Permission denied (publickey).\n', error: undefined }));
    expect(probePushAuth('/work/phantom', denied.run, noBinary)).toBe('missing');
    // The ssh spawn is the bounded BatchMode auth-only probe: no prompts,
    // no known-hosts reads or writes, a connect timeout inside the spawn
    // bound.
    const sshCall = denied.calls[1]!;
    expect(sshCall.bin).toBe('ssh');
    expect(sshCall.args).toEqual(['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8',
      '-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null', '-T', 'git@github.com']);
    expect(sshCall.opts?.['timeout']).toBe(15_000);
  });

  it('answers unknown when the check cannot complete — never a verdict', () => {
    // No fork push url on the re-read (the remote set changed mid-status
    // or the listing did not parse), a nonzero or killed remote -v, a
    // transport neither check covers, a failed/killed credential fill,
    // an ssh answer that is neither authenticated nor denied, and spawn
    // failures are all checks that could not complete.
    expect(probePushAuth('/work/phantom', runFor(upstreamOut, () => ({ status: 0 })).run, noBinary)).toBe('unknown');
    expect(probePushAuth('/work/phantom', runFor('garbage\n', () => ({ status: 0 })).run, noBinary)).toBe('unknown');
    const failRemote = ((bin: string, args: string[]) =>
      args[0] === '-C' ? { status: 128, stdout: '', stderr: '', error: undefined } : { status: 0 }) as never;
    expect(probePushAuth('/work/phantom', failRemote, noBinary)).toBe('unknown');
    expect(probePushAuth('/work/phantom', runFor(gitOut, () => ({ status: 0 })).run, noBinary)).toBe('unknown');
    const fillFail = runFor(httpsOut, () => ({ status: 1, stdout: '', stderr: 'fatal: unable to get credential', error: undefined }));
    expect(probePushAuth('/work/phantom', fillFail.run, noBinary)).toBe('unknown');
    const fillKilled = runFor(httpsOut, () => ({ status: null, stdout: '', stderr: '', error: Object.assign(new Error('spawn git ETIMEDOUT'), { code: 'ETIMEDOUT' }) }));
    expect(probePushAuth('/work/phantom', fillKilled.run, noBinary)).toBe('unknown');
    const sshUnreachable = runFor(sshOut, () => ({ status: 255, stdout: '', stderr: 'ssh: connect to host github.com port 22: Operation timed out', error: undefined }));
    expect(probePushAuth('/work/phantom', sshUnreachable.run, noBinary)).toBe('unknown');
    const sshMissing = runFor(sshOut, () => ({ status: null, stdout: '', stderr: '', error: Object.assign(new Error('spawn ssh ENOENT'), { code: 'ENOENT' }) }));
    expect(probePushAuth('/work/phantom', sshMissing.run, noBinary)).toBe('unknown');
    const spawnFail = ((bin: string) => ({ status: null, stdout: '', stderr: '', error: Object.assign(new Error(`spawn ${bin} EACCES`), { code: 'EACCES' }) })) as never;
    expect(probePushAuth('/work/phantom', spawnFail, noBinary)).toBe('unknown');
  });

  it('falls back to an allowlisted git when PATH found none', () => {
    // The remote -v and credential fill spawns share the resolved binary:
    // a PATH-stripped agent session still gets a verdict through the
    // allowlisted install path, the same fallback probeForkRemote gives.
    const deps = { executable: (path: string) => path === '/opt/homebrew/bin/git' };
    const calls: string[] = [];
    const run = ((bin: string, args: string[]) => {
      calls.push(`${bin} ${args.join(' ')}`);
      if (bin === 'git') return { error: Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' }) };
      if (args[0] === '-C') return { status: 0, stdout: httpsOut, stderr: '', error: undefined };
      return { status: 0, stdout: 'password=token\n', stderr: '', error: undefined };
    }) as never;
    expect(probePushAuth('/work/phantom', run, deps)).toBe('ok');
    expect(calls).toEqual([
      'git -C /work/phantom remote -v',
      '/opt/homebrew/bin/git -C /work/phantom remote -v',
      '/opt/homebrew/bin/git credential fill',
    ]);
  });
});

describe('phm node contributor status pushAuth', () => {
  const checkout = async () => ({ present: true, root: '/work/phantom' });

  it('reports pushAuth on status --json only beside a fork remote that exists', async () => {
    // The seam owns the verdict verbatim; the field exists only when the
    // checkout resolved a present root, gitRepo read 'ok' AND forkRemote
    // read 'ok' — every other state has no fork push target to
    // authenticate, so pushAuth stays off the reply rather than claiming
    // a check that never ran.
    for (const pushAuth of ['ok', 'missing', 'unknown'] as const) {
      const { out } = await statusJson({ checkout, pushAuth: () => pushAuth });
      expect(out).toMatchObject({ pushAuth });
    }
    for (const forkRemote of ['missing', 'unknown'] as const) {
      const { out } = await statusJson({ checkout, forkRemote: () => forkRemote, pushAuth: () => 'ok' });
      expect(out).not.toHaveProperty('pushAuth');
    }
    const absent = await statusJson({
      checkout: async () => ({ present: false, root: null }), pushAuth: () => 'ok',
    });
    expect(absent.out).not.toHaveProperty('pushAuth');
    const unreported = await statusJson({ checkout: async () => null, phmPublished: () => null, pushAuth: () => 'ok' });
    expect(unreported.out).not.toHaveProperty('pushAuth');
    // The seam never fires without a fork push target: a throwing dep
    // proves the gated paths never reach the probe.
    const boom = () => { throw new Error('pushAuth must not run without a fork remote'); };
    for (const deps of [
      { checkout, forkRemote: () => 'missing' as const },
      { checkout, forkRemote: () => 'unknown' as const },
      { checkout: async () => ({ present: false as const, root: null }), forkRemote: () => 'ok' as const },
    ]) {
      const { code, out } = await statusJson({ ...deps, pushAuth: boom });
      expect(code).toBe(0);
      expect(out).not.toHaveProperty('pushAuth');
    }
  });

  it('prints the pushAuth clause per verdict in text mode', async () => {
    const run = async (pushAuth: 'ok' | 'missing' | 'unknown') => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
      try {
        expect(await cmdNodeContributor(['status'], {
          git: () => 'ok', gitIdentity: () => 'ok', npm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}),
          checkout, phmPublished: () => null, gitRepo: () => 'ok', tree: () => 'complete', upstreamRemote: () => 'ok', forkRemote: () => 'ok', pushAuth: () => pushAuth, originSync: () => 'current', disk: () => 80_000_000_000,
        })).toBe(0);
      } finally { vi.restoreAllMocks(); }
      return lines.join('\n');
    };
    const ok = await run('ok');
    expect(ok).toContain('push authentication to github.com is proven');
    const missing = await run('missing');
    expect(missing).toContain('no working push authentication');
    expect(missing).toContain('gh auth setup-git');
    expect(missing).toContain('ssh-agent');
    const unknown = await run('unknown');
    expect(unknown).toContain('could not be checked');
  });

  it('names the push-auth fix in nextStep only on a proven missing credential', async () => {
    // pushAuth slots after the fork-remote fix — the remote must exist
    // before its credential matters — and before disk/phm freshness,
    // since the push path is the contribution flow's last step.
    expect((await statusJson({ checkout, pushAuth: () => 'missing' })).out['nextStep'])
      .toContain('push authentication');
    expect((await statusJson({ checkout, pushAuth: () => 'missing' })).out['nextStep'])
      .toContain('gh auth setup-git');
    // 'ok' and 'unknown' name no blocker — the credential is proven or the
    // check could not complete, and an unreported field never invents one.
    expect((await statusJson({ checkout, pushAuth: () => 'ok' })).out['nextStep']).toBeNull();
    expect((await statusJson({ checkout, pushAuth: () => 'unknown' })).out['nextStep']).toBeNull();
    // The fork-remote fix still leads: with no fork push target there is
    // nothing to authenticate, so `git remote add fork` outranks the
    // credential fix.
    expect((await statusJson({ checkout, forkRemote: () => 'missing', pushAuth: () => 'missing' })).out['nextStep'])
      .toContain('git remote add fork');
  });

  it('does not run the pushAuth probe on join or leave', async () => {
    // pushAuth is a status-only read: the public-session verbs never
    // spawn `git credential fill` or `ssh -T`, so a throwing seam would
    // surface if either reached.
    const boom = () => { throw new Error('pushAuth must not run on join/leave'); };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await cmdNodeContributor(['join', '--json'], { pushAuth: boom })).toBe(1);
      expect(await cmdNodeContributor(['leave', '--json'], { pushAuth: boom })).toBe(0);
    } finally { vi.restoreAllMocks(); }
  });
});

describe('contributorOriginSync classifies the local tracking sha against the remote head', () => {
  it('answers current only on exact sha equality', () => {
    // The two reads must name the same commit — 'current' is the only
    // verdict that proves `git fetch origin` would write nothing new.
    const sha = 'a'.repeat(40);
    expect(contributorOriginSync(sha, sha)).toBe('current');
    expect(contributorOriginSync('b'.repeat(40), 'a'.repeat(40))).toBe('stale');
    // A sha256-length object id compares the same way — equality, not
    // shape.
    expect(contributorOriginSync('a'.repeat(64), 'a'.repeat(64))).toBe('current');
  });

  it('answers stale on an absent local ref or a proven mismatch', () => {
    // An absent `refs/remotes/origin/master` — a clone that never fetched
    // master — and a tracking ref naming a different commit are both
    // states `git fetch origin` rewrites, so both are the positive
    // 'stale', never 'unknown'.
    expect(contributorOriginSync(null, 'a'.repeat(40))).toBe('stale');
    expect(contributorOriginSync('b'.repeat(40), 'a'.repeat(40))).toBe('stale');
  });

  it('answers unknown when the remote head cannot be vouched for', () => {
    // The remote read is the unverifiable half: no advertised master head
    // means the sync state was never proven, whatever the local ref
    // says — 'unknown', never a guessed 'current' or 'stale'.
    expect(contributorOriginSync('a'.repeat(40), null)).toBe('unknown');
    expect(contributorOriginSync(null, null)).toBe('unknown');
  });
});

describe('probeOriginSync reads the checkout origin-sync verdict through git rev-parse and ls-remote', () => {
  const noBinary = { executable: () => false };
  const LOCAL = 'a'.repeat(40);
  const REMOTE = 'b'.repeat(40);
  const OTHER = 'c'.repeat(40);
  const lsRemoteOut = `${REMOTE}\trefs/heads/master\n${OTHER}\trefs/heads/feature\n${OTHER}\trefs/tags/v1.0.0\n`;
  /** A fake spawn answering the rev-parse read with `local` and the
   *  ls-remote read with `remote`: records every call for assertions. */
  const runFor = (local: { status: number | null; stdout?: string; stderr?: string; error?: unknown },
    remote: { status: number | null; stdout?: string; stderr?: string; error?: unknown }) => {
    const calls: { bin: string; args: string[]; opts: Record<string, unknown> }[] = [];
    const run = ((bin: string, args: string[], opts: Record<string, unknown> = {}) => {
      calls.push({ bin, args, opts });
      if (args.includes('rev-parse')) return { stderr: '', ...local };
      return { stderr: '', ...remote };
    }) as never;
    return { run, calls };
  };
  const okLocal = { status: 0, stdout: `${LOCAL}\n` };
  const absentLocal = { status: 1, stdout: '' };
  const okRemote = { status: 0, stdout: lsRemoteOut };

  it('spawns `git rev-parse` for the local ref then `git ls-remote` for the remote head', () => {
    // rev-parse --verify --quiet reads refs/remotes/origin/master
    // locally — exit 1 with --quiet is the absent ref, never an error
    // print. ls-remote asks the `origin` remote itself for
    // refs/heads/master — the same remote `git fetch origin` reads, so
    // url.insteadOf rewrites, ssh remotes and credential helpers resolve
    // exactly as the real fetch would — with terminal prompts disabled
    // so a credential prompt cannot hang status.
    const { run, calls } = runFor(okLocal, okRemote);
    expect(probeOriginSync('/work/phantom', run, noBinary)).toBe('stale');
    expect(calls.map(c => [c.bin, c.args.join(' ')])).toEqual([
      ['git', '-C /work/phantom rev-parse --verify --quiet refs/remotes/origin/master'],
      ['git', '-C /work/phantom ls-remote origin refs/heads/master'],
    ]);
    expect(calls[0]!.opts?.['timeout']).toBe(5_000);
    const ls = calls[1]!;
    expect(ls.opts?.['timeout']).toBe(15_000);
    expect((ls.opts?.['env'] as Record<string, string>)['GIT_TERMINAL_PROMPT']).toBe('0');
  });

  it('answers current or stale per the two shas the reads returned', () => {
    // 'current' needs both reads to name the same commit; a mismatch and
    // an absent local ref (rev-parse's quiet exit 1) are both 'stale'.
    const same = runFor({ status: 0, stdout: `${REMOTE}\n` }, okRemote);
    expect(probeOriginSync('/work/phantom', same.run, noBinary)).toBe('current');
    expect(probeOriginSync('/work/phantom', runFor(okLocal, okRemote).run, noBinary)).toBe('stale');
    expect(probeOriginSync('/work/phantom', runFor(absentLocal, okRemote).run, noBinary)).toBe('stale');
  });

  it('answers unknown when either read cannot complete — never a verdict', () => {
    // A killed or timed-out probe reports null status with no error; any
    // nonzero rev-parse exit other than the quiet absent-ref 1 means git
    // ran and refused; a malformed local sha, an ls-remote that failed,
    // was killed, or advertised no refs/heads/master line, and spawn
    // failures are all checks that could not complete.
    expect(probeOriginSync('/work/phantom', runFor({ status: null }, okRemote).run, noBinary)).toBe('unknown');
    expect(probeOriginSync('/work/phantom', runFor({ status: 128, stderr: 'fatal: detected dubious ownership' }, okRemote).run, noBinary)).toBe('unknown');
    expect(probeOriginSync('/work/phantom', runFor({ status: 0, stdout: 'not-a-sha\n' }, okRemote).run, noBinary)).toBe('unknown');
    expect(probeOriginSync('/work/phantom', runFor(okLocal, { status: 128, stderr: 'fatal: unable to access' }).run, noBinary)).toBe('unknown');
    expect(probeOriginSync('/work/phantom', runFor(okLocal, { status: null }).run, noBinary)).toBe('unknown');
    expect(probeOriginSync('/work/phantom', runFor(okLocal, { status: 0, stdout: '' }).run, noBinary)).toBe('unknown');
    // A remote that advertises master only under a peeled or sibling ref
    // spelling never vouches for refs/heads/master.
    expect(probeOriginSync('/work/phantom', runFor(okLocal, { status: 0, stdout: `${REMOTE}\trefs/heads/master^{}\n` }).run, noBinary)).toBe('unknown');
    const errRun = (code: string) => ((bin: string, args: string[]) =>
      args.includes('rev-parse')
        ? { status: null, stdout: '', stderr: '', error: Object.assign(new Error(`spawn ${bin} ${code}`), { code }) }
        : okRemote) as never;
    expect(probeOriginSync('/work/phantom', errRun('EACCES'), noBinary)).toBe('unknown');
    expect(probeOriginSync('/work/phantom', errRun('ENOENT'), noBinary)).toBe('unknown');
  });

  it('falls back to an allowlisted git when PATH found none', () => {
    // The rev-parse ENOENT re-spawns against the allowlisted install
    // path and the resolved binary serves both reads — the same
    // fallback probeUpstreamRemote gives git.
    const deps = { executable: (path: string) => path === '/opt/homebrew/bin/git' };
    const calls: string[] = [];
    const run = ((bin: string, args: string[]) => {
      calls.push(`${bin} ${args.join(' ')}`);
      if (bin === 'git') return { error: Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' }) };
      if (args.includes('rev-parse')) return { status: 0, stdout: `${LOCAL}\n`, stderr: '', error: undefined };
      return { status: 0, stdout: lsRemoteOut, stderr: '', error: undefined };
    }) as never;
    expect(probeOriginSync('/work/phantom', run, deps)).toBe('stale');
    expect(calls).toEqual([
      'git -C /work/phantom rev-parse --verify --quiet refs/remotes/origin/master',
      '/opt/homebrew/bin/git -C /work/phantom rev-parse --verify --quiet refs/remotes/origin/master',
      '/opt/homebrew/bin/git -C /work/phantom ls-remote origin refs/heads/master',
    ]);
  });
});

describe('phm node contributor status originSync', () => {
  const checkout = async () => ({ present: true, root: '/work/phantom' });

  it('reports originSync on status --json only beside a working checkout repo', async () => {
    // The seam owns the verdict verbatim; the field exists only when the
    // checkout resolved a present root AND gitRepo read 'ok' — every
    // other state has no repository the tracking-ref reads can run in,
    // so originSync stays off the reply rather than claiming a check
    // that never ran.
    for (const originSync of ['current', 'stale', 'unknown'] as const) {
      const { out } = await statusJson({ checkout, originSync: () => originSync });
      expect(out).toMatchObject({ originSync });
    }
    // A gitRepo verdict other than 'ok' means git cannot be trusted to
    // answer inside the checkout, so the reads never run and the field
    // stays absent even when the seam would report one.
    for (const gitRepo of ['unsafe', 'no-repo', 'blocked', 'unknown'] as const) {
      const { out } = await statusJson({ checkout, gitRepo: () => gitRepo, originSync: () => 'current' });
      expect(out).not.toHaveProperty('originSync');
    }
    const absent = await statusJson({
      checkout: async () => ({ present: false, root: null }), originSync: () => 'current',
    });
    expect(absent.out).not.toHaveProperty('originSync');
    const unreported = await statusJson({ checkout: async () => null, phmPublished: () => null, originSync: () => 'current' });
    expect(unreported.out).not.toHaveProperty('originSync');
    // The seam never fires without a resolved root or a working repo: a
    // throwing dep proves the gated paths never reach the probe.
    const boom = () => { throw new Error('originSync must not run without a working checkout repo'); };
    for (const deps of [
      { checkout: async () => ({ present: false as const, root: null }), gitRepo: () => 'ok' as const },
      { checkout: async () => ({ present: true as const, root: null }), gitRepo: () => 'ok' as const },
      { checkout: async () => ({ present: true as const, root: '/co' }), gitRepo: () => 'unsafe' as const },
    ]) {
      const { code, out } = await statusJson({ ...deps, originSync: boom });
      expect(code).toBe(0);
      expect(out).not.toHaveProperty('originSync');
    }
  });

  it('prints the originSync clause per verdict in text mode', async () => {
    const run = async (originSync: 'current' | 'stale' | 'unknown',
      checkout: { present: boolean; root: string | null } | null = { present: true, root: '/work/phantom' }) => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
      try {
        expect(await cmdNodeContributor(['status'], {
          git: () => 'ok', gitIdentity: () => 'ok', npm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}),
          checkout: async () => checkout, phmPublished: () => null, gitRepo: () => 'ok', tree: () => 'complete', upstreamRemote: () => 'ok', forkRemote: () => 'ok', pushAuth: () => 'ok', originSync: () => originSync, disk: () => 80_000_000_000,
        })).toBe(0);
      } finally { vi.restoreAllMocks(); }
      return lines.join('\n');
    };
    const current = await run('current');
    expect(current).toContain('`origin/master` ref matches the master head');
    const stale = await run('stale');
    expect(stale).toContain('`origin/master` ref is absent or behind');
    expect(stale).toContain('git fetch origin');
    expect(stale).toContain('verify-changed.mjs');
    const unknown = await run('unknown');
    expect(unknown).toContain('freshness could not be checked');
    // The clause stays silent when the field is absent — no checkout or no
    // working repo means no tracking ref to read, so nothing prints even
    // if a verdict arrived.
    const absent = await run('stale', { present: false, root: null });
    expect(absent).not.toContain('`origin/master` ref');
    expect(absent).not.toContain('git fetch origin');
  });

  it('names the fetch fix in nextStep only on a proven stale tracking ref', async () => {
    // originSync slots after the push-auth fix — push auth is configured
    // at the doc's clone step while freshness bites at verify time — and
    // before the memory/disk environmental tier.
    expect((await statusJson({ checkout, originSync: () => 'stale' })).out['nextStep'])
      .toContain('git fetch origin');
    expect((await statusJson({ checkout, originSync: () => 'stale' })).out['nextStep'])
      .toContain('Fetch upstream');
    // 'current' and 'unknown' name no blocker — the ref is proven fresh or
    // the check could not complete, and an unreported field never
    // invents one.
    expect((await statusJson({ checkout, originSync: () => 'current' })).out['nextStep']).toBeNull();
    expect((await statusJson({ checkout, originSync: () => 'unknown' })).out['nextStep']).toBeNull();
    // The credential fix still leads: push auth is configured before
    // verify-changed ever runs, so `gh auth setup-git` outranks the
    // freshness fetch when both are missing.
    expect((await statusJson({ checkout, pushAuth: () => 'missing', originSync: () => 'stale' })).out['nextStep'])
      .toContain('push authentication');
    // And the freshness fix leads the environmental tier: `git fetch
    // origin` is a seconds-scale unblock while memory pressure and low
    // disk are the slower machine fixes.
    expect((await statusJson({ checkout, originSync: () => 'stale', memory: () => ({ freePercent: 3, swapGb: 18, pressureLevel: 4 }) })).out['nextStep'])
      .toContain('git fetch origin');
  });

  it('does not run the originSync probe on join or leave', async () => {
    // originSync is a status-only read: the public-session verbs never
    // spawn `git rev-parse` or `git ls-remote`, so a throwing seam would
    // surface if either reached.
    const boom = () => { throw new Error('originSync must not run on join/leave'); };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await cmdNodeContributor(['join', '--json'], { originSync: boom })).toBe(1);
      expect(await cmdNodeContributor(['leave', '--json'], { originSync: boom })).toBe(0);
    } finally { vi.restoreAllMocks(); }
  });
});

describe('probeNpmRegistry reads the registry-route verdict through npm ping', () => {
  const pingError = (code: string) => JSON.stringify({ error: { code, summary: 'npm ping failed' } });
  const okRun = (() => ({ status: 0, stdout: '{"ok":true}\n', stderr: '', error: undefined })) as never;
  const failRun = (status: number | null, stdout = '', stderr = '') =>
    (() => ({ status, stdout, stderr, error: undefined })) as never;
  const errRun = (code: string) => (() => ({ status: null, stdout: '', stderr: '', error: Object.assign(new Error(`spawn npm ${code}`), { code }) })) as never;
  const noBinary = { executable: () => false };

  it('spawns `npm ping` with retries and fetch timeout bounded and --json for the machine-readable error', () => {
    // --fetch-retries=0 keeps npm's default retry backoff out of the read
    // and --json makes the failure's error.code classifiable; the spawn
    // timeout is the real bound since npm's fetch-timeout does not cover
    // a blackholed connect.
    const seen: { bin: string; args: string[]; opts: Record<string, unknown> }[] = [];
    const run = ((bin: string, args: string[], opts: Record<string, unknown>) => {
      seen.push({ bin, args, opts });
      return { status: 0, stdout: '{"ok":true}\n', stderr: '', error: undefined };
    }) as never;
    expect(probeNpmRegistry(run, { platform: 'darwin' })).toBe('ok');
    expect(seen).toHaveLength(1);
    expect(seen[0]?.bin).toBe('npm');
    expect(seen[0]?.args).toEqual(['ping', '--fetch-retries=0', '--fetch-timeout=8000', '--json']);
    expect(seen[0]?.opts?.['timeout']).toBe(15_000);
    expect(seen[0]?.opts?.['shell']).toBeUndefined();
  });

  it('answers ok when npm ping exits clean', () => {
    expect(probeNpmRegistry(okRun, noBinary)).toBe('ok');
  });

  it('answers unreachable only on a completed network- or TLS-class failure', () => {
    // The errno family `npm ci` dies on identically — DNS, refused or
    // reset connects, timeouts, the certificate-verification set an
    // SSL-inspection middlebox trips — is the same verdict the install
    // would hit, so each reads 'unreachable'.
    for (const code of ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT',
      'EHOSTUNREACH', 'ENETUNREACH', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
      'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'CERT_HAS_EXPIRED',
      'ERR_TLS_CERT_ALTNAME_INVALID']) {
      expect(probeNpmRegistry(failRun(1, pingError(code)), noBinary), code).toBe('unreachable');
    }
  });

  it('answers unknown on an HTTP-status answer — the route responded, so the verdict is unproven', () => {
    // E<digits> is npm's spelling of an HTTP status: the registry or a
    // middlebox answered, and a 404 on /-/ping says nothing about whether
    // packument and tarball fetches work — never a verdict either way.
    for (const code of ['E404', 'E403', 'E500', 'E503']) {
      expect(probeNpmRegistry(failRun(1, pingError(code)), noBinary), code).toBe('unknown');
    }
  });

  it('answers unknown on a completed failure whose code is not a proven network errno', () => {
    // npm-internal codes and missing or unparseable output are checks
    // that could not complete a verdict — never a guessed 'unreachable'.
    expect(probeNpmRegistry(failRun(1, pingError('EUSAGE')), noBinary)).toBe('unknown');
    expect(probeNpmRegistry(failRun(1, pingError('ERR_INVALID_URL')), noBinary)).toBe('unknown');
    expect(probeNpmRegistry(failRun(1, 'npm ERR! code ENOTFOUND\n'), noBinary)).toBe('unknown');
    expect(probeNpmRegistry(failRun(1), noBinary)).toBe('unknown');
    expect(probeNpmRegistry(failRun(1, '{"ok":false}'), noBinary)).toBe('unknown');
    expect(probeNpmRegistry(failRun(1, '{"error":{"code":42}}'), noBinary)).toBe('unknown');
    // The error JSON may ride stderr on npm versions that split the
    // streams — the classification reads it there too.
    expect(probeNpmRegistry(failRun(1, '', pingError('ENOTFOUND')), noBinary)).toBe('unreachable');
    expect(probeNpmRegistry(failRun(1, 'noise', pingError('ECONNREFUSED')), noBinary)).toBe('unreachable');
  });

  it('answers unknown when the check cannot complete — never a verdict', () => {
    // A killed or timed-out probe reports null status; a spawn failure
    // that is not ENOENT, a throwing spawn and an ENOENT with nothing
    // resolvable are all checks that could not run — 'unknown', never
    // probeNpm's 'missing': the route verdict has no absent state.
    expect(probeNpmRegistry(failRun(null), noBinary)).toBe('unknown');
    expect(probeNpmRegistry(errRun('EACCES'), noBinary)).toBe('unknown');
    expect(probeNpmRegistry(errRun('ENOENT'), noBinary)).toBe('unknown');
    expect(probeNpmRegistry((() => { throw new Error('spawn exploded'); }) as never, noBinary)).toBe('unknown');
  });

  it('falls back to an allowlisted npm when PATH found none, once', () => {
    // The first ENOENT on the bare name re-spawns against the allowlisted
    // install paths — the same PATH-stripped-session fallback probeNpm
    // gives — and a resolved path that fails the same way is a check that
    // could not complete, never a second guess (the loop cannot re-resolve
    // itself forever).
    const deps = { executable: (path: string) => path === '/opt/homebrew/bin/npm' };
    const calls: string[] = [];
    const run = ((bin: string) => {
      calls.push(bin);
      if (bin === 'npm') return { error: Object.assign(new Error('spawn npm ENOENT'), { code: 'ENOENT' }) };
      return { status: 0, stdout: '{"ok":true}\n', stderr: '', error: undefined };
    }) as never;
    expect(probeNpmRegistry(run, deps)).toBe('ok');
    expect(calls).toEqual(['npm', '/opt/homebrew/bin/npm']);
    const stuck: string[] = [];
    const alwaysEnoent = ((bin: string) => {
      stuck.push(bin);
      return { error: Object.assign(new Error(`spawn ${bin} ENOENT`), { code: 'ENOENT' }) };
    }) as never;
    expect(probeNpmRegistry(alwaysEnoent, deps)).toBe('unknown');
    expect(stuck).toEqual(['npm', '/opt/homebrew/bin/npm']);
  });

  it('spawns through the shell on Windows and reads "not recognized" as the ENOENT spelling', () => {
    // npm is a .cmd/.ps1 shim pair on Windows: without the shell,
    // spawnSync cannot resolve npm.cmd through PATHEXT — and a shell
    // that finds no npm exits nonzero with "not recognized" on stderr,
    // the Windows spelling of POSIX's ENOENT that earns the allowlist
    // fallback (including the .cmd/.exe spellings npmBinaryCandidates
    // adds) rather than a guessed 'unknown'.
    const win = { platform: 'win32' as const, executable: () => false };
    const seen: { shell?: unknown }[] = [];
    const unrecognized = ((bin: string, args: string[], opts: { shell?: unknown }) => {
      seen.push(opts ?? {});
      return { status: 1, stdout: '', stderr: "'npm' is not recognized as an internal or external command", error: undefined };
    }) as never;
    expect(probeNpmRegistry(unrecognized, win)).toBe('unknown');
    expect(seen[0]?.['shell']).toBe(true);
    // The same nonzero exit without the absence wording is classified by
    // its error payload, not the fallback.
    expect(probeNpmRegistry(failRun(1, pingError('ENOTFOUND')), win)).toBe('unreachable');
    // PATH-stripped session with the .cmd spelling installed still gets
    // a verdict: the fallback resolves npm.cmd at the allowlisted path.
    const deps = {
      platform: 'win32' as const,
      execPath: '/opt/nodejs/node.exe',
      executable: (path: string) => path === '/opt/nodejs/npm.cmd',
    };
    const calls: string[] = [];
    const run = ((bin: string) => {
      calls.push(bin);
      if (bin === 'npm') return { status: 1, stdout: '', stderr: "'npm' is not recognized as an internal or external command", error: undefined };
      return { status: 0, stdout: '{"ok":true}\n', stderr: '', error: undefined };
    }) as never;
    expect(probeNpmRegistry(run, deps)).toBe('ok');
    expect(calls).toEqual(['npm', '/opt/nodejs/npm.cmd']);
  });
});

describe('probeGithubApi reads the api.github.com route verdict through fetch', () => {
  const okFetch = (status = 200) => (async () => ({
    status,
    headers: new Headers({ 'x-github-request-id': '0A1B:2C3D:4E5F' }),
  })) as never;
  const bareFetch = (status = 200) => (async () => ({
    status,
    headers: new Headers(),
  })) as never;
  const failFetch = (err: unknown) => (async () => { throw err; }) as never;
  const fetchError = (code: string) => Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error(`connect ${code}`), { code }),
  });

  it('fetches api.github.com/rate_limit unauthenticated with the supply transport headers and a bounded signal', async () => {
    // One GET against the canonical side-effect-free endpoint — no
    // credential leaves the probe — with the same User-Agent/Accept pair
    // the supply scan's anonymous transport sends (GitHub's API refuses
    // UA-less requests) and the same 10 s AbortSignal deadline the scan
    // uses, so probe and real reads share one budget.
    const seen: { url: string; init: Record<string, unknown> }[] = [];
    const fetchImpl = (async (url: string, init: Record<string, unknown>) => {
      seen.push({ url, init });
      return { status: 200, headers: new Headers({ 'x-github-request-id': 'req-1' }) };
    }) as never;
    expect(await probeGithubApi(fetchImpl)).toBe('ok');
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe('https://api.github.com/rate_limit');
    const headers = seen[0]?.init?.['headers'] as Record<string, string>;
    expect(headers['User-Agent']).toBeTruthy();
    expect(headers['Accept']).toBe('application/vnd.github+json');
    expect(seen[0]?.init?.['signal']).toBeInstanceOf(AbortSignal);
  });

  it('answers ok on any HTTP status carrying the X-GitHub-Request-Id stamp', async () => {
    // The stamp is the edge's own mark on every API answer: a 403
    // rate-limit or 404 still proves the route the supply scan's reads
    // and `gh api` calls share works — the API-state answer is not a
    // route verdict.
    for (const status of [200, 403, 404, 500]) {
      expect(await probeGithubApi(okFetch(status)), String(status)).toBe('ok');
    }
  });

  it('answers unknown on a response without the stamp — something answered, but not provably GitHub', async () => {
    // A captive portal or SSL-inspection block page can complete HTTPS
    // without ever touching api.github.com; without the edge's stamp the
    // route is unproven either way — the same verdict an HTTP-status
    // answer earns npmRegistry.
    for (const status of [200, 403, 503]) {
      expect(await probeGithubApi(bareFetch(status)), String(status)).toBe('unknown');
    }
  });

  it('answers unreachable only on a completed network- or TLS-class fetch failure', async () => {
    // The errno family the supply scan's fetch and `gh api` die on
    // identically — DNS, refused or reset connects, timeouts, the
    // certificate-verification set an SSL-inspection middlebox trips,
    // undici's own connect/socket spellings — reads 'unreachable',
    // including when the code sits deeper in the cause chain.
    for (const code of ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT',
      'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET',
      'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
      'CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID']) {
      expect(await probeGithubApi(failFetch(fetchError(code))), code).toBe('unreachable');
    }
    // A code nested two causes deep still classifies — undici wraps the
    // socket failure and layers can nest.
    const nested = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('terminated'), { cause: Object.assign(new Error('dns'), { code: 'ENOTFOUND' }) }),
    });
    expect(await probeGithubApi(failFetch(nested))).toBe('unreachable');
  });

  it('answers unknown when the check cannot complete — never a verdict', async () => {
    // The probe's own AbortSignal firing (TimeoutError/AbortError), a
    // fetch failure outside the errno family, a non-Error throw and a
    // throwing fetchImpl are all checks that could not complete —
    // 'unknown', never a guessed 'unreachable'.
    const timeout = Object.assign(new Error('The operation timed out'), { name: 'TimeoutError' });
    const abort = Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
    expect(await probeGithubApi(failFetch(timeout))).toBe('unknown');
    expect(await probeGithubApi(failFetch(abort))).toBe('unknown');
    expect(await probeGithubApi(failFetch(new TypeError('fetch failed')))).toBe('unknown');
    expect(await probeGithubApi(failFetch(Object.assign(new Error('weird'), { code: 'EUNKNOWN' })))).toBe('unknown');
    expect(await probeGithubApi(failFetch('string failure'))).toBe('unknown');
    expect(await probeGithubApi((() => { throw new Error('fetch exploded'); }) as never)).toBe('unknown');
    // A response shape the probe cannot read headers from degrades the
    // same way — the check could not complete a verdict.
    expect(await probeGithubApi((async () => ({ status: 200 })) as never)).toBe('unknown');
  });
});

describe('probeGithubGit reads the github.com git-route verdict through fetch', () => {
  // The smart-HTTP front door every https clone, fetch and pull issues
  // first: a 2xx whose body opens with the protocol-mandated
  // `# service=git-upload-pack` pkt-line, then the ref advertisement.
  const ADVERTISEMENT = '001e# service=git-upload-pack\n0000' + 'a'.repeat(256);
  const adResponse = (body: string | ReadableStream<Uint8Array>, status = 200) =>
    (async () => new Response(body, { status })) as never;
  const failFetch = (err: unknown) => (async () => { throw err; }) as never;
  const fetchError = (code: string) => Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error(`connect ${code}`), { code }),
  });

  it('fetches the repo\'s info/refs?service=git-upload-pack unauthenticated with git\'s Accept header and a bounded signal', async () => {
    // One GET against the exact endpoint `git clone
    // https://github.com/ashlrai/phantom.git` opens with — no credential
    // leaves the probe — sent with git's own content-negotiation Accept
    // since the endpoint is service-selected, plus the same User-Agent
    // and 10 s AbortSignal budget the api.github.com probe uses.
    const seen: { url: string; init: Record<string, unknown> }[] = [];
    const fetchImpl = (async (url: string, init: Record<string, unknown>) => {
      seen.push({ url, init });
      return new Response(ADVERTISEMENT, { status: 200 });
    }) as never;
    expect(await probeGithubGit(fetchImpl)).toBe('ok');
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe('https://github.com/ashlrai/phantom.git/info/refs?service=git-upload-pack');
    const headers = seen[0]?.init?.['headers'] as Record<string, string>;
    expect(headers['User-Agent']).toBeTruthy();
    expect(headers['Accept']).toBe('application/x-git-upload-pack-advertisement');
    expect(seen[0]?.init?.['signal']).toBeInstanceOf(AbortSignal);
  });

  it('answers ok on a 2xx carrying the service advertisement — through the stream reader and the text fallback', async () => {
    // `new Response(string)` gives a real ReadableStream body — the path
    // undici fetch takes — while a plain fake response exercises the
    // `.text()` fallback a buffered body takes.
    expect(await probeGithubGit(adResponse(ADVERTISEMENT))).toBe('ok');
    expect(await probeGithubGit((async () => ({
      ok: true, status: 200, text: async () => ADVERTISEMENT,
    })) as never)).toBe('ok');
  });

  it('reads only the advertisement head — the ref listing is never fetched', async () => {
    // The service announcement is the body's first pkt-line; everything
    // behind it is the ~1 MB ref advertisement a full clone downloads.
    // A bounded read pulls the head then cancels the stream, so a metered
    // link never pays for refs the verdict does not need — an unbounded
    // read of this infinite source would never return.
    let pulls = 0;
    let cancelled = false;
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(pulls === 1
          ? encoder.encode('001e# service=git-upload-pack\n')
          : encoder.encode('x'.repeat(512)));
      },
      cancel() { cancelled = true; },
    });
    expect(await probeGithubGit(adResponse(stream))).toBe('ok');
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThanOrEqual(3);
  });

  it('answers unknown on a non-2xx answer — something answered, but not provably the git endpoint', async () => {
    // A proxy block page or captive portal can complete HTTPS with a 4xx;
    // without the service advertisement the route is unproven either
    // way — the same verdict an HTTP-status answer earns npmRegistry.
    for (const status of [403, 404, 503]) {
      expect(await probeGithubGit(adResponse(ADVERTISEMENT, status)), String(status)).toBe('unknown');
      expect(await probeGithubGit(adResponse('<html>blocked</html>', status)), String(status)).toBe('unknown');
    }
  });

  it('answers unknown on a 2xx whose body lacks the service advertisement', async () => {
    // The pkt-line announcement is protocol-fixed and must open the body:
    // an HTML block page, the push-side receive-pack advertisement, or
    // the service string appearing later in the body all fail the same
    // anchored check — git itself would not parse any of them as the
    // upload-pack endpoint clone/fetch/pull need.
    expect(await probeGithubGit(adResponse('<html><body>captive portal</body></html>'))).toBe('unknown');
    expect(await probeGithubGit(adResponse('001f# service=git-receive-pack\n0000aaaa'))).toBe('unknown');
    expect(await probeGithubGit(adResponse('junk prefix 001e# service=git-upload-pack\n'))).toBe('unknown');
    // A response shape the probe cannot read a body from degrades the
    // same way — the check could not complete a verdict.
    expect(await probeGithubGit((async () => ({ ok: true, status: 200 })) as never)).toBe('unknown');
    expect(await probeGithubGit((async () => ({ status: 200 })) as never)).toBe('unknown');
  });

  it('answers unreachable only on a completed network- or TLS-class fetch failure', async () => {
    // The errno family `git clone` dies on identically — DNS, refused or
    // reset connects, timeouts, the certificate-verification set an
    // SSL-inspection middlebox trips — including a code nested in the
    // cause chain.
    for (const code of ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT',
      'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET',
      'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
      'CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID']) {
      expect(await probeGithubGit(failFetch(fetchError(code))), code).toBe('unreachable');
    }
    const nested = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('terminated'), { cause: Object.assign(new Error('dns'), { code: 'ENOTFOUND' }) }),
    });
    expect(await probeGithubGit(failFetch(nested))).toBe('unreachable');
  });

  it('answers unknown when the check cannot complete — never a verdict', async () => {
    // The probe's own AbortSignal firing (TimeoutError/AbortError), a
    // fetch failure outside the errno family, a non-Error throw and a
    // throwing fetchImpl are all checks that could not complete —
    // 'unknown', never a guessed 'unreachable'.
    const timeout = Object.assign(new Error('The operation timed out'), { name: 'TimeoutError' });
    const abort = Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
    expect(await probeGithubGit(failFetch(timeout))).toBe('unknown');
    expect(await probeGithubGit(failFetch(abort))).toBe('unknown');
    expect(await probeGithubGit(failFetch(new TypeError('fetch failed')))).toBe('unknown');
    expect(await probeGithubGit(failFetch(Object.assign(new Error('weird'), { code: 'EUNKNOWN' })))).toBe('unknown');
    expect(await probeGithubGit(failFetch('string failure'))).toBe('unknown');
    expect(await probeGithubGit((() => { throw new Error('fetch exploded'); }) as never)).toBe('unknown');
  });
});

describe('phm node contributor status nextStep', () => {
  // nextStep is the single highest-priority missing prerequisite
  // contributorNextStep derives from the same verdicts the clauses report —
  // status --json carries it as `nextStep` (a fix string, or null when no
  // reported verdict names a blocker) and text mode prints it as a "Next:"
  // clause. join and leave never compute it.

  it('reports nextStep:null when every verdict is green or unknown', async () => {
    // The statusJson defaults are all-ok/unknown: git, gitIdentity, npm,
    // ghAuth 'ok', fork 'unknown', checkout null, disk above the floor and a
    // runtime/phm that cannot name a blocker — so no reported verdict names a
    // missing prerequisite and nextStep stays null, never a guessed fix.
    const { out } = await statusJson();
    expect(out['nextStep']).toBeNull();
  });

  it('names the first missing prerequisite in fork-path order', async () => {
    // Each blocker on its own names its fix; the order is the documented
    // flow's — runtime, git, npm, checkout, deps, the gh account and
    // remote setup, the first commit's identity, fork, memory, disk, phm
    // drift.
    expect((await statusJson({ nodeVersion: () => 'v16.0.0' })).out['nextStep'])
      .toContain('Upgrade Node.js');
    expect((await statusJson({ git: () => 'missing' })).out['nextStep'])
      .toContain('Install git');
    expect((await statusJson({ npm: () => 'missing' })).out['nextStep'])
      .toContain('Install npm');
    expect((await statusJson({ checkout: async () => ({ present: false, root: null }) })).out['nextStep'])
      .toContain('Clone https://github.com/ashlrai/phantom.git');
    expect((await statusJson({ checkout: async () => ({ present: true, root: '/co', deps: 'missing' }) })).out['nextStep'])
      .toContain('npm ci');
    expect((await statusJson({ checkout: async () => ({ present: true, root: '/co', deps: 'stale' }) })).out['nextStep'])
      .toContain('lockfile changed after the last install');
    expect((await statusJson({ gitIdentity: () => 'missing' })).out['nextStep'])
      .toContain('git config --global user.name');
    const ghAbsentNext = (await statusJson({ ghAuth: () => 'absent' })).out['nextStep'];
    expect(ghAbsentNext).toContain('Install GitHub CLI');
    expect(ghAbsentNext).toContain('cli.github.com');
    expect((await statusJson({ ghAuth: () => 'missing' })).out['nextStep'])
      .toContain('gh auth login');
    expect((await statusJson({ ghScopes: () => 'missing' })).out['nextStep'])
      .toContain('`repo` scope');
    expect((await statusJson({ fork: () => 'absent' })).out['nextStep'])
      .toContain('gh repo fork ashlrai/phantom');
    expect((await statusJson({ disk: () => 5_000_000_000 })).out['nextStep'])
      .toContain('Free disk space');
    expect((await statusJson({ memory: () => ({ freePercent: 10, swapGb: 5, pressureLevel: 2 }) })).out['nextStep'])
      .toContain('Relieve memory pressure');
    expect((await statusJson({ phm: () => ({ running: '1.0.0', checkout: '2.0.0', drift: 'behind' }) })).out['nextStep'])
      .toContain('Update @ashlr/phantom');
  });

  it('names the commit-signing fix in fork-path order', async () => {
    // gitSigning rides beside gitIdentity — the same first commit's second
    // prerequisite — and slots right after it: identity proves who authors
    // the commit, signing proves git can produce the signature
    // `commit.gpgsign` demands, so a proven-absent program or key names its
    // fix (repair the setup or disable signing) after the clone and
    // account setup the doc runs before any edit.
    expect((await statusJson({ gitSigning: () => 'missing' })).out['nextStep'])
      .toContain('commit.gpgsign false');
    // Identity still leads: with both missing, the author fix names first.
    const both = (await statusJson({ gitIdentity: () => 'missing', gitSigning: () => 'missing' })).out['nextStep'];
    expect(both).toContain('user.name');
    expect(both).not.toContain('commit.gpgsign');
    // 'ok' and 'unknown' name no blocker — the check passed or could not
    // complete, and an unreported field never invents one.
    expect((await statusJson({ gitSigning: () => 'ok' })).out['nextStep']).toBeNull();
    expect((await statusJson({ gitSigning: () => 'unknown' })).out['nextStep']).toBeNull();
  });

  it('lets the gh account setup lead the first-commit fixes', async () => {
    // The documented path runs `gh auth login`, `gh auth setup-git` and
    // `gh repo fork` before the clone, and `git commit` only after the
    // edit — so a machine missing both the gh sign-in and the git author
    // identity hears the gh fix first: naming `git config user.name`
    // ahead of `gh auth login` would reorder the doc's own steps.
    const both = (await statusJson({ ghAuth: () => 'missing', gitIdentity: () => 'missing' })).out['nextStep'];
    expect(both).toContain('gh auth login');
    expect(both).not.toContain('user.name');
    // The same holds against the fork and the push-auth halves: every
    // clone/account prerequisite the doc lists before `git commit` outranks
    // the commit's own identity fix.
    const fork = (await statusJson({ fork: () => 'absent', gitIdentity: () => 'missing' })).out['nextStep'];
    expect(fork).toContain('gh repo fork');
    expect(fork).not.toContain('user.name');
    // Once the account side is green the commit fix surfaces on its own.
    expect((await statusJson({ gitIdentity: () => 'missing' })).out['nextStep'])
      .toContain('git config --global user.name');
  });

  it('names the checkout repo-access fix in fork-path order', async () => {
    // gitRepo verdicts ride only a present checkout root and slot between
    // the clone and `npm ci` — `git remote add`/`git switch` need repo
    // access before dependencies install, so a refused repo outranks a
    // missing deps verdict.
    const checkout = async () => ({ present: true, root: '/co' });
    expect((await statusJson({ checkout, gitRepo: () => 'unsafe' })).out['nextStep'])
      .toContain('safe.directory /co');
    expect((await statusJson({ checkout, gitRepo: () => 'no-repo' })).out['nextStep'])
      .toContain('Re-clone');
    expect((await statusJson({ checkout, gitRepo: () => 'blocked' })).out['nextStep'])
      .toContain('git -C /co status');
    // 'ok' and 'unknown' name no blocker — the check passed or could not
    // complete, and an unreported field never invents one.
    expect((await statusJson({ checkout, gitRepo: () => 'ok' })).out['nextStep']).toBeNull();
    expect((await statusJson({ checkout, gitRepo: () => 'unknown' })).out['nextStep']).toBeNull();
    // unsafe outranks deps-missing: repo access precedes `npm ci` in the
    // documented flow; with the repo readable the deps fix surfaces.
    const withDeps = async () => ({ present: true, root: '/co', deps: 'missing' as const });
    expect((await statusJson({ checkout: withDeps, gitRepo: () => 'unsafe' })).out['nextStep'])
      .toContain('safe.directory /co');
    expect((await statusJson({ checkout: withDeps, gitRepo: () => 'ok' })).out['nextStep'])
      .toContain('npm ci');
    // An absent checkout keeps its own earlier fix — the repo-access
    // verdict cannot exist without a root, so the clone step still leads.
    expect((await statusJson({
      checkout: async () => ({ present: false, root: null }), gitRepo: () => 'unsafe',
    })).out['nextStep']).toContain('Clone https://github.com/ashlrai/phantom.git');
  });

  it('names the source-tree fix in fork-path order', async () => {
    // tree verdicts ride only a present checkout whose gitRepo read 'ok'
    // and lead the deps verdict they gate — `npm ci` installs node_modules
    // but cannot produce the entries a partial tree never
    // materialized, so a sparse or incomplete tree outranks a missing deps
    // verdict: naming "run npm ci" there would prescribe a fix that leaves
    // every documented command still unable to run.
    const checkout = async () => ({ present: true, root: '/co' });
    expect((await statusJson({ checkout, tree: () => 'sparse' })).out['nextStep'])
      .toContain('git sparse-checkout disable');
    expect((await statusJson({ checkout, tree: () => 'partial' })).out['nextStep'])
      .toContain('git clone https://github.com/ashlrai/phantom.git');
    // 'complete' and 'unknown' name no blocker — the tree carries the
    // entries or the check could not complete, and an unreported field
    // never invents one.
    expect((await statusJson({ checkout, tree: () => 'complete' })).out['nextStep']).toBeNull();
    expect((await statusJson({ checkout, tree: () => 'unknown' })).out['nextStep']).toBeNull();
    // sparse outranks deps-missing: the tree fix materializes the
    // entries `npm ci` then installs into; with a complete tree the
    // deps fix surfaces on its own.
    const withDeps = async () => ({ present: true, root: '/co', deps: 'missing' as const });
    expect((await statusJson({ checkout: withDeps, tree: () => 'sparse' })).out['nextStep'])
      .toContain('git sparse-checkout disable');
    expect((await statusJson({ checkout: withDeps, tree: () => 'complete' })).out['nextStep'])
      .toContain('npm ci');
    // gitRepo still gates the verdict: a refused repo means git cannot be
    // trusted to answer inside the checkout, so tree cannot exist and the
    // repo-access fix leads.
    expect((await statusJson({ checkout, gitRepo: () => 'unsafe', tree: () => 'sparse' })).out['nextStep'])
      .toContain('safe.directory /co');
  });

  it('names the fork-remote fix in fork-path order', async () => {
    // forkRemote rides only a present checkout whose gitRepo read 'ok' and
    // slots after the tracker-side fork (ghFork) — `git remote add fork`
    // presumes `gh repo fork` already ran — and before disk and phm
    // freshness, since the push path is the contribution flow's last
    // local precondition.
    const checkout = async () => ({ present: true, root: '/co' });
    expect((await statusJson({ checkout, forkRemote: () => 'missing' })).out['nextStep'])
      .toContain('git remote add fork https://github.com/<you>/phantom.git');
    // The tracker-side fork fix still leads: ghFork 'absent' means
    // `gh repo fork` never ran, so naming `git remote add fork` first
    // would point at a fork that does not exist.
    expect((await statusJson({ checkout, fork: () => 'absent', forkRemote: () => 'missing' })).out['nextStep'])
      .toContain('gh repo fork');
    // 'ok' and 'unknown' name no blocker — the remote exists or the check
    // could not complete, and an unreported field never invents one.
    expect((await statusJson({ checkout, forkRemote: () => 'ok' })).out['nextStep']).toBeNull();
    expect((await statusJson({ checkout, forkRemote: () => 'unknown' })).out['nextStep']).toBeNull();
    // With deps missing AND the remote missing, the earlier journey step
    // wins: `npm ci` precedes the push path in the documented flow.
    const withDeps = async () => ({ present: true, root: '/co', deps: 'missing' as const });
    expect((await statusJson({ checkout: withDeps, forkRemote: () => 'missing' })).out['nextStep'])
      .toContain('npm ci');
  });

  it('names the gh-scope fix in fork-path order', async () => {
    // ghScopes rides only a working ghAuth 'ok' — the same gate ghFork
    // follows — and slots between the sign-in verdict and the fork
    // command: `gh repo fork` is itself a scoped write, so a proven
    // scope-less credential leads the fork fix it gates, and the env-token
    // shadow is named since `gh auth login` cannot help while
    // GH_TOKEN/GITHUB_TOKEN overrides the stored login.
    const missing = (await statusJson({ ghScopes: () => 'missing' })).out['nextStep'];
    expect(missing).toContain('`repo` scope');
    expect(missing).toContain('GH_TOKEN or GITHUB_TOKEN');
    // Scope leads fork: with both missing, naming `gh repo fork` first
    // would send the contributor into the permissions refusal the probe
    // just measured.
    const both = (await statusJson({ ghScopes: () => 'missing', fork: () => 'absent' })).out['nextStep'];
    expect(both).toContain('`repo` scope');
    expect(both).not.toContain('gh repo fork ashlrai/phantom');
    // ghAuth still leads: without a working sign-in the scope question
    // cannot even be asked, so the login fix names first.
    expect((await statusJson({ ghAuth: () => 'missing', ghScopes: () => 'missing' })).out['nextStep'])
      .toContain('gh auth login');
    // 'ok' and 'unknown' name no blocker — the scope is proven or the
    // check could not complete (the fine-grained-token shape), and an
    // unproven verdict never invents a fix.
    expect((await statusJson({ ghScopes: () => 'ok' })).out['nextStep']).toBeNull();
    expect((await statusJson({ ghScopes: () => 'unknown' })).out['nextStep']).toBeNull();
  });

  it('names the upstream-remote fix in fork-path order', async () => {
    // upstreamRemote rides only a present checkout whose gitRepo read 'ok'
    // and slots after the tracker-side fork (ghFork) and before the
    // push-side remote verdicts — the clone's `origin` is established
    // before `git remote add fork` in the doc, and a fork-first or
    // sibling-layout clone leaves `origin/master` the fork's stale
    // master while every push-side verdict stays green.
    const checkout = async () => ({ present: true, root: '/co' });
    const fix = (await statusJson({ checkout, upstreamRemote: () => 'missing' })).out['nextStep'];
    expect(fix).toContain('`origin` remote at upstream');
    expect(fix).toContain('git remote rename origin fork && git remote add origin https://github.com/ashlrai/phantom.git');
    expect(fix).toContain('origin/master');
    // 'missing' covers more than a fork `origin`: a canonical remote under
    // another name, an unrelated `origin` and a remote-less checkout all read
    // the same verdict, so the fix leads with `git remote -v` and names the
    // per-layout command rather than a rename that errors with no `origin`.
    expect(fix).toContain('git remote -v');
    expect(fix).toContain('git remote rename <that-remote> origin');
    expect(fix).toContain('git remote set-url origin https://github.com/ashlrai/phantom.git');
    expect(fix).toContain('git remote add origin https://github.com/ashlrai/phantom.git');
    // It leads the push-side remote fixes: with BOTH remote halves
    // missing, the fetch half names first — the clone's layout precedes
    // `git remote add fork` in the documented flow.
    expect((await statusJson({ checkout, upstreamRemote: () => 'missing', forkRemote: () => 'missing' })).out['nextStep'])
      .toContain('git remote rename origin fork');
    expect((await statusJson({ checkout, upstreamRemote: () => 'missing', forkRemote: () => 'missing' })).out['nextStep'])
      .not.toContain('git remote add fork https://github.com/<you>/phantom.git');
    // The tracker-side fork fix still leads: ghFork 'absent' means
    // `gh repo fork` never ran, so remote-layout fixes point at a fork
    // that does not exist.
    expect((await statusJson({ checkout, fork: () => 'absent', upstreamRemote: () => 'missing' })).out['nextStep'])
      .toContain('gh repo fork');
    // 'ok' and 'unknown' name no blocker — `origin` fetches upstream or
    // the check could not complete, and an unreported field never
    // invents one.
    expect((await statusJson({ checkout, upstreamRemote: () => 'ok' })).out['nextStep']).toBeNull();
    expect((await statusJson({ checkout, upstreamRemote: () => 'unknown' })).out['nextStep']).toBeNull();
    // With deps missing AND the remote missing, the earlier journey step
    // wins: `npm ci` precedes the remote layout in the documented flow.
    const withDeps = async () => ({ present: true, root: '/co', deps: 'missing' as const });
    expect((await statusJson({ checkout: withDeps, upstreamRemote: () => 'missing' })).out['nextStep'])
      .toContain('npm ci');
  });

  it('names the npm-registry route fix in fork-path order', async () => {
    // npmRegistry is ungated — every status reports it — and 'unreachable'
    // is its only blocking verdict: the route fix slots after the
    // checkout's repo-access checks and before `npm ci`, since naming the
    // install while the registry route is dead sends the contributor into
    // the same fetch failure the probe just measured.
    expect((await statusJson({ npmRegistry: () => 'unreachable' })).out['nextStep'])
      .toContain('Restore the route to the npm registry');
    // 'ok' and 'unknown' name no blocker — the route answered or the check
    // could not complete, and an unreported verdict never invents one.
    expect((await statusJson({ npmRegistry: () => 'ok' })).out['nextStep']).toBeNull();
    expect((await statusJson({ npmRegistry: () => 'unknown' })).out['nextStep']).toBeNull();
    // An absent checkout still leads: the clone is github.com's route, not
    // the registry's, so the checkout fix outranks the registry fix.
    expect((await statusJson({
      checkout: async () => ({ present: false, root: null }), npmRegistry: () => 'unreachable',
    })).out['nextStep']).toContain('Clone https://github.com/ashlrai/phantom.git');
    // The route fix leads `npm ci`: with deps missing AND the registry
    // unreachable, the shared cause names first; with the route ok the
    // deps fix surfaces.
    const withDeps = async () => ({ present: true, root: '/co', deps: 'missing' as const });
    expect((await statusJson({ checkout: withDeps, npmRegistry: () => 'unreachable' })).out['nextStep'])
      .toContain('Restore the route to the npm registry');
    expect((await statusJson({ checkout: withDeps, npmRegistry: () => 'ok' })).out['nextStep'])
      .toContain('npm ci');
  });

  it('orders the source-tree fix ahead of the registry-route fix in fork-path order', async () => {
    // tree precedes npmRegistry in the documented order: a sparse or
    // partial checkout can lack package.json or the lockfile, so `npm ci`
    // dead-ends at the manifest read before the registry is ever
    // contacted — the tree fix (materialize or re-clone) leads the
    // install step's route and deps fixes. Regression: npmRegistry was
    // emitted ahead of tree, inverting the documented order whenever both
    // blocked at once.
    const checkout = async () => ({ present: true, root: '/co' });
    const sparse = await statusJson({ checkout, tree: () => 'sparse', npmRegistry: () => 'unreachable' });
    const sparseVerdicts = (sparse.out['blockers'] as { verdict: string }[]).map(b => b.verdict);
    expect(sparseVerdicts.indexOf('tree')).toBeGreaterThanOrEqual(0);
    expect(sparseVerdicts.indexOf('npmRegistry')).toBeGreaterThan(sparseVerdicts.indexOf('tree'));
    expect(sparse.out['nextStep']).toContain('git sparse-checkout disable');
    // 'partial' orders the same way — the re-clone fix leads the route fix.
    const partial = await statusJson({ checkout, tree: () => 'partial', npmRegistry: () => 'unreachable' });
    const partialVerdicts = (partial.out['blockers'] as { verdict: string }[]).map(b => b.verdict);
    expect(partialVerdicts.indexOf('tree')).toBeGreaterThanOrEqual(0);
    expect(partialVerdicts.indexOf('npmRegistry')).toBeGreaterThan(partialVerdicts.indexOf('tree'));
    expect(partial.out['nextStep']).toContain('git clone https://github.com/ashlrai/phantom.git');
    // The route fix still leads deps on its own — only the tree leg moved.
    const routeOnly = await statusJson({ checkout, npmRegistry: () => 'unreachable' });
    expect(routeOnly.out['nextStep']).toContain('Restore the route to the npm registry');
  });

  it('names the api.github.com route fix in fork-path order', async () => {
    // githubApi is ungated — every status reports it — and 'unreachable'
    // is its only blocking verdict: the route fix slots after git
    // identity and before the gh credential verdicts, since an
    // unreachable api.github.com reads ghAuth 'unknown' — a check that
    // could not complete, never a blocker — while `gh auth login` and
    // every `gh api`/`gh pr create` call still cannot complete, so the
    // route names the defect the credential verdicts would only symptom.
    expect((await statusJson({ githubApi: () => 'unreachable' })).out['nextStep'])
      .toContain('Restore the route to api.github.com');
    // It leads the gh credential fixes: with gh absent AND the route
    // dead, installing gh still cannot sign in — `gh auth login` itself
    // needs api.github.com — so the route fix outranks the install fix.
    expect((await statusJson({ githubApi: () => 'unreachable', ghAuth: () => 'absent' })).out['nextStep'])
      .toContain('api.github.com');
    expect((await statusJson({ githubApi: () => 'unreachable', ghAuth: () => 'absent' })).out['nextStep'])
      .not.toContain('Install GitHub CLI');
    // 'ok' and 'unknown' name no blocker — the route answered or the
    // check could not complete, and an unreported verdict never invents
    // one.
    expect((await statusJson({ githubGit: () => 'ok', githubApi: () => 'ok' })).out['nextStep']).toBeNull();
    expect((await statusJson({ githubApi: () => 'unknown' })).out['nextStep']).toBeNull();
    // Earlier journey steps still win: an absent checkout is github.com's
    // git route, not api.github.com's REST route, so the clone fix
    // outranks the api route fix.
    expect((await statusJson({
      checkout: async () => ({ present: false, root: null }), githubApi: () => 'unreachable',
    })).out['nextStep']).toContain('Clone https://github.com/ashlrai/phantom.git');
    // And with gh signed in but the fork missing, the route fix still
    // leads: ghFork's own `gh api` read cannot answer while the host is
    // unreachable, so "run gh repo fork" would fail the same way.
    expect((await statusJson({ githubApi: () => 'unreachable', fork: () => 'absent' })).out['nextStep'])
      .toContain('api.github.com');
  });

  it('names the github.com route fix in fork-path order', async () => {
    // githubGit is ungated — every status reports it — and
    // 'unreachable' is its only blocking verdict: the route fix slots
    // after npm presence and before the checkout fix, since the
    // checkout fix IS `git clone https://github.com/...` — naming
    // "clone" while the route is dead sends the contributor into the
    // same failure the probe measured, exactly as npmRegistry leads
    // `npm ci`. Inside an existing checkout the same host serves every
    // `git fetch`/`git pull` and an https `git push`, so the route fix
    // also leads the deps and push-path verdicts.
    expect((await statusJson({ githubGit: () => 'unreachable' })).out['nextStep'])
      .toContain('Restore the route to github.com');
    // It leads the clone fix outright: with no checkout AND the route
    // dead, the route names the shared cause first — the clone cannot
    // complete either way.
    const noCheckout = async () => ({ present: false, root: null });
    expect((await statusJson({ checkout: noCheckout, githubGit: () => 'unreachable' })).out['nextStep'])
      .toContain('github.com');
    expect((await statusJson({ checkout: noCheckout, githubGit: () => 'unreachable' })).out['nextStep'])
      .not.toContain('Clone https://github.com');
    // And it leads `npm ci` inside a present checkout: the install's
    // fetches share the dead host with clone/fetch/push.
    const withDeps = async () => ({ present: true, root: '/co', deps: 'missing' as const });
    expect((await statusJson({ checkout: withDeps, githubGit: () => 'unreachable' })).out['nextStep'])
      .toContain('Restore the route to github.com');
    // 'ok' and 'unknown' name no blocker — the route answered or the
    // check could not complete, and an unreported verdict never invents
    // one.
    expect((await statusJson({ githubGit: () => 'ok' })).out['nextStep']).toBeNull();
    expect((await statusJson({ githubGit: () => 'unknown' })).out['nextStep']).toBeNull();
    // Earlier journey steps still win: a missing npm binary is the
    // install step's own prerequisite and leads the route fix.
    expect((await statusJson({ npm: () => 'missing', githubGit: () => 'unreachable' })).out['nextStep'])
      .toContain('Install npm');
  });

  it('names the published-release fix when drift could not be measured but the build is behind', async () => {
    // publishedDrift 'behind' is the same stale-install defect drift names,
    // measured against the latest release because no checkout version
    // exists — the fix is the reinstall alone, since there is no clone
    // here for `npm run dev` to run inside. ahead/current/unknown name no
    // blocker: a newer or matching build is not stale, and an unresolved
    // published read is a check that could not complete.
    expect((await statusJson({ phmVersion: () => '1.0.0', phmPublished: () => '2.0.0' })).out['nextStep'])
      .toContain('behind the latest published release');
    expect((await statusJson({ phmVersion: () => '1.0.0', phmPublished: () => '2.0.0' })).out['nextStep'])
      .toContain('npm install -g @ashlr/phantom');
    expect((await statusJson({ phmVersion: () => '3.0.0', phmPublished: () => '2.0.0' })).out['nextStep']).toBeNull();
    expect((await statusJson({ phmVersion: () => '2.0.0', phmPublished: () => '2.0.0' })).out['nextStep']).toBeNull();
    expect((await statusJson({ phmVersion: () => '1.0.0', phmPublished: () => null })).out['nextStep']).toBeNull();
  });

  it('names the run-from-source fix when the running build is behind a present checkout', async () => {
    // drift 'behind' means the checkout's declared version resolved — the
    // clone is present — so its own build is the version that cannot be
    // behind: `npm run dev`/`npx tsx` run it directly. `npm install -g`
    // reaches only the latest published release, which a master checkout
    // stays ahead of between releases, so nextStep must name the source
    // run rather than a reinstall that cannot satisfy the verdict until
    // the next release ships. The checkout leg is real: checkoutPackage-
    // Version reads the temp package.json the injected checkout resolves.
    const root = join(dir, 'phantom');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@ashlr/phantom', version: '2.0.0' }));
    const { out } = await statusJson({
      checkout: async () => ({ present: true, root }),
      phmVersion: () => '1.0.0',
    });
    expect(out['nextStep']).toContain('npm run dev');
    expect(out['nextStep']).not.toContain('npm install -g @ashlr/phantom`);');
  });

  it('keeps the generic update fix when drift is behind but no checkout resolved', async () => {
    // The deps.phm seam can carry drift 'behind' beside a checkout verdict
    // that never resolved — real wiring cannot produce that pair (the
    // checkout version only reads inside a present clone), but a readiness
    // built that way must still name an honest fix: the generic reinstall
    // clause, never a `npm run dev` pointer at a clone that is not there.
    const { out } = await statusJson({
      phm: () => ({ running: '1.0.0', checkout: '2.0.0', drift: 'behind' }),
      checkout: async () => null,
    });
    expect(out['nextStep']).toContain('Update @ashlr/phantom');
    expect(out['nextStep']).not.toContain('npm run dev');
  });

  it('names the memory-pressure fix in fork-path order', async () => {
    // memory is ungated — every status reports it — and 'pressure' is its
    // only blocking verdict: the fix slots after push auth and before disk,
    // the two machine-headroom checks `npm ci` and the test suites
    // consume, with the transient pressure named first since closing an
    // app relieves it in seconds while freeing gigabytes takes longer.
    const pressured = { freePercent: 10, swapGb: 5, pressureLevel: 2 as const };
    expect((await statusJson({ memory: () => pressured })).out['nextStep'])
      .toContain('Relieve memory pressure');
    // It leads the disk fix: with BOTH headroom verdicts blocking, the
    // quicker environmental unblock names first.
    const both = (await statusJson({ memory: () => pressured, disk: () => 5_000_000_000 })).out['nextStep'];
    expect(both).toContain('Relieve memory pressure');
    expect(both).not.toContain('Free disk space');
    // Earlier journey steps still win: a missing gh sign-in precedes the
    // machine-headroom tier.
    expect((await statusJson({ ghAuth: () => 'missing', memory: () => pressured })).out['nextStep'])
      .toContain('gh auth login');
    // 'ok' and 'unknown' name no blocker — normal headroom or a check
    // that could not complete never invents a fix, and an unreported
    // field behaves the same.
    expect((await statusJson({ memory: () => ({ freePercent: 55, swapGb: 0, pressureLevel: 1 }) })).out['nextStep']).toBeNull();
    expect((await statusJson({ memory: () => null })).out['nextStep']).toBeNull();
  });

  it('lets the earliest blocker win over later ones', async () => {
    // git missing and npm missing both block, but git is the clone's first
    // step, so nextStep names git — the contributor fixes prerequisites in
    // journey order, not verdict-list order.
    const { out } = await statusJson({ git: () => 'missing', npm: () => 'missing' });
    expect(out['nextStep']).toContain('Install git');
    expect(out['nextStep']).not.toContain('npm');
  });

  it('never blocks on an unknown or unreported verdict', async () => {
    // 'unknown' is a check that could not complete, not a defect — git,
    // ghAuth, fork and checkout all unknown with everything else green leaves
    // nextStep null rather than inventing a fix for a check that never ran.
    const { out } = await statusJson({
      git: () => 'unknown', gitIdentity: () => 'unknown', npm: () => 'unknown',
      npmRegistry: () => 'unknown',
      ghAuth: () => 'unknown', fork: () => 'unknown', checkout: async () => null, phmPublished: () => null, disk: () => null,
    });
    expect(out['nextStep']).toBeNull();
  });

  it('prints the Next clause in text mode only when a blocker exists', async () => {
    const run = async (deps: ContributorDeps) => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
      try {
        // gitSigning and memory stub like statusJson's fixture: unstubbed
        // they read the real host — a gpgsign config or a memory-pressure
        // reading would fire Next: on a machine the fixture never meant
        // to measure, making the ready-case assertion environment-bound.
        expect(await cmdNodeContributor(['status'], {
          git: () => 'ok', gitIdentity: () => 'ok', gitSigning: () => 'ok', npm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown',
          providerSignIn: () => ({}), checkout: async () => null, phmPublished: () => null, disk: () => 80_000_000_000,
          memory: () => ({ freePercent: 55, swapGb: 0, pressureLevel: 1 }), ...deps,
        })).toBe(0);
      } finally { vi.restoreAllMocks(); }
      return lines.join('\n');
    };
    const blocked = await run({ git: () => 'missing' });
    expect(blocked).toContain('Next: Install git');
    const ready = await run({});
    expect(ready).not.toContain('Next:');
  });

  it('names the empty blocker set outright in text mode when no verdict blocks', async () => {
    // nextStep null is the computed "no reported verdict names a blocker"
    // answer — ready, or every gap an 'unknown' a check that could not run.
    // Text mode states that blocker set outright instead of leaving a
    // first-time contributor to infer readiness from the all-green clauses,
    // and the clause names 'unknown' as the non-gap it is rather than
    // claiming a proven all-clear it cannot show.
    const run = async (deps: ContributorDeps) => {
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
      try {
        expect(await cmdNodeContributor(['status'], {
          git: () => 'ok', gitIdentity: () => 'ok', gitSigning: () => 'ok', npm: () => 'ok', npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok', ghAuth: () => 'ok', ghScopes: () => 'unknown', fork: () => 'unknown',
          providerSignIn: () => ({}), checkout: async () => null, phmPublished: () => null, disk: () => 80_000_000_000,
          memory: () => ({ freePercent: 55, swapGb: 0, pressureLevel: 1 }), ...deps,
        })).toBe(0);
      } finally { vi.restoreAllMocks(); }
      return lines.join('\n');
    };
    const ready = await run({});
    expect(ready).toContain('No contributor-readiness blocker remains');
    expect(ready).toContain('never a proven gap');
    // A real blocker keeps the fix-first 'Next:' clause and drops the
    // empty-set clause — the two answers never print together.
    const blocked = await run({ git: () => 'missing' });
    expect(blocked).toContain('Next: Install git');
    expect(blocked).not.toContain('No contributor-readiness blocker remains');
  });

  it('omits nextStep on join and leave', async () => {
    // nextStep is a status-only derivation: the public-session verbs never
    // compute it, so the field stays absent rather than riding a reply that
    // did not measure the machine.
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await cmdNodeContributor(['join', '--json'])).toBe(1);
      expect(await cmdNodeContributor(['leave', '--json'])).toBe(0);
    } finally { vi.restoreAllMocks(); }
    for (const line of lines) expect(JSON.parse(line)).not.toHaveProperty('nextStep');
  });
});

describe('phm node contributor status blockers', () => {
  // blockers is nextStep's full ordered set: contributorBlockers reports
  // EVERY reported verdict that blocks the documented path — each as
  // {verdict, fix} — in the same priority order contributorNextStep applies,
  // so a contributor's agent fixes the whole prerequisite list in one pass
  // instead of re-running status after each fix. status --json carries it as
  // `blockers` (an array, empty when nothing blocks); join and leave never
  // compute it.

  it('reports blockers:[] when every verdict is green or unknown', async () => {
    // The statusJson defaults are all-ok/unknown, so no reported verdict
    // names a blocker and blockers is the empty list — the same "no blocker"
    // nextStep's null reads, never a guessed fix.
    const { out } = await statusJson();
    expect(out['blockers']).toEqual([]);
  });

  it('lists every blocking verdict in fork-path order, headed by nextStep', async () => {
    // Several independent blockers at once: git and npm are missing and gh
    // is signed out — all three block the documented path, so blockers names
    // all three in the order the path hits them while nextStep stays the
    // first. Each entry carries the verdict field it rode in on so a --json
    // consumer maps the fix to the readiness field without parsing prose.
    const { out } = await statusJson({
      git: () => 'missing',
      npm: () => 'missing',
      ghAuth: () => 'missing',
    });
    const blockers = out['blockers'] as { verdict: string; fix: string }[];
    expect(blockers.map((b) => b.verdict)).toEqual(['git', 'npm', 'ghAuth']);
    expect(blockers[0]!.fix).toContain('Install git');
    expect(blockers[1]!.fix).toContain('Install npm');
    expect(blockers[2]!.fix).toContain('gh auth login');
    // nextStep is always the head of the same ordered set.
    expect(out['nextStep']).toBe(blockers[0]!.fix);
  });

  it('prints the same blocker order in text mode', async () => {
    // The text clauses print each verdict's fix inline in field order and
    // "Next:" names only the head — without the blockers clause a reader
    // sees every fix yet not the sequence to run them in. The clause names
    // the verdicts --json's `blockers` array carries, in the same
    // fork-path order, so text and JSON consumers read one sequence. A
    // single blocker needs no list — "Next:" already names it.
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    try {
      expect(await cmdNodeContributor(['status'], {
        git: () => 'missing', npm: () => 'missing', ghAuth: () => 'missing',
        gitIdentity: () => 'ok', gitSigning: () => 'ok', pnpm: () => 'ok',
        npmRegistry: () => 'ok', githubGit: () => 'ok', githubApi: () => 'ok',
        ghScopes: () => 'unknown', fork: () => 'unknown', providerSignIn: () => ({}),
        checkout: async () => null, phmPublished: () => null,
        gitRepo: () => 'ok', tree: () => 'complete', upstreamRemote: () => 'ok',
        forkRemote: () => 'ok', pushAuth: () => 'ok', originSync: () => 'current',
        disk: () => 80_000_000_000, memory: () => ({ freePercent: 55, swapGb: 0, pressureLevel: 1 }),
      })).toBe(0);
    } finally { vi.restoreAllMocks(); }
    const out = lines.join('\n');
    expect(out).toContain('Blocking, in fix order: git, npm, ghAuth');
    expect(out).toContain('\nNext: Install git');
  });

  it('omits non-blocking verdicts — unknown and advisory misses never block', async () => {
    // 'unknown' is a check that could not run, not a defect; pnpm 'missing'
    // is advisory (an optional worktree tool only the pnpm install path
    // needs) — neither may appear. ghScopes 'missing' is NOT advisory — it
    // is a real credential-scope blocker — so it stays out of this fixture.
    const { out } = await statusJson({
      git: () => 'ok', npm: () => 'ok', ghAuth: () => 'ok',
      pnpm: () => 'missing', githubApi: () => 'unknown',
      checkout: async () => null, phmPublished: () => null,
    });
    expect(out['blockers']).toEqual([]);
  });

  it('names the env-identity alternative in the gitIdentity fix', async () => {
    // The verdict counts GIT_AUTHOR_*/GIT_COMMITTER_* per ident role, and
    // text mode's clause plus CONTRIBUTE-WITH-AN-AGENT.md already name the
    // export as the fix for an agent that may not write global git config —
    // the --json blocker must carry the same alternative or a parsing
    // consumer only ever sees the global-config spelling.
    const { out } = await statusJson({ gitIdentity: () => 'missing' });
    const blocker = (out['blockers'] as { verdict: string; fix: string }[])
      .find((b) => b.verdict === 'gitIdentity');
    expect(blocker).toBeDefined();
    expect(blocker!.fix).toContain('git config --global user.name');
    for (const key of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL']) {
      expect(blocker!.fix).toContain(key);
    }
  });

  it('reports checkout-scoped blockers only when a checkout resolved', async () => {
    // deps 'missing' rides checkout.deps — it blocks only beside a present
    // checkout root, exactly as nextStep gates it; an absent or unresolved
    // checkout reports no deps blocker.
    const present = await statusJson({ checkout: async () => ({ present: true, root: '/co', deps: 'missing' }) });
    const depsBlockers = (present.out['blockers'] as { verdict: string }[]).filter((b) => b.verdict === 'deps');
    expect(depsBlockers).toHaveLength(1);
    expect(depsBlockers[0]).toBeDefined();
    const absent = await statusJson({ checkout: async () => ({ present: false, root: null, deps: 'missing' as const }) });
    expect((absent.out['blockers'] as { verdict: string }[]).map((b) => b.verdict)).not.toContain('deps');
  });

  it('omits blockers on join and leave', async () => {
    // blockers is a status-only derivation like nextStep: the public-session
    // verbs never compute it, so the field stays absent rather than riding a
    // reply that did not measure the machine.
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await cmdNodeContributor(['join', '--json'])).toBe(1);
      expect(await cmdNodeContributor(['leave', '--json'])).toBe(0);
    } finally { vi.restoreAllMocks(); }
    for (const line of lines) expect(JSON.parse(line)).not.toHaveProperty('blockers');
  });
});

describe('contributorGitVersion parses the git --version release and the 2.23 switch floor', () => {
  it('reads the release core every git --version spelling shares', () => {
    // The capture stops at major.minor.patch so vendor suffixes — Apple
    // Git's "(Apple Git-145)", Windows' ".windows.1" — never reach the
    // comparison, and the floor is the documented `git switch` 2.23.
    expect(contributorGitVersion('git version 2.39.3\n')).toEqual({ version: '2.39.3', supportsSwitch: true });
    expect(contributorGitVersion('git version 2.39.3 (Apple Git-145)')).toEqual({ version: '2.39.3', supportsSwitch: true });
    expect(contributorGitVersion('git version 2.39.3.windows.1')).toEqual({ version: '2.39.3', supportsSwitch: true });
    expect(contributorGitVersion('git version 2.23.0')).toEqual({ version: '2.23.0', supportsSwitch: true });
    expect(contributorGitVersion('git version 3.0.0')).toEqual({ version: '3.0.0', supportsSwitch: true });
  });

  it('reads supportsSwitch:false below the floor and null on an unparseable spelling', () => {
    expect(contributorGitVersion('git version 2.22.0')).toEqual({ version: '2.22.0', supportsSwitch: false });
    expect(contributorGitVersion('git version 2.20.1')).toEqual({ version: '2.20.1', supportsSwitch: false });
    expect(contributorGitVersion('git version 1.8.3.1')).toEqual({ version: '1.8.3', supportsSwitch: false });
    // An unreadable or foreign spelling is unreported — never a guessed
    // version or a fabricated floor verdict.
    expect(contributorGitVersion('')).toBeNull();
    expect(contributorGitVersion('not a version')).toBeNull();
    expect(contributorGitVersion('git version')).toBeNull();
    expect(contributorGitVersion('git version 2.39')).toBeNull();
  });
});

describe('contributorPnpmVersion parses the pnpm --version release and the worktree pin', () => {
  it('reads the release and the pin verdict from real pnpm --version spellings', () => {
    // pnpm prints the bare major.minor.patch release; the pin compare is
    // install:worktree's own exact `stdout.trim() === PNPM_VERSION`, so the
    // pin's own spelling passes and every other release — older, newer, a
    // different 10.x — reads unsupported, equality rather than a floor.
    expect(contributorPnpmVersion(`${PNPM_WORKTREE_PIN}\n`)).toEqual({ version: PNPM_WORKTREE_PIN, pinned: PNPM_WORKTREE_PIN, supported: true });
    expect(contributorPnpmVersion(PNPM_WORKTREE_PIN)).toEqual({ version: PNPM_WORKTREE_PIN, pinned: PNPM_WORKTREE_PIN, supported: true });
    expect(contributorPnpmVersion('10.28.1\n')).toEqual({ version: '10.28.1', pinned: PNPM_WORKTREE_PIN, supported: false });
    expect(contributorPnpmVersion('9.15.0\n')).toEqual({ version: '9.15.0', pinned: PNPM_WORKTREE_PIN, supported: false });
    expect(contributorPnpmVersion('10.29.0\n')).toEqual({ version: '10.29.0', pinned: PNPM_WORKTREE_PIN, supported: false });
  });

  it('mirrors install:worktree exactly: extra output around the release fails the compare', () => {
    // `stdout.trim() !== PNPM_VERSION` is the install's own check — a
    // wrapper that prints a warning line beside the version parses the
    // release but still reads unsupported, the same verdict the install
    // would reach.
    expect(contributorPnpmVersion(`WARN deprecated\n${PNPM_WORKTREE_PIN}\n`)).toEqual({ version: PNPM_WORKTREE_PIN, pinned: PNPM_WORKTREE_PIN, supported: false });
    expect(contributorPnpmVersion(`${PNPM_WORKTREE_PIN} `)).toEqual({ version: PNPM_WORKTREE_PIN, pinned: PNPM_WORKTREE_PIN, supported: true });
  });

  it('reports nothing when no release parses — never a guessed version', () => {
    expect(contributorPnpmVersion('')).toBeNull();
    expect(contributorPnpmVersion('not a version')).toBeNull();
    expect(contributorPnpmVersion('pnpm 10.28')).toBeNull();
  });

  it('keeps PNPM_WORKTREE_PIN equal to the pin scripts/worktree-install.mjs enforces', () => {
    // The published package ships neither the script nor a packageManager
    // field for core to import the pin from, so contributor.ts duplicates
    // the spelling — this is the drift guard that keeps the status read
    // honest when the install's pin moves.
    expect(PNPM_WORKTREE_PIN).toBe(PNPM_VERSION);
  });
});

describe('phm node contributor status --json verdict coverage in the contributor docs', () => {
  it('names every readiness field status --json emits in both onboarding guides', async () => {
    // A fully-provisioned fixture — a present checkout whose repo, fork
    // remote and push credential all read 'ok', gh signed in — emits
    // every verdict field status --json can carry, so the key set below
    // is the complete readiness surface rather than one probe's slice.
    const { code, out } = await statusJson({
      // The object-form git and pnpm seams emit gitVersion and pnpmVersion
      // beside their 'ok' verdicts — the fully-provisioned fixture carries
      // every field status --json can.
      git: () => ({ verdict: 'ok', version: { version: '2.39.3', supportsSwitch: true } }),
      pnpm: () => ({ verdict: 'ok', version: { version: '10.28.2', pinned: '10.28.2', supported: true } }),
      checkout: async () => ({ present: true, root: '/work/phantom' }),
      // capsHint emits only beside a non-empty installedClis — the real
      // file-presence probe finds whatever the host happens to have, so the
      // fixture stubs one CLI to keep the emitted field set deterministic.
      installedClis: () => ['cursor'],
      // providerLogin emits only beside a providerSignIn verdict a login
      // answers — the default empty map leaves it absent, so the fixture
      // stubs one signed-out provider to carry the field like the rest.
      providerSignIn: () => ({ codex: 'signed-out' }),
    });
    expect(code).toBe(0);
    // schemaVersion/command wrap the answer; the rest of the non-verdict
    // keys are contributorPlan()'s navigation fields (where the work and
    // the flow live), not readiness verdicts — the surface this check
    // pins is the verdict list the guides enumerate.
    const envelope = new Set(['schemaVersion', 'command', 'verb', 'enrolled', 'broker', 'repo', 'repoUrl', 'plan', 'workDiscovery', 'readiness', 'nodeJoin', 'guide', 'guideUrl', 'today', 'readOnly']);
    const verdicts = Object.keys(out).filter((key) => !envelope.has(key)).sort();
    expect(verdicts).toEqual([
      'blockers', 'capacity', 'capsHint', 'checkout', 'disk', 'forkRemote', 'ghAuth', 'ghFork', 'ghScopes',
      'git', 'gitIdentity', 'gitRepo', 'gitSigning', 'gitVersion', 'githubApi', 'githubGit',
      'installedClis', 'localNodes', 'memory', 'nextStep', 'npm', 'npmRegistry',
      'originSync', 'phm', 'pnpm', 'pnpmVersion', 'providerLogin', 'providerSignIn', 'pushAuth', 'runtime', 'tree', 'upstreamRemote',
    ]);
    for (const doc of ['add-a-computer.md', 'CONTRIBUTE-WITH-AN-AGENT.md']) {
      const text = readFileSync(new URL(`../docs/${doc}`, import.meta.url), 'utf8');
      const unnamed = verdicts.filter((field) => !text.includes(`\`${field}\``));
      expect(unnamed, `${doc} does not name every status --json verdict`).toEqual([]);
    }
  });

  it('keeps the contributor-fleet prose free of merge-spliced leftovers', () => {
    // Both onboarding guides grew through merges that spliced hunks at stale
    // anchors: add-a-computer.md stranded the "local-registry nodes" sentence
    // at the end of "Run one job" and left an old field fragment plus a
    // superseded beat/laptop recap inside the contributor section;
    // CONTRIBUTE-WITH-AN-AGENT.md spliced a duplicate older enumeration tail
    // mid-paragraph. Naming every verdict (the test above) cannot see prose
    // damage, so this pins the repaired structure: the sentence lives in the
    // enrollment paragraph, each section ends on its own pointer, and the
    // duplicate tail is gone.
    const flat = (s: string) => s.replace(/\s+/g, ' ');
    const guide = readFileSync(new URL('../docs/add-a-computer.md', import.meta.url), 'utf8');
    const contribute = readFileSync(new URL('../docs/CONTRIBUTE-WITH-AN-AGENT.md', import.meta.url), 'utf8');
    const section = (doc: string, heading: string) =>
      doc.split(heading)[1]!.split('\n## ')[0]!;
    const fleet = section(guide, '## The open contributor fleet (planned)');
    expect(flat(fleet)).toContain('the contributor fleet and this local enrollment are separate');
    // The section closes on the node-router pointer — nothing stale after it.
    expect(fleet.trimEnd().endsWith('The [node router guide](NODE-ROUTER.md) has the contract.')).toBe(true);
    const runOneJob = section(guide, '## Run one job');
    expect(runOneJob).not.toContain('live enrollment');
    expect(runOneJob.trimEnd().endsWith('for routing, leases and fencing.')).toBe(true);
    // One readiness-check sentence per guide; the older duplicated tail —
    // recognizable by its mid-sentence 'advertise),' splice — stays gone.
    expect(contribute).not.toContain('advertise), `ghAuth`');
    expect(flat(contribute).match(/lands on the work, the readiness check, the compute join and the walkthrough/g)).toHaveLength(1);
  });
});
