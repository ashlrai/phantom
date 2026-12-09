/**
 * duplicate-request.ts — dispatchd's duplicate-request deferral
 * (launch_precheck.request_hash plus the claimed_requests fold in
 * contrib/mac/dispatchd.py's launch fill).
 *
 * Before the shared work market chooses a lane, the launch fill hashes each
 * surviving candidate's request — `request_hash(job, repo, rd(prompt))` over
 * the repo cell, the sorted non-scheduling `(attrs)` tokens, the task text
 * and the prompt's before/after context — and defers the row
 * (`dispatch_deferred` with reason `duplicate-request`, `repeatOf` naming
 * the owner) while an active claim's recorded `request_hashes` already owns
 * that identity. The owner set is `alive | ACTIVE_LAUNCHES`: this replay
 * sees only the ledger-evidenced half — claims whose job
 * activeLaunchJobs still counts in flight — so a duplicate owned solely by
 * a host-process `alive` member (a claim whose launch receipt aged out of
 * the bounded tail, or liveness the ledger never recorded) stays
 * unmodelled and scores exactly like before, the same lower-bound caveat
 * the sibling folds carry.
 *
 * The check sits after the retired drop and recut admission but before the
 * RESULT PR/EMPTY and .batched drops, the market itself and every
 * post-choose gate, so the replay records `duplicate_request` on every lane
 * view — split around the dead-supply verdicts exactly like dispatchd's
 * order — beside any genuine market rejections, and never
 * `deferred_after_selection`.
 */
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { activeLaunchJobs } from './active-attempts.js';
import { parseReadyMarketRows } from './unfed-market.js';

/** The market reason code the replay records for a duplicate-request deferral. */
export const DUPLICATE_REQUEST = 'duplicate_request';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const sha256Hex = (text: string): string =>
  createHash('sha256').update(text, 'utf8').digest('hex');

/** Python str.splitlines() boundaries (\n \r \r\n \x0b \x0c \x1c-\x1e \x85 \u2028 \u2029). */
// eslint-disable-next-line no-control-regex -- Python's splitlines break set is the point
const LINE_BREAK = /\r\n|[\n\r\x0b\x0c\x1c-\x1e\x85\u2028\u2029]/;

/** Python's \s / str.strip() whitespace restricted to characters a splitlines
 * line can legally contain — the break set itself can never appear, and
 * Python's set excludes \ufeff where JS \s would match it. */
const PY_WS = '[ \\t\\u00a0\\u1680\\u2000-\\u200a\\u202f\\u205f\\u3000]';
const PY_WS_STAR = `${PY_WS}*`;
const PY_STRIP = new RegExp(`^${PY_WS}+|${PY_WS}+$`, 'g');

/**
 * Port of launch_precheck `repair_target`: only producer-shaped identities
 * name repair targets — `RQ-(FIXUP|REBASE|RECUT)-<repo>-<pr>[-<sha7>]`,
 * optionally `-CR1` — and the repo cell must itself be a bare repo name.
 * Returns dispatchd's first two match groups ([kind, pr]) — the sha7 leg is
 * part of the match but never enters the request identity.
 */
export function repairTargetIdent(job: string, repo: string): [string, string] | null {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(repo)) return null;
  const base = job.endsWith('-CR1') ? job.slice(0, -'-CR1'.length) : job;
  const match = new RegExp(
    `^RQ-(FIXUP|REBASE|RECUT)-${escapeRe(repo)}-([1-9][0-9]*)(?:-([0-9a-f]{7}))?$`,
  ).exec(base);
  return match === null ? null : [match[1]!, match[2]!];
}

/**
 * json.dumps(ensure_ascii=True) string encoding: `"` and `\` escaped, the
 * \b \t \n \f \r short escapes, every other code point below 0x20 or at
 * 0x7f as \u00xx, ASCII printable verbatim, BMP non-ASCII as \uXXXX and
 * astral characters as UTF-16 surrogate pairs — all lowercase hex, '/' and
 * `'` never escaped. Iterating the string yields code points, so a lone
 * surrogate encodes as its own \uXXXX exactly like Python's.
 */
function dumpsString(value: string): string {
  let out = '"';
  for (const ch of value) {
    const cp = ch.codePointAt(0)!;
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '\b') out += '\\b';
    else if (ch === '\f') out += '\\f';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (cp < 0x20 || cp === 0x7f) out += `\\u${cp.toString(16).padStart(4, '0')}`;
    else if (cp < 0x80) out += ch;
    else if (cp <= 0xffff) out += `\\u${cp.toString(16).padStart(4, '0')}`;
    else {
      const v = cp - 0x10000;
      out += `\\u${(0xd800 + (v >> 10)).toString(16)}\\u${(0xdc00 + (v & 0x3ff)).toString(16)}`;
    }
  }
  return `${out}"`;
}

/** Python sorted() on strings is code-point order; JS sort() compares UTF-16
 * units, which diverges once astral characters mix with high BMP ones. */
function cmpCodePoints(a: string, b: string): number {
  const ai = a[Symbol.iterator]();
  const bi = b[Symbol.iterator]();
  for (;;) {
    const x = ai.next();
    const y = bi.next();
    if (x.done || y.done) return x.done === y.done ? 0 : x.done ? -1 : 1;
    const xc = x.value.codePointAt(0)!;
    const yc = y.value.codePointAt(0)!;
    if (xc !== yc) return xc < yc ? -1 : 1;
  }
}

/**
 * Port of launch_precheck `request_hash`: the conservative request identity
 * — repo cell, sorted non-scheduling attrs (`P\d+`, `pool=`/`tier=`/`repo=`
 * excluded, everything else kept verbatim), task text after `): `, the
 * prompt's before/after context around the task line (with the standard
 * "Job <id> (pool ...). Task from the Ashlr router queue" preamble stripped
 * when it opens the prompt), and the repair-target identity. `RQ-DRAIN-
 * PHX-REB-<n>` jobs on the phantom repo normalize their own job id to
 * `<job>` so a re-minted attempt names the same request. Null — fail open —
 * unless exactly one `<job> (` line fullmatches the task shape with at
 * least sixteen characters of text.
 */
export function requestHash(job: string, repo: string, prompt: string): string | null {
  const prefix = `${job} (`;
  const tasks = prompt.split(LINE_BREAK).filter(line => line.startsWith(prefix));
  if (tasks.length !== 1) return null;
  const task = tasks[0]!;
  // The u flag makes `.` count code points like Python's — without it an
  // astral character would count as two UTF-16 units against the 16-char
  // bound and admit a task text dispatchd rejects.
  const match = new RegExp(
    `^${escapeRe(job)} \\(([^)]*)\\):${PY_WS_STAR}(.{16,})$`, 'u',
  ).exec(task);
  if (match === null) return null;
  const attrs = match[1]!
    .split(',')
    .map(attr => attr.replace(PY_STRIP, ''))
    .filter(attr => attr !== '' && !/^(?:P[0-9]+|(?:pool|tier|repo)=[^,]+)$/.test(attr))
    .sort(cmpCodePoints);
  const at = prompt.indexOf(task);
  let before = prompt.slice(0, at);
  let after = prompt.slice(at + task.length);
  // dispatchd strips the launch boilerplate only when it opens the prompt —
  // `before` is everything ahead of the task line, so the \A anchor is the
  // prompt's own start.
  before = before.replace(new RegExp(
    `^Job ${escapeRe(job)} \\(pool [^,\\n]+, tier [^,\\n]+, repo [^)\\n]+\\)\\.`
    + ' Task from the Ashlr router queue, verbatim:\\n\\n',
  ), '');
  let text = match[2]!;
  if (repo === 'phantom' && /^RQ-DRAIN-PHX-REB-[0-9]+$/.test(job)) {
    before = before.split(job).join('<job>');
    after = after.split(job).join('<job>');
    text = text.split(job).join('<job>');
  }
  const ident = repairTargetIdent(job, repo);
  const payload = `[${dumpsString(repo)},[${attrs.map(dumpsString).join(',')}],`
    + `${dumpsString(text)},${dumpsString(before)},${dumpsString(after)},`
    + `${ident === null ? 'null' : `[${dumpsString(ident[0])},${dumpsString(ident[1])}]`}]`;
  return sha256Hex(payload);
}

/** Rows that can carry claim evidence — a prefilter keeps the fold off
 * JSON.parse for the ledger's unrelated telemetry, like the sibling folds. */
const CLAIM_ROW = /"event"\s*:\s*"claim"/;

/**
 * Port of dispatchd's claimed_requests fold: the last `claim` row per job
 * whose job is in `owners` (request_owners = alive | ACTIVE_LAUNCHES — the
 * replay passes the ACTIVE_LAUNCHES half), then every string in that row's
 * `request_hashes` list maps to its owner. Dict order is first-claim order
 * with last-claim values, and a later owner's hash overwrites an earlier
 * one — both preserved by the Map's set semantics.
 */
export function claimedRequestHashes(
  jobsText: string,
  owners: ReadonlySet<string>,
): ReadonlyMap<string, string> {
  const lastClaim = new Map<string, Record<string, unknown>>();
  for (const line of jobsText.split('\n')) {
    if (!CLAIM_ROW.test(line)) continue;
    let row: unknown;
    try { row = JSON.parse(line); } catch { continue; }
    if (!isRecord(row) || row['event'] !== 'claim') continue;
    const job = row['job'];
    if (typeof job !== 'string' || !owners.has(job)) continue;
    lastClaim.set(job, row);
  }
  const claimed = new Map<string, string>();
  for (const [owner, row] of lastClaim) {
    const hashes = row['request_hashes'];
    if (!Array.isArray(hashes)) continue;
    for (const hash of hashes) {
      if (typeof hash === 'string') claimed.set(hash, owner);
    }
  }
  return claimed;
}

/** The filesystem seams a caller may substitute; all default to local probes. */
export interface DuplicateRequestIo {
  /** dispatchd's rd(f[4]) for one prompt cell: full text with universal
   * newlines translated, strict UTF-8, '' on any failure (missing file,
   * unreadable, non-UTF-8 — Python's text read raises and rd returns its
   * default). */
  readPrompt?: (path: string) => Promise<string>;
}

export interface DuplicateRequestReadOptions {
  io?: DuplicateRequestIo;
}

/** rd() semantics: text mode, strict decode, UTF-8 BOM retained (matching
 * Python's open(..., encoding='utf-8')), \r\n and \r collapse to \n,
 * whole file, '' on any failure — the same probe empty-retry applies. */
async function probeReadPrompt(path: string): Promise<string> {
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    return decoder.decode(await readFile(path)).replace(/\r\n?/g, '\n');
  } catch {
    return '';
  }
}

/**
 * Duplicate-request verdicts for the ready rows the market replay can see:
 * job id -> the owner job id whose live claim already holds the row's
 * request_hash (dispatchd's `repeatOf`). Only verified duplicates appear —
 * a self-match stays in the map so derivedRowCodes can apply dispatchd's
 * `owner != j` exception exactly where the dispatcher applies it.
 *
 * Undefined — the gate stays unmodelled — without ready text or a jobs
 * ledger tail to fold. Each distinct prompt cell is read once through the
 * caller's `io.readPrompt` seam (dispatchd's `rd(f[4])`: '' on any failure,
 * which request_hash reads as no task line and therefore no verdict —
 * fail open per row, never a guessed duplicate).
 */
export async function readReadyDuplicateRequests(
  ready: string | null,
  routerQueue: string | null | undefined,
  jobsText: string | null,
  options: DuplicateRequestReadOptions = {},
): Promise<ReadonlyMap<string, string> | undefined> {
  if (ready === null || jobsText === null) return undefined;
  const readPrompt = options.io?.readPrompt ?? probeReadPrompt;
  const { rows } = parseReadyMarketRows(ready, routerQueue);
  // dispatchd's `seen` dedupe keeps each job's first valid row — the repo
  // cell and prompt path the hash is computed from come from that row.
  const firstRow = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    if (!firstRow.has(row.id)) firstRow.set(row.id, row);
  }
  if (firstRow.size === 0) return new Map();
  const claimed = claimedRequestHashes(jobsText, activeLaunchJobs(jobsText));
  if (claimed.size === 0) return new Map();
  const promptPaths = [...new Set([...firstRow.values()].map(row => row.prompt))];
  const bodies = new Map<string, string>();
  await Promise.all(promptPaths.map(async path => {
    bodies.set(path, await readPrompt(path));
  }));
  const out = new Map<string, string>();
  for (const [job, row] of firstRow) {
    const digest = requestHash(job, row.repoCell, bodies.get(row.prompt) ?? '');
    const owner = digest === null ? undefined : claimed.get(digest);
    if (owner !== undefined) out.set(job, owner);
  }
  return out;
}
