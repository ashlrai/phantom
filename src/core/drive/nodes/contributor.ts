import { nodeRuntimeSupported } from '../../util/node-runtime.js';
import { assessHostHeadroom, type HostHeadroom } from '../../run/host-headroom.js';
import { isLocalModelCap, type OmlxLanePlan } from '../../local-runtime/omlx/models.js';
import { compareReleaseVersions, isVersionCap, versionFromCaps, type DriftStatus } from './phm-version.js';
import { joinHintCommand } from './commands.js';
import { localLaneCaps, localLaneNodeState, type OmlxEndpointState } from './local-model-caps.js';
import { capSpellSuggestions } from './cap-suggest.js';
import { NODE_PROVIDERS, signedOutProviderCaps, type NodeProvider } from './provider-binary.js';
import { actionableClaim, fencedJobsForNode, nodeCanAcceptWork, openJobsForNode, planRoutes } from './router.js';
import type { NodeAuth, NodeCapacitySample, NodesState } from './state.js';
import type { ProviderProbe } from './worker.js';

/**
 * Contributor fleet surface (docs/strategy/RECURSIVE-SELF-IMPROVEMENT-AND-OPEN-FLEET-2026-11.md,
 * "Open contributor fleet: public work, local custody").
 *
 * Planning only: no public broker, enrollment service or shared queue exists
 * yet, so every verb answers executable:false — `join` cannot enroll, `status`
 * reports enrolled:false and `leave` has nothing to revoke. The plan names the
 * enrollment contract the broker will enforce and the contribution paths that
 * work today, so an outside machine's agent gets a truthful answer instead of
 * "unknown command". Pure: no I/O, no credentials, no network, nothing throws.
 */

/** Repo-relative spec the plan points at; kept as a path so docs moves stay visible. */
export const CONTRIBUTOR_SPEC = 'docs/strategy/RECURSIVE-SELF-IMPROVEMENT-AND-OPEN-FLEET-2026-11.md';

/** The public repository the plan's paths, spec and verbs belong to —
 *  `owner/name` on GitHub, the repo an outside contributor clones, forks and
 *  opens pull requests on. The plan is the surface a machine with no clone
 *  sees first, so it names its tracker outright instead of leaving every
 *  repo-relative path unresolvable. */
export const CONTRIBUTOR_REPO = 'ashlrai/phantom';
/** The repository's HTTPS URL — the clone and fork base `repoUrl` advertises. */
export const CONTRIBUTOR_REPO_URL = `https://github.com/${CONTRIBUTOR_REPO}`;

export const CONTRIBUTOR_VERBS = ['join', 'status', 'leave'] as const;
export type ContributorVerb = (typeof CONTRIBUTOR_VERBS)[number];

export interface ContributorTier {
  name: 'guest' | 'verified-community' | 'enrolled-team';
  contribution: string;
  boundary: string;
}

export interface ContributorPath {
  path: string;
  /** The path's fetchable URL on the repository's default branch — a --json
   *  consumer on a machine with no clone resolves it directly instead of
   *  guessing which tracker the repo-relative `path` belongs to. */
  url: string;
  does: string;
}

export interface ContributorPlan {
  schemaVersion: 1;
  dryRun: true;
  executable: false;
  /** The public repository (`owner/name`) every path, spec and verb answer
   *  resolves against — named so no consumer guesses the tracker. */
  repo: string;
  /** The repository's HTTPS URL — the clone and fork base. */
  repoUrl: string;
  /** The read-only command that lists the open starter work an outside
   *  contributor can pick up. On the plan itself — not only the verb
   *  answers — because the bare plan is the first surface a contributor
   *  lands on: `phm node join`'s `contributorFleet.command` names it, and a
   *  --json caller that stops there still gets the runnable "where is the
   *  work" pointer the verb answers standardized as `workDiscovery`. */
  workDiscovery: string;
  /** The read-only command that reports this machine's contributor-readiness
   *  verdicts and `nextStep` — the "can this machine contribute" check that
   *  runs today while the broker is absent. On the plan itself — not only the
   *  verb answers — for the same reason `workDiscovery` is: the bare plan is
   *  the first surface a contributor lands on, and `workDiscovery`/`guide`/
   *  `today` name the work and the flow but not the readiness read, so a
   *  --json caller that stops there still gets the runnable "is my machine
   *  ready" pointer the verb answers standardized as `readiness`. */
  readiness: string;
  /** The command that offers this machine's compute today — the works-today
   *  local-node join (`CONTRIBUTOR_NODE_JOIN_COMMAND`). On the plan itself —
   *  not only the verb answers — for the same reason `workDiscovery` and
   *  `readiness` are: the bare plan is the first surface a contributor
   *  lands on, and `today` names the doc that walks the join but named no
   *  field carried the command itself, so a --json caller that stops there
   *  still gets the runnable "offer compute" pointer the verb answers
   *  standardized as `nodeJoin`. It names the self-serve standalone join
   *  only — the team pool and org paths stay invitation-gated and are
   *  covered by `today`. */
  nodeJoin: string;
  /** The repo-relative path of the contribution-flow walkthrough doc —
   *  `guide`'s repo-relative spelling, like `path` in `today[]`. */
  guide: string;
  /** `guide`'s fetchable URL on the repository's default branch — the same
   *  `guide`/`guideUrl` pairing `phm node join`'s reply and
   *  `phm fleet supply --contributor` carry, so a --json consumer resolves
   *  the walkthrough without a clone. */
  guideUrl: string;
  broker: {
    status: 'not-deployed';
    spec: string;
    /** `spec`'s fetchable URL on the repository's default branch. */
    specUrl: string;
    enrollment: string;
    transport: string;
    receipt: string;
  };
  dataBoundary: string;
  custody: string;
  tiers: ContributorTier[];
  verbs: Record<ContributorVerb, string>;
  today: ContributorPath[];
  steps: string[];
}

/** A working path plus its fetchable URL on the repository's default branch. */
function todayPath(path: string, does: string): ContributorPath {
  return { path, url: `${CONTRIBUTOR_REPO_URL}/blob/master/${path}`, does };
}

/** The read-only command that lists the open starter work an outside
 *  contributor can pick up — `phm fleet supply --contributor` scans the public
 *  issue tracker plus the checkout-local ROADMAP/TODO sources and marks items
 *  an open pull request already closes in flight and items a merged pull
 *  request referenced mergedRefs. The plan carries it as `workDiscovery` —
 *  the bare plan is the first surface a contributor lands on — and every verb
 *  answer names it beside `plan`: `today` teaches the contribution flow
 *  through doc paths, but a contributor who only ran `status` or `leave`
 *  still needs the command that answers "where is the work", not only "how do
 *  I contribute". */
export const CONTRIBUTOR_WORK_COMMAND = 'phm fleet supply --contributor --json';

/** The command that reports this machine's contributor-readiness verdicts —
 *  the "can this machine contribute" check that runs today while the broker
 *  is absent: `phm node contributor status` still answers `enrolled:false`
 *  for the planned enrollment, but it also emits the runtime, phm-drift,
 *  local-node, installed-CLI, git, git-identity, npm, registry-route,
 *  github-route, gh, fork, provider sign-in, checkout, repo-access,
 *  fork-remote, push-auth, origin-sync, disk and memory verdicts plus `nextStep`, the
 *  single
 *  highest-priority missing prerequisite. The plan carries it as
 *  `readiness` — the bare plan is the first surface a contributor lands on,
 *  and `workDiscovery`/`guide`/`today` answer "where is the work" and "how do
 *  I contribute" but none of them names the command that answers "is my
 *  machine ready", so a first-time contributor would otherwise have to
 *  discover `status` by running it. */
export const CONTRIBUTOR_READINESS_COMMAND = 'phm node contributor status --json';

/** The command that offers this machine's compute today — the works-today
 *  enrollment every other pointer circles: `phm node join --owner <scope>
 *  --watch` joins this machine as a node in a local owner scope it creates
 *  itself and holds the session live (the standalone registry is
 *  single-host, credentials never pool — docs/add-a-computer.md). It is the
 *  only compute path an outside machine can start unaided: the team pool
 *  (docs/NODES.md) and org joins are invitation- or leader-gated, and the
 *  public broker the `join`/`status`/`leave` verbs describe is not deployed.
 *  The plan carries it as `nodeJoin` and every verb answer sources the same
 *  value — `today` names the doc that walks the join and `localNodes`
 *  reports the nodes it already produced, but no --json field named the
 *  command itself, so a scripted first run learned everything except the
 *  one runnable enrollment step and had to parse doc prose for it. */
export const CONTRIBUTOR_NODE_JOIN_COMMAND = 'phm node join --owner <scope> --watch';

/** The contribution-flow walkthrough doc every contributor --json surface
 *  names under `guide`/`guideUrl` — the same `guide`/`guideUrl` pairing
 *  `phm node join`'s reply and `phm fleet supply --contributor` already
 *  carry, so a --json consumer that lands on `status` or `leave` first gets
 *  the fetchable "how to contribute" pointer without knowing which
 *  `today[]` entry it is. `today` stays the multi-path menu (code, local
 *  node, team pool); `guide` names the one doc that walks the primary
 *  fork-pull-request flow. */
export const CONTRIBUTOR_GUIDE = 'docs/CONTRIBUTE-WITH-AN-AGENT.md';

/** The enrollment contract and boundaries, verbatim in spirit from the spec. */
export function contributorPlan(): ContributorPlan {
  return {
    schemaVersion: 1,
    dryRun: true,
    executable: false,
    repo: CONTRIBUTOR_REPO,
    repoUrl: CONTRIBUTOR_REPO_URL,
    workDiscovery: CONTRIBUTOR_WORK_COMMAND,
    readiness: CONTRIBUTOR_READINESS_COMMAND,
    nodeJoin: CONTRIBUTOR_NODE_JOIN_COMMAND,
    guide: CONTRIBUTOR_GUIDE,
    guideUrl: `${CONTRIBUTOR_REPO_URL}/blob/master/${CONTRIBUTOR_GUIDE}`,
    broker: {
      status: 'not-deployed',
      spec: CONTRIBUTOR_SPEC,
      specUrl: `${CONTRIBUTOR_REPO_URL}/blob/master/${CONTRIBUTOR_SPEC}`,
      enrollment: 'A short-lived, revocable grant bound to a contributor principal, node key, owner scope, capabilities, job limit and maximum data class. The server derives eligibility from grants; a worker never supplies its own owner or capability strings.',
      transport: 'Workers make outbound authenticated connections only; the private node store and trusted SSH endpoints are never exposed to the public path.',
      receipt: 'fleet.contribution.v1: a signed receipt after trusted acceptance, once per job and fence — offered capacity is reported separately from verified work.',
    },
    dataBoundary: 'Public-only jobs: the whole job — prompt, commit, dependencies, artifact destinations, cache and provider eligibility — is classified, and unclassified work fails closed on the public path. No private repositories, credentials, merge ability or protected held-out corpus reaches a community node.',
    custody: 'Contributors bring their own compute: a local model, permitted subscription capacity or their own metered credits, with explicit limits, pause/leave and a quota circuit breaker. Provider sign-in stays on the contributor\'s own machine; jobs carry secret NAMES, never values, and community nodes get no merge credential.',
    tiers: [
      { name: 'guest', contribution: 'Local smoke job or bounded public fixture/replay.',
        boundary: 'Synthetic or explicitly public data only; no publication or privileged judging.' },
      { name: 'verified-community', contribution: 'Public builds, benchmarks and candidate patches after reproducible accepted work.',
        boundary: 'Explicitly public only, still untrusted output; no private repos, shared shells, deploy keys, merge ability or protected held-out corpus.' },
      { name: 'enrolled-team', contribution: 'Separately enrolled team work and independent verification.',
        boundary: "Only that owner's permitted data classes; confidential and restricted stay on authorized owner infrastructure, never the public broker." },
    ],
    verbs: {
      join: 'Enroll this machine\'s node key into a public-only scope. Not deployed: exits 1 today.',
      status: 'Show this principal\'s own scope, limits and liveness once enrolled. Not deployed: reports enrolled:false plus this machine\'s contributor-readiness verdicts — the readiness check that runs today.',
      leave: 'Retire the local session and drop its leases. Not deployed: reports left:false.',
    },
    today: [
      todayPath('examples/first-verified-change/README.md',
        'Zero-setup first change: Node 18+ and Git only — no Phantom install, account or API key; fix the pinned failing test in the sample with the coding agent already in use, then npm run verify writes the EVIDENCE.md the community Discord asks contributors to share.'),
      todayPath('docs/CONTRIBUTE-WITH-AN-AGENT.md',
        'Contribute code and intelligence: fork, one focused branch, local checks once, pull request through Merge Gate; phm fleet supply --contributor lists the open starter work to pick from.'),
      todayPath('docs/add-a-computer.md',
        'Run this machine as a node in a local owner scope it creates itself; single-host, no shared queue.'),
      todayPath('docs/SUBSCRIPTION-CAPACITY.md',
        'Which subscriptions give included, non-metered capacity — the provider table names each plan\'s cost class, so a contributor knows which seats their signed-in Claude, Codex, Gemini or Antigravity lane spends as included quota rather than metered tokens.'),
      todayPath('docs/OMLX-SMALL-MACS.md',
        'Serve a measured local model on an Apple Silicon Mac as omlx lane caps the node advertises at join — compute with no provider sign-in or token.'),
      todayPath('docs/NODES.md',
        'Multi-Mac compute pool for enrolled team machines over trusted SSH aliases; not open enrollment.'),
      todayPath('docs/COMMUNITY.md',
        'The feedback loop: file bugs, feature requests and feedback as issues or discussions — reports labelled agent-ready or good first issue are what phm fleet supply --contributor lists as pickable work.'),
    ],
    steps: [
      'Verify the published, version-pinned package and coordinator.',
      'Enroll a node key into a public-only scope: phm node contributor join --json.',
      'Choose local compute or an allowed provider with a hard local budget; sign in locally and never share auth.',
      'Run one signed smoke fixture, then check liveness and the fleet.contribution.v1 verification receipt.',
      'phm node contributor leave --json revokes the session; the output shows what stops and what receipt data remains.',
    ],
  };
}

/** The command that prints the full plan, including the paths that work today; every verb answer names it so no --json reply dead-ends on "not deployed". */
export const CONTRIBUTOR_PLAN_COMMAND = 'phm node contributor --json';

/** One node record this machine holds in the local standalone registry —
 *  the compute it already contributes through the path that works today,
 *  reported by `phm node contributor status` while the public broker is
 *  absent. `sessionLive` is the store's own expiry verdict (an unexpired
 *  session at the snapshot's observedAt), not a heartbeat-freshness claim;
 *  `lanes` is the advertised caps minus the `phm-<version>` build marker —
 *  the same projection `phm node status` reports. The admission fields carry
 *  the rest of that status's honesty: `sessionLive` alone can overstate
 *  readiness, so `routingLive` applies the router's own freshness rule and
 *  `held`/`slots`/`auth` report the last measured capacity sample, the
 *  advertised admission bound and the local-auth verdict a beat recorded. */
export interface ContributorLocalNode {
  nodeId: string;
  owners: string[];
  lanes: string[];
  session: number;
  sessionLive: boolean;
  /** The router's own liveness verdict: an unexpired session whose heartbeat
   *  meets the freshness rule `planRoutes` applies. A session kept alive only
   *  by claim renewals (`renew --watch` re-arms `expiresAt` without touching
   *  `heartbeatAt`) reads `sessionLive:true` here while `routingLive:false` —
   *  the same live/routingLive split `phm node status` prints. */
  routingLive: boolean;
  /** Routable jobs in the node's owner scopes carrying no cap, auth or
   *  decline fence — the same `open` count `phm node beat` and `pull` report.
   *  Eligibility, not a slot reservation: routing and free capacity still
   *  decide which job a pull takes, and the count does not depend on this
   *  node's own liveness. */
  openJobs: number;
  /** The fenced complement of `openJobs`: routable jobs in the node's owner
   *  scopes that carry at least one cap, auth or decline fence — the same
   *  `{ jobs, caps, auth, declined, capsNeeded }` breakdown `phm node
   *  status`'s `fenced` field and an empty `pull` report. Present only when
   *  at least one job is fenced, so an absent field reads "no fenced work" —
   *  the standalone registry always computes the count, so a zero is a
   *  verified empty, never unmeasured. `openJobs: 0` beside this field names
   *  work waiting behind a fence the node does not satisfy; `openJobs: 0`
   *  without it reads an empty queue. */
  fenced?: { jobs: number; caps: number; auth: number; declined: number; capsNeeded: string[]; capsLanePlan?: string[]; capsVersion?: string[] };
  /** Jobs this node is actively working: live claims the router's own
   *  actionable-claim rule still honors — unexpired, under the live leader
   *  epoch, on a live session of this node — the same count `phm node
   *  status` reports as `routerSlots.running`. A lapsed, fenced or
   *  superseded claim counts nothing, so `running: 0` beside `openJobs > 0`
   *  reads "work waits, nothing in flight" rather than a busy node. Always
   *  present: a real count, never "unmeasured". */
  running: number;
  /** The live load this node last self-reported on a heartbeat, in permille
   *  (0-1000) — the same `usage` `phm node status`/`list` report and
   *  `planRoutes` seeds its placement load with (`usage` plus the per-claim
   *  load `running` already counts). It is the node's own advertised load
   *  signal, so a node self-reporting heavy background load reads why the
   *  router gives it less work even with `openJobs > 0` and `running: 0`.
   *  Absent when no beat has self-reported one — an older join or a beat
   *  that omitted `--usage` — never a guessed 0: unknown stays unknown,
   *  matching the same absent-means-unreported rule `slots` follows. */
  usage?: number;
  /** The effective admission bound — the join/rejoin `--slots` capped by the
   *  latest accepted capacity sample and a beat's own `--slots`, the same
   *  reading `NodeView.slots` reports: a measured hold reports 0 here.
   *  Absent when the node never reported one — legacy unbounded routing,
   *  not a measured zero. The durable bound a profile-restoring rejoin
   *  restores is `slotsBound`, never this measured value. */
  slots?: number;
  /** The durable `--slots` bound the join or last rejoin advertised — the
   *  same `NodeView.slotsBound` reading: join/rejoin profile state only,
   *  which measured beats and per-beat `--slots` never write, so a hold's
   *  zeroed `slots` cannot appear here and an unbounded join leaves it
   *  absent. Present only when the record carries one — the bound a
   *  rejoin would restore, which `slots` alone cannot distinguish from a
   *  measured zero. */
  slotsBound?: number;
  /** The last measured capacity hold ('memory-pressure', ...), null when the
   *  last sample measured no hold. Present only when a beat reported a
   *  capacity sample — absent means never measured, which stays unknown
   *  rather than reading as an all-clear. */
  held?: NodeCapacitySample['held'];
  /** The local-auth verdict the last join profile or heartbeat reported;
   *  absent when none did. `gh` work routes only while this reads 'ok'. */
  auth?: NodeAuth;
  /** Advertised agent-CLI caps this machine has no binary for at the
   *  allowlisted install paths — the same live file-presence verdict `phm
   *  node status` prints as `unverified-caps=` and `phm nodes` as
   *  "unverified caps". Set by the caller's probe, never by the pure
   *  projection: present only with proven misses (sorted), so an absent
   *  field means the probe found none — or the producing caller never ran
   *  one. A miss reads "not at an allowlisted path", never proof the lane
   *  is unservable. */
  unverifiedCaps?: string[];
  /** Advertised lanes whose provider sign-in now reads 'signed-out' —
   *  caps `providerLaneCap` maps to a codex/claude provider (the lane
   *  itself or a provider-suffixed pack cap) whose current `providerSignIn`
   *  verdict is the provider CLI's own refusal. The cap stays advertised —
   *  jobs requiring it still route to this node — but the provider CLI
   *  cannot authenticate until it signs in again, so the lane reads ready
   *  while it cannot serve: the same dishonest-capacity class
   *  `unverifiedCaps` names for a missing binary, here for a dead
   *  sign-in. Set by the caller's providerSignIn cross-check
   *  (contributorSignedOutLanes), never by the pure projection: present
   *  only with proven misses (sorted), so an absent field means every
   *  provider lane's sign-in reads 'ok', 'unknown' or was never probed —
   *  a check that could not complete is never a verdict. The fix is the
   *  provider's own login (`codex login`, `claude auth login`), not a
   *  re-join: the advertised cap serves again the moment the CLI signs
   *  back in. */
  signedOutLanes?: string[];
  /** Advertised caps that look like misspellings of known lane names — the
   *  same pure vocabulary check the join reply's `capSuggestions` and `phm
   *  node status`'s `cap-suggest=` clause run (capSpellSuggestions). The
   *  join warning is a one-shot reply and caps are frozen at join, so
   *  without this field a `--caps` typo (`gkemini` for `gemini`) keeps
   *  reading as a ready lane here forever: a job requiring the corrected
   *  name will not route to the node. Derived by the pure projection from
   *  the advertised names alone — no machine probe — so it marks every
   *  record, live or expired, and an injected localNodes seam gets the same
   *  map the real read does. The map's keys are the advertised names, each
   *  valued with the known spelling it most likely meant; present only when
   *  a near-miss exists, so an absent field reads "no suggestion" (exact
   *  spellings, custom names and ambiguous near-ties never appear), never a
   *  guessed verdict. Advice, not a gate: capability names are open, the
   *  node stays as advertised, and the fix is a re-join `--caps` naming the
   *  corrected spelling. */
  capSuggestions?: Record<string, string>;
  /** The `phm-<version>` build the node advertised at join — observation
   *  metadata `lanes` filters out, surfaced here because the advertised cap
   *  is frozen at join and beats never re-stamp it: it is the drift read's
   *  input, not a lane a job can require. Present only when the record
   *  carries a parseable version cap; absent means the node joined before
   *  version reporting or never stamped one. */
  phmVersion?: string;
  /** This node's advertised build against the running phm — the same drift
   *  verdict `phm node status` annotates `phm=<status>` and `phm node
   *  self-update` plans a rejoin for. `phm.drift` cannot see it: that verdict
   *  compares the RUNNING build to the checkout or published release, while
   *  this compares each node's JOIN-TIME cap to the running build, so a node
   *  that joined under an older build keeps claiming it after this install
   *  moved on. Set by the caller's drift read (contributorNodeDrift), never
   *  by the pure projection: present only for a CONFIRMED different build —
   *  'behind' or 'ahead' — so an absent field reads "not confirmed drift"
   *  (current, unreported or unmeasurable), never a fabricated verdict. */
  drift?: DriftStatus;
  /** The command that restores this node's routing, present only when the
   *  record needs one: an expired session names the profile-restoring rejoin
   *  (`join --watch`, the same hint `phm node status` prints), and a live
   *  session whose heartbeat went stale names the `beat --watch` that
   *  refreshes it. Absent on a routing-live node — there is no fix to name —
   *  and never invented: both commands derive from this same record. */
  recovery?: string;
  /** The command that retires this node's record — `phm node leave --node
   *  <nodeId> --session <session>` — the retire counterpart to `recovery`'s
   *  restore command. Every record can be left (leave matches the record
   *  without a liveness check), so the real projection emits it on every
   *  row; an injected seam that does not set it simply carries no command —
   *  the same "seam owns its answer" rule the enrichment fields follow. */
  leave?: string;
  /** The command that claims this node's next routed job — `phm node pull
   *  --node <nodeId> --session <session>` — present only when the router's
   *  own plan assigns this node work on this read: `pull` takes the first
   *  `planRoutes` assignment naming the node, so a node the plan routes a
   *  job to reads the exact command that returns it, while a live node the
   *  plan passes over (a better-loaded peer took every job in its scopes)
   *  carries no field rather than a pull that would answer empty. The plan
   *  only ever assigns live nodes, so presence already implies
   *  `routingLive`; a later beat, enqueue or expiry can still move the
   *  assignment before the pull runs — the field names the command the
   *  plan supports now, never a reservation. */
  pull?: string;
  /** This node's advertised local-model caps against the machine's current
   *  lane plan — the `localLaneNodeState` verdict `phm node lanes` reports
   *  per node. Caps are join-time state: a node that advertised omlx lanes
   *  keeps them after local-lanes.json changed, was removed or the plan
   *  backed off, so the record still claims compute the plan no longer
   *  produces and only a re-join refreshes the advertisement. Set by the
   *  caller's lane-plan cross-check (contributorLocalLaneStaleness), never
   *  by the pure projection: present only for the actionable verdicts —
   *  'differs' (the plan produces a different local-cap set) and 'stale'
   *  (the plan produces none while the node still advertises) — so an absent
   *  field reads "caps match the plan, neither side carries local caps, the
   *  check never ran, or the node is expired" (an expired session's
   *  recovery re-join refreshes caps regardless). 'current', 'none' and
   *  'transient' — a passing memory-pressure/telemetry hold where keeping
   *  caps is the designed behavior — attach nothing, never a guessed stale
   *  lane. */
  localLaneState?: 'differs' | 'stale';
  /** This node's advertised local-model caps against the machine's oMLX
   *  endpoint — the loopback liveness half of the honesty check
   *  `localLaneState` runs for plan drift. Caps are join-time state and the
   *  endpoint is machine state: a node that advertises omlx lanes keeps
   *  them after `omlx serve` stops (or was never started), so the record
   *  still claims compute nothing can serve and jobs requiring those caps
   *  route to it and fail — the same dishonest-capacity class
   *  `unverifiedCaps`/`signedOutLanes`/`localLaneState` name for a missing
   *  binary, a dead sign-in and a drifted plan. Set by the caller's
   *  endpoint cross-check (contributorLocalLaneEndpoint), never by the
   *  pure projection: present only for the proven-bad verdict — 'down'
   *  (ECONNREFUSED, nothing listening) attaches; 'up' serves, 'unknown' is
   *  a check that could not complete and an unprobed read marks nothing,
   *  so an absent field reads "no proven-down endpoint" — never a guessed
   *  verdict either way. Independent of localLaneState: a node can read
   *  'current' against the plan and still advertise caps a stopped server
   *  cannot serve. */
  localLaneEndpoint?: 'down';
}

/** The `phm node leave` command that retires one local-registry record —
 *  the single spelling the localNodes `leave` field and the leave clause's
 *  per-node commands share, so --json and text can never name different
 *  retire commands. */
export function contributorLeaveCommand(nodeId: string, session: number): string {
  return `phm node leave --node ${nodeId} --session ${session}`;
}

/** The `phm node pull` command that claims one routed job for a local-registry
 *  record — the single spelling the localNodes `pull` field and any text
 *  clause naming it share, so --json and text can never name different claim
 *  commands. */
export function contributorPullCommand(nodeId: string, session: number): string {
  return `phm node pull --node ${nodeId} --session ${session}`;
}

/** Project a node-store snapshot to the contributor status rows: every record
 *  the machine holds, live or expired, sorted by node id. Pure — the CLI's
 *  store read supplies the state, so a caller that cannot read the registry
 *  reports unknown rather than an empty list. */
export function contributorLocalNodes(state: NodesState): ContributorLocalNode[] {
  const now = state.observedAt;
  // The router's own assignment read, computed once for every row: `pull`
  // takes the first planRoutes assignment naming a node, so the set of
  // assigned node ids is exactly the set of nodes a `phm node pull` on this
  // snapshot returns work for — the same plan, clock and owner scope (none)
  // pull itself runs, so the field can never name a command the router would
  // not back.
  const assigned = new Set(
    planRoutes(state, now)
      .map(route => route.nodeId)
      .filter((nodeId): nodeId is string => nodeId !== null),
  );
  // Live claims per node, folded once under the router's own actionable-claim
  // rule — the same count `phm node status`'s routerSlots.running reports —
  // rather than rescanning the job list inside every row's projection.
  const runningByNode = new Map<string, number>();
  for (const job of state.jobs) {
    if (!actionableClaim(state, job, now)) continue;
    const nodeId = job.claim!.nodeId;
    runningByNode.set(nodeId, (runningByNode.get(nodeId) ?? 0) + 1);
  }
  return state.nodes.map(n => {
    const sessionLive = n.expiresAt > now;
    const routingLive = nodeCanAcceptWork(n, now);
    // The recovery command names the same fix `phm node status` prints for
    // the same record state: an expired session rejoins (join --watch holds
    // the new session live), a live session with a stale heartbeat beats
    // again. A routing-live node has nothing to restore, so the field stays
    // absent rather than printing a no-op. The rejoin restores the durable
    // slotsBound — the bound the operator advertised — never the effective
    // `slots` a measured hold may have zeroed, so a held node's rejoin does
    // not pin `--slots 0` (the rule joinHintCommand's slotsBound caller
    // follows; nodeProfile projects the same field the same way).
    const slots = n.slotsBound;
    const fenced = fencedJobsForNode(state, n);
    // The rejoin unions the caps this node's fenced jobs need — the same
    // capsNeeded set `phm node status`/`list` folds into its expired-node
    // rejoin — so one join --watch restores the session AND picks the fenced
    // work up, rather than leaving the operator to rejoin a second time for
    // the caps alone. capsNeeded already excludes the join-managed caps
    // (the version marker, the lane-plan omlx set) joinHintCommand strips
    // again regardless, and unioning can only widen the advertisement — a
    // rejoin never drops a cap this way.
    const rejoinCaps = [...new Set([...(n.caps ?? []), ...fenced.capsNeeded])];
    // A gh-advertising node's restoring beat carries --probe-auth — the same
    // flag join's `next` keep-alive and status/list's staleBeats add: a bare
    // `beat --watch` refreshes the heartbeat but never re-checks the login
    // verdict, so gh jobs would stay fenced on a stale auth even after
    // routing returns. The expired-session branch needs no flag: join probes
    // the gh login itself whenever the rejoin's advertised caps include it.
    const staleProbe = (n.caps ?? []).includes('gh') ? ' --probe-auth' : '';
    const recovery = !sessionLive
      ? joinHintCommand(n.nodeId, { owners: n.owners, caps: rejoinCaps,
          ...(slots === undefined ? {} : { slots }) }, { watch: true })
      : !routingLive ? `phm node beat --node ${n.nodeId} --session ${n.session}${staleProbe} --watch` : undefined;
    // The advertised build marker stays observation metadata — `lanes`
    // filters it out — but the version itself is real data the drift read
    // (contributorNodeDrift) and a --json consumer need, read off the raw
    // caps before that filter drops it.
    const phmVersion = versionFromCaps(n.caps ?? []);
    const lanes = (n.caps ?? []).filter(c => !isVersionCap(c));
    // The same pure spelling check the join reply's capSuggestions runs,
    // derived from the advertised names alone — no probe — so a --caps typo
    // keeps flagging on every read, live record or expired.
    const capSuggestions = capSpellSuggestions(lanes);
    return {
      nodeId: n.nodeId,
      owners: [...(n.owners ?? [])],
      lanes,
      session: n.session,
      sessionLive,
      routingLive,
      openJobs: openJobsForNode(state, n),
      // The fenced complement rides beside openJobs under the same
      // standalone-registry rule: the record's own scopes, no caller filter —
      // present only when work actually waits behind a fence, so an absent
      // field reads a verified empty rather than an unmeasured zero.
      ...(fenced.jobs > 0 ? { fenced } : {}),
      running: runningByNode.get(n.nodeId) ?? 0,
      ...(n.usage === undefined ? {} : { usage: n.usage }),
      ...(phmVersion === null ? {} : { phmVersion }),
      ...(Object.keys(capSuggestions).length === 0 ? {} : { capSuggestions }),
      ...(n.slots === undefined ? {} : { slots: n.slots }),
      ...(n.slotsBound === undefined ? {} : { slotsBound: n.slotsBound }),
      ...(n.auth === undefined ? {} : { auth: n.auth }),
      ...(n.capacity === undefined ? {} : { held: n.capacity.held }),
      ...(recovery === undefined ? {} : { recovery }),
      // Every record can be left — leave matches it without a liveness
      // check — so the retire command rides every row, the counterpart to
      // recovery's conditional restore command. `pull` is the claim
      // counterpart, present only on a node the plan routes work to on this
      // read — the one state where the command returns a job rather than an
      // empty answer.
      leave: contributorLeaveCommand(n.nodeId, n.session),
      ...(assigned.has(n.nodeId) ? { pull: contributorPullCommand(n.nodeId, n.session) } : {}),
    };
  }).sort((a, b) => a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0);
}

/** status's per-node provider sign-in cross-check: `unverifiedCaps` names
 *  advertised lanes whose agent binary is missing at the checked install
 *  paths, but a provider lane's other half — the sign-in its jobs need —
 *  is probed machine-wide as `providerSignIn` and was never tied back to
 *  the node records that advertise it. A node that joined (or re-joined)
 *  while codex/claude was signed in keeps the lane advertised after the
 *  provider signs out or its token dies: caps are frozen at join and no
 *  beat re-probes them, so jobs requiring the cap still route to the node
 *  and the provider CLI refuses at run time — capacity the record claims
 *  and cannot serve. This folds the two reads together: each node's
 *  `lanes` through `providerLaneCap` (the provider lane itself or a
 *  provider-suffixed pack cap) against that provider's current verdict,
 *  and a 'signed-out' — the CLI's own refusal, its binary present — marks
 *  the cap under `signedOutLanes`. 'ok' serves, 'unknown' is a check that
 *  could not complete and 'absent' is the missing-binary case
 *  `unverifiedCaps` already names, so none of them mark — unknown stays
 *  unknown, never a guessed stale lane. `providerSignIn` undefined means
 *  the probe never ran and nothing is marked. Pure: rows in, rows out —
 *  the CLI supplies the already-projected verdict map, so an injected
 *  localNodes seam gets the same enrichment the real read does. */
export function contributorSignedOutLanes(
  nodes: readonly ContributorLocalNode[],
  providerSignIn: Readonly<Record<string, ContributorProviderVerdict>> | undefined,
): ContributorLocalNode[] {
  if (providerSignIn === undefined) return [...nodes];
  const signedOut = new Set<NodeProvider>();
  for (const provider of NODE_PROVIDERS) {
    if (providerSignIn[provider] === 'signed-out') signedOut.add(provider);
  }
  if (signedOut.size === 0) return [...nodes];
  return nodes.map(n => {
    const signedOutLanes = signedOutProviderCaps(n.lanes, signedOut);
    return signedOutLanes.length === 0 ? n : { ...n, signedOutLanes };
  });
}

/** status's per-node build-drift read: a node advertises its `phm-<version>`
 *  cap at join and beats never re-stamp it, so a node that joined under an
 *  older build keeps claiming that build after this install moved on — the
 *  same stale advertisement `phm node status` annotates `phm=<status>` and
 *  `phm node self-update` plans a rejoin for, and one `phm.drift` cannot see
 *  because that verdict compares the RUNNING build to the checkout or
 *  published release, never the join-time cap each node froze. `target` is
 *  the running version (the phm verdict's `running` leg). Only a CONFIRMED
 *  different build marks — 'behind' or 'ahead' attach `drift` — because the
 *  other DriftStatus verdicts are absence-of-data, not drift: 'unreported'
 *  (no version cap — the node predates version reporting) and 'unknown' (no
 *  comparable running target, since compareReleaseVersions' null gate is the
 *  same one planNodeSelfUpdate applies) cannot prove the node claims a
 *  different build, and 'current' is the unremarkable match. An absent
 *  `drift` field therefore reads "not confirmed drift" — never a fabricated
 *  verdict either way. Pure: rows in, rows out — the CLI supplies the
 *  already-projected rows and the running target, so an injected localNodes
 *  seam gets the same enrichment the real read does. */
export function contributorNodeDrift(
  nodes: readonly ContributorLocalNode[],
  target: string | null,
): ContributorLocalNode[] {
  return nodes.map(n => {
    const version = n.phmVersion ?? null;
    if (version === null || target === null) return n;
    const order = compareReleaseVersions(version, target);
    if (order === null || order === 0) return n;
    return { ...n, drift: order < 0 ? 'behind' : 'ahead' };
  });
}

/** status's per-node local-lane staleness read: caps are frozen at join, so a
 *  node that advertised omlx lanes keeps them after local-lanes.json changed,
 *  was removed or the plan backed off — the record claims compute the current
 *  plan no longer produces, the same dishonest-capacity class
 *  `unverifiedCaps`/`signedOutLanes` name for a missing binary and a dead
 *  sign-in. `plan` is the machine's current lane plan — the same probe
 *  `localLaneReply` reports, reduced to the caps/backoff the verdict reads —
 *  and each session-live node's advertised local caps (`localLaneCaps` over
 *  `lanes`) go through `localLaneNodeState`, the verdict `phm node lanes`
 *  prints per node. 'differs'/'stale' attach `localLaneState`; 'current',
 *  'none' and 'transient' attach nothing. Expired sessions are skipped —
 *  their `recovery` re-join refreshes caps regardless, so the flag would
 *  repeat a fix the row already names. A null plan — the probe could not
 *  run — marks nothing: unknown stays unknown, never a guessed stale lane.
 *  Pure: rows in, rows out — the CLI supplies the already-projected rows and
 *  the plan, so an injected localNodes seam gets the same enrichment the
 *  real read does. */
export function contributorLocalLaneStaleness(
  nodes: readonly ContributorLocalNode[],
  plan: Pick<OmlxLanePlan, 'caps' | 'backoff'> | null,
): ContributorLocalNode[] {
  if (plan === null) return [...nodes];
  return nodes.map(n => {
    if (!n.sessionLive) return n;
    const state = localLaneNodeState(localLaneCaps(n.lanes), plan);
    return state === 'differs' || state === 'stale' ? { ...n, localLaneState: state } : n;
  });
}

/** status's per-node oMLX endpoint cross-check: `localLaneState` compares a
 *  node's advertised local caps against the lane plan, but the plan staying
 *  current says nothing about whether the server those caps claim is still
 *  listening — caps are join-time state and `omlx serve` can stop (or never
 *  have started) long after the join, leaving jobs that require the caps
 *  routed to a node that cannot run them: the same dishonest-capacity class
 *  the other per-node marks name. `endpoint` is the machine's loopback
 *  probe verdict — the same `probeOmlxEndpoint` read `phm node lanes`, the
 *  join reply and the localLanes clause pay — and only 'down' (the
 *  connection refused, nothing listening) attaches `localLaneEndpoint` to
 *  each session-live node advertising a local-model cap (`localLaneCaps`
 *  over `lanes`). 'up' serves, 'unknown' is a check that could not
 *  complete and undefined means the probe never ran, so none of them mark
 *  — unknown stays unknown, never a guessed dead lane. Expired sessions
 *  are skipped for the same reason contributorLocalLaneStaleness skips
 *  them: the recovery re-join re-advertises caps regardless. Pure: rows
 *  in, rows out — the CLI supplies the already-projected rows and the
 *  endpoint verdict, so an injected localNodes seam gets the same
 *  enrichment the real read does. */
export function contributorLocalLaneEndpoint(
  nodes: readonly ContributorLocalNode[],
  endpoint: OmlxEndpointState | undefined,
): ContributorLocalNode[] {
  if (endpoint !== 'down') return [...nodes];
  return nodes.map(n => {
    if (!n.sessionLive || localLaneCaps(n.lanes).length === 0) return n;
    return { ...n, localLaneEndpoint: 'down' };
  });
}

/** status's git verdict — whether this machine can run `git`, the one tool
 *  every contribution path shares: the documented flow starts at
 *  `git clone` and the pull-request path needs branch, commit and push. 'ok'
 *  means `git --version` ran clean (or an installed binary resolved at an
 *  allowlisted path when PATH found none), 'missing' means no git binary
 *  resolved anywhere checked — install it before any code path works — and
 *  'unknown' means the check itself could not complete, never a verdict
 *  either way. The same ok/missing/unknown vocabulary ghAuth reports. */
export type ContributorGitVerdict = 'ok' | 'missing' | 'unknown';

/** status's git-version read — the `git --version` release the presence
 *  probe already spawned, carried so the documented `git switch` floor
 *  (git 2.23, the requirement CONTRIBUTING.md and
 *  docs/CONTRIBUTE-WITH-AN-AGENT.md name for the flow's branch step) is
 *  checkable without a second spawn: `version` is the parsed release
 *  spelling (`major.minor.patch`, the same shape compareReleaseVersions
 *  orders) and `supportsSwitch` whether it meets that floor — false means
 *  the documented `git switch -c` spelling fails on this install and the
 *  doc's named equivalent `git checkout -b` is the branch command to use
 *  instead. Reported only beside a `git` 'ok' verdict whose `--version`
 *  output parsed a release — every other git state means no version could
 *  be read, so the field stays absent rather than claiming a check that
 *  never ran, and an 'ok' git whose output did not parse emits nothing,
 *  never a guessed version. */
export interface ContributorGitVersion {
  version: string;
  supportsSwitch: boolean;
}

/** The `git --version` release prefix every spelling shares — 'git version
 *  2.39.3', 'git version 2.39.3 (Apple Git-145)', 'git version
 *  2.39.3.windows.1' all lead with it; the capture stops at the patch so
 *  vendor suffixes never reach the comparison. */
const GIT_VERSION = /git version (\d+)\.(\d+)\.(\d+)/;
/** The release floor the documented `git switch` needs — git 2.23 added
 *  the subcommand; older installs fall back to `git checkout -b`. */
const GIT_SWITCH_FLOOR = '2.23.0';

/** Project raw `git --version` stdout to status's git-version read.
 *  Pure — the CLI supplies the probe's captured output. Null when no
 *  `git version X.Y.Z` release parses: an unreadable or foreign spelling
 *  is unreported, never a guessed floor verdict. */
export function contributorGitVersion(raw: string): ContributorGitVersion | null {
  const m = GIT_VERSION.exec(raw);
  if (m === null) return null;
  const version = `${m[1]}.${m[2]}.${m[3]}`;
  const order = compareReleaseVersions(version, GIT_SWITCH_FLOOR);
  return { version, supportsSwitch: order !== null && order >= 0 };
}

/** status's npm verdict — whether this machine can run `npm --version`, the
 *  package manager every "works today" path needs once the clone exists:
 *  `npm ci`/`npm run install:worktree` install the checkout's dependencies,
 *  `npm run dev`, `npm test`, `npm run build` and the documented checks run
 *  it, and `npx tsx` is the --json-clean CLI spelling CONTRIBUTING names.
 *  `runtime` proves only the Node.js floor — a Node install without npm (a
 *  distro `nodejs` package, a stripped container image, a broken global
 *  prefix) passes it and still dead-ends at the first `npm ci`. 'ok' means
 *  `npm --version` ran clean (or an installed shim resolved at an
 *  allowlisted path when PATH found none), 'missing' means no npm resolved
 *  anywhere checked — install npm with Node.js before any mutating step —
 *  and 'unknown' means the check itself could not complete, never a verdict
 *  either way. The same ok/missing/unknown vocabulary git reports. */
export type ContributorNpmVerdict = 'ok' | 'missing' | 'unknown';

/** status's pnpm verdict — whether this machine can run `pnpm --version`,
 *  the package manager `npm run install:worktree` needs: the documented
 *  multi-worktree install (`scripts/worktree-install.mjs`) shells out to
 *  `pnpm install --frozen-lockfile` against a shared store and refuses
 *  outright — "Install pnpm 10.28.2 before preparing worktree dependencies"
 *  — when no pnpm resolves, so a contributor running several agents in
 *  parallel worktrees on one machine (the layout AGENTS.md teaches) passes
 *  every other verdict — runtime, npm, the checkout and its deps — and
 *  still dead-ends at that one step. `npm ci` needs no pnpm, so the verdict
 *  is advisory: it reports presence, never gates nextStep, and 'ok' means
 *  `pnpm --version` ran clean (or an installed shim resolved at an
 *  allowlisted path when PATH found none) — the pinned-version check stays
 *  install:worktree's own. 'missing' means no pnpm resolved anywhere
 *  checked — install pnpm 10.28.2 before `npm run install:worktree` — and
 *  'unknown' means the check itself could not complete, never a verdict
 *  either way. The same ok/missing/unknown vocabulary npm reports. */
export type ContributorPnpmVerdict = 'ok' | 'missing' | 'unknown';

/** The pnpm release `npm run install:worktree` pins — the literal
 *  `scripts/worktree-install.mjs`'s PNPM_VERSION enforces with an exact
 *  `pnpm --version` stdout compare. The published package ships neither
 *  that script nor a packageManager field core could import the pin
 *  from, so the spelling is duplicated here; the status suite asserts
 *  the two stay equal. */
export const PNPM_WORKTREE_PIN = '10.28.2';

/** status's pnpm-version read — the `pnpm --version` release the presence
 *  probe already spawned, carried so the pinned-version check
 *  install:worktree runs is visible without a second spawn: `version` is
 *  the parsed `major.minor.patch` release and `supported` whether the
 *  probe's own stdout would pass install:worktree's exact-match check —
 *  `pnpm --version` printing anything but the pin (an older 10.x, a 9.x,
 *  a wrapper's extra output line) fails it the same way a missing pnpm
 *  does, so `supported:false` names the fix `pnpm: 'ok'` alone cannot:
 *  pnpm is installed, just not the pinned release. Reported only beside
 *  a `pnpm` 'ok' verdict whose `--version` output parsed a release —
 *  every other pnpm state means no version could be read (the
 *  allowlist-fallback 'ok' proves the binary exists without running it),
 *  so the field stays absent rather than claiming a check that never
 *  ran, and an 'ok' pnpm whose output did not parse emits nothing,
 *  never a guessed version. Advisory like gitVersion: it reports, it
 *  never gates nextStep. */
export interface ContributorPnpmVersion {
  version: string;
  pinned: string;
  supported: boolean;
}

/** The release prefix `pnpm --version` prints — the bare
 *  `major.minor.patch` spelling; the capture stops at the patch so any
 *  vendor suffix never reaches `version`. */
const PNPM_VERSION_OUTPUT = /(\d+)\.(\d+)\.(\d+)/;

/** Project raw `pnpm --version` stdout to status's pnpm-version read.
 *  Pure — the CLI supplies the probe's captured output. Null when no
 *  `major.minor.patch` release parses: an unreadable or foreign spelling
 *  is unreported, never a guessed version. `supported` mirrors
 *  install:worktree's own check exactly — the trimmed stdout must equal
 *  the pin — so a release that parses but prints extra output still
 *  reads unsupported, the same verdict the install would reach. */
export function contributorPnpmVersion(raw: string, pinned: string = PNPM_WORKTREE_PIN): ContributorPnpmVersion | null {
  const m = PNPM_VERSION_OUTPUT.exec(raw);
  if (m === null) return null;
  return { version: `${m[1]}.${m[2]}.${m[3]}`, pinned, supported: raw.trim() === pinned };
}

/** status's git-identity verdict — whether this machine has the author
 *  identity `git commit` needs, the step after `git --version`'s presence
 *  check every contribution path shares: clone, branch and push all pass on
 *  a machine whose git has no `user.name`/`user.email`, and the first commit
 *  either dies with "Author identity unknown" (where git's auto-detect
 *  cannot guess) or authors an auto-detected `user@host` ident GitHub
 *  cannot attribute to the contributor's account — either way the
 *  pull-request path's commits do not land on their profile. 'ok' means
 *  `git config --get` resolved both keys to non-empty values — explicit
 *  identity across whatever scopes apply — 'missing' means git completed
 *  both reads and either key is unset or empty (an empty `user.name ""`
 *  shadows the global value and git still refuses the commit), and
 *  'unknown' means the check itself could not complete, never a verdict
 *  either way. Only presence decides the verdict: the name and email
 *  values themselves never leave the probe. The same ok/missing/unknown
 *  vocabulary git reports. */
export type ContributorGitIdentityVerdict = 'ok' | 'missing' | 'unknown';

/** status's git-signing verdict — whether this machine's git can complete
 *  a signed commit when `commit.gpgsign` requires one, the second
 *  first-commit prerequisite gitIdentity's author check does not cover:
 *  clone, branch, install and every presence probe pass on a machine whose
 *  effective `commit.gpgsign=true` points at a signing program or key that
 *  is not there, and the first `git commit` dies inside gpg or ssh-keygen
 *  after the whole documented flow otherwise looks ready — the same defect
 *  class this repository's own SAFE_GIT wrappers disable `commit.gpgsign`
 *  against. 'ok' means signing is not required — `commit.gpgsign` unset or
 *  false — or the required signing setup was proven to work (the program
 *  resolved and the key material read back); 'missing' means signing is
 *  required and a needed piece is provably absent — the configured program
 *  binary does not resolve, the keyring holds no usable secret key, ssh
 *  signing has neither `user.signingkey` nor `gpg.ssh.defaultKeyCommand`,
 *  or the signingkey path does not exist; 'unknown' means the check itself
 *  could not complete or cannot prove either way — an x509-format program
 *  that ran but whose gpgsm keyring was not probed, a `key::` ssh spec
 *  whose agent-held private key cannot be listed, a spawn that failed —
 *  never a verdict either way. The same ok/missing/unknown vocabulary
 *  gitIdentity reports. */
export type ContributorGitSigningVerdict = 'ok' | 'missing' | 'unknown';

/** What status's git-signing probe established, one leg per check — the
 *  structured read contributorGitSigningVerdict classifies. Every leg
 *  reports what its own check proved; 'unchecked' means the leg never ran
 *  (an earlier state already decided the answer, or the format does not
 *  use that leg), never a pass or a failure. */
export interface ContributorGitSigningRead {
  /** `git config --bool --get commit.gpgsign`: 'true' signatures are
   *  required, 'false'/'unset' they are not, 'unknown' the read could not
   *  complete. */
  required: 'true' | 'false' | 'unset' | 'unknown';
  /** The gpg.format leg, normalized to the spellings git accepts —
   *  'openpgp' is also the unset default; 'unknown' is an unrecognized
   *  value or a read that could not complete. */
  format: 'openpgp' | 'x509' | 'ssh' | 'unknown';
  /** The signing-program leg: for the gpg-backed formats 'present' means
   *  its `--version` ran clean, 'missing' the binary provably does not
   *  resolve (ENOENT on PATH and the allowlisted install paths), 'unknown'
   *  the check could not complete; for ssh the same spawn that proves the
   *  key file (`ssh-keygen -l -f`) proves the tool, so the leg reports
   *  what that spawn established; 'unchecked' means no program check ran —
   *  signing not required, an unreadable format leg, a custom
   *  `gpg.ssh.program`, or a key state decided before any spawn. */
  program: 'present' | 'missing' | 'unknown' | 'unchecked';
  /** The key-material leg: 'present' proven usable (a `sec` line in the
   *  secret-key listing for the configured pattern, an ssh key file
   *  ssh-keygen reads), 'absent' proven missing (an empty or unmatched
   *  keyring read, ssh signing with neither `user.signingkey` nor
   *  `gpg.ssh.defaultKeyCommand`, a signingkey path that does not exist),
   *  'unknown' unproven, 'unchecked' not probed. */
  key: 'present' | 'absent' | 'unknown' | 'unchecked';
}

/** Project the git-signing probe's structured read to status's verdict.
 *  Pure — the CLI supplies the probe's per-leg outcomes. Only a completed
 *  'true' on commit.gpgsign reaches the format legs: 'false'/'unset' need
 *  no signature at all and 'unknown' cannot prove one is needed. A
 *  required signature then needs the format's own evidence — ssh proves
 *  program and key in the one `ssh-keygen -l -f` spawn, openpgp needs
 *  program 'present' AND key 'present' for 'ok' (an absent program or an
 *  absent/unmatched secret key is the provable 'missing'), and x509 never
 *  reaches 'ok' — its gpgsm keyring is not probed, so a running program
 *  stays 'unknown' rather than a guessed pass. */
export function contributorGitSigningVerdict(read: ContributorGitSigningRead): ContributorGitSigningVerdict {
  if (read.required === 'unknown') return 'unknown';
  if (read.required !== 'true') return 'ok';
  if (read.format === 'unknown') return 'unknown';
  if (read.format === 'ssh') {
    if (read.program === 'missing' || read.key === 'absent') return 'missing';
    return read.program === 'present' && read.key === 'present' ? 'ok' : 'unknown';
  }
  if (read.program === 'missing') return 'missing';
  if (read.program !== 'present') return 'unknown';
  if (read.format === 'openpgp' && read.key !== 'unchecked') {
    return read.key === 'present' ? 'ok' : read.key === 'absent' ? 'missing' : 'unknown';
  }
  return 'unknown';
}

/** status's per-provider sign-in verdict — the join reply's `providerSignIn`
 *  vocabulary plus the two states its problem-only list omits: 'ok' (the CLI
 *  signed in, so a bare `phm node join` advertises its lane) and 'absent' (no
 *  allowlisted binary, so there is no lane to advertise). 'failed' reads
 *  'signed-out' — the CLI's own refusal — exactly as the join reply spells it;
 *  'unknown' stays a check that could not complete, never a verdict. */
export type ContributorProviderVerdict = 'ok' | 'signed-out' | 'unknown' | 'absent';

/** Project the join probe's per-provider results to status's verdict map:
 *  every probed provider keeps its verdict, sorted by name so the --json
 *  field is deterministic. Pure — the CLI's probe supplies the probes. */
export function contributorProviderSignIn(
  probes: readonly ProviderProbe[],
): Record<string, ContributorProviderVerdict> {
  const out: Record<string, ContributorProviderVerdict> = {};
  for (const p of [...probes].sort((a, b) => a.provider < b.provider ? -1 : a.provider > b.provider ? 1 : 0)) {
    out[p.provider] = p.signIn === 'failed' ? 'signed-out' : p.signIn;
  }
  return out;
}

/** The caps a bare `phm node join` auto-detects from verdicts status already
 *  paid for — each provider whose providerSignIn reads 'ok' plus 'gh' on an
 *  'ok' gh verdict, the same filter joinSignInLanes applies — factored out so
 *  contributorCapsHint's never-joined keep-set and contributorAutoCapsHint's
 *  unreportable-registry fallback share one spelling. */
function autoDetectCaps(
  providerSignIn: Readonly<Record<string, ContributorProviderVerdict>> | undefined,
  ghAuth: 'ok' | 'missing' | 'unknown' | 'absent' | undefined,
): Set<string> {
  const keep = new Set<string>();
  for (const provider of NODE_PROVIDERS) {
    if (providerSignIn?.[provider] === 'ok') keep.add(provider);
  }
  if (ghAuth === 'ok') keep.add('gh');
  return keep;
}

/** status's capsHint — the `--caps` value that keeps this machine's current
 *  advertisement and adds the installed community CLIs, under the same field
 *  name and meaning the join reply's capsHint carries so a --json consumer
 *  reads one vocabulary across surfaces. `--caps` replaces the whole set, so
 *  the hint must name every lane the next join or re-join should keep or the
 *  paste drops it silently. The keep-set depends on what the standalone
 *  registry proves: with joined nodes it is the union of their advertised
 *  lanes minus the plan-owned local-model caps (join re-derives those from
 *  local-lanes.json every time — joinHintCommand's rule — and the
 *  `phm-<version>` build marker never reaches `lanes`), because every node
 *  on this machine shares the same binaries, sign-ins and endpoint; with an
 *  empty list — a verified never-joined or all-left machine — it is the
 *  lanes a bare join auto-detects, the providers whose providerSignIn reads
 *  'ok' plus 'gh' on an 'ok' gh verdict, since an explicit --caps skips that
 *  probe and would otherwise lose them. installedClis joins either way —
 *  the hint exists to advertise them. Undefined when the registry cannot be
 *  reported (null: a pool witness or unreadable store — the keep-set is
 *  unknown, never guessed) or when nothing would be advertised; an absent
 *  field reads "no safe value to name", matching the clause's own
 *  lanes-to-keep warning. */
export function contributorCapsHint(
  localNodes: readonly ContributorLocalNode[] | null,
  providerSignIn: Readonly<Record<string, ContributorProviderVerdict>> | undefined,
  ghAuth: 'ok' | 'missing' | 'unknown' | 'absent' | undefined,
  installedClis: readonly string[],
): string | undefined {
  if (installedClis.length === 0 || localNodes === null) return undefined;
  const keep = localNodes.length === 0
    ? autoDetectCaps(providerSignIn, ghAuth)
    : new Set(localNodes.flatMap(node => node.lanes.filter(cap => !isLocalModelCap(cap))));
  for (const cli of installedClis) keep.add(cli);
  const caps = [...keep].sort();
  return caps.length === 0 ? undefined : caps.join(',');
}

/** status's autoCapsHint — the `--caps` value that keeps only the lanes a
 *  bare `phm node join` auto-detects (autoDetectCaps) plus the installed
 *  community CLIs, emitted beside an absent capsHint when the standalone
 *  registry cannot be reported. capsHint stays absent there because the
 *  joined-node keep-set is unknown and naming auto-detect lanes alone could
 *  still drop a lane a joined node advertises — but the auto-detected lanes
 *  do not depend on the registry at all, so leaving them out of the --caps
 *  fallback would let a paste silently lose them the same way naming only
 *  the CLIs would. autoCapsHint names exactly the knowable keep-set; the
 *  text clause and a --json consumer still append "plus any lanes to keep"
 *  for the joined lanes that stay unknown. Undefined under the same rule as
 *  capsHint — an empty installedClis leaves nothing to advertise, so the
 *  field stays absent rather than printing a bare auto-detect list. */
export function contributorAutoCapsHint(
  providerSignIn: Readonly<Record<string, ContributorProviderVerdict>> | undefined,
  ghAuth: 'ok' | 'missing' | 'unknown' | 'absent' | undefined,
  installedClis: readonly string[],
): string | undefined {
  if (installedClis.length === 0) return undefined;
  const keep = autoDetectCaps(providerSignIn, ghAuth);
  for (const cli of installedClis) keep.add(cli);
  const caps = [...keep].sort();
  return caps.length === 0 ? undefined : caps.join(',');
}

/** status's GitHub-fork verdict — whether the gh-signed-in account already
 *  holds the fork of the canonical repository the documented flow's
 *  `gh repo fork ashlrai/phantom --clone=false` step creates, the artifact
 *  `git remote add fork`, `git push fork` and `gh pr create` all need.
 *  Every other status probe can pass on a machine whose account has no
 *  fork: git, git-identity, gh sign-in, provider sign-ins, runtime, the
 *  checkout and its deps all verify tools and trees, not the tracker-side
 *  precondition the pull-request path ends at. 'present' means the account
 *  visibly holds a usable fork — a repo document proving `fork:true` with
 *  `parent` the canonical repository; 'absent' means the check completed
 *  and no usable fork is visible to this sign-in — no repo by the
 *  documented fork name, or one that is not a fork of the canonical
 *  repository (a private fork a narrower token cannot see lands here too:
 *  the flow needs repo scope regardless, so the fork fix still applies);
 *  'unknown' means the check could not complete — no gh binary, a refused
 *  or unparseable api read — never a verdict either way. Reported only
 *  when `ghAuth` reads 'ok': every other gh verdict means gh cannot answer
 *  the question, so the field stays absent rather than claiming a check
 *  that never ran. */
export type ContributorForkVerdict = 'present' | 'absent' | 'unknown';

/** status's gh-scope verdict — whether the credential gh resolves for
 *  github.com commands carries the OAuth scope the fork pull-request
 *  path's writes need, the authorization half `ghAuth`'s "the token
 *  validates" cannot see: `gh auth status` proves a login works, not
 *  what it may do, so a contributor whose token lacks `repo` (or
 *  `public_repo`, which covers fork and pull-request writes on this
 *  public repository) reads every other verdict green and still dies at
 *  `gh repo fork` or `gh pr create` with a permissions refusal. The
 *  deciding credential is the entry gh marks `active` — a
 *  GH_TOKEN/GITHUB_TOKEN environment token shadows the stored login,
 *  so the stored login's scopes are not the answer when both exist.
 *  'ok' means the active credential's proven scope list carries `repo`
 *  or `public_repo`; 'missing' means the list is proven and carries
 *  neither — the fix is re-running `gh auth login` and granting repo
 *  scope, or replacing/unsetting the environment token when one
 *  shadows the login; 'unknown' means the check could not complete —
 *  no single credential identifiable, a non-success entry, or a scopes
 *  field that is absent, empty or not a string, which is also the
 *  fine-grained personal access token's shape (those report no OAuth
 *  scopes, so their permissions can be neither confirmed nor ruled
 *  out) — never a verdict either way. Reported only when `ghAuth`
 *  reads 'ok': every other gh verdict means gh cannot answer the
 *  question, so the field stays absent rather than claiming a check
 *  that never ran. */
export type ContributorGhScopesVerdict = 'ok' | 'missing' | 'unknown';

/** Project one `gh api repos/<owner>/<repo>` document to the fork verdict:
 *  'present' only when the document proves a fork of the canonical
 *  repository — `fork:true` and a `parent.full_name` matching it
 *  case-insensitively (GitHub repository names are case-insensitive) —
 *  'absent' when the document is a real repo that is not that fork —
 *  `fork:false`, or a fork whose `parent.full_name` names a different
 *  upstream — and 'unknown' when the document cannot be read as a repo at
 *  all or a fork's parent cannot be proven: a malformed answer is a check
 *  that could not complete, never a guessed absence. The owner and repo names in the
 *  document are never emitted: only the verdict leaves the probe, so a
 *  fork's owner handle stays off the report. */
export function contributorForkRepo(repo: unknown, upstream: string = CONTRIBUTOR_REPO): ContributorForkVerdict {
  if (repo === null || typeof repo !== 'object' || Array.isArray(repo)) return 'unknown';
  const row = repo as Record<string, unknown>;
  if (typeof row['full_name'] !== 'string' || row['full_name'].length === 0) return 'unknown';
  // The api always sends fork as a boolean; a doc without it is malformed —
  // a check that could not complete, never a guessed absence.
  if (typeof row['fork'] !== 'boolean') return 'unknown';
  if (row['fork'] !== true) return 'absent';
  const parent = row['parent'];
  if (parent === null || typeof parent !== 'object' || Array.isArray(parent)) return 'unknown';
  const fullName = (parent as Record<string, unknown>)['full_name'];
  if (typeof fullName !== 'string' || fullName.length === 0) return 'unknown';
  return fullName.toLowerCase() === upstream.toLowerCase() ? 'present' : 'absent';
}

/** status's fork-remote verdict — whether the resolved phantom checkout
 *  has a git remote whose PUSH url points at a GitHub fork of the
 *  canonical repository, the local half of the artifact `ghFork` proves
 *  tracker-side: `gh repo fork` creates github.com/<login>/phantom, and
 *  the documented `git remote add fork https://github.com/<you>/phantom.git`
 *  is what makes `git push fork <branch>` — and the `gh pr create` that
 *  follows it — have somewhere to go. Every other status probe can pass
 *  on a checkout that never ran the remote step: ghAuth, ghFork, git,
 *  gitRepo, gitIdentity, the checkout verdict and its deps all verify
 *  tools, trees and the tracker-side fork, not the local remote the push
 *  command names — so a contributor inside an upstream-only clone reads
 *  all-green and still dies at `git push fork` with "'fork' does not
 *  appear to be a git repository". 'ok' means at least one configured
 *  remote's push url has the fork shape — github.com/<owner>/<repo>
 *  with <repo> the canonical repository's name and <owner> not the
 *  upstream owner, https, ssh:// or scp-like spellings alike, matched
 *  case-insensitively since GitHub names are — whichever remote name it
 *  carries (`fork` per the doc, or `origin` when the contributor cloned
 *  their fork directly); 'missing' means the read completed and no
 *  push url has that shape — upstream-only remotes, unrelated remotes
 *  and a remote-less checkout all land here, and the fix is the doc's
 *  `git remote add fork` (or a push url on an existing remote); 'unknown'
 *  means the check itself could not complete — no resolvable git, a
 *  spawn failure, a nonzero `git remote -v`, or output a line of which
 *  does not parse — never a verdict either way. Reported only beside a
 *  present checkout whose gitRepo verdict reads 'ok': every other state
 *  has no repository git will operate in, so the field stays absent
 *  rather than claiming a check that never ran. The check is url-shape
 *  evidence, not access proof — push permission is what the push itself
 *  verifies — and a fork renamed on GitHub (its repo basename no longer
 *  the canonical name) does not match the shape, an honest 'missing'
 *  the `git remote -v` read resolves. Remote names and urls never leave
 *  the probe: only the verdict is reported. */
export type ContributorForkRemoteVerdict = 'ok' | 'missing' | 'unknown';

/** The github.com/<owner>/<repo> segments a git remote url addresses —
 *  https, ssh://, git:// and scp-like spellings alike — or null when the
 *  url does not parse to exactly that shape: local paths, other hosts,
 *  deeper paths and missing segments are simply not GitHub repo urls,
 *  never an error. Host and path comparisons are the caller's — GitHub
 *  names are case-insensitive — so the segments return verbatim. */
function githubRepoUrlParts(url: string): { owner: string; repo: string } | null {
  const trimmed = url.trim();
  if (trimmed.length === 0) return null;
  let host: string | null = null;
  let path: string | null = null;
  const scheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.exec(trimmed);
  if (scheme !== null) {
    try {
      const parsed = new URL(trimmed);
      host = parsed.hostname;
      path = parsed.pathname;
    } catch { return null; }
  } else {
    // scp-like `[user@]host:path` — the host segment cannot contain '/'
    // (a leading '/' or a second ':' before it means a local path, not a
    // remote), and the path is everything after the first ':'.
    const scp = /^(?:[^\s/@:]+@)?([^\s/@:]+):([^\s].*)$/.exec(trimmed);
    if (scp === null) return null;
    host = scp[1]!;
    path = `/${scp[2]}`;
  }
  if (host === null || path === null || host.toLowerCase() !== 'github.com') return null;
  const segments = path.replace(/\/+$/, '').replace(/\.git$/i, '').split('/').filter(s => s.length > 0);
  if (segments.length !== 2) return null;
  return { owner: segments[0]!, repo: segments[1]! };
}

/** True when `url` addresses github.com/<owner>/<repo> where <repo> is
 *  the canonical repository's name and <owner> is not the upstream
 *  owner — the push-target shape a fork remote carries, in every git
 *  url spelling: `https?://`, `git://`, `ssh://` (with or without
 *  user@/port) and scp-like `[user@]host:path`. Host and path compare
 *  case-insensitively (GitHub names are); the repo segment must be
 *  exactly the canonical name after an optional `.git` suffix and
 *  trailing slashes, so `phantom-fork` or `phantom-old` — renamed or
 *  sibling repositories — do not match, and a deeper path is not a
 *  repository root. Anything that does not parse to that shape —
 *  local paths, other hosts, missing segments — is simply not a fork
 *  remote, never an error. */
function isForkRemoteUrl(url: string, owner: string, repo: string): boolean {
  const parts = githubRepoUrlParts(url);
  return parts !== null
    && parts.repo.toLowerCase() === repo.toLowerCase()
    && parts.owner.toLowerCase() !== owner.toLowerCase();
}

/** True when `url` addresses github.com/<owner>/<repo> where BOTH
 *  segments are the canonical repository's — the fetch-target shape the
 *  documented `origin` remote carries (`git clone
 *  https://github.com/ashlrai/phantom.git`), in every spelling
 *  githubRepoUrlParts accepts, matched case-insensitively since GitHub
 *  names are. The exact-name match is what separates upstream from a
 *  fork: a fork's owner differs, a renamed or sibling repository's repo
 *  segment differs, and either way the url is not the canonical remote. */
function isUpstreamRemoteUrl(url: string, owner: string, repo: string): boolean {
  const parts = githubRepoUrlParts(url);
  return parts !== null
    && parts.repo.toLowerCase() === repo.toLowerCase()
    && parts.owner.toLowerCase() === owner.toLowerCase();
}

/** One parsed `git remote -v` line: `<name>\t<url> (<fetch|push>)` plus
 *  git's optional promisor-filter annotation — a single ` [<filter>]`
 *  suffix a partial clone (`git clone --filter=…`, the sparse-checkout
 *  sample path) appends to its fetch lines. Without the group the
 *  annotated line reads unparseable and every remote verdict degrades
 *  to 'unknown' on exactly the clone shape the docs recommend. Returns
 *  null on any other shape — a second bracketed suffix or
 *  non-bracketed trailing text git never emits — so genuinely malformed
 *  output still earns 'unknown', never a guessed verdict. */
function remoteVEntry(line: string): { name: string; url: string; kind: 'fetch' | 'push' } | null {
  const match = /^(.*?)\t(.*?) \((fetch|push)\)(?: \[[^\]\r\n]*\])?\r?$/.exec(line);
  return match === null ? null : { name: match[1]!, url: match[2]!, kind: match[3] as 'fetch' | 'push' };
}

/** Project `git remote -v` output to status's fork-remote verdict.
 *  Pure — the CLI's probe supplies the stdout of a completed
 *  `git -C <root> remote -v`. Only `(push)` lines count: the push url —
 *  `remote.<name>.pushurl` when configured, else the fetch url — is what
 *  `git push <remote>` actually targets, so a fetch-only fork behind an
 *  upstream push url does not satisfy the check. Output with no remotes
 *  is the positive 'missing' (git ran and listed nothing); a fork-shaped
 *  push url proves 'ok' the moment it parses — later lines cannot
 *  un-prove a remote that was found — but a non-blank line that fails to
 *  parse as a `git remote -v` line before one does means the remote
 *  set cannot be fully accounted, honestly 'unknown' rather than a
 *  guessed 'missing'. The canonical owner/repo come from
 *  CONTRIBUTOR_REPO so a repo rename follows the constant. */
export function contributorForkRemote(remoteV: string): ContributorForkRemoteVerdict {
  const [upstreamOwner, upstreamRepo] = CONTRIBUTOR_REPO.split('/');
  if (upstreamOwner === undefined || upstreamRepo === undefined) return 'unknown';
  for (const line of remoteV.split('\n')) {
    if (line.trim().length === 0) continue;
    const entry = remoteVEntry(line);
    if (entry === null) return 'unknown';
    if (entry.kind !== 'push') continue;
    if (isForkRemoteUrl(entry.url, upstreamOwner, upstreamRepo)) return 'ok';
  }
  // Every line parsed and none named a fork push target — upstream-only
  // remotes, unrelated remotes, fetch-only output and a remote-less
  // checkout (no lines at all) are all the positive 'missing': git
  // completed the read and there is no push target.
  return 'missing';
}

/** The first fork-shaped PUSH url `git remote -v` output carries — the
 *  remote `git push <name>` would target for the fork contributorForkRemote
 *  proved exists — or null when the listing has none or a non-blank line
 *  fails to parse (the remote set cannot be fully accounted, so no url is
 *  claimed). Same parse rule contributorForkRemote applies: only `(push)`
 *  lines count, since `remote.<name>.pushurl` when set else the fetch url
 *  is what the push actually uses. The caller re-reads the listing only
 *  after contributorForkRemote already answered 'ok', so a null here means
 *  the remote set changed mid-status or the read did not complete — never
 *  a guessed url. Remote names stay behind: only the url leaves, and only
 *  its transport is ever classified from it. */
export function contributorForkPushUrl(remoteV: string): string | null {
  const [upstreamOwner, upstreamRepo] = CONTRIBUTOR_REPO.split('/');
  if (upstreamOwner === undefined || upstreamRepo === undefined) return null;
  for (const line of remoteV.split('\n')) {
    if (line.trim().length === 0) continue;
    const entry = remoteVEntry(line);
    if (entry === null) return null;
    if (entry.kind !== 'push') continue;
    if (isForkRemoteUrl(entry.url, upstreamOwner, upstreamRepo)) return entry.url;
  }
  return null;
}

/** status's upstream-remote verdict — whether the resolved phantom
 *  checkout's `origin` remote FETCHES the canonical repository, the
 *  fetch half of the remote pair forkRemote's push half complements:
 *  the documented layout (`git clone https://github.com/ashlrai/phantom.git`
 *  as `origin`, the fork as a second remote) exists because
 *  `node scripts/verify-changed.mjs` diffs against `origin/master` — a
 *  ref only the remote NAMED `origin` writes — and every `git fetch`/
 *  `git pull`/`git rebase origin/master` sync reads the same remote, so
 *  `origin` must be ashlrai/phantom, not the fork. The trap this verdict
 *  names is real: GitHub's fork flow clones the fork as `origin`, and
 *  the sibling repositories' contribution guides teach exactly that
 *  layout (fork as `origin`, canonical as `upstream`) — a contributor
 *  carrying it over passes forkRemote (`origin`'s push url IS the fork
 *  shape), pushAuth and every tool check, yet `git fetch upstream`
 *  answers a remote `verify-changed.mjs` never reads and `origin/master`
 *  stays the fork's stale master. 'ok' means a parsed `(fetch)` line
 *  names `origin` with a url isUpstreamRemoteUrl proves canonical;
 *  'missing' means the read completed and no origin fetch line carried
 *  that shape — a fork-first clone, the sibling layout's fork `origin`
 *  (its canonical remote under another name still leaves `origin/master`
 *  the fork's), an unrelated or absent `origin`, and a remote-less
 *  checkout all land here; 'unknown' means the check itself could not
 *  complete — a non-blank line that fails to parse as a `git remote -v`
 *  line before a canonical origin fetch line proved 'ok', since the
 *  remote set cannot be fully accounted — never a verdict either way.
 *  Only `(fetch)` lines count: `remote.origin.url` is what `git fetch
 *  origin` reads, while a `(push)` line may carry a `pushurl` override
 *  pointing elsewhere — the set-url --push layout (fetch upstream,
 *  push fork through `origin`) reads 'ok' here exactly as it should.
 *  Url-shape evidence, not access proof: insteadOf
 *  rewrites and a renamed-on-GitHub canonical repo degrade honestly, and
 *  remote names and urls never leave the probe — only the verdict is
 *  reported. */
export type ContributorUpstreamRemoteVerdict = 'ok' | 'missing' | 'unknown';

/** Project `git remote -v` output to status's upstream-remote verdict.
 *  Pure — the CLI's probe supplies the stdout of a completed
 *  `git -C <root> remote -v`. Only `(fetch)` lines for the remote named
 *  exactly `origin` count: `git fetch origin`, `git pull` on an
 *  origin-tracking branch and `verify-changed.mjs`'s `origin/master`
 *  all read that one remote's fetch url, so a canonical url under any
 *  other remote name — the sibling repos' `upstream` layout — does not
 *  satisfy the check. A canonical origin fetch url proves 'ok' the
 *  moment it parses — later lines cannot un-prove it — while a
 *  non-blank line that fails to parse as a `git remote -v` line first
 *  means the remote set cannot be fully accounted, honestly 'unknown'
 *  rather than a guessed 'missing'.
 *  Every line parsed and none naming a canonical origin fetch target —
 *  fork-shaped or unrelated origin urls, canonical urls under other
 *  remote names, fetch-only or push-only output and a remote-less
 *  checkout (no lines at all) — is the positive 'missing': git
 *  completed the read and `origin` does not fetch upstream. The
 *  canonical owner/repo come from CONTRIBUTOR_REPO so a repo rename
 *  follows the constant. */
export function contributorUpstreamRemote(remoteV: string): ContributorUpstreamRemoteVerdict {
  const [upstreamOwner, upstreamRepo] = CONTRIBUTOR_REPO.split('/');
  if (upstreamOwner === undefined || upstreamRepo === undefined) return 'unknown';
  for (const line of remoteV.split('\n')) {
    if (line.trim().length === 0) continue;
    const entry = remoteVEntry(line);
    if (entry === null) return 'unknown';
    if (entry.name !== 'origin' || entry.kind !== 'fetch') continue;
    if (isUpstreamRemoteUrl(entry.url, upstreamOwner, upstreamRepo)) return 'ok';
  }
  // Every line parsed and none proved a canonical origin fetch target —
  // the remote-less checkout's empty output lands here too: git
  // completed the read and there is no upstream fetch remote.
  return 'missing';
}

/** status's origin-sync verdict — whether the checkout's local
 *  `refs/remotes/origin/master` tracking ref matches the master head the
 *  `origin` remote currently serves. Every remote verdict upstreamRemote,
 *  forkRemote and pushAuth report is config or access evidence, and all
 *  of them can pass on a clone nobody has fetched since it was made —
 *  `node scripts/verify-changed.mjs` then anchors its merge-base diff,
 *  its authority-drift "current master" rerun and its
 *  `git archive origin/master` materialization on whatever `origin/master`
 *  pointed at when the clone ran, and the doc's "rebase onto
 *  origin/master" advice rebases onto that same stale ref while every
 *  probe stays green. 'current' means the two shas match — the tracking
 *  ref is exactly what `git fetch origin` would write; 'stale' means the
 *  local ref is absent — a single-branch or topic-branch clone that
 *  never fetched master — or names a different commit than the remote
 *  head, so `git fetch origin` is the fix; 'unknown' means the remote
 *  head could not be read — the ls-remote did not complete or the remote
 *  advertised no `refs/heads/master` — never a verdict either way. The
 *  comparison is sha equality only: a behind-count needs objects a
 *  status read does not fetch, and an ahead-of-remote local ref (a
 *  manually moved tracking ref) reads 'stale' too since `git fetch
 *  origin` rewrites it either way. Reported only beside a present
 *  checkout whose gitRepo verdict read 'ok': every other state has no
 *  repository the reads can run in, so the field stays absent. */
export type ContributorOriginSyncVerdict = 'current' | 'stale' | 'unknown';

/** Project the two sha reads to status's origin-sync verdict. `local` is
 *  the checkout's `refs/remotes/origin/master` sha — null when the ref is
 *  absent (a clone that never fetched master) — and `remote` is the
 *  master head `git ls-remote origin refs/heads/master` advertised —
 *  null when the remote answered without that ref or the read did not
 *  complete. Only sha equality proves 'current': a proven mismatch or
 *  an absent local ref is 'stale', and a remote head that cannot be
 *  vouched for is 'unknown', never a guessed sync state. Pure — the
 *  CLI's probe supplies both shas. */
export function contributorOriginSync(local: string | null, remote: string | null): ContributorOriginSyncVerdict {
  if (remote === null) return 'unknown';
  if (local === null) return 'stale';
  return local === remote ? 'current' : 'stale';
}

/** The transport a fork push url speaks, for the push-auth probe's choice
 *  of check: 'https' covers `https?://` spellings (the documented
 *  `git remote add fork https://github.com/<you>/phantom.git` path, whose
 *  credential is what `git credential fill` answers for github.com), 'ssh'
 *  covers `ssh://` and the scp-like `[user@]host:path` spelling (the
 *  deploy-key path `ssh -T git@github.com` proves), and 'other' is every
 *  remaining scheme — `git://`, local paths, anything git accepts that
 *  neither check can vouch for. The input is already a fork-shaped
 *  github.com url (contributorForkPushUrl matched it), so a scp-like
 *  spelling is ssh by construction; an unparseable url is 'other', never
 *  a guessed transport. */
export type ContributorPushTransport = 'https' | 'ssh' | 'other';
export function contributorPushTransport(url: string): ContributorPushTransport {
  const trimmed = url.trim();
  if (/^https?:\/\//i.test(trimmed)) return 'https';
  if (/^ssh:\/\//i.test(trimmed)) return 'ssh';
  if (/^(?:[^\s/@:]+@)?[^\s/@:]+:[^\s]/.test(trimmed) && !trimmed.includes('://')) return 'ssh';
  return 'other';
}

/** status's push-auth verdict — whether git can authenticate a push to
 *  the checkout's fork remote, the last prerequisite `git push fork`
 *  checks that no other verdict reads: forkRemote proves a remote's push
 *  url has the github.com/<owner>/phantom fork shape — url evidence, not
 *  access proof — and every tool, sign-in and tracker-side check can pass
 *  on a machine whose git holds no credential for it, so the push still
 *  dies on "could not read Username" (https with no credential helper or
 *  stored login) or "Permission denied (publickey)" (ssh with no
 *  authorized key). 'ok' means the transport's own check answered: for an
 *  https remote, `git credential fill` — the same helper chain `git push`
 *  consults, run with terminal prompts disabled — returned a non-empty
 *  password for github.com; for an ssh remote, a bounded BatchMode
 *  `ssh -T git@github.com` reported a successful authentication. 'missing'
 *  means the check completed and proved no credential: https answered
 *  with no stored password, ssh answered Permission denied. 'unknown'
 *  means the check could not complete — no fork push url on the re-read,
 *  an unparseable remote listing, a spawn failure, a killed or timed-out
 *  probe, a transport neither check covers, or an ssh answer that is
 *  neither authenticated nor denied (an unreachable host is a network
 *  verdict, not an auth one) — never a verdict either way. Reported only
 *  beside forkRemote 'ok': every other state has no fork push target to
 *  authenticate, so the field stays absent rather than claiming a check
 *  that never ran. Credential values never leave the probe: only the
 *  verdict is reported. */
export type ContributorPushAuthVerdict = 'ok' | 'missing' | 'unknown';

/** status's runtime verdict — the Node.js floor every contribution path
 *  shares: the engines floor package.json declares (which `npm ci` warns on
 *  and the test suites assume) and the same rule `phm node join` refuses
 *  below before enrolling. There is no probe to fail — `version` is the
 *  `process.version` spelling verbatim and `supported` is
 *  nodeRuntimeSupported's verdict, false for a prerelease or unparseable
 *  spelling rather than a guessed ready — so the field is always present on
 *  status and never an 'unknown'. */
export interface ContributorRuntime {
  version: string;
  supported: boolean;
}

/** Project a `process.version`-style spelling to status's runtime verdict.
 *  Pure — the CLI supplies the running runtime's spelling. */
export function contributorRuntime(version: string): ContributorRuntime {
  return { version, supported: nodeRuntimeSupported(version) };
}

/** status's phm-version verdict — the running build's own version against
 *  the phantom checkout's declared package.json version, the freshness read
 *  every other status verdict cannot give: an outside contributor installs
 *  `@ashlr/phantom` once, while the docs and commands they read track master,
 *  so a stale global install can pass every probe here (git, gh, sign-ins,
 *  runtime, checkout, deps) and still dead-end on a command this build does
 *  not have — `phm fleet supply --contributor` itself postdates early
 *  installs. `running` is the build's own version verbatim (null when it
 *  cannot name itself — the SEA shim's ASHLR_VERSION or an unresolvable
 *  package.json both degrade there), `checkout` is the resolved checkout's
 *  declared version (null outside a checkout, on an unreadable or
 *  versionless package.json, or when the checkout probe itself could not
 *  report), and `drift` is the DriftStatus verdict `phm node self-update`
 *  already speaks: 'unreported' when this build names no version, 'unknown'
 *  when no comparable checkout target exists or either spelling fails the
 *  release pattern — never a fabricated 'current' — and 'behind'/'ahead'/
 *  'current' from compareReleaseVersions otherwise. `published` and
 *  `publishedDrift` are the fallback comparison for exactly the case
 *  `drift` cannot measure: no checkout version exists to compare against
 *  (outside a checkout, an absent or unreadable package.json, or a checkout
 *  probe that could not report). `published` is then the latest
 *  @ashlr/phantom release the registry read resolved (null when it could
 *  not — unknown stays unknown) and `publishedDrift` this build's
 *  DriftStatus against it, the same vocabulary `drift` speaks. Both stay
 *  absent when a checkout target exists — the checkout comparison already
 *  answered the freshness question, so the registry read is never paid
 *  for a verdict that would add nothing. */
export interface ContributorPhm {
  running: string | null;
  checkout: string | null;
  drift: DriftStatus;
  published?: string | null;
  publishedDrift?: DriftStatus;
}

/** Project the version spellings to status's phm verdict. Pure — the
 *  CLI supplies the running build's version (localPhmVersion), the
 *  resolved checkout's declared version (null when there is none to
 *  compare) and, only when that checkout leg is null, the published
 *  release the registry probe resolved (undefined when the probe never
 *  ran, null when it could not resolve one). */
export function contributorPhm(running: string | null, checkout: string | null, published?: string | null): ContributorPhm {
  let drift: DriftStatus = 'unknown';
  if (running === null) drift = 'unreported';
  else if (checkout !== null) {
    const order = compareReleaseVersions(running, checkout);
    if (order !== null) drift = order < 0 ? 'behind' : order > 0 ? 'ahead' : 'current';
  }
  if (published === undefined) return { running, checkout, drift };
  let publishedDrift: DriftStatus = 'unknown';
  if (running === null) publishedDrift = 'unreported';
  else if (published !== null) {
    const order = compareReleaseVersions(running, published);
    if (order !== null) publishedDrift = order < 0 ? 'behind' : order > 0 ? 'ahead' : 'current';
  }
  return { running, checkout, drift, published, publishedDrift };
}

/** status's checkout dependency verdict — whether the resolved phantom
 *  checkout's dependencies are installed, the last prerequisite the
 *  documented flow needs before `npm test`, `npm run dev`, `npx tsx` and
 *  `node scripts/verify-changed.mjs` can run. 'installed' means a recognized
 *  install marker sits inside the checkout's node_modules — npm's
 *  `.package-lock.json`, pnpm's `.modules.yaml` or yarn's
 *  `.yarn-integrity`, the markers `npm ci` and `npm run install:worktree`
 *  leave — and the package manager's lockfile at the checkout root is not
 *  newer than that marker, 'missing' means no node_modules exists at the
 *  checkout root at all, so no install has completed there, 'stale' means
 *  an install marker exists but the lockfile's mtime postdates it — a
 *  `git pull` or rebase onto origin/master that moved package-lock.json or
 *  pnpm-lock.yaml past what node_modules holds, the state where every
 *  other probe stays green and `npm test` still dies on packages the
 *  lockfile moved past — and 'unknown' means node_modules exists but no
 *  recognized marker proves an install finished — a partial or foreign
 *  install the check cannot vouch for, never a guessed verdict. The
 *  freshness half rides only a proven install: a lockfile that is absent
 *  or unreadable cannot prove staleness, so it degrades to 'installed',
 *  never a guessed 'stale'. Reported only alongside
 *  `checkout.present:true`: with no checkout there is nothing to install
 *  into, so the field stays absent rather than claiming a verdict about a
 *  tree that is not there. */
export type ContributorDepsVerdict = 'installed' | 'stale' | 'missing' | 'unknown';

/** status's phantom-checkout verdict — whether the directory the command ran
 *  from sits inside a phantom clone, the tree every "works today" code path
 *  needs: the documented fork pull-request flow branches and pushes inside
 *  it, and `phm fleet supply --contributor`'s checkout-local sources
 *  (ROADMAP.md, TODO comments) resolve only under it — the same
 *  `phantomCheckoutRoot(process.cwd())` anchor the supply command uses, so
 *  the verdict answers "would supply's local sources read from here" exactly.
 *  `present` is the walk's positive answer and `root` names the checkout it
 *  resolved (an absolute path on this machine — the same local-path
 *  disclosure `phm node lanes`' configPath carries); `present:false` means
 *  the ancestor walk reached the filesystem root without finding a
 *  package.json naming @ashlr/phantom — no checkout here, clone first —
 *  and `root` stays null. The verdict is a property of where the command
 *  ran, not of the machine: the same box reads present inside the clone and
 *  absent from the home directory, which is exactly the split the fix
 *  clause names. `deps` rides only a present verdict — the checkout's
 *  dependency-install state and freshness, the prerequisite every mutating
 *  step after the clone shares; absent means the producing probe never
 *  computed it (an injected seam or a caller that only asked location),
 *  never a guessed "not installed". `foundElsewhere` rides only an absent
 *  verdict: when the ancestor walk finds no checkout but the probe located
 *  a phantom clone at a conventional path — a `phantom` directory under
 *  the home folder's usual project parents, or beside the directory status
 *  ran from — this names the first match the probe ranks: a git-bearing
 *  clone is preferred over a bare source tree (a tarball extraction or
 *  copied directory carries the manifest but no `.git`, so every step the
 *  `cd` fix exists to shortcut dead-ends there), and matches sort by
 *  canonical path within each tier, so the fix is `cd` into the clone
 *  that already exists rather than a second `git clone`. Absent means the
 *  probe found none (or never ran), never a guessed path. */
export interface ContributorCheckout {
  present: boolean;
  root: string | null;
  deps?: ContributorDepsVerdict;
  foundElsewhere?: string;
}

/** Project the checkout-root probe's answer to status's checkout verdict.
 *  Pure — the CLI supplies the resolved root (or null when the ancestor
 *  walk found no phantom checkout), and, when it also measured the
 *  checkout's dependency state, that verdict, and, when the elsewhere
 *  probe located a conventional-location clone on an absent verdict, that
 *  path. A probe that cannot run at all reports the field's unknown state
 *  — null on the wire — rather than guessing either verdict; a root with
 *  no deps verdict emits the location fields alone, and each optional
 *  field rides only the verdict leg it describes. */
export function contributorCheckout(root: string | null, deps?: ContributorDepsVerdict, foundElsewhere?: string): ContributorCheckout {
  return {
    present: root !== null,
    root,
    ...(root !== null && deps !== undefined ? { deps } : {}),
    ...(root === null && typeof foundElsewhere === 'string' && foundElsewhere.length > 0 ? { foundElsewhere } : {}),
  };
}

/** status's checkout repo-access verdict — whether git can actually run
 *  repository commands inside the resolved phantom checkout, the layer
 *  `git --version`, the author-identity reads and every remote/layout
 *  check sit above: clone, branch, commit and push all need a repository
 *  git will operate in, and "detected dubious ownership" — the refusal
 *  container and multi-user filesystems raise for a checkout owned by
 *  another uid — kills every one of those commands while every other
 *  probe stays green. 'ok' means `git -C <root> rev-parse
 *  --is-inside-work-tree` completed; 'unsafe' means git refused on
 *  ownership — the `safe.directory` fix applies; 'no-repo' means the
 *  checkout tree carries no .git at all — a tarball or copied directory,
 *  not a clone git can work in; 'blocked' means git completed the check
 *  and refused for another repository reason the report cannot name;
 *  'unknown' means the check itself could not complete — spawn failure,
 *  timeout, no resolvable git — never a verdict either way. Reported
 *  only alongside a present checkout with a resolved root: with no
 *  checkout there is no repository to probe, so the field stays absent
 *  rather than claiming a verdict about a tree that is not there. */
export type ContributorGitRepoVerdict = 'ok' | 'unsafe' | 'no-repo' | 'blocked' | 'unknown';

/** status's checkout source-tree verdict — whether the resolved phantom
 *  checkout's working tree carries the directories and root files the
 *  documented commands run from, the layer `checkout.deps` sits above: a
 *  present checkout with dependencies installed still dead-ends at `npm
 *  ci`, `npm run dev`, `npx tsx src/cli/index.ts`, `npm test`, doc-facts'
 *  src/ scan and `node scripts/verify-changed.mjs` when the tree itself is
 *  partial. A sparse clone is the realistic cause — `git clone --sparse` /
 *  `git sparse-checkout set` materialize only the paths the patterns name,
 *  the pattern examples/first-verified-change's README teaches for the
 *  sample, so a contributor who follows that lead and then works in the
 *  same clone — or who sparse-clones the full repo to save bandwidth —
 *  gets every tool probe green, a deps verdict that prescribes `npm ci`,
 *  and a nextStep that still cannot run a single documented command:
 *  `npm ci` installs node_modules but cannot produce the src/, test/,
 *  scripts/, docs/, site/ and queue/ directories the commands actually
 *  execute, and non-cone sparse patterns or partial copies can drop a
 *  required root file — package.json, package-lock.json, the pnpm
 *  lockfile and workspace manifest, tsconfig.json,
 *  the vitest configs (backend and web lanes) and vite web-build config,
 *  eslint.config.js or .mcp.json — while keeping
 *  every directory, dead-ending `npm ci`, `npm test`, `npm run test:web`,
 *  `npm run build:web` or verify-changed's typecheck/lint/doc-facts/web
 *  legs just the same. 'complete' means the
 *  required entries are all present; 'sparse' means one is absent AND
 *  `git sparse-checkout list` proves sparse-checkout is active — the fix
 *  is `git sparse-checkout disable` inside the checkout, which
 *  materializes the full tree; 'partial' means one is absent and
 *  sparse-checkout is not proven — a tarball or copied directory, deleted
 *  files, or a git too old to answer `sparse-checkout list` — where the
 *  fix is re-clone or restore the tree; 'unknown' means the presence
 *  check itself could not complete — never a verdict either way.
 *  Reported only alongside a present checkout whose gitRepo verdict read
 *  'ok' — every other state has no repository git will operate in, so
 *  the field stays absent rather than claiming a verdict about a tree it
 *  cannot read. */
export type ContributorTreeVerdict = 'complete' | 'sparse' | 'partial' | 'unknown';

/** status's npm-registry verdict — whether the machine's configured npm
 *  registry answers `npm ping`, the route `npm ci`, `npm install -g` and
 *  every `npx`/`npm exec` fetch share. Every other status probe is local —
 *  binary presence, config reads, file stats — and the one network read
 *  that does exist, ghFork's `gh api` pair, runs only on a working gh
 *  sign-in and hits api.github.com, a host a contributor can do without:
 *  `npm ci` is the documented flow's first step that talks to the npm
 *  registry, and a machine behind a captive portal, a DNS failure, a
 *  proxy that refuses the registry or an SSL-inspection middlebox passes
 *  every tool check and still dies there —
 *  or at `npm install -g @ashlr/phantom`, the install path a contributor
 *  with no clone takes first. 'ok' means `npm ping` completed against the
 *  registry npm's own config resolves — project and user `.npmrc`,
 *  `npm_config_registry` and friends apply exactly as `npm ci`'s would, so
 *  a registry mirror reads the same verdict the install would get;
 *  'unreachable' means npm ran the ping to a completed network- or
 *  TLS-class failure — the errno codes (ENOTFOUND, ECONNREFUSED,
 *  ETIMEDOUT, the certificate-verification family) `npm ci` fails on
 *  identically; 'unknown' means the check could not complete a verdict —
 *  no npm binary resolved, a spawn failure or killed/timed-out probe, an
 *  HTTP-status answer (the registry or a middlebox responded, so the
 *  route is unproven either way — a 404 on `/-/ping` says nothing about
 *  whether packument and tarball fetches work), or an unparseable reply —
 *  never a verdict either way. The registry URL itself never leaves the
 *  probe: only the verdict is reported, so an internal mirror's hostname
 *  stays off the report. */
export type ContributorNpmRegistryVerdict = 'ok' | 'unreachable' | 'unknown';

/** status's api.github.com verdict — whether the machine's route to
 *  api.github.com answers an unauthenticated HTTPS request, the host
 *  `phm fleet supply --contributor`'s anonymous issue/PR reads and every
 *  `gh api` call — ghAuth's own sign-in verification, ghFork's fork
 *  read, `gh pr create` — share. the githubGit verdict's github.com
 *  route (clone, fetch, push) and the npm-registry verdict cover
 *  different hosts a network can route independently (github.com:443
 *  for git smart-HTTP and the web flow, the configured registry for npm
 *  fetches), and ghFork's
 *  api.github.com read runs only behind a working gh sign-in — a
 *  contributor without gh, or a signed-in gh whose api read failed into
 *  'unknown', has no
 *  other verdict naming this host even though the supply scan needs it
 *  regardless of gh. 'ok' means the probe's GET /rate_limit came back
 *  carrying GitHub's X-GitHub-Request-Id — the edge's own stamp, so a
 *  captive portal or SSL-inspection block page that answers HTTPS
 *  without it never reads as GitHub; any HTTP status counts, since a
 *  403 rate-limit or 404 still proves the route the real reads share
 *  works. 'unreachable' means the fetch failed on a completed
 *  network- or TLS-class error — the errno family (ENOTFOUND,
 *  ECONNREFUSED, ETIMEDOUT, the certificate-verification set an
 *  SSL-inspection middlebox trips, undici's connect-timeout spelling)
 *  the supply scan's fetch and `gh api` die on identically.
 *  'unknown' means the check could not complete a verdict — the
 *  probe's own timeout fired, a response arrived without the
 *  X-GitHub-Request-Id stamp (something answered, but not provably
 *  GitHub — the route unproven either way, the same verdict an
 *  HTTP-status answer earns npmRegistry), a fetch failure outside the
 *  errno family, or a throwing probe — never a verdict either way. No
 *  credential leaves the probe: the request is unauthenticated and only
 *  the verdict is reported. */
export type ContributorGithubApiVerdict = 'ok' | 'unreachable' | 'unknown';

/** status's github.com git-route verdict — whether the machine's route to
 *  github.com answers git's smart-HTTP protocol for the canonical
 *  repository, the host `git clone https://github.com/ashlrai/phantom.git`,
 *  every `git fetch`/`git pull` on the upstream remote and an https
 *  `git push` all share — github.com:443, a different host api.github.com's
 *  verdict does not cover (a network can route the two independently:
 *  proxies and DNS filters routinely allow one and refuse the other). The
 *  documented flow's first mutating step is the clone itself, and every
 *  other verdict can pass without it: git proves the binary runs,
 *  gitRepo proves a repository exists to work in, forkRemote and pushAuth
 *  prove a push target and credential — none of them proves the host the
 *  clone and the fetch/push round-trips reach is reachable at all, so a
 *  machine behind a portal, DNS failure, proxy refusal or
 *  SSL-inspection middlebox passes every tool check and still dies at
 *  `git clone` (or at `git push`/`git fetch` inside an existing clone).
 *  'ok' means an unauthenticated `GET
 *  <repo>.git/info/refs?service=git-upload-pack` — the exact front-door
 *  request every https clone, fetch and pull issues first — returned the
 *  smart-HTTP service advertisement: a 2xx whose body opens with the
 *  protocol-mandated `# service=git-upload-pack` pkt-line, the payload
 *  git itself parses, so a captive portal or block page that completes
 *  HTTPS with HTML never reads as GitHub (the same stamp-check role
 *  X-GitHub-Request-Id plays for api.github.com). 'unreachable' means
 *  the fetch failed on a completed network- or TLS-class error — the
 *  errno family (ENOTFOUND, ECONNREFUSED, ETIMEDOUT, the
 *  certificate-verification set an SSL-inspection middlebox trips,
 *  undici's connect-timeout spelling) `git clone` dies on identically.
 *  'unknown' means the check could not complete a verdict — the probe's
 *  own timeout fired, a non-2xx answer or a body without the
 *  advertisement (something answered, but not provably the git
 *  endpoint — the route unproven either way, the same verdict an
 *  HTTP-status answer earns npmRegistry), a fetch failure outside the
 *  errno family, or a throwing probe — never a verdict either way. The
 *  verdict covers the documented https route only: an ssh remote speaks
 *  github.com:22, a different route this check does not measure (the
 *  pushAuth ssh half's bounded `ssh -T git@github.com` is the ssh-side
 *  read). No credential leaves the probe: the request is
 *  unauthenticated, only the advertisement head is read — the ref
 *  listing cancels after the service line, so a metered link never
 *  pays the full advertisement — and only the verdict is reported. */
export type ContributorGithubGitVerdict = 'ok' | 'unreachable' | 'unknown';

/** The free-space floor every contribution path shares: the same 20 GB
 *  bound the node pool's capacity admission holds jobs under
 *  (drive/nodes/capacity.ts's `disk-pressure` check and nodes-doctor's
 *  DOCTOR_MIN_DISK_GB) — below it `npm ci`, clones and test runs risk
 *  ENOSPC, and a joined node would read `disk-pressure` on its next
 *  capacity sample regardless of what status's other probes report. */
export const CONTRIBUTOR_MIN_FREE_DISK_BYTES = 20_000_000_000;

/** status's disk verdict — free space on the filesystem holding this
 *  machine's home directory, where the clone, node_modules, npm's cache
 *  and test artifacts land (the same statfs-of-home reader `phm node
 *  capacity` and `phm nodes doctor` pay). Every other probe can pass on a
 *  machine whose disk is nearly full — git, gh, sign-ins, runtime, the
 *  checkout and its deps all verify tools and trees, not the room the
 *  first `npm ci` or clone needs — so the readiness read names the space
 *  before a mutating step hits ENOSPC. `freeBytes` is the measurement
 *  verbatim, null when the read could not run (unknown stays unknown,
 *  never 0); `verdict` is 'ok' at or above CONTRIBUTOR_MIN_FREE_DISK_BYTES,
 *  'low' below it, 'unknown' when unmeasured — an unreadable, negative or
 *  non-finite reading degrades to unknown rather than echoing a number
 *  that is not a measurement. */
export interface ContributorDisk {
  freeBytes: number | null;
  verdict: 'ok' | 'low' | 'unknown';
}

/** Project a free-bytes measurement to status's disk verdict. Pure — the
 *  CLI supplies the statfs reading (or null when it could not run). */
export function contributorDisk(freeBytes: number | null): ContributorDisk {
  if (freeBytes === null || !Number.isFinite(freeBytes) || freeBytes < 0) {
    return { freeBytes: null, verdict: 'unknown' };
  }
  return { freeBytes, verdict: freeBytes < CONTRIBUTOR_MIN_FREE_DISK_BYTES ? 'low' : 'ok' };
}

/** status's memory verdict — the platform memory-headroom reading projected
 *  through the node pool's own admission floor. Every other probe can pass
 *  on a machine whose RAM is exhausted — git, gh, sign-ins, runtime, the
 *  checkout and its deps all verify tools and trees, not headroom — so an
 *  all-green status on a thrashing machine still dead-ends at `npm ci`, a
 *  test run or verify-changed.mjs with slow or killed processes, and a
 *  joined node would hold 'memory-pressure' on its next capacity sample
 *  under the same floor anyway. The floor is not invented here:
 *  assessHostHeadroom is the exact check capacity.ts's assessNodeCapacity
 *  pays before advertising slots — pressureLevel 1 (normal) admits, 2
 *  (warning) and 4 (critical) hold, and a reading the platform cannot
 *  supply or that fails validation is 'unmeasured', never wrongly ready.
 *  `freePercent` is the allocatable share of physical RAM the platform
 *  reports — the same figure `phm node capacity` publishes as
 *  `mem_free.free_percent`: macOS `memory_pressure`'s free percentage
 *  (which counts reclaimable pages), Linux MemAvailable, Windows
 *  AvailableMBytes — each the honest "available to new work" figure its
 *  OS defines. It is deliberately NOT the admission headroom reading's own
 *  `freePercent`, which on macOS counts only unallocated+speculative pages
 *  and reads near zero on a healthy Mac; the CLI's allocatable headroom
 *  probe re-sources it before this projection runs. `pressureLevel` is the
 *  held level verbatim; both are null when the
 *  measurement could not run — unknown stays unknown, never a guessed
 *  verdict and never a fabricated percentage. */
export type ContributorMemoryVerdict = 'ok' | 'pressure' | 'unknown';
export interface ContributorMemory {
  freePercent: number | null;
  pressureLevel: 1 | 2 | 4 | null;
  verdict: ContributorMemoryVerdict;
}

/** Project a platform headroom reading to status's memory verdict. Pure —
 *  the CLI supplies the allocatable headroom reading (or null when the
 *  platform has no reader or the probe could not run); assessHostHeadroom
 *  applies the pool's own validation and admission floor so the verdict
 *  can never drift from what a joined node's capacity sample would hold. */
export function contributorMemory(reading: HostHeadroom | null): ContributorMemory {
  const decision = assessHostHeadroom(reading);
  if (decision.reading === null) return { freePercent: null, pressureLevel: null, verdict: 'unknown' };
  return { freePercent: decision.reading.freePercent, pressureLevel: decision.reading.pressureLevel,
    verdict: decision.allowed ? 'ok' : 'pressure' };
}

/** Per-verb answer while the broker is absent. `join` is the only mutating verb, so it is the only refusal. */
export function contributorVerbAnswer(verb: ContributorVerb): Record<string, unknown> {
  // `today` rides every verb answer, not only the plan command's own reply: a
  // --json caller that tries `status` or `leave` first gets the same
  // working-paths list `join`'s fix names in prose, without a second call to
  // `phm node contributor --json` to reach the plan's `today`. `repo` and
  // `repoUrl` ride them too: the paths are repo-relative, so the answer that
  // carries them names the tracker they resolve against. `workDiscovery` rides
  // them for the same reason: `today` names the contribution flow through doc
  // paths, but the command that lists the pickable work itself is a runnable
  // surface a verb-only caller would otherwise have to dig out of a doc. It
  // sources the plan's own field, so the bare plan and every verb answer can
  // never name different commands. `guide`/`guideUrl` ride them for the same
  // reason `node join`'s reply and `fleet supply --contributor` already carry
  // the pairing: `today` is the multi-path menu, but a --json consumer still
  // benefits from the one fetchable doc that walks the primary contribution
  // flow, named outright rather than left as `today[1]` to be discovered.
  // `readiness` rides them for the same reason `workDiscovery` does: `today`
  // and `guide` name the work and the flow, but the command that reports this
  // machine's contributor-readiness verdicts — the "is my machine ready" check
  // that runs today — is a runnable surface a verb-only caller would otherwise
  // have to discover by running `status`. It sources the plan's own field, so
  // the bare plan and every verb answer can never name different commands.
  // `nodeJoin` rides them for the same reason: `today` names the doc that
  // walks the join and `localNodes` (status/leave only) reports the nodes it
  // produced, but the command that offers this machine's compute today — the
  // one runnable enrollment step — was named only in status's text mode, so a
  // --json caller that tried `join` or `leave` first, or read `status`'s
  // empty `localNodes` list, still had to parse doc prose for it. It sources
  // the plan's own field, so the bare plan and every verb answer can never
  // name different commands.
  const { repo, repoUrl, today, workDiscovery, readiness, nodeJoin, guide, guideUrl } = contributorPlan();
  switch (verb) {
    case 'join':
      return { verb, registered: false, broker: 'not-deployed', repo, repoUrl, plan: CONTRIBUTOR_PLAN_COMMAND, workDiscovery, readiness, nodeJoin, guide, guideUrl, today };
    case 'status':
      return { verb, enrolled: false, broker: 'not-deployed', repo, repoUrl, plan: CONTRIBUTOR_PLAN_COMMAND, workDiscovery, readiness, nodeJoin, guide, guideUrl, today };
    case 'leave':
      return { verb, left: false, reason: 'no-contributor-session', broker: 'not-deployed', repo, repoUrl, plan: CONTRIBUTOR_PLAN_COMMAND, workDiscovery, readiness, nodeJoin, guide, guideUrl, today };
  }
}

/** The verdicts `phm node contributor status` reports, bundled for the
 *  next-step read. Every field is optional because status emits each only
 *  when its probe ran — an absent field is "not reported", never a verdict,
 *  so the next-step read treats it exactly like 'unknown': it cannot act on
 *  a check that did not run and never invents a blocker for it. */
export interface ContributorReadiness {
  runtime?: ContributorRuntime;
  git?: ContributorGitVerdict;
  /** The `git --version` release and its `git switch` floor verdict —
   *  emitted only beside a `git` 'ok' whose output parsed a release, so
   *  an absent field means "no git, or the version could not be read",
   *  never a verdict either way. Informational: `supportsSwitch:false`
   *  names the `git checkout -b` spelling the doc already gives, so it
   *  never blocks nextStep the way a missing prerequisite does. */
  gitVersion?: ContributorGitVersion;
  gitIdentity?: ContributorGitIdentityVerdict;
  /** The commit-signing verdict — emitted on every status like
   *  gitIdentity, since `commit.gpgsign` lives in the same effective
   *  config the identity read already walks: an absent field means the
   *  check never ran, never a verdict. */
  gitSigning?: ContributorGitSigningVerdict;
  npm?: ContributorNpmVerdict;
  /** status's pnpm verdict — reported on every status like npm: the
   *  package manager `npm run install:worktree` needs for the documented
   *  multi-worktree install, which `npm ci` never requires. Advisory like
   *  gitVersion — an absent field means the check never ran, and a
   *  'missing' verdict names a tool only the parallel-worktree path uses,
   *  so it never blocks nextStep the way a missing prerequisite does. */
  pnpm?: ContributorPnpmVerdict;
  /** status's pnpm-version read — emitted only beside a `pnpm` 'ok'
   *  whose `--version` output parsed a release, so an absent field
   *  means "no pnpm, or the version could not be read", never a verdict
   *  either way. Advisory like gitVersion: `supported:false` names the
   *  pinned-release fix `npm run install:worktree` would otherwise
   *  surface only at run time, so it never blocks nextStep. */
  pnpmVersion?: ContributorPnpmVersion;
  /** The gh verdict's four states: 'ok' signed in, 'missing' installed but no
   *  login, 'absent' no gh binary resolved, 'unknown' the check could not
   *  complete. Typed as the literal union so this pure module stays free of
   *  the probe import; it is exactly `GhAuthVerdict`. */
  ghAuth?: 'ok' | 'missing' | 'unknown' | 'absent';
  /** The gh credential's OAuth-scope verdict — emitted only when ghAuth
   *  reads 'ok', the same gate ghFork follows: every other gh verdict
   *  means gh cannot answer what its credential may do, so an absent
   *  field is "no working sign-in, or the check never ran", never a
   *  verdict. */
  ghScopes?: ContributorGhScopesVerdict;
  ghFork?: ContributorForkVerdict;
  /** The checkout's upstream-remote verdict — emitted only when the
   *  checkout resolved a present root AND gitRepo read 'ok', so an
   *  absent field means "no repository git will operate in, or the
   *  check never ran", never a verdict. */
  upstreamRemote?: ContributorUpstreamRemoteVerdict;
  /** The checkout's fork-remote verdict — emitted only when the checkout
   *  resolved a present root AND gitRepo read 'ok', so an absent field
   *  means "no repository git will operate in, or the check never ran",
   *  never a verdict. */
  forkRemote?: ContributorForkRemoteVerdict;
  /** The fork remote's push-auth verdict — emitted only when forkRemote
   *  read 'ok' (a fork push target exists to authenticate), so an absent
   *  field means "no fork push target, or the check never ran", never a
   *  verdict. */
  pushAuth?: ContributorPushAuthVerdict;
  /** The origin tracking-ref freshness verdict — emitted only when the
   *  checkout resolved a present root AND gitRepo read 'ok', so an absent
   *  field means "no repository git will operate in, or the check never
   *  ran", never a verdict. */
  originSync?: ContributorOriginSyncVerdict;
  checkout?: ContributorCheckout | null;
  /** The checkout repo-access verdict — emitted only when the checkout
   *  resolved a present root, so an absent field means "no checkout to
   *  check", never a verdict. */
  gitRepo?: ContributorGitRepoVerdict;
  /** The checkout source-tree verdict — emitted only when the checkout
   *  resolved a present root AND gitRepo read 'ok', the same gate the
   *  remote probes follow: every other state has no repository git will
   *  operate in, so an absent field means "no working checkout, or the
   *  check never ran", never a verdict. */
  tree?: ContributorTreeVerdict;
  /** The npm-registry route verdict — reported on every status, gated on
   *  nothing: the `npm ci`/`npm install -g` prerequisite the local probes
   *  cannot see, since a machine that reaches GitHub can still be refused
   *  by the registry's own route. */
  npmRegistry?: ContributorNpmRegistryVerdict;
  /** The api.github.com route verdict — reported on every status, gated
   *  on nothing: the supply scan's anonymous issue/PR reads and every
   *  `gh api`/`gh pr create` call share this host, which the github.com
   *  git route and the npm-registry verdict do not cover. An
   *  unreachable route reads ghAuth 'unknown' — a check that could not
   *  complete, never a blocker — so this verdict is what names the
   *  defect. */
  githubApi?: ContributorGithubApiVerdict;
  /** The github.com git-route verdict — reported on every status, gated
   *  on nothing: `git clone`, `git fetch`/`git pull` and an https
   *  `git push` share this host, which the api.github.com verdict does
   *  not cover. An unreachable route blocks before the checkout fix —
   *  the clone it prescribes cannot complete either. */
  githubGit?: ContributorGithubGitVerdict;
  disk?: ContributorDisk;
  /** status's memory verdict — the platform memory-headroom reading
   *  projected through the pool's own assessHostHeadroom floor, reported
   *  on every status gated on nothing like disk: `npm ci`, the test
   *  suites and verify-changed.mjs are the memory consumers every other
   *  probe cannot see — a machine under pressure passes every tool and
   *  tree check yet thrashes or dies mid-run, and a joined node would
   *  hold 'memory-pressure' on its next capacity sample under the same
   *  floor anyway. An absent field means the check never ran, never a
   *  verdict. */
  memory?: ContributorMemory;
  phm?: ContributorPhm;
}

/** One blocking contributor-readiness verdict and the fix it names —
 *  contributorBlockers reports the full ordered set and
 *  contributorNextStep's single "fix this first" is its head. `verdict`
 *  names the readiness field the verdict rode in on ('runtime', 'git',
 *  'checkout', 'ghAuth', ... — 'deps' is the checkout.deps install
 *  verdict, 'phm' covers both drift legs), so a --json consumer maps each
 *  fix to the field that produced it without parsing the fix prose. */
export interface ContributorBlocker {
  verdict: string;
  fix: string;
}

/** POSIX single-quote one shell word — a checkout path with spaces or
 *  metacharacters would otherwise split the `cd`, `safe.directory` and
 *  `git -C` commands the fixes print into pieces the shell cannot run.
 *  Plainly-safe paths pass through bare so the common case stays readable. */
function shellQuote(word: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
}

/** Every blocking verdict in the same priority order contributorNextStep
 *  applies — the "fix this first" order the documented fork pull-request
 *  path hits them: a runtime below the floor dead-ends every command, git
 *  is the clone's first step, npm is the post-clone install's binary half,
 *  the github.com route is the clone step's network half, the checkout is
 *  the tree the whole flow runs in, git's access to that tree is what
 *  `git remote add` and `git switch` need, the source tree's completeness
 *  is the entries those commands actually run from, the registry route
 *  is the same install step's network half, its deps are what `npm
 *  test`/`npm run dev` need, the api.github.com route is the host gh's own
 *  verification, gh sign-in, its credential's repo scope and the fork are
 *  what push and `gh pr create` need, the upstream remote is the fetch
 *  half the clone should have carried, the fork remote is the local half
 *  of that push, push auth is the credential half of the same push, git
 *  identity and commit signing are what the first `git commit` needs,
 *  origin sync is the freshness half of the fetch side, memory is the
 *  headroom `npm ci` and the test suites need on the same machine, disk
 *  is the room `npm ci` and clones consume, and phm drift is the
 *  freshness check that catches a stale CLI last. Only a positive
 *  'missing', 'absent', 'low', 'unreachable', 'pressure', 'behind',
 *  'stale', 'sparse' or 'partial' verdict on a checked field blocks —
 *  'unknown' and unreported fields never do, because a check that could
 *  not run is not a defect to fix, and the advisory fields (gitVersion's
 *  floor note, pnpm's optional-worktree tool) name prerequisites only a
 *  secondary path needs, so their 'missing' never leads either. Collects
 *  rather than returns at the first match so a caller sees EVERY blocker
 *  at once — a contributor's agent fixes the whole set in one pass instead
 *  of re-running status after each fix — while the order stays the
 *  documented path order, so element zero is always the same "fix this
 *  first" contributorNextStep reports. */
function contributorOrderedFixes(v: ContributorReadiness): ContributorBlocker[] {
  const fixes: ContributorBlocker[] = [];
  if (v.runtime !== undefined && !v.runtime.supported) {
    fixes.push({ verdict: 'runtime', fix: 'Upgrade Node.js to a supported release — this build needs the package.json engines floor before any clone, install or test runs.' });
  }
  if (v.git === 'missing') fixes.push({ verdict: 'git', fix: 'Install git — the documented flow starts at `git clone` and every branch, commit and push needs it.' });
  if (v.npm === 'missing') fixes.push({ verdict: 'npm', fix: 'Install npm alongside Node.js — `npm ci`, `npm run dev`, `npx tsx` and the test suites all need it once the clone exists.' });
  // github.com is the clone step's network half: the checkout fix below IS
  // `git clone https://github.com/...`, and fetch/push inside an existing
  // checkout hit the same host — naming "clone" while the route is dead
  // sends the contributor into the same failure the probe measured, so the
  // route fix leads it exactly as npmRegistry leads `npm ci`.
  if (v.githubGit === 'unreachable') {
    fixes.push({ verdict: 'githubGit', fix: 'Restore the route to github.com — `git clone`, `git fetch`/`git pull` and an https `git push` fail the same way the status read did; check the network, proxy, SSL-inspection settings and DNS, then re-run status (an ssh remote uses github.com:22 instead — a different route this check does not cover).' });
  }
  if (v.checkout !== undefined && v.checkout !== null && !v.checkout.present) {
    const elsewhere = v.checkout.foundElsewhere;
    fixes.push({ verdict: 'checkout', fix: typeof elsewhere === 'string' && elsewhere.length > 0
      ? `Run from inside the phantom checkout at ${elsewhere} — \`cd ${shellQuote(elsewhere)}\` — supply's checkout-local sources and the fork pull-request path resolve only under it.`
      : `Clone ${CONTRIBUTOR_REPO_URL}.git and run from inside it — supply's checkout-local sources and the fork pull-request path need the checkout.` });
  }
  // gitRepo verdicts only exist beside a resolved checkout root — the probe
  // has no repository to run against otherwise — so a readiness carrying one
  // without a root treats it as unreported rather than inventing a fix.
  const gitRepoRoot = v.checkout?.present === true ? v.checkout.root : null;
  if (gitRepoRoot !== null && v.gitRepo === 'unsafe') {
    fixes.push({ verdict: 'gitRepo', fix: `Mark the checkout safe for git — run \`git config --global --add safe.directory ${shellQuote(gitRepoRoot)}\` once — "detected dubious ownership" refuses every repository command there, so \`git remote add\`, \`git switch\`, commit and push all dead-end while every other probe stays green.` });
  }
  if (gitRepoRoot !== null && v.gitRepo === 'no-repo') {
    fixes.push({ verdict: 'gitRepo', fix: `Re-clone — the checkout tree at ${gitRepoRoot} has no .git, so branch, commit and push have no repository to work in; a tarball or copied directory is not a checkout.` });
  }
  if (gitRepoRoot !== null && v.gitRepo === 'blocked') {
    fixes.push({ verdict: 'gitRepo', fix: `Run \`git -C ${shellQuote(gitRepoRoot)} status\` inside the checkout to see why git refuses it — a completed refusal blocks branch, commit and push until it is resolved.` });
  }
  // The tree verdict leads the deps verdict it gates — and the registry
  // route fix that sits between them: `npm ci` installs node_modules but
  // cannot produce the entries a partial checkout never materialized, and
  // a tree missing package.json or the lockfile dead-ends `npm ci` at the
  // manifest read before the registry is ever contacted, so naming "run
  // npm ci" — or only restoring the registry route — on a sparse or
  // incomplete tree prescribes a fix that leaves every documented command
  // still unable to run. 'sparse' names the materialize fix outright;
  // 'partial' covers the causes sparse-checkout cannot explain.
  if (v.tree === 'sparse') {
    fixes.push({ verdict: 'tree', fix: 'Materialize the full tree — this checkout is a sparse clone missing entries the documented commands run from; inside it run `git sparse-checkout disable` (or re-clone without `--sparse`), then `npm ci`.' });
  }
  if (v.tree === 'partial') {
    fixes.push({ verdict: 'tree', fix: 'Restore the checkout\'s source tree — entries the documented commands run from are absent and sparse-checkout does not explain it (a tarball, copied directory or deleted files); re-clone `git clone https://github.com/ashlrai/phantom.git` or restore the missing entries, then `npm ci`.' });
  }
  // The registry route gates the same `npm ci` the deps verdict prescribes:
  // naming "run npm ci" while the registry is unreachable would send the
  // contributor into a fetch failure, so the route fix leads deps — but it
  // follows the tree verdict, since a partial tree can lack the manifest
  // `npm ci` reads before the registry route ever matters.
  if (v.npmRegistry === 'unreachable') {
    fixes.push({ verdict: 'npmRegistry', fix: 'Restore the route to the npm registry — `npm ci`, `npm install -g` and `npx` fail the same way the status read did; check the network, proxy, SSL-inspection settings and any registry override (`.npmrc`, `npm_config_registry`), then re-run status.' });
  }
  if (v.checkout?.present === true && v.checkout.deps === 'missing') {
    fixes.push({ verdict: 'deps', fix: 'Run `npm ci` inside the checkout — dependencies are not installed, so `npm test`, `npm run dev` and `npx tsx` cannot resolve packages yet.' });
  }
  // The freshness half of the same install verdict: an install marker
  // exists but the lockfile moved past it — `git pull` or the doc's
  // rebase-onto-origin/master advice both do this — so the packages
  // node_modules holds answer the OLD lockfile while every other probe
  // stays green. The fix names both documented installs since the verdict
  // does not say which package manager laid down the marker.
  if (v.checkout?.present === true && v.checkout.deps === 'stale') {
    fixes.push({ verdict: 'deps', fix: 'Re-run the dependency install inside the checkout — `npm ci`, or `npm run install:worktree` when the install was a pnpm worktree install — the lockfile changed after the last install (a `git pull` or rebase onto origin/master does this), so `npm test`, `npm run dev` and `node scripts/verify-changed.mjs` can fail on packages the install no longer matches.' });
  }
  // api.github.com is the route the gh stage's own reads share — ghAuth's
  // verification, ghFork's `gh api` pair, `gh pr create` and the supply
  // scan's anonymous issue/PR reads all die on it — and an unreachable
  // route reads ghAuth 'unknown', a verdict that never blocks, so the
  // route verdict must lead the credential verdicts to name the actual
  // defect: `gh auth login` itself cannot complete while the host is
  // unreachable.
  if (v.githubApi === 'unreachable') {
    fixes.push({ verdict: 'githubApi', fix: 'Restore the route to api.github.com — the supply scan\'s issue and pull-request reads and every `gh api`/`gh pr create` call fail the same way the status read did; check the network, proxy, SSL-inspection settings and DNS, then re-run status.' });
  }
  if (v.ghAuth === 'absent') fixes.push({ verdict: 'ghAuth', fix: 'Install GitHub CLI (gh) from https://cli.github.com, then run `gh auth login` once — `gh repo fork`, `gh pr create` and the supply scan\'s authenticated reads all need it.' });
  if (v.ghAuth === 'missing') fixes.push({ verdict: 'ghAuth', fix: 'Run `gh auth login` once on this machine — the fork pull-request path\'s `gh repo fork` and `gh pr create` steps need the sign-in.' });
  // The scope half of the same credential: ghAuth 'ok' proves the token
  // validates, not that it may write — a token without `repo`/
  // `public_repo` dies at `gh repo fork` or `gh pr create` with a
  // permissions refusal, so the scope fix leads the fork command it
  // gates. The env-token shadow is named first since re-running
  // `gh auth login` cannot help while GH_TOKEN/GITHUB_TOKEN overrides it.
  if (v.ghScopes === 'missing') fixes.push({ verdict: 'ghScopes', fix: 'The credential gh resolves for github.com lacks the `repo` scope `gh repo fork` and `gh pr create` need — if GH_TOKEN or GITHUB_TOKEN is set it shadows the stored login, so replace it or unset it; otherwise re-run `gh auth login` and grant repo scope (docs/CONTRIBUTE-WITH-AN-AGENT.md).' });
  if (v.ghFork === 'absent') fixes.push({ verdict: 'ghFork', fix: `Run \`gh repo fork ${CONTRIBUTOR_REPO} --clone=false\` — the fork is what \`git remote add fork\`, \`git push fork\` and \`gh pr create\` all need (if a private fork already exists, check the token's repo scope).` });
  // The fetch half of the same remote pair, established at clone time —
  // before `git remote add fork` in the doc — so it leads the push-side
  // remote verdicts: forkRemote proves a push target exists, but
  // `git fetch`/`git pull` and verify-changed's `origin/master` diff
  // base all read the remote NAMED `origin`, which a fork-first clone
  // (GitHub's default, and the sibling repos' taught layout) leaves
  // fetching the fork's stale master while every push-side verdict
  // stays green.
  if (v.upstreamRemote === 'missing') fixes.push({ verdict: 'upstreamRemote', fix: 'Point the checkout\'s `origin` remote at upstream — `git fetch`/`git pull` and `verify-changed.mjs`\'s `origin/master` diff base read it, and it must be ashlrai/phantom, not a fork. Inside the checkout run `git remote -v` to see the layout, then make `origin` fetch https://github.com/ashlrai/phantom.git: when `origin` is your fork run `git remote rename origin fork && git remote add origin https://github.com/ashlrai/phantom.git` (the fork keeps its `fork` name for `git push fork`); when a differently-named remote already fetches ashlrai/phantom run `git remote rename <that-remote> origin` (rename `origin` to `fork` first when it holds your fork); when `origin` fetches an unrelated repo run `git remote set-url origin https://github.com/ashlrai/phantom.git`; with no remotes run `git remote add origin https://github.com/ashlrai/phantom.git`. docs/CONTRIBUTE-WITH-AN-AGENT.md step 2 names the layout.' });
  // The remote half of the same push path: the tracker-side fork can
  // exist while the checkout has no remote that pushes to it — the
  // documented `git remote add fork` step skipped, or a clone whose only
  // remote is upstream. The fix names the doc's command with the
  // <you> placeholder, never a handle.
  if (v.forkRemote === 'missing') fixes.push({ verdict: 'forkRemote', fix: `Add the fork remote inside the checkout — \`git remote add fork https://github.com/<you>/phantom.git\` — \`git push fork\` has no remote to push to without it (docs/CONTRIBUTE-WITH-AN-AGENT.md).` });
  // The credential half of the same push: the remote exists but git holds
  // no proof it can authenticate to it — the fix names both documented
  // paths since the verdict does not say which transport the remote
  // speaks.
  if (v.pushAuth === 'missing') fixes.push({ verdict: 'pushAuth', fix: 'Configure git push authentication for the fork remote — `gh auth setup-git` after `gh auth login` for an https remote, or an ssh-agent/deploy key for an ssh remote — `git push fork` cannot authenticate without it (docs/CONTRIBUTE-WITH-AN-AGENT.md).' });
  // The first commit's two prerequisites slot here — after every clone and
  // account setup step the doc runs before any edit (the gh sign-in, fork,
  // clone, remote layout, install and push-auth configuration all precede
  // `git commit` in docs/CONTRIBUTE-WITH-AN-AGENT.md) and before the
  // verify-time freshness read: identity proves who authors the commit,
  // signing proves git can produce the signature `commit.gpgsign` demands.
  if (v.gitIdentity === 'missing') {
    // The env pairs are the same fix gitIdentityLine's text clause and
    // CONTRIBUTE-WITH-AN-AGENT.md name: an agent contributing on a machine
    // whose global git config it may not write exports the four vars for
    // its shell instead, and the verdict counts them per ident role — so
    // the --json fix names them outright rather than leaving a parsing
    // consumer with only the global-config spelling.
    fixes.push({ verdict: 'gitIdentity', fix: 'Set the git author identity once — `git config --global user.name` and `git config --global user.email`, or export GIT_AUTHOR_NAME, GIT_AUTHOR_EMAIL, GIT_COMMITTER_NAME and GIT_COMMITTER_EMAIL for the shell when global config is not yours to write — so the first `git commit` attributes to your account instead of failing or authoring an unattributed ident.' });
  }
  // Signing is the same first commit's second prerequisite: identity
  // proves who authors it, this proves git can produce the signature
  // `commit.gpgsign` demands — a proven-absent program or key dies inside
  // gpg/ssh-keygen after every presence probe passed.
  if (v.gitSigning === 'missing') {
    fixes.push({ verdict: 'gitSigning', fix: 'Git is configured to sign commits (`commit.gpgsign`) but the signing setup cannot work — the signing program or key is missing, so the first `git commit` dies at signing; fix `user.signingkey`/`gpg.format` or the key itself, or run `git config --global commit.gpgsign false` — Phantom pull requests do not require signed commits.' });
  }
  // The freshness half of the same fetch side: every remote verdict can
  // pass on a clone nobody has fetched since it was made, and a stale
  // `origin/master` silently corrupts verify-changed's merge-base diff,
  // its authority-drift "current master" rerun and the doc's rebase
  // advice — one `git fetch origin` fixes it, so it leads the
  // environmental tier.
  if (v.originSync === 'stale') fixes.push({ verdict: 'originSync', fix: 'Fetch upstream — this checkout\'s `origin/master` ref is absent or behind the master head `git fetch origin` would write, so `verify-changed.mjs`\'s merge-base diff, its authority-drift "current master" rerun and the doc\'s "rebase onto origin/master" advice all read stale history; inside the checkout run `git fetch origin` (docs/CONTRIBUTE-WITH-AN-AGENT.md).' });
  // Memory pressure is transient — closing an app relieves it in seconds —
  // so it leads the disk fix: both are the machine-headroom tier `npm ci`
  // and the test suites consume, and the quicker unblock names first. The
  // floor is the pool's own: pressureLevel 2|4 is exactly what a joined
  // node's next capacity sample would hold 'memory-pressure' under.
  if (v.memory?.verdict === 'pressure') fixes.push({ verdict: 'memory', fix: 'Relieve memory pressure — this machine is above the pressure floor the node pool holds jobs under, so `npm ci`, the test suites and verify-changed.mjs can thrash or be killed; close memory-heavy apps and re-run status (a joined node would hold memory-pressure on its next capacity sample under the same floor).' });
  if (v.disk?.verdict === 'low') fixes.push({ verdict: 'disk', fix: 'Free disk space — the home filesystem is below the 20 GB floor the node pool holds jobs under, so `npm ci`, clones and test runs risk ENOSPC.' });
  // drift 'behind' means a checkout version resolved to compare against, so
  // the clone the command ran inside is present — and its own build is the
  // one version that cannot be behind: `npm run dev`/`npx tsx` run it
  // directly. `npm install -g` reaches only the latest published release,
  // which a master checkout stays ahead of between releases, so naming a
  // reinstall alone prescribes a fix that cannot satisfy the verdict until
  // the next release ships. The generic clause stays for a readiness whose
  // checkout leg never resolved.
  if (v.phm?.drift === 'behind') fixes.push({ verdict: 'phm', fix: v.checkout?.present === true
    ? 'Run phm from the checkout\'s own build — `npm run dev -- <command>` (or `npx tsx src/cli/index.ts <command>`) inside the clone — the running install is behind the checkout\'s declared version; `npm install -g @ashlr/phantom` catches up only when a release reaches that version.'
    : 'Update @ashlr/phantom — the running build is behind the checkout\'s declared version, so commands the docs name may not exist in this install.' });
  // The published-release fallback fires only when no checkout target could
  // be compared — the same stale-install defect drift names, measured
  // against the latest release instead of a checkout's package.json — so
  // its fix is the reinstall alone: there is no clone here for `npm run
  // dev` to run inside.
  if (v.phm?.publishedDrift === 'behind') fixes.push({ verdict: 'phm', fix: 'Update @ashlr/phantom — the running build is behind the latest published release, so commands the docs name may not exist in this install; reinstall it with `npm install -g @ashlr/phantom`.' });
  return fixes;
}

/** status's next-step read — the single highest-priority missing prerequisite
 *  a first-time contributor should fix before anything else, or null when no
 *  reported verdict names a blocker: the head of contributorBlockers, the
 *  same ordered set in the order the documented fork pull-request path hits
 *  them. The "fix this first" a first-time contributor's agent would
 *  otherwise weigh every verdict to find. */
export function contributorNextStep(v: ContributorReadiness): string | null {
  return contributorOrderedFixes(v)[0]?.fix ?? null;
}

/** status's full blocker read — every reported verdict that blocks the
 *  documented contribution path, in the same priority order
 *  contributorNextStep applies, not only the first. nextStep names the one
 *  fix to run first; this names the whole set so a contributor's agent can
 *  fix every prerequisite in one pass and re-check once, instead of
 *  discovering the next blocker only after re-running status. Empty when no
 *  verdict blocks — the same null nextStep reports. */
export function contributorBlockers(v: ContributorReadiness): ContributorBlocker[] {
  return contributorOrderedFixes(v);
}
