/**
 * RQ-PHX-TEAMMATETEXTS25: local inbox for allowlisted non-Mason iMessage
 * senders (teammates like Dot / "Ashlr.").
 *
 * The intake bridge keeps its contract: the verified Mason handle is receipted
 * to MASON-INBOX.md and the chief-of-staff queue. An allowlisted handle that is
 * NOT Mason used to be counted and dropped; now it is appended here:
 *
 *   recordTeammateText(msg)          - append one line to
 *     <imessageStateDir>/teammates.jsonl, dir 0700, file 0600.
 *   readTeammateTexts(opts)          - unanswered texts, newest last, each with
 *     its age in minutes; malformed lines flag `degraded`, never an error.
 *     The bounded tail read also reports `skipped` (damaged rows dropped)
 *     and `windowed` (older records beyond the cap unobserved), so a
 *     partial read never passes as the store's whole pending set.
 *   markTeammateTextsAnswered(rowids) - append `{answered:<rowid>}` markers to
 *     the same file; readTeammateTexts hides them unless includeAnswered.
 *   senderIdFor(handle)              - `imessage:<sha256-16>`; the raw handle is
 *     never stored. Shared by the channel envelope's verifiedSenderId, so it
 *     lives in this leaf module and the bridge re-exports it.
 *
 * Text is scrubSecrets'd and capped at 2000 chars before it is written. Nothing
 * here sends a reply and nothing reaches MASON-INBOX.md, the queue or the bus.
 * Every entry point never throws.
 */

import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { imessageStateDir } from '../integrations/imessage.js';
import { readPrivateFileTailCapped } from '../verse/preferences.js';
import { scrubSecrets } from '../util/scrub.js';

const TEAMMATES_FILE = 'teammates.jsonl';
const TEXT_CAP = 2_000;

/** Stable, non-reversible-at-a-glance sender id so handles stay out of stored records. */
export function senderIdFor(handle: string): string {
  return `imessage:${createHash('sha256').update(handle.trim().toLowerCase()).digest('hex').slice(0, 16)}`;
}

/**
 * Chunked patch-transfer frame markers (imessage-patch-transfer.ts). The
 * marker list lives in this leaf module so the intent classifier and the
 * transfer's own parser share one definition without an import cycle.
 */
export const PATCH_FRAME_MARKERS = ['PATCH-BEGIN', 'PATCH-PART', 'PATCH-END'] as const;

/** True for any text that opens with a protocol marker (even a malformed one). */
export function isPatchFrameText(text: string): boolean {
  return typeof text === 'string' && PATCH_FRAME_MARKERS.some((m) => text === m || text.startsWith(`${m} `));
}

export type TeammateSourceState = 'healthy' | 'missing' | 'degraded';

/** Only direct requests naming a work product qualify for fleet dispatch. */
function isActionableRequest(text: string): boolean {
  const request = text.trim().replace(/^(?:(?:can|could|would) you\s+(?:please\s+)?|please\s+|(?:i )?need you to\s+)/i, '');
  const match = /^(?:review\s+|draft\s+(?:(?:a|the)\s+)?(?:spec(?:ification)?|report|test analysis)\s+(?:for|on|about)\s+|run\s+(?:(?:an?|the)\s+)?analysis\s+(?:on|of|for)\s+|queue\s+(?:(?:a|the)\s+)?job\s+(?:for|to)\s+|research\s+)(.+)/i.exec(request);
  if (!match) return false;
  const target = match[1].replace(/[?.!]+$/, '').trim();
  return /[\p{L}\p{N}]/u.test(target)
    && !/^(?:it|this|that|something|anything|things|status|the status)(?:\s+please)?$/i.test(target)
    && !/^(?:can|could|would|should|whether|if|what|how|why|when|is|was|are|were|complete|completed|ready|done)\b/i.test(target)
    && !/\b(?:is|was|looks?)\s+(?:ready|done|complete|good)\b/i.test(target);
}

/** Transfer frames, artifact chunks, diffs and task `RESULT <job> <token>` lines are protocol, never conversation. */
function isProtocolText(text: string): boolean {
  return isPatchFrameText(text) || /^.{0,80}\b(?:patch|artifact|chunk)\s+\d+\/\d+\b/i.test(text)
    || /^(?:diff --git |--- [ab/] |```)/.test(text) || /^\s*RESULT\s+\S+\s+\S+/.test(text);
}

/**
 * A statement worth one short confirmation: a handoff, authorization, receipt,
 * blocker, claim or coordination note. Short status lines and bare
 * acknowledgements are too thin to answer.
 */
function isSubstantiveUpdate(text: string): boolean {
  const body = text.trim();
  if (isProtocolText(body) || body.length < 48 || body.split(/\s+/).length < 8) return false;
  return /\b(?:hand(?:ing|ed)?[ -]?off|handoff|handover|authori[sz]\w*|receipt|received|delivered|block(?:ed|er|ers|ing)|claim(?:ed|ing|s)?|taking over|picked up|coordinat\w*|waiting on|depends on|released?)\b/i.test(body);
}

/** Pure acknowledgements cannot cause agent-to-agent acknowledgement loops. */
export function teammateNeedsReply(text: string): boolean {
  // Code chunks often contain question marks/requests as source literals. They are
  // artifacts to retain, never conversation requests to answer once per chunk.
  // PATCH-BEGIN/PART/END frames are transfer protocol, never conversation.
  if (isProtocolText(text)) return false;
  // Task protocol belongs to the fleet task ledger. Malformed, unmatched or quoted
  // TASK/RESULT frames must never become model replies or jobs; the check is
  // case-sensitive so lowercase prose such as "task list?" stays conversation.
  if (/^[\s>]*(?:RESULT|TASK)(?:\s|:|$)/m.test(text)) return false;
  return !/^\s*(ack(?:nowledged)?|thanks|thank you|received|noted|got it|ok(?:ay)?|👍)[.!\s]*$/i.test(text)
    && (/\?|\b(?:please|can you|could you|request(?:ing)?|need you|probe)\b/i.test(text) || isActionableRequest(text));
}

/** Dispatch explicit artifact work; keep privileged requests for leader review. */
export function classifyTeammateIntent(text: string, dispatchWork: true): 'ignore' | 'reply' | 'leader' | 'actionable' | 'acknowledge';
export function classifyTeammateIntent(text: string, dispatchWork?: false): 'ignore' | 'reply' | 'leader';
export function classifyTeammateIntent(text: string, dispatchWork = false): 'ignore' | 'reply' | 'leader' | 'actionable' | 'acknowledge' {
  // `acknowledge` is worker-only, like `actionable`: observers still see `ignore`.
  if (!teammateNeedsReply(text)) return dispatchWork && isSubstantiveUpdate(text) ? 'acknowledge' : 'ignore';
  if (/\b(?:approve|approval|authorize|authorise|permission|decision|decide|escalat\w*|leader|mason)\b/i.test(text)
      || /\b(?:deploy|ship|merge|delete|pay|buy|execute)\b/i.test(text)
      || /\b(?:to|then|and)\s+(?:release|remove|change)\b/i.test(text)) return 'leader';
  // Read-only observers retain their existing intent projection. Only the
  // approved worker opts into dispatch, without widening those API schemas.
  if (dispatchWork && isActionableRequest(text)) return 'actionable';
  if (/\b(?:please|can you|could you|need you to)\s+(?:release|remove|change|create|run)\b/i.test(text)) return 'leader';
  return 'reply';
}

export interface TeammateText {
  at: string;
  rowid: number;
  senderId: string;
  text: string;
  ageMinutes: number;
}

export interface TeammateRow {
  v?: unknown;
  at?: unknown;
  rowid?: unknown;
  senderId?: unknown;
  text?: unknown;
  answered?: unknown;
}

const file = (runsDir?: string): string => join(imessageStateDir(runsDir), TEAMMATES_FILE);
const validRowid = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
type TextRow = TeammateRow & { rowid: number; at: string; senderId: string; text: string };
const isTextRow = (r: TeammateRow): r is TextRow =>
  validRowid(r.rowid) && typeof r.at === 'string' && typeof r.senderId === 'string' && typeof r.text === 'string'
  && Number.isFinite(Date.parse(r.at));

/** Rows are ~200-2500 bytes each; 8 MiB keeps many thousand of the newest. */
const STORE_READ_BYTES = 8 * 1024 * 1024;

export function readRows(runsDir?: string): { rows: TeammateRow[]; state: TeammateSourceState; skipped?: number; windowed?: true } {
  const read = readPrivateFileTailCapped(file(runsDir), STORE_READ_BYTES);
  if (read === null) return { rows: [], state: 'missing' };
  let raw = read.text;
  let degraded = false;
  let skipped = 0;
  if (read.truncated) {
    // Torn first line is dropped; the newest rows (the only ones rowid
    // dedupe and unanswered-text reads ever need) live at the tail. The
    // window itself is reported as `windowed` below — older records were
    // never observed, so coverage is partial even on a clean tail.
    const firstBreak = raw.indexOf('\n');
    if (firstBreak < 0) degraded = true;
    raw = firstBreak < 0 ? '' : raw.slice(firstBreak + 1);
  }
  const rows: TeammateRow[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as unknown;
      if (row && typeof row === 'object' && !Array.isArray(row)) {
        const entry = row as TeammateRow;
        if (isTextRow(entry) || validRowid(entry.answered)) rows.push(entry);
        else { degraded = true; skipped += 1; }
      } else { degraded = true; skipped += 1; }
    } catch {
      degraded = true;
      skipped += 1;
    }
  }
  return { rows, state: degraded ? 'degraded' : 'healthy',
    ...(skipped > 0 ? { skipped } : {}),
    ...(read.truncated ? { windowed: true as const } : {}) };
}

function appendLines(lines: string[], runsDir?: string): void {
  const dir = imessageStateDir(runsDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = file(runsDir);
  appendFileSync(path, lines.map((l) => `${l}\n`).join(''), { mode: 0o600 });
  chmodSync(path, 0o600);
}

/**
 * Append one teammate text. Idempotent on rowid (a retry after a crash between
 * append and cursor write records nothing twice). Returns false on failure.
 */
export function recordTeammateText(
  msg: { rowid: number; handle: string; text: string },
  runsDir?: string,
  now?: Date,
): boolean {
  try {
    if (!validRowid(msg.rowid) || typeof msg.handle !== 'string' || !msg.handle.trim() || typeof msg.text !== 'string') return false;
    const { rows } = readRows(runsDir);
    if (rows.some((r) => r.rowid === msg.rowid)) return true;
    appendLines([JSON.stringify({
      v: 1,
      at: (now ?? new Date()).toISOString(),
      rowid: msg.rowid,
      senderId: senderIdFor(msg.handle),
      text: scrubSecrets(msg.text).slice(0, TEXT_CAP),
    })], runsDir);
    return true;
  } catch {
    return false;
  }
}

/** Unanswered teammate texts, newest last. Never throws; missing file is `missing`, bad lines are `degraded`. `skipped` counts the damaged rows the bounded read dropped and `windowed` marks a tail read that left older records unobserved — both absent on a clean, complete read, so `texts` is then the store's whole pending set. `contains` is the normalized needle every bus read's `--contains` produces (lowercase, whitespace collapsed, trimmed): a text keeps only when its own whitespace-collapsed lowercase form carries it, the same `busReadContainsMatch` rule applied to the raw stored text. `from` keeps only texts whose own `senderId` strictly equals it — the opaque `imessage:<hash>` token the read reports, never a resolvable agent label, so an unmatched value is an honest empty page, not a widened read. */
export function readTeammateTexts(opts: {
  runsDir?: string;
  sinceMs?: number;
  includeAnswered?: boolean;
  contains?: string;
  from?: string;
  now?: () => number;
} = {}): { sourceState: TeammateSourceState; texts: TeammateText[]; skipped?: number; windowed?: true } {
  try {
    const now = opts.now ?? (() => Date.now());
    const { rows, state, skipped, windowed } = readRows(opts.runsDir);
    const answered = new Set<number>();
    for (const r of rows) if (validRowid(r.answered)) answered.add(r.answered);
    const texts: TeammateText[] = [];
    for (const r of rows) {
      if (!isTextRow(r)) continue;
      if (!opts.includeAnswered && answered.has(r.rowid)) continue;
      const ageMs = now() - Date.parse(r.at);
      if (opts.sinceMs !== undefined && ageMs > opts.sinceMs) continue;
      if (opts.contains !== undefined && !r.text.toLowerCase().replace(/\s+/g, ' ').includes(opts.contains)) continue;
      if (opts.from !== undefined && r.senderId !== opts.from) continue;
      texts.push({
        at: r.at, rowid: r.rowid, senderId: r.senderId, text: r.text,
        ageMinutes: Math.max(0, Math.floor(ageMs / 60_000)),
      });
    }
    texts.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.rowid - b.rowid);
    return { sourceState: state, texts,
      ...(skipped !== undefined ? { skipped } : {}),
      ...(windowed !== undefined ? { windowed } : {}) };
  } catch {
    return { sourceState: 'degraded', texts: [] };
  }
}

/**
 * Mark rowids answered by appending marker lines. Only rowids that are recorded
 * and still unanswered count, so retries and typos report honestly. Returns the
 * number of markers written.
 */
export function markTeammateTextsAnswered(rowids: readonly number[], runsDir?: string, now?: Date): number {
  try {
    const want = new Set(rowids.filter(validRowid));
    if (want.size === 0) return 0;
    const { rows } = readRows(runsDir);
    const answered = new Set<number>();
    const present = new Set<number>();
    for (const r of rows) {
      if (validRowid(r.answered)) answered.add(r.answered);
      if (isTextRow(r)) present.add(r.rowid);
    }
    const fresh = [...want].filter((id) => present.has(id) && !answered.has(id));
    if (fresh.length === 0) return 0;
    const at = (now ?? new Date()).toISOString();
    appendLines(fresh.map((rowid) => JSON.stringify({ v: 1, answered: rowid, at })), runsDir);
    return fresh.length;
  } catch {
    return 0;
  }
}
