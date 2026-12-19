import { scrubSecrets } from '../../util/scrub.js';
import { isLocalModelCap } from '../../local-runtime/omlx/models.js';
import { capSpellSuggestions } from './cap-suggest.js';
import { isVersionCap } from './phm-version.js';
import { admissionPolicy, admitNode, pressureFromHostStats, type AdmissionPolicy, type NodeAdmission } from './admission.js';
import { isHostStats, isNodeCapacity, NODE_HEARTBEAT_MS, type NodeAuth, type NodeRecord, type NodesState } from './state.js';
import type { QueueJobV1 } from './queue-v1.js';

/** Load added per claim a node already holds or is planned to receive (permille). */
const CLAIM_LOAD = 100;
export const NODE_OFFLINE_MS = 300_000;

/** Missing or old heartbeat evidence never admits new work. */
export function nodeCanAcceptWork(node: NodeRecord, now: number): boolean {
  return node.expiresAt > now && node.heartbeatAt > 0 && node.heartbeatAt <= now && now - node.heartbeatAt < NODE_OFFLINE_MS;
}

/** Beat telemetry older than this is not evidence of the host's pressure now. */
const HOST_STATS_FRESH_MS = 120_000;

/**
 * Whole-host admission (admission.ts) over a node's latest beat telemetry:
 * free memory, disk and load per core, counting every process on the host,
 * not only the ones Phantom started. Swap and kernel pressure are not in the
 * beat; the node's own measurement carries those through its advertised
 * slots and capacity hold. Null when the record has no fresh telemetry (a
 * node that never sent host stats keeps its advertised slots as the only
 * gate). This is the router's backstop for nodes whose own admission is
 * older or missing; it never adds slots.
 */
export function routerAdmission(node: NodeRecord, now: number, policy: Partial<AdmissionPolicy> = {}): NodeAdmission | null {
  const stats = node.hostStats;
  if (!isHostStats(stats) || stats.sampledAtMs > now || now - stats.sampledAtMs >= HOST_STATS_FRESH_MS) return null;
  return admitNode(node.nodeId, pressureFromHostStats(stats), admissionPolicy(stats.ramTotal, policy));
}

export interface RouteAssignment {
  jobId: string;
  owner: string;
  /** Best node, or null when no live node can take the job (see `fix`). */
  nodeId: string | null;
  /** Why nobody can take it, with the command or step that fixes it. */
  fix?: string;
}

/** A job is routable while pending or when its lease lapsed (a later token fences the old holder). */
export function routable(job: QueueJobV1, now: number): boolean {
  if (job.state === 'pending') return true;
  return job.state === 'running' && !!job.claim && job.claim.expiresAt <= now;
}

export function liveNodes(state: NodesState, now: number): NodeRecord[] {
  return state.nodes.filter(n => nodeCanAcceptWork(n, now));
}

/** True while a running job's claim can still be acted on: the claim is
 * unexpired, an unexpired node record carries the same id and session, and
 * the claim's leader epoch is still the authority. A lapsed leader lease
 * whose recorded session still lives is pending renewal, not a fence. A
 * lapsed claim is re-routable, and a claim fenced by a rejoin, departure,
 * or a new leader epoch frees the node's capacity at once even though the
 * job stays fenced until the claim expires. */
export function actionableClaim(state: NodesState, job: QueueJobV1, now: number): boolean {
  const claim = job.claim;
  const leader = state.leader;
  return job.state === 'running' && claim !== undefined && claim.expiresAt > now &&
    leader !== null && leader.token === claim.leaderToken &&
    state.nodes.some(n => n.expiresAt > now && n.nodeId === leader.nodeId && n.session === leader.session) &&
    state.nodes.some(n => n.expiresAt > now && n.nodeId === claim.nodeId && n.session === claim.session);
}

function activeClaims(state: NodesState, node: NodeRecord, now: number): number {
  return state.jobs.filter(j => {
    const claim = j.claim;
    return claim !== undefined && claim.nodeId === node.nodeId && claim.session === node.session &&
      actionableClaim(state, j, now);
  }).length;
}

/** Capability fences every assignment path honors: a session that released the
 * job unrun is never offered it again, advertised caps must cover `requires`,
 * and `gh` work needs a live local auth heartbeat. Owner scope is routing's
 * concern; a leader's direct claim still honors these. */
export function jobBlockers(node: NodeRecord, job: QueueJobV1): string[] {
  const reasons: string[] = [];
  if (job.declined?.includes(node.session)) reasons.push('declined');
  const missing = (job.requires ?? []).filter(c => !(node.caps ?? []).includes(c));
  if (missing.length) reasons.push(`caps:${missing.join(',')}`);
  if ((job.requires ?? []).includes('gh') && node.auth !== 'ok') reasons.push('auth');
  return reasons;
}

/** Live claims the (nodeId, session) record holds right now — the same
 * actionable-claim count planRoutes charges as load, exposed so a node's own
 * beat can self-report `--usage` as active-over-measured-slots permille, the
 * pool worker's formula. Null when no record carries that session: an
 * unknown session has no claims to count, never a guessed zero. */
export function sessionClaims(state: NodesState, nodeId: string, session: number, now: number): number | null {
  const node = state.nodes.find(n => n.nodeId === nodeId && n.session === session);
  return node === undefined ? null : activeClaims(state, node, now);
}

/** The `open` count an empty `phm node pull` reports: routable jobs inside the
 * node's owner scopes that carry no cap, auth or decline fence — work this
 * node could claim, whether the router sent it elsewhere or it still waits on
 * a free slot. Claimed work is never routable, so held claims are not counted
 * twice, and fenced work stays out the same way pull's fenced breakdown keeps
 * it out. `beat` reports this count so a keep-alive pass can say work is
 * waiting without a separate plan; it is eligibility, not a slot reservation —
 * routing and free capacity still decide which job a pull actually takes.
 * `owners`, when given, further restricts the count to jobs owned by those
 * scopes — the status view passes its caller's scope so a scoped read never
 * counts another owner scope's queue depth. */
export function openJobsForNode(state: NodesState, node: NodeRecord, owners?: ReadonlySet<string>): number {
  const now = state.observedAt;
  let open = 0;
  for (const job of state.jobs) {
    if (job.owner === undefined || node.owners?.includes(job.owner) !== true) continue;
    if (owners !== undefined && !owners.has(job.owner)) continue;
    if (!routable(job, now)) continue;
    if (jobBlockers(node, job).length === 0) open++;
  }
  return open;
}

/** The fenced complement of `openJobsForNode`: routable jobs inside the
 * node's owner scopes (and the caller's `owners` filter, when given) that
 * carry at least one cap, auth or decline fence — the work `open` leaves
 * out and the reason an empty pull can read as a fenced queue rather than
 * an empty one. The breakdown mirrors the `fenced` block an empty `pull`
 * reports: `jobs` counts fenced jobs while `caps`/`auth`/`declined` count
 * the fence kinds (a job fenced on two kinds counts once in `jobs` and once
 * in each kind), and `capsNeeded` is the sorted union of required caps a
 * `--caps` rejoin could advertise — join-managed caps excluded: version-report
 * caps and the local-model lane caps the join's lane plan owns, the same rule
 * pull applies. `capsLanePlan` names that excluded local-model half: the
 * sorted union of required local-model caps the lane plan owns, so a fenced
 * count whose `capsNeeded` is empty still says which caps a `phm node lanes`
 * re-derivation — not a `--caps` paste — would serve. `capsVersion` names the
 * other excluded half: the sorted union of required `phm-<version>` build
 * caps the node does not advertise, so a fenced count still says which build
 * the node must run (`phm node self-update`) — no `--caps` paste can serve
 * them either. `declined` is
 * session-scoped: it names jobs this
 * node's CURRENT session declined, so an expired record's stale session
 * still answers for the record it carries. Present only where the registry
 * is standalone — the same rule `openJobs` follows. */
export function fencedJobsForNode(
  state: NodesState,
  node: NodeRecord,
  owners?: ReadonlySet<string>,
): { jobs: number; caps: number; auth: number; declined: number; capsNeeded: string[]; capsLanePlan?: string[]; capsVersion?: string[] } {
  const now = state.observedAt;
  const fencedBy = { caps: 0, auth: 0, declined: 0 };
  const capsNeeded = new Set<string>();
  const capsLanePlan = new Set<string>();
  const capsVersion = new Set<string>();
  let jobs = 0;
  for (const job of state.jobs) {
    if (job.owner === undefined || node.owners?.includes(job.owner) !== true) continue;
    if (owners !== undefined && !owners.has(job.owner)) continue;
    if (!routable(job, now)) continue;
    const blockers = jobBlockers(node, job);
    if (blockers.length === 0) continue;
    jobs++;
    for (const b of blockers) {
      const kind = b.split(':')[0];
      if (kind === 'caps') {
        fencedBy.caps++;
        if (b.startsWith('caps:')) {
          for (const cap of b.slice(5).split(',')) {
            if (isLocalModelCap(cap)) capsLanePlan.add(cap);
            else if (isVersionCap(cap)) capsVersion.add(cap);
            else capsNeeded.add(cap);
          }
        }
      } else if (kind === 'auth') fencedBy.auth++;
      else if (kind === 'declined') fencedBy.declined++;
    }
  }
  return { jobs, caps: fencedBy.caps, auth: fencedBy.auth, declined: fencedBy.declined,
    capsNeeded: [...capsNeeded].sort(),
    ...(capsLanePlan.size ? { capsLanePlan: [...capsLanePlan].sort() } : {}),
    ...(capsVersion.size ? { capsVersion: [...capsVersion].sort() } : {}) };
}

/** The parenthetical plan/status note for a job still awaiting a taker that
 * declares secret NAMES, or null when it declares none. Every shipped
 * automated runner — the pool worker, the reference runner and the light
 * recipe — refuses a job that carries them, so the job completes only through
 * a manual `phm node pull` on its routed node, whose operator resolves each
 * name from that machine's own custody (jobs carry names, never values).
 * Routing still assigns the job — the pull is the point — but plan and status
 * annotate it so a secrets job never reads as work the node's automation will
 * pick up. Names are shown, never values. */
export function manualSecretsNote(secretNames: readonly string[] | undefined): string | null {
  return secretNames !== undefined && secretNames.length > 0
    ? `secrets ${secretNames.join(',')} — manual pull; automated runners decline secret jobs`
    : null;
}

function shortfall(node: NodeRecord, job: QueueJobV1): string | null {
  if (!node.owners?.includes(job.owner!)) return 'owner';
  return jobBlockers(node, job)[0] ?? null;
}

/** Required `phm-<version>` caps name a build, not a --caps choice: join
 * re-derives the marker from the running build, so no advertised list can
 * deliver it — the node must run that version. Every fix that suggests a join
 * or rejoin for such a job carries this caveat, naming the caps it cannot
 * serve. */
function versionCapNote(versioned: string[]): string {
  return versioned.length === 0 ? '' :
    ` ${versioned.join(',')} names a phm build, not a --caps choice — join cannot advertise it; the node must run that version (phm node self-update).`;
}

/** Required local-model caps name lane-plan state, not a --caps choice: the
 * standalone join re-derives the omlx set from local-lanes.json, the RAM class
 * and live headroom every time, so --caps omlx-* would pin a tier the plan
 * may not produce — a changed plan is the plan evolving (joinHintCommand's
 * rule). A standalone fix that suggests a join or rejoin for such a job
 * carries this caveat, naming the required local caps the candidate does not
 * already advertise — the lane plan, not --caps, decides whether the rejoin
 * serves them. The pool path needs none: its explicit --caps is the whole
 * advertisement, so the cap the fix prints does serve the require. */
function localModelCapNote(localCaps: string[]): string {
  return localCaps.length === 0 ? '' :
    ` ${localCaps.join(',')} names local-model lane caps the lane plan owns — join re-derives them, so --caps omlx-* would pin a tier the plan may not produce; the node must run a plan that produces them (phm node lanes).`;
}

/** gh is the one required cap routing also fences on the node's own login
 * verdict: a join or rejoin that advertises it still leaves gh jobs refused
 * while the machine's gh login is missing or unverified, so every join fix
 * for a gh job carries this caveat — the same login-then-beat pair authFix
 * prints once a node does advertise gh — instead of letting the rejoin run
 * and surfacing the auth fence only on the next plan. The standalone join
 * probes the login once when the advertised caps include gh (they always do
 * here — the fix adds the cap); a pool worker's auth is self-reported on its
 * own beats, so the pool caveat names no beat command — the same boundary
 * authFix draws. */
function ghAuthNote(requires: string[], pooled: boolean): string {
  if (!requires.includes('gh')) return '';
  return pooled
    ? ' gh jobs also need a working gh login on that machine — run \'gh auth login\' there; the worker\'s own beats report the login.'
    : ' gh jobs also need a working gh login on that machine — run \'gh auth login\' there; the join probes it once and a missing login stays fenced until a --probe-auth beat reports ok.';
}

/** Advisory clause for required caps that near-miss a known lane spelling —
 * the same advice-only check the join reply's and the enqueue's
 * capSuggestions run, applied to the requires a join fix is about to bake
 * into --caps. The enqueue's note is one-shot: plan, status, result and a
 * later pull print this fix long after it, and without the clause the
 * suggested --caps teaches the operator to advertise the misspelling — the
 * job then "routes" to a lane nobody meant. Capability names are open, so
 * the fix still serves the job as typed; the clause only says the spelling
 * may not be what was meant, and names the remedy a stored job needs —
 * withdraw and a new id, since requires cannot change and job ids are
 * single-use. Empty when no require near-misses. */
function requiresCapNote(job: QueueJobV1, requires: readonly string[]): string {
  const pairs = Object.entries(capSpellSuggestions(requires))
    .map(([typed, fix]) => `'${typed}' looks like '${fix}'`);
  if (pairs.length === 0) return '';
  return ` Required caps that look like misspellings of known lanes: ${pairs.join(', ')} — jobs route on exact cap names; if the corrected name was meant, withdraw this job (phm node withdraw --job ${job.id} --owner ${job.owner}) and enqueue a new id with --requires naming it (job ids are single-use, capability names are open — the job stands as typed).`;
}

/** The caps fix names one concrete rejoin instead of "a node": the in-scope
 * candidate missing the fewest required caps (candidates arrive in router
 * order — lowest node id first — and ties keep it), rejoining with its whole
 * advertised profile plus the job's caps, the same rule joinHintCommand
 * applies to expired-session fixes. "Every required cap" is the honest claim:
 * this branch runs only when no in-scope node advertises all of them, though
 * one may already cover a subset. Version-report caps stay out of the hint —
 * join re-derives the build marker itself — and so do the local-model lane
 * caps on the standalone path, which join re-derives from the lane plan
 * instead (a pool join takes --caps verbatim and keeps them). A required
 * `phm-<version>` cap is called out separately, because no `--caps` list can
 * advertise a build the node does not run; a required local-model cap the
 * candidate lacks gets the same caveat on the standalone path. A gh-required
 * job also carries ghAuthNote: the
 * rejoin advertises the cap but cannot supply the machine's gh login, so the
 * fix names that follow-up up front. The slot bound carried is slotsBound —
 * the --slots the join declared — never the effective `slots` a measured
 * hold or a beat-level --slots zeroed: printing the live number would pin a
 * transient or measured zero as the new durable bound on rejoin, the same
 * rule nodeProfile and the contributor recovery hint follow. Every inlined
 * value comes from a parseState-validated record, so the command is
 * paste-safe. The fix ends in the join command, so the standalone path's
 * routesWithJoinWatch adds --watch exactly as it does for the owner fix. */
function capsRejoinFix(job: QueueJobV1, candidates: NodeRecord[], pooled: boolean): string {
  const requires = job.requires ?? [];
  const needsGh = requires.includes('gh');
  const missing = (n: NodeRecord) => requires.filter(c => !(n.caps ?? []).includes(c)).length;
  // A rejoin adds caps; it does not fix gh auth. A node that would still refuse
  // on auth after the rejoin ranks behind one the rejoin actually unblocks.
  // Candidates arrive id-sorted and the comparison is strict, so equal scores
  // keep the lowest id.
  const score = (n: NodeRecord) => missing(n) + (needsGh && n.auth !== 'ok' ? 1000 : 0);
  const best = candidates.reduce((a, b) => (score(b) < score(a) ? b : a));
  const versioned = requires.filter(isVersionCap);
  // The caps a printed --caps may carry: version-report caps never ride it —
  // join re-derives the build marker — and on the standalone path neither do
  // the local-model lane caps join re-derives from the lane plan
  // (joinHintCommand's rule: --caps omlx-* would pin a tier the plan no
  // longer produces). A pool join takes --caps verbatim and re-derives
  // nothing, so the pool hint keeps them — dropping them would narrow the
  // advertisement (poolJoinCapsHint's rule).
  const operatorCap = (c: string) => !isVersionCap(c) && (pooled || !isLocalModelCap(c));
  const caps = [...new Set([...(best.caps ?? []).filter(operatorCap),
    ...requires.filter(operatorCap)])];
  const owners = best.owners?.join(',') ?? job.owner!;
  const capsArg = caps.length ? ` --caps ${caps.join(',')}` : '';
  const slots = best.slotsBound === undefined ? '' : ` --slots ${best.slotsBound}`;
  const rejoin = `phm node join --node ${best.nodeId} --owner ${owners}${capsArg}${slots}`;
  // The candidate is always a live node (inScope filters liveNodes), and a live
  // node refuses join as node-already-live — so the printed recovery is
  // leave-then-join, the same sequence capacityFix's zero-bound remedy and the
  // join refusal itself name. On the standalone registry both commands run on
  // this machine, so the fix prints the leave — session included, the same
  // evidence staleBeatFix names — ahead of the join rather than letting the
  // first paste dead-end on the refusal; the join still closes the fix, so
  // routesWithJoinWatch appends --watch exactly as before. A pool node's
  // session lives on the primary's witness a local leave cannot reach, and its
  // worker rejoins on its own expired-session path, so the pool fix stays the
  // bare rejoin guidance — the same boundary ghAuthNote draws for beat
  // commands.
  const recovery = pooled
    ? `rejoin with: ${rejoin}`
    : `leave and rejoin — ${`phm node leave --node ${best.nodeId} --session ${best.session}`}; then rejoin with: ${rejoin}`;
  // The caveat precedes the command so the fix still ends in the join — the
  // shape routesWithJoinWatch rewrites with --watch on the standalone path.
  // The local-model caveat names only the required local caps the candidate
  // does not already advertise: one it does carry comes back through the
  // lane plan's re-derivation, so no caveat is owed for it.
  const localMissing = requires.filter(c => isLocalModelCap(c) && !(best.caps ?? []).includes(c));
  return `No node owned by '${job.owner}' advertises every required cap (${requires.join(',')}).${requiresCapNote(job, requires)}${versionCapNote(versioned)}${pooled ? '' : localModelCapNote(localMissing)}${ghAuthNote(requires, pooled)} On ${best.nodeId}, ${recovery}`;
}

/** The owner scopes the store knows beyond `owner` — node profiles and job
 * owners, the same set commands.ts's ownerScopesFromState collects (that
 * module already imports this one, so the collection is mirrored here rather
 * than shared). firstJoinFix names them so a mistyped --owner reads as a
 * correction instead of silently teaching a second scope fragment — the same
 * "this store knows" hint plan's empty-queue note, status/list's
 * empty-scope line, join's knownScopes and the absent result/withdraw hint
 * already carry. The job's own owner is excluded from both sources: the
 * unrouted job itself makes that scope known, so listing it would answer the
 * typo with itself — and a pool store reaches this fix with the scope's
 * expired records still on file, where the node side would echo it back. */
function otherOwnerScopes(state: NodesState, owner: string): string[] {
  const scopes = new Set<string>();
  for (const n of state.nodes) for (const o of n.owners ?? []) scopes.add(o);
  for (const j of state.jobs) if (j.owner !== undefined) scopes.add(j.owner);
  scopes.delete(owner);
  return [...scopes].sort();
}

/** The fix when no live node belongs to the job's owner scope at all: a first
 * join on a new machine. It advertises exactly the job's requirements — minus
 * version-report caps, which join re-derives from the running build and can
 * never be passed through --caps, and minus the local-model lane caps on the
 * standalone path, which join re-derives from the lane plan (the same rules
 * capsRejoinFix follows, both caveats carried here too; a pool join's verbatim
 * --caps keeps the local caps, so only the standalone path carries that
 * caveat). With nothing left to advertise the bare join
 * is the command: it auto-detects this machine's sign-in lanes. A gh-required
 * job also carries ghAuthNote — the advertised cap alone does not supply the
 * machine's gh login. The caveats precede the command so the fix still ends
 * in the join — the shape routesWithJoinWatch rewrites with --watch on the
 * standalone path. When the store knows other scopes the fix names them
 * first: this branch also fires for a scope no node ever served, where the
 * typed owner may be a typo of one that does — naming the known scopes is
 * the correction every sibling surface already prints, never a refusal, so a
 * deliberate new scope still joins exactly as typed. */
function firstJoinFix(job: QueueJobV1, requires: string[], pooled: boolean, otherScopes: readonly string[]): string {
  const caps = requires.filter(c => !isVersionCap(c) && (pooled || !isLocalModelCap(c)));
  const capsArg = caps.length ? ` --caps ${caps.join(',')}` : '';
  const known = otherScopes.length ? ` This store knows: ${otherScopes.join(', ')}.` : '';
  return `No live node belongs to owner '${job.owner}'.${known}${requiresCapNote(job, requires)}${versionCapNote(requires.filter(isVersionCap))}${pooled ? '' : localModelCapNote(requires.filter(isLocalModelCap))}${ghAuthNote(requires, pooled)} Run: phm node join --owner ${job.owner}${capsArg}`;
}

/** The fix when no routing-live node belongs to the job's owner scope but a
 * node there holds a live session whose heartbeat aged past the router's
 * freshness window — the `renew --watch`-only shape: claim renewals re-arm
 * `expiresAt` without touching `heartbeatAt`, so the session stays live while
 * `nodeCanAcceptWork` goes false and `liveNodes` drops the record entirely.
 * `inScope` then reads empty and firstJoinFix names a `phm node join` that
 * fails `node-live` — the session is still held — when the runnable fix is
 * the beat that refreshes the heartbeat, the same command status, list and an
 * empty pull already print. The candidate must clear every fence a beat
 * cannot fix — owner scope, caps, gh auth and a session decline — and have a
 * free advertised slot, so the named beat is the one that actually routes the
 * job rather than only waking the node. Standalone only: a pool node's
 * session lives on the primary's witness, so no local beat reaches it and the
 * generic first-join fix stands, the same rule authFix's runnable command
 * follows. Undefined when no such node exists, leaving firstJoinFix. */
function staleBeatFix(job: QueueJobV1, state: NodesState, now: number): string | undefined {
  if (state.pool !== undefined) return undefined;
  const stale = state.nodes
    .filter(n => n.owners?.includes(job.owner!) === true && n.expiresAt > now &&
      !nodeCanAcceptWork(n, now) && jobBlockers(n, job).length === 0 &&
      (n.slots === undefined || activeClaims(state, n, now) < n.slots))
    .sort((a, b) => (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0));
  const node = stale[0];
  if (node === undefined) return undefined;
  return `Node '${node.nodeId}' has a live session but a stale heartbeat, so the router offers it no work. Run: phm node beat --node ${node.nodeId} --session ${node.session} --watch`;
}

/** The fix when no routing-live node belongs to the job's owner scope but the
 * store still holds that scope's expired records: the bare first join would
 * run — a dead record never refuses it — yet it re-advertises only the job's
 * caps, so every other cap, owner scope and the slot bound the record carried
 * drops silently (the join reply's joinDrops warning only reports the loss
 * after it happened). The standalone registry is single-host authority — every
 * record in it is a session this computer once ran, whatever id it joined
 * under — so naming the record's own rejoin restores the profile it last
 * advertised: all its owners, its caps unioned with the job's requires (the
 * same merge capsRejoinFix applies, minus the join-managed caps join
 * re-derives — version-report caps from the running build and the
 * local-model lane caps from the lane plan), and the durable slotsBound — never the live
 * `slots` a measured hold or a beat-level --slots zeroed, the same rule
 * joinHintCommand and nodeProfile follow. No leave precedes the join: the
 * dead session holds nothing, so join replaces the record outright. The
 * candidate is the expired record missing the fewest required caps, ties
 * keeping the lowest node id — the same ordering capsRejoinFix uses; the
 * record's stale auth verdict does not rank it because the join re-probes the
 * gh login itself, which is also why ghAuthNote still applies. Standalone
 * only: a pool node's session lives on the primary's witness and its worker
 * rejoins on its own expired-session path, so the generic first-join fix
 * stands there — the same boundary staleBeatFix draws. The fix ends in the
 * join command, so routesWithJoinWatch adds --watch exactly as it does for
 * the owner fix. Undefined when no expired record serves the scope, leaving
 * firstJoinFix. */
function expiredRejoinFix(job: QueueJobV1, state: NodesState, now: number): string | undefined {
  if (state.pool !== undefined) return undefined;
  const requires = job.requires ?? [];
  const missing = (n: NodeRecord) => requires.filter(c => !(n.caps ?? []).includes(c)).length;
  const candidates = state.nodes
    .filter(n => n.owners?.includes(job.owner!) === true && n.expiresAt <= now)
    .sort((a, b) => (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0));
  const best = candidates.length === 0 ? undefined
    : candidates.reduce((a, b) => (missing(b) < missing(a) ? b : a));
  if (best === undefined) return undefined;
  const caps = [...new Set([...(best.caps ?? []).filter(c => !isVersionCap(c) && !isLocalModelCap(c)),
    ...requires.filter(c => !isVersionCap(c) && !isLocalModelCap(c))])];
  const capsArg = caps.length ? ` --caps ${caps.join(',')}` : '';
  const slots = best.slotsBound === undefined ? '' : ` --slots ${best.slotsBound}`;
  const owners = best.owners?.join(',') ?? job.owner!;
  const localMissing = requires.filter(c => isLocalModelCap(c) && !(best.caps ?? []).includes(c));
  return `No live node belongs to owner '${job.owner}'.${requiresCapNote(job, requires)}${versionCapNote(requires.filter(isVersionCap))}${localModelCapNote(localMissing)}${ghAuthNote(requires, false)} On ${best.nodeId}, rejoin with: phm node join --node ${best.nodeId} --owner ${owners}${capsArg}${slots}`;
}

/** An observation timestamp is evidence only inside two heartbeat intervals:
 * a missing, future-dated or older sample is unknown, never a measured zero. */
const fresh = (at: number, now: number, interval: number): boolean => at > 0 && at <= now && now - at <= 2 * interval;

/** Shared capacity slice of fleet.awareness.v1. Pool dispatch recomputes it inside the
 * witness transaction; file mirrors can never grant claims. No IO or state mutation. */
export function nodeCapacityView(state: NodesState | null, now: number) {
  const safe = (s: string) => scrubSecrets(s) === s;
  const groups = new Map<string, NonNullable<NodesState>['nodes']>();
  for (const node of state?.nodes ?? []) {
    const id = isNodeCapacity(node.capacity) ? node.capacity.hostId : node.nodeId;
    const members = groups.get(id) ?? []; members.push(node); groups.set(id, members);
  }
  const unplacedClaims = state !== null && state.jobs.some(j => actionableClaim(state, j, now) &&
    !j.executionHostId && !state.nodes.some(n => n.nodeId === j.claim!.nodeId && isNodeCapacity(n.capacity)));
  const hosts = [...groups].filter(([id, nodes]) => safe(id) && nodes.every(n => safe(n.nodeId))).map(([hostId, nodes]) => {
    const nodeIds = nodes.map(n => n.nodeId).sort();
    const onHost = (j: NodesState['jobs'][number]) => {
      if (j.executionHostId) return j.executionHostId === hostId;
      const claim = j.claim;
      return claim !== undefined && nodes.some(n => n.nodeId === claim.nodeId && n.session === claim.session);
    };
    const live = nodes.filter(n => n.expiresAt > now && fresh(n.heartbeatAt, now, NODE_HEARTBEAT_MS));
    // A slots-only zero heartbeat can carry a hold the sample format cannot
    // express. Keep its host identity, but withhold the old positive budget.
    const measured = live.filter(n => isNodeCapacity(n.capacity) && fresh(n.capacity.sampledAtMs, now, NODE_HEARTBEAT_MS) &&
      (n.slots !== 0 || n.capacity.slots === 0));
    const held = measured.map(n => n.capacity!.held).find(Boolean) ?? null;
    // Stale workers' old grants are not capacity. Live claims still occupy the physical host.
    const known = !unplacedClaims && measured.length > 0 && measured.length === live.length;
    const slots = held ? 0 : known ? Math.min(...measured.map(n => n.capacity!.slots)) : null;
    const running = state === null ? 0 : state.jobs.filter(j => actionableClaim(state, j, now) && onHost(j)).length;
    // A producer withdrawal completes without executing: its startedAt→completedAt
    // span is claim-hold plus detection lag, not runner time, so it is no latency evidence.
    // A worker ID can move between machines, so historical samples need a recorded execution host.
    const durations = (state?.jobs ?? []).filter(j => j.state === 'completed' && j.claim && j.producerWithdrawn !== true && j.executionHostId === hostId &&
      j.startedAt !== undefined && j.completedAt !== undefined && j.startedAt <= j.completedAt &&
      j.completedAt <= now && now - j.completedAt <= 86_400_000).map(j => j.completedAt! - j.startedAt!).sort((a, b) => a - b);
    const median = durations.length ? (durations[Math.floor((durations.length - 1) / 2)]! + durations[Math.floor(durations.length / 2)]!) / 2 : null;
    return { hostId, nodeIds, state: held ? 'held' as const : slots === null ? 'unknown' as const : 'ready' as const, held,
      ramBytes: known ? Math.min(...measured.map(n => n.capacity!.ramBytes)) : null, slots, running,
      freeSlots: slots === null ? null : Math.max(0, slots - running),
      eligibleNodeIds: measured.filter(n => !n.capacity!.held).map(n => n.nodeId),
      latency: { samples: durations.length, medianMs: median, windowMs: 86_400_000 } };
  }).sort((a, b) => a.hostId.localeCompare(b.hostId));
  return hosts;
}

/** Why a node's capacity refuses work: 'full' is a measured bound with no
 * room left, 'held' is a measured capacity hold, 'zero' is a declared
 * --slots 0 join bound with nothing running — durable profile state a
 * measured beat never lifts — 'zero-reported' is a zero the beats
 * advertised without one (a hold the capacity sample cannot express, a
 * manual beat --slots 0, or a measured zero-slot sample), per-beat evidence
 * the next measurement re-derives — and 'unknown' is capacity evidence the
 * router cannot see — a missing, stale, future-dated or conflicting
 * sample, or an unattributed live claim that makes every host's load
 * uncertain. Unknown is never reported as full. */
type CapacityBlock = 'full' | 'held' | 'unknown' | 'zero' | 'zero-reported';

/** Plain words for the measured holds a capacity sample can carry (isNodeCapacity). */
const HELD_WORDS: Record<string, string> = {
  'memory-unmeasured': 'memory not measured',
  'memory-pressure': 'memory pressure',
  'disk-unmeasured': 'disk not measured',
  'disk-pressure': 'disk pressure',
  'cpu-pressure': 'cpu load',
};

/** The capacity fix names what actually blocks. A measured-full host keeps
 * the original sentence; a measured hold names the hold; a zero advertised
 * bound with nothing running names the bound itself — no running work can
 * free a slot that was never opened — splitting a declared --slots 0 (only
 * a rejoin lifts it) from a beat-advertised zero (the next measurement
 * re-derives it) — and unmeasured capacity says the free slots are unknown
 * — not zero — and names the beat that re-measures them, instead of
 * claiming the slots are gone. */
function capacityFix(owner: string, blocks: ReadonlySet<CapacityBlock>, held: ReadonlySet<string>): string {
  if (!blocks.has('held') && !blocks.has('unknown') && !blocks.has('zero') && !blocks.has('zero-reported')) {
    return `Nodes owned by '${owner}' have no free job slots. Wait for work to finish or capacity to recover.`;
  }
  const heldList = [...held].sort().map(h => HELD_WORDS[h] ?? h).join(', ') || 'a measured hold';
  const clauses: string[] = [];
  if (blocks.has('full')) clauses.push('have no free job slots');
  if (blocks.has('zero') || blocks.has('zero-reported')) clauses.push('advertise zero job slots');
  if (blocks.has('held')) clauses.push(`are held by measured capacity (${heldList})`);
  if (blocks.has('unknown')) clauses.push('have not reported fresh measured capacity — free slots are unknown, not zero');
  const remedies: string[] = [];
  if (blocks.has('full') || blocks.has('held')) remedies.push('Wait for running work to finish or the measured hold to clear.');
  if (blocks.has('zero')) remedies.push('The zero is the --slots 0 bound the node joined with — every measured beat re-applies it, so it never lifts on its own. Leave and rejoin with --slots N to raise the bound; a beat --slots N holds only until the next measured beat re-applies it.');
  if (blocks.has('zero-reported')) remedies.push('The zero came from the node\'s beats, not a --slots 0 it joined with — a measured hold the capacity sample cannot express (cpu or host-slot pressure) sends --slots 0 every keep-alive pass, and a deliberate beat --slots 0 records identically. Wait for the node\'s own capacity measurement to report free slots again — the next measured beat re-derives the advertised slots, so --slots on one beat or a rejoin changes only the bound that measurement then applies.');
  if (blocks.has('unknown')) remedies.push('Keep \'phm node beat --watch\' running — it re-measures capacity each pass — or pass --capacity "$(phm node measure)" on each beat so free slots are measured.');
  return `Nodes owned by '${owner}' ${clauses.join('; ')}. ${remedies.join(' ')}`;
}

/** The gh-auth fix must be runnable: `phm node beat --probe-auth` alone is a
 * missing-flag error without --node/--session. On the standalone registry —
 * a single host — the first node whose only blocker is auth supplies the full
 * command, and one --probe-auth beat sticks (later beats only overwrite auth
 * when they carry it). A pool worker's auth is self-reported on its own beats,
 * and --probe-auth run from any other machine would read that machine's gh
 * login, not the node's, so the pool fix stays guidance without a command. */
function authFix(job: QueueJobV1, nodes: NodeRecord[], state: NodesState, authStates: ReadonlySet<NodeAuth | undefined>): string {
  const blocked = state.pool === undefined ? nodes.find(n =>
    n.owners?.includes(job.owner!) === true &&
    jobBlockers(n, job).length === 1 && jobBlockers(n, job)[0] === 'auth') : undefined;
  // 'unknown' is the only state that proves the probe found no usable gh.
  // 'missing' (signed out) and a node that never reported auth keep the login
  // plus the runnable --probe-auth beat; a mix that includes either of those
  // stays on that path, because login or the probe is the nearer unblock.
  const ghMissing = authStates.size > 0 && [...authStates].every(s => s === 'unknown');
  if (ghMissing) {
    return blocked === undefined
      ? `Nodes owned by '${job.owner}' could not confirm a gh login — the GitHub CLI may be missing on them. Install gh from https://cli.github.com and run 'gh auth login' on a machine running a node in that scope; its own beats report the login.`
      : `Nodes owned by '${job.owner}' could not confirm a gh login — the GitHub CLI may be missing on them. Install gh from https://cli.github.com and run 'gh auth login' on this computer, then: phm node beat --node ${blocked.nodeId} --session ${blocked.session} --probe-auth`;
  }
  return blocked === undefined
    ? `Nodes owned by '${job.owner}' lack local gh auth. Run 'gh auth login' on a machine running a node in that scope; its own beats report the login.`
    : `Nodes owned by '${job.owner}' lack local gh auth. Run 'gh auth login' on this computer, then: phm node beat --node ${blocked.nodeId} --session ${blocked.session} --probe-auth`;
}

/** Deterministic plan: pools rank measured free host slots per observed execution millisecond;
 * a flexible job leaves room on a host that later jobs can use only there.
 * Missing latency uses the mean of positive medians from distinct hosts that can
 * take that job, counting each host once. Equal pool scores prefer lower load
 * (including active and planned claims), then node ID. Standalone legacy queues
 * retain their load policy.
 * Pure: the same state and clock always produce the same plan. Jobs without an
 * owner scope are never routed, so a legacy job cannot leak across scopes.
 * An owner filter — one scope or the comma-separated scope list join/status/
 * list accept — limits the returned assignments after every owner has
 * competed for shared slots and host capacity in queue order, matching pull.
 * A standalone queue tallies claims without building the pool host view.
 */
export function planRoutes(state: NodesState, now: number, owner?: string | readonly string[],
  policyFor: (nodeId: string) => Partial<AdmissionPolicy> = () => ({})): RouteAssignment[] {
  const scope = owner === undefined ? undefined : new Set(typeof owner === 'string' ? [owner] : owner);
  const capacity = state.pool ? nodeCapacityView(state, now) : [];
  const hosts = new Map(capacity.flatMap(h => h.nodeIds.map(id => [id, h] as const)));
  // Ranking snapshot taken before any assignment. A measured median of zero is
  // a real sample and still counts as one millisecond. Hosts with no free slots
  // at the start do not enter the fallback mean.
  const rankAtStart = new Map<string, number | null>();
  for (const host of capacity) {
    if ((host.freeSlots ?? 0) > 0) {
      rankAtStart.set(host.hostId, host.latency.medianMs === null ? null : Math.max(1, host.latency.medianMs));
    }
  }
  const reserved = new Map<string, number>();
  const nodes = liveNodes(state, now).sort((a, b) => (a.nodeId < b.nodeId ? -1 : 1));
  const load = new Map(nodes.map(n => [n.nodeId, (n.usage ?? 0) + CLAIM_LOAD * activeClaims(state, n, now)]));
  const claims = new Map(nodes.map(n => [n.nodeId, activeClaims(state, n, now)]));
  // A node over its whole-host gate is skipped, so its work goes to the next
  // candidate. Only a hold refuses here: slot counting stays with the node's
  // own advertised bound.
  const overGate = new Map(nodes.flatMap(n => {
    const admission = routerAdmission(n, now, policyFor(n.nodeId));
    return admission?.held ? [[n.nodeId, `${n.nodeId}: ${admission.detail}`] as const] : [];
  }));
  // Jobs with exactly one feasible physical host, counted before any
  // reservation. A later flexible job then prefers a host that still has
  // room beyond that demand. Several workers on one host are one option.
  const soleHost = new Map<string, string>();
  const demand = new Map<string, number>();
  if (state.pool) {
    const available = nodes.filter(node => {
      const host = hosts.get(node.nodeId);
      return !overGate.has(node.nodeId) && (node.slots === undefined || claims.get(node.nodeId)! < node.slots) &&
        host?.eligibleNodeIds.includes(node.nodeId) === true && (host.freeSlots ?? 0) > 0;
    });
    for (const job of state.jobs) {
      if (!job.owner || !routable(job, now)) continue;
      let onlyHost: string | undefined;
      for (const node of available) {
        if (shortfall(node, job)) continue;
        const hostId = hosts.get(node.nodeId)!.hostId;
        if (onlyHost !== undefined && onlyHost !== hostId) { onlyHost = undefined; break; }
        onlyHost = hostId;
      }
      if (onlyHost === undefined) continue;
      soleHost.set(job.id, onlyHost);
      demand.set(onlyHost, (demand.get(onlyHost) ?? 0) + 1);
    }
  }
  const plan: RouteAssignment[] = [];
  for (const job of state.jobs) {
    if (!job.owner || !routable(job, now)) continue;
    const reservedFor = soleHost.get(job.id);
    if (reservedFor !== undefined) demand.set(reservedFor, demand.get(reservedFor)! - 1);
    const reasons = new Map<string, number>();
    const authStates = new Set<NodeAuth | undefined>();
    const capacityBlocks = new Set<CapacityBlock>();
    const heldWhys = new Set<string>();
    const candidates: NodeRecord[] = [];
    for (const node of nodes) {
      const why = shortfall(node, job);
      if (why) { reasons.set(why.split(':')[0]!, 1); if (why === 'auth') authStates.add(node.auth); continue; }
      const gate = overGate.get(node.nodeId);
      if (gate) { reasons.set('capacity', 1); capacityBlocks.add('held'); heldWhys.add(gate); continue; }
      if (node.slots !== undefined && claims.get(node.nodeId)! >= node.slots) {
        reasons.set('capacity', 1);
        // A zero bound a measured hold produced is a hold, not an exhausted
        // count or a declared bound. capacity.held is the node's last measured
        // verdict — every beat re-measures it, so it stands for the live
        // session's whole evidence window — the same reading the beat reply,
        // an empty pull and `phm nodes` already give it; gating it on the
        // pool's two-heartbeat freshness window would mislabel a standalone
        // watch's hold as a declared bound for most of every beat interval.
        // A positive bound with live claims — or a zero bound still holding
        // claims — is genuinely full. A zero bound with no claims at all and
        // no measured hold is the advertised admission bound itself, so no
        // running work will free a slot — but the two kinds of zero get
        // different fixes: slotsBound 0 is the --slots 0 the join declared
        // (durable until a rejoin), while any other zero is what the beats
        // advertised — the keep-alive's --slots 0 for a hold the sample
        // cannot express, a manual beat --slots 0, or a measured zero-slot
        // sample — which the next measurement re-derives.
        const held = node.slots === 0 ? node.capacity?.held ?? undefined : undefined;
        if (held) { capacityBlocks.add('held'); heldWhys.add(held); }
        else if (claims.get(node.nodeId) === 0) capacityBlocks.add(node.slotsBound === 0 ? 'zero' : 'zero-reported');
        else capacityBlocks.add('full');
        continue;
      }
      const host = hosts.get(node.nodeId);
      if (state.pool && (!host || !host.eligibleNodeIds.includes(node.nodeId) ||
          (host.freeSlots ?? 0) <= (reserved.get(host.hostId) ?? 0))) {
        reasons.set('capacity', 1);
        // freeSlots null means the host's slot budget is unmeasured, stale,
        // future-dated or conflicted — or an unattributed live claim makes
        // every host's load uncertain. That is unknown capacity, not a full
        // host; the fix must name the missing evidence, not claim slots are
        // gone. A measured hold on the host names the hold instead. Reaching
        // here with measured room left means this node itself reported no
        // fresh capacity — still unknown. Only a measured budget with no room
        // left is genuinely full.
        if (host?.held) { capacityBlocks.add('held'); heldWhys.add(host.held); }
        else if (host === undefined || host.freeSlots === null ||
            host.freeSlots > (reserved.get(host.hostId) ?? 0)) capacityBlocks.add('unknown');
        else capacityBlocks.add('full');
        continue;
      }
      candidates.push(node);
    }
    // Missing latency stays the start-of-plan mean, so assigning a fast host
    // does not drop its median for the jobs that follow. The mean includes a
    // host only when it had free slots then and still has a worker eligible for
    // this job: a held host was never free, and an incompatible host is not
    // eligible. Each host contributes once.
    const eligible = new Set<string>();
    if (state.pool) {
      for (const node of nodes) {
        if (shortfall(node, job)) continue;
        const host = hosts.get(node.nodeId);
        if (!host || !host.eligibleNodeIds.includes(node.nodeId) || !rankAtStart.has(host.hostId)) continue;
        eligible.add(host.hostId);
      }
    }
    const measuredLatency = [...eligible].flatMap(id => {
      const rank = rankAtStart.get(id);
      return rank === undefined || rank === null ? [] : [rank];
    });
    const neutralLatency = measuredLatency.length ? measuredLatency.reduce((a, b) => a + b, 0) / measuredLatency.length : 1;
    let best: NodeRecord | null = null;
    let bestScore = Number.NEGATIVE_INFINITY;
    let bestProtected = false;
    for (const node of candidates) {
      const host = hosts.get(node.nodeId);
      const room = state.pool && host ? (host.freeSlots ?? 0) - (reserved.get(host.hostId) ?? 0) : 0;
      // Prefer a host that is not the only place a not-yet-placed job can run.
      // When every candidate is protected, the job is still placed.
      const protectedSlot = Boolean(state.pool && host && room <= (demand.get(host.hostId) ?? 0));
      const score = state.pool && host
        ? room / Math.max(1, host.latency.medianMs ?? neutralLatency)
        : -load.get(node.nodeId)!;
      const lighter = best !== null && load.get(node.nodeId)! < load.get(best.nodeId)!;
      if (!best || (bestProtected && !protectedSlot) ||
          (protectedSlot === bestProtected && (score > bestScore || (score === bestScore && lighter)))) {
        best = node;
        bestProtected = protectedSlot;
        bestScore = score;
      }
    }
    if (best) {
      const host = hosts.get(best.nodeId);
      if (host) reserved.set(host.hostId, (reserved.get(host.hostId) ?? 0) + 1);
      load.set(best.nodeId, load.get(best.nodeId)! + CLAIM_LOAD);
      claims.set(best.nodeId, claims.get(best.nodeId)! + 1);
      if (scope === undefined || scope.has(job.owner)) {
        plan.push({ jobId: job.id, owner: job.owner, nodeId: best.nodeId });
      }
      continue;
    }
    if (scope !== undefined && !scope.has(job.owner)) continue;
    const requires = job.requires ?? [];
    const inScope = nodes.filter(n => n.owners?.includes(job.owner!));
    // The "no node advertises" claim needs the literal check: a node blocked on
    // declined, auth or capacity still advertises its caps, and `reasons` records
    // only each node's first fence, so blocker reasons alone cannot prove it.
    const capsReady = inScope.filter(n => !jobBlockers(n, job).some(b => b.startsWith('caps:')));
    // Auth outranks capacity: the auth fence runs before slot admission, so an
    // auth-blocked node was never measured for room — it can sit idle with free
    // slots while every fence-passing node is full. Its fix is also the runnable
    // one ('gh auth login' plus the --probe-auth beat the fix prints); the
    // capacity-blocked nodes passed every fence and stay the fallback once a
    // slot frees, so naming auth first loses nothing and hides no real wait.
    const fix = inScope.length === 0
      ? staleBeatFix(job, state, now) ?? expiredRejoinFix(job, state, now)
        ?? firstJoinFix(job, requires, state.pool !== undefined, otherOwnerScopes(state, job.owner))
      : reasons.has('auth')
        ? authFix(job, nodes, state, authStates)
        : reasons.has('capacity')
          ? capacityFix(job.owner, capacityBlocks, heldWhys)
          : capsReady.length === 0
            ? capsRejoinFix(job, inScope, state.pool !== undefined)
            : reasons.has('declined')
              ? `Every eligible node released '${job.id}' unrun (it cannot execute the job). Enqueue a new job id with --requires naming a cap an eligible node advertises.`
              : authFix(job, nodes, state, authStates);
    plan.push({ jobId: job.id, owner: job.owner, nodeId: null, fix });
  }
  // Scope the preview after every owner's jobs have reserved shared slots, matching pull and status.
  return scope === undefined ? plan : plan.filter(assignment => scope.has(assignment.owner));
}
