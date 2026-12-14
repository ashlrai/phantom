/**
 * The owner-pair status read — `readOwnerPairStatus`, the `owner-pair.status.v1`
 * projection `phm owner pair status --json`, `ashlr_comms_owner_pair` and
 * `fleet_owner_pair` serve — split from owner-pair.ts the same way
 * owner-pair-pending.ts was: a leaf module the MCP surfaces can import
 * without pulling that file's iMessage bridge, network-rewrite and
 * confirm-route edges into the Tier-1 authority closure. It holds only what
 * the read needs — the state-file read, the bound-handle lookup and the
 * status projection; the pairing writes, the YES check and the real bridge
 * stay in owner-pair.ts, which re-exports this surface so the pair commands
 * keep one import site.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readCommsLimits } from './comms-confirm.js';
import { loadOwnerThreadSettings } from './owner-channel.js';
import { OWNER_PAIR_STATE_FILE, parsePendingRecord, type PairPending } from './owner-pair-pending.js';

/** Automatic invitations that may expire unanswered before the self-tick stops until Mason pairs by hand. */
export const PAIR_AUTO_MAX_UNANSWERED = 2;

export interface PairState { pending: PairPending | null; lastStartAt: number | null; /** Set by unpair or by an unanswered automatic invitation: auto pairing sends at most once per install; after that only an explicit pair sends. */ autoOff: boolean;
  /** Automatic invitations that expired with no reply; at PAIR_AUTO_MAX_UNANSWERED the self-tick stops. A manual start or a bind resets it. */
  autoUnanswered: number }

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

const mask = (handle: string): string => `**${handle.slice(-2)}`;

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

export const boundHandle = (configDir: string): string | undefined => loadOwnerThreadSettings(configDir).owners.imessage;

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
