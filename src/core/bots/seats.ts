import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { lstat, mkdir, open, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { BOT_ID_PATTERN } from '../agents/bot-templates.js';
import { claimKeyRepoMatch, claimKeysOverlap, parseClaimKey, participantSchema, providerSchema, type Participant } from '../agents/bus-v2-schema.js';
import { readAgentRegistry, resolveAgent, type AgentIdentityKeyFor } from '../agents/bus-identity.js';
import { coordinationRoot, coordinationRowBlocks, listCoordination, releaseCoordinationBySource, type CoordinationView } from '../agents/claim-store.js';
import { busWorkFeedJobIdsBlockedByKey, readBusWorkFeed, type BusWorkFeedJob } from '../agents/bus-work-feed-read.js';
import { sendDirectMessage } from '../agents/bus-unified.js';
import { localWriteGate } from '../agents/send-gate.js';
import { assertMetadata } from '../connectors/profile.js';
import { budgetEntryQuota } from '../fabric/lane-usage-self.js';
import { DriveNodes, LocalNodesStore, type NodesStore } from '../drive/nodes/index.js';
import type { QueueJobV1 } from '../drive/nodes/queue-v1.js';
import { ashlrHome } from '../cloud/store.js';
import { canonicalPath, privateDirectory } from '../universe/artifacts.js';
import { LEADERS_ADDRESS } from '../fleet/bus-leader-inbox.js';
import { appendBusInbox } from '../fleet/bus-inbox.js';
import { releaseBusWorkClaimForOwner } from '../fleet/bus-work-claims.js';
import { CHANNEL_BUS_TTL_MS } from '../fleet/channel-bus-publish.js';
import { acquireLocalStoreLock, releaseLocalStoreLock } from '../fleet/local-store-lock.js';
import { scrubSecrets } from '../util/scrub.js';
import { fsyncDirectory } from '../util/durability.js';
import { fixedOwnerConfigDir, fixedOwnerRunsDir, loadOwnerThreadSettings } from '../comms/owner-channel.js';
import { liveOwnerTransports } from '../comms/owner-live-transport.js';
import { postOwnerNotice, type OwnerThreadOptions } from '../comms/owner-thread.js';
import { releaseClaimByEventId } from '../teams/state.js';
import { createDevinBotAdapter, devinQuota } from './devin-bot-adapter.js';
import { envRunsDir } from '../fleet/dispatch-events-path.js';

export type QuotaEvidence = { status: 'measured' | 'exhausted'; usedPct: number; resetAt: string | null; asOf: string; source: string }
  | { status: 'unknown'; reason: string; asOf: string | null };
export interface SeatAdapter {
  kind: string;
  message(text: string): Promise<Record<string, unknown>>;
  status(): Promise<Record<string, unknown>>;
  usage(): Promise<QuotaEvidence>;
}
const seatSchema = z.object({
  id: z.string().regex(BOT_ID_PATTERN), kind: z.enum(['devin-bot', 'grok-bot', 'openai-bot', 'local', 'other']),
  displayName: participantSchema.shape.displayName, capabilities: participantSchema.shape.capabilities,
  participantId: participantSchema.shape.wake.shape.target, provider: providerSchema.optional(),
  quota: z.discriminatedUnion('source', [z.object({ source: z.literal('devin-acu') }).strict(),
    z.object({ source: z.literal('lane-budget'), lane: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/) }).strict(),
    z.object({ source: z.literal('none') }).strict()]),
  nodeId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,199}$/).optional(),
  secretHandle: z.string().regex(/^phm_[a-z][a-z0-9_]{0,63}$/).optional(),
}).strict().refine(s => s.kind !== 'other' || s.provider !== undefined);
export type BotSeat = z.infer<typeof seatSchema>;
export interface SeatState { state: 'active' | 'draining' | 'idle'; since: string; exhaustedReset: string | null }
export function transitionSeatState(prev: SeatState, state: SeatState['state'], now: string): SeatState {
  if (({ active: 'draining', draining: 'idle', idle: 'active' } as const)[prev.state] !== state) throw new Error('Invalid seat transition.');
  return { ...prev, state, since: now };
}
export function nextSeatState(prev: SeatState, input: { quota: QuotaEvidence; openWork: number; now: string }): SeatState {
  const { quota, openWork, now } = input;
  if (quota.status === 'unknown') return prev;
  if (prev.state === 'active' && quota.status === 'exhausted') return { ...transitionSeatState(prev, 'draining', now), exhaustedReset: quota.resetAt };
  if (prev.state === 'draining' && openWork === 0) return transitionSeatState(prev, 'idle', now);
  if (prev.state === 'idle' && quota.status === 'measured' && quota.usedPct < 100 && Date.parse(quota.asOf) > Date.parse(prev.since)
    && (prev.exhaustedReset === null || Date.parse(now) >= Date.parse(prev.exhaustedReset))) return transitionSeatState(prev, 'active', now);
  return prev;
}
export interface SeatHandoff {
  schema: 'phantom-bot-handoff.v1'; handoffId: string; seatId: string; work: { kind: 'node-job' | 'bus-claim'; ref: string };
  done: string; left: string; branch: string | null; pr: string | null; createdAt: string;
}
export interface SeatOptions {
  home?: string; runs?: string; now?: () => number; nodesStore?: NodesStore;
  /** Fleet root the coordination table and identity registry read; default
   * `<home>/.ashlr/fleet` when `home` is set, else the shared coordination
   * root (`<ashlrHome>/fleet`). Set it when the caller's bus/claim stores
   * live under a different fleet root so seat work joins the same table. */
  fleetRoot?: string;
  readQuota?: (seat: BotSeat) => Promise<QuotaEvidence>;
  ownerOptions?: OwnerThreadOptions;
  ownerNotice?: (input: { text: string; idempotencyKey: string }) => Promise<unknown>;
  busPost?: (input: { from: string; text: string; id: string; thread?: string }) => Promise<unknown>;
  releaseNode?: (claim: NonNullable<QueueJobV1['claim']>) => boolean;
}
const root = (o: SeatOptions) => join(o.home ?? homedir(), '.phantom', 'bots');
const runs = (o: SeatOptions) => o.runs ?? (o.home ? join(o.home, '.ashlr-runs') : envRunsDir());
const fleet = (o: SeatOptions) => o.fleetRoot ?? (o.home ? join(o.home, '.ashlr', 'fleet') : coordinationRoot());
function ownerOptions(o: SeatOptions): OwnerThreadOptions {
  if (o.ownerOptions) return o.ownerOptions;
  const settings = loadOwnerThreadSettings(o.home ? join(o.home, '.ashlr') : fixedOwnerConfigDir());
  const runsDir = o.runs ?? (o.home ? runs(o) : fixedOwnerRunsDir());
  return { runsDir, settings, transports: liveOwnerTransports(settings, runsDir), busRoot: fleet(o) };
}
export const SEAT_FILE_MAX_BYTES = 4 * 1024 * 1024;
async function safe(o: SeatOptions, file: string) {
  for (const path of [join(o.home ?? homedir(), '.phantom'), root(o)]) {
    try { if (!(await lstat(path)).isDirectory()) throw new Error('Unsafe bot directory.'); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  }
  const path = join(root(o), file);
  try { const stat = await lstat(path); if (!stat.isFile() || stat.size > SEAT_FILE_MAX_BYTES) throw new Error('Unsafe seat file.'); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  return path;
}
async function read(o: SeatOptions, file: string): Promise<string | null> {
  const path = await safe(o, file);
  try { return await readFile(path, 'utf8'); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw e; }
}
const seatRosterFileSchema = z.object({ schema: z.literal('phantom-bot-seats.v1'), seats: z.array(seatSchema) }).strict();
/** Parse and validate seats.json text — shared by the async roster read and
 * the synchronous store probe so the two can never disagree on what counts
 * as a valid roster. Throws exactly where roster() threw. */
function parseSeatRoster(text: string): BotSeat[] {
  assertMetadata(text);
  const result = seatRosterFileSchema.safeParse(JSON.parse(text));
  if (!result.success) throw new Error('Invalid seat configuration.');
  const seats = result.data.seats;
  if (new Set(seats.map(s => s.id)).size !== seats.length || new Set(seats.map(s => s.participantId)).size !== seats.length) throw new Error('Duplicate seat identity.');
  return seats;
}
async function roster(o: SeatOptions) {
  const text = await read(o, 'seats.json');
  if (text === null) return [];
  return parseSeatRoster(text);
}
const provider = (s: BotSeat): Participant['provider'] => s.kind === 'other' ? s.provider! : ({ 'devin-bot': 'devin', 'grok-bot': 'grokbot', 'openai-bot': 'openai-dot', local: 'local' } as const)[s.kind];
function participant(seat: BotSeat, state: SeatState): Participant {
  return participantSchema.parse({ participantId: seat.participantId, provider: provider(seat), displayName: seat.displayName,
    capabilities: seat.capabilities, status: state.state === 'active' ? 'active' : 'idle', wake: { kind: 'poll', target: seat.participantId } });
}
async function quota(s: BotSeat, o: SeatOptions): Promise<QuotaEvidence> {
  if (o.readQuota) return o.readQuota(s);
  if (s.quota.source === 'devin-acu') return devinQuota();
  if (s.quota.source === 'lane-budget') {
    let entries: Record<string, Record<string, unknown>> = {};
    try { entries = JSON.parse(await readFile(join(runs(o), 'queue', 'budget-overrides.json'), 'utf8')); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return { status: 'unknown', reason: 'stale-or-missing', asOf: null }; }
    const entry = entries[s.quota.lane], evidence = budgetEntryQuota(entry, (o.now ?? Date.now)());
    if (!evidence.value) return { status: 'unknown', reason: 'stale-or-missing', asOf: evidence.asOf };
    const usedPct = evidence.value.usedPercent;
    return { status: usedPct >= 100 ? 'exhausted' : 'measured', usedPct, asOf: evidence.asOf!, resetAt: typeof entry?.['reset_at'] === 'string' ? entry['reset_at'] : null, source: 'lane-budget' };
  }
  return { status: 'unknown', reason: 'no-quota-source', asOf: null };
}
export function advisorySeatAdapter(s: BotSeat, usage: () => Promise<QuotaEvidence>): SeatAdapter {
  return { kind: s.kind, usage, status: async () => ({ status: 'unknown', reason: 'advisory-only' }),
    async message(text) { assertMetadata(text); return { status: 'advisory', reason: s.kind === 'local' ? 'loopback-only-no-execution' : 'no-documented-bot-messaging-api' }; } };
}
function nodes(o: SeatOptions): NodesStore {
  return o.nodesStore ?? { transaction: fn => new LocalNodesStore(privateDirectory(canonicalPath(join(o.home ? join(o.home, '.ashlr') : ashlrHome(), 'nodes')))).transaction(fn) };
}
interface SeatClaimOwners {
  identityOf: AgentIdentityKeyFor | undefined;
  registry: 'missing' | 'available' | 'unavailable';
}

/** One registry snapshot for matching and diagnostics; labels are never authentication. */
function claimOwnerResolver(o: SeatOptions): SeatClaimOwners {
  const read = readAgentRegistry({ root: fleet(o), now: o.now });
  if (read.status !== 'ok') return { registry: 'unavailable', identityOf: undefined };
  const cache = new Map<string, string | undefined>();
  return { registry: read.source, identityOf: label => {
    if (!cache.has(label)) cache.set(label, (resolveAgent(read.registry, label) ?? resolveAgent(read.registry, label.toLowerCase()))?.id);
    return cache.get(label);
  } };
}

async function openWork(s: BotSeat, o: SeatOptions, owners: SeatClaimOwners) {
  const { identityOf } = owners;
  const coordination = listCoordination(fleet(o), (o.now ?? Date.now)());
  if (coordination.source === 'unavailable') throw new Error('Coordination store unavailable.');
  // A seat's open claims are the live rows its participantId owns — or any
  // other label of the same registered bus identity, the same owner matching
  // `claim list --owner` applies. An unresolvable participantId or unreadable
  // registry keeps exact-label matching: unknown identity state never widens
  // what a draining seat must hand off.
  const ownerKey = identityOf?.(s.participantId);
  const claims = coordination.claims.filter(c => c.live &&
    (c.owner === s.participantId || (ownerKey !== undefined && identityOf?.(c.owner) === ownerKey)));
  let jobs: QueueJobV1[] = [];
  if (s.nodeId) {
    const path = join(o.home ? join(o.home, '.ashlr') : ashlrHome(), 'nodes', 'nodes.json');
    let exists = Boolean(o.nodesStore);
    if (!exists) {
      try { await lstat(path); exists = true; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    // Only claims the release fence still honors count as held work: an
    // expired or fenced node claim is already-gone — the router may
    // re-dispatch the job — so it must not pin a draining seat or fail an
    // apply whose release correctly answers "already released".
    if (exists) jobs = new DriveNodes(nodes(o), { now: o.now }).heldJobs(s.nodeId);
  }
  return { claims, jobs, claimsOwner: { ref: s.participantId, identity: ownerKey ?? null, registry: owners.registry } };
}
/** The tolerant `handoffs.jsonl` parse the seat views share: blank lines
 * carry no record; a line that fails `JSON.parse` or parses to `null` — the
 * one JSON value downstream `.seatId`/`.handoffId` lookups cannot index —
 * is a damaged row, skipped and counted in `skipped` (the verified count,
 * 0 on a clean or absent journal) rather than failing every seat surface
 * the way the strict per-line parse did. Non-record JSON lines stay exactly
 * as the strict parse left them — inert under the seat/handoff-id filters —
 * matching `inspectSeatStore`'s retained-line rule. The plan and apply reads
 * re-check `skipped` and refuse: eligibility and dedup decide against the
 * complete journal, so a partial record can never prove what is pending. */
function seatHandoffJournal(text: string | null): { history: SeatHandoff[]; skipped: number } {
  const history: SeatHandoff[] = [];
  let skipped = 0;
  for (const line of (text ?? '').split('\n')) {
    if (line === '') continue;
    let record: unknown;
    try { record = JSON.parse(line); }
    catch { skipped += 1; continue; }
    if (record === null) { skipped += 1; continue; }
    history.push(record as SeatHandoff);
  }
  return { history, skipped };
}
async function snapshot(o: SeatOptions) {
  const states = JSON.parse(await read(o, 'seat-state.json') ?? '{}') as Record<string, SeatState>;
  const journal = seatHandoffJournal(await read(o, 'handoffs.jsonl'));
  const now = new Date((o.now ?? Date.now)()).toISOString();
  const owners = claimOwnerResolver(o);
  const seats = await Promise.all((await roster(o)).map(async seat => {
    const evidence = await quota(seat, o), work = await openWork(seat, o, owners);
    const state = nextSeatState(states[seat.id] ?? { state: 'active', since: now, exhaustedReset: null }, { quota: evidence, openWork: work.claims.length + work.jobs.length, now });
    return { seat, quota: evidence, work, state };
  }));
  return { seats, states, history: journal.history, handoffsSkipped: journal.skipped, now };
}
async function persist(states: Record<string, SeatState>, o: SeatOptions) {
  const path = await safe(o, 'seat-state.json');
  await mkdir(root(o), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  await writeFile(temp, JSON.stringify(states) + '\n', { mode: 0o600, flag: 'wx' });
  await rename(temp, path);
}
async function seatsView(o: SeatOptions, persistProjected: boolean) {
  const data = await snapshot(o);
  const seats = await Promise.all(data.seats.map(async ({ seat, quota: evidence, state, work }) => {
    const adapter = seat.kind === 'devin-bot' ? createDevinBotAdapter({ ...seat, readUsage: async () => evidence }) : advisorySeatAdapter(seat, async () => evidence);
    return { ...seat, provider: provider(seat), participant: participant(seat, state), state: state.state, acceptsNewWork: state.state === 'active' && evidence.status === 'measured', quota: evidence,
      claims: work.claims, claimsOwner: work.claimsOwner, inFlight: work.jobs.map(j => ({ id: j.id, state: j.state })), handoffs: data.history.filter(h => h.seatId === seat.id).slice(-20), adapter: await adapter.status() };
  }));
  const output = { schema: 'phantom-bot-seats.v1' as const, seats, handoffsSkipped: data.handoffsSkipped };
  assertMetadata(JSON.stringify({ ...output, seats: output.seats.map(s => ({ ...s, handoffs: s.handoffs.map(({ handoffId: _id, ...h }) => h) })) }));
  if (persistProjected) {
    let changed = false;
    for (const row of data.seats) {
      if (row.state.state !== (data.states[row.seat.id]?.state ?? 'active')) {
        data.states[row.seat.id] = row.state;
        changed = true;
      }
    }
    if (changed) await persist(data.states, o);
  }
  return output;
}
export function listSeats(o: SeatOptions = {}) {
  return seatsView(o, true);
}
/**
 * The `--seat` read filter `phm bots seats` applies to the roster view:
 * keep only rows whose seat id or bus participant label exactly equals the
 * ref — the same exact-match rule `readSeatHandoffsPlan`'s `seat` filter
 * applies, so a roster narrowed to one seat names the same row the
 * handoff plan would. The filter narrows, never fabricates: a ref
 * matching nothing returns the view with an empty `seats` list, and
 * `handoffsSkipped` still reports the journal coverage the unfiltered
 * read proved.
 */
export function filterBotSeatsRoster(view: BotSeatsRoster, seat: string): BotSeatsRoster {
  return { ...view, seats: view.seats.filter(row => row.id === seat || row.participantId === seat) };
}
/**
 * The `--key` read filter `phm bots seats` applies to the roster view:
 * keep only seats holding at least one live claim whose key overlaps the
 * validated v2 claim key under the shared `claimKeysOverlap` verdict every
 * bus read's `--key` applies — the same overlap `claim list --key`, `work
 * statuses --key` and the seat-handoff plan's `key` filter share, so "which
 * seats hold work touching this repo, path, queue or pull request" is one
 * roster read. The filter selects seats, never narrows a seat's own work
 * lists: a kept seat still reports its full claims, in-flight jobs,
 * handoffs, quota evidence and lifecycle state, and a seat whose claims
 * name no overlapping key drops out entirely — a claim row that cannot be
 * proven to overlap (a `team:`/`board:`-shaped key that parses as no bus
 * claim key) never matches, so unknown stays out. Like `--seat` it narrows,
 * never fabricates: a key no seat's claims touch returns the view with an
 * empty `seats` list and the same `handoffsSkipped` the unfiltered read
 * reports.
 */
export function filterBotSeatsRosterByClaimKey(view: BotSeatsRoster, key: string): BotSeatsRoster {
  return { ...view, seats: view.seats.filter(row => row.claims.some(claim => claimKeysOverlap(key, claim.key))) };
}
/**
 * The `--state` read filter `phm bots seats` applies to the roster view:
 * keep only rows whose projected lifecycle state exactly equals the value —
 * the same `SeatState['state']` vocabulary `phm bots handoffs --state` and
 * `readSeatHandoffsPlan`'s `state` filter apply, so a roster narrowed to
 * draining seats names the same rows the handoff plan selects. A kept row
 * still reports its honest `acceptsNewWork`, quota evidence, claims,
 * in-flight jobs and handoffs — the filter selects seats, never narrows a
 * seat's own fields. Like `--seat`/`--key` it narrows, never fabricates: a
 * state no seat reports returns the view with an empty `seats` list and
 * the same `handoffsSkipped` the unfiltered read reports.
 */
export function filterBotSeatsRosterByState(view: BotSeatsRoster, state: SeatState['state']): BotSeatsRoster {
  return { ...view, seats: view.seats.filter(row => row.state === state) };
}
/**
 * The `--accepts-new-work`/`--not-accepting-new-work` read filters `phm bots
 * seats` applies to the roster view: keep only rows whose `acceptsNewWork`
 * verdict equals `accepts` — the same admission `seatMayClaim` applies
 * (active lifecycle state plus measured quota evidence), so "which seats can
 * take work right now" and "which cannot" are each one roster read instead
 * of a client-side pass over the whole view. `false` keeps the seats that
 * cannot admit work — draining, idle or unmeasured-quota rows alike, each
 * still reporting its honest state and quota evidence so the reason stays
 * visible rather than collapsing into a bare boolean. Like the other
 * filters it narrows, never fabricates: a verdict no seat reports returns
 * the view with an empty `seats` list and the same `handoffsSkipped`.
 */
export function filterBotSeatsRosterByAcceptsNewWork(view: BotSeatsRoster, accepts: boolean): BotSeatsRoster {
  return { ...view, seats: view.seats.filter(row => row.acceptsNewWork === accepts) };
}
/**
 * The same seat views `listSeats` computes — quota evidence, projected
 * lifecycle state, `acceptsNewWork`, live claims, in-flight jobs and recent
 * handoffs — minus the persist-on-read lifecycle write `phm bots seats`
 * performs, for surfaces that must never mutate seat state (the isolated
 * fleet MCP server's `fleet_bot_seats`). Claims still coordinate only; the
 * roster grants no execution authority.
 */
export function readBotSeats(o: SeatOptions = {}) {
  return seatsView(o, false);
}
/** The roster `readBotSeats`/`listSeats` return — one entry per configured seat. */
export type BotSeatsRoster = Awaited<ReturnType<typeof readBotSeats>>;
/**
 * The configured seat roster `sendSeatMessage` resolves both ends
 * against — the same seats.json read, exported so a caller reporting an
 * 'Unknown seat.' refusal can name which end failed to resolve; it
 * reads, never writes, and returns the raw configured seats rather than
 * the projected seat views `readBotSeats` computes.
 */
export function readSeatRoster(o: SeatOptions = {}): Promise<BotSeat[]> {
  return roster(o);
}
export async function seatMayClaim(id: string, o: SeatOptions = {}): Promise<boolean> {
  return (await listSeats(o)).seats.find(s => s.id === id)?.acceptsNewWork ?? false;
}
export async function seatParticipants(o: SeatOptions = {}): Promise<Participant[]> {
  return (await listSeats(o)).seats.map(s => s.participant);
}

/** What `inspectSeatStore` reports about the four files under
 * `<home>/.phantom/bots` — retained counts only, never seat contents. */
export interface SeatStoreInspection {
  /** 'missing' when the bots directory itself is absent — a verified-empty
   * store whose counts are real zeros; 'unavailable' when the directory or
   * any present file fails the same checks `safe()`/`read()` apply, the same
   * failure that makes `planSeatHandoffs` throw; 'available' when the
   * directory exists and every present file read cleanly. */
  source: 'missing' | 'available' | 'unavailable';
  /** Roster rows in seats.json; null when that file could not be read or
   * fails `parseSeatRoster` validation — the failure `roster()` throws on. */
  seats: number | null;
  /** seat-state.json state-map entries; null when the file could not be
   * read or parses to `null`, the one JSON value `snapshot()` cannot index
   * by seat id. */
  states: number | null;
  /** Retained handoffs.jsonl records; null when the journal could not be
   * read or holds a line `snapshot()` cannot parse — `null` parses but
   * throws on the `.seatId`/`.handoffId` lookups downstream. */
  handoffs: number | null;
  /** handoff-notices.json receipt-map entries; null when the file could not
   * be read or does not parse to the plain object `applySeatHandoff` indexes
   * and rewrites — every other JSON shape throws on a receipt lookup or
   * silently drops receipts on the next `saveReceipts`, so applies would
   * fail or resend while a seats/states/handoffs-only probe stayed green. */
  notices: number | null;
}

type SeatFileInspection = { kind: 'absent' } | { kind: 'unsafe' } | { kind: 'text'; text: string };

/** The synchronous twin of `safe()`+`read()` for one seat file: the same
 * regular-file and size rules, the same ENOENT-tolerant absence — reported
 * instead of thrown so the probe can name exactly which file is sick. */
function inspectSeatFile(dir: string, name: string): SeatFileInspection {
  const path = join(dir, name);
  let stat;
  try { stat = lstatSync(path); }
  catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'absent' } : { kind: 'unsafe' };
  }
  if (!stat.isFile() || stat.size > SEAT_FILE_MAX_BYTES) return { kind: 'unsafe' };
  try { return { kind: 'text', text: readFileSync(path, 'utf8') }; }
  catch { return { kind: 'unsafe' }; }
}

/**
 * Read-only probe of the seat store `planSeatHandoffs`, `listSeats`, the
 * unified bus's seats surfaces and the apply path's notice receipts share —
 * the synchronous counterpart of the file half of `snapshot()` plus the
 * `handoff-notices.json` map `applySeatHandoff` indexes and rewrites.
 * Never throws and never writes: an absent bots
 * directory is a verified-empty store (real zeros); a directory or file
 * failing the `safe()` checks, or a file whose contents `roster()`/
 * `snapshot()`/the receipts read would reject, reports `unavailable` with
 * that file's count null while the other files still report what they
 * really hold. Seat contents, live claims and quota evidence are never
 * read here — this names store health only.
 */
export function inspectSeatStore(home?: string): SeatStoreInspection {
  const unavailable: SeatStoreInspection = { source: 'unavailable', seats: null, states: null, handoffs: null, notices: null };
  const phantomDir = join(home ?? homedir(), '.phantom');
  const dir = join(phantomDir, 'bots');
  // The same directory rule safe() enforces on every read: each existing
  // level must be a real directory — a file or symlink where a directory
  // belongs makes every file under it unsafe.
  let dirPresent = false;
  for (const path of [phantomDir, dir]) {
    let stat;
    try { stat = lstatSync(path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      return unavailable;
    }
    if (!stat.isDirectory()) return unavailable;
    if (path === dir) dirPresent = true;
  }
  if (!dirPresent) return { source: 'missing', seats: 0, states: 0, handoffs: 0, notices: 0 };

  let degraded = false;

  const seatsFile = inspectSeatFile(dir, 'seats.json');
  let seats: number | null = 0;
  if (seatsFile.kind === 'unsafe') { seats = null; degraded = true; }
  else if (seatsFile.kind === 'text') {
    try { seats = parseSeatRoster(seatsFile.text).length; }
    catch { seats = null; degraded = true; }
  }

  const statesFile = inspectSeatFile(dir, 'seat-state.json');
  let states: number | null = 0;
  if (statesFile.kind === 'unsafe') { states = null; degraded = true; }
  else if (statesFile.kind === 'text') {
    try {
      const parsed: unknown = JSON.parse(statesFile.text);
      // snapshot() indexes the parsed value by seat id: `null` throws, and
      // any other non-map JSON reads as empty — only a plain object's keys
      // are real state rows.
      if (parsed === null) throw new Error('Invalid seat state.');
      states = typeof parsed === 'object' && !Array.isArray(parsed) ? Object.keys(parsed).length : 0;
    } catch { states = null; degraded = true; }
  }

  const handoffsFile = inspectSeatFile(dir, 'handoffs.jsonl');
  let handoffs: number | null = 0;
  if (handoffsFile.kind === 'unsafe') { handoffs = null; degraded = true; }
  else if (handoffsFile.kind === 'text') {
    try {
      const lines = handoffsFile.text.split('\n').filter(Boolean);
      for (const line of lines) {
        if (JSON.parse(line) === null) throw new Error('Invalid handoff record.');
      }
      handoffs = lines.length;
    } catch { handoffs = null; degraded = true; }
  }

  const noticesFile = inspectSeatFile(dir, 'handoff-notices.json');
  let notices: number | null = 0;
  if (noticesFile.kind === 'unsafe') { notices = null; degraded = true; }
  else if (noticesFile.kind === 'text') {
    try {
      const parsed: unknown = JSON.parse(noticesFile.text);
      // applySeatHandoff keeps this file as a receipts map it indexes by
      // handoff id and rewrites through saveReceipts: only a plain object
      // survives that round trip. `null` throws on the lookup, primitives
      // throw on the write and an array silently drops the string-keyed
      // receipts on stringify — all three leave applies failing or
      // resending notices the file was meant to suppress.
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error('Invalid handoff notices.');
      }
      notices = Object.keys(parsed).length;
    } catch { notices = null; degraded = true; }
  }

  return { source: degraded ? 'unavailable' : 'available', seats, states, handoffs, notices };
}

/** One seat-store file's byte verdict for the capacity read —
 * `inspectSeatFile`'s sibling that keeps `stat.size` even past
 * `SEAT_FILE_MAX_BYTES`: 'missing' a verified-absent path, 'available' the
 * on-disk byte size of a regular non-link file (over-bound included — the
 * point is measuring the wall `safe()` trips, not tripping it),
 * 'unavailable' a path `safe()` would refuse that is not simply absent (a
 * non-regular file, a symlink, an unreadable stat). */
export type SeatStoreFileSize =
  | { source: 'missing' }
  | { source: 'available'; bytes: number }
  | { source: 'unavailable' };

/** The seat store's per-file byte probe — `inspectSeatStore`'s sibling for
 * the unified inbox's store-capacity leg: the same directory and file rules,
 * byte sizes instead of row counts, and never a write. `source` is the
 * directory verdict ('missing' an absent bots directory, 'unavailable' a
 * directory level `safe()` would refuse, 'available' a probed one); each
 * file field carries that file's `SeatStoreFileSize`. It reads no seat
 * contents — a corrupt-but-small file is the count probe's verdict, not a
 * capacity one. */
export interface SeatStoreSizes {
  source: 'missing' | 'available' | 'unavailable';
  seats: SeatStoreFileSize;
  states: SeatStoreFileSize;
  handoffs: SeatStoreFileSize;
  notices: SeatStoreFileSize;
}

function seatFileSize(dir: string, name: string): SeatStoreFileSize {
  try {
    const stat = lstatSync(join(dir, name));
    // lstat never follows a link, so a symlink's isFile() is already false —
    // the same refusal `safe()` and `inspectSeatFile` apply. The size is
    // kept even past SEAT_FILE_MAX_BYTES: this probe exists to measure the
    // wall, where the readers only trip it.
    if (!stat.isFile()) return { source: 'unavailable' };
    return { source: 'available', bytes: stat.size };
  } catch (error) {
    return { source: (error as NodeJS.ErrnoException | null)?.code === 'ENOENT' ? 'missing' : 'unavailable' };
  }
}

/**
 * Read-only byte probe of the seat store's four files — the same
 * `<home>/.phantom/bots` directory rule and per-file `lstat` checks
 * `inspectSeatStore` runs, reporting `stat.size` per file instead of parsed
 * row counts. Never throws and never writes: an absent bots directory is a
 * verified-missing store; a directory level failing the `safe()` checks
 * reports every file 'unavailable'. A file `safe()` would refuse —
 * non-regular, a symlink, an unstat-able path — reports 'unavailable' for
 * that file alone while the others still report what they really hold. A
 * regular file over `SEAT_FILE_MAX_BYTES` still reports 'available' with
 * its true size: that oversize IS the capacity verdict the unified inbox's
 * store-capacity leg itemizes.
 */
export function inspectSeatStoreSizes(home?: string): SeatStoreSizes {
  const unavailable = (): SeatStoreFileSize => ({ source: 'unavailable' });
  const missing = (): SeatStoreFileSize => ({ source: 'missing' });
  const unavailableAll = (): SeatStoreSizes => ({ source: 'unavailable',
    seats: unavailable(), states: unavailable(), handoffs: unavailable(), notices: unavailable() });
  const phantomDir = join(home ?? homedir(), '.phantom');
  const dir = join(phantomDir, 'bots');
  // The same directory rule safe() enforces on every read: each existing
  // level must be a real directory — a file or symlink where a directory
  // belongs makes every file under it unsafe.
  let dirPresent = false;
  for (const path of [phantomDir, dir]) {
    let stat;
    try { stat = lstatSync(path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      return unavailableAll();
    }
    if (!stat.isDirectory()) return unavailableAll();
    if (path === dir) dirPresent = true;
  }
  if (!dirPresent) {
    return { source: 'missing', seats: missing(), states: missing(),
      handoffs: missing(), notices: missing() };
  }
  return { source: 'available',
    seats: seatFileSize(dir, 'seats.json'),
    states: seatFileSize(dir, 'seat-state.json'),
    handoffs: seatFileSize(dir, 'handoffs.jsonl'),
    notices: seatFileSize(dir, 'handoff-notices.json') };
}
/** The journal's own row-label rule: printable ASCII, at most 128 chars. A
 * claim whose id or owner cannot name a journal row — a hand-built
 * `origin:'message'` lease, say — falls back to the coordination release
 * alone, which is safe because no journal lease can exist for it. */
const JOURNAL_LABEL = /^[\x21-\x7e]{1,128}$/;
/** The journal coordinates a message claim's `queue:<id>` key and
 * `<id>:<cursor>:<receivedAt>` sourceId carry — the same triple the
 * claim-store drift read joins the two stores on. Undefined when the claim
 * is not a standard bus-work-claims row (a foreign `queue:` key or an
 * unparseable sourceId), in which case only the coordination release below
 * applies. An id may itself contain ':'; the tail is split only after the
 * known `<id>:` prefix, the same rule the drift read applies. */
function busWorkClaimTarget(claim: CoordinationView): { id: string; cursor: number; receivedAt: number } | undefined {
  if (!claim.key.startsWith('queue:')) return undefined;
  const id = claim.key.slice('queue:'.length);
  if (!JOURNAL_LABEL.test(id) || !JOURNAL_LABEL.test(claim.owner)) return undefined;
  const prefix = `${id}:`;
  if (!claim.sourceId.startsWith(prefix)) return undefined;
  const tail = claim.sourceId.slice(prefix.length).split(':');
  if (tail.length !== 2 || !/^\d+$/.test(tail[0]!) || !/^\d+$/.test(tail[1]!)) return undefined;
  const cursor = Number(tail[0]), receivedAt = Number(tail[1]);
  if (!Number.isSafeInteger(cursor) || cursor < 1 || !Number.isSafeInteger(receivedAt)) return undefined;
  return { id, cursor, receivedAt };
}
function handoff(seatId: string, kind: SeatHandoff['work']['kind'], ref: string, identity: string, now: string, claim?: CoordinationView): SeatHandoff {
  return { schema: 'phantom-bot-handoff.v1', handoffId: createHash('sha256').update(JSON.stringify([seatId, kind, ref, identity])).digest('hex'), seatId,
    work: { kind, ref }, done: 'unknown', left: 'unknown', branch: claim?.branch ?? null, pr: claim?.key.startsWith('pr:') ? claim.key.slice(3) : null, createdAt: now };
}
type SeatOpenWork = Awaited<ReturnType<typeof openWork>>;
/** The eligibility rule plan and apply share for live work: draining seats
 * always qualify; idle seats qualify while they still hold work or carry
 * handoff history — apply retries their unfinished notice receipts even
 * with nothing left to release. Active seats and idle seats with neither
 * are refused work handoffs — but an apply can still retry the notice debt
 * their journaled records owe, since a seat owes its notices whether or not
 * it is currently a handoff candidate. */
function seatHandoffEligible(state: SeatState['state'], work: SeatOpenWork, history: readonly SeatHandoff[], seatId: string): boolean {
  return state === 'draining' ||
    (state === 'idle' && (work.claims.length > 0 || work.jobs.length > 0 || history.some(h => h.seatId === seatId)));
}
/** Every live claim and fenced node job as a deterministic handoff record. */
function seatHandoffRecords(seatId: string, work: SeatOpenWork, now: string): SeatHandoff[] {
  return [...work.claims.map(c => handoff(seatId, 'bus-claim', c.key, `${c.origin}:${c.sourceId}:${c.leaseUntil}`, now, c)),
    ...work.jobs.map(j => handoff(seatId, 'node-job', j.id, `${j.claim!.session}:${j.claim!.token}`, now))];
}
/** The refusal the plan/apply reads raise on a journal holding skipped
 * rows: eligibility and dedup decide against the complete `history`, so a
 * partial journal can never prove what is pending — the plan refuses rather
 * than report or release against damaged evidence. Value-free like the
 * other apply failure phrases, and listed in `APPLY_FIXED_REASONS`. */
const SEAT_HANDOFF_JOURNAL_UNREADABLE = 'Seat handoff journal unreadable.';
/** The refusal the apply raises on a notices file it cannot use as the
 * receipt map — the same shape rule `inspectSeatStore` reports: only a
 * plain object survives the `saveReceipts` round trip. `null` throws on a
 * receipt lookup, primitives throw on the write and an array silently drops
 * the string-keyed receipts on stringify, so each would fail mid-apply or
 * resend notices the file exists to suppress; the apply refuses rather than
 * guess which notices already went out. Value-free like the other apply
 * failure phrases, and listed in `APPLY_FIXED_REASONS`. */
const SEAT_HANDOFF_NOTICES_UNREADABLE = 'Seat handoff notices unreadable.';
/** The snapshot the plan/apply reads share: `snapshot()` plus the
 * complete-journal rule the seat views deliberately relax. */
async function planSnapshot(o: SeatOptions) {
  const data = await snapshot(o);
  if (data.handoffsSkipped > 0) throw new Error(SEAT_HANDOFF_JOURNAL_UNREADABLE);
  return data;
}
async function plan(id: string, o: SeatOptions) {
  const data = await planSnapshot(o), row = data.seats.find(s => s.seat.id === id);
  if (!row) throw new Error('Unknown seat.');
  const workEligible = seatHandoffEligible(row.state.state, row.work, data.history, id);
  // Live work becomes handoff records only for a work-eligible seat: an
  // ineligible seat's claims and jobs are never release candidates, so its
  // pending set can only ever be the notice debt its journaled records owe.
  const records = workEligible ? seatHandoffRecords(id, row.work, data.now) : [];
  assertMetadata(JSON.stringify(records.map(({ handoffId: _id, ...h }) => h)));
  return { data, row, records, workEligible };
}
export async function planSeatHandoff(id: string, o: SeatOptions = {}) {
  const { data, row, records, workEligible } = await plan(id, o);
  if (!workEligible) throw new Error('Seat must be draining or idle with open work.');
  return { schema: 'phantom-bot-handoff-plan.v1', seatId: id, state: row.state.state, apply: false, handoffs: records.filter(h => !data.history.some(old => old.handoffId === h.handoffId)) };
}

/** One roster seat's slice of the fleet handoff plan. */
export interface SeatHandoffPlanEntry {
  seatId: string;
  /** The bus routing label the seat's claims and messages answer to. */
  participantId: string;
  /** Projected lifecycle state at the read instant — the same state listSeats reports. */
  state: SeatState['state'];
  /** Work-handoff eligibility — the rule planSeatHandoff enforces and the
   * pending-record half of apply: false means the seat's live claims and
   * jobs are not handoff candidates, never that apply skips it — a seat
   * still owed journaled notices gets them retried regardless. */
  eligible: boolean;
  /** Pending work records — live claims and fenced node jobs not yet journaled — for eligible seats only; empty for ineligible ones, whose work is not handoff candidates. */
  handoffs: SeatHandoff[];
}
export interface SeatHandoffsPlan {
  schema: 'phantom-bot-handoffs-plan.v1';
  apply: false;
  seats: SeatHandoffPlanEntry[];
  /** Echo of the read filter a filtered view applied — absent on the
   * whole-roster plan and on any read that named no predicate, present on
   * every `filterSeatHandoffsPlan` result that named at least one, so a
   * consumer can always tell a slice from the roster. */
  filter?: SeatHandoffsPlanFilter;
  /** The journaled notice-debt ledger — every `handoffs.jsonl` record whose
   * bus or owner notice never confirmed, exactly the set the next apply
   * retries. Present only on `readSeatHandoffsPlan` results, which
   * join `readSeatHandoffNotices`; `planSeatHandoffs` and
   * `filterSeatHandoffsPlan` alone never populate it, so its absence means
   * "this read did not consult the ledger", never "no debt". The `seat`,
   * `job`, `key` and `contains` filters narrow `owed` by the same held-work
   * match the pending records obey; `state`, `pending` and `eligible` select
   * pending-work candidacy and leave the debt ledger whole — a seat owes its
   * notices regardless of whether it still has work to hand off. */
  notices?: SeatHandoffNoticesRead;
}

/**
 * Fleet-wide dry-run of every seat handoff: one snapshot answers "which seats
 * need draining and what work would move" instead of one planSeatHandoff call
 * per seat. Every roster seat is listed — ineligible ones report
 * `eligible: false` with no records rather than erroring — so the whole
 * roster's handoff posture reads in one call. Eligibility and pending records
 * follow the same rules the single-seat plan enforces; handoff ids are the
 * same deterministic ids apply journals, so a later per-seat apply dedupes.
 * Read-only: no locks, no writes, no releases, no notices.
 */
export async function planSeatHandoffs(o: SeatOptions = {}): Promise<SeatHandoffsPlan> {
  const data = await planSnapshot(o);
  const seats = data.seats.map(({ seat, state, work }) => {
    const eligible = seatHandoffEligible(state.state, work, data.history, seat.id);
    const handoffs = eligible
      ? seatHandoffRecords(seat.id, work, data.now).filter(h => !data.history.some(old => old.handoffId === h.handoffId))
      : [];
    return { seatId: seat.id, participantId: seat.participantId, state: state.state, eligible, handoffs };
  });
  assertMetadata(JSON.stringify({ schema: 'phantom-bot-handoffs-plan.v1', apply: false,
    seats: seats.map(({ handoffs, ...rest }) => ({ ...rest, handoffs: handoffs.map(({ handoffId: _id, ...h }) => h) })) }));
  return { schema: 'phantom-bot-handoffs-plan.v1', apply: false, seats };
}

/** The held-work fields a seat-handoff record filter decides on — a pending
 * plan record (`SeatHandoff`) and a journaled notice-debt record
 * (`SeatHandoffNoticeOwed`) both satisfy it; notice records carry no
 * branch/pr, so contains matching reads their work ref alone. */
export type SeatHandoffMatchable = Pick<SeatHandoff, 'work'> & { branch?: string | null; pr?: string | null };
/**
 * The `--contains` verdict for one pending seat handoff, decided on the only
 * descriptive fields the record carries — the held work's ref, branch and
 * pull request, scrubbed and normalized like every other bus `--contains`
 * haystack. Seat id, participant, state and handoff id are routing labels,
 * statuses and record ids, never search text; a handoff whose fields name
 * no match drops out and `matched` recounts, so every count stays the
 * filtered total. `needle` arrives already lowercased and whitespace-
 * collapsed — the same contract `work mine`'s seats section applies.
 */
export function seatHandoffContainsMatch(handoff: SeatHandoffMatchable, needle: string): boolean {
  return scrubSecrets(`${handoff.work.ref} ${handoff.branch ?? ''} ${handoff.pr ?? ''}`)
    .toLowerCase().replace(/\s+/g, ' ').includes(needle);
}

/** The narrowings `phm bots handoffs` applies to the fleet plan; every field optional, all conjunctive. */
export interface SeatHandoffsPlanFilter {
  /** Keep only the roster seat with this id or bus participant label (exact match). */
  seat?: string;
  /** Keep only seats in this projected lifecycle state. */
  state?: SeatState['state'];
  /** Keep only seats still carrying pending handoff records; `false` keeps only seats carrying none. */
  pending?: boolean;
  /** Keep only seats with this work-handoff eligibility verdict — `true` the seats a work handoff would accept, `false` the seats it would refuse (notice-debt retries aside); absent keeps both. */
  eligible?: boolean;
  /**
   * Keep only records whose held work is this job: a `node-job` ref equal to
   * the job id, or a `bus-claim` key `blockedJobIds` proves blocks it — the
   * same overlap verdict `work mine --job` and `claim list --job` apply. A
   * claim key citing nothing provable stays out of the match.
   */
  job?: string;
  /**
   * Keep only records whose held work provably overlaps this v2 claim key —
   * the same `claimKeysOverlap` verdict `seats --key`, `claim list --key`
   * and the work feed's `--key` apply. A `bus-claim` ref is itself a claim
   * key and matches on key overlap directly (a `team:`/`board:`-shaped ref
   * parses to no bus claim key and never matches); a `node-job` ref matches
   * when the announced feed job's declared claim keys overlap — the caller's
   * `keyBlockedJobIds` citation, absent which a node-job cites nothing and
   * stays out. A key no record's work touches returns an empty plan.
   */
  key?: string;
  /**
   * Keep only records whose held work provably scopes to this repo — the
   * normalized lowercase `owner/name` key `busWorkFeedRepoKey` returns, the
   * same repo filter every bus read's `--repo` applies. A `bus-claim` ref
   * is itself a claim key and matches when `claimKeyRepoMatch` places its
   * scope inside the repo — `repo:`/`path:`/`pr:` keys naming it, while a
   * `queue:` key, a `team:`/`board:`-shaped ref that parses to no bus claim
   * key and a malformed value name no provable repo and never match. A
   * `node-job` ref is a job id: it carries no repo scope the record itself
   * can prove, the same "unknown stays out" rule `work mine --repo`'s seats
   * section applies, so it never matches. A repo no record's work touches
   * returns an empty plan.
   */
  repo?: string;
  /** Keep only records whose held-work text carries this substring (raw text; normalized here). */
  contains?: string;
  /**
   * Epoch-ms window on the notice-debt ledger's journaled `createdAt` — the
   * same `[since, before)` rule every bus read's `--since`/`--before`
   * applies (`since` inclusive, `before` exclusive). The window narrows
   * `notices.owed` only: a pending plan record carries no journal creation
   * time — its `createdAt` is the plan clock, not a record stamp — so it is
   * never dropped by the window, while an owed record whose journal stamp
   * is absent or unparseable (`createdAt` null) stays out of the match,
   * unknown never counted as in-window.
   */
  since?: number;
  /** The exclusive upper bound composing with `since` into one `[since, before)` window — see `since`. */
  before?: number;
}

/** The read-filter shape under the name the seat-handoff filter surface first shipped it as. */
export type SeatHandoffsFilter = SeatHandoffsPlanFilter;

/**
 * One seat-handoff record's verdict under the record-level filters — a
 * pending plan record or a journaled notice-debt record, both carrying the
 * `work` a `--job`/`--contains`/`--key`/`--repo` filter decides on. `job`
 * matches a `node-job` ref by equality or a `bus-claim` ref through the
 * caller's claim-key citation — absent `blockedJobIds` a bus-claim cites
 * nothing and never matches, the same "unproven stays out" rule every
 * other `--job` read follows. `key` matches a `bus-claim` ref on the
 * shared `claimKeysOverlap` verdict — the ref is itself a claim key — and
 * a `node-job` ref through the caller's `keyBlockedJobIds` citation of
 * the feed jobs the key provably blocks, absent which a node-job cites
 * nothing and never matches; the thunk runs lazily, only when a
 * `node-job` record is evaluated, so a bus-claim-only plan pays no feed
 * read. `repo` matches a `bus-claim` ref on the shared `claimKeyRepoMatch`
 * verdict — the ref is itself a claim key whose declared scope names the
 * repo — and never matches a `node-job` ref, a job id carrying no repo
 * scope the record can prove. `needle` is the pre-normalized contains
 * needle; undefined or empty matches every record. Exported so
 * `work mine`'s seats section narrows its own plan slice through the same
 * verdict `filterSeatHandoffsPlan` applies — the two surfaces can never
 * disagree on which pending record a `--job`/`--contains`/`--key`/`--repo`
 * filter keeps.
 */
export function seatHandoffRecordMatch(handoff: SeatHandoffMatchable, job: string | undefined,
  needle: string | undefined, blockedJobIds?: (claimKey: string) => readonly string[],
  key?: string, keyBlockedJobIds?: () => readonly string[], repo?: string): boolean {
  if (job !== undefined && !(handoff.work.kind === 'node-job' && handoff.work.ref === job) &&
      !(handoff.work.kind === 'bus-claim' && blockedJobIds?.(handoff.work.ref).includes(job) === true)) {
    return false;
  }
  if (key !== undefined) {
    const overlaps = handoff.work.kind === 'bus-claim'
      ? claimKeysOverlap(key, handoff.work.ref)
      : keyBlockedJobIds?.().includes(handoff.work.ref) === true;
    if (!overlaps) return false;
  }
  if (repo !== undefined &&
      !(handoff.work.kind === 'bus-claim' && claimKeyRepoMatch(handoff.work.ref, repo))) {
    return false;
  }
  return needle === undefined || needle === '' || seatHandoffContainsMatch(handoff, needle);
}

/**
 * Narrow a `planSeatHandoffs` result without re-reading the stores: `seat`,
 * `state` and `pending` select whole roster entries — a selected entry keeps
 * its honest `eligible`/`handoffs` fields, so `--state active` still shows
 * the active seats a work handoff would refuse. `job`, `key`, `repo` and `contains`
 * narrow each
 * entry's pending records and drop entries left with none, the same totals
 * rule `work mine`'s seats section applies — filters narrow shown rows,
 * never fabricate them, and the plan's `apply:false`/`schema` pass through
 * untouched. `blockedJobIds` is the caller's claim-key to announced-feed-job
 * citation, consulted lazily per bus-claim ref exactly like the digest's;
 * `keyBlockedJobIds` is the same lazy join inverted for the `key` filter —
 * the feed job ids the filter's claim key provably blocks, consulted only
 * when a `node-job` record is evaluated. `repo` needs no citation: a
 * `bus-claim` ref decides on its own claim-key text and a `node-job` ref
 * never matches.
 */
export function filterSeatHandoffsPlan(plan: SeatHandoffsPlan, filter: SeatHandoffsPlanFilter = {},
  blockedJobIds?: (claimKey: string) => readonly string[],
  keyBlockedJobIds?: () => readonly string[]): SeatHandoffsPlan {
  const needle = filter.contains?.toLowerCase().replace(/\s+/g, ' ').trim();
  const recordFilter = filter.job !== undefined || filter.key !== undefined || filter.repo !== undefined ||
    (needle !== undefined && needle !== '');
  const seats = plan.seats.flatMap(entry => {
    if (filter.seat !== undefined && entry.seatId !== filter.seat && entry.participantId !== filter.seat) return [];
    if (filter.state !== undefined && entry.state !== filter.state) return [];
    if (filter.eligible !== undefined && entry.eligible !== filter.eligible) return [];
    if (filter.pending !== undefined && (entry.handoffs.length > 0) !== filter.pending) return [];
    if (!recordFilter) return [entry];
    const handoffs = entry.handoffs.filter(h =>
      seatHandoffRecordMatch(h, filter.job, needle, blockedJobIds, filter.key, keyBlockedJobIds, filter.repo));
    return handoffs.length === 0 ? [] : [{ ...entry, handoffs }];
  });
  // Echo only the predicates actually applied: a needle that normalizes to
  // nothing is no predicate, and an unfiltered read stays byte-identical.
  const applied: SeatHandoffsPlanFilter = {};
  if (filter.seat !== undefined) applied.seat = filter.seat;
  if (filter.state !== undefined) applied.state = filter.state;
  if (filter.eligible !== undefined) applied.eligible = filter.eligible;
  if (filter.pending !== undefined) applied.pending = filter.pending;
  if (filter.job !== undefined) applied.job = filter.job;
  if (filter.key !== undefined) applied.key = filter.key;
  if (filter.repo !== undefined) applied.repo = filter.repo;
  if (needle !== undefined && needle !== '') applied.contains = needle;
  return { ...plan, seats, ...(Object.keys(applied).length === 0 ? {} : { filter: applied }) };
}

/**
 * The lazy work-feed join every seat-handoff job citation shares:
 * `work mine`'s seats section, `phm bots handoffs` and the unified inbox's
 * seats source each need "which announced feed jobs does this bus-claim key
 * provably block" — so the feed read runs once, on the first bus-claim ref a
 * consumer meets, under the caller's own fleet root and frozen clock, and a
 * feed that cannot complete leaves every citation absent rather than failing
 * the read — the same "unproven stays out" rule every `--job` surface
 * follows, so the three can never disagree on what a claim key cites.
 * `readFeed` is the caller's feed seam (the unified inbox injects its own
 * for tests); absent, the shared `readBusWorkFeed` runs. Returns the
 * `(claimKey) => jobIds` citation `filterSeatHandoffsPlan`,
 * `busWorkMineSeatsFromPlan` and the inbox seats source consume.
 *
 * A ref that parses to a bus claim kind cites through
 * `busWorkFeedJobIdsBlockedByKey` — the `claimKeysOverlap` verdict
 * `claim list --job` reduces to for every non-team origin. A ref that parses
 * to no claim kind — a `team:` or `board:` lease — cannot answer on key text
 * alone, but the live coordination rows carrying that exact key are the same
 * rows the plan built the record from, and `coordinationRowBlocks` applies
 * the full overlap verdict — team targets included — `claim list --job`
 * joins on, so a seat draining a team claim cites the feed jobs it provably
 * blocks instead of reporting none. The coordination read runs lazily, once,
 * under the caller's clock and fleet root; an unreadable table or a key no
 * live row carries cites nothing — never a guessed job.
 */
export function seatHandoffFeedCitation(options: {
  root?: string;
  now?: () => number;
  readFeed?: typeof readBusWorkFeed;
}): (claimKey: string) => readonly string[] {
  const readFeed = options.readFeed ?? readBusWorkFeed;
  let feedJobs: readonly BusWorkFeedJob[] | undefined;
  let scopeRows: readonly CoordinationView[] | undefined;
  return (claimKey: string): readonly string[] => {
    if (feedJobs === undefined) {
      try {
        const feed = readFeed({ root: options.root, now: options.now });
        feedJobs = feed.status === 'ok' ? feed.jobs : [];
      } catch { feedJobs = []; }
    }
    if (feedJobs.length === 0) return [];
    if (parseClaimKey(claimKey) !== undefined) {
      return busWorkFeedJobIdsBlockedByKey(feedJobs, claimKey);
    }
    if (scopeRows === undefined) {
      try {
        const listed = listCoordination(options.root, (options.now ?? Date.now)());
        scopeRows = listed.source === 'available' ? listed.claims : [];
      } catch { scopeRows = []; }
    }
    const rows = scopeRows.filter(row => row.key === claimKey);
    if (rows.length === 0) return [];
    return feedJobs
      .filter(job => job.claimKeys.some(key => rows.some(row => coordinationRowBlocks(row, key))))
      .map(job => job.id);
  };
}

/**
 * The notice-debt join `readSeatHandoffsPlan` adds beside the pending-work
 * plan: the same `readSeatHandoffNotices` ledger `work mine`'s seats section
 * and the unified inbox's seats source read, so "which journaled handoffs
 * still owe their bus or owner notice" — the exact set the next eligible
 * apply retries — answers on the same surface the plan dry-run reports,
 * instead of needing a second read in `work mine` or the inbox. Until now a
 * `failed`/`halted`/`refused`/`unavailable`/`unknown` or absent receipt
 * suppressed both the resend and any listing on this surface: the plan
 * showed only work still to hand off, never work already handed off whose
 * notice never landed.
 *
 * The ledger narrows by the plan's seat selector and record filters so the
 * slice stays coherent: `seat` matches the owed record's seat id or its
 * roster participant label — resolved through the unfiltered roster, so a
 * seat the pending filters dropped still matches its own debt — while `job`,
 * `key`, `repo` and `contains` run the shared `seatHandoffRecordMatch`
 * verdict with the same lazy feed citations the pending records use (a
 * notice record satisfies `SeatHandoffMatchable`; its haystack is the work
 * ref alone). `repo` narrows on the same claim-key scope verdict — a
 * `node-job` notice ref never matches, a job id proving no repo.
 * `state`, `pending` and `eligible` are pending-work posture predicates and
 * never narrow the debt ledger — a seat owes its notices whether or not it
 * still has work to hand off. `since`/`before` are the one filter that
 * reaches the ledger alone: they select owed records by the journaled
 * `createdAt` stamp — the `[since, before)` window every bus read applies —
 * while pending plan records, whose `createdAt` is the plan clock rather
 * than a journal time, are never narrowed by it. An absent or damaged
 * ledger reports its own
 * `missing`/`unavailable` status — never an empty owed list passed off as
 * fact — and `skipped` keeps the verified damaged-row count the tolerant
 * journal parse dropped.
 */
async function seatHandoffPlanNoticesRead(o: SeatOptions, nowMs: number, roster: SeatHandoffsPlan,
  filter: SeatHandoffsPlanFilter,
  blockedJobIds?: (claimKey: string) => readonly string[],
  keyBlockedJobIds?: () => readonly string[]): Promise<SeatHandoffNoticesRead> {
  const read = await readSeatHandoffNotices({ ...o, now: () => nowMs });
  if (read.status !== 'ok') return read;
  const needle = filter.contains?.toLowerCase().replace(/\s+/g, ' ').trim();
  const recordFilter = filter.job !== undefined || filter.key !== undefined || filter.repo !== undefined ||
    (needle !== undefined && needle !== '');
  const windowed = filter.since !== undefined || filter.before !== undefined;
  if (filter.seat === undefined && !recordFilter && !windowed) return read;
  const participantOf = new Map(roster.seats.map(entry => [entry.seatId, entry.participantId]));
  const owed = read.owed.filter(notice => {
    if (filter.seat !== undefined) {
      const participantId = participantOf.get(notice.seatId);
      if (notice.seatId !== filter.seat && participantId !== filter.seat) return false;
    }
    // The journaled `createdAt` is the only real timestamp an owed record
    // carries; a null or unparseable stamp never satisfies a bounded window.
    if (windowed) {
      const at = notice.createdAt === null ? NaN : Date.parse(notice.createdAt);
      if (!Number.isFinite(at) ||
          (filter.since !== undefined && at < filter.since) ||
          (filter.before !== undefined && at >= filter.before)) return false;
    }
    return !recordFilter || seatHandoffRecordMatch(notice, filter.job, needle, blockedJobIds, filter.key, keyBlockedJobIds, filter.repo);
  });
  return { status: 'ok', owed, skipped: read.skipped };
}

/**
 * The `phm bots handoffs` read: `planSeatHandoffs` under one frozen clock —
 * the same instant the plan snapshot, the lazy work-feed join and the
 * notice-debt ledger share — then `filterSeatHandoffsPlan`, then the
 * `readSeatHandoffNotices` join `seatHandoffPlanNoticesRead` narrows. Under
 * `job` or `key` the feed read runs once, on the first record the filter
 * cannot decide on key text alone — a bus-claim ref for `job`, a node-job
 * ref for `key` — against the same fleet root the seat notices post to; a
 * feed that cannot complete leaves those citations absent — unproven stays
 * out — exactly as `work mine`'s seats section rules, and one citation
 * serves both filters so the two can never disagree on what a claim key
 * cites. Read-only like the plan: no locks, no writes, `apply:false` stays.
 */
export async function readSeatHandoffsPlan(filter: SeatHandoffsPlanFilter = {},
  o: SeatOptions = {}): Promise<SeatHandoffsPlan> {
  const nowMs = (o.now ?? Date.now)();
  const plan = await planSeatHandoffs({ ...o, now: () => nowMs });
  const citation = filter.job === undefined && filter.key === undefined ? undefined
    : seatHandoffFeedCitation({ root: fleet(o), now: () => nowMs });
  const blockedJobIds = filter.job === undefined || citation === undefined ? undefined : citation;
  let keyJobIds: readonly string[] | undefined;
  const keyBlockedJobIds = filter.key === undefined || citation === undefined ? undefined
    : (): readonly string[] => (keyJobIds ??= citation(filter.key!));
  const narrowed = filterSeatHandoffsPlan(plan, filter, blockedJobIds, keyBlockedJobIds);
  const notices = await seatHandoffPlanNoticesRead(o, nowMs, plan, filter, blockedJobIds, keyBlockedJobIds);
  // `since`/`before` narrow the notice ledger rather than the seat plan —
  // echo them on the read's applied filter so the time window it ran under
  // is visible even when no seat-level predicate was supplied.
  const echoed = filter.since === undefined && filter.before === undefined ? narrowed.filter
    : { ...(narrowed.filter ?? {}), ...(filter.since === undefined ? {} : { since: filter.since }),
        ...(filter.before === undefined ? {} : { before: filter.before }) };
  return { ...narrowed, ...(echoed === undefined ? {} : { filter: echoed }), notices };
}
/** The receipt statuses that prove a handoff notice reached its store: the
 * bus note's `posted` (or `duplicate` — the handoff id is the envelope id,
 * so a dedupe answer still means the note landed) and `accepted`/`sent` a
 * `busPost` override can report, plus the owner notice's `accepted`,
 * `duplicate` and `sent`. Everything else — `failed`, `halted`, `refused`,
 * `unavailable`, `unknown`, a non-string receipt value or no receipt at
 * all — is unconfirmed debt the next apply retries; both sends
 * are idempotent, so a retry can never double-post. */
const SEAT_NOTICE_DELIVERED: ReadonlySet<string> = new Set(['posted', 'accepted', 'sent', 'duplicate']);
function seatHandoffNoticeDelivered(status: unknown): boolean {
  return typeof status === 'string' && SEAT_NOTICE_DELIVERED.has(status);
}
/** One journaled handoff record whose bus or owner notice never reached a
 * confirmed receipt status — the debt the next `applySeatHandoff` retries. */
export interface SeatHandoffNoticeOwed {
  handoffId: string;
  seatId: string;
  work: { kind: 'node-job' | 'bus-claim'; ref: string };
  /** The journal's recorded creation stamp; null when the record carried
   * none or one `Date.parse` cannot read. */
  createdAt: string | null;
  /** The channels still owed a confirmed notice. */
  owed: readonly ('bus' | 'owner')[];
  /** The recorded receipt status per channel — absent when the channel was
   * never attempted or its receipt is not a clean bounded status string. */
  bus?: string;
  owner?: string;
}
export type SeatHandoffNoticesRead =
  | { status: 'ok'; owed: SeatHandoffNoticeOwed[]; skipped: number }
  | { status: 'missing' }
  | { status: 'unavailable' };
const SEAT_NOTICE_STATUS_MAX = 40;
/** The per-channel receipt status a notices-map entry records — a clean
 * bounded string or undefined: an absent channel, a non-string value and an
 * over-long corrupt one all read the same (unproven, so owed). */
function seatNoticeChannelStatus(receipt: unknown, channel: 'bus' | 'owner'): string | undefined {
  if (typeof receipt !== 'object' || receipt === null || Array.isArray(receipt)) return undefined;
  const status = (receipt as Record<string, unknown>)[channel];
  return typeof status === 'string' && status.length > 0 && status.length <= SEAT_NOTICE_STATUS_MAX
    ? status : undefined;
}
/** The printable-ASCII label rule `JOURNAL_LABEL` applies to claim rows,
 * widened for the work ref a `queue:<envelope-id>` claim key carries — every
 * field a notice joins on (handoff id, seat id, work ref) must stay inside
 * it so the debt read can never surface a value no `--id`/`--job` grammar
 * or display field accepts. */
const SEAT_NOTICE_LABEL = /^[\x21-\x7e]{1,512}$/;
/** The fields a notice-debt read needs from one journaled handoff record —
 * the identity `applySeatHandoff` dedupes on plus the work ref its notices
 * cite. A record missing any of them cannot join a receipt or a job
 * citation, so it counts as skipped coverage rather than fabricate a debt
 * row. */
function seatHandoffNoticeRecord(record: unknown): Pick<SeatHandoffNoticeOwed, 'handoffId' | 'seatId' | 'work' | 'createdAt'> | null {
  if (typeof record !== 'object' || record === null || Array.isArray(record)) return null;
  const r = record as Record<string, unknown>;
  const handoffId = r['handoffId'], seatId = r['seatId'], work = r['work'], createdAt = r['createdAt'];
  if (typeof handoffId !== 'string' || !SEAT_NOTICE_LABEL.test(handoffId) || handoffId.length > 128) return null;
  if (typeof seatId !== 'string' || !SEAT_NOTICE_LABEL.test(seatId) || seatId.length > 128) return null;
  if (typeof work !== 'object' || work === null || Array.isArray(work)) return null;
  const w = work as Record<string, unknown>;
  const kind = w['kind'], ref = w['ref'];
  if ((kind !== 'node-job' && kind !== 'bus-claim') || typeof ref !== 'string' || !SEAT_NOTICE_LABEL.test(ref)) return null;
  return { handoffId, seatId, work: { kind, ref },
    createdAt: typeof createdAt === 'string' && createdAt.length <= 64 && Number.isFinite(Date.parse(createdAt)) ? createdAt : null };
}
/**
 * The notice-debt read: every journaled `handoffs.jsonl` record whose bus
 * or owner notice never reached a confirmed receipt status — exactly the
 * set `applySeatHandoff` retries on the next apply, since both
 * sends are idempotent (the handoff id is the bus envelope id and the owner
 * notice's idempotency key is `seat-handoff:<handoffId>`). Until now that
 * debt had no surface: a `failed`, `halted`, `refused`, `unavailable`,
 * `unknown` or absent receipt suppressed both the resend and any listing,
 * so a notice that never landed was lost silently.
 *
 * Read-only like the plan: no locks, no writes. An absent journal is
 * 'missing' — no handoff was ever applied, so no notice can be owed (a
 * receipts file alone annotates nothing). An absent receipts file reads as
 * every journaled record owing both channels; one that is not the plain
 * object `saveReceipts` writes is 'unavailable', as is any file `safe()`/
 * `read()` refuses — never an empty debt passed off as fact. Journal lines
 * that cannot name a record — unparseable, `null`, or missing the fields a
 * receipt joins on — count in `skipped`, the same verified-damage count
 * `seatHandoffJournal` reports, so a consumer degrades rather than
 * under-report the debt.
 */
export async function readSeatHandoffNotices(o: SeatOptions = {}): Promise<SeatHandoffNoticesRead> {
  let journalText: string | null, noticesText: string | null;
  try {
    journalText = await read(o, 'handoffs.jsonl');
    noticesText = await read(o, 'handoff-notices.json');
  } catch { return { status: 'unavailable' }; }
  if (journalText === null) return { status: 'missing' };
  let receipts: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(noticesText ?? '{}');
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { status: 'unavailable' };
    receipts = parsed as Record<string, unknown>;
  } catch { return { status: 'unavailable' }; }
  const journal = seatHandoffJournal(journalText);
  const owed: SeatHandoffNoticeOwed[] = [];
  let skipped = journal.skipped;
  for (const record of journal.history) {
    const fields = seatHandoffNoticeRecord(record);
    if (fields === null) { skipped += 1; continue; }
    const receipt = receipts[fields.handoffId];
    const bus = seatNoticeChannelStatus(receipt, 'bus');
    const owner = seatNoticeChannelStatus(receipt, 'owner');
    const owedChannels = (['bus', 'owner'] as const)
      .filter(channel => !seatHandoffNoticeDelivered(channel === 'bus' ? bus : owner));
    if (owedChannels.length === 0) continue;
    owed.push({ ...fields, owed: owedChannels,
      ...(bus === undefined ? {} : { bus }), ...(owner === undefined ? {} : { owner }) });
  }
  return { status: 'ok', owed, skipped };
}
export type NoticeStatus = 'posted' | 'accepted' | 'sent' | 'duplicate' | 'halted' | 'refused' | 'unavailable' | 'failed' | 'unknown';
export type NoticeReceipt = { bus?: NoticeStatus; owner?: NoticeStatus };
/** One journaled handoff record plus its per-channel notification receipts —
 * the element `applySeatHandoff` reports per applied record and
 * `applySeatHandoffs` carries into its per-seat result. */
export type AppliedSeatHandoff = SeatHandoff & { notifications: NoticeReceipt };
async function noticeStatus(send: () => Promise<unknown>): Promise<NoticeStatus> {
  try {
    const result = await send();
    const status = result && typeof result === 'object' && 'status' in result ? result.status : 'unknown';
    return ['posted', 'accepted', 'sent', 'duplicate', 'halted', 'refused', 'unavailable'].includes(String(status)) ? status as NoticeStatus : 'unknown';
  } catch { return 'failed'; }
}
/** The `job:<id>` thread label a handoff bus note cites for a node-job record —
 * the same job citation the unified inbox seats source and `work mine --job`
 * already apply to a `node-job` ref, so every `--job` bus read and the job's
 * conversation thread find the notice. A `bus-claim` ref is a coordination
 * claim key, never a job citation, and a ref that cannot form a valid bus
 * label cites nothing rather than a guessed thread. */
function handoffJobThread(record: SeatHandoff): string | undefined {
  if (record.work.kind !== 'node-job') return undefined;
  const thread = `job:${record.work.ref}`;
  return /^[\x21-\x7e]{1,128}$/.test(thread) ? thread : undefined;
}
/**
 * The per-record bus note: one system envelope on the shared bus addressed to
 * the fleet work sink (`leaders`), the same place work announcements and peer
 * escalations land. A seat participantId is a bus label, not a registered
 * identity, so this cannot go through postChannelMessage (which requires a
 * registered sender and channel membership); it follows the owner-thread
 * mirror instead — appendBusInbox with the channel metadata group, KILL and
 * the comms pause honored, no wake for a P2 notice. The handoff id is the
 * envelope id, so a crash-retry dedupes to `duplicate` rather than doubling.
 */
async function seatHandoffBusNotice(input: { from: string; text: string; id: string; thread?: string }, o: SeatOptions) {
  const blocked = localWriteGate();
  if (blocked) return { status: blocked.status };
  if (scrubSecrets(input.text) !== input.text) return { status: 'refused' };
  const posted = appendBusInbox({
    id: input.id, from: input.from, to: LEADERS_ADDRESS, priority: 'P2', ttl: CHANNEL_BUS_TTL_MS,
    body: { kind: 'note', text: input.text, ...(input.thread === undefined ? {} : { thread: input.thread }) },
    channel: 'bus', channel_ref: `seat-handoff:${input.id}`,
    sender: { agent_id: input.from, vendor: 'phantom', human: false, team: true },
    external: false, origin_bridge: 'bot-seats',
  }, { root: fleet(o), now: o.now });
  return { status: posted.status === 'posted' || posted.status === 'duplicate' ? posted.status
    : posted.status === 'unavailable' || posted.status === 'retryable' || posted.status === 'full'
      ? 'unavailable' : 'refused' };
}

async function saveReceipts(receipts: Record<string, NoticeReceipt>, o: SeatOptions) {
  const path = await safe(o, 'handoff-notices.json');
  const temp = `${path}.${randomUUID()}.tmp`;
  const file = await open(temp, 'wx', 0o600);
  try { await file.writeFile(JSON.stringify(receipts) + '\n'); await file.sync(); } finally { await file.close(); }
  await rename(temp, path);
  fsyncDirectory(root(o));
}
/**
 * Apply one seat's pending handoffs: journal-before-release for live work,
 * then bus and owner notices with per-channel receipts. Work-ineligible
 * seats (active, or idle with neither work nor history) are refused live
 * work exactly as the plan is — but a seat whose journaled records still
 * owe an unconfirmed notice gets that retry regardless of state, since the
 * debt ledger owes every seat its notices whether or not it is currently a
 * handoff candidate. For such a seat the pending set holds only already-
 * journaled records, so the apply can resend notices but can never journal
 * a new record or release a claim — an active seat's live work stays
 * untouched. A seat with neither pending work nor owed notices refuses
 * with the same phrase the plan raises.
 */
export async function applySeatHandoff(id: string, o: SeatOptions = {}) {
  await safe(o, 'handoffs.jsonl');
  await mkdir(root(o), { recursive: true, mode: 0o700 });
  const lock = acquireLocalStoreLock(join(root(o), 'handoff.lock'), 2000);
  if (!lock) throw new Error('Seat handoff store unavailable or contended.');
  try {
    const { data, row, records, workEligible } = await plan(id, o);
    const owners = claimOwnerResolver(o);
    // The receipts map is the apply's notice-dedup evidence, held to the same
    // plain-object rule inspectSeatStore reports — a damaged file refuses
    // here, before any state persist, journal append, release or notice,
    // with the same fixed-phrase class a damaged handoff journal raises.
    let receipts: Record<string, NoticeReceipt>;
    try {
      const parsed: unknown = JSON.parse(await read(o, 'handoff-notices.json') ?? '{}');
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not a receipts map');
      receipts = parsed as Record<string, NoticeReceipt>;
    } catch {
      throw new Error(SEAT_HANDOFF_NOTICES_UNREADABLE);
    }
    const pending = [...records];
    for (const old of data.history.filter(h => h.seatId === id)) {
      // A journaled record stays pending while either notice is unconfirmed —
      // the same delivered-status rule the in-loop resend applies, so a
      // `failed`/`halted`/absent receipt retries instead of suppressing.
      if (!pending.some(h => h.handoffId === old.handoffId) &&
          (!seatHandoffNoticeDelivered(receipts[old.handoffId]?.bus) || !seatHandoffNoticeDelivered(receipts[old.handoffId]?.owner))) pending.push(old);
    }
    // A work-ineligible seat applies only the notice debt computed above —
    // its live claims and jobs were never handoff candidates, so an empty
    // pending set refuses exactly as the plan does. Every pending record
    // here is already journaled (`existing`), so the loop below can only
    // resend unconfirmed notices; no release path is reachable.
    if (!workEligible && pending.length === 0) throw new Error('Seat must be draining or idle with open work.');
    const applied: Array<SeatHandoff & { notifications: NoticeReceipt }> = [];
    data.states[id] = row.state;
    await persist(data.states, o);
    for (const record of pending) {
      const existing = data.history.some(h => h.handoffId === record.handoffId);
      if (!existing) {
        const file = await open(await safe(o, 'handoffs.jsonl'), 'a', 0o600);
        try { await file.writeFile(JSON.stringify(record) + '\n'); await file.sync(); } finally { await file.close(); }
        fsyncDirectory(root(o));
      }
      const held = records.some(h => h.handoffId === record.handoffId);
      if (held && record.work.kind === 'node-job') {
        const claim = row.work.jobs.find(j => j.id === record.work.ref)!.claim!;
        const released = o.releaseNode ? o.releaseNode(claim) : new DriveNodes(nodes(o), { now: o.now }).release(claim, true);
        if (!released && (await openWork(row.seat, o, owners)).jobs.some(j => j.claim?.token === claim.token && j.id === claim.jobId)) throw new Error('Node claim release refused.');
      } else if (held) {
        const claim = row.work.claims.find(c => c.key === record.work.ref)!;
        if (claim.origin === 'queue') throw new Error('Bus claim release refused.');
        // An origin 'message' claim is dual-written to the bus work-claims
        // journal: releasing only the coordination row would leave the
        // journal lease live — the message stays claimed and the claim-drift
        // read reports it forever. The journal's owner-authorized release
        // settles both stores under its writer lock first; the by-source
        // release below then answers 'lost' for the already-dropped partner
        // or finishes a claim that never journaled. Journal-side refusals
        // (unavailable, contended, a disagreeing live partner) fail the
        // apply honestly so a retry resumes the release.
        if (claim.origin === 'message') {
          const target = busWorkClaimTarget(claim);
          if (target !== undefined) {
            const journal = releaseBusWorkClaimForOwner({ ...target, owner: claim.owner,
              root: fleet(o), now: (o.now ?? Date.now)() });
            if (!['released', 'lost', 'expired', 'completed'].includes(journal.status)) {
              throw new Error('Bus claim release refused.');
            }
          }
        }
        // A team claim is dual-written to its team event log: the fold's
        // state.claims — not the coordination table — is what acquireClaim's
        // conflict check reads, so dropping only the coordination row leaves
        // a ghost claim refusing re-acquire until expiresAt. The release
        // discovers the claim's team log by its event id and settles both
        // stores under the team lock, the same two halves releaseClaim
        // writes. 'missing' means no team log holds the event — an orphaned
        // coordination row the by-source release below still settles — and
        // 'released'/'settled' leave that release answering 'lost'.
        if (claim.origin === 'team') {
          const settled = releaseClaimByEventId({ eventId: claim.sourceId, owner: claim.owner,
            root: fleet(o), now: (o.now ?? Date.now)() });
          if (!['missing', 'released', 'settled'].includes(settled.status)) {
            throw new Error('Bus claim release refused.');
          }
        }
        const result = releaseCoordinationBySource({ root: fleet(o), origin: claim.origin, sourceId: claim.sourceId,
          owner: claim.owner, leaseUntil: claim.leaseUntil, now: (o.now ?? Date.now)() });
        if (!['released', 'lost', 'stale', 'expired'].includes(result.status)) throw new Error('Bus claim release refused.');
      }
      // The receipts map is JSON-parsed, not schema-checked: a value that is
      // not a receipt object (a primitive or array a hand edit left) reads as
      // no receipts at all — both channels owed — rather than crashing the
      // property writes below or inheriting a status it never recorded.
      const prior = receipts[record.handoffId];
      const notifications: NoticeReceipt = prior !== null && typeof prior === 'object' && !Array.isArray(prior) ? prior : {};
      if (existing && !held && seatHandoffNoticeDelivered(notifications.bus) && seatHandoffNoticeDelivered(notifications.owner)) continue;
      const notice = { text: `Seat ${id} handed off ${record.work.kind} ${record.work.ref}. Done: ${record.done}; left: ${record.left}.`, idempotencyKey: `seat-handoff:${record.handoffId}` };
      receipts[record.handoffId] = notifications;
      const thread = handoffJobThread(record);
      if (!seatHandoffNoticeDelivered(notifications.bus)) {
        notifications.bus = await noticeStatus(() => o.busPost
          ? o.busPost({ from: row.seat.participantId, text: notice.text, id: record.handoffId,
              ...(thread === undefined ? {} : { thread }) })
          : seatHandoffBusNotice({ from: row.seat.participantId, text: notice.text, id: record.handoffId, thread }, o));
        await saveReceipts(receipts, o);
      }
      if (!seatHandoffNoticeDelivered(notifications.owner)) {
        notifications.owner = await noticeStatus(() => o.ownerNotice ? o.ownerNotice(notice) : postOwnerNotice(notice, ownerOptions(o)));
        await saveReceipts(receipts, o);
      }
      applied.push({ ...record, notifications });
    }
    const remaining = await openWork(row.seat, o, owners);
    data.states[id] = nextSeatState(row.state, { quota: row.quota, openWork: remaining.claims.length + remaining.jobs.length, now: data.now });
    await persist(data.states, o);
    return { schema: 'phantom-bot-handoff-plan.v1', seatId: id, state: data.states[id]!.state, apply: true, handoffs: applied };
  } finally { releaseLocalStoreLock(lock); }
}

/** One seat's slice of the fleet apply result. */
export interface SeatHandoffsApplySeat {
  seatId: string;
  /** The bus routing label the seat's claims and messages answer to. */
  participantId: string;
  /** Plan-time work-handoff eligibility — the same verdict the plan entry
   * reports. False does not mean no apply ran: a work-ineligible seat whose
   * journaled records still owe notices is attempted for that notice retry
   * alone, so `eligible: false` can pair with `outcome: 'applied'` — the
   * `handoffs` list then shows exactly which journaled records got their
   * receipts, never a work release. */
  eligible: boolean;
  /** 'applied' the seat's pending records journaled, held work released and
   * notices receipted — already-complete records count, the apply is
   * idempotent; for a work-ineligible seat 'applied' means only the owed
   * journaled notices retried, since its live work is never a candidate;
   * 'skipped' the seat was ineligible at plan time with no notice debt, or
   * stopped qualifying before its turn; 'contended' the shared
   * handoff-store lock could not be taken; 'failed' the apply threw —
   * `reason` then names the fixed failure class, 'unavailable' when the
   * thrown error is not one of the module's value-free phrases (a
   * filesystem error can carry a path). */
  outcome: 'applied' | 'skipped' | 'contended' | 'failed';
  /** The seat's lifecycle state after its turn: the apply's reported state on
   * 'applied', the plan's projection otherwise. A 'failed' apply can still
   * have persisted its projected transition before throwing, so only 'applied'
   * carries a verified post-apply state. */
  state: SeatState['state'];
  /** Journaled handoff records with their notification receipts — populated
   * only on 'applied'; a skipped, contended or failed seat lists none even
   * though its pending records still wait (re-run the plan to see them). */
  handoffs: AppliedSeatHandoff[];
  /** The fixed failure phrase on 'contended'/'failed'; absent otherwise. */
  reason?: string;
}
export interface SeatHandoffsApply {
  schema: 'phantom-bot-handoffs-apply.v1';
  apply: true;
  seats: SeatHandoffsApplySeat[];
}
/** The value-free failure phrases `applySeatHandoff` throws — the only error
 * messages a fleet apply may surface verbatim; anything else collapses to
 * 'unavailable' because a filesystem error can carry a path. */
const APPLY_FIXED_REASONS: ReadonlySet<string> = new Set([
  'Unknown seat.',
  'Seat must be draining or idle with open work.',
  'Seat handoff store unavailable or contended.',
  'Seat handoff journal unreadable.',
  'Seat handoff notices unreadable.',
  'Node claim release refused.',
  'Bus claim release refused.',
]);
function applySeatFailure(error: unknown): { outcome: 'skipped' | 'contended' | 'failed'; reason?: string } {
  const message = error instanceof Error ? error.message : '';
  if (message === 'Seat must be draining or idle with open work.') return { outcome: 'skipped' };
  if (message === 'Seat handoff store unavailable or contended.') return { outcome: 'contended', reason: message };
  return { outcome: 'failed', reason: APPLY_FIXED_REASONS.has(message) ? message : 'unavailable' };
}
/**
 * Fleet-wide apply of every eligible seat handoff — the write half of the
 * `planSeatHandoffs` dry-run `phm bots handoffs` and `fleet_seat_handoffs`
 * serve. One plan snapshot picks the work candidates, the notice-debt
 * ledger adds every seat still owed a journaled notice receipt, then each
 * candidate runs the same `applySeatHandoff` a per-seat `--apply` runs,
 * serialized by the shared handoff-store lock it already takes:
 * journal-before-release, idempotent notices and stale-safe claim fencing
 * are unchanged, so seats are independent and a partial fleet apply is
 * safely re-run — applied seats simply find nothing pending on the next
 * pass. A work-ineligible seat that owes notices is a candidate for that
 * retry alone: its apply journals and releases nothing, so an active seat's
 * live work is never at risk, and a seat whose debt already landed between
 * the ledger read and its turn simply reports 'skipped' — the same refusal
 * an ineligible seat with nothing owed gets.
 *
 * Per-seat outcomes are honest and independent: 'applied' seats report the
 * apply's own state and journaled records — for a work-ineligible seat
 * those are the retried notice receipts only; 'skipped' seats were
 * ineligible at plan time with no notice debt, or stopped qualifying
 * before their turn; 'contended' seats never got the store lock; 'failed'
 * seats threw — `reason` is one of the module's fixed phrases or
 * 'unavailable', never a raw error that could carry a path. A throwing
 * plan read propagates exactly as `planSeatHandoffs` does: with no roster
 * snapshot there is nothing per-seat to report. This grants no authority
 * beyond the per-seat apply — claims still coordinate scope only.
 */
export async function applySeatHandoffs(o: SeatOptions = {}): Promise<SeatHandoffsApply> {
  const plan = await planSeatHandoffs(o);
  // Work-ineligible seats can still owe notice retries — the same debt the
  // plan's `notices` ledger reports — so candidacy is eligibility OR a
  // journaled owed record, not eligibility alone. The ledger read is cheap
  // next to a per-seat apply snapshot (quota evidence included), and an
  // unreadable or absent ledger proves no debt: ineligible seats stay
  // skipped rather than guessed eligible. Each attempted apply re-verifies
  // its own debt under the handoff lock, so a stale candidacy read can only
  // produce an empty notice retry or the usual refusal, never a wrong send.
  const notices = await readSeatHandoffNotices(o);
  const noticeOwed = new Set(notices.status === 'ok' ? notices.owed.map(record => record.seatId) : []);
  const seats: SeatHandoffsApplySeat[] = [];
  for (const entry of plan.seats) {
    if (!entry.eligible && !noticeOwed.has(entry.seatId)) {
      seats.push({ seatId: entry.seatId, participantId: entry.participantId,
        eligible: false, outcome: 'skipped', state: entry.state, handoffs: [] });
      continue;
    }
    try {
      const applied = await applySeatHandoff(entry.seatId, o);
      seats.push({ seatId: entry.seatId, participantId: entry.participantId,
        eligible: entry.eligible, outcome: 'applied', state: applied.state, handoffs: applied.handoffs });
    } catch (error) {
      const failure = applySeatFailure(error);
      seats.push({ seatId: entry.seatId, participantId: entry.participantId,
        eligible: entry.eligible, outcome: failure.outcome, state: entry.state, handoffs: [],
        ...(failure.reason === undefined ? {} : { reason: failure.reason }) });
    }
  }
  assertMetadata(JSON.stringify({ schema: 'phantom-bot-handoffs-apply.v1', apply: true,
    seats: seats.map(({ handoffs, ...rest }) => ({ ...rest, handoffs: handoffs.map(({ handoffId: _id, ...h }) => h) })) }));
  return { schema: 'phantom-bot-handoffs-apply.v1', apply: true, seats };
}
export async function sendSeatMessage(input: { from: string; to: string; text: string;
    /** v2 conversational body kind; default `note`. Seat-to-seat only — an
     * owner notice has no bus body to carry it. */
    kind?: 'note' | 'context';
    /** v2 thread label (for example `job:<id>`); seat-to-seat only. */
    thread?: string;
    /** v2 references (for example `pr:<n>`); seat-to-seat only. */
    refs?: string[];
    /** v2 envelope id this note replies to; seat-to-seat only. */
    replyTo?: string }, o: SeatOptions = {}) {
  assertMetadata(input.text);
  const seats = await roster(o);
  // Both ends resolve the same way: a participantId wins over a seat id, so
  // one label names one seat on either side of the message and 'owner'
  // stays the thread target.
  const sender = seats.find(s => s.participantId === input.from) ?? seats.find(s => s.id === input.from);
  const target = input.to === 'owner' ? undefined
    : seats.find(s => s.participantId === input.to) ?? seats.find(s => s.id === input.to);
  if (!sender || (input.to !== 'owner' && !target)) throw new Error('Unknown seat.');
  const note = input.kind !== undefined || input.thread !== undefined
    || input.refs !== undefined || input.replyTo !== undefined;
  if (input.to === 'owner') {
    if (note) throw new Error('Note fields need a seat recipient.');
    const notice = { text: input.text, idempotencyKey: `seat-message:${randomUUID()}` };
    if (o.ownerNotice) return o.ownerNotice(notice);
    return postOwnerNotice(notice, ownerOptions(o));
  }
  // The DM resolves identities and appends through the same fleet root and
  // clock the seat's claims and handoff notices use; runsRoot only places the
  // wake hint queue. The note fields ride the same v2 body every other bus
  // send verb exposes, so a seat message can join a job thread, cite refs
  // and answer a specific envelope exactly like `agents bus dm` — the
  // --job/--thread/--in-reply-to/--with reads and conversation threading find
  // it in the same pass.
  return sendDirectMessage({ from: sender.participantId, to: target!.participantId, text: input.text,
    ...(input.kind === undefined ? {} : { kind: input.kind }),
    ...(input.thread === undefined ? {} : { thread: input.thread }),
    ...(input.refs === undefined ? {} : { refs: input.refs }),
    ...(input.replyTo === undefined ? {} : { replyTo: input.replyTo }) },
    { root: fleet(o), runsRoot: runs(o), now: o.now });
}
