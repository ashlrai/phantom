import { createHash } from 'node:crypto';
import { NODE_JOB_RESULT_LIMIT, type DriveNodes, type JobClaim, type JobSpec, type NodeProfile } from './index.js';
import type { QueueJobV1 } from './queue-v1.js';
import { isVersionCap } from './phm-version.js';
import { isLocalModelCap } from '../../local-runtime/omlx/models.js';
import type { NodeAuth, NodeCapacitySample, NodesState } from './state.js';
import { isNodeCapacity, isHostStats, validCap, validId, validJobId, validSecretName } from './state.js';
import { actionableClaim, fencedJobsForNode, nodeCanAcceptWork, nodeCapacityView, openJobsForNode, type RouteAssignment } from './router.js';
import { NODE_TASK_LIMIT, NODE_TASK_PART_LIMIT, validNodeTask, type EmbeddedNodeTask } from './task.js';

export class UsageError extends Error {
  constructor(readonly code: string, message: string, readonly fix: string, readonly exit = 2) { super(message); }
}

const LEASE = ['--job', '--node', '--session', '--token', '--leader-token'];
/** Flags each verb accepts; anything else is refused, never ignored. `--json` is always allowed. */
const FLAGS: Record<string, { value: string[]; boolean?: string[] }> = {
  join: { value: ['--node', '--owner', '--caps', '--slots'] },
  beat: { value: ['--node', '--session', '--usage', '--auth', '--slots', '--host-stats', '--capacity'], boolean: ['--probe-auth'] },
  enqueue: { value: ['--job', '--owner', '--requires', '--pack', '--secrets', '--task-part', '--task-sha256'] },
  plan: { value: ['--owner'] },
  pull: { value: ['--node', '--session'] },
  renew: { value: LEASE },
  complete: { value: [...LEASE, '--result'] },
  release: { value: LEASE, boolean: ['--decline'] },
  withdraw: { value: ['--job', '--owner'] },
  result: { value: ['--job', '--owner'] },
  status: { value: ['--owner'] },
  list: { value: ['--owner'] },
  leave: { value: ['--node', '--session'] },
};

/** The flag table `parseNodeFleetFlags` enforces, exported so the help text
 * is held to it: test/node-help-coverage.test.ts fails when a verb's usage
 * synopsis stops naming an accepted flag, or names one the parser rejects. */
export const NODE_FLEET_FLAGS: Readonly<Record<string, { value: readonly string[]; boolean?: readonly string[] }>> = FLAGS;

export function parseNodeFleetFlags(verb: string, args: string[]): Map<string, string> {
  const allowed = FLAGS[verb]!;
  const flags = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const [name, inline] = args[i]!.split(/=(.*)/s, 2) as [string, string | undefined];
    if (flags.has(name) && name !== '--task-part') throw new UsageError('duplicate-flag', 'A flag was given twice.', 'Pass each flag once.');
    if (name === '--json' || allowed.boolean?.includes(name)) {
      // A switch given '=value' is not an unknown flag — the flag exists, it
      // just takes nothing. `--json=x` and `--probe-auth=x` used to fall
      // through to the unknown-flag refusal and claim a supported flag was
      // unsupported; name the real defect instead.
      if (inline !== undefined) {
        throw new UsageError('unexpected-value', `Flag '${name}' takes no value.`,
          `Pass '${name}' on its own, without a value. Run: phm node --help`);
      }
      flags.set(name, '');
    }
    else if (allowed.value.includes(name)) {
      const value = inline ?? args[++i];
      if (value === undefined || (inline === undefined && value.startsWith('--'))) {
        throw new UsageError('missing-value', `${name} needs a value.`, `Run: phm node --help`);
      }
      if (name === '--task-part') {
        // Task text is carried in bounded parts and reassembled here; errors never echo it.
        const text = (flags.get(name) ?? '') + value;
        if (value.length > NODE_TASK_PART_LIMIT || Buffer.byteLength(text) > NODE_TASK_LIMIT) {
          throw new UsageError('bad-task', 'Invalid embedded node task: --task-part is limited to 4000 characters per part and 16 KiB in total.',
            'Split the task into smaller --task-part values or shorten it. Run: phm node --help');
        }
        flags.set(name, text);
      } else if (name === '--result' && Buffer.byteLength(value) > NODE_JOB_RESULT_LIMIT) {
        // DriveNodes.complete enforces the same bound; refusing here names the
        // flag and limit as usage instead of the store's masked 'Invalid drive
        // job result', whose fix would wrongly point at the state directory.
        throw new UsageError('bad-result', `--result is limited to ${NODE_JOB_RESULT_LIMIT} bytes (64 KiB).`,
          'Return a summary or a reference to the full output instead of the whole result text. Run: phm node --help');
      } else flags.set(name, value);
    } else if (name.startsWith('-')) {
      // Name the rejected flag (the part before any '=value', so a flag's
      // value is never echoed) — "That flag" leaves a first-run operator
      // guessing which of several flags failed.
      throw new UsageError('unknown-flag', `Unknown flag '${name}' for 'phm node ${verb}'.`, 'Run: phm node --help for the flags each verb takes.');
    } else {
      // A bare word is a stray positional, not a flag: the usual first-run
      // causes are an unquoted value with a space (`--owner my scope` leaves
      // `scope` behind) or a forgotten `--`. Say that instead of claiming an
      // unsupported flag; the word itself is never echoed — it may be a
      // value the operator meant for a flag.
      throw new UsageError('unexpected-argument', `Unexpected argument for 'phm node ${verb}' — this verb takes only --flags.`,
        'Drop the stray word, or quote the whole value when it contains spaces. Run: phm node --help');
    }
  }
  return flags;
}

const need = (flags: Map<string, string>, name: string, fix?: () => string | undefined): string => {
  const value = flags.get(name);
  if (value === undefined) throw new UsageError('missing-flag', `${name} is required.`, fix?.() ?? `Add ${name} <value>. Run: phm node --help`);
  return value;
};

/** The default fix names where lease numbers come from; self-reported flags
 * (--slots, --usage) pass their own, since join and pull never print them. */
const num = (flags: Map<string, string>, name: string, fix = 'Pass the number printed by phm node join or pull.'): number => {
  const raw = need(flags, name);
  if (!/^\d{1,15}$/.test(raw)) throw new UsageError('bad-number', `${name} must be a non-negative integer.`, fix);
  return Number(raw);
};
/** Integer flag under the store's documented ceiling (slots 0-64, usage permille
 * 0-1000). Any value outside that bound — a wrong shape or an out-of-range
 * integer alike — is bad usage: exit 2 with the flag's own code naming the
 * flag and its full range, never the masked store failure the DriveNodes bound
 * check would surface as, and never the unbounded "non-negative integer" a
 * bare num() would report (which would let 999 pass the message yet fail the
 * store). One message states the whole contract so the first error teaches
 * the bound instead of forcing a second failure to discover it. */
const boundedNum = (flags: Map<string, string>, name: string, max: number, fix: string): number => {
  const raw = need(flags, name);
  if (!/^\d{1,15}$/.test(raw) || Number(raw) > max)
    throw new UsageError(`bad-${name.slice(2)}`, `${name} must be an integer from 0 to ${max}.`, fix);
  return Number(raw);
};
const SLOTS_FIX = 'Pass only the concurrent job slots this machine can run at once; 0 holds admission. Run: phm node --help';
const USAGE_FIX = '--usage is self-reported load in permille: 0 idle, 1000 saturated. Run: phm node --help';

/** Flag values that name registry objects must satisfy the store's own rules;
 * a malformed one is bad usage — exit 2 naming the flag — never the masked
 * store failure the same DriveNodes check would surface as. Owner scope is a
 * comma list on join/status/list/plan but a single scope on
 * enqueue/withdraw/result, so the helpers are applied per verb, not per flag
 * name. */
const ID_FIX = 'Ids start with a letter or digit and use only letters, digits and . _ : / - (200 characters max). Run: phm node --help';
const CAP_FIX = 'Capabilities start with a lowercase letter or digit and use only lowercase letters, digits and . _ : - (64 characters max). Run: phm node --help';
const SECRET_FIX = 'Secret flags take NAMES such as DEPLOY_KEY, never values. Run: phm node --help';
const LIST_FIX = 'Separate entries with commas; at most 64 entries. Run: phm node --help';
const HELP_POINTER = 'Run: phm node --help';
/** A fix that joins two sentences prints the help pointer once, at the end:
 * verbatim `${A_FIX} ${B_FIX}` reads "… --help Separate entries …", as if the
 * pointer took arguments. Each part keeps its own pointer when thrown alone;
 * joinFix moves every part's pointer to the single trailing one. */
const joinFix = (...parts: string[]): string => {
  const bodies = parts.map(part => part.endsWith(HELP_POINTER) ? part.slice(0, -HELP_POINTER.length).trimEnd() : part);
  return `${bodies.join(' ')}${parts.some(part => part.endsWith(HELP_POINTER)) ? ` ${HELP_POINTER}` : ''}`;
};

const badFlag = (name: string, message: string, fix: string): UsageError =>
  new UsageError(`bad-${name.slice(2)}`, message, fix);

/** Items of a comma-list flag value (`--owner`, `--caps`, `--requires`,
 * `--secrets`). An absent flag or an all-separator value (`''`, `','`, `' , '`) is
 * an empty list — the same contract callers already handle for a missing flag.
 * A real entry beside an empty one is a stray, leading, trailing or doubled
 * comma: refused rather than silently dropped, which would narrow the owner
 * scopes, caps, requirements or secret names the operator asked for. The flag
 * name rides along so the refusal is the same bad-<flag> usage error the item
 * validators raise. */
export function nodeFleetListItems(value: string | undefined, name: string): string[] {
  if (value === undefined) return [];
  const parts = value.split(',').map(v => v.trim());
  const items = parts.filter(Boolean);
  if (items.length > 0 && items.length !== parts.length) {
    throw badFlag(name, `${name} has an empty entry — a stray, leading, trailing or doubled comma leaves nothing between separators.`,
      'Separate entries with single commas and keep a value between each pair. Run: phm node --help');
  }
  return items;
}

const needId = (flags: Map<string, string>, name: string, fix?: () => string | undefined): string => {
  const value = need(flags, name, fix);
  if (!validId(value)) throw badFlag(name, `${name} is not a valid id.`, ID_FIX);
  return value;
};
const optId = (flags: Map<string, string>, name: string): string | undefined => {
  const value = flags.get(name);
  if (value !== undefined && !validId(value)) throw badFlag(name, `${name} is not a valid id.`, ID_FIX);
  return value;
};
/** `--job` on enqueue names a job the runner will execute. Withdraw, result
 * and claim keep needId: a legacy id this narrower rule refuses must stay
 * addressable. */
const JOB_ID_FIX = 'A runnable job id is one path segment: it starts with a letter or digit and uses only letters, digits and . _ - (120 characters max), because the runner stores it as node-work/<id>/ and node-results/<id>.json. The bridge form ready:<key>:<attempt> is also accepted. Run: phm node --help';
const needJobId = (flags: Map<string, string>): string => {
  const value = need(flags, '--job');
  if (!validJobId(value)) throw badFlag('--job', '--job is not a runnable job id.', JOB_ID_FIX);
  return value;
};
const needIdList = (flags: Map<string, string>, name: string): string[] => {
  const items = nodeFleetListItems(need(flags, name), name);
  if (items.length === 0 || items.length > 64 || !items.every(validId)) {
    throw badFlag(name, `${name} must be a comma-separated list of 1-64 ids.`, joinFix(ID_FIX, LIST_FIX));
  }
  return items;
};
/** plan's --owner is the optional spelling of needIdList: absent scopes every
 * owner, present must still be a real 1-64 id list — an explicit empty or
 * malformed value is refused rather than silently widening the preview. */
const optIdList = (flags: Map<string, string>, name: string): string[] | undefined => {
  if (!flags.has(name)) return undefined;
  const items = nodeFleetListItems(flags.get(name), name);
  if (items.length === 0 || items.length > 64 || !items.every(validId)) {
    throw badFlag(name, `${name} must be a comma-separated list of 1-64 ids.`, joinFix(ID_FIX, LIST_FIX));
  }
  return items;
};
const optCapList = (flags: Map<string, string>, name: string, secretFlag?: string): string[] => {
  const items = nodeFleetListItems(flags.get(name), name);
  if (items.length > 64 || !items.every(validCap)) {
    // --requires is the flag a contributor reaches for when a job needs a
    // secret NAME, and a SCREAMING_SNAKE entry or the fleet market's
    // secrets:NAME spelling is not a capability any node advertises — name
    // the sibling --secrets flag so the refusal lands on the right flag
    // instead of teaching a re-spelled cap. The underscore keeps a short
    // all-caps cap typo (GH for gh) reading as a capability mistake, not a
    // secret name; only --requires passes secretFlag, since join's --caps
    // advertises lanes and has no secrets concept.
    const secretShaped = secretFlag !== undefined && items.some(item =>
      item.startsWith('secrets:') || (validSecretName(item) && item.includes('_')));
    const fix = secretShaped
      ? joinFix(`Secret NAMES such as DEPLOY_KEY are not capabilities — a job's secret names go in ${secretFlag}, not ${name}.`, CAP_FIX, LIST_FIX)
      : joinFix(CAP_FIX, LIST_FIX);
    throw badFlag(name, `${name} must be a comma-separated list of up to 64 capabilities.`, fix);
  }
  return items;
};
const optSecretList = (flags: Map<string, string>, name: string): string[] => {
  const items = nodeFleetListItems(flags.get(name), name);
  if (items.length > 64 || !items.every(validSecretName)) {
    throw badFlag(name, `${name} must be a comma-separated list of up to 64 secret NAMES such as DEPLOY_KEY, never values.`, SECRET_FIX);
  }
  return items;
};

function claimOf(flags: Map<string, string>, nodeFix: (() => string | undefined) | undefined,
  sessionNumber: (nodeId: string) => number): JobClaim {
  const nodeId = needId(flags, '--node', nodeFix);
  return { nodeId, session: sessionNumber(nodeId), jobId: needId(flags, '--job'),
    token: num(flags, '--token'), leaderToken: num(flags, '--leader-token'), expiresAt: 0 };
}

/** Paste-ready standalone rejoin for a node id and its last advertised profile:
 * a concrete `--node` whenever the id is valid, the last advertised
 * `--owner`/`--caps`/`--slots` while the registry still holds the record,
 * placeholders when it does not. Only id-valid node ids are inlined, and every
 * profile value comes from a parseState-validated record (validId owners,
 * validCap caps, bounded-integer slots), so the hint can never carry shell
 * metacharacters into a paste. `phm nodes` prints the same hint for an expired
 * local session and `phm node status`/`list` names it per expired node, so
 * every surface restores the full advertised profile. The `phm-<version>`
 * build marker is the exception: join manages it — a standalone join
 * re-derives it from the running build and discards any version cap passed in
 * `--caps` — so the hint leaves it out rather than teach the operator to
 * carry a cap they never chose. The omlx lane caps are the same kind of
 * join-managed state: the standalone join merges the lane plan's current set
 * and a pool worker sends its own planned set, so the hint leaves them out
 * too — a changed plan is the plan evolving, and `--caps omlx-*` would pin a
 * tier the plan no longer produces. */
export function joinHintCommand(nodeId: string, profile: { owners?: string[]; caps?: string[]; slots?: number } | null,
  opts: { watch?: boolean } = {}): string {
  // watch names `join --watch`, the standalone keep-alive: a bare join's
  // session dies 30 s after its last beat, so a hint whose job is restoring
  // "Phantom running" must also hold the session. Pool callers never pass it —
  // a pool join releases its probe session and workers hold their own.
  const watch = opts.watch === true ? ['--watch'] : [];
  if (!validId(nodeId)) return ['phm node join', '--node <id>', '--owner <scope>', ...watch].join(' ');
  const caps = (profile?.caps ?? []).filter(cap => !isVersionCap(cap) && !isLocalModelCap(cap));
  return ['phm node join', `--node ${nodeId}`,
    profile?.owners?.length ? `--owner ${profile.owners.join(',')}` : '--owner <scope>',
    ...(caps.length ? [`--caps ${caps.join(',')}`] : []),
    ...(profile?.slots === undefined ? [] : [`--slots ${profile.slots}`]),
    ...watch].join(' ');
}

/** Whether the store still holds this node id's record — live or expired.
 * nodeProfile answers null only when the id never joined or leave() removed
 * the record, so false means the "expired, left, or was replaced" wording
 * would claim a history the store cannot prove. A failed read answers true:
 * the generic wording covers every case, so an unreadable store never earns
 * the stronger "no record" claim. */
function nodeRecorded(nodes: DriveNodes, nodeId: string): boolean {
  try { return nodes.nodeProfile(nodeId) !== null; } catch { return true; }
}

/** The canonical spelling of the one recorded node id that differs from
 * `nodeId` only by letter case, or null. Node ids are case-sensitive, but
 * join's default id is the hostname — case-insensitive on every platform an
 * outside node realistically runs — so an agent that lowercases `hostname`
 * output names a node this store has never seen, and the plain "no record"
 * refusal would then teach a second join under the mistyped id. Exactly one
 * distinct variant is named; two or more (reachable only by joining the
 * same machine under several casings on purpose) stay unnamed — picking one
 * would invent the canonical id. */
function caseVariantId(nodes: DriveNodes, nodeId: string): string | null {
  try {
    const want = nodeId.toLowerCase();
    const matches = new Set<string>();
    for (const n of nodes.snapshot().nodes) {
      if (n.nodeId !== nodeId && n.nodeId.toLowerCase() === want) matches.add(n.nodeId);
    }
    return matches.size === 1 ? [...matches][0]! : null;
  } catch { return null; }
}

/** Rejoin command for a dead session's fix text. When the store holds no
 * profile for the id — the node never joined or left — joinHintCommand can
 * only print `--owner <scope>`; name the scopes the store does know, the same
 * "this store knows" hint missingOwnerFix prints, so the rejoin does not
 * invent a scope label that splits the registry. */
function joinHint(nodes: DriveNodes, nodeId: string, watch = false): string {
  const profile = nodes.nodeProfile(nodeId);
  const command = joinHintCommand(nodeId, profile, { watch });
  if (profile?.owners?.length) return command;
  const scopes = knownOwnerScopes(nodes);
  return scopes !== null && scopes.length > 0 ? `${command} — this store knows: ${scopes.join(', ')}` : command;
}

/** What a join stops advertising relative to the expired profile it replaces.
 * A re-join names only the owners, caps and slot bound it is given, so each
 * omission is a silent opt-out — the same failure org join's droppedLanes
 * reports. Version-report caps never count: join re-derives the build marker
 * every time, the rule joinHintCommand already follows. The omlx lane caps
 * never count either: join re-derives them from the lane plan every time —
 * the standalone join merges the plan's current set and a pool worker sends
 * its own planned set — so a changed plan drops the old tier by design, not
 * by operator choice, and the restore must not pin a cap the plan no longer
 * produces. */
function joinDrops(prior: NodeProfile | null, next: NodeProfile):
  { owners?: string[]; caps?: string[]; slots?: number } | undefined {
  if (!prior) return undefined;
  const nextOwners = new Set(next.owners);
  const nextCaps = new Set((next.caps ?? []).filter(cap => !isVersionCap(cap) && !isLocalModelCap(cap)));
  const owners = prior.owners.filter(o => !nextOwners.has(o));
  const caps = (prior.caps ?? []).filter(c => !isVersionCap(c) && !isLocalModelCap(c) && !nextCaps.has(c));
  const slots = prior.slots !== undefined && next.slots === undefined ? prior.slots : undefined;
  if (!owners.length && !caps.length && slots === undefined) return undefined;
  return { ...(owners.length ? { owners } : {}), ...(caps.length ? { caps } : {}),
    ...(slots === undefined ? {} : { slots }) };
}

/** What a successful leave carries away: the departing record's whole
 * advertised profile plus the standalone re-join that restores it. leave()
 * removes the record outright, so a later join has no prior for joinDrops to
 * diff against — a narrower re-join would lose owner scopes, caps and the
 * slot bound silently unless the leave reply names them here, the same
 * warning joinDrops gives an expired-profile re-join. The `phm-<version>`
 * build marker stays out of `caps` for joinDrops' reason — join re-derives
 * it, so it is never a piece the operator chose to lose — and the omlx lane
 * caps stay out for the same reason: join re-derives them from the lane
 * plan every time, so `caps` names exactly what the printed `restore`
 * command's --caps carries. `restore` is joinHintCommand's paste-ready
 * command with --watch on the
 * standalone path, exactly the keep-alive every other rejoin hint names. */
function departedProfile(nodeId: string, prior: NodeProfile, watch: boolean):
  { owners: string[]; caps?: string[]; slots?: number; restore: string } {
  const caps = (prior.caps ?? []).filter(cap => !isVersionCap(cap) && !isLocalModelCap(cap));
  return { owners: [...prior.owners], ...(caps.length ? { caps } : {}),
    ...(prior.slots === undefined ? {} : { slots: prior.slots }),
    restore: joinHintCommand(nodeId, prior, { watch }) };
}

/** planRoutes' unrouted-job fix can end in a bare `phm node join`; on the
 * standalone registry the keep-alive is `join --watch` — a bare join's session
 * dies 30 s after its last beat — so the hint must carry it, the same rule
 * joinHintCommand's watch option follows. The owner fix is the only route fix
 * that names a join command and it always ends with its flag arguments, so the
 * tail pattern only ever matches that form; any other wording is left alone
 * rather than rewritten. rejoinWatch is set only on the standalone CLI path —
 * the pool endpoint leaves it off because pool joins release their probe
 * session and refuse --watch. */
const JOIN_FIX_TAIL = /phm node join(?:\s+--[a-z][a-z-]*(?:\s+[^\s`]+)?)+\s*$/;
function routeFixWithJoinWatch(fix: string): string {
  return fix.includes('--watch') || !JOIN_FIX_TAIL.test(fix) ? fix : `${fix} --watch`;
}
function routesWithJoinWatch(routes: RouteAssignment[], watch: boolean): RouteAssignment[] {
  return watch ? routes.map(a => a.fix === undefined ? a : { ...a, fix: routeFixWithJoinWatch(a.fix) }) : routes;
}

/** The session a node id is live under right now, or null. Read-only, and used
 * only to point a refusal at the real recovery command. join and pull already
 * print session numbers on this host, the state directory is private, and the
 * pool rpc masks refusal text before it crosses SSH, so naming the live session
 * here exposes nothing a local caller could not already read. A failed read
 * degrades to the rejoin hint rather than replacing the refusal. */
function liveSession(nodes: DriveNodes, nodeId: string): number | null {
  try {
    const state = nodes.snapshot();
    const node = state.nodes.find(n => n.nodeId === nodeId);
    return node !== undefined && node.expiresAt > state.observedAt ? node.session : null;
  } catch { return null; }
}

/** The session a node id's stored record sits under when that record is dead —
 * expired, the only way a stored record fails liveSession (one record per node
 * id: join replaces the whole set). Read-only like liveSession; null when the
 * store holds no record for the id — never joined or already left — or the
 * read fails, so a fix never names a session the store cannot prove. */
function expiredSession(nodes: DriveNodes, nodeId: string): number | null {
  try {
    const state = nodes.snapshot();
    const node = state.nodes.find(n => n.nodeId === nodeId);
    return node !== undefined && node.expiresAt <= state.observedAt ? node.session : null;
  } catch { return null; }
}

/** The refusal fix for a --node that differs from a recorded id only by
 * letter case: the verb must be retried under the spelling the store holds —
 * with its live session when the variant is live (the same both-flags
 * handoff missingNodeFix prints), or the profile-preserving rejoin when the
 * variant's session is dead. */
function caseVariantFix(nodes: DriveNodes, variant: string, watch: boolean): string {
  const live = liveSession(nodes, variant);
  return live !== null
    ? `Node ids are case-sensitive — '${variant}' is the spelling this store knows and it is live as session ${live}: retry with --node ${variant} --session ${live}.`
    : `Node ids are case-sensitive — '${variant}' is the spelling this store knows: rejoin with ${joinHint(nodes, variant, watch)}; then use the new session.`;
}

/** The owner scopes one registry snapshot already knows — node profiles and
 * job owners — deduped and sorted. Pure over the state so a caller holding a
 * single snapshot (the status/list/plan diagnostics) derives scopes without a
 * second store read. */
export function ownerScopesFromState(state: NodesState): string[] {
  const scopes = new Set<string>();
  for (const n of state.nodes) for (const o of n.owners ?? []) scopes.add(o);
  for (const j of state.jobs) if (j.owner !== undefined) scopes.add(j.owner);
  return [...scopes].sort();
}

/** The owner scopes a store already knows — node profiles and job owners —
 * deduped and sorted, for the missing --owner refusal and the empty-scope
 * status/list hint. null when the store cannot be read, so a fix never
 * claims scopes it could not see. */
function ownerScopeContext(nodes: DriveNodes): { scopes: string[] | null; pooled: boolean } {
  try {
    const state = nodes.snapshot();
    return { scopes: ownerScopesFromState(state), pooled: state.pool !== undefined };
  } catch { return { scopes: null, pooled: false }; }
}

export function knownOwnerScopes(nodes: DriveNodes): string[] | null {
  return ownerScopeContext(nodes).scopes;
}

/** The owner scopes an `absent` result/withdraw names when --owner is a
 * scope the store does not know — the same "this store knows" list
 * missingOwnerFix and the status empty-scope hint print, carried under the
 * `knownScopes` field join already uses for the identical correction. Only
 * scopes are named, never which holds the job: another scope's job still
 * answers absent, so the hint cannot reveal cross-scope work. Undefined when
 * the owner is known, the store is unreadable, or it knows no scopes — an
 * empty store's absent is a plain "no such job", not a typo. */
function absentScopeHints(nodes: DriveNodes, owner: string): string[] | undefined {
  const scopes = knownOwnerScopes(nodes);
  if (scopes === null || scopes.length === 0 || scopes.includes(owner)) return undefined;
  return scopes;
}

/** A missing --owner is the first-run dead end (`phm node status` on a machine
 * that never joined): the fix names the scopes the store holds, or — on an
 * empty store — the join that creates the first, instead of a bare "Add
 * --owner <value>". join gets the semantic explanation because it is itself
 * the command that creates a scope. */
function missingOwnerFix(verb: string, scopes: string[] | null, pooled: boolean): string {
  if (scopes === null) return 'Add --owner <scope>. Run: phm node --help';
  if (scopes.length > 0) {
    // join, status and list parse --owner as needIdList's comma-separated
    // scopes; enqueue, withdraw and result take one id. Mirror each verb's
    // usage spelling so a store that knows several scopes teaches the list
    // form its "store knows" list already suggests, instead of implying a
    // single scope is the only choice.
    const owner = verb === 'join' || verb === 'status' || verb === 'list' ? '<scope[,scope]>' : '<scope>';
    return `Add --owner ${owner}; this store knows: ${scopes.join(', ')}. Run: phm node --help`;
  }
  // The standalone keep-alive is `join --watch`: a bare join's session dies
  // 30 s after its last beat. A pool witness refuses --watch, so only the
  // local store's first-run hint names it.
  const watch = pooled ? '' : ' --watch';
  return verb === 'join'
    ? 'Add --owner <scope> — the label your jobs carry; this node then sees only jobs enqueued under it. Run: phm node --help'
    : `No owner scope exists in this store yet — --owner is any scope label. Join this computer first: phm node join --owner <scope>${watch}. Run: phm node --help`;
}

/** --owner stays required on the scoped verbs; only an absent flag gets the
 * store-aware fix. The read verbs resolve an absent flag through
 * defaultOwnerScopes first, so this runs for them only when the store cannot
 * prove exactly one scope. Each call site keeps its own check order, so
 * `enqueue` still names --job before --owner. */
function requireOwnerFlag(flags: Map<string, string>, nodes: DriveNodes, verb: string): void {
  if (!flags.has('--owner')) {
    const { scopes, pooled } = ownerScopeContext(nodes);
    throw new UsageError('missing-flag', '--owner is required.', missingOwnerFix(verb, scopes, pooled));
  }
}

/** The owner scopes an absent --owner resolves to on the read verbs (status,
 * list, result): exactly one known scope, or requireOwnerFlag's store-aware
 * refusal. Callers check flags.has('--owner') first so an explicit value keeps
 * its own validation — needIdList's comma list for the view verbs, needId's
 * single id for result. A store that knows exactly one owner scope has no
 * ambiguity to guard: the single-machine contributor's every status, list
 * and result would otherwise re-type the scope join printed, and the scoped
 * view filters to that same scope either way — nothing another owner holds
 * can appear. Every other absent-flag shape keeps the refusal: several known
 * scopes are ambiguous, an empty store means join-first, and an unreadable
 * store never invents a scope. Writes (join, enqueue, withdraw) never reach
 * this — a defaulted scope could file work under the wrong owner's queue. */
function defaultOwnerScopes(nodes: DriveNodes, verb: string): string[] {
  const { scopes, pooled } = ownerScopeContext(nodes);
  if (scopes !== null && scopes.length === 1) return scopes;
  throw new UsageError('missing-flag', '--owner is required.', missingOwnerFix(verb, scopes, pooled));
}

/** A missing --node on the session verbs (beat, pull, leave, renew, complete,
 * release) is the first-run dead end missingOwnerFix covers for --owner: a
 * store that never held a node has no id to pass, so the fix names the join
 * that prints one — the keep-alive `--watch` join, since this fix only runs
 * on the standalone path (the pool endpoint never wires it) and a bare join's
 * session dies 30 s after its last beat; a store that knows node ids names
 * them, the same "this store knows" hint the scoped verbs print. A store
 * that knows exactly one node has no --node ambiguity to guard — the same
 * single-value rule defaultOwnerScopes applies to --owner — so when that
 * node is live the fix also names the session every session verb needs
 * next: the first refusal then hands over both flags instead of dead-ending
 * a second time on --session. A caller that already passed --session keeps
 * the id list — suggesting the flag again would earn a duplicate-flag
 * refusal. An expired sole node keeps the id list — leave's expired record
 * needs its own session number, which only the record, not a live read, can
 * prove. One snapshot read serves the id list and the liveness check, so
 * the fix never mixes two points in time, and an unreadable store still
 * returns undefined for the bare flag error. */
function missingNodeFix(nodes: DriveNodes, hasSession: boolean): string | undefined {
  let state: NodesState;
  try { state = nodes.snapshot(); } catch { return undefined; }
  const ids = [...new Set(state.nodes.map(n => n.nodeId))].sort();
  if (ids.length === 0) {
    return 'No node has joined this store yet — join this computer first: phm node join --owner <scope> --watch. Run: phm node --help';
  }
  if (ids.length === 1 && !hasSession) {
    const rec = state.nodes.find(n => n.nodeId === ids[0]);
    if (rec !== undefined && rec.expiresAt > state.observedAt) {
      return `This store's only node '${ids[0]}' is live as session ${rec.session} — pass --node ${ids[0]} --session ${rec.session}. Run: phm node --help`;
    }
  }
  return `Add --node <id>; this store knows nodes: ${ids.join(', ')}. Run: phm node --help`;
}

/** --session is the fencing number a node's join or pull printed; it stays
 * required — the store never guesses which session a caller means — but on
 * the standalone path its missing-flag fix names the session the node is
 * live under when the store can prove one, the same recovery a
 * session-expired refusal prints. That is the common first-run gap: an
 * agent that restarted or a member who retyped the command loses the number
 * join printed, and "add --session" alone cannot say which value to pass.
 * A node with no live session — expired, never joined, or left — and the
 * pool endpoint keep the generic pointer: naming a session the store cannot
 * prove would invent fencing state, and leave still needs the expired
 * record's own number rather than a rejoin. */
function missingSessionFix(nodes: DriveNodes, nodeId: string, standalone: boolean): string {
  if (standalone) {
    const live = liveSession(nodes, nodeId);
    if (live !== null) return `Node '${nodeId}' is live as session ${live} — pass --session ${live}. Run: phm node --help`;
  }
  return 'Add --session <value>. Run: phm node --help';
}

/** One spec field an enqueue retry conflicts on, both sides rendered for display. */
interface EnqueueDiff { field: 'owner' | 'requires' | 'pack' | 'secrets' | 'task'; queued: string; requested: string }

/** Canonical list form: deduped and sorted, so flag order and repeats — which
 * carry no meaning, the store's names() normalizes the same way — never read
 * as a difference. */
const specCanon = (value: string[] | undefined): string[] => [...new Set(value ?? [])].sort();
const sameSpec = (a: string[] | undefined, b: string[] | undefined): boolean =>
  JSON.stringify(specCanon(a)) === JSON.stringify(specCanon(b));

/** Display form for one spec side: names, ids and digest prefixes only —
 * never task text. `(none)` cannot collide with a real value: ids, caps and
 * secret names admit no parentheses. */
const specLabel = (value: string[] | undefined): string => {
  const sorted = specCanon(value);
  return sorted.length ? sorted.join(',') : '(none)';
};
const specScalar = (value: string | undefined): string => value ?? '(none)';
const specTaskLabel = (task: EmbeddedNodeTask | undefined): string =>
  task === undefined ? '(none)' : `embedded ${task.sha256.slice(0, 12)}`;

/** The fields where the stored job's spec differs from this enqueue request.
 * Job ids are single-use — the record is never removed, so even a completed or
 * withdrawn job keeps its id reserved — which makes a silent spec mismatch the
 * difference between "already queued as asked" and "queued differently than
 * asked". */
function enqueueDiffs(stored: QueueJobV1, requested: JobSpec): EnqueueDiff[] {
  const diffs: EnqueueDiff[] = [];
  const diff = (field: EnqueueDiff['field'], differs: boolean, queued: string, asked: string) => {
    if (differs) diffs.push({ field, queued, requested: asked });
  };
  diff('owner', stored.owner !== requested.owner, specScalar(stored.owner), specScalar(requested.owner));
  diff('requires', !sameSpec(stored.requires, requested.requires), specLabel(stored.requires), specLabel(requested.requires));
  diff('pack', stored.pack !== requested.pack, specScalar(stored.pack), specScalar(requested.pack));
  diff('secrets', !sameSpec(stored.secrets, requested.secrets), specLabel(stored.secrets), specLabel(requested.secrets));
  diff('task', stored.task?.sha256 !== requested.task?.sha256, specTaskLabel(stored.task), specTaskLabel(requested.task));
  return diffs;
}

/** The sample `beat --capacity` applies. `phm node measure` prints the bare
 * sample in text mode but wraps it in a `{command:'measure', capacity}` report
 * under --json; a caller reaching for the parseable spelling pastes that
 * envelope, so unwrap the measure report and take its sample. Every other
 * shape — including a different command's envelope — stays a refusal. */
function capacitySampleOf(value: unknown): NodeCapacitySample | null {
  if (isNodeCapacity(value)) return value;
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const report = value as Record<string, unknown>;
    const inner = report['capacity'];
    if (report['command'] === 'measure' && isNodeCapacity(inner)) return inner;
  }
  return null;
}

export function runNodeFleet(verb: string, flags: Map<string, string>, nodes: DriveNodes, probeAuth: () => NodeAuth,
  opts: { rejoinWatch?: boolean; joinAuth?: NodeAuth } = {}): Record<string, unknown> {
  /** --node is the first flag every session verb requires; on the standalone
   * path its missing-flag fix reads the store (the join that creates the
   * first node, or the ids the store already knows). The thunk runs only
   * inside need()'s throw path, so the per-beat cost stays zero. It is wired
   * only here: executeNodeFleet's pool endpoint leaves it unset — workers
   * learn node ids from the pool join reply, and endpoint refusals are masked
   * on the wire anyway. */
  const nodeFix = opts.rejoinWatch === true ? () => missingNodeFix(nodes, flags.has('--session')) : undefined;
  /** --session stays required on every session verb; only its missing-flag fix
   * reads the store, and only on the standalone path — the same wiring rule
   * nodeFix follows, so the pool endpoint's refusals keep their masked bare
   * flag error and pay no store read. */
  const sessionNumber = (nodeId: string): number => {
    if (flags.has('--session')) return num(flags, '--session');
    throw new UsageError('missing-flag', '--session is required.', missingSessionFix(nodes, nodeId, opts.rejoinWatch === true));
  };
  const session = (): { nodeId: string; session: number } => {
    const nodeId = needId(flags, '--node', nodeFix);
    return { nodeId, session: sessionNumber(nodeId) };
  };
  const stale = (nodeId: string, attempted?: number) => {
    const live = liveSession(nodes, nodeId);
    // No live session and no record: the id never joined this store or its
    // node already left. "Expired, left, or was replaced" and "Rejoin" presume
    // a membership the store cannot prove.
    const unrecorded = live === null && !nodeRecorded(nodes, nodeId);
    // A --node that differs from a recorded id only by letter case lands in
    // the same unrecorded branch — ids are case-sensitive while the default
    // id (the hostname) is not, so the realistic first-run typo would
    // otherwise be answered with a join that fragments the node's identity.
    // Name the spelling the store holds instead of teaching that join.
    const variant = unrecorded ? caseVariantId(nodes, nodeId) : null;
    return new UsageError('session-expired',
      unrecorded
        ? variant === null
          ? `Node '${nodeId}' has no live session — this store holds no record for it (it never joined here, or it left and its record was removed).`
          : `Node '${nodeId}' has no live session — this store holds no record under that spelling ('${variant}' differs only by letter case).`
        : `Node '${nodeId}' has no live session (it expired, left, or was replaced).`,
      live !== null && live !== attempted
        ? `Node '${nodeId}' is live as session ${live}: retry with --session ${live}, or run phm node leave --node ${nodeId} --session ${live} and rejoin.`
        : variant !== null
          ? caseVariantFix(nodes, variant, opts.rejoinWatch === true)
          // rejoinWatch is set only on the standalone path (cmdNodeFleet): there
          // `join --watch` both creates the session and holds it live. The SSH
          // endpoint leaves it off — pool joins release their probe session.
          : `${unrecorded ? 'Join' : 'Rejoin'} with: ${joinHint(nodes, nodeId, opts.rejoinWatch === true)}; then use the new session.`, 1);
  };
  /** A claim verb refused while its session is dead is a session failure, not
   * a lease failure: the session's death fenced the claim, so "pull again"
   * under it can never work — the node must rejoin before renew, complete or
   * release can succeed. beat and pull already answer session-expired for the
   * same condition; the claim verbs name it too. Unlike stale()'s fix — which
   * has beat/pull reuse the new session — the claim's tokens died with the
   * old one, so this fix ends at re-pull: rejoin (or name the session already
   * live) and pull the job again. A node id with no record never had a live
   * session to fence the claim, so it gets stale()'s unrecorded wording and a
   * plain join — and no "tokens died" tail, since none ever lived. */
  const claimRefusal = (claim: JobClaim, leaseLost: UsageError): UsageError => {
    if (nodes.sessionLive(claim)) return leaseLost;
    const live = liveSession(nodes, claim.nodeId);
    const unrecorded = live === null && !nodeRecorded(nodes, claim.nodeId);
    return new UsageError('session-expired',
      unrecorded
        ? `Node '${claim.nodeId}' has no live session — this store holds no record for it (it never joined here, or it left and its record was removed), so the claim is fenced.`
        : `Node '${claim.nodeId}' has no live session (it expired, left, or was replaced), so its claim is fenced.`,
      live !== null
        ? `Node '${claim.nodeId}' is live as session ${live}: the claim died with session ${claim.session} — pull the job again under session ${live}.`
        : `${unrecorded ? 'Join' : 'Rejoin'} with: ${joinHint(nodes, claim.nodeId, opts.rejoinWatch === true)}; then pull the job again${unrecorded ? '.' : ' — the claim\'s tokens died with the session.'}`, 1);
  };
  switch (verb) {
    case 'join': {
      requireOwnerFlag(flags, nodes, 'join');
      const owners = needIdList(flags, '--owner');
      const caps = optCapList(flags, '--caps');
      const nodeId = needId(flags, '--node');
      const slots = flags.has('--slots') ? boundedNum(flags, '--slots', 64, SLOTS_FIX) : undefined;
      // joinAuth is the gh-login verdict the caller already measured for its
      // reply; recording it here routes gh work from join instead of leaving
      // the node unreported until a --probe-auth beat. The SSH endpoint never
      // sets it — a pool join's auth stays self-reported on worker beats.
      const profile: NodeProfile = { owners, caps, ...(slots === undefined ? {} : { slots }),
        ...(opts.joinAuth === undefined ? {} : { auth: opts.joinAuth }) };
      // Read before join runs: on success this is the expired profile being
      // replaced (or nothing); on a live-record refusal it is the live
      // profile the printed rejoin must preserve. Advisory like
      // liveSession's — a racing join can leave it one profile stale.
      const prior = nodes.nodeProfile(nodeId);
      const joined = nodes.join(nodeId, profile);
      if (!joined) {
        const live = liveSession(nodes, nodeId);
        // The recovery is leave-then-rejoin, and the rejoin keeps this node's
        // whole advertisement: its live owners, caps and slot bound unioned
        // with the ones this join asked for — the same merge a successful
        // re-join's dropped.restore applies, so the printed command can never
        // silently drop a scope, cap or bound the node already served.
        // joinHintCommand strips the version-report caps join re-derives and
        // adds --watch only where the caller's registry holds sessions live.
        let rejoin: string | undefined;
        if (live !== null && prior !== null) {
          const bound = slots ?? prior.slots;
          rejoin = joinHintCommand(nodeId, {
            owners: [...new Set([...prior.owners, ...owners])].sort(),
            caps: [...new Set([...(prior.caps ?? []), ...caps])].sort(),
            ...(bound === undefined ? {} : { slots: bound }),
          }, { watch: opts.rejoinWatch === true });
        }
        throw new UsageError('node-live', 'A live node already uses that ID.',
          live === null ? 'Pick another --node, wait for its lease to expire, or run phm node leave from that node.'
            : `It is live as session ${live}: keep it with --session ${live} on beat, pull and leave, or ${rejoin === undefined
              ? `run phm node leave --node ${nodeId} --session ${live} to replace it`
              : `leave and rejoin — phm node leave --node ${nodeId} --session ${live}; then rejoin with: ${rejoin}`}.`, 1);
      }
      const dropped = joinDrops(prior, profile);
      // The restore command keeps the new profile and adds back what it
      // dropped, so running it can never lose this join's own additions —
      // the same rule org join's open-lane note follows. --watch follows the
      // caller's registry: standalone joins hold the session, pool joins do not.
      let restore: string | undefined;
      if (dropped !== undefined) {
        const bound = slots ?? dropped.slots;
        restore = joinHintCommand(nodeId, {
          owners: [...new Set([...owners, ...(dropped.owners ?? [])])].sort(),
          caps: [...new Set([...caps, ...(dropped.caps ?? [])])].sort(),
          ...(bound === undefined ? {} : { slots: bound }),
        }, { watch: opts.rejoinWatch === true });
      }
      const advertisedCaps = [...new Set(caps)].sort();
      // `fenced` is the complement routedJobs cannot carry: the scoped
      // routable jobs this fresh advertisement cannot take, in the same
      // { jobs, caps, auth, declined, capsNeeded } shape an empty pull, a
      // beat and status report. Without it a join into a scope already
      // holding work the caps do not cover reads exactly like an empty
      // queue — the first command a new node runs never says work is
      // waiting on a lane it lacks. Standalone only, like beat's open/
      // fenced read: a pool witness's jobs claim through the pool worker,
      // not `phm node pull`. Best-effort — the join already landed, so a
      // failed snapshot keeps the bare answer rather than fail the enroll.
      let fenced: { jobs: number; caps: number; auth: number; declined: number; capsNeeded?: string[]; capsLanePlan?: string[]; capsVersion?: string[] } | undefined;
      try {
        const state = nodes.snapshot();
        if (state.pool === undefined) {
          const rec = state.nodes.find(n => n.nodeId === joined.nodeId && n.session === joined.session);
          if (rec !== undefined) {
            const f = fencedJobsForNode(state, rec);
            if (f.jobs > 0) fenced = { jobs: f.jobs, caps: f.caps, auth: f.auth, declined: f.declined,
              ...(f.capsNeeded.length ? { capsNeeded: f.capsNeeded } : {}),
              ...(f.capsLanePlan !== undefined && f.capsLanePlan.length ? { capsLanePlan: f.capsLanePlan } : {}),
              ...(f.capsVersion !== undefined && f.capsVersion.length ? { capsVersion: f.capsVersion } : {}) };
          }
        }
      } catch { /* the join already landed; the fence read is an annotation */ }
      return { nodeId: joined.nodeId, session: joined.session, owners: [...new Set(owners)].sort(), caps: advertisedCaps,
        // `lanes` is the same work-lane projection `phm node status` reports:
        // every advertised cap but the join-managed `phm-<version>` build
        // stamp, which is observation metadata no job can require. `lanes: []`
        // is the honest "this node cannot take lane work yet" signal a --json
        // consumer would otherwise have to re-derive by knowing the
        // version-cap convention — a bare join on a machine with no sign-ins
        // and no local lanes lands exactly there.
        lanes: advertisedCaps.filter(c => !isVersionCap(c)),
        ...(slots === undefined ? {} : { slots }),
        ...(dropped === undefined ? {} : { dropped: { ...dropped, restore } }),
        ...(fenced === undefined ? {} : { fenced }) };
    }
    case 'beat': {
      let hostStats: unknown;
      if (flags.has('--host-stats')) {
        try { const raw = flags.get('--host-stats')!; hostStats = raw.length <= 128 * 1024 ? JSON.parse(raw) : null; } catch { hostStats = null; }
        if (!isHostStats(hostStats)) throw new UsageError('bad-host-stats', 'Host stats must be a numeric host observation.', 'Use the node worker to collect host stats.');
      }
      // --capacity is the documented `$(phm node measure)` paste. An empty
      // value is that paste with a producer that printed nothing — measure
      // exits 1 without output on a hold the sample cannot express — so it
      // carries no sample and the beat proceeds without one, the same
      // empty-means-absent contract the optional list flags follow. Any other
      // bad value is a usage error naming the flag — never the masked store
      // failure a bare JSON.parse or shape Error would surface as downstream.
      let capacity: NodeCapacitySample | undefined;
      const capacityRaw = flags.get('--capacity');
      if (capacityRaw !== undefined && capacityRaw !== '') {
        let parsed: unknown;
        try { parsed = JSON.parse(capacityRaw); }
        catch {
          throw new UsageError('bad-capacity', '--capacity must be one JSON object.',
            'Run: phm node measure, then pass its output unchanged: --capacity "$(phm node measure)". If measure exits 1, omit --capacity. For an explicitly held beat, pass --slots 0.');
        }
        const sample = capacitySampleOf(parsed);
        if (sample === null) {
          throw new UsageError('bad-capacity', '--capacity is not a valid node capacity sample.',
            'Pass the object `phm node measure` prints, unchanged: --capacity "$(phm node measure)". If measure exits 1, omit --capacity. For an explicitly held beat, pass --slots 0.');
        }
        capacity = sample;
      }
      const auth = flags.has('--probe-auth') ? probeAuth() : flags.get('--auth');
      if (auth !== undefined && !['ok', 'missing', 'unknown'].includes(auth)) {
        throw new UsageError('bad-auth', '--auth must be ok, missing or unknown.', 'Use --probe-auth to check this machine\'s own gh login.');
      }
      const usage = flags.has('--usage') ? boundedNum(flags, '--usage', 1000, USAGE_FIX) : undefined;
      const s = session();
      const beat = nodes.heartbeat(s, { ...(capacity === undefined ? {} : { capacity }), ...(isHostStats(hostStats) ? { hostStats } : {}), ...(flags.has('--slots') ? { slots: boundedNum(flags, '--slots', 64, SLOTS_FIX) } : {}), ...(usage === undefined ? {} : { usage }), ...(auth === undefined ? {} : { auth: auth as NodeAuth }) });
      if (!beat) throw stale(s.nodeId, s.session);
      // expiresAt is the session's new deadline (epoch ms, same convention as
      // renew/complete): a beater outside `beat --watch` learns when its next
      // beat must land instead of discovering the lapse on the next pull. The
      // reply also carries the node's admission state the heartbeat just
      // applied — advertised slots and the measured capacity hold — so a
      // keep-alive pass can say the node is held instead of only that it is
      // alive. Both are absent when never reported: unknown stays unknown.
      // `open` is the keep-alive's other half: the same count an empty pull
      // reports — routable jobs in this node's owner scopes with no cap, auth
      // or decline fence — so a `beat --watch` pass tells a waiting node there
      // is work to pull without a separate plan or a speculative pull. It is
      // read-only and claims nothing. `fenced` is its complement: the scoped
      // routable jobs this session's caps, auth or decline fences exclude, in
      // the same `{ jobs, caps, auth, declined, capsNeeded }` shape an empty
      // pull reports (capsNeeded omitted while empty, matching pull) — so a
      // keep-alive pass reads a fenced queue apart from an empty one instead
      // of waiting on work a --caps rejoin or a gh login would unblock.
      // Standalone registries only: a pool witness's jobs claim through the
      // pool worker, not `phm node pull`, so a pooled beat carries neither
      // count. Best-effort like leave's fenced read — a failed snapshot keeps
      // the bare beat answer rather than fail a heartbeat that already landed,
      // and each field stays off the reply while zero, the same
      // only-when-it-says-something rule the admission fields follow.
      let open: number | undefined;
      let fenced: { jobs: number; caps: number; auth: number; declined: number; capsNeeded?: string[]; capsLanePlan?: string[]; capsVersion?: string[] } | undefined;
      try {
        const state = nodes.snapshot();
        if (state.pool === undefined) {
          const rec = state.nodes.find(n => n.nodeId === s.nodeId && n.session === s.session);
          if (rec !== undefined) {
            const count = openJobsForNode(state, rec);
            if (count > 0) open = count;
            const f = fencedJobsForNode(state, rec);
            if (f.jobs > 0) fenced = { jobs: f.jobs, caps: f.caps, auth: f.auth, declined: f.declined,
              ...(f.capsNeeded.length ? { capsNeeded: f.capsNeeded } : {}),
              ...(f.capsLanePlan !== undefined && f.capsLanePlan.length ? { capsLanePlan: f.capsLanePlan } : {}),
              ...(f.capsVersion !== undefined && f.capsVersion.length ? { capsVersion: f.capsVersion } : {}) };
          }
        }
      } catch { /* the beat already landed; the work count is an annotation */ }
      return { nodeId: s.nodeId, session: s.session, leader: beat.leader?.nodeId === s.nodeId, expiresAt: beat.expiresAt,
        ...(beat.slots === undefined ? {} : { slots: beat.slots }),
        ...(beat.held === undefined ? {} : { held: beat.held }),
        ...(open === undefined ? {} : { open }),
        ...(fenced === undefined ? {} : { fenced }),
        ...(auth === undefined ? {} : { auth }) };
    }
    case 'enqueue': {
      const jobId = needJobId(flags);
      requireOwnerFlag(flags, nodes, 'enqueue');
      const owner = needId(flags, '--owner');
      const requires = optCapList(flags, '--requires', '--secrets');
      const pack = optId(flags, '--pack');
      const secrets = optSecretList(flags, '--secrets');
      let task;
      if (flags.has('--task-part') || flags.has('--task-sha256')) {
        // The half-given pair is the first embedded-task dead end: name the
        // store-free digest helper in the fix, the same pointer the malformed
        // and mismatched digest refusals below already carry, so a contributor
        // never has to discover `phm node task-digest` on their own.
        const text = need(flags, '--task-part', () => 'Add --task-part <text> — the embedded task text; repeat the flag for long text and pass the same parts to phm node task-digest. Run: phm node --help');
        const digest = need(flags, '--task-sha256', () => 'Add --task-sha256 sha256:<hex> — phm node task-digest --task-part <text> prints the digest of the exact joined text. Run: phm node --help');
        if (!/^sha256:[0-9a-f]{64}$/.test(digest)) {
          throw new UsageError('bad-task-sha256', 'Invalid embedded node task: --task-sha256 must be sha256: followed by 64 lowercase hex characters.',
            'Digest the exact --task-part text — phm node task-digest --task-part <text> prints the value on every platform, or any sha256 tool (sha256sum, shasum -a 256, Get-FileHash) gives the same hex. Run: phm node --help');
        }
        const sha256 = digest.slice(7);
        if (createHash('sha256').update(text, 'utf8').digest('hex') !== sha256) {
          throw new UsageError('bad-task-sha256', 'Invalid embedded node task: --task-sha256 does not match the --task-part text.',
            'Recompute the digest over the exact text being sent — phm node task-digest --task-part <text> prints it — the store refuses a mismatch. Run: phm node --help');
        }
        task = { text, sha256 };
        if (!validNodeTask(task)) {
          throw new UsageError('bad-task', 'Invalid embedded node task: the text must be non-empty UTF-8 of at most 16 KiB and carry no secret-shaped strings.',
            'Pass plain task text within those limits. Run: phm node --help');
        }
        if (pack !== 'codex-file') {
          throw new UsageError('bad-pack', 'Invalid embedded node task: an embedded task requires --pack codex-file.',
            'Add --pack codex-file, or drop the embedded task (--task-part/--task-sha256 or --task-file). Run: phm node --help');
        }
      }
      // The pair is required both ways: codex-file's only input is the embedded
      // task text — the runner refuses an empty one — so a taskless codex-file
      // job could be claimed but never run. Refuse it here instead of letting a
      // node discover the dead job after pull.
      if (pack === 'codex-file' && task === undefined) {
        throw new UsageError('bad-pack', 'Invalid embedded node task: --pack codex-file requires the embedded task text (--task-file, or --task-part with --task-sha256).',
          'Add --task-file <path> (or - for stdin) for the whole text, or --task-part <text> with --task-sha256 sha256:<hex> (phm node task-digest prints the digest), or drop --pack. Run: phm node --help');
      }
      const spec: JobSpec = { owner, requires,
        ...(pack === undefined ? {} : { pack }), secrets, ...(task ? { task } : {}) };
      const added = nodes.enqueue(jobId, spec);
      if (added) return { jobId, enqueued: true };
      // The id is taken for good — job records are never removed, so a
      // withdrawn or completed job keeps its id reserved too. Name the stored
      // job's state and which spec fields differ, so a retry with corrected
      // flags is not silently swallowed by the first enqueue's spec. A job
      // absent from the snapshot cannot happen (the id was just refused), but
      // the bare answer stays the honest fallback if the store raced.
      const stored = nodes.snapshot().jobs.find(j => j.id === jobId);
      if (stored === undefined) return { jobId, enqueued: false };
      return { jobId, enqueued: false, existing: {
        state: stored.state, owner: stored.owner ?? null,
        ...(stored.producerWithdrawn === true ? { producerWithdrawn: true as const } : {}),
        differs: enqueueDiffs(stored, spec),
      } };
    }
    case 'plan': return { routes: routesWithJoinWatch(nodes.plan(optIdList(flags, '--owner')), opts.rejoinWatch === true) };
    case 'pull': {
      const s = session();
      const pulled = nodes.pull(s);
      if (!pulled) {
        // A dead session and an empty route both answer null; only a live
        // session may hear "no job" — a stale one must rejoin first. One
        // snapshot proves liveness and names this node's own admission hold
        // (advertised slots, measured capacity hold), so an empty pull can say
        // "held" instead of leaving the operator to guess between an empty
        // queue and held capacity. Same single read sessionLive already cost.
        const state = nodes.snapshot();
        const rec = state.nodes.find(n => n.nodeId === s.nodeId && n.session === s.session);
        if (rec === undefined || rec.expiresAt <= state.observedAt) throw stale(s.nodeId, s.session);
        // A live session is not the same as a node the router will feed: claim
        // renewals re-arm expiresAt but never heartbeatAt, so a node kept alive
        // only by `renew --watch` stays session-live while its heartbeat
        // evidence ages past NODE_OFFLINE_MS — planRoutes then offers it
        // nothing, and "open" jobs below would read as routed elsewhere when
        // the real cause is this node's own stale heartbeat. Name it, with the
        // node and session a beat needs, instead of letting the counts imply
        // an eligible node that simply lost the draw.
        const heartbeatStale = !nodeCanAcceptWork(rec, state.observedAt);
        // An empty pull has three honest readings: nothing open to this
        // session's scopes, open work this session cannot run (a cap, auth or
        // decline fence — never `open`), or open work that fit but routed to
        // other nodes or waits on a free slot. `open` counts the last group
        // from the same snapshot, so "no job" never masquerades as an empty
        // queue while work this node could do sits elsewhere. The fenced
        // group gets its own count: `fenced` names how many in-scope routable
        // jobs this node's fences exclude, split by fence kind, with the
        // union of required caps those jobs name that a --caps rejoin could
        // advertise — so "no job" never reads as an empty queue while work
        // waits on a lane this node does not have. A required phm-<version>
        // build marker counts under caps but is never listed: no --caps
        // choice serves it (self-update does), the same rule
        // versionCapNote applies to route fixes. A required local-model cap
        // is never listed either: the join's lane plan owns it — --caps
        // omlx-* would pin a tier the plan re-derives (joinHintCommand's rule).
        // Both counts come from the same helpers join, beat and status read,
        // so every surface reports one fence split.
        const open = openJobsForNode(state, rec);
        const f = fencedJobsForNode(state, rec);
        const fenced = f.jobs === 0 ? undefined : { jobs: f.jobs, caps: f.caps, auth: f.auth,
          declined: f.declined,
          ...(f.capsNeeded.length ? { capsNeeded: f.capsNeeded } : {}),
          ...(f.capsLanePlan !== undefined && f.capsLanePlan.length ? { capsLanePlan: f.capsLanePlan } : {}),
          ...(f.capsVersion !== undefined && f.capsVersion.length ? { capsVersion: f.capsVersion } : {}) };
        // Claims this session still holds are none of the above: the jobs are
        // running under this node and session, so they are not routable and
        // never counted in `open` — yet "no job" would read as an idle node
        // while it is busy. Report each held claim's id and lease expiry so an
        // operator (or agent) that lost the pull output can tell "queue empty"
        // from "finish what you hold". "Held" is the actionable-claim test
        // every other held surface applies: a claim whose leader epoch was
        // fenced is dead work — renew, complete and release all refuse it and
        // it frees this node's slot at once — so it must not read as something
        // this session can finish even while its own lease has not expired.
        // The fencing tokens are never re-issued: they were delivered once at
        // pull, and an expired claim simply becomes routable again.
        const heldClaims = state.jobs
          .filter(j => actionableClaim(state, j, state.observedAt) &&
            j.claim!.nodeId === s.nodeId && j.claim!.session === s.session)
          .map(j => ({ jobId: j.id, expiresAt: j.claim!.expiresAt }))
          .sort((a, b) => a.jobId < b.jobId ? -1 : a.jobId > b.jobId ? 1 : 0);
        const held = state.pool
          ? nodeCapacityView(state, state.observedAt).find(host => host.nodeIds.includes(rec.nodeId))?.held
          : rec.capacity?.held;
        return { pulled: false,
          // nodeId/session ride only with heartbeatStale: they are what a beat
          // needs to bring this node back, and every other empty pull already
          // knows them from its own arguments. caps ride with them so the
          // reply's beat fix can carry --probe-auth for a gh-advertising node —
          // the same flag join's `next` keep-alive and status/list's
          // staleBeats add, without which the restoring beat refreshes the
          // heartbeat but leaves gh jobs fenced on a stale auth verdict.
          ...(heartbeatStale ? { nodeId: s.nodeId, session: s.session, heartbeatStale: true as const,
            ...(rec.caps !== undefined && rec.caps.length > 0 ? { caps: rec.caps } : {}) } : {}),
          ...(rec.slots === undefined ? {} : { slots: rec.slots }),
          ...(held ? { held } : {}),
          ...(open > 0 ? { open } : {}),
          ...(fenced === undefined ? {} : { fenced }),
          ...(heldClaims.length ? { heldClaims } : {}) };
      }
      const { claim, job } = pulled;
      return { pulled: true, job, claim: { jobId: claim.jobId, nodeId: claim.nodeId, session: claim.session,
        token: claim.token, leaderToken: claim.leaderToken, expiresAt: claim.expiresAt } };
    }
    case 'renew': {
      const request = claimOf(flags, nodeFix, sessionNumber);
      const claim = nodes.renewClaim(request);
      if (!claim) throw claimRefusal(request, new UsageError('lease-lost',
        'The lease is gone: it expired, was reassigned, or the leader changed. Stop work on this job.',
        'Do not run effects for it. Pull again; a newer token fences this one.', 1));
      return { jobId: claim.jobId, expiresAt: claim.expiresAt };
    }
    case 'complete': {
      const request = claimOf(flags, nodeFix, sessionNumber);
      const result = flags.get('--result') ?? '';
      // --result is the one free-text flag with a store bound; over it the
      // store's plain 'Invalid drive job result' would surface with the
      // wrong fix (ids/caps/secrets) and exit 1. Refuse as usage first, the
      // same rule every other bounded flag follows.
      if (Buffer.byteLength(result) > NODE_JOB_RESULT_LIMIT) {
        throw new UsageError('bad-result', `--result is limited to ${NODE_JOB_RESULT_LIMIT} bytes (64 KiB).`,
          'Shorten the result text, or pass a reference to where the full output is stored. Run: phm node --help');
      }
      const done = nodes.complete(request, result);
      if (!done) throw claimRefusal(request, new UsageError('lease-lost',
        'Completion refused: the lease is gone or the job is already complete.',
        'Discard this run\'s result. Another node holds a newer token or the job finished.', 1));
      return { jobId: need(flags, '--job'), completed: true };
    }
    case 'release': {
      const request = claimOf(flags, nodeFix, sessionNumber);
      if (!nodes.release(request, flags.has('--decline'))) throw claimRefusal(request, new UsageError('lease-lost',
        'Release refused: the lease is gone or the job is already complete.',
        'Nothing to hand back. Another node holds a newer token or the job finished.', 1));
      return { jobId: need(flags, '--job'), released: true, declined: flags.has('--decline') };
    }
    case 'withdraw': {
      const jobId = needId(flags, '--job');
      requireOwnerFlag(flags, nodes, 'withdraw');
      const owner = needId(flags, '--owner');
      const outcome = nodes.withdraw(jobId, owner);
      // absent under an owner the store does not know is the typo case the
      // scoped read verbs already correct for — name the scopes it does.
      if (outcome.state === 'absent') {
        const knownScopes = absentScopeHints(nodes, owner);
        if (knownScopes !== undefined) return { jobId, ...outcome, knownScopes };
      }
      return { jobId, ...outcome };
    }
    case 'result': {
      // Read-only: the owner reads back what a completed job answered, or the
      // live state while it is still pending or running. Never a fence.
      const jobId = needId(flags, '--job');
      const owner = flags.has('--owner') ? needId(flags, '--owner') : defaultOwnerScopes(nodes, 'result')[0]!;
      const outcome = nodes.jobOutcome(jobId, owner);
      // A pending job — or a running one whose claim lapsed — is still
      // routable, so the plan already knows whether a live node can take it.
      // An unrouted one carries the same fix status and plan print; naming it
      // here answers "why is this stuck" without a second command. A routed
      // job keeps the bare state — its node will pull it — and a completed
      // or absent job is never in the plan. The standalone path's --watch
      // rule applies to the fix's join command exactly as plan/status apply
      // it; the pool path leaves rejoinWatch unset like every other verb.
      if (outcome.state === 'pending' || outcome.state === 'running') {
        const route = nodes.plan(owner).find(a => a.jobId === jobId);
        if (route !== undefined && route.nodeId === null && route.fix !== undefined) {
          return { jobId, ...outcome,
            fix: opts.rejoinWatch === true ? routeFixWithJoinWatch(route.fix) : route.fix };
        }
      }
      // absent under an owner the store does not know is the typo case the
      // scoped read verbs already correct for — name the scopes it does.
      if (outcome.state === 'absent') {
        const knownScopes = absentScopeHints(nodes, owner);
        if (knownScopes !== undefined) return { jobId, ...outcome, knownScopes };
      }
      return { jobId, ...outcome };
    }
    case 'list':
    case 'status': {
      const owners = flags.has('--owner') ? needIdList(flags, '--owner') : defaultOwnerScopes(nodes, verb);
      const view = nodes.view(owners);
      const watch = opts.rejoinWatch === true;
      return { ...view,
        // jobs[].route.fix inlines the same unrouted fix routes[] reports, so
        // the standalone keep-alive rewrite must reach it too — the contract
        // pins the two spellings identical, and a pasted per-job join without
        // --watch names a session that dies 30 s after its last beat.
        jobs: watch ? view.jobs.map(j => j.route === undefined || j.route.fix === undefined ? j
          : { ...j, route: { ...j.route, fix: routeFixWithJoinWatch(j.route.fix) } }) : view.jobs,
        routes: routesWithJoinWatch(view.routes, watch) };
    }
    default: {
      const s = session();
      // The fenced read must see the registry an instant before the
      // departure: on post-leave state actionableClaim fails every claim (the
      // departing record is gone), and when the departed node was the leader
      // its epoch is gone too — a post-hoc check cannot tell a claim that
      // leader just issued from one an older epoch already fenced. Claims
      // already dead — fenced by a leader change or held under a session
      // that had already lapsed — were not stranded by this leave, so they
      // stay out of the list, the same dead-work rule pull's heldClaims
      // applies. A failed read keeps the bare left:true answer.
      let before: NodesState | undefined;
      try { before = nodes.snapshot(); } catch { /* the leave still proceeds; the annotation is best-effort */ }
      // The departing record's advertised profile, read before leave removes
      // it: the reply names it with the re-join that restores it, since a
      // later join can no longer diff against a record that is gone
      // (joinDrops needs a prior). Standalone path only — rejoinWatch is the
      // marker every other hint here follows, and a pool leave's restore is
      // not `phm node join`, which never reaches the pool registry. A failed
      // read keeps the bare left:true answer, the same best-effort rule the
      // fenced read follows.
      let departedPrior: NodeProfile | null = null;
      if (opts.rejoinWatch === true) {
        try { departedPrior = nodes.nodeProfile(s.nodeId); } catch { /* best-effort like the fenced read */ }
      }
      const left = nodes.leave(s);
      if (left) {
        // The departure fences every claim this session still holds: those
        // jobs stay 'running' until each lease expires but no node can act on
        // them, so the reply names them rather than silently stranding work —
        // the same fencing a rejoin applies, reported instead of implied.
        let fenced: { jobId: string; expiresAt: number }[] | undefined;
        if (before !== undefined) {
          const held = before.jobs.flatMap(j => {
            const claim = j.claim;
            return claim !== undefined && actionableClaim(before, j, before.observedAt) &&
              claim.nodeId === s.nodeId && claim.session === s.session
              ? [{ jobId: j.id, expiresAt: claim.expiresAt }] : [];
          }).sort((a, b) => (a.jobId < b.jobId ? -1 : a.jobId > b.jobId ? 1 : 0));
          if (held.length > 0) fenced = held;
        }
        return { nodeId: s.nodeId, left, ...(fenced === undefined ? {} : { fenced }),
          ...(departedPrior === null ? {} : { departed: departedProfile(s.nodeId, departedPrior, true) }) };
      }
      // A refused leave is silent today: name the live session so the operator
      // can retry with it or replace the node, instead of a bare `left:false`.
      const live = liveSession(nodes, s.nodeId);
      if (live !== null && live !== s.session) {
        return { nodeId: s.nodeId, left, liveSession: live,
          next: `phm node leave --node ${s.nodeId} --session ${live}` };
      }
      // No live session: when the store still holds the node's expired record,
      // name the session that would leave — leave matches the record without
      // a liveness check — instead of a bare false that reads like "nothing
      // to say". A node with no record at all (never joined or already left)
      // marks the reply noRecord — the same distinction stale() and
      // claimRefusal() draw through nodeRecorded — so a --json caller can tell
      // a typo'd id from a store it cannot see; a failed read keeps the bare
      // answer rather than claiming a history the store cannot prove.
      const expired = live === null ? expiredSession(nodes, s.nodeId) : null;
      const noRecord = expired === null && !nodeRecorded(nodes, s.nodeId);
      return { nodeId: s.nodeId, left,
        ...(expired === null ? {} : { expiredSession: expired,
          next: `phm node leave --node ${s.nodeId} --session ${expired}` }),
        ...(noRecord ? { noRecord: true } : {}) };
    }
  }
}

/** Shared by the SSH endpoint, retaining the existing strict parser and scoped views. */
export function executeNodeFleet(verb: string, args: string[], nodes: DriveNodes): Record<string, unknown> {
  if (!Object.hasOwn(FLAGS, verb)) throw new Error('Invalid drive node operation');
  return runNodeFleet(verb, parseNodeFleetFlags(verb, args), nodes, () => 'unknown');
}
