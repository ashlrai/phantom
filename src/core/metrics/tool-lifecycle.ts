/**
 * tool-lifecycle.ts — the Verse producer for the `tool.called` telemetry kind.
 *
 * `metrics/events.jsonl` carries `tool.called` rows (`tool, ok, ms?`) and the
 * `toolCalledBacklogItems` improvement feed reads them — but nothing ever
 * wrote them outside the manual `phm metrics record` command, so the feed's
 * designed per-tool failure channel saw an empty journal. This module closes
 * that gap. On resident daemon ticks (the `tool-telemetry-sync` off-tick job,
 * gated on `foundry.selfImprove`) it folds the tail of the Verse session
 * event logs (`~/.ashlr/verse/sessions/<id>.events.jsonl` and their
 * `.events.archive.jsonl` whole-turn archives) into `tool.called` telemetry
 * inputs and appends them with `recordEvent`.
 *
 * THE RULES, and why:
 *   - PAIRED CALLS ONLY. A `tool.called` row needs a verdict: the Verse
 *     adapters emit `tool-use` (turnId, toolUseId, name) followed by
 *     `tool-result` (same ids, isError) for every observed call. A use with
 *     no result in the scanned window — a killed turn, a tail cut between
 *     the pair — has unknown ok and produces no row; a result with no use
 *     in the window names no tool and produces no row either. Pairs match
 *     on (turnId, toolUseId) inside one file: whole turns move to the
 *     archive together, so a pair never splits across the two logs.
 *   - RECORDED ATTRIBUTION ONLY. `agent` is the session record's `engine`
 *     (claude/codex/grok/local/devin as the store validated it) and `model`
 *     its `model`; a session whose record is missing or fails validation
 *     still contributes its calls under `agent: 'unknown'` — the events are
 *     real evidence even when the record cannot be read. Arguments and
 *     outputs never leave the log: only the tool name, the ok verdict and
 *     the measured duration are emitted, so `input`/`output` payloads —
 *     which can carry file contents — are structurally excluded.
 *   - ts IS THE ATTEMPT STAMP. The row's `ts` is the `tool-use` event's own
 *     `at`, normalized to ISO; an unparseable stamp skips the call rather
 *     than guessing a time. `ms` is result.at minus use.at, emitted only
 *     when both stamps parse and the result is not earlier than the use.
 *   - FIRST-WRITE-WINS DEDUP ON CONTENT. `recordEvent` mints fresh row ids,
 *     so the dedup key is the emitted content — kind, session, ts, tool,
 *     verdict and duration — making a replayed fold a no-op. An unreadable
 *     telemetry journal fails closed with `telemetry-unreadable` and no
 *     writes, the same rule the sibling syncs apply.
 *   - BOUNDED SCANS. Each pass reads at most TOOL_TELEMETRY_MAX_LOG_FILES
 *     event logs — hottest mtime first — each through a
 *     TOOL_TELEMETRY_LOG_TAIL_BYTES tail read, and emits at most
 *     TOOL_TELEMETRY_MAX_CANDIDATES rows. Calls older than the tail window
 *     of an untouched log are missed evidence, the same bounded-loss trade
 *     every tail fold in this directory makes; the 7-day consumer window
 *     makes stale misses immaterial.
 */
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { readLedgerTail, type LedgerTailRead } from '../router/outcomes.js';
import { defaultVerseRoot } from '../verse/preferences.js';
import { isValidSessionId, readOutcomeManagerSessionMetadata } from '../verse/session-store.js';
import { isPlainRecord, parseLedgerTs } from './loop.js';
import {
  readTelemetry, recordEvent,
  type TelemetryEvent, type TelemetryInput,
} from './telemetry.js';

/** Event logs scanned per pass, hottest mtime first. */
export const TOOL_TELEMETRY_MAX_LOG_FILES = 64;
/** Newest bytes read per event log (hot log and archive each). */
export const TOOL_TELEMETRY_LOG_TAIL_BYTES = 512 * 1024;
/** Rows emitted per pass; overflow is counted, not silently dropped. */
export const TOOL_TELEMETRY_MAX_CANDIDATES = 4_000;
/** Verse turn/tool ids are engine-generated; cap defensively before pairing. */
const MAX_PAIR_ID_CHARS = 512;
const MAX_TOOL_NAME_CHARS = 500;

const SESSIONS_DIR = 'sessions';
const EVENTS_SUFFIX = '.events.jsonl';
const ARCHIVE_SUFFIX = '.events.archive.jsonl';

export interface ToolCallCandidate {
  kind: 'tool.called';
  sessionId: string;
  agent: string;
  model?: string;
  ts: string;
  tool: string;
  ok: boolean;
  ms?: number;
}

export interface ToolCallFold {
  candidates: ToolCallCandidate[];
  /** tool-use events seen. */
  uses: number;
  /** tool-result events seen. */
  results: number;
  /** uses that found no result inside this file's window. */
  unpaired: number;
  /** result rows whose isError was not a boolean — unusable verdicts. */
  invalidResults: number;
}

function pairKey(turnId: string, toolUseId: string): string {
  return JSON.stringify([turnId, toolUseId]);
}

function boundedId(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_PAIR_ID_CHARS
    ? value : null;
}

interface UseRow { atMs: number; atIso: string; name: string }
interface ResultRow { ok: boolean; atMs: number | null }

/**
 * Fold one event-log text into `tool.called` candidates. Pure: no I/O, no
 * clock, never throws — malformed lines and non-tool events are skipped.
 * `attribution` supplies the recorded session id/agent/model; `agent` must
 * already be resolved ('unknown' when the session record could not be read).
 */
export function foldVerseToolCallEvents(
  text: string,
  attribution: { sessionId: string; agent: string; model?: string },
): ToolCallFold {
  const uses = new Map<string, UseRow>();
  const results = new Map<string, ResultRow>();
  const fold: ToolCallFold = { candidates: [], uses: 0, results: 0, unpaired: 0, invalidResults: 0 };
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let row: unknown;
    try { row = JSON.parse(line); } catch { continue; }
    if (!isPlainRecord(row)) continue;
    const type = row['type'];
    if (type !== 'tool-use' && type !== 'tool-result') continue;
    const turnId = boundedId(row['turnId']);
    const toolUseId = boundedId(row['toolUseId']);
    if (turnId === null || toolUseId === null) continue;
    const key = pairKey(turnId, toolUseId);
    if (type === 'tool-use') {
      fold.uses++;
      if (uses.has(key)) continue; // first occurrence wins; ids are unique per call
      const name = typeof row['name'] === 'string' ? row['name'].trim() : '';
      if (!name || name.length > MAX_TOOL_NAME_CHARS) continue;
      const atMs = parseLedgerTs(row['at']);
      if (atMs === null) continue; // no honest timestamp — the call cannot be placed
      uses.set(key, { atMs, atIso: new Date(atMs).toISOString(), name });
      continue;
    }
    fold.results++;
    if (results.has(key)) continue;
    if (typeof row['isError'] !== 'boolean') { fold.invalidResults++; continue; }
    results.set(key, { ok: !row['isError'], atMs: parseLedgerTs(row['at']) });
  }
  for (const [key, use] of uses) {
    const result = results.get(key);
    if (result === undefined) { fold.unpaired++; continue; }
    const candidate: ToolCallCandidate = {
      kind: 'tool.called',
      sessionId: attribution.sessionId,
      agent: attribution.agent,
      ...(attribution.model !== undefined ? { model: attribution.model } : {}),
      ts: use.atIso,
      tool: use.name,
      ok: result.ok,
    };
    if (result.atMs !== null && result.atMs >= use.atMs) {
      candidate.ms = Math.round(result.atMs - use.atMs);
    }
    fold.candidates.push(candidate);
  }
  return fold;
}

export interface ToolTelemetrySyncOptions {
  /** Verse root; defaults to ~/.ashlr/verse like the session engine. */
  verseDir?: string;
  /**
   * Test seam: session metadata keyed by session id. When absent the sync
   * reads each `<id>.json` record through readOutcomeManagerSessionMetadata;
   * an explicit map entry of `null` stands in for an unreadable record
   * (agent 'unknown'), and a missing key reads as no record.
   */
  sessionMetadata?: ReadonlyMap<string, { engine: string; model: string | null } | null>;
  maxLogFiles?: number;
  tailBytes?: number;
  maxCandidates?: number;
  signal?: AbortSignal;
}

export interface ToolTelemetrySyncResult {
  state: 'read' | 'missing' | 'unreadable' | 'not-dir' | 'telemetry-unreadable' | 'error';
  verseDir: string;
  sessions: number;
  filesScanned: number;
  filesTruncated: number;
  uses: number;
  results: number;
  unpaired: number;
  invalidResults: number;
  candidates: number;
  recorded: number;
  skippedRecorded: number;
  invalid: number;
  capped: number;
}

function emptyResult(state: ToolTelemetrySyncResult['state'], verseDir: string): ToolTelemetrySyncResult {
  return {
    state, verseDir, sessions: 0, filesScanned: 0, filesTruncated: 0,
    uses: 0, results: 0, unpaired: 0, invalidResults: 0,
    candidates: 0, recorded: 0, skippedRecorded: 0, invalid: 0, capped: 0,
  };
}

/**
 * The dedup key for first-write-wins: the emitted row's content. Two calls
 * in one session at the same millisecond on the same tool with the same
 * verdict and duration collapse to one — an undercount of truly identical
 * simultaneous calls, never a double-count.
 */
function dedupKey(e: TelemetryEvent | ToolCallCandidate): string {
  const ms = 'ms' in e && typeof e.ms === 'number' ? String(e.ms) : '-';
  const model = 'model' in e && typeof e.model === 'string' ? e.model : '-';
  return `tool.called|${e.sessionId}|${e.ts}|${'tool' in e ? e.tool : ''}|${'ok' in e ? (e.ok ? 'ok' : 'err') : ''}|${ms}|${model}`;
}

function existingKeys(events: readonly TelemetryEvent[]): Set<string> {
  const keys = new Set<string>();
  for (const e of events) {
    if (e.kind !== 'tool.called') continue;
    if (typeof e.tool !== 'string' || typeof e.ok !== 'boolean') continue;
    keys.add(dedupKey(e));
  }
  return keys;
}

interface LogFile { path: string; sessionId: string; mtimeMs: number }

function listEventLogs(sessionsDir: string, maxFiles: number): { files: LogFile[]; state: 'read' | 'missing' | 'unreadable' | 'not-dir' } {
  let names: string[];
  try {
    names = readdirSync(sessionsDir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return { files: [], state: code === 'ENOENT' ? 'missing' : code === 'ENOTDIR' ? 'not-dir' : 'unreadable' };
  }
  const byId = new Map<string, LogFile[]>();
  for (const name of names) {
    const archive = name.endsWith(ARCHIVE_SUFFIX);
    const suffix = archive ? ARCHIVE_SUFFIX : name.endsWith(EVENTS_SUFFIX) ? EVENTS_SUFFIX : null;
    if (suffix === null) continue;
    const id = name.slice(0, -suffix.length);
    if (!isValidSessionId(id)) continue;
    const path = join(sessionsDir, name);
    let mtimeMs: number;
    try {
      const st = statSync(path);
      if (!st.isFile()) continue;
      mtimeMs = st.mtimeMs;
    } catch { continue; }
    const list = byId.get(id) ?? [];
    list.push({ path, sessionId: id, mtimeMs });
    byId.set(id, list);
  }
  const files = [...byId.values()].flat()
    .sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path))
    .slice(0, maxFiles);
  return { files, state: 'read' };
}

/**
 * Refresh the `tool.called` telemetry channel from the Verse session event
 * logs. Runs inside the daemon's tool-telemetry-sync off-tick job; safe to
 * call any time. Never throws: directory problems come back as `state`, an
 * unreadable telemetry journal as `telemetry-unreadable` with no writes,
 * and per-event write failures as `invalid`.
 */
export async function syncToolCallTelemetry(
  opts: ToolTelemetrySyncOptions = {},
): Promise<ToolTelemetrySyncResult> {
  const verseDir = opts.verseDir ?? defaultVerseRoot();
  const sessionsDir = join(verseDir, SESSIONS_DIR);
  const maxFiles = Math.max(1, opts.maxLogFiles ?? TOOL_TELEMETRY_MAX_LOG_FILES);
  const tailBytes = Math.max(1024, opts.tailBytes ?? TOOL_TELEMETRY_LOG_TAIL_BYTES);
  const maxCandidates = Math.max(1, opts.maxCandidates ?? TOOL_TELEMETRY_MAX_CANDIDATES);
  try {
    const listed = listEventLogs(sessionsDir, maxFiles);
    if (listed.state !== 'read') return emptyResult(listed.state, verseDir);
    if (listed.files.length === 0) return emptyResult('read', verseDir);

    let seen: Set<string>;
    try {
      seen = existingKeys(readTelemetry());
    } catch {
      return { ...emptyResult('read', verseDir), state: 'telemetry-unreadable' };
    }

    const metaCache = new Map<string, { engine: string; model: string | null } | null>();
    const result = emptyResult('read', verseDir);
    result.sessions = new Set(listed.files.map((f) => f.sessionId)).size;
    for (const file of listed.files) {
      if (opts.signal?.aborted) break;
      const read: LedgerTailRead = await readLedgerTail(file.path, tailBytes);
      if (read.state !== 'read') continue;
      if (read.truncated) result.filesTruncated++;
      result.filesScanned++;

      let meta = metaCache.get(file.sessionId);
      if (meta === undefined) {
        if (opts.sessionMetadata !== undefined) {
          meta = opts.sessionMetadata.get(file.sessionId) ?? null;
        } else {
          const record = readOutcomeManagerSessionMetadata(file.sessionId, verseDir);
          meta = record === null ? null : { engine: record.engine, model: record.model };
        }
        metaCache.set(file.sessionId, meta);
      }
      const attribution = {
        sessionId: file.sessionId,
        agent: meta?.engine ?? 'unknown',
        ...(meta?.model ? { model: meta.model } : {}),
      };
      const fold = foldVerseToolCallEvents(read.text, attribution);
      result.uses += fold.uses;
      result.results += fold.results;
      result.unpaired += fold.unpaired;
      result.invalidResults += fold.invalidResults;
      for (const candidate of fold.candidates) {
        if (result.candidates >= maxCandidates) { result.capped++; continue; }
        result.candidates++;
        const key = dedupKey(candidate);
        if (seen.has(key)) { result.skippedRecorded++; continue; }
        const input: TelemetryInput = {
          kind: 'tool.called',
          sessionId: candidate.sessionId,
          agent: candidate.agent,
          ...(candidate.model !== undefined ? { model: candidate.model } : {}),
          ts: candidate.ts,
          tool: candidate.tool,
          ok: candidate.ok,
          ...(candidate.ms !== undefined ? { ms: candidate.ms } : {}),
        };
        try {
          recordEvent(input);
          seen.add(key);
          result.recorded++;
        } catch {
          result.invalid++;
        }
      }
    }
    return result;
  } catch {
    return emptyResult('error', verseDir);
  }
}
