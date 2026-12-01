/**
 * Pair Mason's iMessage handle (`phm owner pair imessage`). The one pairing text
 * goes through the loopback bridge to every own handle on this Mac (cap 4: each is
 * an account signed in here, so each is Mason's); the FIRST handle that answers YES
 * binds. A YES counts from the handle itself or as sent-by-me in the self-chat with
 * it (his phone shares the Apple ID), when it is newer than the send, is exactly
 * YES, and is not the pairing text. A reply from any other handle binds nothing.
 *
 * Binding writes the handle under [mason] and [team] in agent-network.toml, then
 * confirms comms.toml through the owner-gated confirm route's handler-level function
 * (confirmCommsForOwnerProof in web/comms-confirm-route.ts), so the confirm writer
 * keeps its single caller. An existing iMessage owner is never overwritten.
 * RQ-PAIRMULTIN22ZQ8.
 *
 * State is one 0600 file, comms/owner-pair.json (the pending handles, cursor and
 * times). Everything outside the bridge is injected, so tests send nothing.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parse } from 'smol-toml';
import { parseTeamIdentities, type TeamIdentity } from '../agents/channel-policy.js';
import { parseMasonIdentities } from '../agents/leader-network.js';
import { IMESSAGE_HANDLE_RE, detectOwnIMessageHandles, pollPairReplies, readMaxRowId, sendIMessage } from '../integrations/imessage.js';
import type { AshlrConfig } from '../types.js';
import { readCommsLimits } from './comms-confirm.js';
import { loadOwnerThreadSettings } from './owner-channel.js';
import { OWNER_PAIR_STATE_FILE, PAIR_MAX_HANDLES, parsePendingRecord, type PairPending } from './owner-pair-pending.js';

// The pending-record read lives in owner-pair-pending.ts — a leaf module the
// unified inbox can import without pulling this file's bridge, network-rewrite
// and confirm-route edges into the Tier-1 authority closure. Re-exported here
// so the pair surface stays one import site.
export { PAIR_MAX_HANDLES };
export type { PairPending };
export { readOwnerPairPending, type OwnerPairPendingRead, type OwnerPairPendingSummary } from './owner-pair-pending.js';

export const PAIR_TEXT = 'Phantom: reply YES to get fleet updates here.';
export const PAIR_TTL_MS = 24 * 60 * 60 * 1000;
/** Automatic invitations that may expire unanswered before the self-tick stops until Mason pairs by hand. */
export const PAIR_AUTO_MAX_UNANSWERED = 2;

export interface PairState { pending: PairPending | null; lastStartAt: number | null; /** Set by unpair or by an unanswered automatic invitation: auto pairing sends at most once per install; after that only an explicit pair sends. */ autoOff: boolean;
  /** Automatic invitations that expired with no reply; at PAIR_AUTO_MAX_UNANSWERED the self-tick stops. A manual start or a bind resets it. */
  autoUnanswered: number }

/** `fromMe` is a row Mason's own Apple ID sent, e.g. his YES typed on the phone into the self-chat. */
export interface PairInbound { rowid: number; text: string; handle: string; fromMe?: boolean }
/** The loopback iMessage bridge as the pairing needs it. */
export interface PairBridge {
  ownHandles(): Promise<string[]>;
  baseline(): Promise<number | null>;
  send(handle: string, text: string): Promise<boolean>;
  /** Texts after `afterRowId` in the chats with `handles` (received, or sent-by-me); null when Messages is unreadable. */
  replies(afterRowId: number, handles: string[]): Promise<PairInbound[] | null>;
}
export interface PairDeps { configDir: string; bridge: PairBridge; now?: () => number; bridgeDeadlineMs?: number }

export interface OwnerPairStatusV1 {
  schema: 'owner-pair.status.v1';
  /** 'unknown' when the pairing state file exists but cannot be read or
   * parsed: a pending YES wait or auto-invite guard it may hide stays
   * unknown — never reported as 'not-paired'. A bound owner still reads
   * 'paired' because the binding lives in agent-network.toml, not here. */
  state: 'not-paired' | 'waiting' | 'paired' | 'unknown';
  /** One plain line: "not paired", "not paired (invitation expired)", "waiting for YES (sent to N)", "paired (**ab)" or "pairing state unreadable". */
  line: string;
  since?: string;
  /** How many own handles the pairing text went to (waiting only). */
  sent?: number;
  /** False when the handle is bound but comms.toml does not confirm it yet. */
  confirmed?: boolean;
}

export type PairStartResult =
  | { status: 'pending'; handles: string[]; since: number; uncertainSend?: true }
  | { status: 'send-failed'; uncertainSend?: true }
  /** 'state-unavailable' when the pairing state file cannot be read or parsed:
   * the send is refused rather than risk re-inviting over an unseen pending
   * wait or resetting an unseen auto-invite guard, and the file is never
   * clobbered. */
  | { status: 'already-paired' | 'already-pending' | 'too-soon' | 'auto-stopped' | 'none-found' | 'messages-unreadable' | 'bad-handle' | 'state-unavailable' };
export type PairCheckResult =
  | { status: 'none' | 'waiting' | 'expired' | 'unreadable' | 'state-unavailable' }
  | { status: 'bound'; confirmed: boolean; reason?: string };

const mask = (handle: string): string => `**${handle.slice(-2)}`;
const clock = (deps: PairDeps): number => (deps.now ?? Date.now)();

/** Maximum time spent waiting on Messages during one pairing pass. */
export const PAIR_BRIDGE_DEADLINE_MS = 5_000;
const timedOut = Symbol('bridge deadline');

/** Race only bridge work: late settlement is observed but never resumes pairing state changes. */
function bridgeBudget(deps: PairDeps): <T>(operation: () => Promise<T>) => Promise<T | typeof timedOut> {
  const duration = deps.bridgeDeadlineMs ?? PAIR_BRIDGE_DEADLINE_MS;
  const end = Date.now() + Math.max(0, Number.isFinite(duration) ? duration : PAIR_BRIDGE_DEADLINE_MS);
  return async <T>(operation: () => Promise<T>): Promise<T | typeof timedOut> => {
    const remaining = end - Date.now();
    if (remaining <= 0) return timedOut;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const work = operation();
    try {
      return await Promise.race([
        work,
        new Promise<typeof timedOut>(resolve => { timer = setTimeout(() => resolve(timedOut), remaining); }),
      ]);
    } finally { if (timer !== undefined) clearTimeout(timer); }
  };
}

// ---------------------------------------------------------------------------
// State file
// ---------------------------------------------------------------------------

/** Honest store states for the pair control path, the same rule
 * `readOwnerPairPending` applies to this file: 'ok' a readable file, 'missing'
 * a verified-absent one (emptyState is fact — nothing was ever written), and
 * 'unavailable' a file that exists but cannot be read or parsed — a pending
 * YES wait or an auto-invite guard it may be hiding stays unknown, never an
 * empty state passed off as fact and never a guard reset that re-invites. */
export type PairStateRead =
  | { status: 'ok' | 'missing'; state: PairState }
  | { status: 'unavailable' };

function emptyState(): PairState { return { pending: null, lastStartAt: null, autoOff: false, autoUnanswered: 0 }; }

export function readPairState(configDir: string): PairStateRead {
  const file = join(configDir, 'comms', OWNER_PAIR_STATE_FILE);
  let text: string;
  try { text = readFileSync(file, 'utf8'); }
  catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { status: 'missing', state: emptyState() }
      : { status: 'unavailable' };
  }
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return { status: 'unavailable' }; }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { status: 'unavailable' };
  const record = raw as Record<string, unknown>;
  return { status: 'ok', state: { pending: parsePendingRecord(record.pending),
    lastStartAt: Number.isFinite(record.lastStartAt) ? record.lastStartAt as number : null, autoOff: record.autoOff === true,
    autoUnanswered: Number.isInteger(record.autoUnanswered) && (record.autoUnanswered as number) >= 0 ? record.autoUnanswered as number : 0 } };
}

function atomicWrite(file: string, text: string, mode: number): void {
  mkdirSync(join(file, '..'), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, text, { mode });
  chmodSync(temp, mode);
  renameSync(temp, file);
}

function writePairState(configDir: string, state: PairState): void {
  atomicWrite(join(configDir, 'comms', OWNER_PAIR_STATE_FILE), JSON.stringify(state), 0o600);
}

// ---------------------------------------------------------------------------
// agent-network.toml: add or remove the iMessage identity under [mason] / [team]
// ---------------------------------------------------------------------------

type Section = 'mason' | 'team';
const read = (section: Section, text: string): TeamIdentity[] => (section === 'mason' ? parseMasonIdentities(text) : parseTeamIdentities(text));
const sameList = (a: TeamIdentity[], b: TeamIdentity[]): boolean => a.length === b.length && a.every((x, i) => x.channel === b[i]!.channel && x.id === b[i]!.id);
const HEADER = /^\s*\[([^\]\n]+)\]\s*(#.*)?$/;

/** Line range [start, end) of `[section]`'s body, or null. */
function bodyOf(lines: string[], section: Section): { header: number; end: number } | null {
  const header = lines.findIndex(l => HEADER.exec(l)?.[1]?.trim() === section);
  if (header < 0) return null;
  let end = lines.length;
  for (let i = header + 1; i < lines.length; i++) if (HEADER.test(lines[i]!)) { end = i; break; }
  return { header, end };
}

/** The text with the iMessage identity added to `[section]`, or null when that cannot be done safely. */
export function withIdentity(text: string, section: Section, id: string): string | null {
  const before = read(section, text);
  if (before.some(x => x.channel === 'imessage')) return null;
  const element = `{ channel = "imessage", id = ${JSON.stringify(id)} }`;
  const lines = text.split('\n');
  const body = bodyOf(lines, section);
  if (!body) {
    lines.push(...(text === '' || text.endsWith('\n') ? [] : ['']), '', `[${section}]`, `identities = [${element}]`, '');
  } else {
    const at = lines.findIndex((l, i) => i > body.header && i < body.end && /^\s*identities\s*=\s*\[/.test(l));
    if (at >= 0) lines[at] = lines[at]!.replace(/^(\s*identities\s*=\s*\[)/, `$1${element}, `);
    else lines.splice(body.header + 1, 0, `identities = [${element}]`);
  }
  const next = lines.join('\n');
  // Every existing identity must survive, in order, with ours added.
  const after = read(section, next);
  return sameList(after, [{ channel: 'imessage', id } as TeamIdentity, ...before]) ? next : null;
}

/** The text with every iMessage identity removed from `[section]`, or null when that cannot be done safely. */
export function withoutIdentity(text: string, section: Section): string | null {
  const before = read(section, text);
  const keep = before.filter(x => x.channel !== 'imessage');
  if (keep.length === before.length) return text;
  const lines = text.split('\n');
  const body = bodyOf(lines, section);
  if (!body) return null;
  const inline = /\{[^{}\n]*channel\s*=\s*"imessage"[^{}\n]*\}\s*,?/;
  for (let i = body.header + 1; i < body.end; i++) lines[i] = lines[i]!.replace(inline, '');
  // A trailing comma left behind is valid TOML; the result must parse to exactly the kept identities.
  const next = lines.join('\n');
  try { parse(next); } catch { return null; }
  return sameList(read(section, next), keep) ? next : null;
}

function writeNetwork(configDir: string, edit: (text: string, section: Section) => string | null, sections: Section[]): boolean {
  const file = join(configDir, 'agent-network.toml');
  let text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  for (const section of sections) {
    const next = edit(text, section);
    if (next === null) return false;
    text = next;
  }
  atomicWrite(file, text, existsSync(file) ? statSync(file).mode & 0o600 || 0o600 : 0o600);
  return true;
}

// ---------------------------------------------------------------------------
// Start, check, status, unpair
// ---------------------------------------------------------------------------

const boundHandle = (configDir: string): string | undefined => loadOwnerThreadSettings(configDir).owners.imessage;

export function readOwnerPairStatus(configDir: string, now: number = Date.now()): OwnerPairStatusV1 {
  const bound = boundHandle(configDir);
  if (bound) {
    const confirmed = readCommsLimits(configDir).state === 'confirmed';
    return { schema: 'owner-pair.status.v1', state: 'paired', line: `paired (${mask(bound)})`, confirmed };
  }
  const read = readPairState(configDir);
  if (read.status === 'unavailable') {
    return { schema: 'owner-pair.status.v1', state: 'unknown', line: 'pairing state unreadable' };
  }
  const { pending, autoUnanswered } = read.state;
  if (pending && pending.expiresAt <= now) return { schema: 'owner-pair.status.v1', state: 'not-paired', line: 'not paired (invitation expired)' };
  if (pending) return { schema: 'owner-pair.status.v1', state: 'waiting', line: `waiting for YES (sent to ${pending.handles.length})`, since: new Date(pending.startedAt).toISOString(), sent: pending.handles.length };
  return { schema: 'owner-pair.status.v1', state: 'not-paired',
    line: autoUnanswered >= PAIR_AUTO_MAX_UNANSWERED ? `not paired (automatic invitations stopped after ${PAIR_AUTO_MAX_UNANSWERED} unanswered; run phm owner pair imessage)` : 'not paired' };
}

const starts = new Map<string, Promise<PairStartResult>>();

/** Send the one pairing text to each own handle (cap 4) and record one pending pair. `auto` is the self-tick: at most one start per install (any earlier start is too-soon). Overlapping starts for one config directory share one attempt. */
export async function startOwnerPair(deps: PairDeps, input: { handle?: string; auto?: boolean } = {}): Promise<PairStartResult> {
  const explicit = input.handle?.trim();
  if (explicit !== undefined && !IMESSAGE_HANDLE_RE.test(explicit)) return { status: 'bad-handle' };
  const key = resolve(deps.configDir);
  const existing = starts.get(key);
  if (existing) return existing;
  const attempt = startOwnerPairAttempt(deps, input);
  starts.set(key, attempt);
  try { return await attempt; } finally { starts.delete(key); }
}

async function startOwnerPairAttempt(deps: PairDeps, input: { handle?: string; auto?: boolean } = {}): Promise<PairStartResult> {
  const now = clock(deps);
  if (boundHandle(deps.configDir)) return { status: 'already-paired' };
  const stateRead = readPairState(deps.configDir);
  if (stateRead.status === 'unavailable') return { status: 'state-unavailable' };
  const state = stateRead.state;
  const explicit = input.handle?.trim();
  if (explicit !== undefined && !IMESSAGE_HANDLE_RE.test(explicit)) return { status: 'bad-handle' };
  const live = state.pending && state.pending.expiresAt > now ? state.pending : null;
  if (live && (explicit === undefined || live.handles.some(h => h.toLowerCase() === explicit.toLowerCase()))) return { status: 'already-pending' };
  if (input.auto && state.autoUnanswered >= PAIR_AUTO_MAX_UNANSWERED) return { status: 'auto-stopped' };
  if (input.auto && (state.autoOff || state.lastStartAt !== null)) return { status: 'too-soon' };

  const budget = bridgeBudget(deps);
  // --handle narrows to one; otherwise every own handle found is Mason's.
  const discovered = explicit !== undefined ? [explicit] : await budget(() => deps.bridge.ownHandles());
  if (discovered === timedOut) return { status: 'messages-unreadable' };
  const targets = [...new Map(discovered.map(h => [h.toLowerCase(), h])).values()].slice(0, PAIR_MAX_HANDLES);
  if (targets.length === 0) return { status: 'none-found' };
  const afterRowId = await budget(() => deps.bridge.baseline());
  if (afterRowId === null || afterRowId === timedOut || !Number.isSafeInteger(afterRowId) || afterRowId < 0) return { status: 'messages-unreadable' };
  const sent: string[] = [];
  let uncertainSend = false;
  for (const handle of targets) {
    const during = readPairState(deps.configDir);
    if (input.auto && during.status !== 'unavailable' && during.state.autoOff) return { status: 'too-soon' };
    let result: boolean | typeof timedOut;
    try { result = await budget(() => deps.bridge.send(handle, PAIR_TEXT)); }
    catch { /* A failed destination must not discard other deliveries. */ continue; }
    if (result === timedOut) { uncertainSend = true; break; }
    if (result) sent.push(handle);
  }
  // An unpair during the last send must win over this attempt’s persistence.
  const afterSend = readPairState(deps.configDir);
  if (input.auto && afterSend.status !== 'unavailable' && afterSend.state.autoOff) return { status: 'too-soon' };
  if (sent.length === 0) {
    // Delivery may still happen after the deadline. Suppress automatic retries.
    if (uncertainSend) writePairState(deps.configDir, { ...state, lastStartAt: now });
    return uncertainSend ? { status: 'send-failed', uncertainSend: true } : { status: 'send-failed' };
  }
  writePairState(deps.configDir, { pending: { handles: sent, startedAt: now, expiresAt: now + PAIR_TTL_MS, afterRowId }, lastStartAt: now, autoOff: false,
    autoUnanswered: input.auto ? state.autoUnanswered : 0 });
  return { status: 'pending', handles: sent, since: now, ...(uncertainSend ? { uncertainSend: true as const } : {}) };
}

/** A row that counts as the owner's YES: in a pending handle's chat, exactly YES, never the pairing text itself. */
const isYes = (m: PairInbound): boolean => m.text.trim().toUpperCase() === 'YES' && m.text.trim() !== PAIR_TEXT;

/** Look for a YES in a pending own handle's chat. The first handle to say it binds; everything else binds nothing. */
export async function checkOwnerPair(deps: PairDeps): Promise<PairCheckResult> {
  const now = clock(deps);
  const stateRead = readPairState(deps.configDir);
  if (stateRead.status === 'unavailable') return { status: 'state-unavailable' };
  const state = stateRead.state;
  const pending = state.pending;
  if (!pending) return { status: 'none' };
  if (pending.expiresAt <= now) { writePairState(deps.configDir, { ...state, pending: null }); return { status: 'expired' }; }
  let inbound: PairInbound[] | null | typeof timedOut;
  try { inbound = await bridgeBudget(deps)(() => deps.bridge.replies(pending.afterRowId, pending.handles)); }
  catch { return { status: 'unreadable' }; }
  const replyTime = clock(deps);
  if (pending.expiresAt <= replyTime) {
    const current = readPairState(deps.configDir);
    if (current.status !== 'unavailable') {
      const p = current.state.pending;
      if (p && p.startedAt === pending.startedAt && p.expiresAt === pending.expiresAt && p.afterRowId === pending.afterRowId
        && p.handles.length === pending.handles.length && p.handles.every((h, i) => h === pending.handles[i])) {
        writePairState(deps.configDir, { ...current.state, pending: null });
      }
    }
    return { status: 'expired' };
  }
  if (inbound === null || inbound === timedOut) return { status: 'unreadable' };
  // Another poll, unpair, or explicit pairing may have changed this operation while
  // Messages was being read. Never consume a reply or write a cursor for that state.
  const current = readPairState(deps.configDir);
  if (current.status === 'unavailable') return { status: 'state-unavailable' };
  const active = current.state.pending;
  if (!active || current.state.autoOff || active.startedAt !== pending.startedAt || active.expiresAt !== pending.expiresAt
    || active.afterRowId !== pending.afterRowId || active.handles.length !== pending.handles.length
    || active.handles.some((handle, i) => handle !== pending.handles[i])) {
    return { status: active ? 'waiting' : 'none' };
  }
  const own = new Set(active.handles.map(h => h.toLowerCase()));
  // Rows at or before the send are older than the pairing; only the chats with pending own handles count.
  const mine = inbound.filter(m => m.rowid > active.afterRowId && own.has(m.handle.toLowerCase())).sort((a, b) => a.rowid - b.rowid);
  const yes = mine.find(isYes);
  if (!yes) {
    const top = mine.reduce((max, m) => Math.max(max, m.rowid), active.afterRowId);
    if (top > active.afterRowId) writePairState(deps.configDir, { ...current.state, pending: { ...active, afterRowId: top } });
    return { status: 'waiting' };
  }
  const handle = active.handles.find(h => h.toLowerCase() === yes.handle.toLowerCase())!;
  return bindOwnerHandle(deps.configDir, handle, current.state, () => new Date(replyTime));
}

async function bindOwnerHandle(configDir: string, handle: string, state: PairState, at: () => Date): Promise<PairCheckResult> {
  // An existing iMessage owner is never overwritten.
  if (!boundHandle(configDir)) {
    const done = writeNetwork(configDir, (text, section) => withIdentity(text, section, handle), ['team', 'mason']);
    if (!done) return { status: 'waiting' };
  }
  writePairState(configDir, { ...state, pending: null, autoUnanswered: 0 });
  // A YES from an own handle is the owner's proof. The confirmation goes through the owner-gated
  // route's handler-level function, which stays the only caller of the confirm writer. Loaded on
  // demand: the web layer is heavy and the self-tick needs it only here.
  if (readCommsLimits(configDir).state === 'confirmed') return { status: 'bound', confirmed: true };
  const { confirmCommsForOwnerProof } = await import('../web/comms-confirm-route.js');
  const result = confirmCommsForOwnerProof(configDir, at());
  if (result.ok) return { status: 'bound', confirmed: true };
  return { status: 'bound', confirmed: false, reason: `not confirmed (${result.reason}): confirm in the desktop Comms panel, or set confirmedByMason = true in ~/.ashlr/comms.toml` };
}

/** Remove only the iMessage binding from [mason] and [team], and drop any pending pair. */
export function unpairOwner(configDir: string): { status: 'unpaired' | 'not-paired' | 'failed' } {
  const stateRead = readPairState(configDir);
  if (stateRead.status === 'unavailable') return { status: 'failed' };
  const state = stateRead.state;
  const wasBound = boundHandle(configDir) !== undefined;
  if (wasBound && !writeNetwork(configDir, (text, section) => withoutIdentity(text, section), ['mason', 'team'])) return { status: 'failed' };
  writePairState(configDir, { pending: null, lastStartAt: state.lastStartAt, autoOff: true, autoUnanswered: state.autoUnanswered });
  return { status: wasBound || state.pending ? 'unpaired' : 'not-paired' };
}

const sentLine = (n: number): string => `sent to ${n} handle${n === 1 ? '' : 's'}, waiting for YES`;

export interface PairTickReport { action: 'none' | 'started' | 'waiting' | 'bound' | 'expired'; detail: string }

/**
 * One self-tick step (apply mode, iMessage on): no binding and no pending pair
 * starts one, at most once per install; while pending it looks for the YES.
 * An invitation that expires unanswered sets autoOff and is never re-sent
 * automatically. After that, only an explicit `phm owner pair imessage` sends.
 */
export async function pairTick(deps: PairDeps): Promise<PairTickReport> {
  if (boundHandle(deps.configDir)) return { action: 'none', detail: 'paired' };
  const stateRead = readPairState(deps.configDir);
  // A damaged state file may be hiding a pending YES wait or an auto-invite
  // guard; the tick waits rather than risk a second invitation or a clobber.
  if (stateRead.status === 'unavailable') {
    return { action: 'waiting', detail: 'pairing state unreadable; YES cannot currently be checked' };
  }
  let expired = false;
  if (stateRead.state.pending) {
    const checked = await checkOwnerPair(deps);
    if (checked.status === 'bound') return { action: 'bound', detail: checked.confirmed ? 'paired and confirmed' : `paired; ${checked.reason ?? 'not confirmed'}` };
    if (checked.status === 'unreadable') return { action: 'waiting', detail: 'Messages replies are unreadable; YES cannot currently be checked' };
    if (checked.status === 'state-unavailable') return { action: 'waiting', detail: 'pairing state unreadable; YES cannot currently be checked' };
    if (checked.status !== 'expired') {
      const pendingRead = readPairState(deps.configDir);
      return pendingRead.status === 'unavailable'
        ? { action: 'waiting', detail: 'pairing state unreadable; YES cannot currently be checked' }
        : { action: 'waiting', detail: sentLine(pendingRead.state.pending?.handles.length ?? 0) };
    }
    expired = true;
    const after = readPairState(deps.configDir);
    if (after.status === 'unavailable') return { action: 'waiting', detail: 'pairing state unreadable; YES cannot currently be checked' };
    // The one automatic invitation went unanswered: stop texting. Only an explicit pair sends again.
    writePairState(deps.configDir, { ...after.state, pending: null, autoOff: true, autoUnanswered: after.state.autoUnanswered + 1 });
    return { action: 'expired', detail: 'no YES within 24 h; automatic pairing stopped. Run phm owner pair imessage to try again' };
  }
  const started = await startOwnerPair(deps, { auto: true });
  if (started.status === 'pending') return { action: 'started', detail: sentLine(started.handles.length) };
  if (started.status === 'send-failed' && started.uncertainSend) {
    return { action: 'none', detail: 'send-failed; invitation delivery is uncertain; automatic retry deferred' };
  }
  if (started.status === 'state-unavailable') return { action: 'waiting', detail: 'pairing state unreadable; automatic invitation not sent' };
  return { action: expired ? 'expired' : 'none', detail: started.status };
}

// ---------------------------------------------------------------------------
// The real loopback bridge
// ---------------------------------------------------------------------------

/** Scoped to one destination in memory only; nothing is written to config. */
const scoped = (cfg: AshlrConfig, handle: string): AshlrConfig => ({ ...cfg, comms: { ...cfg.comms, enabled: true, imessageHandle: handle } });

export function loopbackPairBridge(cfg: AshlrConfig): PairBridge {
  return {
    async ownHandles() {
      const configured = cfg.comms?.imessageHandle?.trim();
      const found = await detectOwnIMessageHandles();
      const all = configured && IMESSAGE_HANDLE_RE.test(configured) ? [configured, ...found] : found;
      return [...new Map(all.map(h => [h.toLowerCase(), h])).values()];
    },
    async baseline() { const r = await readMaxRowId(); return r.ok ? r.rowid : null; },
    async send(handle, text) { return (await sendIMessage(text, scoped(cfg, handle), handle)).ok; },
    async replies(afterRowId, handles) { return (await pollPairReplies(afterRowId, handles)) ?? null; },
  };
}
