/**
 * ready-precheck-park.ts — dispatchd's precheck park gate
 * (launch_precheck.park_key / parked over queue/precheck-parked.json in
 * contrib/mac/dispatchd.py's launch fill).
 *
 * When a market-chosen row's empty-run precheck returns code 13 the
 * dispatcher does not drop it: `park()` records {key, count, retry_at,
 * code, reason} under the job id and requeues the line on exponential
 * backoff — 1, 2, 4 … 60 minutes, count capped at 7 — while `parked()`
 * defers the row (`rest.append`) every tick until retry_at. The entry's
 * `key` is the queue-input identity: park_key(line, rd(pf)) hashes the
 * NORMALIZED ready line dispatchd built for the claim — the row's five
 * original cells with the lane column overwritten by the market's chosen
 * lane, plus the sixth cell re-dumped as json.dumps(spec,
 * separators=(",",":")) — and a NUL separator and the prompt cell's text
 * (rd(f[4]) semantics). Any change to the line (a lane move or reroute
 * included — the chosen lane is inside the hash), the spec or the prompt
 * produces a different key, `parked()` pops the stale entry and the job
 * runs its precheck again instead of waiting out the backoff.
 *
 * In the launch fill's per-row order the park check runs right after
 * launch_hold and before the repair/land freshness checks, the empty
 * gate, batch formation, the desktop interlock and the precheck itself —
 * only rows the market chose, pacing admitted and the worktree and
 * launch-hold checks cleared ever reach it. `parked()` defers; there is
 * no gave-up analogue — a due entry (now >= retry_at) simply re-enters
 * the precheck path, which may re-park, skip or clear it. A second leg
 * defers a due parked job while the tick's precheck budget is spent
 * (`j in park_state and (pc_n >= PC_MAX or over_budget())`); that leg is
 * tick-transient like every other budget gate and stays unmodelled.
 *
 * queue/precheck-parked.json is a runs-root read like the other gate
 * inputs, so the gate evaluates on any host with a runs directory.
 * jload's semantics are fail-open — a missing, unreadable, malformed or
 * non-object state file reads as an empty park table and dispatchd
 * launches anyway — so every absent input degrades to no verdicts,
 * never a guessed park. Because the key embeds the CHOSEN lane, the
 * verdict is per-lane: readReadyParks returns job id -> the lane whose
 * normalized-line key still matches the recorded entry while retry_at is
 * future, and derivedRowCodes emits `precheck_parked` only on that
 * lane's view — the same lane dispatchd must re-choose for the park to
 * keep holding. A row whose spec cell cannot be re-dumped byte-exact
 * (an impact member whose JSON lexeme is unreadable) contributes no
 * verdict for its job — fail open per row, never a guessed park.
 * `readReadyParks` returns the verdict map, undefined without ready
 * text.
 */
import { readFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { parseReadyMarketRows, readyEnvelopeSpec } from './unfed-market.js';

/** The market reason code the replay records for a live precheck park. */
export const PRECHECK_PARKED = 'precheck_parked';

/** queue/precheck-parked.json is one small entry per parked job. */
const PRECHECK_PARKED_MAX_BYTES = 1024 * 1024;
/** queue/slots.json advertises the executor lanes a chosen_lane can name. */
const SLOTS_MAX_BYTES = 1024 * 1024;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const sha256Hex = (text: string): string =>
  createHash('sha256').update(text, 'utf8').digest('hex');

/** dispatchd's LANES literals — the builtins every slots.json also carries. */
const PARK_LANES = ['codex-personal', 'claude', 'devin', 'claude-api', 'codex-local', 'omlx'] as const;

/** work_market.NAME — the repo column's bare-name shape. */
const SPEC_REPO_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/**
 * json.dumps(ensure_ascii=True) string encoding: `"` and `\` escaped, the
 * \b \t \n \f \r short escapes, every other code point below 0x20 or at
 * 0x7f as \u00xx, ASCII printable verbatim, BMP non-ASCII as \uXXXX and
 * astral characters as UTF-16 surrogate pairs — all lowercase hex, '/' and
 * `'` never escaped. Iterating the string yields code points, so a lone
 * surrogate encodes as its own \uXXXX exactly like Python's. Same port
 * duplicate-request.ts carries for request_hash.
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

/**
 * Python's json.dumps float rendering (repr shortest round-trip): fixed
 * notation while 1e-4 <= |x| < 1e16 — always carrying a fraction or `.0`
 * — and `d[.ddd]e±XX` outside it, the exponent signed and at least two
 * digits. `n.toExponential()` already yields the same shortest digits
 * ECMAScript and CPython's dtoa agree on for every finite double.
 */
function pyFloat(n: number): string {
  if (n === 0) return Object.is(n, -0) ? '-0.0' : '0.0';
  const neg = n < 0;
  const abs = Math.abs(n);
  const [mantissa, exponent] = abs.toExponential().split('e') as [string, string];
  const exp = Number(exponent);
  const digits = mantissa.replace('.', '');
  let body: string;
  if (abs >= 1e-4 && abs < 1e16) {
    // decpt = digits before the decimal point = exp + 1.
    const decpt = exp + 1;
    if (decpt <= 0) body = `0.${'0'.repeat(-decpt)}${digits}`;
    else if (decpt >= digits.length) body = `${digits}${'0'.repeat(decpt - digits.length)}.0`;
    else body = `${digits.slice(0, decpt)}.${digits.slice(decpt)}`;
  } else {
    const lead = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits[0]!;
    body = `${lead}e${exp < 0 ? '-' : '+'}${String(Math.abs(exp)).padStart(2, '0')}`;
  }
  return neg ? `-${body}` : body;
}

/**
 * The `"impact": <number>` member's raw JSON lexeme inside a spec cell —
 * last match wins like Python's dict keeping the final duplicate key.
 * Spec values can never contain the quoted `"impact":` token (every
 * string field's charset excludes quotes), so the first top-level-looking
 * match is the member itself.
 */
const IMPACT_LEXEME = /"impact"\s*:\s*(-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|-?\.\d+(?:[eE][+-]?\d+)?)/g;

function impactLexeme(cell: string): string | null {
  IMPACT_LEXEME.lastIndex = 0;
  let match: RegExpExecArray | null;
  let last: string | null = null;
  while ((match = IMPACT_LEXEME.exec(cell)) !== null) last = match[1]!;
  return last;
}

/**
 * A spec member's json.dumps fragment. `impact` is the only numeric spec
 * field — every other member that survives work_market.requirements is a
 * string, null, a bool or the needs string list — so a number anywhere
 * else, a nested object, or a non-string needs entry returns null: the
 * caller treats the row's park key as unverifiable and emits no verdict
 * rather than hashing a guess.
 */
function specScalarJson(key: string, value: unknown): string | null {
  if (value === null) return 'null';
  if (typeof value === 'string') return dumpsString(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (Array.isArray(value) && key === 'needs' && value.every(item => typeof item === 'string')) {
    return `[${(value as readonly string[]).map(dumpsString).join(',')}]`;
  }
  return null;
}

/**
 * json.dumps of a number member whose JSON lexeme survives in the raw
 * cell: a lexeme without `.`/`e` is a Python int (canonical decimal via
 * BigInt — JS already rounded values past 2^53), anything else a float
 * rendered by pyFloat. Returns null when no lexeme is readable.
 */
function lexemeNumberJson(lexeme: string, value: number): string | null {
  if (/[.eE]/.test(lexeme)) return pyFloat(value);
  try {
    return BigInt(lexeme).toString();
  } catch {
    return null;
  }
}

/** Ordered [key, dumps-fragment] members of one spec record. */
type SpecPair = readonly [key: string, json: string];

function pairsFromRecord(
  record: Record<string, unknown>,
  encode: (key: string, value: unknown) => string | null,
): SpecPair[] | null {
  const pairs: SpecPair[] = [];
  for (const key of Object.keys(record)) {
    const json = encode(key, record[key]);
    if (json === null) return null;
    pairs.push([key, json]);
  }
  return pairs;
}

/**
 * work_market.requirements' spec mutations on the ordered member list:
 * `preferred_lane` and `needs` setdefault-append at the end when absent
 * (fields[2] is the RAW lane column — the chosen lane only replaces it
 * later in the normalized line), then the repo fixup pops a null repo
 * and restates the row's bare repo column when it is a valid NAME —
 * appended last when the member was absent. `repoAuthoritative` is false
 * for the from_envelope path, whose inner requirements() call saw an
 * empty repo column and therefore never mutates repo.
 */
function applySpecDefaults(pairs: SpecPair[], cols: string[], repoAuthoritative: boolean): void {
  if (!pairs.some(([key]) => key === 'preferred_lane')) {
    const lane = cols[2] ?? '';
    pairs.push(['preferred_lane', lane === '' ? 'null' : dumpsString(lane)]);
  }
  if (!pairs.some(([key]) => key === 'needs')) pairs.push(['needs', '[]']);
  if (!repoAuthoritative) return;
  const repoIdx = pairs.findIndex(([key]) => key === 'repo');
  if (repoIdx >= 0 && pairs[repoIdx]![1] === 'null') pairs.splice(repoIdx, 1);
  const rowRepo = (cols[1] ?? '') === '' ? null : cols[1]!;
  if (rowRepo !== null && SPEC_REPO_NAME.test(rowRepo)) {
    const enc = dumpsString(rowRepo);
    const idx = pairs.findIndex(([key]) => key === 'repo');
    if (idx >= 0) pairs[idx] = ['repo', enc];
    else pairs.push(['repo', enc]);
  }
}

/**
 * The normalized row's sixth cell — json.dumps(requirements(f),
 * separators=(",",":")) — for one ready.tsv line split on tabs. Three
 * sources, exactly like dispatchd's candidate build: a spec-less
 * five-column row takes requirements({}) (preferred_lane from the lane
 * column, needs [], repo restated); the same row with a matching
 * router-queue.md `(attrs)` envelope takes from_envelope's spec instead
 * (preferred_lane/needs/tiers/exclusive/priority/impact in envelope
 * order, needs appended last when absent, impact always a float, and NO
 * repo member — the inner requirements call saw an empty repo column); a
 * row with a sixth cell re-validates that cell through requirements()
 * and re-dumps it (member order preserved, defaults appended, repo
 * restated, `impact` rendered from its JSON lexeme so `2` stays `2` and
 * `2.0` stays `2.0`). Returns null when the dump cannot be reproduced
 * byte-exact — the caller emits no verdict for that row.
 */
export function specDumpJson(
  cols: string[], routerQueue: string | null | undefined, job: string,
): string | null {
  const pairs: SpecPair[] = [];
  let repoAuthoritative = true;
  if (cols.length === 5) {
    const env = readyEnvelopeSpec(routerQueue, job);
    if (env === 'invalid') return null;
    if (env !== null) {
      const envPairs = pairsFromRecord(env, (key, value) =>
        key === 'impact' && typeof value === 'number' ? pyFloat(value) : specScalarJson(key, value));
      if (envPairs === null) return null;
      pairs.push(...envPairs);
      repoAuthoritative = false;
    }
  } else {
    const cell = cols[5];
    if (cell === undefined) return null;
    let spec: unknown;
    try {
      spec = JSON.parse(cell);
    } catch {
      return null;
    }
    if (!isRecord(spec)) return null;
    const lexeme = impactLexeme(cell);
    const cellPairs = pairsFromRecord(spec, (key, value) => {
      // impact is the spec's only numeric member: requirements() rejects a
      // non-number there, so anything but a JSON number makes the dump
      // unreproducible — null, never a guessed encoding.
      if (key === 'impact') {
        if (typeof value !== 'number' || lexeme === null) return null;
        return lexemeNumberJson(lexeme, value);
      }
      if (typeof value === 'number') return null;
      return specScalarJson(key, value);
    });
    if (cellPairs === null) return null;
    pairs.push(...cellPairs);
  }
  applySpecDefaults(pairs, cols, repoAuthoritative);
  return `{${pairs.map(([key, json]) => `${dumpsString(key)}:${json}`).join(',')}}`;
}

/**
 * Port of launch_precheck.park_key as dispatchd calls it in the launch
 * fill: sha256 of the normalized ready line — five original cells with
 * the chosen lane in the lane column plus the re-dumped spec cell — a
 * NUL separator and the prompt cell's text.
 */
export function parkKey(line: string, prompt: string): string {
  return sha256Hex(`${line}\0${prompt}`);
}

/** jload semantics: any text that is not a JSON object reads as the empty
 * park table — missing, unreadable, malformed and non-object states all
 * degrade the same way, exactly like dispatchd's `or {}` + isinstance. */
function precheckParkState(text: string | null): Record<string, unknown> {
  if (text === null) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** The filesystem seams a caller may substitute; all default to local probes. */
export interface PrecheckParkIo {
  /** Bounded text read — null on missing, unreadable, non-file or oversized input. */
  readText?: (path: string, maxBytes: number) => Promise<string | null>;
  /** dispatchd's rd(f[4]) for one prompt cell: full text with universal
   * newlines translated, strict UTF-8, '' on any failure (missing file,
   * unreadable, non-UTF-8 — Python's text read raises and rd returns its
   * default). */
  readPrompt?: (path: string) => Promise<string>;
}

export interface PrecheckParkReadOptions {
  /** Evaluation instant in epoch ms; dispatchd's retry_at compares in seconds. */
  now?: number;
  io?: PrecheckParkIo;
}

async function probeReadText(path: string, maxBytes: number): Promise<string | null> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > maxBytes) return null;
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

/** rd() semantics: text mode, strict decode, UTF-8 BOM retained (matching
 * Python's open(..., encoding='utf-8')), \r\n and \r collapse to \n,
 * whole file, '' on any failure — the same probe launch-hold applies. */
async function probeReadPrompt(path: string): Promise<string> {
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    return decoder.decode(await readFile(path)).replace(/\r\n?/g, '\n');
  } catch {
    return '';
  }
}

/**
 * The lanes a chosen_lane can name: dispatchd's LANES literals plus every
 * slots.json top-level key — the executor_ready lanes the dispatcher
 * appends — as a superset that can only produce non-matching hashes for
 * lanes the market never chose. An unreadable slots file degrades to the
 * builtins alone.
 */
async function candidateLanes(
  root: string, readText: (path: string, maxBytes: number) => Promise<string | null>,
): Promise<string[]> {
  const lanes: string[] = [...PARK_LANES];
  const text = await readText(join(root, 'queue', 'slots.json'), SLOTS_MAX_BYTES);
  if (text !== null) {
    try {
      const slots: unknown = JSON.parse(text);
      if (isRecord(slots)) {
        for (const key of Object.keys(slots)) {
          if (!lanes.includes(key)) lanes.push(key);
        }
      }
    } catch {
      // A malformed slots file keeps the builtin candidates only.
    }
  }
  return lanes;
}

/**
 * Precheck-park verdicts for the ready rows the market replay can see:
 * job id -> the lane whose normalized-line key still matches the job's
 * queue/precheck-parked.json entry while retry_at is still future —
 * dispatchd keeps the row deferred (`rest.append`) only while the market
 * re-chooses that lane, so the verdict is per-lane like the key itself.
 * Only jobs the state file actually tracks can hold a verdict — every
 * other row's parked() answer is False without hashing its line, so the
 * spec and prompt probes stay bounded by the park ledger, not ready.tsv.
 * A job whose spec cannot be re-dumped byte-exact, whose prompt cell
 * does not resolve, or whose entry fails the key/retry_at checks
 * contributes no verdict — fail open per row, never a guessed park.
 * Returns `undefined` only without ready text; every state-file problem
 * reads as dispatchd's own empty table.
 */
export async function readReadyParks(
  root: string,
  ready: string | null,
  routerQueue: string | null | undefined,
  options: PrecheckParkReadOptions = {},
): Promise<ReadonlyMap<string, string> | undefined> {
  if (ready === null) return undefined;
  const readText = options.io?.readText ?? probeReadText;
  const readPrompt = options.io?.readPrompt ?? probeReadPrompt;
  const { rows } = parseReadyMarketRows(ready, routerQueue);
  // dispatchd's `seen` dedup keeps each job's first valid row — the line,
  // repo, tier and prompt cells the park key hashes come from that row.
  const firstRow = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    if (!firstRow.has(row.id)) firstRow.set(row.id, row);
  }
  const out = new Map<string, string>();
  if (firstRow.size === 0) return out;
  const state = precheckParkState(
    await readText(join(root, 'queue', 'precheck-parked.json'), PRECHECK_PARKED_MAX_BYTES));
  const candidates = [...firstRow.entries()].filter(([job]) => isRecord(state[job]));
  if (candidates.length === 0) return out;
  const lanes = await candidateLanes(root, readText);
  const nowSeconds = (options.now ?? Date.now()) / 1000;
  // dispatchd reads ready.tsv with splitlines(), so a CRLF or lone-CR
  // ending never reaches the hashed cells or the prompt path; the shared
  // newline-split parser can leave one trailing '\r' on the last cell —
  // drop it here. The normalized line is f[:5] verbatim with only f[2]
  // (the lane column) overwritten by the market's choice, plus the
  // re-dumped spec — the raw cells, not the parser's normalized fields.
  const prepared: { job: string; key: unknown; cols: string[]; specDump: string; promptPath: string }[] = [];
  for (const [job, row] of candidates) {
    const entry = state[job];
    if (!isRecord(entry)) continue;
    const retryAt = entry['retry_at'];
    // parked() compares `now < entry.get("retry_at", 0)`: a missing or
    // non-numeric retry_at reads as due — never parked — and a due entry
    // re-enters the unmodelled precheck path rather than holding.
    if (typeof retryAt !== 'number' || !Number.isFinite(retryAt) || nowSeconds >= retryAt) continue;
    const cols = row.line.replace(/\r+$/, '').split('\t');
    const specDump = specDumpJson(cols, routerQueue, cols[0]!);
    if (specDump === null) continue;
    prepared.push({ job, key: entry['key'], cols, specDump, promptPath: cols[4] ?? '' });
  }
  const promptPaths = [...new Set(prepared.map(p => p.promptPath))];
  const bodies = new Map<string, string>();
  await Promise.all(promptPaths.map(async path => {
    bodies.set(path, await readPrompt(path));
  }));
  for (const { job, key, cols, specDump, promptPath } of prepared) {
    const prompt = bodies.get(promptPath) ?? '';
    for (const lane of lanes) {
      const line = `${cols[0]}\t${cols[1] ?? ''}\t${lane}\t${cols[3] ?? ''}\t${cols[4] ?? ''}\t${specDump}`;
      if (key === parkKey(line, prompt)) {
        out.set(job, lane);
        break;
      }
    }
  }
  return out;
}
