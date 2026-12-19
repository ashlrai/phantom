import { validateTokenEvidence } from '../run/token-evidence.js';
import { createHash } from "crypto";
/**
 * usage-source.ts — local-first UsageEvent collector (M5 observability).
 *
 * PRIVACY GUARDRAILS: reads ONLY token counts, model id, timestamp, and the
 * project path (decoded from the encoded dir name). Never reads or retains
 * message content, tool args/results, prompts, or completions. The on-disk
 * memo persists the same extracted fields — plus opaque provider message ids
 * and a sha256 fingerprint of transcript bytes — never transcript content.
 *
 * PERFORMANCE: streams line-by-line; skips files whose mtime is older than
 * sinceMs; tolerates malformed lines; never throws.
 */

import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import type { UsageEvent } from "../types.js";
import { collectCodexEvents } from "./codex-source.js";

// ---------------------------------------------------------------------------
// Public helpers
// ---------------------------------------------------------------------------

/** Absolute path to ~/.claude/projects (honors $HOME). */
export function claudeProjectsDir(): string {
  return path.join(os.homedir(), ".claude", "projects");
}

/**
 * Decode an encoded Claude Code project dir name back to an absolute path.
 *
 * Claude encodes the absolute path by replacing the leading `/` with a `-`
 * and then replacing every subsequent `/` with `-`. For example:
 *   '-Users-you-Desktop-foo' -> '/Users/you/Desktop/foo'
 *
 * This is lossy for path segments that naturally contain `-`, but we do
 * the best-effort reconstruction by:
 *   1. Stripping the leading `-`
 *   2. Re-prefixing with `/`
 *   3. Replacing remaining `-` with `/`
 *
 * The result is a plausible absolute path suitable for display/grouping.
 */
export function decodeProjectPath(dirName: string): string {
  // Remove leading dash (represents the leading `/` of an absolute path)
  const withoutLeadingDash = dirName.startsWith("-")
    ? dirName.slice(1)
    : dirName;
  // Re-add leading slash and replace dashes with path separators
  return "/" + withoutLeadingDash.replace(/-/g, "/");
}

/**
 * Collapse a real absolute path to the dash-normalized form Claude uses to
 * encode project dir names: every `/` AND every `-` becomes `-`.
 *
 * Both the real path '/Users/x/dev-tools/ashlr-hub' and its lossy decode
 * '/Users/x/dev/tools/ashlr/hub' normalize to the SAME string
 * '-Users-x-dev-tools-ashlr-hub'. That makes dashNormalize a reliable join key
 * between the index's REAL paths and the transcript's MANGLED decoded paths,
 * which recovers correct grouping/labels for any repo whose name has a dash.
 */
export function dashNormalize(absPath: string): string {
  return absPath.replace(/[/-]/g, "-");
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** Chunk size for the streaming reader (256 KiB — fewer readSync calls per GB). */
const READ_CHUNK = 256 * 1024;
/**
 * Hard cap on bytes scanned per transcript (256 MiB). Transcripts can be
 * hundreds of MB; this bounds worst-case work while still covering any
 * realistic session. Peak memory stays ~one chunk + one line regardless.
 */
const MAX_BYTES_PER_FILE = 256 * 1024 * 1024;

/**
 * Read a file line-by-line with BOUNDED memory, calling cb for each non-empty
 * line. Instead of readFileSync + split (which loads the whole file as a string
 * AND a full line array — pathological for 100+ MB transcripts), we pull fixed
 * 64 KiB chunks via fs.readSync and split on newline BYTES incrementally,
 * carrying a partial line across chunk boundaries. Splitting bytes (not decoded
 * chunks) keeps a multi-byte character that straddles two chunks intact, and
 * yields the exact byte offset of every line end. Peak memory is ~one chunk
 * plus one line.
 *
 * Starts at byte `start` (incremental re-reads of an append-only transcript).
 * `complete` is false only for a trailing line with no newline yet. Returns
 * the byte offset just past the last complete line plus the last
 * ≤TAIL_FINGERPRINT_BYTES bytes ending there (captured while scanning, so
 * the caller fingerprints the tail without a second open+read), or null when
 * the file could not be opened. Never throws.
 *
 * When `byteNeedle` is given, a line whose raw bytes do not contain it skips
 * the utf8 decode and the callback entirely — on a corpus where ~85% of
 * lines are non-assistant rows, this removes most of the decode work. The
 * needle must be pure ASCII so byte matching equals string matching (a
 * multi-byte UTF-8 sequence never produces an ASCII byte). Byte accounting
 * (`consumed`, the tail fingerprint window) is independent of the callback,
 * so skipped lines change nothing else.
 */
function eachLine(
  filePath: string,
  start: number,
  cb: (line: string, complete: boolean) => void,
  byteNeedle?: Buffer,
): { consumed: number; tail: Buffer } | null {
  let fd: number;
  try {
    fd = fs.openSync(filePath, "r");
  } catch {
    return null; // unreadable — skip silently
  }

  let consumed = start;
  // Pieces of the line still waiting for its newline. Kept as a list so a
  // multi-megabyte line costs one concat when it ends, not one per chunk.
  let carry: Buffer[] = [];
  // Rolling last ≤TAIL bytes of everything read so far (chunkTail), snapshotted
  // at each completed line end (tail): the tail always ends at `consumed`.
  let chunkTail = Buffer.alloc(0);
  let tail = Buffer.alloc(0);
  try {
    const chunk = Buffer.allocUnsafe(READ_CHUNK);
    let position = start;

    for (;;) {
      let n: number;
      try {
        n = fs.readSync(fd, chunk, 0, READ_CHUNK, position);
      } catch {
        break; // read error — stop, keep whatever we collected
      }
      if (n <= 0) break; // EOF
      position += n;

      const view = chunk.subarray(0, n);
      let from = 0;
      let nl: number;
      while ((nl = view.indexOf(0x0a, from)) !== -1) {
        const piece = view.subarray(from, nl);
        const bytes = carry.length > 0 ? Buffer.concat([...carry, piece]) : piece;
        carry = [];
        const wanted = byteNeedle === undefined || bytes.indexOf(byteNeedle) !== -1;
        const line = wanted ? bytes.toString("utf8").trim() : "";
        from = nl + 1;
        consumed = position - n + from;
        // Snapshot the ≤TAIL-byte window ending at this line end: bytes of the
        // chunk already read supply whatever view[0..from] cannot.
        const inView = view.subarray(Math.max(0, from - TAIL_FINGERPRINT_BYTES), from);
        tail = inView.length === TAIL_FINGERPRINT_BYTES
          ? Buffer.from(inView)
          : Buffer.concat([chunkTail, inView]).subarray(-TAIL_FINGERPRINT_BYTES);
        if (line.length > 0) cb(line, true);
      }
      // Copy: `chunk` is reused by the next read.
      if (from < n) carry.push(Buffer.from(view.subarray(from)));

      // Roll the ≤TAIL-byte window over the whole chunk; a partial trailing
      // line's bytes are before `consumed` once its newline arrives.
      chunkTail = n >= TAIL_FINGERPRINT_BYTES
        ? Buffer.from(view.subarray(n - TAIL_FINGERPRINT_BYTES))
        : Buffer.concat([chunkTail, view.subarray(0, n)]).subarray(-TAIL_FINGERPRINT_BYTES);

      // Bound total work per file.
      if (position >= MAX_BYTES_PER_FILE) break;
    }

    // Flush any trailing line without a newline.
    const lastBytes = Buffer.concat(carry);
    if (byteNeedle === undefined || lastBytes.indexOf(byteNeedle) !== -1) {
      const last = lastBytes.toString("utf8").trim();
      if (last.length > 0) cb(last, false);
    }
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore
    }
  }
  return { consumed, tail };
}

/** Extract a UsageEvent from a parsed JSONL line, or null if not applicable. */
function extractClaudeEvent(
  raw: unknown,
  project: string,
  sinceMs: number
): { event: UsageEvent; tsMs: number } | null {
  if (typeof raw !== "object" || raw === null) return null;
  const obj = raw as Record<string, unknown>;

  // Only process assistant-type events
  if (obj["type"] !== "assistant") return null;

  // Timestamp lives at top level
  const ts = typeof obj["timestamp"] === "string" ? obj["timestamp"] : null;
  if (!ts) return null;

  // Filter by window early. NaN is kept: it passes every window, like before.
  const tsMs = new Date(ts).getTime();
  if (tsMs < sinceMs) return null;

  // Model and usage are nested under `message`
  const message = obj["message"];
  if (typeof message !== "object" || message === null) return null;
  const msg = message as Record<string, unknown>;

  const model = typeof msg["model"] === "string" ? msg["model"] : "";
  if (!model) return null;

  const usage = msg["usage"];
  if (typeof usage !== "object" || usage === null) return null;
  const u = usage as Record<string, unknown>;

  // PRIVACY: extract ONLY the four numeric token counts — nothing else
  const tokensIn = typeof u["input_tokens"] === "number" ? u["input_tokens"] : 0;
  const tokensOut =
    typeof u["output_tokens"] === "number" ? u["output_tokens"] : 0;
  const cacheRead =
    typeof u["cache_read_input_tokens"] === "number"
      ? u["cache_read_input_tokens"]
      : 0;
  const cacheWrite =
    typeof u["cache_creation_input_tokens"] === "number"
      ? u["cache_creation_input_tokens"]
      : 0;

  // Skip events with zero useful usage (e.g. pure-tool events)
  if (tokensIn === 0 && tokensOut === 0) return null;

  return {
    event: {
      ts,
      project,
      model,
      source: "claude",
      tokensIn,
      tokensOut,
      cacheRead,
      cacheWrite,
    },
    tsMs,
  };
}

/**
 * Identity of the API response a transcript line belongs to, or null when the
 * line carries none (older transcripts). Claude Code writes ONE LINE PER
 * CONTENT BLOCK — a thinking block, a text block and each tool_use block of a
 * single response are separate `assistant` lines that all repeat the SAME
 * `message.id` and the SAME full `usage`. Summing every line counted a
 * thinking+text reply twice and a reply with three tool calls four times
 * (the ccusage method dedupes on message.id + requestId for this reason).
 */
function claudeMessageKey(raw: unknown): string | null {
  if (typeof raw !== "object" || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  const message = obj["message"];
  if (typeof message !== "object" || message === null) return null;
  const id = (message as Record<string, unknown>)["id"];
  if (typeof id !== "string" || id.length === 0) return null;
  const requestId = typeof obj["requestId"] === "string" ? obj["requestId"] : "";
  return `${id}\u0000${requestId}`;
}

/**
 * Fold a repeat line of an already-counted response into its first event.
 * The copies normally carry identical usage; taking the max per field keeps
 * the final figure if a streamed copy was written before its output finished.
 */
function mergeRepeatedUsage(into: UsageEvent, repeat: UsageEvent): void {
  into.tokensIn = Math.max(into.tokensIn, repeat.tokensIn);
  into.tokensOut = Math.max(into.tokensOut, repeat.tokensOut);
  into.cacheRead = Math.max(into.cacheRead, repeat.cacheRead);
  into.cacheWrite = Math.max(into.cacheWrite, repeat.cacheWrite);
}

// ---------------------------------------------------------------------------
// Claude Code transcript ingestion
// ---------------------------------------------------------------------------

/** One usage-bearing transcript line, extracted with no time window. */
interface ClaudeLineEvent {
  /** `Date.parse(ts)`; NaN is kept and, like before, passes every window. */
  tsMs: number;
  key: string | null;
  event: UsageEvent;
}

interface ClaudeFileMemo {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  /** Byte offset just past the last complete line already parsed. */
  offset: number;
  /** sha256 of the bytes just before `offset`: an in-place rewrite will not match it. */
  tailHash: string;
  /** Decoded project path at parse time; a decoder change reparses the file. */
  project: string;
  lines: ClaudeLineEvent[];
}

const TAIL_FINGERPRINT_BYTES = 256;

/**
 * Raw-byte gate for the transcript scanner: a line can only produce a
 * ClaudeLineEvent when it passes lineEvent's `"type":"assistant"` check —
 * either the compact literal or the spaced regex — and both require the
 * ASCII word `assistant` to appear in the line at all. Lines without it are
 * skipped before their utf8 decode. ASCII is byte-preserving in UTF-8, so
 * the byte check admits exactly the lines the string check could.
 */
const ASSISTANT_BYTE_NEEDLE = Buffer.from("assistant", "ascii");

function readRange(filePath: string, start: number, length: number): Buffer | null {
  if (length <= 0) return Buffer.alloc(0);
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, "r");
    const out = Buffer.alloc(length);
    const n = fs.readSync(fd, out, 0, length, start);
    return n === length ? out : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/**
 * sha256 of a byte window. The fingerprint proves an append-only tail without
 * retaining the bytes themselves — the memo (in memory and on disk) never
 * holds transcript content.
 */
function fingerprint(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Only an append to the bytes already parsed may be read incrementally. */
function appendOnly(filePath: string, memo: ClaudeFileMemo, stat: fs.Stats): boolean {
  if (memo.dev !== stat.dev || memo.ino !== stat.ino || stat.size < memo.size) return false;
  // Same size, new mtime: rewritten in place, not appended.
  if (stat.size === memo.size && stat.mtimeMs !== memo.mtimeMs) return false;
  const tailLength = Math.min(TAIL_FINGERPRINT_BYTES, memo.offset);
  const tail = readRange(filePath, memo.offset - tailLength, tailLength);
  return tail !== null && fingerprint(tail) === memo.tailHash;
}

/**
 * Per-file memo of extracted usage. Every rollup/snapshot used to re-read
 * every transcript touched in the window (3+ GB on a busy machine; 12 s of a
 * 69 s dashboard snapshot, on every poll). Transcripts are append-only, so an
 * unchanged file is reused as-is and a grown one is parsed from its last
 * complete line; anything else (shrunk, replaced, different inode) is re-read
 * from the start. Only the four token counts, model, timestamp and message key
 * are retained — never content. Bounded by total retained lines.
 *
 * The memo also persists to ~/.ashlr/cache/claude-usage-memo.json so a fresh
 * CLI process (phm status, phm pulse) skips reparsing hundreds of MB of
 * transcripts it already read; only appended bytes are parsed on the next run.
 * ASHLR_USAGE_MEMO=0 disables the on-disk memo (in-memory memo still applies);
 * ASHLR_USAGE_MEMO_DIR relocates it for read-only-HOME sandboxes.
 */
const CLAUDE_MEMO_MAX_LINES = 400_000;
const claudeFileMemo = new Map<string, ClaudeFileMemo>();
let claudeMemoLines = 0;
/**
 * Per-directory listing memo: `names` is the .jsonl file list of a transcript
 * dir keyed by that dir's own mtime. A directory's mtime changes when a direct
 * child is created, removed or renamed, so an unchanged mtime means the
 * listing still holds — per-file statSync below still catches content
 * appends. Replaces ~50µs readdirSync calls with ~10µs statSync calls on
 * fleets with thousands of project dirs.
 */
const claudeDirMemo = new Map<string, { mtimeMs: number; names: string[] }>();
/** One string per model name instead of one per line. */
const modelNames = new Map<string, string>();

// ---------------------------------------------------------------------------
// On-disk memo: survives process exit, validates by stat + tail fingerprint
// ---------------------------------------------------------------------------

const CLAUDE_MEMO_VERSION = 1;
/** Minimum gap between writes, so a polling daemon does not rewrite per tick. */
const CLAUDE_MEMO_SAVE_MIN_MS = 5_000;
/**
 * Below this much freshly scanned transcript, defer the write: reparsing a
 * small appended tail next run is far cheaper than serializing the whole
 * memo — but only while the on-disk memo is still fresh enough to bound the
 * reparse (see CLAUDE_MEMO_SAVE_STALE_MS).
 */
const CLAUDE_MEMO_SAVE_MIN_BYTES = 256 * 1024;
/** Longest a run may carry an unsaved small tail before rewriting anyway. */
const CLAUDE_MEMO_SAVE_STALE_MS = 60_000;
let claudeMemoLoaded = false;
let claudeMemoDirty = false;
let claudeMemoSavedMs = 0;
/** mtime of the on-disk memo when loaded (0 = none); refreshed on each save. */
let claudeMemoPersistedMs = 0;
/** Transcript bytes scanned since process start (the unsaved parse delta). */
let claudeMemoScannedBytes = 0;

function claudeMemoPath(): string {
  // ASHLR_USAGE_MEMO_DIR relocates the memo — sandboxed agents and tests can
  // point it at a writable dir when ~/.ashlr is read-only to them.
  const override = process.env.ASHLR_USAGE_MEMO_DIR;
  if (override) return path.join(override, "claude-usage-memo.json");
  return path.join(os.homedir(), ".ashlr", "cache", "claude-usage-memo.json");
}

function claudeMemoEnabled(): boolean {
  return process.env.ASHLR_USAGE_MEMO !== "0";
}

/** Evict least-recently-used files until the retained-line bound holds. */
function enforceMemoCap(protectedPath: string): void {
  while (claudeMemoLines > CLAUDE_MEMO_MAX_LINES && claudeFileMemo.size > 1) {
    const [oldestPath, oldest] = claudeFileMemo.entries().next().value as [string, ClaudeFileMemo];
    if (oldestPath === protectedPath) break;
    claudeFileMemo.delete(oldestPath);
    claudeMemoLines -= oldest.lines.length;
  }
}

/** Serialized per-line tuple: [tsMs, key, ts, model, tokensIn, tokensOut, cacheRead, cacheWrite]. */
type MemoLineTuple = [number, string | null, string, string, number, number, number, number];

/** Read the persisted memo into claudeFileMemo; any defect means "parse fresh". */
function ensureClaudeMemoLoaded(): void {
  if (claudeMemoLoaded) return;
  claudeMemoLoaded = true;
  if (!claudeMemoEnabled()) return;
  let root: unknown;
  try {
    const target = claudeMemoPath();
    root = JSON.parse(fs.readFileSync(target, "utf8"));
    try {
      claudeMemoPersistedMs = fs.statSync(target).mtimeMs;
    } catch {
      claudeMemoPersistedMs = 0;
    }
  } catch {
    return; // missing or unreadable — first run pays the full parse once
  }
  try {
    const files = (root as { v: number; files: [string, {
      dev: number; ino: number; size: number; mtimeMs: number; offset: number;
      tailHash: string; project: string; lines: MemoLineTuple[];
    }][] }).files;
    if ((root as { v: number }).v !== CLAUDE_MEMO_VERSION || !Array.isArray(files)) return;
    const dirs = (root as { dirs?: [string, { mtimeMs: number; names: string[] }][] }).dirs;
    if (Array.isArray(dirs)) {
      for (const entry of dirs) {
        const [dirPath, d] = entry;
        if (typeof dirPath !== "string" || typeof d !== "object" || d === null ||
            typeof d.mtimeMs !== "number" || !Array.isArray(d.names)) continue;
        claudeDirMemo.set(dirPath, { mtimeMs: d.mtimeMs, names: d.names.filter((n) => typeof n === "string") });
      }
    }
    for (const entry of files) {
      const [filePath, f] = entry;
      if (typeof filePath !== "string" || typeof f !== "object" || f === null || !Array.isArray(f.lines)) continue;
      const lines: ClaudeLineEvent[] = [];
      let ok = true;
      for (const t of f.lines) {
        if (!Array.isArray(t) || t.length !== 8 || typeof t[0] !== "number" || typeof t[2] !== "string" ||
            typeof t[3] !== "string" || typeof t[4] !== "number" || typeof t[5] !== "number" ||
            typeof t[6] !== "number" || typeof t[7] !== "number" || (t[1] !== null && typeof t[1] !== "string")) {
          ok = false;
          break;
        }
        lines.push({
          tsMs: t[0],
          key: t[1],
          event: { ts: t[2], project: f.project, model: t[3], source: "claude",
            tokensIn: t[4], tokensOut: t[5], cacheRead: t[6], cacheWrite: t[7] },
        });
      }
      if (!ok) continue;
      claudeMemoLines += lines.length;
      claudeFileMemo.set(filePath, {
        dev: f.dev, ino: f.ino, size: f.size, mtimeMs: f.mtimeMs,
        offset: f.offset, tailHash: f.tailHash, project: f.project, lines,
      });
    }
    enforceMemoCap(""); // bound applies across restarts too
  } catch {
    claudeFileMemo.clear();
    claudeMemoLines = 0; // corrupt shape — drop everything rather than trust it
  }
}

/**
 * Persist the memo atomically when it changed. Only extracted fields are
 * written: token counts, model, timestamp, project path, opaque message key
 * and the tail HASH — never line content.
 */
function saveClaudeMemo(): void {
  if (!claudeMemoDirty || !claudeMemoEnabled()) return;
  const now = Date.now();
  if (now - claudeMemoSavedMs < CLAUDE_MEMO_SAVE_MIN_MS) return;
  // A small appended tail costs ~10 ms to reparse next run but hundreds of ms
  // to persist; skip until the delta grows or the disk memo turns stale.
  if (claudeMemoScannedBytes < CLAUDE_MEMO_SAVE_MIN_BYTES &&
      now - claudeMemoPersistedMs < CLAUDE_MEMO_SAVE_STALE_MS) return;
  claudeMemoSavedMs = now;
  try {
    const files: [string, unknown][] = [];
    for (const [filePath, memo] of claudeFileMemo) {
      files.push([filePath, {
        dev: memo.dev, ino: memo.ino, size: memo.size, mtimeMs: memo.mtimeMs,
        offset: memo.offset, tailHash: memo.tailHash, project: memo.project,
        lines: memo.lines.map((l): MemoLineTuple => [
          l.tsMs, l.key, l.event.ts, l.event.model,
          l.event.tokensIn, l.event.tokensOut, l.event.cacheRead, l.event.cacheWrite,
        ]),
      }]);
    }
    const dirs = [...claudeDirMemo];
    const target = claudeMemoPath();
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ v: CLAUDE_MEMO_VERSION, files, dirs }), "utf8");
    fs.renameSync(tmp, target);
    claudeMemoDirty = false;
    claudeMemoPersistedMs = now;
    claudeMemoScannedBytes = 0;
  } catch {
    // Best-effort cache: a failed save only means the next run reparses.
  }
}

function internModel(model: string): string {
  const known = modelNames.get(model);
  if (known !== undefined) return known;
  if (modelNames.size < 1_024) modelNames.set(model, model);
  return model;
}

function lineEvent(line: string, project: string): ClaudeLineEvent | null {
  // Cheap reject before JSON.parse: only `"type":"assistant"` lines can yield
  // an event. The compact form covers Claude's writer; the fallback catches
  // any spaced variant so a potential event is never skipped. The substring
  // gate keeps the regex off the majority of lines that never mention the
  // word (a regex match must contain it literally).
  if (!line.includes('"type":"assistant"') &&
      !(line.includes('assistant') && /"type"\s*:\s*"assistant"/.test(line))) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null; // malformed line — skip silently
  }
  const extracted = extractClaudeEvent(parsed, project, Number.NEGATIVE_INFINITY);
  if (!extracted) return null;
  extracted.event.model = internModel(extracted.event.model);
  return { tsMs: extracted.tsMs, key: claudeMessageKey(parsed), event: extracted.event };
}

/**
 * Usage lines of one transcript, oldest first. `transient` holds a trailing
 * line that has no newline yet: it counts now but is re-read next time.
 */
function claudeFileLines(
  filePath: string,
  stat: fs.Stats,
  project: string,
): { lines: ClaudeLineEvent[]; transient: ClaudeLineEvent[] } {
  let memo = claudeFileMemo.get(filePath);
  if (memo && memo.dev === stat.dev && memo.ino === stat.ino && memo.size === stat.size &&
      memo.mtimeMs === stat.mtimeMs && memo.offset === stat.size && memo.project === project) {
    claudeFileMemo.delete(filePath);
    claudeFileMemo.set(filePath, memo); // recency for eviction
    return { lines: memo.lines, transient: [] };
  }
  if (!memo || memo.project !== project || !appendOnly(filePath, memo, stat)) {
    if (memo) claudeMemoLines -= memo.lines.length;
    memo = { dev: stat.dev, ino: stat.ino, size: 0, mtimeMs: 0, offset: 0,
      tailHash: fingerprint(Buffer.alloc(0)), project, lines: [] };
  }
  const transient: ClaudeLineEvent[] = [];
  const before = memo.lines.length;
  const startOffset = memo.offset;
  const target = memo;
  const scanned = eachLine(filePath, memo.offset, (line, complete) => {
    const item = lineEvent(line, project);
    if (!item) return;
    (complete ? target.lines : transient).push(item);
  }, ASSISTANT_BYTE_NEEDLE);
  claudeFileMemo.delete(filePath);
  if (scanned === null) {
    claudeMemoLines -= before;
    return { lines: [], transient: [] };
  }
  const { consumed } = scanned;
  claudeMemoScannedBytes += consumed - startOffset;
  // The scanner's ≤TAIL-byte tail covers the parse end when the freshly read
  // region spans it; a shorter read (a sub-TAIL append) falls back to one
  // small re-read so the fingerprint window stays identical.
  let tail = scanned.tail;
  if (consumed - startOffset < TAIL_FINGERPRINT_BYTES) {
    const tailLength = Math.min(TAIL_FINGERPRINT_BYTES, consumed);
    const reread = readRange(filePath, consumed - tailLength, tailLength);
    if (reread === null) {
      // Cannot fingerprint what was parsed: count it now, never resume from it.
      claudeMemoLines -= before;
      return { lines: memo.lines, transient };
    }
    tail = reread;
  }
  memo.tailHash = fingerprint(tail);
  memo.offset = consumed;
  memo.size = stat.size;
  memo.mtimeMs = stat.mtimeMs;
  claudeMemoLines += memo.lines.length - before;
  claudeFileMemo.set(filePath, memo);
  claudeMemoDirty = true;
  enforceMemoCap(filePath);
  return { lines: memo.lines, transient };
}

/** Test seam: drop the transcript memo (keeps suites independent). */
export function _resetClaudeUsageMemoForTest(): void {
  claudeFileMemo.clear();
  claudeDirMemo.clear();
  claudeMemoLines = 0;
  claudeMemoLoaded = false;
  claudeMemoDirty = false;
  claudeMemoSavedMs = 0;
  claudeMemoPersistedMs = 0;
  claudeMemoScannedBytes = 0;
}

function collectClaudeEvents(sinceMs: number): UsageEvent[] {
  const events: UsageEvent[] = [];
  // One response → one event, across every file: a resumed session can
  // replay earlier responses into a new transcript file (see claudeMessageKey).
  const byMessage = new Map<string, UsageEvent>();
  const projectsRoot = claudeProjectsDir();
  ensureClaudeMemoLoaded();

  let projectDirs: string[];
  try {
    projectDirs = fs.readdirSync(projectsRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return events; // ~/.claude/projects doesn't exist or isn't readable
  }

  const take = (item: ClaudeLineEvent): void => {
    if (item.tsMs < sinceMs) return; // outside the window
    // Copy: memoized events are shared across calls and merged into below.
    const event = { ...item.event };
    if (item.key === null) {
      events.push(event);
      return;
    }
    const first = byMessage.get(item.key);
    if (first) {
      mergeRepeatedUsage(first, event);
      return;
    }
    byMessage.set(item.key, event);
    events.push(event);
  };

  for (const dirName of projectDirs) {
    const dirPath = path.join(projectsRoot, dirName);
    const project = decodeProjectPath(dirName);

    let names: string[];
    let dirStat: fs.Stats;
    try {
      dirStat = fs.statSync(dirPath);
    } catch {
      continue;
    }
    const cachedDir = claudeDirMemo.get(dirPath);
    if (cachedDir && cachedDir.mtimeMs === dirStat.mtimeMs) {
      claudeDirMemo.delete(dirPath);
      claudeDirMemo.set(dirPath, cachedDir); // recency for eviction
      names = cachedDir.names;
    } else {
      let dirents: fs.Dirent[];
      try {
        dirents = fs.readdirSync(dirPath, { withFileTypes: true });
      } catch {
        continue;
      }
      names = [];
      for (const entry of dirents) {
        if (entry.isFile() && entry.name.endsWith(".jsonl")) names.push(entry.name);
      }
      claudeDirMemo.set(dirPath, { mtimeMs: dirStat.mtimeMs, names });
      claudeMemoDirty = true;
    }

    for (const name of names) {
      const filePath = path.join(dirPath, name);

      // Performance: skip files that haven't been modified since our window
      let stat: fs.Stats;
      try {
        stat = fs.statSync(filePath);
        if (stat.mtimeMs < sinceMs) continue;
      } catch {
        continue;
      }

      // PRIVACY: parse only; never retain content
      const { lines, transient } = claudeFileLines(filePath, stat, project);
      for (const item of lines) take(item);
      for (const item of transient) take(item);
    }
  }

  saveClaudeMemo();
  return events;
}

// ---------------------------------------------------------------------------
// M4 run record ingestion
// ---------------------------------------------------------------------------

function collectRunEvents(sinceMs: number): UsageEvent[] {
  const events: UsageEvent[] = [];
  const runsDir = path.join(os.homedir(), ".ashlr", "runs");

  let files: string[];
  try {
    files = fs.readdirSync(runsDir);
  } catch {
    return events; // no runs dir — fine
  }

  for (const name of files) {
    if (!name.endsWith(".json")) continue;
    const filePath = path.join(runsDir, name);

    // Performance: skip files older than window
    try {
      const stat = fs.statSync(filePath);
      if (stat.mtimeMs < sinceMs) continue;
    } catch {
      continue;
    }

    let raw: string;
    try {
      raw = fs.readFileSync(filePath, "utf8");
    } catch {
      continue;
    }

    let run: unknown;
    try {
      run = JSON.parse(raw);
    } catch {
      continue; // malformed — skip
    }

    if (typeof run !== "object" || run === null) continue;
    const r = run as Record<string, unknown>;

    // Validate createdAt is within window
    const ts = typeof r["createdAt"] === "string" ? r["createdAt"] : null;
    if (!ts) continue;
    try {
      if (new Date(ts).getTime() < sinceMs) continue;
    } catch {
      continue;
    }

    const model =
      typeof r["provider"] === "string" ? r["provider"] : "unknown";

    // Extract ONLY the numeric usage fields
    const usage = r["usage"];
    if (typeof usage !== "object" || usage === null) continue;
    const u = usage as Record<string, unknown>;

    const tokensIn =
      typeof u["tokensIn"] === "number" ? u["tokensIn"] : 0;
    const tokensOut =
      typeof u["tokensOut"] === "number" ? u["tokensOut"] : 0;

    if (tokensIn === 0 && tokensOut === 0) continue;

    const tokenEvidence = validateTokenEvidence(u["tokenEvidence"], tokensIn, tokensOut);
    events.push({
      ts,
      project: null,
      model,
      source: "run",
      ...(tokenEvidence ? { tokenEvidence } : {}),
      tokensIn,
      tokensOut,
      cacheRead: 0,
      cacheWrite: 0,
    });
  }

  return events;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Collect normalized UsageEvents from all local sources with ts >= sinceMs.
 *
 * Sources:
 *   (a) ~/.claude/projects/<encoded-dir>/*.jsonl  — METADATA ONLY
 *   (b) ~/.ashlr/runs/*.json  — M4 RunState records
 *
 * Streams line-by-line; skips files older than sinceMs by mtime; tolerates
 * malformed lines; never reads message content. Never throws.
 */
export function collectUsageEvents(sinceMs: number): UsageEvent[] {
  try {
    const claude = collectClaudeEvents(sinceMs);
    const runs = collectRunEvents(sinceMs);
    const codex = collectCodexEvents(sinceMs);
    return [...claude, ...runs, ...codex];
  } catch {
    return []; // belt-and-suspenders: top-level guard
  }
}
