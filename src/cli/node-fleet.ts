/** `phm node join|beat|enqueue|plan|pull|renew|complete|status|leave`: thin handlers over DriveNodes. */
import { readFile } from 'node:fs/promises';
import { existsSync, statfsSync } from 'node:fs';
import { homedir, hostname, totalmem } from 'node:os';
import { join } from 'node:path';
import type { NodesStore, RouteAssignment } from '../core/drive/nodes/index.js';
import { PROVIDER_LOGIN_COMMANDS, providerLaneCap, signedOutProviderCaps, unverifiedCliCaps, type NodeProvider, type ProviderBinaryDeps } from '../core/drive/nodes/provider-binary.js';
import type { ProviderProbe } from '../core/drive/nodes/worker.js';
import { UsageError, joinHintCommand, knownOwnerScopes, nodeFleetListItems, ownerScopesFromState, parseNodeFleetFlags, runNodeFleet } from '../core/drive/nodes/commands.js';
import { nodeSampleHostId } from '../core/drive/nodes/capacity-sample.js';
import { manualSecretsNote } from '../core/drive/nodes/router.js';
import { validId, type NodeAuth, type NodesState } from '../core/drive/nodes/state.js';
import type { GhAuthVerdict } from '../core/drive/nodes/auth-probe.js';
import { NODE_RUNTIME_INSTALL, NODE_RUNTIME_MIN, nodeRuntimeSupported } from '../core/util/node-runtime.js';
import { isVersionCap, type SelfUpdatePlan } from '../core/drive/nodes/phm-version.js';
import { CONTRIBUTOR_GUIDE, CONTRIBUTOR_MIN_FREE_DISK_BYTES, CONTRIBUTOR_NODE_JOIN_COMMAND, CONTRIBUTOR_READINESS_COMMAND, CONTRIBUTOR_REPO_URL, CONTRIBUTOR_WORK_COMMAND, contributorDisk, contributorMemory, contributorProviderSignIn, type ContributorDisk, type ContributorMemory } from '../core/drive/nodes/contributor.js';
import type { HostHeadroom } from '../core/run/host-headroom.js';
import { allocatableMemoryHeadroom, assessNodeCapacity, readHostCpu, type NodeCapacity } from '../core/drive/nodes/capacity.js';
import { nodeProfile, profileAdmission } from '../core/drive/nodes/profiles.js';
import { omlxEndpointFix, type LocalLaneJoinReport, type LocalLaneProbe, type LocalLaneProbeDeps, type OmlxCliState } from '../core/drive/nodes/local-model-caps.js';
import type { OmlxLanePlan } from '../core/local-runtime/omlx/models.js';
import { embeddedTaskFromText, nodeTaskArgs } from '../core/drive/nodes/task.js';
import { hasNodeWatchFlag, parseNodeWatchFlags, type NodeWatchFlags } from './node-watch.js';
import { beatMeasurementFlags, standaloneClaims, type NodeBeatWatchDeps } from './node-beat-watch.js';

export interface NodeFleetDeps {
  store?: NodesStore;
  now?: () => number;
  /** This machine's gh login check — `gh auth status --json hosts`, never a
   * credential; defaults to probeGhAuth. Feeds `beat
   * --probe-auth`, the bare join's gh lane detection, and the gh verdict a
   * standalone join records on the node and reports as ghAuth when the
   * advertised caps include gh. The verdict keeps probeGhAuth's wide
   * GhAuthVerdict — 'absent' when no gh binary resolved — for the join
   * reply's ghSignIn, while the node record and beats collapse it to
   * NodeAuth's three states through nodeAuthOf. */
  probeAuth?: () => GhAuthVerdict;
  /** This build's version for the join `phm-<version>` cap and the status/list
   * drift target; defaults to localPhmVersion. */
  phmVersion?: () => string | null;
  /** This computer's hostname for the join `--node` default; defaults to os.hostname. */
  hostname?: () => string;
  /** This machine's Node.js runtime, `process.version` spelling, for the join
   * engines-floor check; defaults to the real runtime. */
  nodeVersion?: () => string;
  /** Test seam for the standalone join's local-model lane probe
   * (`local-lanes.json` + live headroom → advertised caps); defaults to this
   * machine's real probe. */
  localLanes?: LocalLaneProbeDeps;
  /** Test seam for `join --watch`: forwarded to the beat watch loop (run, sleep,
   * signal, capacity/host-stats measurement). */
  watch?: NodeBeatWatchDeps;
  /** Test seam for a standalone `beat`'s fresh capacity and host-stats samples —
   * the same machine measurements `beat --watch` attaches each pass, now also
   * sent on a bare beat so a paced (non-watch) beater reports honest capacity
   * without a separate `phm node measure` per beat and gains --host-stats, which
   * had no manual form. Each flag the caller passed still wins; a failed
   * measurement stays unknown. Defaults to this machine's real probes. Only the
   * standalone path consults it — pool beats carry the worker's own sample. */
  beatSample?: Pick<NodeBeatWatchDeps, 'measure' | 'hostStats' | 'now' | 'host' | 'claims'>;
  /** Test seam for the bare join's sign-in lane probe (provider CLIs plus the
   * gh login check, exit codes only); defaults to this machine's real probe.
   * An explicit --caps skips the lane probe — though a --caps that advertises
   * gh still pays the one gh login check the reply reports as ghAuth, and one
   * naming a provider lane pays the per-provider sign-in check providerStates
   * details. */
  providerLanes?: () => string[];
  /** Test seam for the per-provider sign-in probe — the verdicts behind the
   * lane probe that name an installed CLI whose sign-in check did not pass;
   * defaults to this machine's real probe. Consulted on a bare join, on an
   * explicit --caps that names a provider lane (codex, claude or a provider
   * pack cap), and on status/list when an advertised cap names one — the
   * signed-out-caps annotation re-runs the same live check; an injected
   * providerLanes without this seam reports no detail, the same "machine
   * probe stubbed" boundary installedClis follows. */
  providerStates?: () => ProviderProbe[];
  /** Test seam for the installed-agent-CLI probe (file presence at
   * allowlisted paths only — no execution, no sign-in check, no credential
   * reads); defaults to this machine's real probe. Consulted on a bare join
   * and on status/list's installed-clis annotation. When providerLanes is
   * injected the machine probe is stubbed, so this defaults to an empty list
   * unless injected too. */
  installedClis?: () => string[];
  /** Test seam for the explicit-join advertised-cap CLI check (the same
   * file-presence deps installedAgentClis/unverifiedCliCaps take: home,
   * execPath, executable); defaults to this machine's real check. Only an
   * explicit --caps pays it — a bare join's lanes came from sign-in probes
   * that already required each binary. */
  cliBinaryDeps?: ProviderBinaryDeps;
  /** Test seam for the standalone join reply's disk verdict — free bytes on
   * the filesystem holding this machine's home directory, where the clone,
   * node_modules, npm's cache and test artifacts land; defaults to a statfs
   * of home (the same reader `phm node contributor status` and `phm nodes
   * doctor` pay). Projected through contributorDisk, so a null or unusable
   * reading reports verdict 'unknown', never a guessed number. Only the
   * standalone join consults it — this machine is the node; a pool join
   * delegates to cmdNodePool before this path runs. */
  diskFree?: () => number | null;
  /** Test seam for the standalone join reply's memory verdict — the platform
   * memory-headroom reading (freePercent, swapGb, pressureLevel) or null when
   * telemetry could not be read; defaults to allocatableMemoryHeadroom, the
   * same allocatable-share reading `phm node contributor status`'s memory leg
   * pays and `phm node capacity` publishes. Projected through
   * contributorMemory — the pool's own
   * assessHostHeadroom floor — so a null or unusable reading reports verdict
   * 'unknown', never a guessed number. Only the standalone join consults it —
   * this machine is the node; a pool join delegates to cmdNodePool before
   * this path runs. */
  memoryHeadroom?: () => HostHeadroom | null;
  /** Test seam for the standalone join reply's capacity read — the
   * {ramBytes, slots, held} compute offer assessNodeCapacity derives from
   * this machine's RAM and the same memory/disk readings the reply's
   * verdicts already pay for, so the field costs no third probe. Default:
   * that assessment over totalmem() — the pre-lease offer a join starts
   * from (the lease-adjusted figure `phm node measure` reports is runtime
   * state a fresh join has not minted), the same read `phm node contributor
   * status` publishes under `capacity`. A null return leaves the field
   * unreported, the same "check never ran" an absent probe keeps. Only the
   * standalone join consults it — this machine is the node; a pool join
   * delegates to cmdNodePool before this path runs. */
  joinCapacity?: () => NodeCapacity | null;
  /** Test seam for `enqueue --task-file -` (the task text on stdin); defaults
   * to reading process.stdin. Only consulted when the flag asks for stdin. */
  readTaskStdin?: () => Promise<string>;
}

/** The standalone fleet verbs that only read the registry — status, list,
 * plan and result mutate nothing. Their --json replies carry `readOnly: true`
 * like the sibling fleet lane reports, so a consumer tells a report from an
 * actionable envelope without keeping a verb table. The mutating verbs
 * (join, beat, pull, renew, release, complete, leave, enqueue, withdraw)
 * omit it. */
const NODE_FLEET_READ_ONLY = new Set(['status', 'list', 'plan', 'result']);

/** The repo-relative path of the guided first-run walkthrough every
 * standalone join reply names. */
const JOIN_GUIDE_PATH = 'docs/add-a-computer.md';

/** The first-run pointers every standalone `join` reply carries — on success
 * and on refusal alike, from the one object so the two envelopes can never
 * drift. `guide` is the walkthrough's repo-relative doc path, the same field
 * the dot-handoff summary's guide carries; `guideUrl` is that path's
 * fetchable URL on the public repo — the same guide/guideUrl pairing
 * fleet.supply-contributor.v1 carries — because a scripted --json join can
 * run on a machine with no clone (`npm install -g` creates none), where the
 * repo-relative path alone cannot resolve. `contributorFleet` names the
 * planned public enrollment — `phm node contributor`, broker `not-deployed`,
 * `workDiscovery` the read-only `phm fleet supply --contributor --json` that
 * lists the pickable starter work, `readiness` the read-only `phm node
 * contributor status --json` that reports this machine's
 * contributor-readiness verdicts, `nodeJoin` the works-today compute join
 * `phm node join --owner <scope> --watch` every other contributor --json
 * surface carries, and `guide`/`guideUrl` the contribution-flow
 * walkthrough's repo-relative path and fetchable URL — the same fields the
 * plan and every verb answer carry, so the reply resolves the walkthrough
 * without a second command. The reply's only other shared-work pointer is
 * the SSH pool — computers the operator controls — so an outside machine's
 * "can my node take shared public work?" question dead-ends there; naming
 * the planned fleet with its honest not-deployed status answers it on the
 * first reply the machine's agent sees. A refused join needs the pointers
 * most: the common first-run failure — an unsupported runtime — is exactly
 * when the works-today paths (a fork pull request, this machine's local
 * node, `phm node contributor status`'s readiness verdicts) matter. */
const JOIN_REPLY_POINTERS = {
  guide: JOIN_GUIDE_PATH,
  guideUrl: `${CONTRIBUTOR_REPO_URL}/blob/master/${JOIN_GUIDE_PATH}`,
  contributorFleet: {
    command: 'phm node contributor',
    broker: 'not-deployed',
    workDiscovery: CONTRIBUTOR_WORK_COMMAND,
    readiness: CONTRIBUTOR_READINESS_COMMAND,
    nodeJoin: CONTRIBUTOR_NODE_JOIN_COMMAND,
    guide: CONTRIBUTOR_GUIDE,
    guideUrl: `${CONTRIBUTOR_REPO_URL}/blob/master/${CONTRIBUTOR_GUIDE}`,
  },
} as const;

/** The advertisement fields a join reply reports about what this machine can
 * offer — the bare join's auto-detected sign-in lanes, its installed community
 * CLIs and their `--caps` hint, the sign-in-free local-model path, the
 * per-provider and gh sign-in verdicts with their login fixes, and the
 * explicit `--caps` honesty fields (unverifiedCaps, capSuggestions,
 * replacedVersionCaps, replacedLocalModelCaps, packCaps). The probes run
 * before the store write on every join, so a successful join and a refused
 * one (node-live, a store refusal) report the identical set: a refusal that
 * dropped them would leave the leave-and-rejoin its fix names less informed
 * than the join that was refused — the capsHint a bare join computes is
 * exactly what a re-join needs to also advertise the installed CLIs. `caps`
 * is the advertised set the join resolved — the reply's own `caps` on
 * success, the `--caps` flag's final value on a refusal, which the join block
 * already rewrote to the same advertised list. Async only for the localLanes
 * endpoint probe, which stays an annotation that degrades to 'unknown'. */
async function joinAdvertisementReply(input: {
  autoCaps: string[] | undefined;
  installedClis: string[] | undefined;
  localLaneInit: string | null;
  providerProbes: ProviderProbe[] | undefined;
  joinGhAuth: GhAuthVerdict | undefined;
  joinAuth: NodeAuth | undefined;
  caps: unknown;
  joinReplacedVersionCaps: string[] | undefined;
  joinReplacedLocalModelCaps: string[] | undefined;
  localLaneError: string | null;
  localLaneReport: LocalLaneJoinReport | null;
  cliBinaryDeps: ProviderBinaryDeps | undefined;
  localLanes: LocalLaneProbeDeps | undefined;
}): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  const { autoCaps, installedClis, localLaneInit, providerProbes, joinGhAuth, joinAuth,
    caps, joinReplacedVersionCaps, joinReplacedLocalModelCaps, localLaneError,
    localLaneReport, cliBinaryDeps, localLanes } = input;
  if (autoCaps !== undefined) {
    out['autoCaps'] = autoCaps;
    // Installed CLIs ride only when the probe found some: an empty list
    // would claim "probed, found none" where the field's absence already
    // says the bare-join machine probe was stubbed or found nothing worth
    // naming.
    if (installedClis !== undefined && installedClis.length > 0) {
      out['installedClis'] = installedClis;
      // The --caps value that advertises the detected community CLIs while
      // keeping the sign-in lanes — the same union the text renderer spells
      // out, so a --json consumer need not recompute it to re-join with
      // those caps. It is a hint only: installed is not signed in, and the
      // operator still chooses which of them to advertise.
      out['capsHint'] = [...new Set([...autoCaps, ...installedClis])].sort().join(',');
    }
    // The sign-in-free compute path rides the bare join's reply: on a
    // supported machine with no local-lanes.json yet, `phm node lanes
    // --init` is the one command that advertises omlx caps — a path
    // --caps cannot name and the sign-in probes never cover. Bare joins
    // only, like autoCaps/installedClis: an explicit --caps is the
    // operator's complete advertisement choice.
    if (localLaneInit !== null) out['localLaneInit'] = localLaneInit;
  }
  // A provider CLI whose sign-in state needs a fix is named with its
  // verdict: 'signed-out' is the CLI's own refusal (its login command
  // fixes it), 'unknown' a check that could not complete — never a
  // verdict — and 'absent' no allowlisted binary at all, the install
  // gap ghSignIn's 'absent' and contributor status's providerSignIn
  // already name. On a bare join the lane probe dropped every non-ok
  // provider from autoCaps, so "no sign-ins detected" would otherwise
  // read as "nothing installed"; on an explicit --caps naming a
  // provider lane the same check ran once at join and the cap may
  // already advertise a CLI that cannot serve. 'ok' providers need no
  // line — they are the autoCaps. One exception keeps the reply to one
  // fact per line: an absent provider the advertisement already claims
  // (a `claude` or `pack:claude-file` cap) stays with unverifiedCliCaps,
  // which names that missing binary on explicit joins — reporting it
  // here too would print the same gap twice.
  const claimedProviders = new Set<NodeProvider>();
  if (Array.isArray(caps)) {
    for (const cap of caps) {
      const provider = providerLaneCap(cap);
      if (provider !== null) claimedProviders.add(provider);
    }
  }
  const signIn: [string, string][] = (providerProbes ?? [])
    .filter(p => p.signIn === 'failed' || p.signIn === 'unknown' ||
      (p.signIn === 'absent' && !claimedProviders.has(p.provider)))
    .map((p): [string, string] => [p.provider, p.signIn === 'failed' ? 'signed-out' : p.signIn]);
  // gh never joins this map: it is the auth lane, not a provider, and its
  // verdicts already have dedicated fields — ghAuth when the lane is
  // advertised, ghSignIn when the bare join's probe kept it out (a wider
  // net than 'missing' alone: 'unknown' reports too). Naming it here as
  // well printed the same `gh auth login` fix twice on one reply.
  if (signIn.length > 0) out['providerSignIn'] = Object.fromEntries(signIn);
  // providerLogin is providerSignIn's action half for --json consumers —
  // the same per-provider login command the text lines name inline,
  // keyed per reported provider so a scripted join fixes a 'signed-out'
  // or 'unknown' verdict without re-deriving the command (claude's is
  // `claude auth login`, not the `claude login` a guess would try) or
  // making a second `phm node contributor status` read for it. Emitted
  // only beside providerSignIn and only for the verdicts a login
  // answers — 'signed-out' and 'unknown' — since 'ok' needs none and
  // 'absent' needs the install first: the same boundary contributor
  // status draws, so the two surfaces never disagree on which verdict a
  // login command fixes.
  const loginEntries = signIn
    .filter(([, verdict]) => verdict === 'signed-out' || verdict === 'unknown')
    .map(([provider]) => [provider,
      (PROVIDER_LOGIN_COMMANDS as Readonly<Record<string, string>>)[provider] ?? `${provider} login`] as const);
  if (loginEntries.length > 0) out['providerLogin'] = Object.fromEntries(loginEntries);
  // The node joined without its lane caps; name the broken file so the
  // first-run output says why instead of looking never-configured. The
  // localLanes object is the same projection contributor status prints —
  // localLaneReportObject builds 'invalid' (the parse error), 'held'
  // (the plan's backoff reason) and 'advertised' (the picked model and
  // slots behind the merged omlx caps, plus the endpoint the
  // omlx-chat pack calls — the same honesty check `phm node lanes`
  // runs, paid here only when caps are actually advertised: loopback
  // GET, refused is instant, 2 s ceiling) — so the mutating join and
  // the readiness read can never describe one lane state in two
  // vocabularies. A probe or import failure degrades the endpoint to
  // 'unknown' — never a join failure.
  const { localLaneReportObject, probeOmlxCli, probeOmlxEndpoint } = await import('../core/drive/nodes/local-model-caps.js');
  let laneEndpoint: 'up' | 'down' | 'unknown' | undefined;
  let laneCli: OmlxCliState | undefined;
  if (localLaneReport?.state === 'advertised') {
    try { laneEndpoint = await probeOmlxEndpoint(localLanes?.endpoint); } catch { /* annotation only */ }
    // A proven-down endpoint's fix depends on whether the `omlx` CLI
    // itself resolves — absent, `omlx serve` cannot be the whole remedy.
    // Probed only on 'down', the one verdict whose wording it refines.
    if (laneEndpoint === 'down') { try { laneCli = probeOmlxCli(localLanes?.cli); } catch { /* annotation only */ } }
  }
  const laneObj = localLaneReportObject(localLaneError, localLaneReport, laneEndpoint, laneCli);
  if (laneObj !== undefined) out['localLanes'] = laneObj;
  // An advertised gh cap routes gh jobs only while the node's auth report
  // is ok, so the reply names this machine's login state at join — where
  // `gh auth login` is still cheap — instead of leaving the first unrouted
  // plan to discover the mismatch. joinAuth is the verdict the join
  // already stamped on the record above; reporting it here costs no
  // second probe.
  if (joinAuth !== undefined) out['ghAuth'] = joinAuth;
  // The bare join's gh probe ran even when its verdict kept gh out of
  // autoCaps — only 'ok' advertises the lane — so a missing, absent or
  // unverifiable login would otherwise vanish into "no gh sign-in
  // detected". ghSignIn carries that skipped verdict in the probe's wide
  // vocabulary — 'absent' included, since no node record stores it — and
  // gh is the CLI the contributor flow itself needs, so name the skipped
  // lane and its fix at join, where `gh auth login` is still cheap,
  // instead of leaving the first unrouted gh job to find the gap.
  if (autoCaps !== undefined && joinGhAuth !== undefined && joinGhAuth !== 'ok' &&
      !(Array.isArray(caps) && caps.includes('gh'))) {
    out['ghSignIn'] = joinGhAuth;
  }
  // ghLogin is the gh verdicts' action half — the same `gh auth login`
  // the text lines name inline — for the --json consumer providerLogin
  // serves on provider lanes. It reads the probe's wide verdict, kept
  // on both join paths, and emits only for the verdicts a login
  // answers: 'missing' (gh ran and proved no usable login) and
  // 'unknown' (the check could not complete). 'absent' needs the
  // install first, 'ok' needs none, and a probe that never ran — or
  // threw — claims no command: the same boundary providerLogin draws,
  // with an 'absent' folded to ghAuth 'unknown' still withholding it.
  if (joinGhAuth === 'missing' || joinGhAuth === 'unknown') out['ghLogin'] = 'gh auth login';
  // An explicit --caps is the operator's unverified claim: the sign-in
  // probe a bare join pays already required each lane's binary, so only
  // a manual advertisement can name an agent CLI this machine does not
  // have. Name those caps — jobs requiring them will route here and
  // cannot run until the CLI is installed — instead of letting the reply
  // read as a verified advertisement. File presence at allowlisted
  // paths only; a miss warns, it never refuses the join.
  if (autoCaps === undefined && Array.isArray(caps)) {
    const unverified = unverifiedCliCaps(caps as string[], cliBinaryDeps ?? {});
    if (unverified.length > 0) out['unverifiedCaps'] = unverified;
    // A --caps name that near-misses a known lane advertises a capability
    // no job requires: cap names are an open namespace so the join stands,
    // but the node takes no work for the lane the operator meant — the
    // same first-run dead end unverifiedCaps names for a missing binary,
    // one step earlier. capSpellSuggestions names each suspect's likely
    // spelling; explicit --caps only, where a human typed the names (a
    // bare join's are machine-detected and cannot be mistyped).
    const { capSpellSuggestions } = await import('../core/drive/nodes/cap-suggest.js');
    const capSuggestions = capSpellSuggestions(caps as string[]);
    if (Object.keys(capSuggestions).length > 0) out['capSuggestions'] = capSuggestions;
    // join owns the phm-<version> build stamp: standaloneJoinCaps swaps
    // every version cap --caps carried for this build's own, so a
    // requested spelling the advertisement does not carry is named here
    // — the same adjusted-input honesty the fields above give. Only an
    // explicit --caps can carry one (a bare join's detected lanes never
    // do), which is also why this rides the same gate.
    if (joinReplacedVersionCaps !== undefined) out['replacedVersionCaps'] = joinReplacedVersionCaps;
    // The lane plan owns the omlx-* caps the same way: standaloneJoinCaps
    // swaps every requested local cap the plan does not produce for the
    // plan's own set, so a tier this machine cannot serve is named here
    // rather than advertised — the same adjusted-input honesty, under
    // the same explicit --caps gate (a bare join's caps are
    // machine-detected and never carry an omlx spelling).
    if (joinReplacedLocalModelCaps !== undefined) out['replacedLocalModelCaps'] = joinReplacedLocalModelCaps;
  }
  // A pack:* cap advertises an automated runner for that pack — the claim
  // a pool worker's `packs` probe earns — and this reply only prints on
  // the standalone registry, where `phm node worker` does not run. No
  // node here has that runner, so jobs requiring the cap still route
  // (caps are the operator's open-namespace claim) but arrive for a
  // manual pull/complete: an embedded-task pack like codex-file finishes
  // by hand, a runner-contract pack releases instead. Name the advertised
  // pack caps so the reply does not read as verified runner capacity —
  // the same honesty unverifiedCaps gives a missing CLI. Bare joins never
  // emit pack caps (detection finds lanes, not runners), so only an
  // explicit --caps can carry them.
  if (Array.isArray(caps)) {
    const packCaps = (caps as string[]).filter(cap => cap.startsWith('pack:'));
    if (packCaps.length > 0) out['packCaps'] = packCaps;
  }
  return out;
}


/** "enqueued 5 min ago" for a pending job's wait age, measured against the
 * read's own `asOf` clock. Under a minute there is no wait to name — a fresh
 * job stays bare — and a job enqueued before the field existed, or one whose
 * timestamp the clock cannot order, gets no annotation either: unknown stays
 * unannotated, never a fabricated duration. */
function enqueuedWords(enqueuedAt: unknown, asOf: unknown): string | null {
  if (typeof enqueuedAt !== 'number' || !Number.isSafeInteger(enqueuedAt) ||
      typeof asOf !== 'number' || !Number.isSafeInteger(asOf) || enqueuedAt > asOf) return null;
  const ms = asOf - enqueuedAt;
  if (ms < 60_000) return null;
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `enqueued ${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `enqueued ${hours} h ago`;
  return `enqueued ${Math.floor(hours / 24)} days ago`;
}

/** Plain-words job state for the status list. `claimedBy` is present only while
 * a live session can still act on the claim, so a running job without it has a
 * lapsed or fenced claim and is routable again once the claim expires. */
/** The job's stored demands — required caps, pack and secret NAMES — named on
 * the status/list line so a queue survey answers "what does this job need"
 * without claiming it (pull) or reading --json. Secret names only, never
 * values; fields the job does not carry print nothing, so a bare
 * connectivity-ping job keeps its one-word line. */
function jobSpecWords(job: { requires?: string[]; pack?: string; secrets?: string[] }): string {
  const parts = [
    job.requires?.length ? `requires=${job.requires.join(',')}` : null,
    job.pack === undefined ? null : `pack=${job.pack}`,
    job.secrets?.length ? `secrets=${job.secrets.join(',')}` : null,
  ].filter((part): part is string => part !== null);
  return parts.length ? ` ${parts.join(' ')}` : '';
}

function jobStateWords(job: { state: string; claimedBy?: string; completedBy?: string; producerWithdrawn?: true }): string {
  if (job.state === 'running') return job.claimedBy ? `running (claimed by ${job.claimedBy})` : 'running (no live claim)';
  if (job.state === 'completed') {
    if (job.producerWithdrawn) return 'completed (withdrawn by the producer)';
    return job.completedBy ? `completed by ${job.completedBy}` : 'completed';
  }
  return job.state;
}

/** Plain words for the capacity holds a beat --capacity sample can report (isNodeCapacity). */
const PULL_HELD_WORDS: Record<string, string> = {
  'memory-unmeasured': 'memory not measured',
  'memory-pressure': 'memory pressure',
  'disk-unmeasured': 'disk not measured',
  'disk-pressure': 'disk pressure',
};

/** Plain words for every hold the join reply's `capacity` offer can report —
 *  the same admission vocabulary `phm node contributor status`'s capacity
 *  clause names; an unknown code (a newer writer) falls back to the code
 *  itself rather than a guess. */
const JOIN_CAPACITY_HELD_WORDS: Record<Exclude<NodeCapacity['held'], null>, string> = {
  'memory-unmeasured': 'memory not measured',
  'memory-pressure': 'memory pressure',
  'disk-unmeasured': 'disk not measured',
  'disk-pressure': 'disk pressure',
  'cpu-unmeasured': 'cpu not measured',
  'cpu-pressure': 'cpu pressure',
  'host-slots-unmeasured': 'host slots not measured',
  'host-slots-exhausted': 'host slots exhausted',
};

/** Rejoin command per expired node in a status view, keyed by node id. The
 * profile comes from `nodeProfile` — the full advertised owners, caps and
 * slots, not the scope-filtered view fields — so the hint restores exactly
 * what the node last advertised and never silently drops a scope it joined
 * with. A profile read that fails degrades to the generic rejoin hint rather
 * than failing the status report. */
function expiredRejoinHints(getState: () => NodesState | null, out: Record<string, unknown>): Map<string, string> | undefined {
  const view = out['nodes'];
  if (!Array.isArray(view)) return undefined;
  const expired = (view as { nodeId?: unknown; live?: unknown; fenced?: { capsNeeded?: unknown } }[])
    .filter(n => n.live === false && typeof n.nodeId === 'string');
  if (expired.length === 0) return undefined;
  // One shared snapshot feeds every diagnostic, so each expired node's profile
  // comes from the same read the other hints use instead of a nodeProfile
  // transaction apiece — on the local store every transaction is a lock, a
  // read and a write+fsync. A failed read degrades every profile to null, the
  // same generic rejoin hint a per-node nodeProfile failure produced.
  const state = getState();
  const hints = new Map<string, string>();
  for (const n of expired) {
    const nodeId = n.nodeId as string;
    const rec = state?.nodes.find(r => r.nodeId === nodeId);
    // nodeProfile's exact projection — a record the snapshot cannot find
    // degrades to the generic rejoin hint rather than failing the report.
    // slotsBound is the join/rejoin --slots the profile advertised; the live
    // `slots` is the measured-capped effective bound, so restoring it would
    // pin a beat sample's number (a hold's zero included) as if the operator
    // had chosen it — checkedProfile writes profile.slots back into both.
    const profile = rec === undefined ? null : { owners: [...(rec.owners ?? [])], caps: [...(rec.caps ?? [])],
      ...(rec.slotsBound === undefined ? {} : { slots: rec.slotsBound }) };
    // capsNeeded is the union of caps this node's fenced jobs need that a
    // --caps rejoin could advertise — version-report and lane-plan caps are
    // already excluded upstream, the same set an empty pull's fence note and
    // join's own fenced report name. The row reports those jobs fenced beside
    // this rejoin, so folding them into --caps lets the one command restore
    // the session AND pick the work up, instead of leaving the operator to
    // rejoin a second time for the caps alone. Unioned caps can only widen
    // the advertisement — joinDrops never reads an addition as a drop — and
    // joinHintCommand still strips any join-managed cap that slipped through.
    const needed = Array.isArray(n.fenced?.capsNeeded)
      ? n.fenced.capsNeeded.filter((c): c is string => typeof c === 'string') : [];
    const caps = [...new Set([...(profile?.caps ?? []), ...needed])];
    const hinted = profile === null ? (caps.length ? { caps } : null) : { ...profile, caps };
    // The standalone keep-alive is `join --watch`: a bare join's session dies
    // 30 s after its last beat, so the hint that restores "Phantom running"
    // must also hold the session. This view only renders for the local store —
    // a pool Mac's status delegates before reaching here.
    hints.set(nodeId, joinHintCommand(nodeId, hinted, { watch: true }));
  }
  return hints.size ? hints : undefined;
}

/** nodeId -> the `beat --watch` command that restores routing for a node whose
 * session is live but whose heartbeat is too old for the router (`live` with
 * `routingLive === false`): claim renewals keep `expiresAt` fresh without
 * refreshing `heartbeatAt`, so a node working one claim under `renew --watch`
 * alone reads live in status while the router offers it nothing — the same
 * `heartbeatStale` verdict an empty pull already names. The session comes
 * from one store snapshot, the same read the session-expired and missing-flag
 * fixes already sanction: join and pull print it and the state directory is
 * private, so naming it exposes nothing a local caller could not already
 * read. Undefined when nothing is stale or the store cannot be read — the
 * node line still marks heartbeat-stale either way; only the command is
 * omitted. A gh-advertising node's recovery carries `--probe-auth`, the same
 * flag join's `next` keep-alive adds: a bare `beat --watch` restores the
 * heartbeat but never re-checks the login verdict, so gh jobs would stay
 * fenced on a stale `auth` even after routing returns. */
function staleBeatHints(getState: () => NodesState | null, out: Record<string, unknown>): Map<string, string> | undefined {
  const view = out['nodes'];
  if (!Array.isArray(view)) return undefined;
  const stale = (view as { nodeId?: unknown; live?: unknown; routingLive?: unknown; caps?: unknown }[])
    .filter(n => n.live === true && n.routingLive === false && typeof n.nodeId === 'string');
  if (stale.length === 0) return undefined;
  const state = getState();
  if (state === null) return undefined;
  const hints = new Map<string, string>();
  for (const n of stale) {
    const nodeId = n.nodeId as string;
    const rec = state.nodes.find(r => r.nodeId === nodeId && r.expiresAt > state.observedAt);
    if (rec === undefined) continue;
    const probe = Array.isArray(n.caps) && n.caps.includes('gh') ? ' --probe-auth' : '';
    hints.set(nodeId, `phm node beat --node ${nodeId} --session ${rec.session}${probe} --watch`);
  }
  return hints.size ? hints : undefined;
}

/** nodeId -> the `--probe-auth` beat that re-reports a live gh-advertising
 * node's login verdict when the record says gh jobs cannot route ('missing'
 * or 'unknown'). Routing fences gh jobs on anything but 'ok', and only a beat
 * carrying --probe-auth (or --auth) rewrites the field — a paced beater that
 * joined before `gh auth login` ran, or whose gh login was revoked since,
 * keeps reporting the stale verdict forever. Join names the same fix in its
 * reply, plan's auth fix and `phm nodes doctor` name it for unrouted work,
 * but a node with no gh jobs queued shows only the bare `auth=` word — this
 * names the runnable beat, session included, exactly as staleBeatHints names
 * the restoring beat. Live nodes only: an expired node's rejoin re-derives
 * the verdict through join's own probe. One snapshot read like
 * staleBeatHints; undefined when nothing qualifies or the store cannot be
 * read — the `auth=` word still renders either way. */
function authBeatHints(getState: () => NodesState | null, out: Record<string, unknown>): Map<string, string> | undefined {
  const view = out['nodes'];
  if (!Array.isArray(view)) return undefined;
  const fenced = (view as { nodeId?: unknown; live?: unknown; auth?: unknown; caps?: unknown }[])
    .filter(n => n.live === true && typeof n.nodeId === 'string' &&
      (n.auth === 'missing' || n.auth === 'unknown') &&
      Array.isArray(n.caps) && n.caps.includes('gh'));
  if (fenced.length === 0) return undefined;
  const state = getState();
  if (state === null) return undefined;
  const hints = new Map<string, string>();
  for (const n of fenced) {
    const nodeId = n.nodeId as string;
    const rec = state.nodes.find(r => r.nodeId === nodeId && r.expiresAt > state.observedAt);
    if (rec !== undefined) hints.set(nodeId, `phm node beat --node ${nodeId} --session ${rec.session} --probe-auth`);
  }
  return hints.size ? hints : undefined;
}

/** The queue facts an empty `phm node plan` reply reports, computed once from
 * one snapshot and rendered twice — the text note and the --json `empty`
 * object — so both read the same point in time and can never disagree about
 * why the route set is empty. Null when the snapshot itself cannot be read:
 * the store's failure is not an empty queue, and the note stays the honest
 * "No routable jobs." rather than inventing counts. */
interface PlanEmptyComputation {
  /** Jobs in the requested scopes, any state — 0 is the empty-queue reading. */
  jobs: number;
  /** The scoped jobs' state tally; meaningful only when jobs > 0. */
  counts: { pending: number; running: number; completed: number; withdrawn: number };
  /** "any owner scope" / "owner 'x'" / "owners 'a', 'b'" — the scope phrase. */
  scopeText: string;
  /** The requested scopes, deduped — undefined on a bare plan. */
  requested: readonly string[] | undefined;
  /** Every owner scope the store knows — the does-it-know clause's list. */
  known: string[];
  /** The requested scopes the store does not know. */
  missing: string[];
  /** The scope label the printed join/enqueue commands name. */
  target: string;
  /** No node serves the requested scope(s) — the join-first reading. */
  nodeLess: boolean;
  /** ' --watch' on the standalone registry, '' on a pool witness. */
  watch: string;
}

function planEmptyComputation(getState: () => NodesState | null, owners: readonly string[] | undefined): PlanEmptyComputation | null {
  const state = getState();
  if (state === null) return null;
  // A repeated scope collapses once, the same dedupe view()'s Set applies.
  const requested = owners === undefined ? undefined : [...new Set(owners)];
  const scope = requested === undefined ? undefined : new Set(requested);
  const jobs = state.jobs.filter(j => j.owner && (scope === undefined || scope.has(j.owner)));
  const scopeText = requested === undefined ? 'any owner scope'
    : requested.length === 1 ? `owner '${requested[0]}'`
    : `owners ${requested.map(o => `'${o}'`).join(', ')}`;
  const counts = { pending: 0, running: 0, completed: 0, withdrawn: 0 };
  for (const j of jobs) {
    // A producer withdrawal stores state 'completed' with producerWithdrawn
    // set; status, result and the withdraw verb already project it as
    // withdrawn, so the count names it apart from work a node finished rather
    // than inflating "completed" with jobs that never ran.
    counts[j.state === 'completed' && j.producerWithdrawn === true ? 'withdrawn' : j.state] += 1;
  }
  const known = ownerScopesFromState(state);
  const missing = requested?.filter(o => !known.includes(o)) ?? [];
  const knownRequested = requested?.filter(o => known.includes(o)) ?? [];
  const target = requested === undefined
    ? (known.length === 1 ? known[0]! : '<scope>')
    : requested.length === 1 ? requested[0]!
    : knownRequested[0] ?? (known.length === 1 ? known[0]! : '<scope>');
  // A scope no node record belongs to is the first-run dead end status
  // already names ("Join this computer"): work enqueued under it has nothing
  // to route to until a computer joins, so the reply leads with the join —
  // the standalone --watch keep-alive, bare on a pool witness — and keeps
  // the enqueue line for work meant to wait pending. Belonging mirrors
  // view(): a node serves a scope when its owners list names it, and a bare
  // plan counts every joined node as capacity somewhere. With a scope list
  // the join line fires only when no node serves any requested scope.
  const nodeLess = requested === undefined
    ? state.nodes.length === 0
    : !state.nodes.some(n => n.owners?.some(o => scope!.has(o)));
  const watch = state.pool === undefined ? ' --watch' : '';
  return { jobs: jobs.length, counts, scopeText, requested, known, missing, target, nodeLess, watch };
}

/** Text-only note for an empty `phm node plan`: an empty routes array cannot
 * say whether the scope holds no jobs or jobs that are all claimed or
 * complete, so the note counts them from one snapshot — the same read the
 * status empty-scope hint makes. Scope matching mirrors planRoutes exactly:
 * ownerless legacy jobs never route and are not counted, and plan's --owner
 * takes the same comma-separated scope list join/status/list do — the caller
 * passes the parsed items, undefined when the flag is absent. The counts are
 * point-in-time facts: a job enqueued between the plan and this read still
 * reports honestly. planEmptyJson renders the same computation structured. */
function planEmptyNote(getState: () => NodesState | null, owners: readonly string[] | undefined): string {
  const c = planEmptyComputation(getState, owners);
  if (c === null) return 'No routable jobs.';
  if (c.jobs === 0) {
    // The same unknown-scope guard the status empty-scope hint applies: a
    // mistyped --owner must not be invited to enqueue into a scope fragment
    // no node serves, so the note names the scopes the store does know —
    // gated on a requested member absent from them (a scope with a node
    // and no jobs is legitimate and keeps the plain enqueue line). With no
    // --owner at all, one known scope also replaces the <scope> placeholder
    // with a runnable command. Scopes come from the same shared snapshot as
    // the job count, so the note cannot mix two points in time.
    const hint = c.known.length > 0 && (c.requested === undefined || c.missing.length > 0)
      ? ` This store knows: ${c.known.join(', ')}.` : '';
    const enqueue = `phm node enqueue --job <id> --owner ${c.target}`;
    if (c.nodeLess) {
      return `No jobs queued in ${c.scopeText}.${hint} No node belongs to ${c.scopeText} yet — join this computer first: phm node join --owner ${c.target}${c.watch}. Enqueue one: ${enqueue}`;
    }
    return `No jobs queued in ${c.scopeText}.${hint} Enqueue one: ${enqueue}`;
  }
  const tally = [`${c.counts.pending} pending`, `${c.counts.running} running`, `${c.counts.completed} completed`];
  if (c.counts.withdrawn > 0) tally.push(`${c.counts.withdrawn} withdrawn`);
  return `No routable jobs. ${c.jobs} job(s) in ${c.scopeText}: ${tally.join(', ')}.`;
}

/** The --json half of planEmptyNote: the same computation as a structured
 * `empty` object on the plan envelope, so a scripted first run reads why the
 * route set is empty instead of parsing text — `jobs` counts the scope's
 * queued work of every state and `states` tallies it when any exist (claimed
 * or finished work is not routable), while an empty queue carries the join
 * command a node-less scope needs first plus the enqueue command either way.
 * {unreadable:true} when the snapshot itself failed — unknown stays unknown,
 * never a guessed empty queue. */
function planEmptyJson(getState: () => NodesState | null, owners: readonly string[] | undefined): Record<string, unknown> {
  const c = planEmptyComputation(getState, owners);
  if (c === null) return { unreadable: true };
  if (c.jobs > 0) {
    return { jobs: c.jobs, states: { pending: c.counts.pending, running: c.counts.running,
      completed: c.counts.completed, ...(c.counts.withdrawn > 0 ? { withdrawn: c.counts.withdrawn } : {}) } };
  }
  return { jobs: 0,
    ...(c.nodeLess ? { join: `phm node join --owner ${c.target}${c.watch}` } : {}),
    enqueue: `phm node enqueue --job <id> --owner ${c.target}` };
}

/** jobId -> declared secret NAMES for every queued job that carries them, from
 * one snapshot (the same read planEmptyNote makes). plan routes carry no
 * per-job secrets, so text mode looks a routed job's names up here; only
 * jobIds already in the scope-filtered routes are ever read, so the map can
 * never surface another owner's names. */
function secretsJobNames(getState: () => NodesState | null): Map<string, readonly string[]> {
  const map = new Map<string, readonly string[]>();
  const state = getState();
  if (state === null) return map;
  for (const job of state.jobs) {
    if (job.secrets !== undefined && job.secrets.length > 0) map.set(job.id, job.secrets);
  }
  return map;
}

/** Lanes a bare standalone join advertises from this machine's own sign-ins:
 * the same exit-code-only provider probe a pool worker runs, plus `gh` when
 * the local gh login check passes. Sign-in state is read on this machine only —
 * no credential, token or auth file leaves it. The gh check's own verdict
 * rides along so the join reply can name this machine's login state without
 * paying for a second probe. The per-provider verdicts ride along too: a CLI
 * installed but not signed in never reaches `lanes`, and the reply names it
 * with its login fix instead of letting "no sign-ins" read as "nothing
 * installed". */
async function joinSignInLanes(probeAuth: () => GhAuthVerdict, states?: () => ProviderProbe[]): Promise<{ lanes: string[]; ghAuth: GhAuthVerdict; providers: ProviderProbe[] }> {
  const { probeProviderStates } = await import('../core/drive/nodes/worker.js');
  const ghAuth = probeAuth();
  const providers = (states ?? probeProviderStates)();
  return { lanes: [...providers.filter(p => p.signIn === 'ok').map(p => p.provider), ...(ghAuth === 'ok' ? ['gh'] : [])].sort(), ghAuth, providers };
}

/** nodeId -> advertised agent-CLI caps with no binary on this machine, from one
 * `check` probe over every node's caps (only caps naming a known agent CLI are
 * ever probed, so build/gh/pack/phm caps cost nothing). Returns undefined when
 * nothing is unverified so callers can omit the annotation entirely. */
function statusUnverifiedCaps(
  nodes: readonly { nodeId?: unknown; caps?: unknown }[],
  deps: ProviderBinaryDeps,
  check: (caps: readonly string[], deps: ProviderBinaryDeps) => string[],
): Map<string, string[]> | undefined {
  const all = new Set<string>();
  for (const n of nodes) {
    if (typeof n.nodeId !== 'string' || !Array.isArray(n.caps)) continue;
    for (const c of n.caps) if (typeof c === 'string') all.add(c);
  }
  if (all.size === 0) return undefined;
  const missing = new Set(check([...all], deps));
  if (missing.size === 0) return undefined;
  const out = new Map<string, string[]>();
  for (const n of nodes) {
    if (typeof n.nodeId !== 'string' || !Array.isArray(n.caps)) continue;
    const bad = n.caps.filter((c): c is string => typeof c === 'string' && missing.has(c));
    if (bad.length > 0) out.set(n.nodeId, bad);
  }
  return out.size > 0 ? out : undefined;
}

/** nodeId -> advertised caps whose provider sign-in reads 'failed' on this
 * machine — the live half of the honesty check `unverifiedCaps` runs for a
 * missing binary. Caps are frozen at join and no beat re-probes them, so a
 * node that joined (or re-joined) while codex/claude was signed in keeps the
 * lane advertised after the provider signs out or its token dies: jobs
 * requiring the cap still route to it and the provider CLI refuses at run
 * time — the same dishonest-capacity class `unverified-caps=` names. Status
 * re-runs the join's own exit-code-only probe (allowlisted binaries, status
 * commands, no credential reads), projected through contributorProviderSignIn
 * so this surface and contributor status's `signedOutLanes` spell the same
 * verdicts. One probe covers every node's caps and only providers an
 * advertised cap names are ever spawned — build/gh/pack/custom caps cost
 * nothing, and a scope with no provider caps never pays the probe at all.
 * 'ok' serves, 'unknown' is a check that could not complete and 'absent' is
 * the missing-binary case `unverifiedCaps` already names, so none of them
 * mark — unknown stays unknown, never a guessed stale lane. A standalone
 * registry only ever holds this machine's nodes, so the verdict is exact.
 * Returns undefined when nothing is signed out so callers can omit the
 * annotation entirely. */
async function statusSignedOutCaps(
  nodes: readonly { nodeId?: unknown; caps?: unknown }[],
  states: (() => ProviderProbe[]) | undefined,
): Promise<Map<string, string[]> | undefined> {
  const capsByNode = new Map<string, string[]>();
  const needed = new Set<NodeProvider>();
  for (const n of nodes) {
    if (typeof n.nodeId !== 'string' || !Array.isArray(n.caps)) continue;
    const caps = n.caps.filter((c): c is string => typeof c === 'string');
    capsByNode.set(n.nodeId, caps);
    for (const cap of caps) {
      const provider = providerLaneCap(cap);
      if (provider !== null) needed.add(provider);
    }
  }
  if (needed.size === 0) return undefined;
  const probes = states !== undefined ? states()
    : (await import('../core/drive/nodes/worker.js')).probeProviderStates(undefined, undefined, [...needed]);
  const signIn = contributorProviderSignIn(probes);
  const signedOut = new Set<NodeProvider>();
  for (const provider of needed) {
    if (signIn[provider] === 'signed-out') signedOut.add(provider);
  }
  if (signedOut.size === 0) return undefined;
  const out = new Map<string, string[]>();
  for (const [nodeId, caps] of capsByNode) {
    const marked = signedOutProviderCaps(caps, signedOut);
    if (marked.length > 0) out.set(nodeId, marked);
  }
  return out.size > 0 ? out : undefined;
}

/** nodeId -> the misspelling suggestions `capSpellSuggestions` derives from a
 * node's advertised caps — the same pure vocabulary check the join reply and
 * the enqueue reply run, re-run on every status/list so a `--caps` typo
 * keeps flagging after the one-shot join warning scrolls away. Unlike the
 * live re-checks (unverifiedCaps, signedOutCaps) this reads only the
 * advertised names against the finite known-lane vocabulary — no machine
 * probe — so it is exact for every node in the registry, live or expired
 * (an expired node's profile-restoring rejoin carries the same caps, typo
 * included), and costs nothing. Returns undefined when nothing suggests so
 * callers can omit the annotation entirely. */
async function statusCapSuggestions(
  nodes: readonly { nodeId?: unknown; caps?: unknown }[],
): Promise<Map<string, Record<string, string>> | undefined> {
  const { capSpellSuggestions } = await import('../core/drive/nodes/cap-suggest.js');
  const out = new Map<string, Record<string, string>>();
  for (const n of nodes) {
    if (typeof n.nodeId !== 'string' || !Array.isArray(n.caps)) continue;
    const suggestions = capSpellSuggestions(n.caps.filter((c): c is string => typeof c === 'string'));
    if (Object.keys(suggestions).length > 0) out.set(n.nodeId, suggestions);
  }
  return out.size > 0 ? out : undefined;
}

/** nodeId -> the local-model lane staleness verdict for a live node whose
 * advertised omlx caps the machine's current lane plan no longer produces —
 * the same `localLaneNodeState` read `phm node lanes` prints per node and
 * `phm node contributor status` reports as localLaneState. Caps are
 * join-time state: a node that joined (or re-joined) before local-lanes.json
 * changed, was removed or the plan backed off keeps claiming compute the
 * plan no longer produces, and jobs requiring those caps route to it and
 * fail — the same dishonest-capacity class unverifiedCaps/signedOutCaps
 * name for a missing binary and a dead sign-in. The view's own nodes feed
 * the check (no second store read) and only live sessions annotate: an
 * expired node's recovery re-join already refreshes caps, the same skip
 * contributorLocalLaneStaleness applies. 'differs' (the plan produces a
 * different local-cap set, including caps the record never advertised) and
 * 'stale' (the record still advertises local caps a stable plan produces
 * none of) mark; 'current', 'none' and 'transient' — a passing
 * memory-pressure/telemetry hold where keeping caps is the designed
 * behavior — stay quiet, and a plan probe that cannot run marks nothing:
 * unknown stays unknown, never a guessed stale lane. Returns undefined when
 * nothing is stale so callers can omit the annotation entirely. */
async function statusLaneStale(
  nodes: readonly { nodeId?: unknown; live?: unknown; caps?: unknown }[],
  deps: NodeFleetDeps,
): Promise<Map<string, 'differs' | 'stale'> | undefined> {
  const { probeLocalLanePlan, localLaneCaps, localLaneNodeState } = await import('../core/drive/nodes/local-model-caps.js');
  // probeLocalLanePlan is the never-throw read: a failed plan marks nothing —
  // unknown stays unknown, never a guessed stale lane or a failed status.
  const plan = probeLocalLanePlan(deps.localLanes)?.plan;
  if (plan === undefined) return undefined;
  const out = new Map<string, 'differs' | 'stale'>();
  for (const n of nodes) {
    if (n.live !== true || typeof n.nodeId !== 'string' || !Array.isArray(n.caps)) continue;
    const state = localLaneNodeState(localLaneCaps(n.caps.filter((c): c is string => typeof c === 'string')), plan);
    if (state === 'differs' || state === 'stale') out.set(n.nodeId, state);
  }
  return out.size > 0 ? out : undefined;
}

/** nodeId -> the advertised local-model caps a live node claims while the
 * machine's oMLX endpoint probe proved nothing is listening — the
 * liveness half of the honesty check statusLaneStale runs for plan drift.
 * The plan staying current says nothing about the server: caps are
 * join-time state and `omlx serve` can stop (or never have started) long
 * after the join — including under a transient hold that correctly keeps
 * the caps — so a node advertising omlx lanes reads ready while jobs
 * requiring them route to it and fail at run time: the same
 * dishonest-capacity class unverifiedCaps/signedOutCaps/laneStale name.
 * The probe is the same loopback GET `phm node lanes`, the join reply and
 * contributor status's localLanes/localLaneEndpoint reads pay (2 s
 * ceiling), run once per status/list and only when a live node actually
 * advertises a local-model cap — a registry with none never pays it, and
 * 'up'/'unknown' mark nothing: unknown stays unknown, never a guessed
 * dead lane. Only live sessions annotate, the same skip statusLaneStale
 * applies — an expired node's recovery re-join refreshes caps regardless.
 * A standalone registry only ever holds this machine's nodes, so the
 * loopback verdict is exact for them; the caller skips a pool witness
 * store the way localLaneNodeReports does, whose member nodes' endpoints
 * live on their own machines. Returns undefined when the endpoint is not
 * proven down or nothing advertises local caps, so callers can omit the
 * annotation entirely. */
async function statusOmlxEndpoint(
  nodes: readonly { nodeId?: unknown; live?: unknown; caps?: unknown }[],
  deps: NodeFleetDeps,
): Promise<Map<string, { caps: string[]; cli?: OmlxCliState }> | undefined> {
  const { isLocalModelCap } = await import('../core/local-runtime/omlx/models.js');
  const { localLaneCaps, probeOmlxCli, probeOmlxEndpoint } = await import('../core/drive/nodes/local-model-caps.js');
  const liveLocal = nodes.filter(n => n.live === true && typeof n.nodeId === 'string' && Array.isArray(n.caps)
    && n.caps.some(c => typeof c === 'string' && isLocalModelCap(c)));
  if (liveLocal.length === 0) return undefined;
  // probeOmlxEndpoint is the never-throw read: a failed probe marks
  // nothing — unknown stays unknown, never a guessed dead lane or a
  // failed status.
  let endpoint: Awaited<ReturnType<typeof probeOmlxEndpoint>>;
  try { endpoint = await probeOmlxEndpoint(deps.localLanes?.endpoint); } catch { return undefined; }
  if (endpoint !== 'down') return undefined;
  // The proven-down fix depends on whether the `omlx` CLI itself resolves —
  // paid once here, shared by every annotated node, and only on 'down'.
  let cli: OmlxCliState | undefined;
  try { cli = probeOmlxCli(deps.localLanes?.cli); } catch { /* annotation only */ }
  const out = new Map<string, { caps: string[]; cli?: OmlxCliState }>();
  for (const n of liveLocal) {
    const caps = localLaneCaps((n.caps as unknown[]).filter((c): c is string => typeof c === 'string'));
    if (caps.length > 0) out.set(n.nodeId as string, { caps, ...(cli === undefined ? {} : { cli }) });
  }
  return out.size > 0 ? out : undefined;
}

/** nodeId -> the agent CLIs installed on this machine that the node's
 * advertised caps do not cover, plus the command that advertises them.
 * unverifiedCaps names the inverse — an advertised cap with no binary —
 * but caps are join-time state in both directions: a CLI installed (or
 * first noticed) after the join leaves real capacity unadvertised while
 * `phm nodes doctor` and contributor status already name it, and a status
 * read that only re-checks advertised caps would never say so. The keep-set
 * is joinHintCommand's rule — the record's advertised profile minus the
 * join-managed version and lane-plan caps — unioned with the missing CLIs
 * and the fenced capsNeeded an expired rejoin already folds in, so the
 * printed command restores the whole profile and adds the lanes in one
 * paste. A live node takes the leave+rejoin pair caps are join-time state
 * for (the same recovery capsRejoinFix prints); an expired node the same
 * `join --watch` the rejoin hint prints — with the CLIs folded into --caps
 * it supersedes that hint, so the caller drops the duplicate rather than
 * printing two joins differing only in the caps list. `installed` is the
 * caller's resolved installedAgentClis read (empty when the machine probe
 * is stubbed). Returns undefined when nothing is unadvertised so callers
 * can omit the annotation entirely. */
function statusUnadvertisedClis(
  state: NodesState,
  nodes: readonly {
    nodeId?: unknown; live?: unknown; session?: unknown; caps?: unknown;
    fenced?: { capsNeeded?: unknown };
  }[],
  installed: readonly string[],
): Map<string, { clis: string[]; fix: string }> | undefined {
  if (installed.length === 0) return undefined;
  const out = new Map<string, { clis: string[]; fix: string }>();
  for (const n of nodes) {
    if (typeof n.nodeId !== 'string' || !Array.isArray(n.caps)) continue;
    const nodeId = n.nodeId;
    const rec = state.nodes.find(r => r.nodeId === nodeId);
    const advertised = n.caps.filter((c): c is string => typeof c === 'string');
    const missing = installed.filter(c => !advertised.includes(c));
    if (missing.length === 0) continue;
    // A live node's fix opens with leave, which needs the live session —
    // the view carries it, the record confirms it is still unexpired. A
    // live row without one cannot be named safely (a bare join would refuse
    // node-live), so it stays unannotated rather than printing a fix that
    // dead-ends.
    const session = typeof n.session === 'number' ? n.session
      : rec !== undefined && rec.expiresAt > state.observedAt ? rec.session : undefined;
    if (n.live === true && session === undefined) continue;
    const needed = Array.isArray(n.fenced?.capsNeeded)
      ? n.fenced.capsNeeded.filter((c): c is string => typeof c === 'string') : [];
    const caps = [...new Set([...advertised, ...missing, ...needed])];
    // rec.owners is the record's full scope set — the view's owners are
    // filtered to the requested --owner scopes, so reading them here could
    // silently drop a scope the node joined with. A missing record degrades
    // to joinHintCommand's --owner <scope> placeholder, never an invented
    // or narrowed scope.
    const profile = { owners: [...(rec?.owners ?? [])], caps,
      ...(rec?.slotsBound === undefined ? {} : { slots: rec.slotsBound }) };
    const join = joinHintCommand(nodeId, profile, { watch: true });
    const fix = n.live === true
      ? `leave and rejoin advertising them: phm node leave --node ${nodeId} --session ${session}; then rejoin with: ${join}`
      : `rejoin advertising them: ${join}`;
    out.set(nodeId, { clis: missing, fix });
  }
  return out.size > 0 ? out : undefined;
}

/** `--task-file <path>` (`-` reads stdin) is the whole-text spelling of the
 * --task-part/--task-sha256 pair: the source's text becomes the embedded task
 * the store already transports, so an enqueue caller never computes the
 * digest or splits parts by hand. It is resolved here — before flag parsing,
 * on both the standalone and pool paths — into the same --task-part args the
 * wire already carries, so runNodeFleet and the SSH endpoint see no new flag.
 * The produced args go through parseNodeFleetFlags and the store's own
 * validation unchanged; only the file read and the digest live here. */
async function readTaskFileStdin(): Promise<string> {
  if (process.stdin.isTTY) throw new Error('stdin is a terminal');
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

const TASK_FILE_FLAG = '--task-file';
const TASK_PART_FLAGS = ['--task-part', '--task-sha256'];
const hasTaskPartFlag = (arg: string): boolean => TASK_PART_FLAGS.some(f => arg === f || arg.startsWith(`${f}=`));

async function resolveEnqueueTaskFile(args: string[], readStdin: () => Promise<string>): Promise<string[]> {
  const hits = args.flatMap((a, i) => (a === TASK_FILE_FLAG || a.startsWith(`${TASK_FILE_FLAG}=`)) ? [i] : []);
  if (hits.length === 0) return args;
  if (hits.length > 1) {
    throw new UsageError('duplicate-flag', '--task-file was given more than once.',
      'Pass it once, or use --task-part/--task-sha256 for parts you assembled yourself. Run: phm node --help');
  }
  const i = hits[0]!;
  const arg = args[i]!;
  const inline = arg.startsWith(`${TASK_FILE_FLAG}=`) ? arg.slice(TASK_FILE_FLAG.length + 1) : undefined;
  const value = inline ?? args[i + 1];
  if (value === undefined || value === '' || (inline === undefined && value.startsWith('--'))) {
    throw new UsageError('missing-value', '--task-file needs a path, or - to read the task from stdin.', 'Run: phm node --help');
  }
  // The flag and its separate value (when not --task-file=<path>) are the only
  // argv slots this rewrite owns; a --task-part/--task-sha256 anywhere else
  // would give the job two task texts, so the mix is refused by name.
  const consumed = new Set(inline === undefined ? [i, i + 1] : [i]);
  if (args.some((a, j) => !consumed.has(j) && hasTaskPartFlag(a))) {
    throw new UsageError('conflicting-task', '--task-file cannot be combined with --task-part or --task-sha256: both name the embedded task text.',
      'Use --task-file for the whole text, or the --task-part/--task-sha256 pair for parts you assembled yourself. Run: phm node --help');
  }
  let text: string;
  if (value === '-') {
    if (process.stdin.isTTY) {
      throw new UsageError('bad-task-file', '--task-file - reads the task from stdin, but stdin is a terminal.',
        'Pipe the task text in, or pass a file path. Run: phm node --help');
    }
    try { text = await readStdin(); }
    catch { throw new UsageError('bad-task-file', 'Could not read the task from stdin.', 'Pipe the task text on stdin, or pass a file path. Run: phm node --help'); }
  } else {
    try { text = await readFile(value, 'utf8'); }
    catch { throw new UsageError('bad-task-file', `Cannot read the task file ${JSON.stringify(value)}.`, 'Check the path exists and is readable, or pass - to read stdin. Run: phm node --help'); }
  }
  let packed: string[];
  try { packed = nodeTaskArgs(embeddedTaskFromText(text)); }
  catch (error) {
    const reason = error instanceof Error && error.message.startsWith('Invalid embedded node task') ? error.message : 'Invalid embedded node task.';
    throw new UsageError('bad-task', reason, 'Pass non-empty task text of at most 16 KiB with no secret-shaped strings. Run: phm node --help');
  }
  return [...args.filter((_, j) => !consumed.has(j)), ...packed];
}

function text(verb: string, out: Record<string, unknown>, notes?: {
  rejoin?: ReadonlyMap<string, string>;
  drift?: SelfUpdatePlan;
  knownScopes?: readonly string[];
  /** status/list text: the requested --owner scopes the store does not know
   * (`missing`), beside every scope it does (`known`) — the mixed-scope
   * correction for a view that is not empty, where the all-empty
   * knownScopes hint cannot fire. */
  unknownScopes?: { missing: readonly string[]; known: readonly string[] };
  planEmpty?: string;
  /** plan text: the --owner scopes the store does not know, as the same
   * does-not-know line status/list print for unknownScopes — appended after
   * the routes, or after the empty note when that note counted jobs rather
   * than naming the store's scopes itself. */
  planScopeNote?: string;
  /** plan text: planEmpty's "This store knows" clause already fired, so the
   * missing-scope line would only repeat it. */
  planEmptyNamedScopes?: boolean;
  /** nodeId -> advertised agent-CLI caps with no binary on this machine, live-checked. */
  unverifiedCaps?: ReadonlyMap<string, readonly string[]>;
  /** nodeId -> advertised caps whose provider sign-in reads 'failed' on this
   * machine, live-probed — the sign-in half of the unverifiedCaps honesty
   * check. */
  signedOutCaps?: ReadonlyMap<string, readonly string[]>;
  /** nodeId -> the agent CLIs installed on this machine that the node's
   * advertised caps do not cover, plus the rejoin (leave+rejoin when live)
   * that advertises them — the inverse of unverifiedCaps, live-probed like
   * the join's installedClis read. */
  unadvertisedClis?: ReadonlyMap<string, { clis: readonly string[]; fix: string }>;
  /** nodeId -> the capSpellSuggestions map for advertised caps that near-miss
   * a known lane spelling — the pure re-run of the join reply's one-shot
   * capSuggestions warning. */
  capSuggestions?: ReadonlyMap<string, Record<string, string>>;
  /** nodeId -> the local-model lane staleness verdict ('differs'/'stale')
   * for a live node whose advertised omlx caps the current lane plan no
   * longer produces — the same read `phm node lanes` prints per node. */
  laneStale?: ReadonlyMap<string, 'differs' | 'stale'>;
  /** nodeId -> the advertised local-model caps a live node claims while the
   * machine's oMLX endpoint probe read 'down' — the liveness half of the
   * local-lane honesty check, independent of the plan-drift laneStale
   * verdict — plus the oMLX CLI verdict the proven-down fix reads ('missing'
   * upgrades it to install-then-serve). */
  laneEndpoint?: ReadonlyMap<string, { caps: readonly string[]; cli?: OmlxCliState }>;
  /** nodeId -> the beat --watch command restoring routing for a session-live
   * node whose heartbeat went stale; absent entries still mark heartbeat-stale
   * on the node line, only the command is omitted. */
  staleBeats?: ReadonlyMap<string, string>;
  /** nodeId -> the --probe-auth beat re-reporting a live gh-advertising
   * node's login verdict; only 'missing'/'unknown' auth records qualify. */
  authBeats?: ReadonlyMap<string, string>;
  /** status/list text: nodeIds the router's unscoped plan assigns work — the
   * same planRoutes read the --json `pull` field and `phm node pull` run, so a
   * node line names its claim command exactly when pull returns work. */
  pullNodes?: ReadonlySet<string>;
  /** jobId -> declared secret NAMES for queued jobs that carry them; plan routes
   * lack per-job secrets, so text mode looks them up here. Only jobIds already
   * in the scope-filtered routes are ever read. */
  secretsJobs?: ReadonlyMap<string, readonly string[]>;
  /** The join's --watch interval when it ran under --watch: the keep-alive line then says the watch is already running instead of reading as a second step. */
  joinWatchEverySeconds?: number;
}): string {
  if (verb === 'join') {
    // Join is the first command every new node runs; its text answer is a
    // sentence, not the key:value dump, and it states the 30-second session
    // expiry the keep-alive exists to beat (docs/add-a-computer.md). The
    // last line names the standalone registry's boundary: this store is
    // private to this machine, so the node only ever sees jobs enqueued here.
    const owners = out['owners'] as string[];
    const caps = out['caps'] as string[];
    // A join --watch already holds the session with the same beat watch the
    // `next` command names, so its keep-alive line says the watch is running
    // rather than reading as a step the operator still owes; the command
    // stays as the standalone/restart form either way.
    const watchEvery = notes?.joinWatchEverySeconds;
    const lines = [
      `Joined ${String(out['nodeId'])} as session ${String(out['session'])} for ${owners.length === 1 ? 'owner' : 'owners'} ${owners.join(', ')} (caps: ${caps.join(', ') || 'none'}).`,
      watchEvery === undefined
        ? 'The session expires 30 seconds after the last beat. Keep it live:'
        : `The session expires 30 seconds after the last beat. This join's --watch is already beating every ${watchEvery} s to keep the session live (Ctrl-C stops it); the same keep-alive standalone:`,
      `  ${String(out['next'])}`,
      'This registry is local to this machine — the node sees only jobs enqueued on this computer; other machines cannot see it. A shared queue needs the SSH pool (docs/NODES.md; join commands: docs/AGENT-NETWORK.md).',
      // The SSH pool is computers the operator controls; shared *public* work
      // is the planned contributor fleet — name it with its honest status so
      // an outside machine's first join does not read the pool pointer as the
      // only shared-work path. `phm node contributor` prints the plan and the
      // paths that work today; the broker is not deployed. The work-discovery
      // command rides the same line — the --json reply carries it as
      // contributorFleet.workDiscovery — so text mode names where the
      // pickable starter work is listed, not only where the plan lives. The
      // readiness command rides it too — contributorFleet.readiness — so text
      // mode names the deployed "can this machine contribute" check the plan's
      // not-deployed verbs cannot.
      'Shared public work is the planned contributor fleet — not deployed: `phm node contributor` prints its plan and the paths that work today; `phm fleet supply --contributor` lists the open starter work; `phm node contributor status` reports this machine\'s contributor readiness.',
      // The standalone join just proved this machine can hold a session; the
      // guided exercise that follows — verify, enqueue, plan and pull a job on
      // this computer — lives in add-a-computer.md, the doc this output's
      // expiry and boundary lines were written from. Every other guide this
      // reply cites (NODES.md, AGENT-NETWORK.md) is named inline; the
      // first-run walkthrough is the one a new contributor needs and was the
      // only one never pointed at from the CLI.
      'Guided first-run walkthrough — verify, enqueue, plan and pull a job on this computer: docs/add-a-computer.md.',
    ];
    // A join into a scope already holding routable work names the count and
    // the pull that takes the next job — the reply otherwise stops at "stay
    // live" and leaves a first-run node to discover `phm node plan` itself.
    // routedJobs is the router's assignment to this node, so the number is
    // what `phm node pull` can actually hand out, not a queue-size guess; it
    // rides --json too, absent when nothing routes here.
    const routedJobs = typeof out['routedJobs'] === 'number' && out['routedJobs'] > 0 ? out['routedJobs'] : 0;
    if (routedJobs > 0) {
      lines.push(`${routedJobs} ${routedJobs === 1 ? 'job routes' : 'jobs route'} to this node — pull the next one:`);
      lines.push(`  phm node pull --node ${String(out['nodeId'])} --session ${String(out['session'])}`);
    }
    // routedJobs counts only what routes here, so a join into a scope already
    // holding routable work the new caps cannot take reads exactly like an
    // empty queue. `fenced` is the complement an empty pull, a beat and
    // status already report — the scoped jobs this advertisement cannot take,
    // broken down by fence kind — so the first command a node runs says work
    // is waiting on a lane it lacks, not that the queue is empty. The caps a
    // --caps re-join could advertise get the same leave-then-rejoin command
    // capSpellSuggestions prints: caps are join-time state, so adding them
    // takes leave + join with the unioned set. Absent while zero, matching
    // pull/beat; --json carries the same object.
    const fenced = out['fenced'] as { jobs?: unknown; caps?: unknown; auth?: unknown; declined?: unknown; capsNeeded?: unknown; capsLanePlan?: unknown; capsVersion?: unknown } | undefined;
    const fJobs = typeof fenced?.jobs === 'number' ? fenced.jobs : 0;
    if (fJobs > 0) {
      const fCaps = typeof fenced?.caps === 'number' ? fenced.caps : 0;
      const fAuth = typeof fenced?.auth === 'number' ? fenced.auth : 0;
      const fDeclined = typeof fenced?.declined === 'number' ? fenced.declined : 0;
      const fNeeded = Array.isArray(fenced?.capsNeeded) ? fenced.capsNeeded.filter((c): c is string => typeof c === 'string') : [];
      // capsLanePlan names the local-model caps capsNeeded excludes — the
      // lane plan owns them, so they never join the --caps re-join union
      // below; the fix is `phm node lanes`, named on its own line.
      const fLanePlan = Array.isArray(fenced?.capsLanePlan) ? fenced.capsLanePlan.filter((c): c is string => typeof c === 'string') : [];
      // capsVersion names the build caps capsNeeded excludes the same way —
      // join re-derives the `phm-<version>` marker from the running build, so
      // no --caps paste serves them; the fix is running that build.
      const fVersion = Array.isArray(fenced?.capsVersion) ? fenced.capsVersion.filter((c): c is string => typeof c === 'string') : [];
      const kinds = [
        fCaps > 0 ? `${fCaps} need${fCaps === 1 ? 's' : ''} caps this node does not advertise${fNeeded.length ? ` (${fNeeded.join(', ')})` : ''}` : null,
        fAuth > 0 ? `${fAuth} need${fAuth === 1 ? 's' : ''} gh auth this node has not proven ok` : null,
        fDeclined > 0 ? `${fDeclined} ${fDeclined === 1 ? 'was' : 'were'} declined by this session` : null,
      ].filter((c): c is string => c !== null);
      lines.push(`${fJobs} scoped job${fJobs === 1 ? '' : 's'} cannot run here${kinds.length ? ` — ${kinds.join('; ')}` : ''}.`);
      if (fLanePlan.length > 0) {
        lines.push(`Local-model lane caps ${fLanePlan.join(', ')} are plan-owned — \`phm node lanes\` names the re-join that advertises them; a \`--caps\` paste cannot.`);
      }
      if (fVersion.length > 0) {
        lines.push(`Build caps ${fVersion.join(', ')} name a phm build, not a --caps choice — the node must run that version (\`phm node self-update\`).`);
      }
      if (fNeeded.length > 0) {
        const all = [...new Set([...caps, ...fNeeded])].sort();
        // The re-join keeps this join's whole profile — owners, the unioned
        // caps and the --slots bound — the same merge dropped.restore and the
        // capsHint re-join apply, so it can never silently drop a bound the
        // node already served.
        const joinSlots = out['slots'] as number | undefined;
        lines.push('To advertise them too, leave and re-join:',
          `  phm node leave --node ${String(out['nodeId'])} --session ${String(out['session'])}`,
          `  ${joinHintCommand(String(out['nodeId']), { owners, caps: all,
            ...(joinSlots === undefined ? {} : { slots: joinSlots }) }, { watch: true })}`);
      }
    }
    // routedJobs names real work already routed to this node; its absence —
    // the common first run on an empty scope — leaves tryJob as the runnable
    // proof the node takes work: the same enqueue→plan→pull loop
    // docs/add-a-computer.md walks, with this join's scope and session filled
    // in. plan names the node the job actually routes to (this one in the
    // single-node case), so the printed pull is the default, not a promise.
    const tryJob = out['tryJob'] as { enqueue?: unknown; plan?: unknown; pull?: unknown } | undefined;
    if (tryJob !== undefined) {
      const cmds = [tryJob.enqueue, tryJob.plan, tryJob.pull].filter((c): c is string => typeof c === 'string');
      if (cmds.length === 3) {
        lines.push('Prove the loop end to end — enqueue a job, plan its route, then pull it (plan names the node it lands on):',
          ...cmds.map(c => `  ${c}`));
      }
    }
    // The local-lanes.json diagnostic has three shapes: 'invalid' (the node
    // joined without its lane caps — name the broken file), 'advertised' (the
    // plan merged omlx caps — name the model and slots behind them, then what
    // the endpoint probe could prove: 'down' means nothing is listening, so
    // the caps cannot serve jobs until `omlx serve` runs) and 'held' (the file
    // enables lanes but the plan backs off — name the plan's own reason).
    const lanes = out['localLanes'] as {
      state?: unknown; error?: unknown; fix?: unknown;
      model?: unknown; slots?: unknown; caps?: unknown; endpoint?: unknown; cli?: unknown; reason?: unknown;
    } | undefined;
    if (lanes?.state === 'advertised') {
      const laneCaps = Array.isArray(lanes.caps) ? lanes.caps.filter((c): c is string => typeof c === 'string') : [];
      const model = typeof lanes.model === 'string' ? lanes.model : null;
      const slots = typeof lanes.slots === 'number' && Number.isSafeInteger(lanes.slots) ? lanes.slots : null;
      const picked = [model, slots === null ? null : `${slots} slot${slots === 1 ? '' : 's'}`].filter((p): p is string => p !== null).join(', ');
      lines.push(`Local model lanes advertised: ${laneCaps.join(', ') || 'omlx'}${picked ? ` — ${picked}` : ''}.`);
      // cli narrows to the reply's own vocabulary; anything else reads as an
      // unprobed check, which keeps the serve remedy.
      const laneCli = lanes.cli === 'installed' || lanes.cli === 'missing' || lanes.cli === 'unknown' ? lanes.cli : undefined;
      if (lanes.endpoint === 'down') {
        lines.push(`No oMLX server answered on this machine — the advertised omlx caps cannot serve jobs ${omlxEndpointFix(laneCli)} (docs/OMLX-SMALL-MACS.md).`);
      } else if (lanes.endpoint === 'unknown') {
        lines.push('The oMLX endpoint check did not complete — the advertised omlx caps stay unverified until `omlx serve` answers (docs/OMLX-SMALL-MACS.md).');
      } else if (lanes.endpoint === 'up') {
        lines.push('oMLX answered on this machine — the advertised omlx caps can serve jobs.');
      }
    } else if (lanes?.state === 'held') {
      const reason = typeof lanes.reason === 'string' ? lanes.reason : 'the lane plan backed off';
      lines.push(`Local model lanes are enabled but not advertised: ${reason}. \`phm node lanes\` shows the plan.`);
    } else if (typeof lanes?.error === 'string') {
      const fix = typeof lanes.fix === 'string' ? lanes.fix : 'Run: phm node lanes';
      lines.push(`Local model lanes not advertised: ${lanes.error}. ${fix}`);
    }
    // A re-join replaces the whole advertised profile, so owners, caps or the
    // --slots bound the last join carried but this one did not are gone —
    // silently, unless the reply names them. `dropped` rides the reply only
    // when something was actually lost; `restore` is the re-join that keeps
    // this join's profile and adds the dropped pieces back.
    const dropped = out['dropped'] as { owners?: string[]; caps?: string[]; slots?: number; restore?: string } | undefined;
    if (dropped !== undefined) {
      const lost = [
        dropped.owners?.length ? `owner scopes ${dropped.owners.join(', ')}` : null,
        dropped.caps?.length ? `caps ${dropped.caps.join(', ')}` : null,
        dropped.slots !== undefined ? `the --slots ${dropped.slots} bound` : null,
      ].filter((part): part is string => part !== null);
      lines.push(`This join replaces the profile the node last advertised and drops ${lost.join('; ')}. Name them again to keep them:`,
        `  ${String(dropped.restore)}`);
    }
    // A bare join advertises whatever this machine's sign-ins support; name
    // the detected set so the caps line never reads as a choice the operator
    // made, and point at --caps for a different advertisement. An empty probe
    // is the first-run case that matters most: the node advertises no sign-in
    // lanes, so say that and name the way to give it some instead of letting
    // `caps: phm-<version>` read as a working advertisement.
    const auto = out['autoCaps'] as string[] | undefined;
    if (auto !== undefined) {
      lines.push(auto.length
        ? `Caps auto-detected from this machine's sign-ins: ${auto.join(', ')}. Pass --caps to advertise a different set.`
        : 'No codex, claude or gh sign-ins detected on this machine — the join advertises no sign-in lanes. Sign in to one and join again, or pass --caps to advertise lanes yourself — it accepts any capability name, and auto-detect probes only the codex, claude and gh sign-ins.');
    }
    // The lane probe says this machine could serve local-model caps but has
    // no local-lanes.json yet: name the one command that enables them, the
    // sign-in-free compute path neither the sign-in probes nor --caps can
    // reach. Present only when --init is the actual fix — a configured,
    // disabled or malformed file, and a non-Mac plan, carry no hint.
    const laneInit = out['localLaneInit'];
    if (typeof laneInit === 'string') {
      lines.push(`This machine can also serve local model lanes with no provider sign-in — \`${laneInit}\` writes the starter config (docs/OMLX-SMALL-MACS.md).`);
    }
    // The bare join's installed-CLI probe names the community agent CLIs the
    // sign-in probe does not cover, so a member whose tools are aider, gemini
    // or the other measured harnesses sees concrete --caps names instead of a
    // dead end. File presence only — "installed" never claims a sign-in, and
    // --caps replaces the whole advertisement. The suggested command keeps the
    // sign-in lanes only when the probe found some: an empty autoCaps means
    // there is nothing to keep, and saying so would contradict the line above.
    const installed = out['installedClis'] as string[] | undefined;
    if (installed !== undefined && installed.length > 0) {
      const all = [...new Set([...(auto ?? []), ...installed])].sort();
      const keep = auto !== undefined && auto.length > 0;
      lines.push(`Agent CLIs installed on this machine that --caps can advertise: ${installed.join(', ')}. Installed is not signed in — each CLI still needs its own login. --caps replaces the whole set, so ${keep ? 'to keep the sign-in lanes too' : 'to advertise them'}:`);
      // The re-join is paste-ready like every other join fix (dropped.restore,
      // the route caps fix): --watch holds the standalone session live — this
      // reply only prints on the non-pool path, where join --watch is the
      // documented keep-alive — and join re-derives the version cap and the
      // local-lane caps, so the hint carries only the caps the operator chose.
      const joinSlots = out['slots'] as number | undefined;
      lines.push(`  ${joinHintCommand(String(out['nodeId']), { owners, caps: all,
        ...(joinSlots === undefined ? {} : { slots: joinSlots }) }, { watch: true })}`);
    }
    // A provider CLI whose sign-in state needs a fix is named with its
    // verdict and fix: on a bare join every non-ok provider never reached
    // autoCaps — the probe dropped it silently, so name it before "no
    // sign-ins detected" reads as "nothing installed"; on an explicit
    // --caps naming a provider lane the cap may already advertise a CLI
    // that cannot serve, so the fix is the login itself rather than
    // another join. 'signed-out' is the CLI's own refusal; 'unknown' is a
    // check that could not complete — never a verdict; 'absent' is no
    // allowlisted binary — the install gap, whose fix names the provider's
    // login command for after the install. Either way caps are advertised
    // at join time only, so a provider the advertisement does not claim
    // still gets the re-join hint. An absent provider the caps DO claim
    // never reaches the map — unverifiedCliCaps already named that missing
    // binary — so 'absent' here always means unclaimed.
    const providerSignIn = out['providerSignIn'] as Record<string, string> | undefined;
    if (providerSignIn !== undefined) {
      for (const [provider, verdict] of Object.entries(providerSignIn)) {
        const login = (PROVIDER_LOGIN_COMMANDS as Readonly<Record<string, string>>)[provider] ?? `${provider} login`;
        if (verdict === 'absent') {
          lines.push(auto === undefined
            ? `${provider} is not installed on this machine — install it, run \`${login}\`, then re-join with --caps naming it to advertise its lane.`
            : `${provider} is not installed on this machine — install it, run \`${login}\` and join again so its lane is advertised.`);
          continue;
        }
        if (auto === undefined) {
          const claimed = caps.some(cap => providerLaneCap(cap) === provider);
          if (verdict === 'signed-out') {
            lines.push(claimed
              ? `${provider} is installed but not signed in — run \`${login}\` here; jobs that need it will fail until it signs in.`
              : `${provider} is installed but not signed in — run \`${login}\` here, then re-join with --caps naming it to advertise its lane.`);
          } else {
            lines.push(claimed
              ? `${provider} is installed but its sign-in check could not complete — jobs that need it may fail; if it is signed out run \`${login}\` and re-join.`
              : `${provider} is installed but its sign-in check could not complete — its lane is not advertised; if it is signed out run \`${login}\` and re-join naming it in --caps.`);
          }
        } else {
          lines.push(verdict === 'signed-out'
            ? `${provider} is installed but not signed in — run \`${login}\` here, then join again so its lane is advertised.`
            : `${provider} is installed but its sign-in check could not complete — its lane is not advertised; if it is signed out run \`${login}\` and join again.`);
        }
      }
    }
    // gh is advertised but this machine's login is not verified ok: name the
    // state and the fix at join — where `gh auth login` is still cheap —
    // because routing refuses gh jobs until a --probe-auth beat reports ok,
    // and the first unrouted plan would otherwise be the first place the
    // mismatch surfaces. 'ok' stays quiet: the caps line already carries it.
    const ghAuth = out['ghAuth'];
    if (ghAuth === 'missing') {
      lines.push('gh is advertised but gh reports no login on this machine — gh jobs will not route here until `gh auth login` runs and a --probe-auth beat reports ok.');
    } else if (ghAuth === 'unknown') {
      lines.push('gh is advertised but this machine could not check its gh login — gh jobs route only while a --probe-auth beat reports ok; install gh from https://cli.github.com and run `gh auth login` if it is missing.');
    }
    // The bare join probed gh even when the verdict kept the lane out of the
    // advertisement — only an 'ok' sign-in advertises it — so a missing,
    // absent or unverifiable login would otherwise read as "no gh sign-in
    // detected". ghSignIn carries that skipped verdict in the probe's wide
    // vocabulary: 'missing' means gh ran and reported no login (it is
    // installed), 'absent' means no gh binary resolved on PATH or at the
    // checked install paths — a completed check whose fix names the install
    // outright — and 'unknown' means the check itself could not complete —
    // never a verdict either way.
    const ghSignIn = out['ghSignIn'];
    if (ghSignIn === 'missing') {
      lines.push('gh is installed but reports no login on this machine, so the gh lane is not advertised — run `gh auth login`, then join again so gh jobs can route here.');
    } else if (ghSignIn === 'absent') {
      lines.push('gh is not installed on this machine, so the gh lane is not advertised — install gh from https://cli.github.com, run `gh auth login`, then join again so gh jobs can route here.');
    } else if (ghSignIn === 'unknown') {
      lines.push('This machine could not check its gh login, so the gh lane is not advertised — install gh from https://cli.github.com and run `gh auth login` if needed, then join again.');
    }
    // An explicit --caps names agent CLIs this machine may not have: the
    // reply checked file presence at the allowlisted install paths and names
    // the caps it could not back, because jobs requiring them will route here
    // and cannot run. Presence only — a miss is "not where Phantom looks",
    // never proof the lane is unservable, so the join still stands.
    const unverified = out['unverifiedCaps'] as string[] | undefined;
    if (unverified !== undefined && unverified.length > 0) {
      lines.push(`Advertised caps with no agent CLI found on this machine: ${unverified.join(', ')} — jobs that require them will route here and cannot run until the CLI is installed (or rejoin without the cap).`);
    }
    // Advertised pack caps claim an automated runner — only the SSH pool's
    // `phm node worker` has one, and this reply only prints on the
    // standalone registry, so pack jobs route here for a manual
    // pull/complete: an embedded-task pack like codex-file finishes by
    // hand; a runner-contract pack releases instead. packCaps names the
    // advertised set; the join stands (caps are open) but the reply does
    // not read as verified runner capacity.
    const packCaps = out['packCaps'] as string[] | undefined;
    if (packCaps !== undefined && packCaps.length > 0) {
      lines.push(`Advertised pack caps claim an automated runner — only the SSH pool's \`phm node worker\` has one, so on this standalone registry pack jobs route here for manual pull/complete: an embedded-task pack like codex-file finishes by hand; a runner-contract pack releases instead (${packCaps.join(', ')}).`);
    }
    // A --caps name that near-misses a known lane advertises a capability no
    // job requires — the join stands (names are open) but the intended lane
    // silently takes no work. capSpellSuggestions names each suspect's likely
    // spelling; the fix is the same leave+rejoin every profile change takes,
    // with the corrected caps already swapped in.
    const suggestions = out['capSuggestions'] as Record<string, string> | undefined;
    if (suggestions !== undefined && Object.keys(suggestions).length > 0) {
      const pairs = Object.entries(suggestions).map(([typed, fix]) => `'${typed}' looks like '${fix}'`).join(', ');
      lines.push(`Advertised caps that look like misspellings of known lanes: ${pairs} — a job requiring the corrected name will not route here; if one was meant, leave and re-join with --caps naming it (capability names are open, so the join stands as typed).`);
      const corrected = caps.map(cap => suggestions[cap] ?? cap);
      lines.push(`  phm node leave --node ${String(out['nodeId'])} --session ${String(out['session'])}`,
        `  ${joinHintCommand(String(out['nodeId']), { owners, caps: corrected }, { watch: true })}`);
    }
    // join manages the phm-<version> build stamp — it always reports this
    // build's own version, so a --caps spelling it did not carry is named
    // rather than silently dropped: the same adjusted-input honesty
    // unverifiedCaps and capSuggestions give. The advertised stamp rides
    // caps already, so the line names only what the request lost.
    const replacedVersions = out['replacedVersionCaps'] as string[] | undefined;
    if (replacedVersions !== undefined && replacedVersions.length > 0) {
      const stamp = caps.find(isVersionCap) ?? 'unreported';
      lines.push(`The phm-<version> cap reports the build this node runs — join advertised ${stamp} and did not carry --caps ${replacedVersions.join(', ')}.`);
    }
    // The lane plan owns the omlx-* caps the way join owns the version stamp:
    // a --caps tier the plan does not produce is not carried, and the reply
    // names what the plan did advertise so the dropped spelling reads as a
    // plan verdict, not a lost flag. `phm node lanes` shows the plan and its
    // backoff reason — the same pointer the localLanes lines already give.
    // The advertised local set is the localLanes 'advertised' caps — the
    // plan's own — or none when the plan produced no local caps.
    const replacedLocal = out['replacedLocalModelCaps'] as string[] | undefined;
    if (replacedLocal !== undefined && replacedLocal.length > 0) {
      const advertisedLocal = lanes?.state === 'advertised' && Array.isArray(lanes.caps)
        ? lanes.caps.filter((c): c is string => typeof c === 'string') : [];
      lines.push(`Local-model caps come from this machine's lane plan, not --caps — join advertised ${advertisedLocal.join(', ') || 'none'} and did not carry --caps ${replacedLocal.join(', ')}. \`phm node lanes\` shows the plan.`);
    }
    // The join names the other owner scopes this store already knows, minus
    // the ones this node joined: a mistyped --owner is otherwise silent until
    // a later status on the empty scope corrects it, and jobs under the other
    // scopes will not route here.
    const known = out['knownScopes'] as string[] | undefined;
    if (known !== undefined && known.length > 0) {
      lines.push(`This store also knows owner scopes: ${known.join(', ')} — jobs under them will not route to this node.`);
    }
    // A nearly-full home filesystem is the machine condition every other
    // join verdict can pass without: the node joins and advertises fine,
    // then holds 'disk-pressure' on its next capacity sample. 'low' names
    // the fix while it is still cheap; 'ok' needs no line and 'unknown' is
    // a measurement that could not run — the --json reply carries the
    // verdict either way.
    const disk = out['disk'] as ContributorDisk | undefined;
    if (disk?.verdict === 'low') {
      const gb = disk.freeBytes === null ? null : Math.round(disk.freeBytes / 1e8) / 10;
      lines.push(`Free disk on this machine's home filesystem is only about ${gb} GB — below the ${CONTRIBUTOR_MIN_FREE_DISK_BYTES / 1e9} GB floor the node pool holds jobs under; free space before jobs fill it (the node would hold disk-pressure on its next capacity sample).`);
    }
    // Memory pressure is the same machine-headroom class as disk: every
    // other join verdict can pass on a thrashing machine, and above the
    // pool's admission floor the node would hold 'memory-pressure' on its
    // next capacity sample — the fix is closing apps while it is still
    // cheap, before `npm ci`-class jobs and test runs die mid-flight.
    // 'pressure' names it; 'ok' needs no line and 'unknown' is telemetry
    // that could not be read — the --json reply carries the verdict
    // either way.
    const memory = out['memory'] as ContributorMemory | undefined;
    if (memory?.verdict === 'pressure') {
      const pct = memory.freePercent === null ? null : Math.round(memory.freePercent);
      lines.push(`Memory pressure on this machine is high — level ${memory.pressureLevel} of the scale the node pool holds jobs under, with about ${pct}% of RAM allocatable to new work; close memory-heavy apps before jobs thrash or are killed (the node would hold memory-pressure on its next capacity sample).`);
    }
    // Capacity is the compute offer the disk/memory verdicts feed, named at
    // the moment a contributor decides what this machine can offer: the
    // pre-lease slot count a join starts from, or the hold that keeps it at
    // zero. `held` reads in plain words like contributor status's capacity
    // clause; an unreported read (no honest figure) prints nothing — the
    // --json reply carries the field either way.
    const capacity = out['capacity'] as NodeCapacity | undefined;
    if (capacity !== undefined) {
      if (capacity.held === null) {
        lines.push(`This machine can offer ${capacity.slots} slot${capacity.slots === 1 ? '' : 's'} of compute work — the same admission read its beats apply.`);
      } else {
        const held = JOIN_CAPACITY_HELD_WORDS[capacity.held] ?? capacity.held;
        lines.push(`This machine's compute capacity is held (${held}) — it offers no slots until the hold clears; its beats report the same hold on the next capacity sample.`);
      }
    }
    // An explicit --slots 0 is the advertised bound that holds every job
    // out: the join still succeeds and every line above still reads as a
    // working node, so the reply names the zero-slot state at the moment
    // the bound is set — the same verdict an unrouted job's plan prints —
    // with the leave+rejoin that raises it. The re-join drops --slots so
    // each measured beat bounds the node by this machine's capacity again;
    // --slots <n> caps it explicitly instead. --json carries `slots`
    // either way; only the durable zero earns a line.
    if ((out['slots'] as number | undefined) === 0) {
      const nodeId = String(out['nodeId']);
      lines.push(`This join passes --slots 0, so the node advertises zero job slots — the router offers it no work and every measured beat re-applies the bound. Leave, then re-join without --slots to let each beat measure this machine's capacity, or with --slots <n> to cap it:`,
        `  phm node leave --node ${nodeId} --session ${String(out['session'])}`,
        `  ${joinHintCommand(nodeId, { owners, caps }, { watch: true })}`);
    }
    // A join that advertises no work lanes — caps carrying only the
    // phm-<version> build stamp, or none at all — produces a node no
    // capability job can ever route to: only jobs with no --requires match
    // it. The sign-in, installed-CLI and local-lane notes above each explain
    // one piece of that first-run dead end; this closing line names the
    // bottom line once so the reply never reads as a working advertisement.
    // `lanes` is the reply's own work-lane projection; the caps filter is the
    // same rule for a reply that predates the field.
    const workLanes = Array.isArray(out['lanes']) ? out['lanes'] as string[] : caps.filter(c => !isVersionCap(c));
    if (workLanes.length === 0) {
      lines.push('This node advertises no work lanes, so only jobs with no --requires can route to it — re-join with --caps naming capabilities this machine can run, or sign in to a provider CLI and join again.');
    }
    return lines.join('\n');
  }
  if (verb === 'beat') {
    // Beat is the keep-alive `join --watch` and `beat --watch` print every pass,
    // so its text answer is one sentence like the other verbs', not the
    // key:value dump. auth appears only when the beat carried --probe-auth or
    // --auth; 'ok' is the only report that lets gh work route to the node. The
    // admission state rides along only when it says something an alive-but-held
    // node needs: a measured capacity hold, or an advertised zero-slot bound
    // (the holds the sample schema cannot name still arrive as slots 0). A
    // healthy bound or an unreported one adds nothing to the line.
    const auth = typeof out['auth'] === 'string' ? `; auth ${out['auth']}` : '';
    const held = typeof out['held'] === 'string' ? out['held'] : null;
    const slots = typeof out['slots'] === 'number' ? out['slots'] : null;
    const admission = held !== null ? `; this node is held (${PULL_HELD_WORDS[held] ?? held})`
      : slots === 0 ? '; this node advertises zero job slots' : '';
    // `open` rides only when it says something — the same count an empty pull
    // reports — so a keep-alive pass names waiting work instead of reading as
    // an idle node; "fit" keeps it eligibility, never a slot reservation.
    const open = typeof out['open'] === 'number' && out['open'] > 0 ? out['open'] : null;
    const session = out['session'];
    const pullCommand = typeof session === 'number'
      ? `phm node pull --node ${String(out['nodeId'])} --session ${session}`
      : 'phm node pull';
    const work = open === null ? '' : `; ${open} open job${open === 1 ? '' : 's'} fit this node — ${pullCommand}`;
    // `fenced` is open's complement in the same only-when-it-says-something
    // rule: scoped routable jobs this node's caps, auth or decline fences
    // exclude, named by fence kind and the caps a --caps rejoin could add —
    // so a keep-alive pass reads a fenced queue apart from an empty one
    // instead of waiting on work a rejoin or a gh login would unblock.
    const fb = out['fenced'] as { jobs?: unknown; caps?: unknown; auth?: unknown; declined?: unknown; capsNeeded?: unknown; capsLanePlan?: unknown; capsVersion?: unknown } | undefined;
    const fbJobs = typeof fb?.jobs === 'number' && fb.jobs > 0 ? fb.jobs : 0;
    const fbKinds = fbJobs === 0 ? [] : [
      typeof fb?.caps === 'number' && fb.caps > 0 ? 'caps' : null,
      typeof fb?.auth === 'number' && fb.auth > 0 ? 'auth' : null,
      typeof fb?.declined === 'number' && fb.declined > 0 ? 'declined' : null,
    ].filter((c): c is string => c !== null);
    const fbNeeded = Array.isArray(fb?.capsNeeded) ? fb.capsNeeded.filter((c): c is string => typeof c === 'string') : [];
    // capsLanePlan names the local-model caps capsNeeded excludes — the lane
    // plan owns them, so the fix is `phm node lanes`, not a --caps rejoin.
    const fbLanePlan = Array.isArray(fb?.capsLanePlan) ? fb.capsLanePlan.filter((c): c is string => typeof c === 'string') : [];
    // capsVersion names the build caps capsNeeded excludes the same way —
    // the node must run that phm build, which no --caps rejoin advertises.
    const fbVersion = Array.isArray(fb?.capsVersion) ? fb.capsVersion.filter((c): c is string => typeof c === 'string') : [];
    const fenced = fbJobs === 0 ? ''
      : `; ${fbJobs} job${fbJobs === 1 ? '' : 's'} fenced${fbKinds.length ? ` (${fbKinds.join(', ')})` : ''}${fbNeeded.length ? ` — needs ${fbNeeded.join(',')}` : ''}${fbLanePlan.length ? `; local-model caps ${fbLanePlan.join(',')} — \`phm node lanes\`` : ''}${fbVersion.length ? `; build caps ${fbVersion.join(',')} — \`phm node self-update\`` : ''}`;
    return `Heartbeat recorded for ${String(out['nodeId'])}${out['leader'] === true ? ' (leader)' : ''}${auth}${admission}${work}${fenced}.`;
  }
  if (verb === 'plan') {
    const routes = out['routes'] as { jobId: string; nodeId: string | null; fix?: string; pull?: string }[];
    const scopeNote = notes?.planScopeNote;
    if (!routes.length) {
      const empty = notes?.planEmpty ?? 'No routable jobs.';
      // planEmpty names the store's scopes itself when the requested set
      // held no jobs; a counted-jobs empty plan still owes the
      // missing-scope line the populated case prints.
      return scopeNote !== undefined && notes?.planEmptyNamedScopes !== true
        ? `${empty}\n${scopeNote}` : empty;
    }
    // An unrouted job's fix is job-agnostic — it names the scope's missing
    // node or the caps a rejoin could add, never the job — so jobs sharing
    // one fix print as a single `a, b -> nobody. <fix>` line instead of
    // repeating the same sentence per job. A lone unrouted job renders
    // byte-identical to the per-job form, and each distinct fix still gets
    // its own line at first occurrence, so no route loses its name or its
    // reason. Routed jobs keep one line each: their secrets note is per-job.
    const fixGroups = new Map<unknown, string[]>();
    for (const r of routes) {
      if (r.nodeId !== null) continue;
      const group = fixGroups.get(r.fix);
      if (group === undefined) fixGroups.set(r.fix, [r.jobId]);
      else group.push(r.jobId);
    }
    const emitted = new Set<unknown>();
    // pull is node-scoped — the same `phm node pull` every route to a node
    // names — so it prints once per node, on the first route the plan assigns
    // it, not repeated per job.
    const pullSeen = new Set<string>();
    const body = routes.flatMap(r => {
      if (r.nodeId !== null) {
        // A routed secrets job still needs a manual pull — no shipped runner
        // resolves secret names — so the route names that instead of reading as
        // work the node's automation will pick up. Unrouted jobs keep their fix;
        // the blocker, not the secrets, is what stops them today.
        const note = manualSecretsNote(notes?.secretsJobs?.get(r.jobId));
        const pull = typeof r.pull === 'string' && !pullSeen.has(r.nodeId)
          ? (pullSeen.add(r.nodeId), ` — pull: ${r.pull}`) : '';
        return [`${r.jobId} -> ${r.nodeId}${note === null ? '' : ` (${note})`}${pull}`];
      }
      if (emitted.has(r.fix)) return [];
      emitted.add(r.fix);
      return [`${fixGroups.get(r.fix)!.join(', ')} -> nobody. ${r.fix}`];
    }).join('\n');
    // A populated plan names the requested scopes it could not serve on a
    // trailing line, the same correction status/list print on a populated
    // view — the routes above are only ever the known scopes' work.
    return scopeNote === undefined ? body : `${body}\n${scopeNote}`;
  }
  if (verb === 'status' || verb === 'list') {
    const nodes = out['nodes'] as { nodeId: string; live: boolean; routingLive?: boolean; session?: number; usage: number | null; auth: string; caps: string[]; lanes?: string[];
      slots?: number; slotsBound?: number; capacity?: { held?: string | null }; openJobs?: number;
      routerSlots?: { running: number; reserved: number; hostRunning: number; hostReserved: number };
      fenced?: { jobs: number; caps: number; auth: number; declined: number; capsNeeded?: string[]; capsLanePlan?: string[]; capsVersion?: string[] } }[];
    const jobs = out['jobs'] as { id: string; state: string; claimedBy?: string; completedBy?: string; producerWithdrawn?: true; secrets?: string[]; enqueuedAt?: number; requires?: string[]; pack?: string }[];
    const asOf = out['asOf'];
    const owners = out['owners'] as string[];
    // `scope` stays the canonical comma-joined --owner spelling the rejoin
    // hint prints; the header and the empty-scope lines name the scope SET in
    // words, so a multi-scope read (`--owner acme,beta`) does not read as one
    // scope literally named "acme,beta" — the same scope/scopes plural the
    // unknown-scope hint below already applies.
    const scope = owners.join(',');
    const scopeNoun = owners.length === 1 ? 'scope' : 'scopes';
    const scopeLabel = owners.length === 1 ? owners[0]! : owners.join(', ');
    const scopeSet = owners.length === 1 ? 'this scope' : 'these scopes';
    // A job still waiting on a taker carries the route `phm node plan` prints,
    // so status answers "where does this go" without a second command.
    // view() already returns the routes; --json consumers had them, but text
    // mode rendered only the unrouted fixes. A routed job names its node — the
    // same assignment the enqueue reply and plan report — while an unrouted one
    // keeps the fix that says what would route it.
    const routes = (out['routes'] as { jobId: string; nodeId: string | null; fix?: string }[] | undefined) ?? [];
    const fixes = new Map(routes
      .filter(r => r.nodeId === null && typeof r.fix === 'string')
      .map(r => [r.jobId, r.fix!]));
    const dests = new Map(routes
      .filter((r): r is { jobId: string; nodeId: string; fix?: string } => r.nodeId !== null)
      .map(r => [r.jobId, r.nodeId]));
    // slots is the effective admission bound: a reported number (0 holds
    // admission), or 'unbounded' when none was reported — an absent bound is
    // legacy unbounded routing, not a measured zero. held is the last measured
    // capacity hold, shown only while one is reported. For a live node the
    // effective bound is the honest read — a hold really does admit zero
    // right now — but an expired record's session is dead, so its effective
    // bound is stale measured state (a hold's 0, or an unbounded join's last
    // sample) that would read as the node's capacity when it is only history.
    // The expired line names slotsBound instead: the --slots the join or last
    // rejoin advertised, the same profile the rejoin hint restores — and the
    // same rule drops the stale hold verdict beside it, since a dead session
    // measures nothing and `held=` next to a profile `slots=` would claim a
    // current admission hold the record cannot prove. An expired
    // node names the rejoin command that restores its last advertised
    // profile — the same hint a session-expired error prints — so the
    // diagnostic command also says how to bring the node back.
    const rejoinFor = (nodeId: string): string => {
      const cmd = notes?.rejoin?.get(nodeId);
      // unadvertisedFor's fix is the same rejoin with the installed CLIs
      // folded into --caps — a superset of this command — so a node it
      // covers drops the narrower hint rather than printing two joins
      // differing only in the caps list.
      if (cmd === undefined || notes?.unadvertisedClis?.has(nodeId) === true) return '';
      return ` — rejoin: ${cmd}`;
    };
    // A node that outlived a phm upgrade keeps advertising its join-time build —
    // beats renew the session but never re-stamp caps — so status reads the same
    // drift verdict `phm node self-update` plans instead of leaving the stale
    // `phm-<version>` cap for the operator to interpret. Only non-current
    // states annotate; the version itself already sits in caps.
    const driftFor = (nodeId: string): string => {
      const row = notes?.drift?.nodes.find(n => n.nodeId === nodeId);
      return row !== undefined && row.status !== 'current' ? ` phm=${row.status}` : '';
    };
    // The join's capSuggestions warning is the same one-shot class: a --caps
    // name that near-misses a known lane (`gkemini` for `gemini`) advertises
    // a capability no job requires, and caps are frozen at join — the node
    // reads ready while the intended lane silently takes nothing. Status
    // re-runs the same pure vocabulary check on every read (no machine
    // probe, so it is exact for live and expired records alike) and names
    // each suspect's likely spelling. The clause carries the consequence
    // and the fix like unverifiedFor: a job requiring the corrected name
    // will not route here until the node rejoins --caps naming it — and,
    // like the join, the advertisement stands as typed because capability
    // names are open. Text only like the other notes.
    const suggestFor = (nodeId: string): string => {
      const suggestions = notes?.capSuggestions?.get(nodeId);
      if (suggestions === undefined) return '';
      const pairs = Object.entries(suggestions).map(([typed, fix]) => `${typed}->${fix}`).join(',');
      return ` cap-suggest=${pairs} — a job requiring the corrected name will not route here; if one was meant, rejoin --caps naming it (capability names are open — the node stays as advertised)`;
    };
    // The join's unverifiedCaps warning is a one-shot reply field — nothing
    // stores it — so an advertised agent-CLI cap whose binary is missing would
    // read as ready forever. Status re-checks file presence live (the same
    // allowlisted paths, no execution) and names the caps it cannot back, so
    // "is my node ready" answers honestly weeks after the join. A standalone
    // registry only ever holds this machine's nodes, so the check is exact.
    // Like signedOutFor the clause carries the consequence and the fix, not
    // just the flag: jobs requiring an unbacked cap still route here and fail
    // until the CLI is installed (the live re-check clears the flag the moment
    // it is — no re-join) or the node rejoins without the cap.
    const unverifiedFor = (nodeId: string): string => {
      const caps = notes?.unverifiedCaps?.get(nodeId);
      if (caps === undefined || caps.length === 0) return '';
      return ` unverified-caps=${caps.join(',')} — no agent CLI found on this machine; jobs requiring these caps fail until the CLI is installed (or rejoin without the cap)`;
    };
    // The join's providerSignIn warning is the same one-shot class: caps are
    // frozen at join and no beat re-probes a provider's sign-in, so a node
    // that joined while codex/claude was signed in keeps advertising the lane
    // after the CLI signs out — jobs requiring it route here and fail at run
    // time. Status re-runs the provider's own status command live and names
    // the stranded caps plus each dead sign-in's login fix. Unlike the gh
    // auth clause there is no beat to re-report: the fix is the provider's
    // own login on this machine, and the advertised caps serve again the
    // moment it signs in — no re-join. Text only like the other notes.
    const signedOutFor = (nodeId: string): string => {
      const caps = notes?.signedOutCaps?.get(nodeId);
      if (caps === undefined || caps.length === 0) return '';
      const providers = [...new Set(
        caps.map(cap => providerLaneCap(cap)).filter((p): p is NodeProvider => p !== null),
      )].sort();
      const fixes = providers.map(p => `${p} is not signed in — run \`${PROVIDER_LOGIN_COMMANDS[p]}\` here`).join('; ');
      return ` signed-out-caps=${caps.join(',')} — ${fixes}; jobs requiring those caps fail until the provider signs in (the caps serve again without re-joining)`;
    };
    // The inverse of unverifiedFor: caps are join-time state in both
    // directions, so a CLI installed after the join leaves capacity
    // unadvertised while `phm nodes doctor` and contributor status name it.
    // Like its siblings the clause carries the consequence and the fix —
    // jobs requiring an unadvertised CLI never route here — and the fix is
    // the leave+rejoin (live) or join --watch (expired) that folds the
    // missing names into --caps beside the whole advertised profile. Text
    // only like the other notes.
    const unadvertisedFor = (nodeId: string): string => {
      const hit = notes?.unadvertisedClis?.get(nodeId);
      if (hit === undefined) return '';
      return ` installed-clis=${hit.clis.join(',')} — installed on this machine but not advertised; jobs requiring them will not route here — ${hit.fix}`;
    };
    // A live node whose advertised local-model caps the current lane plan no
    // longer produces reads ready while claiming compute it cannot serve —
    // caps are join-time state and no beat re-derives them. The clause names
    // the verdict and defers the leave+join pair to `phm node lanes`, which
    // prints the exact commands for this record — 'differs' the plan produces
    // a different set (or caps the record never advertised), 'stale' it
    // produces none. The same wording contributor status's localLaneState
    // clause uses, so the two surfaces never disagree.
    const laneFor = (nodeId: string): string => {
      const state = notes?.laneStale?.get(nodeId);
      return state === undefined ? ''
        : `, local lanes ${state === 'stale' ? 'the plan no longer produces' : 'differ from the plan'} — \`phm node lanes\` names the re-join`;
    };
    // A live node advertising local-model caps while the loopback probe
    // proved no oMLX server listens claims compute it cannot serve — the
    // plan can be current and the caps still dead, the leg laneFor's
    // plan-drift verdict cannot see. The clause names the proven-down
    // endpoint and the `omlx serve` fix `phm node lanes` already prints —
    // the same verdict contributor status's localLaneEndpoint clause
    // uses, so the two surfaces never disagree. 'up', 'unknown' and an
    // unrun probe attach nothing.
    const endpointFor = (nodeId: string): string => {
      const hit = notes?.laneEndpoint?.get(nodeId);
      if (hit === undefined || hit.caps.length === 0) return '';
      return `, local lanes cannot serve — no oMLX server answered on this machine; jobs requiring ${hit.caps.join(',')} fail ${omlxEndpointFix(hit.cli)}`;
    };
    // A session-live node whose heartbeat aged past the router's freshness
    // window (claim renewals keep expiresAt fresh without beating) reads
    // `live (heartbeat stale)` — the same verdict an empty pull names — and
    // the line ends with the beat --watch that restores routing, exactly as
    // the expired-node rejoin hint does. The state word carries the fact even
    // when the session lookup failed and no command could be named.
    const staleFor = (nodeId: string): string => {
      const cmd = notes?.staleBeats?.get(nodeId);
      return cmd === undefined ? '' : ` — run: ${cmd}`;
    };
    // A live gh-advertising node whose recorded login verdict is not ok can
    // never take gh work, and only a --probe-auth beat rewrites the field —
    // the bare `auth=` word would otherwise sit unexplained until an unrouted
    // gh job's plan fix names it. The clause mirrors the join reply's own
    // verdict wording: 'missing' means gh ran and reported no login (so
    // `gh auth login` is the first step), 'unknown' means the check could not
    // complete and the beat re-runs it. Text only like the other notes.
    const authFor = (nodeId: string, auth: string): string => {
      const cmd = notes?.authBeats?.get(nodeId);
      if (cmd === undefined || (auth !== 'missing' && auth !== 'unknown')) return '';
      return auth === 'missing'
        ? ` — gh auth missing: gh jobs will not route here until \`gh auth login\` runs and ${cmd} reports ok`
        : ` — gh auth unverified: gh jobs route only while ${cmd} reports ok; install gh from https://cli.github.com and run \`gh auth login\` if needed`;
    };
    // The --json `pull` field's text twin: a live standalone node the router
    // assigns work names the exact `phm node pull` claim command — the same
    // unscoped planRoutes read pull itself runs. session marks the live record
    // a claim needs, openJobs is the standalone-only marker (absent on a pool
    // witness, whose work claims through the pool worker), and pullNodes is
    // the plan's assigned-node set — the same three gates the --json field
    // applies, so the clause appears exactly when the command returns work
    // rather than an empty answer. Text only like the other notes.
    const pullFor = (n: { nodeId: string; session?: number; openJobs?: number }): string =>
      n.session !== undefined && n.openJobs !== undefined && notes?.pullNodes?.has(n.nodeId) === true
        ? ` — pull: phm node pull --node ${n.nodeId} --session ${n.session}` : '';
    // A node whose advertised caps carry only the phm-<version> build stamp —
    // or none — has no work lane: only jobs with no --requires can route to
    // it. caps= stays the raw advertisement (the version pin is a real
    // requirement and driftFor reads it), so the empty work-lane set gets its
    // own clause — the same verdict the join reply, `phm nodes`' lanes=none
    // and contributor status already give a bare first join. lanes is the
    // view's work-lane projection; the caps filter is the same rule for a
    // row that predates the field.
    const noLanesFor = (n: { caps: string[]; lanes?: string[] }): string => {
      const lanes = n.lanes ?? n.caps.filter(c => !isVersionCap(c));
      return lanes.length === 0 ? ' — no work lanes: only jobs with no --requires route here' : '';
    };
    // The fenced complement of open=: scoped routable jobs this node cannot
    // take because of a cap, auth or decline fence — the reason an empty pull
    // can read as a fenced queue rather than an empty one. The clause names
    // the fence kinds and the caps a --caps rejoin could advertise, the same
    // breakdown pull's fenced block carries; absent (never zero) on a pool
    // witness, matching openJobs.
    const fencedFor = (n: { fenced?: { jobs: number; caps: number; auth: number; declined: number; capsNeeded?: string[]; capsLanePlan?: string[]; capsVersion?: string[] } }): string => {
      const f = n.fenced;
      if (f === undefined || f.jobs === 0) return '';
      const kinds = [
        f.caps > 0 ? 'caps' : null,
        f.auth > 0 ? 'auth' : null,
        f.declined > 0 ? 'declined' : null,
      ].filter((c): c is string => c !== null);
      const needed = f.capsNeeded !== undefined && f.capsNeeded.length > 0 ? ` needs ${f.capsNeeded.join(',')}` : '';
      // capsLanePlan names the local-model caps capsNeeded excludes — the
      // lane plan owns them, so the fix is `phm node lanes`, not --caps.
      const lanePlan = f.capsLanePlan !== undefined && f.capsLanePlan.length > 0 ? `; local-model caps ${f.capsLanePlan.join(',')} — \`phm node lanes\`` : '';
      // capsVersion names the build caps capsNeeded excludes the same way —
      // the node must run that phm build, which no --caps rejoin advertises.
      const version = f.capsVersion !== undefined && f.capsVersion.length > 0 ? `; build caps ${f.capsVersion.join(',')} — \`phm node self-update\`` : '';
      return ` — fenced=${f.jobs}${kinds.length ? ` (${kinds.join(', ')})` : ''}${needed}${lanePlan}${version}`;
    };
    // usage is the self-reported heartbeat load in permille (0 idle, 1000
    // saturated). The node line reads it as a percent of saturation — the
    // same `load X%` wording contributor status prints — so a 70%-loaded
    // node reads `usage=70%`, never a bare `usage=700` that looks like a
    // count. An unreported load stays `unknown`, never a fabricated 0; the
    // --json `usage` field keeps the raw permille the router seeds with.
    const usageText = (usage: number | null): string =>
      typeof usage === 'number' ? `${usage / 10}%` : 'unknown';
    // A live node reads its effective admission bound — a hold's 0 is the
    // truth right now. An expired node's effective bound is stale measured
    // state, so it reads slotsBound: the --slots profile a rejoin restores,
    // 'unbounded' when the join declared none (an absent bound is legacy
    // unbounded routing, never a measured zero).
    const slotsText = (n: { live: boolean; slots?: number; slotsBound?: number }): string =>
      String((n.live ? n.slots : n.slotsBound) ?? 'unbounded');
    // Fleet rollup over the live nodes' routerSlots — the same per-node
    // running/reserved counts the lines above carry, summed so a scoped status
    // answers "how much of this fleet is busy" without a --json walk. running
    // counts claimed jobs, reserved counts planned routes to live bridge
    // candidates; both are real store counts, never estimates. An expired node
    // contributes nothing — it holds no claims — and a pool witness carries no
    // routerSlots (its work claims through the pool worker), so it adds zero
    // rather than a fabricated share. The line prints only when at least one
    // live node reports routerSlots, so an all-expired or empty fleet stays
    // silent instead of reading `0 running` as a measured idle.
    const fleetLive = nodes.filter(n => n.live && n.routerSlots !== undefined);
    const fleet = fleetLive.length === 0 ? null
      : `fleet: ${fleetLive.length} live node${fleetLive.length === 1 ? '' : 's'}, `
        + `${fleetLive.reduce((s, n) => s + n.routerSlots!.running, 0)} running, `
        + `${fleetLive.reduce((s, n) => s + n.routerSlots!.reserved, 0)} reserved`;
    const lines = [`Owner ${scopeNoun}: ${scopeLabel}`,
      ...nodes.map(n => `node ${n.nodeId} ${n.live ? (n.routingLive === false ? 'live (heartbeat stale)' : 'live') : 'expired'}${n.session === undefined ? '' : ` session=${n.session}`} usage=${usageText(n.usage)} auth=${n.auth} slots=${slotsText(n)}${n.live && n.capacity?.held ? ` held=${n.capacity.held}` : ''}${n.openJobs === undefined ? '' : ` open=${n.openJobs}`}${fencedFor(n)} caps=${n.caps.join(',') || '-'}${driftFor(n.nodeId)}${suggestFor(n.nodeId)}${noLanesFor(n)}${unverifiedFor(n.nodeId)}${signedOutFor(n.nodeId)}${unadvertisedFor(n.nodeId)}${laneFor(n.nodeId)}${endpointFor(n.nodeId)}${authFor(n.nodeId, n.auth)}${n.live ? staleFor(n.nodeId) : rejoinFor(n.nodeId)}${pullFor(n)}`),
      ...(fleet === null ? [] : [fleet]),
      ...jobs.map(j => {
        // A secrets job awaiting a taker — pending, or running on a claim no
        // live session can act on — completes only through a manual pull, so
        // the line names that instead of reading as queued automation. A job
        // already claimed (claimedBy set) or finished needs no note. The note
        // precedes the unrouted fix so the fix's command still ends the line.
        const awaiting = j.state === 'pending' || (j.state === 'running' && j.claimedBy === undefined);
        const note = awaiting ? manualSecretsNote(j.secrets) : null;
        // A pending job names its wait age — the starvation signal a bare
        // "pending" cannot carry. Running and completed jobs are not waiting
        // on a taker, so they stay unannotated.
        const dest = dests.get(j.id);
        const wait = j.state === 'pending' ? enqueuedWords(j.enqueuedAt, asOf) : null;
        return `job ${j.id} ${jobStateWords(j)}${jobSpecWords(j)}${dest === undefined ? '' : ` -> ${dest}`}${wait === null ? '' : ` (${wait})`}${note === null ? '' : ` (${note})`}${fixes.has(j.id) ? ` — ${fixes.get(j.id)}` : ''}`;
      })];
    // An empty scope is the first-run case: say so and print the join command,
    // the same next step `phm node plan` prints for a job with no live node.
    // view() filters to the requested scopes, so an empty view also means none
    // of them exist in this store — naming the scopes it does know turns a
    // mistyped --owner into a correction instead of a second scope fragment.
    if (!nodes.length) lines.push(`No nodes joined in ${scopeSet}.`);
    if (!jobs.length) lines.push(`No jobs queued in ${scopeSet}.`);
    if (!nodes.length && !jobs.length && scope) {
      const known = notes?.knownScopes;
      if (known !== undefined && known.length > 0) {
        lines.push(`This store knows: ${known.join(', ')} — none of the requested scopes have nodes or jobs here.`);
      }
      lines.push(`Join this computer: phm node join --owner ${scope} --watch`);
    }
    // A mixed --owner list can name scopes the store knows beside ones it
    // does not: the view shows the known members' rows, so the unknown ones
    // need naming here — the same mistyped-scope correction the all-empty
    // hint prints, which a populated view cannot reach.
    const unknown = notes?.unknownScopes;
    if (unknown !== undefined && unknown.missing.length > 0) {
      lines.push(`This store does not know requested scope${unknown.missing.length === 1 ? '' : 's'} ${unknown.missing.map(s => `'${s}'`).join(', ')} — it knows: ${unknown.known.join(', ')}.`);
    }
    // self-update takes one --owner scope; a multi-scope status keeps the
    // placeholder rather than silently checking only the first scope.
    const driftPlan = notes?.drift;
    if (driftPlan !== undefined && driftPlan.drifted.length) {
      const owner = scope.includes(',') ? '<scope>' : scope;
      lines.push(`Some nodes run a different phm build than this machine or do not report one: phm node self-update --owner ${owner} reports the per-node update plan.`);
    }
    return lines.join('\n');
  }
  if (verb === 'enqueue') {
    // enqueued:false means the job id is already taken — enqueue is idempotent
    // on the id, so this is a fact, not a failure. When the stored spec differs
    // from this request the flat "nothing changed" would hide that the queued
    // job is not what was asked for; name the state and the differing fields
    // instead. Job ids are single-use — withdraw cannot free one — so the only
    // fix is a new id.
    const jobId = String(out['jobId']);
    if (out['enqueued'] === true) {
      // The reply carries the plan's assignment for the job just queued, so the
      // first enqueue answers "who takes this" — a node id, or the same fix
      // `phm node plan` prints when no live node can — and, when the routed
      // node's live session can take it, the `phm node pull` that claims the
      // work, the same ` — pull:` clause plan's route lines print.
      const route = out['route'] as { nodeId?: string | null; fix?: string; pull?: string } | undefined;
      const pull = typeof route?.pull === 'string' ? ` — pull: ${route.pull}` : '';
      const enqueued = route === undefined ? `Enqueued ${jobId}.`
        : route.nodeId
          ? `Enqueued ${jobId}. Routes to ${route.nodeId}${pull}.`
          : `Enqueued ${jobId}. ${route.fix ?? 'No live node can take it yet.'}`;
      // A --requires name that near-misses a known lane queues a job that
      // routes only to a node advertising the misspelling — the same open
      // namespace join's capSuggestions advises on, one side over. The
      // enqueue stands as typed; the correction is a new job id because ids
      // are single-use and the stored requires cannot change.
      const suggestions = out['capSuggestions'] as Record<string, string> | undefined;
      if (suggestions === undefined || Object.keys(suggestions).length === 0) return enqueued;
      const pairs = Object.entries(suggestions).map(([typed, fix]) => `'${typed}' looks like '${fix}'`).join(', ');
      return `${enqueued} Required caps that look like misspellings of known lanes: ${pairs} — jobs route on exact cap names; if the corrected name was meant, enqueue a new job id with --requires naming it (job ids are single-use, capability names are open, so the enqueue stands as typed).`;
    }
    const existing = out['existing'] as { state?: string; owner?: string | null; producerWithdrawn?: true;
      differs?: { field: string; queued: string; requested: string }[] } | undefined;
    if (existing === undefined) return `Job ${jobId} already exists; nothing changed.`;
    const state = existing.state === 'completed'
      ? (existing.producerWithdrawn === true ? 'completed (withdrawn by the producer)' : 'completed')
      : existing.state === 'running' ? 'running' : 'pending';
    const owner = typeof existing.owner === 'string' && existing.owner ? ` under owner ${existing.owner}` : '';
    const differs = existing.differs ?? [];
    if (differs.length === 0) {
      // An identical retry on live work changed nothing; on a finished job the
      // same words would hide that the id is dead and stays reserved.
      return existing.state === 'completed'
        ? `Job ${jobId} already exists and is ${state}; job ids are single-use — pick a new id for different work.`
        : `Job ${jobId} already exists; nothing changed.`;
    }
    const diffs = differs.map(d => `${d.field} (queued ${d.queued}; requested ${d.requested})`).join(', ');
    return `Job ${jobId} already exists — ${state}${owner} — spec differs: ${diffs}. Job ids are single-use — pick a new id for different work.`;
  }
  if (verb === 'withdraw') {
    const jobId = String(out['jobId']);
    switch (out['state']) {
      case 'withdrawn': return `Job ${jobId} withdrawn: it is terminal and can never run again.`;
      case 'held': {
        // held names the claim it refused to fence: which node holds it and the
        // lease expiry that makes a later withdraw succeed — the retry-after the
        // sentence promises, spelled out instead of implied.
        const nodeId = typeof out['claimedBy'] === 'string' ? out['claimedBy'] : null;
        const expiresAt = typeof out['expiresAt'] === 'number' ? out['expiresAt'] : null;
        const who = nodeId === null ? 'a live claim'
          : `node ${nodeId}${expiresAt === null ? '' : ` (claim lease until ${new Date(expiresAt).toISOString()})`}`;
        return `Job ${jobId} is held by ${who}; withdraw again once the claim lapses or completes.`;
      }
      case 'completed': return `Job ${jobId} already completed.`;
      default: {
        // absent under an owner the store does not know carries the same
        // "this store knows" scope correction result prints.
        const known = out['knownScopes'] as string[] | undefined;
        const note = known !== undefined && known.length ? ` This store knows owner scopes: ${known.join(', ')}.` : '';
        return `Job ${jobId} is absent in this owner scope (unknown id or another owner's job).${note}`;
      }
    }
  }
  if (verb === 'renew') {
    const expires = typeof out['expiresAt'] === 'number' ? new Date(out['expiresAt']).toISOString() : 'unknown';
    return `Renewed ${String(out['jobId'])}; the lease expires ${expires}.`;
  }
  if (verb === 'complete') {
    // next is the pull that asks for more work on the still-live session —
    // set by the dispatcher, absent only if a caller reached text() without it.
    const next = typeof out['next'] === 'string' ? ` Run: ${out['next']} for the next job.` : '';
    return `Completed ${String(out['jobId'])}.${next}`;
  }
  if (verb === 'release') {
    // The claim is already fenced dead by the time this prints; declined means
    // this session is barred from the job, not that the job is gone. next rides
    // only a declined release — the declined job is fenced from this session,
    // so the pull it names returns different work; a plain release leaves its
    // job routable here, where a pull could hand the same job straight back.
    const jobId = String(out['jobId']);
    const next = typeof out['next'] === 'string' ? ` Run: ${out['next']} for the next job.` : '';
    return out['declined'] === true
      ? `Released ${jobId}; it is pending again and this session will not be offered it.${next}`
      : `Released ${jobId}; it is pending again.`;
  }
  if (verb === 'leave') {
    const nodeId = String(out['nodeId']);
    if (out['left'] === true) {
      // Claims the departed session still held stay 'running' until their
      // leases expire but can never be acted on — the reply names them so the
      // operator knows which jobs are stranded and when they route again.
      const fenced = out['fenced'] as { jobId: string; expiresAt: number }[] | undefined;
      let text = `Node ${nodeId} left the registry.`;
      if (fenced !== undefined && fenced.length > 0) {
        const latest = new Date(Math.max(...fenced.map(f => f.expiresAt))).toISOString();
        text += ` ${fenced.length} running job(s) it held (${fenced.map(f => f.jobId).join(', ')}) stay fenced until their leases expire (${latest}); they route again after.`;
      }
      // leave removes the record, so the join-time dropped report can never
      // fire on the re-join — the reply names the departed profile and the
      // restore command here instead, the warning an expired-profile re-join
      // gets from joinDrops. `departed` rides the standalone reply only; a
      // pool leave's rejoin is not `phm node join`.
      const departed = out['departed'] as { owners?: string[]; caps?: string[]; slots?: number; restore?: string } | undefined;
      if (departed?.restore !== undefined) {
        const advertised = [
          departed.owners?.length ? `owner scopes ${departed.owners.join(', ')}` : null,
          departed.caps?.length ? `caps ${departed.caps.join(', ')}` : null,
          departed.slots !== undefined ? `the --slots ${departed.slots} bound` : null,
        ].filter((part): part is string => part !== null);
        text += ` Its advertised profile${advertised.length ? ` (${advertised.join('; ')})` : ''} left with it — re-join with the same advertisement:\n  ${departed.restore}`;
      }
      return text;
    }
    if (typeof out['liveSession'] === 'number') {
      return `Node ${nodeId} was not left; it is live as session ${out['liveSession']}. Run: ${String(out['next'])}`;
    }
    // A dead session record still names the session leave would match: say it
    // expired and hand back the working leave command, the same recovery the
    // live-session line gives — a bare "no live session" would hide that one.
    if (typeof out['expiredSession'] === 'number') {
      return `Node ${nodeId} was not left; its session ${out['expiredSession']} expired. Run: ${String(out['next'])}`;
    }
    // The dispatcher marks a refused leave noRecord when the store holds no
    // record for the id — the same "never joined or already left" wording
    // beat and pull print — so the reply never implies a session the store
    // cannot prove; a failed read keeps the generic line.
    return out['noRecord'] === true
      ? `Node ${nodeId} was not left; this store holds no record for it (it never joined here, or it left and its record was removed).`
      : `Node ${nodeId} was not left; no live session matches that node and session.`;
  }
  if (verb === 'pull') {
    if (!out['pulled']) {
      // An empty pull can still say why this node takes nothing: claims it
      // already holds, a measured capacity hold or an advertised zero-slot
      // bound (the same words `phm node status` uses), or open work that fit
      // but routed elsewhere. Any of them means the queue was not simply
      // empty — and held claims mean the node is busy, not idle.
      const held = typeof out['held'] === 'string' ? out['held'] : null;
      const slots = typeof out['slots'] === 'number' ? out['slots'] : null;
      const open = typeof out['open'] === 'number' && out['open'] > 0 ? out['open'] : null;
      const heldClaims = (Array.isArray(out['heldClaims']) ? out['heldClaims'] : [])
        .map((c): { jobId: string; expiresAt: number } | null => {
          const o = c as { jobId?: unknown; expiresAt?: unknown } | null;
          return o !== null && typeof o === 'object' && typeof o.jobId === 'string' &&
            typeof o.expiresAt === 'number' && Number.isSafeInteger(o.expiresAt) &&
            !Number.isNaN(new Date(o.expiresAt).getTime())
            ? { jobId: o.jobId, expiresAt: o.expiresAt } : null;
        })
        .filter((c): c is { jobId: string; expiresAt: number } => c !== null);
      // A live session kept by claim renewals alone stops being routed new
      // work once its last real heartbeat ages out — the reply says so and
      // names the beat that restores it, since "routed to other nodes" would
      // misread an ineligible node as an unlucky one. A gh-advertising node's
      // restoring beat carries --probe-auth, the same flag join's `next`
      // keep-alive and status/list's staleBeats add: a bare `beat --watch`
      // refreshes the heartbeat but never re-checks the login verdict, so gh
      // jobs would stay fenced on a stale auth even after routing returns.
      const staleCaps = Array.isArray(out['caps']) ? out['caps'] as string[] : [];
      const staleProbe = staleCaps.includes('gh') ? ' --probe-auth' : '';
      const staleBeat = out['heartbeatStale'] === true
        ? `this node's heartbeat is stale — claim renewals keep the session live but do not refresh it, so the router offers no new work; run: phm node beat --node ${String(out['nodeId'])} --session ${String(out['session'])}${staleProbe} --watch`
        : null;
      const holds = heldClaims.length === 0 ? null
        : heldClaims.length === 1
          ? `this node already holds job ${heldClaims[0]!.jobId} (lease expires ${new Date(heldClaims[0]!.expiresAt).toISOString()})`
          : `this node already holds ${heldClaims.length} jobs (${heldClaims.map(c => `${c.jobId} until ${new Date(c.expiresAt).toISOString()}`).join(', ')})`;
      // Scoped routable work this node's fences exclude gets the same honesty
      // `open` gives fit work: the count, the fence kinds hitting it, and the
      // caps a --caps rejoin could advertise — "no job" must never read as an
      // empty queue while work waits on a lane this node does not have.
      const fenced = out['fenced'] as { jobs?: unknown; caps?: unknown; auth?: unknown; declined?: unknown; capsNeeded?: unknown; capsLanePlan?: unknown; capsVersion?: unknown } | undefined;
      const fJobs = typeof fenced?.jobs === 'number' ? fenced.jobs : 0;
      const fCaps = typeof fenced?.caps === 'number' ? fenced.caps : 0;
      const fAuth = typeof fenced?.auth === 'number' ? fenced.auth : 0;
      const fDeclined = typeof fenced?.declined === 'number' ? fenced.declined : 0;
      const fNeeded = Array.isArray(fenced?.capsNeeded) ? fenced.capsNeeded.filter((c): c is string => typeof c === 'string') : [];
      // capsLanePlan names the local-model caps capsNeeded excludes — the
      // lane plan owns them, so the fix is `phm node lanes`, not --caps.
      const fLanePlan = Array.isArray(fenced?.capsLanePlan) ? fenced.capsLanePlan.filter((c): c is string => typeof c === 'string') : [];
      // capsVersion names the build caps capsNeeded excludes the same way —
      // the node must run that phm build, which no --caps rejoin advertises.
      const fVersion = Array.isArray(fenced?.capsVersion) ? fenced.capsVersion.filter((c): c is string => typeof c === 'string') : [];
      const fencedWhy = fJobs > 0 ? [
        `${fJobs} scoped job${fJobs === 1 ? '' : 's'} cannot run here`,
        fCaps > 0 ? `${fCaps} need${fCaps === 1 ? 's' : ''} caps this node does not advertise${fNeeded.length ? ` (${fNeeded.join(', ')})` : ''}` : null,
        fLanePlan.length > 0 ? `local-model lane caps ${fLanePlan.join(', ')} the plan owns — \`phm node lanes\`` : null,
        fVersion.length > 0 ? `build caps ${fVersion.join(', ')} name a phm build the node must run — \`phm node self-update\`` : null,
        fAuth > 0 ? `${fAuth} need${fAuth === 1 ? 's' : ''} gh auth this node has not proven ok` : null,
        fDeclined > 0 ? `${fDeclined} ${fDeclined === 1 ? 'was' : 'were'} declined by this session` : null,
      ].filter((c): c is string => c !== null).join('; ') : null;
      const why = [holds, staleBeat,
        held !== null ? `this node is held (${PULL_HELD_WORDS[held] ?? held})`
          : slots === 0 ? 'this node advertises zero job slots'
          : open !== null ? `${open} open job${open === 1 ? '' : 's'} fit this node but routed to other nodes or wait on a free slot`
          : null,
        fencedWhy]
        .filter((c): c is string => c !== null).join('; ') || null;
      return why === null ? 'No job for this node. Run: phm node plan'
        : `${holds === null ? 'No job' : 'No new job'} for this node; ${why}. Run: phm node plan`;
    }
    // Text mode must carry everything a manual runner needs to work the lease:
    // the claim's fencing tokens (renew/complete refuse without them), the job's
    // requirements and secret NAMES, the embedded task text, and paste-ready
    // commands — the --json envelope is not the only way through the lifecycle.
    const claim = out['claim'] as { jobId: string; nodeId: string; session: number; token: number; leaderToken: number; expiresAt: number };
    const job = out['job'] as { owner?: string; requires?: string[]; pack?: string; secrets?: string[]; task?: { text?: unknown } } | undefined;
    const facts = [
      job?.owner === undefined ? null : `owner ${job.owner}`,
      job?.requires?.length ? `requires ${job.requires.join(',')}` : null,
      job?.pack === undefined ? null : `pack ${job.pack}`,
      job?.secrets?.length ? `secrets ${job.secrets.join(',')}` : null,
    ].filter((fact): fact is string => fact !== null);
    const lease = `--job ${claim.jobId} --node ${claim.nodeId} --session ${claim.session} --token ${claim.token} --leader-token ${claim.leaderToken}`;
    // A one-shot renew only buys the 30-second lease. Real work (a pack or
    // embedded task) names `renew --watch` on the lease line and again as its
    // own hint. A connectivity ping finishes inside the window, so neither
    // line mentions --watch.
    const hasWork = job?.pack !== undefined || (typeof job?.task?.text === 'string' && job.task.text.length > 0);
    const expiry = `Lease token ${claim.token}, leader-token ${claim.leaderToken}; expires ${new Date(claim.expiresAt).toISOString()}.`;
    const lines = [
      `Claimed ${claim.jobId}${facts.length ? ` (${facts.join('; ')})` : ''}.`,
      hasWork
        ? `${expiry} The claim lapses 30 seconds after the last renew — add --watch to the renew command below to keep it (and this session) alive while the job runs. Pass the token to every effect.`
        : `${expiry} Renew before expiry; pass the token to every effect.`,
    ];
    const packName = job?.pack;
    // A pack is the format an automated runner executes; the standalone pull is
    // the manual path, so the operator does the work and completes with its own
    // result text — the same reading NODE-ROUTER.md gives the pack field.
    if (typeof packName === 'string' && packName.length) {
      lines.push(`Pack ${packName} is what an automated runner executes; this node works the job itself — complete --result takes your own text.`);
    }
    if (typeof job?.task?.text === 'string' && job.task.text.length) lines.push('', 'Task:', job.task.text);
    // A job with neither embedded task text nor a pack carries no work at
    // all: the bare enqueue is the documented connectivity ping, so the pull
    // says so instead of leaving a first-time node hunting for instructions
    // that were never sent. Completing it with any result text is the whole
    // exercise — the lease loop is what is being proven.
    else if (packName === undefined) lines.push('', 'This job carries no task or pack — a bare enqueue is a connectivity ping, so there is no work to run. Completing it with any result text proves the claim loop.');
    // The third shape: a named pack with no embedded task. Only codex-file
    // jobs carry task text — enqueue refuses the pair split either way — so
    // this job's work is defined by the pack's runner contract, which lives
    // outside the job record. Name that instead of leaving a first-time node
    // hunting for instructions that were never sent; the release hint below
    // already carries the way out.
    else lines.push('', `This job names pack ${packName} and carries no task text — only codex-file jobs embed instructions, so this pack's work is defined by the runner contract outside the job record. If this node cannot run pack ${packName}, release it below.`);
    // Secret names are the whole custody story: the job carries NAMES and
    // values never transit the registry, so the node resolves each from its
    // own custody — or hands the claim back when it cannot.
    const secretNames = job?.secrets ?? [];
    if (secretNames.length) lines.push('', `Secret names only — the job carries ${secretNames.join(', ')} and no values; resolve ${secretNames.length === 1 ? 'it' : 'them'} from this node's own custody, or release --decline if it cannot.`);
    // The third lifecycle verb matters as much as renew/complete here: a manual
    // runner that cannot do the job (missing secret, wrong pack, out of its
    // depth) must hand the claim back at once instead of stranding it until the
    // lease lapses. --decline stays optional — only a permanent inability bars
    // this session; a temporary one releases plainly and stays retryable.
    lines.push('',
      `Run: phm node renew ${lease}`,
      `Done? Run: phm node complete ${lease} --result <text>`,
      `Cannot run it? Run: phm node release ${lease} (add --decline if this node can never run it)`);
    if (hasWork) lines.push(`Work taking over 30 seconds? Keep the lease and this session alive in a spare terminal: phm node renew ${lease} --watch`);
    return lines.join('\n');
  }
  if (verb === 'result') {
    const jobId = String(out['jobId']), state = out['state'];
    // An unrouted pending or claim-lapsed job carries the same fix plan and
    // status print, so the read-back names why it has no taker instead of
    // leaving "pending" to a second command.
    const fixValue = out['fix'];
    const fix = typeof fixValue === 'string' && fixValue.length > 0 ? ` — ${fixValue}` : '';
    // A pending job carries the same wait-age annotation status prints —
    // measured against the read's own asOf, so the age cannot disagree with
    // the state it describes. Running and completed outcomes are not waiting.
    const wait = state === 'pending' ? enqueuedWords(out['enqueuedAt'], out['asOf']) : null;
    const waited = wait === null ? '' : ` (${wait})`;
    if (state === 'absent') {
      // absent under an owner the store does not know carries the same
      // "this store knows" scope correction withdraw prints.
      const known = out['knownScopes'] as string[] | undefined;
      const note = known !== undefined && known.length ? ` — this store knows owner scopes: ${known.join(', ')}` : '';
      return `job ${jobId}: absent (no such job in this owner scope)${note}`;
    }
    if (state === 'pending') return `job ${jobId}: pending${waited}${fix}`;
    if (state === 'running') {
      // A live claim names its lease expiry beside the claimant — the same
      // "retry after T" withdraw's held, pull's heldClaims and leave's fenced
      // report — so a stuck job reads as renewing or about to free, never a
      // bare claimant. Only an actionable claim carries it; a lapsed one
      // reads "no live claim" exactly as before.
      const claimedBy = out['claimedBy'] as string | undefined;
      const expiresAt = typeof out['expiresAt'] === 'number' ? out['expiresAt'] : null;
      const who = claimedBy === undefined ? 'running (no live claim)'
        : `running (claimed by ${claimedBy}${expiresAt === null ? '' : `, lease until ${new Date(expiresAt).toISOString()}`})`;
      return `job ${jobId}: ${who}${fix}`;
    }
    const head = out['producerWithdrawn'] === true ? 'withdrawn by the producer'
      : `completed by ${String(out['completedBy'] ?? 'unknown')}`;
    const when = typeof out['completedAt'] === 'number' ? ` at ${new Date(out['completedAt']).toISOString()}` : '';
    const body = typeof out['result'] === 'string' && out['result'].length ? `\n${out['result']}` : '';
    return `job ${jobId}: ${head}${when}${body}`;
  }
  return Object.entries(out).map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(',') : String(v)}`).join('\n');
}

/** The standalone registry store: the injected test seam or this machine's
 * private ~/.ashlr/nodes. Shared by the fleet dispatch and the watch's
 * session-expired rejoin so both read the same authority. */
async function standaloneNodesStore(deps: NodeFleetDeps): Promise<NodesStore> {
  if (deps.store) return deps.store;
  const [{ LocalNodesStore }, { ashlrHome }, { canonicalPath, inspectPrivateDirectory, privateDirectory }] = await Promise.all([
    import('../core/drive/nodes/index.js'), import('../core/cloud/store.js'), import('../core/universe/artifacts.js')]);
  return { transaction: fn => {
    const directory = join(ashlrHome(), 'nodes');
    if (process.platform === 'win32') {
      // Only the lock may secure what it creates. Leave the original path
      // visible to its ACL and ancestor checks on both first and later use.
      if (existsSync(directory)) inspectPrivateDirectory(directory);
      return new LocalNodesStore(directory).transaction(fn);
    }
    return new LocalNodesStore(privateDirectory(canonicalPath(directory))).transaction(fn);
  } };
}

/** The caps a standalone join advertises: the requested caps minus any stale
 * version-report marker, plus this build's `phm-<version>` cap (when the build
 * is known — a null version leaves requested caps untouched, version markers
 * included, exactly like join) and this machine's planned local-model lane
 * caps, deduped. Shared by `join` and the watch's session-expired rejoin so a
 * rejoined node advertises exactly what a manual rejoin would. The lane
 * probe's config diagnostic rides along for join's reply; rejoin ignores it.
 * `laneInit` names the `phm node lanes --init` command when the lane plan is
 * held only by an absent local-lanes.json on a supported machine — the
 * sign-in-free compute path a bare join's reply points at; null otherwise.
 * `laneReport` is what the reply says once local-lanes.json exists — the
 * advertised model/slots or the held reason — null when there is nothing to
 * say (absent or disabled config, failed probe).
 * `replacedVersionCaps` names the `phm-<version>` spellings --caps carried
 * that this build's stamp replaced: join owns the marker, so a requested
 * spelling the advertisement does not carry is reported rather than silently
 * dropped — the same adjusted-input honesty `dropped`, `unverifiedCaps` and
 * `capSuggestions` give. Empty when the build version is unknown (requested
 * caps pass through untouched) or every requested stamp matches the build's.
 * `replacedLocalModelCaps` is the same report for the omlx-* spellings: the
 * lane plan owns those caps the way join owns the version stamp, so a
 * requested local cap the plan does not produce is named rather than
 * advertised — empty when the plan could not run (requested caps pass
 * through untouched, the same unknown-as-typed rule the version cap uses). */
async function standaloneJoinCaps(requested: readonly string[], deps: NodeFleetDeps,
  laneProbe?: LocalLaneProbe | null): Promise<{ caps: string[]; laneError: string | null; laneInit: string | null; laneReport: LocalLaneJoinReport | null;
    replacedVersionCaps: string[]; replacedLocalModelCaps: string[] }> {
  const [{ localPhmVersion, versionCap, versionFromCaps }, { probeLocalLanePlan, localLaneInitCommand, localLaneJoinReport }] = await Promise.all([
    import('../core/drive/nodes/phm-version.js'), import('../core/drive/nodes/local-model-caps.js')]);
  const { isLocalModelCap } = await import('../core/local-runtime/omlx/models.js');
  const reported = versionCap((deps.phmVersion ?? localPhmVersion)());
  const caps = reported === null ? [...requested]
    : [...requested.filter(c => versionFromCaps([c]) === null), reported];
  // The session-expired rejoin passes the probe it already paid so the
  // keep/drop verdict and the caps merged here read one plan — a second read
  // could straddle a headroom flip and union a stale set back in.
  const probe = laneProbe === undefined ? probeLocalLanePlan(deps.localLanes) : laneProbe;
  const localCaps = probe?.plan.caps ?? [];
  // A requested version cap survives verbatim only when it spells this
  // build's own stamp — the filter above drops every version marker and the
  // reported one is appended in its place, so `c !== reported` is exactly
  // "the operator's spelling is not what the node advertises".
  const replacedVersionCaps = reported === null ? []
    : [...new Set(requested.filter(c => versionFromCaps([c]) !== null && c !== reported))].sort();
  // Local-model caps are plan-owned the same way the version stamp is: an
  // omlx-* name only means "this machine's lane plan picked this tier", and
  // the plan is the authority that measured RAM class, headroom and catalog
  // fit. An explicit --caps omlx-frontier on a machine whose plan tops out
  // at omlx-work would otherwise advertise a tier no `omlx serve` can fill —
  // jobs requiring it would route here and fail — so a plan that ran
  // replaces the requested local caps with its own set, exactly like the
  // version stamp. A plan that could not run (probe null) is the same
  // unknown the version cap treats as pass-through: the requested caps stay
  // as typed. `replacedLocalModelCaps` names the requested spellings the
  // plan did not produce — a spelling the plan does carry survives through
  // the union below and is not reported, the `c !== reported` rule again.
  const planOwned = probe === null ? caps : caps.filter(c => !isLocalModelCap(c));
  const replacedLocalModelCaps = probe === null ? []
    : [...new Set(caps.filter(c => isLocalModelCap(c) && !localCaps.includes(c)))].sort();
  return { caps: localCaps.length ? [...new Set([...planOwned, ...localCaps])] : planOwned,
    laneError: probe?.configError ?? null,
    laneInit: probe === null ? null : localLaneInitCommand(probe),
    laneReport: localLaneJoinReport(probe),
    replacedVersionCaps, replacedLocalModelCaps };
}

/** The watch keep-alive's session-expired recovery on the standalone registry:
 * adopt the session a newer join already holds, or rejoin this node under its
 * last advertised profile refreshed exactly like `join`. Returns the session
 * to beat with, or null when the node is gone (left — never resurrected), the
 * profile cannot be read, or the store fails. Pool watches never call this:
 * their sessions live on the primary's witness. */
export async function rejoinStandaloneSession(nodeId: string, deps: NodeFleetDeps = {}): Promise<number | null> {
  try {
    const { DriveNodes } = await import('../core/drive/nodes/index.js');
    const nodes = new DriveNodes(await standaloneNodesStore(deps), deps.now ? { now: deps.now } : {});
    const prior = nodes.nodeProfile(nodeId);
    if (prior === null) return null;
    // The record's omlx-* caps are join-time state the lane plan owns, not
    // profile the operator typed: feeding them back as requested caps kept
    // whatever the plan produced at the ORIGINAL join — a stale tier after
    // local-lanes.json, the RAM class or the model pick changed — advertised
    // until a manual leave+join, the dishonest-capacity gap `phm node lanes`
    // exists to name. Re-derive like a manual rejoin instead: strip the
    // plan-owned caps and let standaloneJoinCaps merge the plan's current
    // set. The keeps mirror localLaneNodeState: 'transient' (memory pressure,
    // unreadable telemetry) cannot disprove the advertised set, so it rides
    // forward exactly like a live record's caps do, and a probe that cannot
    // run is the same unknown — only a stable plan verdict lets the fresh
    // plan decide.
    const [{ isLocalModelCap }, { localLaneCaps, localLaneNodeState, probeLocalLanePlan }] = await Promise.all([
      import('../core/local-runtime/omlx/models.js'), import('../core/drive/nodes/local-model-caps.js')]);
    const laneProbe = probeLocalLanePlan(deps.localLanes);
    const advertised = localLaneCaps(prior.caps);
    const keep = laneProbe === null || localLaneNodeState(advertised, laneProbe.plan) === 'transient'
      ? advertised : [];
    // `keep` rides forward as the record's own advertisement, so it must not
    // reach standaloneJoinCaps as a requested cap: a probe that ran strips
    // requested omlx-* spellings as plan-owned and would drop exactly the
    // transient set this rejoin exists to preserve. Passing only the
    // non-local profile and unioning `keep` into the result keeps the
    // transient advertisement verbatim while every other local cap still
    // re-derives from the plan.
    const { caps } = await standaloneJoinCaps(
      (prior.caps ?? []).filter(c => !isLocalModelCap(c)), deps, laneProbe);
    const rejoinedCaps = keep.length === 0 ? caps : [...new Set([...caps, ...keep])];
    // auth rides the rejoin like owners/caps/slots: rejoin replaces the whole
    // record, so dropping it would reset a reported gh verdict to unreported —
    // gh jobs fenced 'auth' — until a --probe-auth beat lands, and forever when
    // the beater never probes (a plain `beat --watch` does not invent auth).
    return nodes.rejoin(nodeId, { owners: prior.owners, caps: rejoinedCaps,
      ...(prior.slots === undefined ? {} : { slots: prior.slots }),
      ...(prior.auth === undefined ? {} : { auth: prior.auth }) });
  } catch { return null; }
}

/** One live node's lane-cap advertisement verdict for `phm node lanes`. */
export interface LocalLaneNodeReport {
  nodeId: string;
  session: number;
  /** Local-model caps the node's record advertises, sorted. */
  advertised: string[];
  /** The caps the lane plan produces now. */
  planned: string[];
  /** 'differs' the plan produces caps the record lacks or a different set;
   * 'stale' the record still advertises local caps a stable plan state no
   * longer produces. */
  state: 'differs' | 'stale';
  /** The plan's backoff reason, carried on 'stale' rows only. */
  reason: string | null;
  /** The two commands that refresh the advertisement: caps are join-time
   * state, so a live node must leave before it can re-join. */
  leave: string;
  join: string;
}

/** What `phm node lanes` learned from the standalone registry: the live
 * nodes whose advertised local caps differ from the plan, and the join
 * coverage for a store with no live node at all. */
export interface LocalLaneCoverage {
  nodes: LocalLaneNodeReport[];
  /** The joins that would carry the plan's caps onto a live node. Caps are
   * join-time state, so a plan that produces caps on a store holding no live
   * node record advertises them nowhere: `joins` names the first join on a
   * record-less store, each expired record's profile-restoring rejoin, and —
   * when a scope the store knows only through queued jobs has no record to
   * re-join — the first join that would carry caps to it. Empty when a live
   * node exists — a matching advertisement needs nothing and a mismatch
   * already has its own leave+join report — or when the plan produces no
   * caps. */
  joins: string[];
}

/** The first join a lanes plan with caps but no node record is waiting on.
 * The store's known owner scopes (queued jobs, expired profiles) ride along
 * the way joinHint names them; an empty store keeps the <scope> placeholder
 * a first run must fill. */
function firstLaneJoin(scopes: string[]): string {
  const command = 'phm node join --owner <scope> --watch';
  return scopes.length === 0 ? command : `${command} — this store knows: ${scopes.join(', ')}`;
}

/** `phm node lanes` registry check: advertised caps are join-time state — a
 * beat never rewrites them and a watch-held session never re-derives them —
 * so a node that joined before local-lanes.json changed keeps stale lane
 * caps until it re-joins, and nothing else says so. Report each live
 * standalone node whose advertised local caps differ from the plan's, with
 * the leave+join that refreshes them. Pool machines skip the check: their
 * nodes live on the primary's witness and the worker re-derives caps at its
 * own join. A missing store file means no node ever joined here — the
 * coverage answer is the first join itself, which needs no store read (and
 * creates none: every store transaction writes nodes.json back); a failed
 * read reports nothing rather than failing the plan. */
export async function localLaneNodeReports(plan: Pick<OmlxLanePlan, 'caps' | 'backoff' | 'backoffReason'>,
  deps: NodeFleetDeps = {}): Promise<LocalLaneCoverage> {
  try {
    const { hasNodePool } = await import('./node-pool.js');
    if (hasNodePool()) return { nodes: [], joins: [] };
    const [{ DriveNodes }, { localLaneCaps, localLaneNodeState }, { isLocalModelCap }] = await Promise.all([
      import('../core/drive/nodes/index.js'), import('../core/drive/nodes/local-model-caps.js'),
      import('../core/local-runtime/omlx/models.js')]);
    // The existsSync pre-check keeps a lanes probe on a never-joined machine
    // from creating the store: every store transaction writes nodes.json back.
    // No file means no records and no scopes — the only coverage answer is
    // the first join, which the plan's caps make relevant.
    if (deps.store === undefined) {
      const [{ ashlrHome }, { join: joinPath }, { existsSync }] = await Promise.all([
        import('../core/cloud/store.js'), import('node:path'), import('node:fs')]);
      if (!existsSync(joinPath(ashlrHome(), 'nodes', 'nodes.json'))) {
        return { nodes: [], joins: plan.caps.length ? [firstLaneJoin([])] : [] };
      }
    }
    const drive = new DriveNodes(await standaloneNodesStore(deps), deps.now ? { now: deps.now } : {});
    const state = drive.snapshot();
    // A pool witness store's nodes are remote workers whose caps their own
    // joins manage — a local leave+join hint would be wrong for them.
    if (state.pool !== undefined) return { nodes: [], joins: [] };
    const out: LocalLaneNodeReport[] = [];
    const expired: typeof state.nodes = [];
    let live = 0;
    for (const rec of state.nodes) {
      if (rec.expiresAt <= state.observedAt) { expired.push(rec); continue; }
      live += 1;
      const advertised = localLaneCaps(rec.caps);
      const verdict = localLaneNodeState(advertised, plan);
      if (verdict !== 'differs' && verdict !== 'stale') continue;
      // The re-join keeps every non-local cap the record advertised and
      // drops the local ones: join re-derives the version cap and merges
      // the plan's current lane caps, so the refreshed advertisement
      // carries exactly the plan's local set — never a stale tier the
      // earlier join happened to advertise.
      const refreshCaps = (rec.caps ?? []).filter(c => !isLocalModelCap(c));
      out.push({ nodeId: rec.nodeId, session: rec.session, advertised, planned: [...plan.caps],
        state: verdict, reason: verdict === 'stale' ? plan.backoffReason : null,
        leave: `phm node leave --node ${rec.nodeId} --session ${rec.session}`,
        join: joinHintCommand(rec.nodeId, { owners: rec.owners, caps: refreshCaps,
          ...(rec.slotsBound === undefined ? {} : { slots: rec.slotsBound }) }, { watch: true }) });
    }
    // With caps to advertise and no live record to carry them, name the join
    // that closes the gap: the first join when the store holds no node
    // records at all (left nodes leave none), or each expired record's
    // profile-restoring rejoin — the same non-local-cap refresh a live
    // node's report prescribes, minus the leave an expired session cannot
    // take.
    const joins: string[] = [];
    if (plan.caps.length > 0 && live === 0) {
      if (expired.length === 0) {
        joins.push(firstLaneJoin(ownerScopesFromState(state)));
      } else {
        for (const rec of expired.sort((a, b) => a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0)) {
          const refreshCaps = (rec.caps ?? []).filter(c => !isLocalModelCap(c));
          joins.push(joinHintCommand(rec.nodeId, { owners: rec.owners, caps: refreshCaps,
            ...(rec.slotsBound === undefined ? {} : { slots: rec.slotsBound }) }, { watch: true }));
        }
        // An expired record restores only the scopes it joined under; a scope
        // the store knows through queued jobs alone has no record to re-join,
        // so the first join that would carry caps to it is named too — the
        // same coverage the record-less branch gives every known scope.
        const covered = new Set(expired.flatMap(rec => rec.owners ?? []));
        const scopes = ownerScopesFromState(state);
        if (scopes.some(scope => !covered.has(scope))) joins.push(firstLaneJoin(scopes));
      }
    }
    return { nodes: out.sort((a, b) => a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0), joins };
  } catch { return { nodes: [], joins: [] }; }
}

/** The standalone join reply's disk reading: statfs of the home directory —
 *  the filesystem the clone, node_modules, npm's cache and test artifacts
 *  land on — the same probe `phm node contributor status` runs. A statfs
 *  that cannot run (an unresolvable home, a filesystem that refuses the
 *  call) or a reading that is not a usable byte count degrades to null,
 *  the measurement's unknown state, never a guessed verdict. */
function probeJoinDiskFree(): number | null {
  try {
    const disk = statfsSync(homedir());
    const free = disk.bavail * disk.bsize;
    return Number.isFinite(free) && free >= 0 ? free : null;
  } catch { return null; }
}

/** The standalone join reply's memory reading: the platform headroom
 *  telemetry — allocatable share, used swap and the kernel pressure level —
 *  reported through allocatableMemoryHeadroom, which re-sources freePercent
 *  to the same allocatable figure `phm node capacity` publishes (the
 *  admission reading's own freePercent counts only unallocated+speculative
 *  pages on macOS and reads near zero on a healthy Mac). The verdict measures
 *  the RAM every other surface already watches and still gates on the kernel
 *  pressure level, never this percentage. A platform with no reader or
 *  telemetry that cannot be read degrades to null, the measurement's unknown
 *  state, never a guessed verdict; each platform reader already degrades its
 *  own failures to null and the outer catch keeps a reader that throws
 *  inside the same contract. */
function probeJoinMemoryHeadroom(): HostHeadroom | null {
  try { return allocatableMemoryHeadroom(); } catch { return null; }
}

export async function cmdNodeFleet(verb: string, args: string[], deps: NodeFleetDeps = {}): Promise<number> {
  // `--json` is a boolean flag and a standalone `--json` token can never be a
  // flag value (values starting with `--` are refused), so argv alone proves
  // the caller asked for JSON even when flag parsing fails first.
  const json = args.includes('--json');
  // Operator-facing label for the standalone store, resolved once the store
  // modules load; the catch's fix text names the real $ASHLR_HOME/nodes
  // (home-contracted) instead of assuming the default ~/.ashlr spelling.
  let nodesDirLabel = '~/.ashlr/nodes';
  // Whether a `join` argv parsed cleanly. The catch rides JOIN_REPLY_POINTERS
  // on the error envelope only then: a parse-level refusal — a stray
  // positional that may be a masked flag value — keeps the minimal {error}
  // shape, so the pointers' `<scope>` placeholder can never leak into an
  // envelope that must not echo what the operator typed.
  let joinParsed = false;
  // The advertisement fields a join reply reports (autoCaps through packCaps),
  // computed once inside the join block where the probe results and the
  // resolved caps are in scope, then spread onto BOTH the success reply and a
  // refused join's error envelope — the probes ran before the store write
  // either way, so a node-live or store refusal reports the identical set a
  // successful join would. Function-scoped like joinParsed so the catch can
  // read it; undefined for every non-join verb and for a join refused before
  // its probes ran (unsupported-runtime, missing-flag, bad-caps), where there
  // is honestly nothing probed to report.
  let joinAdvertisement: Record<string, unknown> | undefined;
  try {
    // `join --watch` is a dispatcher-level keep-alive like `beat --watch`: the
    // watch flags are stripped here so the fleet parser never sees them, and a
    // successful standalone join hands its new session to the beat watch loop.
    let joinWatch: NodeWatchFlags | null = null;
    if (verb === 'join' && hasNodeWatchFlag(args)) {
      const parsed = parseNodeWatchFlags(args);
      if ('error' in parsed) throw new UsageError('usage', parsed.error, 'Run: phm node join --help');
      joinWatch = parsed;
      args = parsed.base;
    }
    // `--task-file` resolves to the --task-part/--task-sha256 args the store
    // already transports, before parsing — so the standalone and pool paths
    // both see only flags the shared parser and wire already accept.
    if (verb === 'enqueue') args = await resolveEnqueueTaskFile(args, deps.readTaskStdin ?? readTaskFileStdin);
    const flags = parseNodeFleetFlags(verb, args);
    // A join argv that parsed is a join reply whatever happens next — the
    // runtime floor, bad caps, node-live, a store refusal — so the catch
    // below spreads JOIN_REPLY_POINTERS on its error envelope exactly as the
    // success path does. Parse-level refusals (this line, the watch-flag
    // parse above) leave it false and keep the minimal {error} shape.
    if (verb === 'join') joinParsed = true;
    if (!deps.store) {
      const { cmdNodePool, hasNodePool } = await import('./node-pool.js');
      if (hasNodePool()) {
        // A pool join releases its probe session on purpose and workers hold
        // their own sessions per batch, so the standalone keep-alive has no
        // pool meaning — refuse rather than silently drop --watch.
        if (joinWatch !== null) throw new UsageError('usage',
          'join --watch keeps a standalone registry session alive; this Mac is in a node pool, where join releases its probe session and workers hold their own sessions per batch.',
          'Run: phm node join --json, then phm node worker --runner /absolute/host-owned-runner --json');
        return cmdNodePool(verb, args);
      }
    }
    // Parsing happens first and the store modules load after it, so a usage error never touches (or creates) state.
    const [{ DriveNodes }, { probeGhAuth, nodeAuthOf }, { ashlrHome, ashlrHomePath },
      { localPhmVersion, planNodeSelfUpdate }, { installedAgentClis }] = await Promise.all([
      import('../core/drive/nodes/index.js'), import('../core/drive/nodes/auth-probe.js'),
      import('../core/cloud/store.js'),
      import('../core/drive/nodes/phm-version.js'),
      import('../core/drive/nodes/provider-binary.js')]);
    nodesDirLabel = ashlrHomePath('nodes');
    const drive = new DriveNodes(await standaloneNodesStore(deps), deps.now ? { now: deps.now } : {});
    // The join reply's gh verdict keeps the probe's wide GhAuthVerdict:
    // 'absent' — no gh binary resolved on PATH or at the checked install
    // paths — is a completed check that names the install fix, where
    // 'unknown' would claim a check that could not complete. Everything that
    // stores or routes on the verdict keeps NodeAuth's three states:
    // nodeAuthProbe folds 'absent' into 'unknown' for the node record's auth
    // and beat --probe-auth, the same fold probeLocalAuth applies.
    const ghProbe = deps.probeAuth ?? probeGhAuth;
    const nodeAuthProbe = (): NodeAuth => nodeAuthOf(ghProbe());
    // One registry snapshot feeds every diagnostic below (rejoin,
    // stale-beat, auth-beat, plan-empty, secrets and expired-node hints).
    // Each nodes.snapshot() is a lock, a read and a write+fsync on the local
    // store, so resolving lazily and sharing keeps status/list/plan from
    // paying that per hint — and keeps every note describing the same
    // point-in-time state. A --json reply pays the snapshot only where a
    // field needs it — routed plan routes for `pull` and secret names, an
    // explicit --owner for the scope correction, an empty route set for
    // `empty` — and a verb with no diagnostics never touches the store. A
    // failed read degrades each hint exactly as its own snapshot failure did.
    let diagState: NodesState | null | undefined;
    const diagSnapshot = (): NodesState | null => {
      if (diagState === undefined) {
        try { diagState = drive.snapshot(); } catch { diagState = null; }
      }
      return diagState;
    };
    // Join's lane probe runs once; a malformed local-lanes.json rides the reply
    // as a diagnostic below instead of silently costing the node its lane caps.
    let localLaneError: string | null = null;
    // The `phm node lanes --init` command the lane probe says would enable
    // local-model caps on this machine (absent config on a supported platform),
    // named in a bare join's reply as the sign-in-free compute path.
    let localLaneInit: string | null = null;
    // What the reply says once local-lanes.json exists: the advertised
    // model/slots, or the held reason when an enabled config's plan backs off.
    let localLaneReport: LocalLaneJoinReport | null = null;
    // The sign-in lanes a bare join advertised, named in the reply so the caps
    // list never reads as a choice the operator made.
    let autoCaps: string[] | undefined;
    // The community agent CLIs installed on this machine that the sign-in
    // probe does not cover, named in the reply as --caps candidates.
    let installedClis: string[] | undefined;
    // The per-provider sign-in verdicts the join's probe paid for, kept for
    // the reply: on a bare join a CLI installed but not signed in never
    // reaches autoCaps, and on an explicit --caps naming a provider lane the
    // cap may already advertise a CLI that cannot serve — naming it with its
    // login fix beats letting the advertisement read as verified either way.
    let providerProbes: ProviderProbe[] | undefined;
    // The gh login verdict the join's probe already paid for — the bare
    // join's sign-in probe, or the once-per-join check an explicit --caps
    // advertising gh runs below; joinAuth reuses it for the record and the
    // reply instead of probing twice. It keeps the probe's wide
    // GhAuthVerdict so the reply's ghSignIn can name 'absent' and ghLogin
    // can draw the same install-first boundary on either path; joinAuth
    // folds it to the NodeAuth the record validates.
    let joinGhAuth: GhAuthVerdict | undefined;
    // The same verdict folded to NodeAuth, computed before runNodeFleet so it
    // can ride the join itself: a node that advertises gh records its probed
    // login on the record at join, so gh jobs route immediately instead of
    // reporting "lack local gh auth" until the first --probe-auth beat. Only
    // the standalone path sets it — the SSH endpoint's join leaves auth to
    // worker beats.
    let joinAuth: NodeAuth | undefined;
    // The phm-<version> spellings --caps carried that this build's stamp
    // replaced, kept for the reply: join owns the marker, so a requested
    // spelling the advertisement does not carry is named under
    // replacedVersionCaps rather than silently dropped — the same
    // adjusted-input honesty dropped/unverifiedCaps/capSuggestions give.
    let joinReplacedVersionCaps: string[] | undefined;
    // The omlx-* spellings --caps carried that the lane plan did not
    // produce, kept for the reply under the same rule: the plan owns those
    // caps, so a requested tier it cannot serve is named under
    // replacedLocalModelCaps rather than advertised as verified capacity.
    let joinReplacedLocalModelCaps: string[] | undefined;
    if (verb === 'join') {
      // Join is the first command every new node runs, so an unsupported
      // runtime is refused here — before the hostname default, the sign-in
      // probes or the store write — with the same floor `phm doctor`
      // enforces, instead of being discovered later as opaque beat or pull
      // failures. The check stays in the CLI layer like the --node default
      // and the version cap: runNodeFleet is shared with the SSH endpoint,
      // where the joining worker's runtime — not this host's — is what
      // matters. Like the other state refusals (node-live, session-expired)
      // this is a valid request the environment cannot serve: exit 1.
      const runtime = deps.nodeVersion?.() ?? process.version;
      if (!nodeRuntimeSupported(runtime)) {
        throw new UsageError('unsupported-runtime',
          `This computer runs Node.js ${runtime}; Phantom requires stable Node.js ${NODE_RUNTIME_MIN} or newer.`,
          `${NODE_RUNTIME_INSTALL} Then retry the join. Run \`phm node join --help\` for its options.`, 1);
      }
      // A standalone join defaults --node to this computer's sanitized hostname,
      // the same default a pool join applies. Like the version cap below it stays
      // in the CLI layer: runNodeFleet is shared with the SSH endpoint, where the
      // joining worker — not this host — owns the node id it reports. A hostname
      // that cannot form a valid id gets the same named refusal the pool join
      // prints (node-pool.ts) instead of the bare missing-flag error, which never
      // says why --node is needed on a join that was meant to default it.
      if (!flags.has('--node')) {
        const id = nodeSampleHostId(deps.hostname ?? hostname);
        if (!validId(id)) throw new UsageError('missing-flag',
          'This computer\'s hostname cannot form a node id; pass --node <id> explicitly.',
          'Pass --node <id>: node ids start with a letter or digit and use only letters, digits and . _ : / - . Run: phm node --help');
        flags.set('--node', id);
      }
      // A bare join (no --caps) advertises the lanes this machine's own
      // sign-ins support — the same sign-in probe a pool worker runs —
      // so a first node does not have to know the cap names: sign in to codex,
      // claude or gh here and the join advertises that lane. An explicit
      // --caps stays the complete manual advertisement and skips the probe.
      if (!flags.has('--caps')) {
        const detected: { lanes: string[]; ghAuth?: GhAuthVerdict; providers?: ProviderProbe[] } = deps.providerLanes !== undefined
          ? { lanes: deps.providerLanes(), providers: deps.providerStates?.() }
          : await joinSignInLanes(ghProbe, deps.providerStates);
        const lanes = [...new Set(detected.lanes)].sort();
        providerProbes = detected.providers;
        // The probe outcome rides the reply even when empty: autoCaps: [] says
        // "probed, found no sign-ins" where an absent key means the operator
        // passed --caps and no probe ran — the same distinction the pool
        // worker's 'no-local-provider-login' hold makes for a lane-less join.
        autoCaps = lanes;
        joinGhAuth = detected.ghAuth;
        if (lanes.length > 0) flags.set('--caps', lanes.join(','));
        // The sign-in probe covers only codex, claude and gh; a community node
        // whose agent CLIs are aider, gemini or the other measured harnesses
        // would otherwise join with no lanes and no hint that --caps takes any
        // capability name. Name the installed CLIs as candidates — file
        // presence only, so "installed" never claims "signed in".
        installedClis = deps.installedClis !== undefined ? deps.installedClis()
          : deps.providerLanes !== undefined ? [] : installedAgentClis();
      } else {
        // An explicit --caps that names nothing is a scripting accident
        // (`--caps "$EMPTY"`), not a deliberate empty advertisement: silently
        // joining with zero work caps where a bare join would have
        // auto-detected this machine's sign-ins leaves a first-run node that
        // looks joined but can never take a lane job. The pool wire still
        // accepts an empty --caps (a lane-less worker legitimately joins with
        // none), so this refusal stays on the standalone CLI path only.
        // nodeFleetListItems also refuses a real entry beside an empty one —
        // checked here because the version and lane merges below rewrite
        // --caps before runNodeFleet's own list validation can see it.
        const named = nodeFleetListItems(flags.get('--caps'), '--caps');
        if (named.length === 0) {
          throw new UsageError('bad-caps', '--caps needs at least one capability.',
            'Omit --caps to auto-detect this machine\'s sign-ins, or name capabilities such as build,gh. Run: phm node --help');
        }
      }
      // A standalone join advertises this build as a `phm-<version>` cap, the
      // same report a pool worker sends, and this machine's planned local-model
      // lane caps — the merge standaloneJoinCaps shares with the watch's
      // session-expired rejoin, so a rejoined node advertises exactly what a
      // manual rejoin would. Both stay in the CLI layer: runNodeFleet is shared
      // with the SSH endpoint, where the joining worker's own machine — not
      // this host — owns the version and lanes it reports. A malformed
      // local-lanes.json contributes nothing either, but its parse error is
      // kept for the reply: silently dropping a lane the operator asked for is
      // exactly the failure `phm node lanes` exists to explain.
      const requested = nodeFleetListItems(flags.get('--caps'), '--caps');
      const advertised = await standaloneJoinCaps(requested, deps);
      localLaneError = advertised.laneError;
      localLaneInit = advertised.laneInit;
      localLaneReport = advertised.laneReport;
      joinReplacedVersionCaps = advertised.replacedVersionCaps.length > 0 ? advertised.replacedVersionCaps : undefined;
      joinReplacedLocalModelCaps = advertised.replacedLocalModelCaps.length > 0 ? advertised.replacedLocalModelCaps : undefined;
      flags.set('--caps', advertised.caps.join(','));
      // --caps is final here, so the gh verdict the reply reports can be paid
      // once and stamped on the node record by the join itself: an `ok` routes
      // gh jobs from the start, `missing`/`unknown` keeps the auth fence up
      // with the same fix a later plan would print. The bare join's sign-in
      // probe already answered; an explicit --caps pays the same
      // `gh auth status --json hosts` check a --probe-auth beat runs, once, here instead of
      // after the join. A probe seam that throws stamps 'unknown': the check
      // could not verify the login. joinGhAuth keeps the probe's wide
      // verdict — the bare join's or this explicit --caps' — and folds
      // through nodeAuthOf: 'absent' has no NodeAuth state, so the record
      // (and the ghAuth the reply mirrors from it) reads 'unknown', the
      // same fold a --probe-auth beat applies. The wide verdict stays on
      // joinGhAuth so ghLogin can still tell 'absent' (install first)
      // from 'unknown'.
      if (advertised.caps.includes('gh')) {
        if (joinGhAuth !== undefined) joinAuth = nodeAuthOf(joinGhAuth);
        else {
          try { joinGhAuth = ghProbe(); joinAuth = nodeAuthOf(joinGhAuth); } catch { joinAuth = 'unknown'; }
        }
      }
      // An explicit --caps that names a provider lane — codex or claude, or
      // a pack cap that executes one — claims sign-in-gated work the same
      // way a bare join's auto-detected lane does, but the lane probe was
      // skipped. Pay the same per-provider sign-in check here, once, so the
      // reply names an installed CLI whose check did not pass under
      // providerSignIn exactly as a bare join does; a --caps with no
      // provider lane pays nothing. 'absent' stays with unverifiedCliCaps,
      // which already names a missing binary. The providerLanes seam marks
      // a stubbed machine probe: without providerStates the check stays
      // unrun, the same boundary the bare join's providerProbes follow.
      if (autoCaps === undefined && advertised.caps.some(cap => providerLaneCap(cap) !== null)) {
        const { probeProviderStates } = await import('../core/drive/nodes/worker.js');
        providerProbes = deps.providerStates?.() ??
          (deps.providerLanes === undefined ? probeProviderStates() : undefined);
      }
      // Every probe the reply reports has now run and the advertised caps are
      // final, so build the advertisement fields once here — `advertised` and
      // the probe lets are in scope — and stash them for the success reply
      // below and the refused-join catch alike. `caps` is the same deduped,
      // sorted list runNodeFleet's reply carries as `caps` (advertisedCaps),
      // so a refused join names exactly what a successful one would.
      joinAdvertisement = await joinAdvertisementReply({
        autoCaps, installedClis, localLaneInit, providerProbes, joinGhAuth, joinAuth,
        caps: [...new Set(advertised.caps)].sort(),
        joinReplacedVersionCaps, joinReplacedLocalModelCaps, localLaneError, localLaneReport,
        cliBinaryDeps: deps.cliBinaryDeps, localLanes: deps.localLanes,
      });
    }
    // rejoinWatch: this path only runs with no pool config (or an injected
    // store), so a session-expired fix may name `join --watch` — the command
    // that both creates the session and holds it live.
    // A bare beat is the paced (non-watch) keep-alive docs/NODE-ROUTER.md
    // describes: attach the same fresh capacity and host-stats samples
    // `beat --watch` sends each pass, so every standalone beat reports honest
    // measured capacity — a paced beater no longer needs a separate
    // `phm node measure` per beat, and gains --host-stats, which had no manual
    // form. Each flag the caller passed still wins and a failed measurement
    // omits the flag (unknown, never a guess). Pool beats delegated to
    // cmdNodePool above carry the worker's own sample, and watch beats arrive
    // here already measured, so neither is touched twice.
    if (verb === 'beat') {
      // --capacity/--host-stats pin a sample only when non-empty: the
      // `$(phm node measure)` paste on a held machine arrives as an empty
      // value, and counting it as pinned would suppress the fresh
      // self-measurement — the beat would report no capacity and no --slots 0
      // hold where a bare beat reports honestly. --slots and --usage stay
      // presence-based: an empty value is malformed input the parser must
      // still refuse, not an unpinned flag.
      const pinned = (name: string) => name === '--slots' || name === '--usage' ? flags.has(name) : (flags.get(name) ?? '') !== '';
      // The derived --usage needs this beat's node/session and a claims read:
      // an explicit beatSample.claims wins, an injected test store reads no
      // real registry (claims stays unset — hermetic), and production
      // standalone beats default to this machine's own nodes.json, the same
      // authority the beat writes. A missing --session parses to undefined
      // and the flag simply stays off — the beat parser refuses the beat
      // itself either way.
      const sessionRaw = flags.get('--session');
      const beatTarget = { nodeId: flags.get('--node'),
        session: sessionRaw !== undefined && /^\d+$/.test(sessionRaw) ? Number(sessionRaw) : undefined };
      // A first beat has no claims to report. Its usage probe must leave a
      // missing Windows registry for the transaction's lock to bootstrap.
      const canReadClaims = deps.store === undefined && (process.platform !== 'win32' ||
        existsSync(join(ashlrHome(), 'nodes', 'nodes.json')));
      for (const [name, value] of beatMeasurementFlags(pinned, {
        ...(deps.beatSample ?? {}),
        claims: deps.beatSample?.claims ?? (canReadClaims ? standaloneClaims : undefined),
      }, beatTarget)) flags.set(name, value);
    }
    const out = runNodeFleet(verb, flags, drive, nodeAuthProbe, { rejoinWatch: true, joinAuth });
    // Standalone join names its keep-alive beat. This stays out of runNodeFleet:
    // pool replies already carry their own `next` (the worker command) and a
    // `next` inside result.result would override it in the spread below. The
    // hint is the --watch loop, the only beat form that keeps the session
    // live past the 30 s expiry; a node that advertised `gh` also gets
    // --probe-auth, because routing refuses gh jobs until a heartbeat reports
    // a working local gh login.
    if (verb === 'join') {
      const { rememberPoolNode } = await import('../core/pools/nodes.js');
      rememberPoolNode(homedir(), String(out['nodeId']));
      const caps = out['caps'];
      const advertisesGh = Array.isArray(caps) && caps.includes('gh');
      const probe = advertisesGh ? ' --probe-auth' : '';
      out['next'] = `phm node beat --node ${String(out['nodeId'])} --session ${String(out['session'])}${probe} --watch`;
      // This path only runs with no pool config (cmdNodePool owns pooled
      // joins), so the store is this machine's private ~/.ashlr/nodes: name
      // that boundary in the reply instead of letting a first-time node
      // assume it joined a shared fleet.
      out['registry'] = 'local';
      // The text answer's closing line points at the guided first-run
      // walkthrough this join starts; the --json reply carried `next` and
      // `registry` but no pointer to it, so an agent driving the documented
      // --json join — the audience add-a-computer.md addresses — never learned
      // the walkthrough exists. JOIN_REPLY_POINTERS carries the same
      // guide/guideUrl and contributorFleet fields the refused-join error
      // envelope below spreads, so a successful and a refused first run name
      // identical pointers — the const's comment holds the per-field why.
      out['guide'] = JOIN_REPLY_POINTERS.guide;
      out['guideUrl'] = JOIN_REPLY_POINTERS.guideUrl;
      out['contributorFleet'] = JOIN_REPLY_POINTERS.contributorFleet;
      // The advertisement fields — autoCaps through packCaps — were built once
      // inside the join block (joinAdvertisementReply) from the probe results
      // and the resolved caps, so this reply and a refused join's error
      // envelope carry the identical set.
      Object.assign(out, joinAdvertisement ?? {});
      // A join into a scope already holding routable work names it: the
      // keep-alive line says how to stay live, but a first-run node also needs
      // to know there is work to pull and the command that takes it. Count the
      // jobs the router assigns to this node — the same planRoutes read pull
      // makes, so the count is exactly what successive `phm node pull`s can
      // hand out, never a guess at the queue. The owner fence inside the
      // router scopes every assignment to the joined owners, so one unscoped
      // plan covers them all; nodes already live keep their better routes and
      // only this node's assignments count. Best-effort like the enqueue
      // route annotation: a plan that cannot run leaves the bare join reply.
      let routedToNode = false;
      try {
        const nodeId = String(out['nodeId']);
        const routed = drive.plan().filter(route => route.nodeId === nodeId).length;
        if (routed > 0) { out['routedJobs'] = routed; routedToNode = true; }
      } catch {
        // The join already succeeded; a route count that cannot be planned is
        // an annotation, not a reason to fail it — the same degrade the
        // enqueue route annotation uses.
      }
      // routedJobs absent is the common first run — an empty scope, or work
      // the new caps fence out — and the reply used to end at "stay live":
      // the enqueue→plan→pull proof loop lived only in docs/add-a-computer.md,
      // which an agent driving --json had to fetch to discover. tryJob hands
      // that loop over with this join's scope and session filled in, so the
      // reply itself proves the node can take work. It stays off while
      // routedJobs counts real work — the pull line already names the next
      // step — and this block is standalone-only anyway (cmdNodePool owns
      // pooled joins, whose workers pull on their own loop, the same rule
      // `next` follows). The job id stays a <jobId> placeholder — ids are
      // single-use and operator-chosen, the same placeholder the empty-queue
      // hints print. `owner` names the first joined scope; every joined scope
      // is equally valid, so a multi-owner join can substitute another. A
      // bare job — no --requires — carries no cap, auth or decline fence, so
      // plan routes it to any live node in the scope and names which; pull
      // runs on that node, this one in the single-node case.
      if (!routedToNode) {
        const tryOwner = (out['owners'] as string[])[0];
        if (tryOwner !== undefined) {
          out['tryJob'] = { owner: tryOwner,
            enqueue: `phm node enqueue --job <jobId> --owner ${tryOwner} --json`,
            plan: `phm node plan --owner ${tryOwner}`,
            pull: `phm node pull --node ${String(out['nodeId'])} --session ${String(out['session'])}` };
        }
      }
      // A mistyped --owner lands silently at join: the node joins a scope the
      // store may not know while populated ones exist, and only a later
      // status/list on the empty scope names them. The join is the first
      // command a new node runs, so name the other scopes the store knows —
      // minus the ones this node just joined — while the correction is still
      // cheap. The joined node's own owners are already in the store, so they
      // filter out and only genuinely other scopes remain.
      const joinedOwners = out['owners'] as string[];
      const otherScopes = (knownOwnerScopes(drive) ?? []).filter(s => !joinedOwners.includes(s));
      if (otherScopes.length > 0) out['knownScopes'] = otherScopes;
      // Disk is the one machine-readiness signal the join reply used to omit:
      // ghAuth, providerSignIn, unverifiedCaps and the lane reports each name
      // a condition that keeps advertised caps from serving jobs, and free
      // space is the same class — below the pool's floor the node would hold
      // 'disk-pressure' on its next capacity sample. Reported in the same
      // {freeBytes, verdict} shape `phm node contributor status` emits so
      // --json consumers read one contract; statfs is paid once at join and
      // never refuses it — an unreadable filesystem reports 'unknown'.
      const diskRead = (deps.diskFree ?? probeJoinDiskFree)();
      out['disk'] = contributorDisk(diskRead);
      // Memory is the other machine-headroom signal in the same class: RAM
      // is what `npm ci`, test runs and verify-changed.mjs allocate against,
      // and above the pool's assessHostHeadroom floor the node would hold
      // 'memory-pressure' on its next capacity sample — the join reports it
      // while closing an app is still cheap. Reported in the same
      // {freePercent, pressureLevel, verdict} shape `phm node contributor
      // status` emits so --json consumers read one contract; the platform
      // read is paid once at join and never refuses it — unreadable
      // telemetry reports 'unknown'.
      const memoryRead = (deps.memoryHeadroom ?? probeJoinMemoryHeadroom)();
      out['memory'] = contributorMemory(memoryRead);
      // Capacity is the compute offer those same two readings feed: the
      // {ramBytes, slots, held} assessNodeCapacity derives from this
      // machine's RAM, memory headroom and free disk — the pre-lease offer
      // a join starts from, reported in the same shape `phm node contributor
      // status` publishes under `capacity`. It costs no third probe: the
      // assessment reuses the diskRead/memoryRead the verdicts above already
      // paid for, and a held offer names why (`held`) rather than reading
      // as a silent zero. `slots` is what the machine could offer, not the
      // advertised bound — `slots`/`slotsBound` and each beat's measured
      // sample own that. A null read (probe seam or a platform with no
      // honest figure) leaves the field unreported, never a guessed number.
      // Whole-host admission (admission.ts): RAM-scaled slots, this node's
      // fleet-profile override and the load gate, with a plain-words reason.
      const joinedNode = String(out['nodeId']);
      const capacity = (deps.joinCapacity ?? (() => assessNodeCapacity(totalmem(), memoryRead, diskRead, false,
        { readCpu: readHostCpu, node: joinedNode, policy: profileAdmission(nodeProfile(joinedNode)) })))();
      if (capacity !== null) out['capacity'] = capacity;
    }
    // complete closes the manual claim loop pull opened; name the pull that
    // asks for the next job on the still-live session, the same way join
    // names its keep-alive beat. This stays in the CLI layer like join's
    // next: runNodeFleet is shared with the SSH endpoint, where a pool worker
    // pulls on its own loop and a hand-typed `phm node pull` would mislead.
    if (verb === 'complete') {
      const nodeId = flags.get('--node'), session = flags.get('--session');
      if (nodeId !== undefined && session !== undefined) {
        out['next'] = `phm node pull --node ${nodeId} --session ${session}`;
      }
    }
    // A declined release frees this session the same way complete does, and
    // the declined job is fenced from it — so the pull that asks for the next
    // job can only return different work, the guarantee complete's next
    // relies on. A plain release leaves its job routable to this session,
    // where a pull could hand the same job straight back, so it names no
    // next. This stays in the CLI layer like complete's: runNodeFleet is
    // shared with the SSH endpoint, where a pool worker pulls on its own loop
    // and a hand-typed `phm node pull` would mislead.
    if (verb === 'release' && out['released'] === true && out['declined'] === true) {
      const nodeId = flags.get('--node'), session = flags.get('--session');
      if (nodeId !== undefined && session !== undefined) {
        out['next'] = `phm node pull --node ${nodeId} --session ${session}`;
      }
    }
    // A held withdraw is the one lifecycle answer that reports a deferred
    // action — re-run the withdraw once the claim lapses or the job completes
    // — yet handed a --json consumer no runnable command, the same gap the
    // empty pull's heartbeatStale fix below closes. expiresAt already names
    // when the retry lands; `next` names the command itself so a script drives
    // the retry loop off the reply instead of reconstructing argv. The command
    // is the one the doc prescribes ("run the same command again"): withdraw
    // reads a completed job and a lapsed claim correctly either way, so the
    // same retry serves both resolutions. Stays in the CLI layer like the
    // other `next` fields: runNodeFleet is shared with the SSH endpoint,
    // where a pool producer withdraws through the pool, not `phm node`.
    if (verb === 'withdraw' && out['state'] === 'held') {
      const jobId = flags.get('--job'), owner = flags.get('--owner');
      if (jobId !== undefined && owner !== undefined) {
        out['next'] = `phm node withdraw --job ${jobId} --owner ${owner}`;
      }
    }
    // A fresh enqueue's reply is the bare id; the job it queued is the same one
    // `phm node plan` routes, so name that assignment — a node id, or the plan's
    // own fix when no live node can take it — instead of leaving the first
    // enqueue a dead end only a separate `plan` reveals. Only enqueued:true
    // carries it: an idempotent retry's stored job may already be running or
    // finished, where a route would mislead. The plan verb is re-run rather than
    // drive.plan so the fix keeps the standalone --watch keep-alive `plan`
    // prints; the enqueue flags already hold --owner, which plan reads. Reply-
    // level like join's `next`, so it rides --json too; the pool path returned
    // to cmdNodePool above.
    // A claimed job's lease slides 30 s from the last renew. Text output prints
    // the keep-alive; --json pullers get the same command as `next`, the way
    // join hands beat keepers theirs. Stays in the CLI layer: runNodeFleet is
    // shared with the SSH endpoint. The --watch suffix follows text mode's
    // hasWork rule: a job carrying a pack or embedded task text is real work
    // that outlives the lease window, so its keep-alive is the watch renew; a
    // bare connectivity ping finishes inside it and needs only the plain
    // renew — prescribing --watch there would hold a watch for work that never
    // arrives.
    if (verb === 'pull' && out['pulled'] === true) {
      const claim = out['claim'] as { jobId: string; nodeId: string; session: number; token: number; leaderToken: number };
      const pulledJob = out['job'] as { pack?: unknown; task?: { text?: unknown } } | undefined;
      const hasWork = pulledJob?.pack !== undefined ||
        (typeof pulledJob?.task?.text === 'string' && pulledJob.task.text.length > 0);
      out['next'] = `phm node renew --job ${claim.jobId} --node ${claim.nodeId} --session ${claim.session}`
        + ` --token ${claim.token} --leader-token ${claim.leaderToken}` + (hasWork ? ' --watch' : '');
    }
    // An empty pull that finds the session live but the heartbeat stale is the
    // one reply that names the problem (`heartbeatStale`) yet handed a --json
    // consumer no runnable fix — join's `next`, pull's own success `next`,
    // complete's and release's all name theirs. The restoring beat is the same
    // command join prints and status/list's staleBeats name, --probe-auth
    // included for a gh-advertising node: the reply's `caps` field carries the
    // advertisement, the same signal join reads off its own reply. Stays in
    // the CLI layer like the other `next` fields: runNodeFleet is shared with
    // the SSH endpoint, where a pool worker beats on its own loop.
    if (verb === 'pull' && out['pulled'] === false && out['heartbeatStale'] === true) {
      const caps = out['caps'];
      const advertisesGh = Array.isArray(caps) && caps.includes('gh');
      const probe = advertisesGh ? ' --probe-auth' : '';
      out['next'] = `phm node beat --node ${String(out['nodeId'])} --session ${String(out['session'])}${probe} --watch`;
    }
    if (verb === 'enqueue' && out['enqueued'] === true) {
      try {
        const planned = runNodeFleet('plan', flags, drive, nodeAuthProbe, { rejoinWatch: true })['routes'] as RouteAssignment[] | undefined;
        const route = planned?.find(a => a.jobId === String(out['jobId']));
        if (route !== undefined) out['route'] = route;
      } catch {
        // The job is already recorded; a route that cannot be planned is an
        // annotation, not a reason to fail the enqueue that just succeeded —
        // the reply falls back to the bare id, the same degrade liveSession
        // and the join gh probe already use.
      }
      // --requires is the same open cap namespace --caps advertises, typed by
      // the same hand: a near-miss (`gkemini` for `gemini`) queues a job that
      // routes only to a node advertising the misspelling — and the plan's
      // caps fix would bake the typo into the rejoin --caps it prints. The
      // join already names the likely spelling under capSuggestions; the
      // enqueue reply carries the same map for the requires it just stored.
      // enqueued:true only — a retry's stored spec governs routing, so the
      // request's requires are not what the job waits on. capSpellSuggestions
      // never refuses or rewrites: names are open, the enqueue stands as
      // typed, and exact known spellings, version stamps, short prefixes,
      // custom names and ambiguous near-ties never appear.
      const required = nodeFleetListItems(flags.get('--requires'), '--requires');
      if (required.length > 0) {
        const { capSpellSuggestions } = await import('../core/drive/nodes/cap-suggest.js');
        const capSuggestions = capSpellSuggestions(required);
        if (Object.keys(capSuggestions).length > 0) out['capSuggestions'] = capSuggestions;
      }
    }
    // status/list name each expired node's rejoin command. Text prints it as
    // a trailing annotation; --json carries it per node as `recovery` (merged
    // below) so an agent consumer reads the runnable fix off the node record
    // instead of round-tripping a session-expired error for it — the same
    // per-node command contributor status's localNodes already reports. The
    // profile reads share one memoized snapshot and run only for status/list;
    // with no expired node the hint returns before touching the store.
    const rejoin = (verb === 'status' || verb === 'list') ? expiredRejoinHints(diagSnapshot, out) : undefined;
    // status/list read phm-build drift against this machine through the same
    // pure plan self-update prints, so the two commands can never disagree.
    // This path only ever reads the local registry — pool verbs returned to
    // cmdNodePool above — so the plan describes standalone topology even
    // though only its per-node rows are rendered here.
    // Text only like rejoin: --json consumers already get caps per node.
    const drift = !json && (verb === 'status' || verb === 'list')
      ? planNodeSelfUpdate(out['nodes'] as Parameters<typeof planNodeSelfUpdate>[0], (deps.phmVersion ?? localPhmVersion)(), 'standalone')
      : undefined;
    // status/list scope corrections share the diagnostics snapshot: an empty
    // view proves every requested scope absent, so the note names the scopes
    // the store does know (minus the requested ones) — the mistyped --owner
    // correction that keeps a typo from fragmenting the registry — while a
    // populated view names the requested scopes the store does not know at
    // all, which the known members' rows would otherwise absorb silently.
    // A requested scope outside the store's known set has no node profile
    // and no job, so naming it claims exactly that and nothing more. Only an
    // explicit --owner can miss: the absent-flag default resolves to a scope
    // the store already proved it knows, and that scope's view is never
    // empty, so the snapshot is paid only where a correction can exist.
    // --json carries the same verdicts as knownScopes/unknownScopes fields
    // beside the view (merged below) — the field names join, result and
    // withdraw already use for the identical correction.
    const scopeState = (verb === 'status' || verb === 'list') && flags.has('--owner') &&
      Array.isArray(out['nodes']) && Array.isArray(out['jobs']) && Array.isArray(out['owners'])
      ? diagSnapshot() : null;
    const storeScopes = scopeState === null ? null : ownerScopesFromState(scopeState);
    const requestedScopes = scopeState === null ? [] : out['owners'] as string[];
    const scopedViewEmpty = scopeState !== null &&
      (out['nodes'] as unknown[]).length === 0 && (out['jobs'] as unknown[]).length === 0;
    const knownScopes = scopedViewEmpty && storeScopes !== null
      ? storeScopes.filter(s => !requestedScopes.includes(s)) : undefined;
    const unknownRequested = storeScopes !== null && !scopedViewEmpty
      ? requestedScopes.filter(o => !storeScopes.includes(o)) : [];
    const unknownScopes = storeScopes !== null && unknownRequested.length > 0
      ? { missing: unknownRequested, known: storeScopes } : undefined;
    // plan on an empty route set cannot tell an empty queue from jobs that
    // are all claimed or complete; the note counts the scope's jobs from one
    // snapshot, like the status empty-scope hint — text prints it, and the
    // --json envelope below carries the same facts as `empty`.
    const planEmpty = !json && verb === 'plan' && Array.isArray(out['routes']) && (out['routes'] as unknown[]).length === 0
      ? planEmptyNote(diagSnapshot, flags.has('--owner') ? nodeFleetListItems(flags.get('--owner'), '--owner') : undefined)
      : undefined;
    // plan carries the same scope correction on its own envelope: routes
    // alone cannot tell a mistyped --owner from an empty queue — every
    // requested scope absent reads {routes:[]} identically — so an explicit
    // --owner the store does not fully know gets the identical verdicts the
    // sibling read verbs attach: knownScopes names the scopes the store does
    // know when every requested scope is absent (the empty-view case), and
    // unknownScopes {missing, known} names the requested scopes a partial
    // list could not serve. plan's --owner is optIdList's optional spelling
    // — absent scopes every owner and has no requested scope to miss — and
    // the fields derive from the same memoized snapshot the status/list
    // correction reads, paid only when the flag is present. Scope membership
    // decides the verdict, never the route count: a known scope whose jobs
    // are all claimed still counts as known, exactly as a populated
    // status/list view does.
    const planScopeState = verb === 'plan' && flags.has('--owner') ? diagSnapshot() : null;
    const planRequested = planScopeState === null ? []
      : [...new Set(nodeFleetListItems(flags.get('--owner'), '--owner'))];
    const planStoreScopes = planScopeState === null ? null : ownerScopesFromState(planScopeState);
    const planMissing = planStoreScopes === null ? [] : planRequested.filter(o => !planStoreScopes.includes(o));
    const planAllMissing = planStoreScopes !== null && planRequested.length > 0 && planMissing.length === planRequested.length;
    const planKnownScopes = planAllMissing ? planStoreScopes.filter(s => !planRequested.includes(s)) : undefined;
    const planUnknownScopes = planStoreScopes !== null && !planAllMissing && planMissing.length > 0
      ? { missing: planMissing, known: planStoreScopes } : undefined;
    // planEmpty's "This store knows" clause already names the store's scopes
    // when the requested set held no jobs; a counted-jobs empty plan — or a
    // populated one — still owes the missing-scope line, so text appends it
    // unless planEmpty covered it. planJobsInScope is the same job filter
    // planEmptyNote applies, read off the shared snapshot.
    const planRequestedSet = new Set(planRequested);
    const planJobsInScope = planScopeState === null ? null
      : planScopeState.jobs.filter(j => j.owner && planRequestedSet.has(j.owner)).length;
    const planEmptyNamedScopes = planEmpty !== undefined && planJobsInScope === 0 && (planStoreScopes?.length ?? 0) > 0;
    const planScopeNote = planUnknownScopes === undefined ? undefined
      : `This store does not know requested scope${planUnknownScopes.missing.length === 1 ? '' : 's'} ${planUnknownScopes.missing.map(s => `'${s}'`).join(', ')} — it knows: ${planUnknownScopes.known.join(', ')}.`;
    // status/list re-check advertised agent-CLI caps against this machine's
    // binaries, live — the same file-presence rule the join's unverifiedCaps
    // reply applies, re-run so a cap installed (or removed) after the join
    // reads correctly. One probe covers every node's caps; only caps naming a
    // known agent CLI are ever checked, so build/gh/pack/phm caps cost nothing.
    // Text only, like rejoin/drift: --json consumers already get caps per node.
    const unverifiedCaps = !json && (verb === 'status' || verb === 'list') && Array.isArray(out['nodes'])
      ? statusUnverifiedCaps(out['nodes'] as { nodeId?: unknown; caps?: unknown }[], deps.cliBinaryDeps ?? {}, unverifiedCliCaps)
      : undefined;
    // status/list re-check advertised provider lanes against this machine's
    // sign-in probes, live — caps are frozen at join and no beat re-probes
    // them, so a provider that signed out (or whose token died) after the
    // join would keep reading ready while its jobs fail at run time. The
    // same exit-code-only probe the join's providerSignIn and contributor
    // status's signedOutLanes run, narrowed to the providers the advertised
    // caps actually name. Text only, like unverifiedCaps: --json consumers
    // already get caps per node.
    const signedOutCaps = !json && (verb === 'status' || verb === 'list') && Array.isArray(out['nodes'])
      ? await statusSignedOutCaps(out['nodes'] as { nodeId?: unknown; caps?: unknown }[], deps.providerStates)
      : undefined;
    // status/list re-run the join's capSpellSuggestions vocabulary check on
    // the advertised caps — the join warning is a one-shot reply, so a --caps
    // typo would otherwise keep reading as a ready lane forever. Pure: no
    // machine probe, exact for every node live or expired. Text only, like
    // unverifiedCaps: --json consumers already get caps per node.
    const capSuggestions = !json && (verb === 'status' || verb === 'list') && Array.isArray(out['nodes'])
      ? await statusCapSuggestions(out['nodes'] as { nodeId?: unknown; caps?: unknown }[])
      : undefined;
    // status/list mark a live node whose advertised local-model caps the
    // machine's current lane plan no longer produces — caps are join-time
    // state and no beat re-derives them, so a node that joined before
    // local-lanes.json changed keeps claiming compute the plan backed off or
    // replaced while jobs requiring those caps route to it and fail. The
    // same localLaneNodeState verdict `phm node lanes` prints per node and
    // contributor status reports as localLaneState, read off the view's own
    // caps so no second store read runs. A pool witness store is skipped the
    // way localLaneNodeReports skips it: its member nodes' caps are set by
    // their own machines' joins, so this machine's lane plan says nothing
    // about them — and a snapshot that cannot be read marks nothing, the
    // same unknown-stays-unknown degrade the other hints apply. The snapshot
    // read stays lazy like the other diagnostics: --json and non-status
    // verbs never pay for it. Text only, like unverifiedCaps: --json
    // consumers already get caps per node.
    const laneSnapshot = !json && (verb === 'status' || verb === 'list') && Array.isArray(out['nodes'])
      ? diagSnapshot() : null;
    const laneStale = laneSnapshot !== null && laneSnapshot.pool === undefined
      ? await statusLaneStale(out['nodes'] as { nodeId?: unknown; live?: unknown; caps?: unknown }[], deps)
      : undefined;
    // status/list mark a live node whose advertised local-model caps claim
    // an oMLX endpoint the loopback probe proved is not listening — the
    // plan-drift verdict above cannot see a stopped (or never-started)
    // `omlx serve`, and a transient hold correctly keeps the caps while
    // the server stays down, so the liveness leg gets its own read. The
    // same snapshot guard applies: a pool witness store's member nodes
    // advertise caps their own machines serve, so this machine's endpoint
    // says nothing about them — and the probe is paid once, only when a
    // live node advertises a local-model cap. Text only, like laneStale:
    // --json consumers already get caps per node.
    const laneEndpoint = laneSnapshot !== null && laneSnapshot.pool === undefined
      ? await statusOmlxEndpoint(out['nodes'] as { nodeId?: unknown; live?: unknown; caps?: unknown }[], deps)
      : undefined;
    // status/list name the installed agent CLIs a node's join-time caps do
    // not cover — the inverse of unverifiedCaps: a CLI installed (or first
    // noticed) after the join leaves capacity unadvertised while `phm nodes
    // doctor` and contributor status already name it. The probe is the bare
    // join's installedClis read — deps.installedClis, else the real
    // file-presence check over cliBinaryDeps (a stubbed executable answer
    // stays authoritative here the way it does for unverifiedCaps), and an
    // injected providerLanes means the machine probe is stubbed so the list
    // defaults empty unless installedClis is injected too. A standalone
    // registry only ever holds this machine's nodes, so the check is exact;
    // a pool witness's member nodes advertise caps their own machines set —
    // skipped the way laneStale and laneEndpoint skip it, off the same
    // snapshot. Text only like the other notes: --json consumers already
    // get caps per node.
    const unadvertisedClis = !json && (verb === 'status' || verb === 'list')
        && Array.isArray(out['nodes']) && (out['nodes'] as unknown[]).length > 0
        && laneSnapshot !== null && laneSnapshot.pool === undefined
      ? statusUnadvertisedClis(laneSnapshot, out['nodes'] as {
          nodeId?: unknown; live?: unknown; session?: unknown; caps?: unknown;
          fenced?: { capsNeeded?: unknown };
        }[], deps.installedClis !== undefined ? deps.installedClis()
          : deps.providerLanes !== undefined ? [] : installedAgentClis(deps.cliBinaryDeps ?? {}))
      : undefined;
    // status/list mark a session-live node whose heartbeat aged past the
    // router's freshness window — `renew --watch` alone keeps expiresAt fresh
    // without beating, so the node reads live while the router offers it
    // nothing. The beat --watch that restores routing names the live session,
    // the same store read the refusal fixes already sanction. Text prints it
    // as an annotation; --json carries it per node as `recovery` (merged
    // below), matching contributor status's localNodes recovery field.
    const staleBeats = (verb === 'status' || verb === 'list') ? staleBeatHints(diagSnapshot, out) : undefined;
    // status/list name the --probe-auth beat that restores gh routing for a
    // live node whose recorded login verdict is not ok — the same store read
    // staleBeatHints makes. Text only, like rejoin/drift: --json consumers
    // already get auth per node.
    const authBeats = !json && (verb === 'status' || verb === 'list') ? authBeatHints(diagSnapshot, out) : undefined;
    // status/list text names the runnable `phm node pull` for a live standalone
    // node the router assigns — the same unscoped planRoutes read the --json
    // `pull` field's pullSet runs below, so the clause appears exactly when the
    // command returns work. Text only like the other per-node command hints;
    // --json consumers already get `pull` per node. Skipped on an empty fleet —
    // no node line could carry the clause, so the plan read buys nothing.
    const pullNodes = !json && (verb === 'status' || verb === 'list')
        && Array.isArray(out['nodes']) && (out['nodes'] as unknown[]).length > 0
      ? new Set(drive.plan().flatMap(r => r.nodeId === null ? [] : [r.nodeId]))
      : undefined;
    // plan routes carry no per-job secrets of their own, so a routed secrets
    // job would read as ordinary automation work; the text note names the
    // manual pull it actually needs, and the --json route below carries the
    // same secret NAMES so a machine consumer sees the requirement too. One
    // snapshot read, shared by the note and (lazily) the --json annotation.
    const secretsJobs = !json && verb === 'plan' && Array.isArray(out['routes']) && (out['routes'] as unknown[]).length > 0
      ? secretsJobNames(diagSnapshot)
      : undefined;
    // plan routes and the enqueue reply's route name their node but not the
    // session a pull needs — status/list nodes and contributor localNodes
    // already carry `pull` per record, but neither surface has a nodes array
    // to read it from, so each routed assignment carries the claim command
    // itself. The session comes from the same store snapshot the
    // rejoin/stale-beat hints read: the plan only ever assigns live nodes,
    // and this path only ever runs on the standalone registry (a pool Mac's
    // plan delegated to cmdNodePool above; a pool witness's jobs claim
    // through the pool worker, not `phm node pull`), so a routed nodeId with
    // a live record on a pool-less store names the `phm node pull` that
    // claims its work; one whose record cannot be proven live keeps the bare
    // route rather than a pull that would answer session-expired. The
    // enqueue reply is where a first-run producer learns who takes the job —
    // naming the claim there saves the `phm node plan` round-trip the
    // enqueue→plan→pull walkthrough otherwise requires. Text mode renders
    // the same field, deduplicated per node on plan since the command is
    // node-scoped; enqueue has one route, so its text prints it inline.
    const pullRoutes: { nodeId?: unknown; pull?: string }[] = [];
    if (verb === 'plan' && Array.isArray(out['routes'])) {
      pullRoutes.push(...(out['routes'] as { nodeId?: unknown; pull?: string }[]));
    }
    if (verb === 'enqueue' && out['route'] !== undefined) {
      pullRoutes.push(out['route'] as { nodeId?: unknown; pull?: string });
    }
    if (pullRoutes.some(r => typeof r.nodeId === 'string')) {
      const state = diagSnapshot();
      if (state !== null && state.pool === undefined) {
        const sessions = new Map(state.nodes
          .filter(r => r.expiresAt > state.observedAt)
          .map(r => [r.nodeId, r.session] as [string, number]));
        for (const r of pullRoutes) {
          if (typeof r.nodeId === 'string') {
            const session = sessions.get(r.nodeId);
            if (session !== undefined) r.pull = `phm node pull --node ${r.nodeId} --session ${session}`;
          }
        }
      }
    }
    // The --json half of the secrets note: a routed route carries the secret
    // NAMES its job declares (never values — the same names JobView.secrets
    // exposes per job in status --json) so a plan→pull consumer sees the
    // manual-pull requirement on the route itself instead of reading the bare
    // `pull` as automation work. Only assigned routes carry it — an unrouted
    // job's blocker, not its secrets, is what stops it, the same rule the text
    // note follows — and it rides the snapshot pullRoutes already resolved
    // for an assigned route, so an all-unrouted plan pays nothing.
    if (json && verb === 'plan' && Array.isArray(out['routes'])) {
      const routes = out['routes'] as { jobId?: unknown; nodeId?: unknown; secrets?: string[] }[];
      if (routes.some(r => typeof r.nodeId === 'string')) {
        const names = secretsJobNames(diagSnapshot);
        for (const r of routes) {
          if (typeof r.nodeId === 'string' && typeof r.jobId === 'string') {
            const secrets = names.get(r.jobId);
            if (secrets !== undefined) r.secrets = [...secrets];
          }
        }
      }
    }
    // status/list --json hands each node the runnable fix text mode prints:
    // `recovery` is the join --watch rejoin (expired) or beat --watch restore
    // (stale heartbeat) the rejoin/staleBeats hints name — a node lands in at
    // most one map since `live` is a single boolean — `leave` retires the
    // record, and `pull` claims the job the router assigns the node. recovery
    // and leave derive from the same memoized store snapshot the hints read,
    // matching the per-node recovery/leave contributor status's localNodes
    // already carries, so an agent consumer gets the command without parsing
    // the node line or round-tripping an error for its fix. `pull` reads the
    // router's own unscoped plan — the same planRoutes read `phm node pull`
    // and contributor status's localNodes `pull` field run — so it is present
    // exactly when the command returns work rather than an empty answer. All
    // three fields are additive on the projected nodes; the rest of the view
    // stays the scope-filtered projection. An expired record carries no
    // session on the view, so its leave session comes from the snapshot —
    // read lazily, only when a node actually lacks one; `pull` instead rides
    // the view's own live session, since only a live session can claim and
    // the plan only ever assigns one. A pool witness's jobs claim through the
    // pool worker, not `phm node pull` — the same rule `openJobs` follows — so
    // `pull` rides only a node whose view carries that standalone-only field.
    if (json && (verb === 'status' || verb === 'list') && Array.isArray(out['nodes'])) {
      const nodes = out['nodes'] as { nodeId?: unknown; session?: unknown; openJobs?: unknown; recovery?: string; leave?: string; pull?: string }[];
      let sessions: Map<string, number> | null = null;
      let pullAssigned: Set<string> | null = null;
      const pullSet = (): Set<string> => pullAssigned ??=
        new Set(drive.plan().flatMap(r => r.nodeId === null ? [] : [r.nodeId]));
      for (const n of nodes) {
        if (typeof n.nodeId !== 'string') continue;
        const recovery = rejoin?.get(n.nodeId) ?? staleBeats?.get(n.nodeId);
        if (recovery !== undefined) n.recovery = recovery;
        if (typeof n.session === 'number' && typeof n.openJobs === 'number' && pullSet().has(n.nodeId)) {
          n.pull = `phm node pull --node ${n.nodeId} --session ${n.session}`;
        }
        let session = typeof n.session === 'number' ? n.session : undefined;
        if (session === undefined) {
          sessions ??= new Map((diagSnapshot()?.nodes ?? []).map(r => [r.nodeId, r.session] as [string, number]));
          session = sessions.get(n.nodeId);
        }
        if (session !== undefined) n.leave = `phm node leave --node ${n.nodeId} --session ${session}`;
      }
      // The scope correction rides the envelope beside the per-node fixes:
      // knownScopes is the field join, result and withdraw already carry for
      // "the store knows these other scopes" — here on the empty view, where
      // every requested scope was absent — and unknownScopes names the
      // requested scopes a populated view could not serve ({missing, known}),
      // the mixed --owner case the known members' rows would otherwise
      // absorb. Both are the verdicts text prints as notes; an agent consumer
      // reads them structured instead of parsing the scope line or running
      // the human render for its fix.
      if (knownScopes !== undefined && knownScopes.length > 0) out['knownScopes'] = knownScopes;
      if (unknownScopes !== undefined) out['unknownScopes'] = unknownScopes;
    }
    // plan's --json envelope carries the same correction on its own routes
    // reply: an explicit --owner the store does not fully know would
    // otherwise read {routes:[]} identically to an empty queue, so the
    // fields name the scopes the store does know (knownScopes, every
    // requested scope absent) or the requested scopes it does not
    // (unknownScopes {missing, known}, the mixed list) — the field names
    // join, result, withdraw and the sibling read verbs already use.
    if (json && verb === 'plan') {
      if (planKnownScopes !== undefined && planKnownScopes.length > 0) out['knownScopes'] = planKnownScopes;
      if (planUnknownScopes !== undefined) out['unknownScopes'] = planUnknownScopes;
      // An empty route set gets the same queue reading the text note prints,
      // structured: {routes:[]} alone cannot tell an empty queue from
      // all-claimed work or a scope no node serves, so `empty` carries the
      // job count and state tally plus the join/enqueue commands the note
      // names. Same memoized snapshot planEmptyNote reads — the snapshot is
      // paid only when the route set is actually empty.
      if (Array.isArray(out['routes']) && (out['routes'] as unknown[]).length === 0) {
        out['empty'] = planEmptyJson(diagSnapshot,
          flags.has('--owner') ? nodeFleetListItems(flags.get('--owner'), '--owner') : undefined);
      }
    }
    console.log(json ? JSON.stringify({ schemaVersion: 1, command: verb, ...out,
      // A join --watch prints this envelope before its beat watch starts;
      // name the in-flight keep-alive so a --json first run does not read
      // `next` as a step still owed and spawn a second watch. Text mode says
      // the same via joinWatchEverySeconds; a bare join emits no watch key.
      ...(joinWatch !== null ? { watch: { everySeconds: joinWatch.everySeconds } } : {}),
      ...(NODE_FLEET_READ_ONLY.has(verb) ? { readOnly: true } : {}) })
      : text(verb, out, { rejoin, drift, knownScopes, unknownScopes, planEmpty, planScopeNote, planEmptyNamedScopes, unverifiedCaps, signedOutCaps, unadvertisedClis, capSuggestions, laneStale, laneEndpoint, staleBeats, authBeats, pullNodes, secretsJobs, joinWatchEverySeconds: joinWatch?.everySeconds }));
    if (joinWatch !== null) {
      // The join printed its session; now hold it live exactly like
      // `phm node beat --watch` — same loop, same fresh capacity/host-stats
      // samples, and --probe-auth under the same gh-cap rule `next` uses.
      const { cmdNodeBeatWatch } = await import('./node-beat-watch.js');
      const caps = out['caps'];
      const probe = Array.isArray(caps) && caps.includes('gh') ? ['--probe-auth'] : [];
      const { watch: watchDeps, ...fleetDeps } = deps;
      const run = watchDeps?.run ?? (async (beatArgs: string[]) => cmdNodeFleet('beat', beatArgs, fleetDeps));
      // Session-expired recovery rides the same store/profile path a manual
      // rejoin would: adopt the live session or rejoin the last profile, then
      // keep beating. An injected `rejoin` wins for tests; one answering null
      // (a left or unknown node) ends the watch with the beat's own exit code.
      const rejoin = watchDeps?.rejoin !== undefined ? watchDeps.rejoin
        : (nodeId: string) => rejoinStandaloneSession(nodeId, fleetDeps);
      return cmdNodeBeatWatch([
        '--node', String(out['nodeId']), '--session', String(out['session']),
        ...(json ? ['--json'] : []), ...probe, '--watch', '--every', String(joinWatch.everySeconds),
      ], { ...watchDeps, run, rejoin });
    }
    return 0;
  } catch (error) {
    const known = error instanceof UsageError;
    // Validation, privacy and lock messages in this stack are fixed operator-facing
    // strings (no values echoed), so they are shown; anything else stays masked.
    const operatorMessage = /^(?:Invalid |Drive |(?:Universe|Private) storage|Unsafe drive|Cannot create filesystem root)/;
    const message = error instanceof Error && (known || operatorMessage.test(error.message)) ? error.message : 'Node store unavailable or invalid.';
    // The state file's own failures are neither flag errors nor lock
    // contention: name the file and its recovery instead of either generic fix.
    const storeState = /^(?:Unsafe drive nodes state|Invalid drive nodes state|Drive nodes state capacity exceeded)$/.test(message);
    const fix = known ? error.fix : message === 'Drive nodes state file is corrupt'
      ? `The registry file ${nodesDirLabel}/nodes.json is corrupt and cannot be read. To start a fresh registry — queued jobs and live sessions are lost — move that file aside and retry.`
      : storeState ? `The node store file ${nodesDirLabel}/nodes.json failed its integrity checks — unsafe file, invalid state, or over the 16 MiB bound. Inspect it; if it cannot be repaired, move it aside and rejoin — the store never resets its records on its own.`
      : /^Invalid drive/.test(message) ? 'Check ids (letters, digits, . _ : / -), caps (lowercase) and secret NAMES (UPPER_SNAKE). Run: phm node --help'
      : `Check that ${nodesDirLabel} is a private (0700) directory you own, and that no other process holds its lock.`;
    const code = known ? error.code : 'rejected';
    if (json) console.log(JSON.stringify({ schemaVersion: 1, command: verb,
      ...(NODE_FLEET_READ_ONLY.has(verb) ? { readOnly: true } : {}),
      // A parsed-but-refused join is still a join reply: the same
      // walkthrough and contributor pointers a successful join carries ride
      // the error envelope too, so a first-run --json consumer whose join
      // was refused — the unsupported-runtime floor is the common
      // outside-machine case — lands on docs/add-a-computer.md and the
      // works-today paths instead of a bare fix string. The same const the
      // success reply spreads keeps the two envelopes identical; pool joins
      // never reach this catch (the pool dispatcher answers its own
      // envelopes), so `join` here is always the standalone join these
      // pointers describe. Parse-level refusals (joinParsed false) stay
      // minimal — see the flag's declaration. joinAdvertisement rides too
      // when the join's probes already ran before the refusal (node-live, a
      // store error): the machine-capability fields a successful join reports
      // — autoCaps, capsHint, installedClis, the sign-in verdicts — are exactly
      // what the leave-and-rejoin the fix names needs, so the refused envelope
      // carries the identical set rather than dropping what the probes paid
      // for. It stays undefined for a join refused before its probes
      // (unsupported-runtime, missing-flag, bad-caps) and every non-join verb,
      // where there is honestly nothing probed to report.
      ...(verb === 'join' && joinParsed ? JOIN_REPLY_POINTERS : {}),
      ...(joinAdvertisement ?? {}),
      error: { code, message, fix } }));
    else console.error(`${message} Fix: ${fix}`);
    return known ? error.exit : 1;
  }
}
