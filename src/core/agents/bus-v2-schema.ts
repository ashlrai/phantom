/**
 * Agent Bus v2 contract (docs/AGENT-BUS.md, "v2"). Schemas and pure rules only:
 * no I/O, no runtime wiring. Claims coordinate; they grant no execution authority.
 */
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { BUS_PRIORITIES } from '../fleet/bus-envelope.js';
// PROVIDERS and BUS_READ_CONTAINS_MAX are pure literals in bus-constants.ts so
// tool input schemas can name them without loading this zod graph; re-exported
// to keep the established import surface.
export { BUS_READ_CONTAINS_MAX, PROVIDERS } from './bus-constants.js';
import { BUS_READ_CONTAINS_MAX, PROVIDERS } from './bus-constants.js';

export const AGENT_BUS_V2_VERSION = 'agent-bus.v2';
export const CLAIM_MIN_LEASE_MS = 1;
export const CLAIM_MAX_LEASE_MS = 3_600_000;
export const BUS_V2_TEXT_MAX = 16_384;

function foldBusReadText(value: string): string {
  return value.toLowerCase().replace(/\s+/g, ' ');
}

/** Normalize non-blank search text. Undefined means absent and null means invalid. */
export function busReadContains(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() === '' || value.length > BUS_READ_CONTAINS_MAX) return null;
  return foldBusReadText(value).trim();
}

/** Match a normalized search string against a displayed field. */
export function busReadTextMatch(value: string, needle: string): boolean {
  return foldBusReadText(value).includes(needle);
}

export const WAKE_KINDS = ['poll', 'webhook', 'email'] as const;
export const PARTICIPANT_STATUSES = ['active', 'idle', 'offline', 'disabled'] as const;
export const WORK_STATUSES = [
  'queued', 'running', 'idle', 'rescheduled', 'blocked', 'done', 'failed', 'terminated',
] as const;
/** The dispatch tiers a `work.post` may declare, lightest first — the same values the queue tiers use. */
export const WORK_TIERS = ['fast', 'mid', 'work', 'frontier'] as const;
export const BODY_KINDS = [
  'note', 'context', 'work.post', 'work.claim', 'work.status', 'work.result', 'work.release', 'wake',
] as const;

/** Same shape as v1 routing labels: printable ASCII, 1-128 chars. */
const label = z.string().regex(/^[\x21-\x7e]{1,128}(?![\s\S])/, 'printable ASCII label, 1-128 chars');
/** A wake target is a name, never a URL or credential: no scheme, query, userinfo or long opaque runs. */
const wakeTarget = z.string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}(?![\s\S])/, 'label only: letters, digits, . _ : -')
  .refine((s) => !/[A-Za-z0-9]{32,}/.test(s), 'looks like a secret, not a label');
export const repoSlugSchema = z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?![\s\S])/, 'owner/name');
const text = z.string().min(1).max(BUS_V2_TEXT_MAX);
const epochMs = z.number().int().nonnegative().safe();
const leaseMs = z.number().int().min(CLAIM_MIN_LEASE_MS).max(CLAIM_MAX_LEASE_MS);
const claimToken = z.string().regex(/^[a-f0-9]{64}(?![\s\S])/, '64 lowercase hex chars');

export const providerSchema = z.enum(PROVIDERS);

export const participantSchema = z.object({
  participantId: label,
  provider: providerSchema,
  displayName: z.string().trim().min(1).max(128),
  capabilities: z.array(z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}(?![\s\S])/)).max(32),
  wake: z.object({ kind: z.enum(WAKE_KINDS), target: wakeTarget }).strict(),
  status: z.enum(PARTICIPANT_STATUSES),
}).strict();
export type Participant = z.infer<typeof participantSchema>;

// ─── Claim keys ─────────────────────────────────────────────────────

export type ParsedClaimKey =
  | { kind: 'repo'; repo: string }
  | { kind: 'path'; repo: string; glob: string }
  | { kind: 'queue'; queue: string }
  | { kind: 'pr'; repo: string; number: number };

const REPO = '[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+';

function hasControl(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) < 0x20 || s.charCodeAt(i) === 0x7f || s.charCodeAt(i) === 0x2028 || s.charCodeAt(i) === 0x2029) return true;
  }
  return false;
}

/** Parse a resource claim key; undefined when malformed. Repo names compare case-insensitively. */
export function parseClaimKey(key: string): ParsedClaimKey | undefined {
  if (hasControl(key)) return undefined;
  let m = new RegExp(`^repo:(${REPO})(?![\\s\\S])`).exec(key);
  if (m) return { kind: 'repo', repo: m[1]!.toLowerCase() };
  m = new RegExp(`^path:(${REPO}):([^\\0]{1,256})(?![\\s\\S])`).exec(key);
  if (m) {
    const glob = m[2]!;
    if (glob.startsWith('/') || glob.split('/').includes('..')) return undefined;
    return { kind: 'path', repo: m[1]!.toLowerCase(), glob };
  }
  m = /^queue:([\x21-\x7e]{1,128})(?![\s\S])/.exec(key);
  if (m) return { kind: 'queue', queue: m[1]! };
  m = new RegExp(`^pr:(${REPO})#([1-9][0-9]{0,8})(?![\\s\\S])`).exec(key);
  if (m) return { kind: 'pr', repo: m[1]!.toLowerCase(), number: Number(m[2]) };
  return undefined;
}

export const claimKeySchema = z.string().refine((k) => parseClaimKey(k) !== undefined, 'invalid claim key');

/** Literal prefix of a glob: everything before the first wildcard character.
 * `globMatches` treats only `*` and `?` as wildcards — `[`, `{` and the rest
 * are literal, so they never end the prefix. */
export function literalPrefix(glob: string): string {
  const i = glob.search(/[*?]/);
  return i === -1 ? glob : glob.slice(0, i);
}

/** Minimal glob match: `**` any chars, `*` any but `/`, `?` one non-`/` char. */
export function globMatches(glob: string, subject: string): boolean {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*') {
      if (glob[i + 1] === '*') { re += '.*'; i++; } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 's').test(subject);
}

// ─── Glob intersection ──────────────────────────────────────────────
// pathGlobsOverlap must answer "does some path match both globs" exactly:
// the coordination table treats a false as proof two claims are disjoint,
// so a missed intersection lets two live claims cover the same paths.

type GlobAtom =
  | { kind: 'lit'; ch: string }
  | { kind: 'seg' }        // `?` — exactly one non-`/` char
  | { kind: 'star-seg' }   // `*` — any run of non-`/` chars
  | { kind: 'star-any' };  // `**` — any run of chars

/** Compile a glob to the atoms globMatches consumes: `**`→`.*`, `*`→`[^/]*`, `?`→`[^/]`, else literal. */
function globAtoms(glob: string): GlobAtom[] {
  const atoms: GlobAtom[] = [];
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i]!;
    if (c === '*') {
      if (glob[i + 1] === '*') { atoms.push({ kind: 'star-any' }); i += 1; }
      else atoms.push({ kind: 'star-seg' });
    } else atoms.push(c === '?' ? { kind: 'seg' } : { kind: 'lit', ch: c });
  }
  return atoms;
}

type ConsumeClass = { t: 'lit'; ch: string } | { t: 'seg' } | { t: 'any' };

function atomClass(atom: GlobAtom): ConsumeClass {
  switch (atom.kind) {
    case 'lit': return { t: 'lit', ch: atom.ch };
    case 'seg':
    case 'star-seg': return { t: 'seg' };
    case 'star-any': return { t: 'any' };
  }
}

/** Whether one consumed character can satisfy both classes at once. */
function classesMeet(a: ConsumeClass, b: ConsumeClass): boolean {
  if (a.t === 'any' || b.t === 'any') return true;
  if (a.t === 'seg') return b.t === 'seg' || b.ch !== '/';
  if (b.t === 'seg') return a.ch !== '/';
  return a.ch === b.ch;
}

const isStarAtom = (atom: GlobAtom): boolean => atom.kind === 'star-seg' || atom.kind === 'star-any';

/** The atoms of one glob that can consume a `/` character: a literal `/`
 * or `**` (which crosses segments). `*`/`?` stay inside one segment. */
const isSlashAtom = (atom: GlobAtom): boolean =>
  (atom.kind === 'lit' && atom.ch === '/') || atom.kind === 'star-any';

/**
 * The NFA positions where the text consumed so far plus one `/` still
 * reaches the glob's end — the "directory spelling" coverage a canonical
 * subject carries when the glob matches `<subject>/`. `canonClaimPath`
 * strips the trailing `/` that makes `src/` and `src` the same scope, so a
 * plain language intersection misses that `src/*`/`src/**` also cover the
 * directory `src` itself through the `src/` spelling. A position accepts
 * when a star-skip path from it reaches a `/`-consumable atom whose
 * remainder closes on star-skips alone — the consumed text plus that one
 * `/` is then a complete match. The end position itself is never
 * dir-accepting — it is the clean accept the caller checks separately.
 */
function dirPreAcceptPositions(atoms: readonly GlobAtom[]): Uint8Array {
  const n = atoms.length;
  // epsEnd[q]: position q closes on star-skips alone — every atom from q
  // on is a skippable star, so a string ending right after the `/` consume
  // still lands on the end position.
  const epsEnd = new Uint8Array(n + 1);
  epsEnd[n] = 1;
  for (let q = n - 1; q >= 0; q -= 1) epsEnd[q] = isStarAtom(atoms[q]!) ? epsEnd[q + 1] : 0;
  const accept = new Uint8Array(n + 1);
  for (let i = 0; i < n; i += 1) {
    for (let p = i; p < n; p += 1) {
      const atom = atoms[p]!;
      if (isSlashAtom(atom)) {
        // A literal `/` advances past itself; `**` consumes the slash and
        // stays — either way only star-skips may remain for the spelling
        // `<subject>/` to be a complete match.
        if (epsEnd[atom.kind === 'star-any' ? p : p + 1] === 1) { accept[i] = 1; break; }
        if (!isStarAtom(atom)) break;
        continue;
      }
      if (!isStarAtom(atom)) break;
    }
  }
  return accept;
}

/**
 * Exact intersection of two globs under globMatches semantics, by product
 * construction over their atom NFAs: a state is the pair of next-atom
 * positions, star atoms may consume their class and stay or be skipped, and
 * every other atom consumes one character and advances. Both sides must
 * consume the same character, so classes must intersect. A side also
 * accepts at its dir-pre positions — the shared string then names a
 * canonical subject the side covers through its trailing-slash spelling,
 * the same scope `canonClaimPath` merges `src/` into `src` under, so the
 * check can err toward a conflict, never toward a miss. O(len(a)·len(b)).
 */
function globLanguagesIntersect(a: string, b: string): boolean {
  const left = globAtoms(a), right = globAtoms(b);
  const leftDir = dirPreAcceptPositions(left), rightDir = dirPreAcceptPositions(right);
  const width = right.length + 1;
  const seen = new Uint8Array((left.length + 1) * width);
  const queue: number[] = [0];
  seen[0] = 1;
  for (let head = 0; head < queue.length; head += 1) {
    const state = queue[head]!;
    const i = Math.floor(state / width), j = state % width;
    if ((i === left.length || leftDir[i] === 1) && (j === right.length || rightDir[j] === 1)) return true;
    if (i < left.length && isStarAtom(left[i]!) && !seen[state + width]) { seen[state + width] = 1; queue.push(state + width); }
    if (j < right.length && isStarAtom(right[j]!) && !seen[state + 1]) { seen[state + 1] = 1; queue.push(state + 1); }
    if (i < left.length && j < right.length && classesMeet(atomClass(left[i]!), atomClass(right[j]!))) {
      const ni = isStarAtom(left[i]!) ? i : i + 1;
      const nj = isStarAtom(right[j]!) ? j : j + 1;
      const next = ni * width + nj;
      if (!seen[next]) { seen[next] = 1; queue.push(next); }
    }
  }
  return false;
}

// ─── Canonical-subject spellings ────────────────────────────────────
// canonClaimPath merges `//` empty segments, `.` segments, leading `./`
// and `/` runs and trailing `/`, so `a//b`, `a/./b`, `/a/b` and `a/b/`
// all name the same canonical subject. A glob covering ANY spelling of
// the subject covers it — the same rule the directory-spelling test
// applies to `<dir>/` — so the wildcard-free branch must ask whether the
// glob's language contains some spelling of the subject, not only the
// canonical or `subject/` strings: `a/**/b` matches the `a//b` spelling
// of `a/b`, and testing just `a/b`/`a/b/` would read the pair disjoint —
// a miss, never the conflict-leaning verdict the contract requires.

interface SpellingNfa {
  /** charTo[s] = concrete-char transitions out of NFA state s. */
  charTo: readonly (readonly { ch: string; to: number }[])[];
  /** epsTo[s] = epsilon targets of NFA state s. */
  epsTo: readonly (readonly number[])[];
  start: number;
  accept: number;
}

/**
 * The NFA of every spelled path canonClaimPath maps to `s`: removable
 * segments (`''` and `.`) may appear before the first subject segment,
 * between any two inside the `/`-led separators, and after the last —
 * the merge canonClaimPath applies, inverted. `s === ''` is the root
 * entry `.`: only removable segments, strings over `/` and `.` with no
 * `..` run.
 */
function spellingNfa(s: string): SpellingNfa {
  const charTo: { ch: string; to: number }[][] = [];
  const epsTo: number[][] = [];
  const add = () => { charTo.push([]); epsTo.push([]); return charTo.length - 1; };
  const link = (from: number, ch: string, to: number) => { charTo[from]!.push({ ch, to }); };
  const skip = (from: number, to: number) => { epsTo[from]!.push(to); };
  const accept = add();

  if (s === '') {
    // (opt '.' '/')* opt '.': every segment removable.
    const r0 = add(), r1 = add();
    skip(r0, accept); link(r0, '/', r0); link(r0, '.', r1);
    skip(r1, accept); link(r1, '/', r0);
    return { charTo, epsTo, start: r0, accept };
  }

  const segs = s.split('/');
  // LEAD = ('.'? '/')*: removable segments before the first subject
  // segment — each rep an optional '.' then a '/'.
  const lead0 = add(), lead1 = add();
  // Segment positions: pos[j] sits before consuming seg[j], pos[len] after.
  const segPos = segs.map(seg => {
    const pos = [add()];
    for (let j = 0; j < seg.length; j += 1) { const q = add(); link(pos[j]!, seg[j]!, q); pos.push(q); }
    return pos;
  });
  // SEP between subject segments: a mandatory '/' then ('.'? '/')* reps —
  // m0 is the rep boundary, m1 a consumed '.' awaiting its '/'.
  const sepM0: number[] = [], sepM1: number[] = [];
  for (let i = 0; i + 1 < segs.length; i += 1) { sepM0.push(add()); sepM1.push(add()); }
  // TRAIL after the last segment: ('/' '.')* — t0 boundary, t1 consumed
  // '/', t2 consumed '/.'.
  const t0 = add(), t1 = add(), t2 = add();

  skip(lead0, segPos[0]![0]!);
  link(lead0, '/', lead0); link(lead0, '.', lead1); link(lead1, '/', lead0);
  for (let i = 0; i < segs.length; i += 1) {
    const pos = segPos[i]!;
    if (i + 1 < segs.length) {
      link(pos[segs[i]!.length]!, '/', sepM0[i]!);
      link(sepM0[i]!, '/', sepM0[i]!); link(sepM0[i]!, '.', sepM1[i]!);
      skip(sepM0[i]!, segPos[i + 1]![0]!);
      link(sepM1[i]!, '/', sepM0[i]!);
    } else {
      skip(pos[segs[i]!.length]!, t0);
    }
  }
  skip(t0, accept); link(t0, '/', t1);
  skip(t1, accept); link(t1, '.', t2); link(t1, '/', t1);
  skip(t2, accept); link(t2, '/', t1);
  return { charTo, epsTo, start: lead0, accept };
}

interface SpellingCoverage {
  /** closureIdx per NFA state: index of its epsilon-closure set. */
  closureOf: readonly number[];
  /** Distinct epsilon-closure sets (sorted NFA state ids). */
  closures: readonly (readonly number[])[];
  /** charFrom[c] = concrete-char transitions inside closure c, each landing
   * on the closure index of its target state. */
  charFrom: readonly (readonly { ch: string; to: number }[])[];
  /** closureHasAccept[c] — the closure reaches the spelled-string end. */
  closureHasAccept: readonly boolean[];
  start: number;
}

/** Epsilon-close the spelling NFA once per subject: closures dedupe to at
 * most one index per NFA state, and charFrom flattens member transitions. */
function spellingCoverage(s: string): SpellingCoverage {
  const nfa = spellingNfa(s);
  const n = nfa.charTo.length;
  const memo = new Map<number, number[]>();
  const closure = (q: number): number[] => {
    const hit = memo.get(q);
    if (hit !== undefined) return hit;
    const seen = new Set<number>([q]);
    const stack = [q];
    while (stack.length > 0) {
      const x = stack.pop()!;
      for (const y of nfa.epsTo[x]!) if (!seen.has(y)) { seen.add(y); stack.push(y); }
    }
    const arr = [...seen].sort((a, b) => a - b);
    memo.set(q, arr);
    return arr;
  };
  const closures: number[][] = [];
  const closureIndex = new Map<string, number>();
  const closureOf = new Array<number>(n);
  for (let q = 0; q < n; q += 1) {
    const arr = closure(q);
    const key = arr.join(',');
    let idx = closureIndex.get(key);
    if (idx === undefined) { idx = closures.length; closureIndex.set(key, idx); closures.push(arr); }
    closureOf[q] = idx;
  }
  const charFrom = closures.map(set => {
    const out: { ch: string; to: number }[] = [];
    for (const q of set) for (const t of nfa.charTo[q]!) out.push({ ch: t.ch, to: closureOf[t.to]! });
    return out;
  });
  return {
    closureOf, closures, charFrom,
    closureHasAccept: closures.map(set => set.includes(nfa.accept)),
    start: closureOf[nfa.start]!,
  };
}

/**
 * Whether the glob's language contains some spelling of the canonical
 * subject `s` — product construction over the glob's atom NFA and the
 * spelling NFA, the same shape globLanguagesIntersect uses: a state is
 * (next glob atom, subject epsilon-closure); star atoms may consume their
 * class and stay or be skipped; every other atom consumes one character
 * and advances. The subject side emits only concrete characters, so the
 * meet check is classesMeet against a literal class. O(len(glob)·len(s)).
 */
function globLanguageIntersectsSpellings(glob: string, subject: string): boolean {
  const atoms = globAtoms(glob);
  const cov = spellingCoverage(subject);
  const width = cov.closures.length;
  const end = atoms.length;
  const seen = new Uint8Array((end + 1) * width);
  const queue: number[] = [cov.start];
  seen[cov.start] = 1;
  for (let head = 0; head < queue.length; head += 1) {
    const state = queue[head]!;
    const i = Math.floor(state / width), cidx = state % width;
    if (i === end && cov.closureHasAccept[cidx]) return true;
    if (i < end && isStarAtom(atoms[i]!) && !seen[(i + 1) * width + cidx]) {
      seen[(i + 1) * width + cidx] = 1; queue.push((i + 1) * width + cidx);
    }
    if (i >= end) continue;
    const cls = atomClass(atoms[i]!);
    for (const t of cov.charFrom[cidx]!) {
      if (!classesMeet(cls, { t: 'lit', ch: t.ch })) continue;
      const ni = isStarAtom(atoms[i]!) ? i : i + 1;
      const next = ni * width + t.to;
      if (!seen[next]) { seen[next] = 1; queue.push(next); }
    }
  }
  return false;
}

/**
 * Canonical repo-relative path form for claim-scope comparison: leading
 * `./`/`/` runs and trailing `/` stripped, `.` segments and empty segments
 * (`//`) dropped — `a/./b`, `a//b` and `a/b` name the same files on disk.
 * `..` segments stay verbatim so callers' own guards still see them, and
 * wildcard segments are untouched: the form only merges distinctions a
 * filesystem resolves anyway, so overlap checks built on it can err toward
 * a conflict, never toward a miss.
 */
export function canonClaimPath(path: string): string {
  return path.replace(/^\.?\/+/, '').replace(/\/+$/, '')
    .split('/').filter(segment => segment !== '' && segment !== '.').join('/');
}

function pathGlobsOverlap(a: string, b: string): boolean {
  // `.`/empty segments canonicalize away before the language comparison —
  // two claim globs differing only by them cover identical file scopes.
  const ca = canonClaimPath(a), cb = canonClaimPath(b);
  if (ca === cb) return true;
  // A wildcard-free side is one concrete subject: the glob must match
  // some spelling of it — canonClaimPath merges `//`, `.` segments,
  // leading `./`/`/` runs and trailing `/`, so `a/**/b` covers the `a/b`
  // subject through its `a//b` spelling even though neither `a/b` nor
  // `a/b/` matches. Testing only those two strings would read the pair
  // disjoint — a miss, never the conflict-leaning verdict the contract
  // requires. An empty canonical glob names only the root entry `.`,
  // whose spellings are exactly the all-removable strings.
  if (!/[*?]/.test(ca)) return globLanguageIntersectsSpellings(cb, ca);
  if (!/[*?]/.test(cb)) return globLanguageIntersectsSpellings(ca, cb);
  return globLanguagesIntersect(ca, cb);
}

/** Pure overlap rule. A repo claim overlaps any path claim in that repo; other kinds never cross. */
export function claimKeysOverlap(a: string, b: string): boolean {
  const x = parseClaimKey(a), y = parseClaimKey(b);
  if (!x || !y) return false;
  if (x.kind === 'repo') return (y.kind === 'repo' || y.kind === 'path') && y.repo === x.repo;
  if (y.kind === 'repo') return x.kind === 'path' && x.repo === y.repo;
  if (x.kind === 'path' && y.kind === 'path') return x.repo === y.repo && pathGlobsOverlap(x.glob, y.glob);
  if (x.kind === 'queue' && y.kind === 'queue') return x.queue === y.queue;
  if (x.kind === 'pr' && y.kind === 'pr') return x.repo === y.repo && x.number === y.number;
  return false;
}

// ─── Claims ─────────────────────────────────────────────────────────

export const claimSchema = z.object({
  claimKey: claimKeySchema,
  owner: label,
  leaseMs,
  token: claimToken,
  leaseUntil: epochMs,
}).strict();
export type Claim = z.infer<typeof claimSchema>;

/** What a 409 shows the loser: who holds it and until when. Never the holder's token. */
export const claimConflictSchema = z.object({
  v: z.literal(2),
  status: z.literal('conflict'),
  holder: z.object({ owner: label, claimKey: claimKeySchema, leaseUntil: epochMs }).strict(),
}).strict();
export type ClaimConflict = z.infer<typeof claimConflictSchema>;

/** Expired claims are free: live only while now < leaseUntil. */
export function claimIsLive(claim: Pick<Claim, 'leaseUntil'>, now: number): boolean {
  return now < claim.leaseUntil;
}

/** First live claim overlapping `claimKey`, or undefined when acquire may proceed (else 409 + holder). */
export function findClaimConflict(
  existing: readonly Claim[], claimKey: string, now: number,
): ClaimConflict['holder'] | undefined {
  for (const c of existing) {
    if (claimIsLive(c, now) && claimKeysOverlap(c.claimKey, claimKey)) {
      return { owner: c.owner, claimKey: c.claimKey, leaseUntil: c.leaseUntil };
    }
  }
  return undefined;
}

/** Only the live claim's token holder may renew, release or complete. Constant-time compare. */
export function mayMutateClaim(claim: Claim, presentedToken: string, now: number): boolean {
  if (!claimIsLive(claim, now) || !claimToken.safeParse(presentedToken).success) return false;
  return timingSafeEqual(Buffer.from(claim.token), Buffer.from(presentedToken));
}

// ─── Body kinds (inside envelope.body.kind) ─────────────────────────

const refs = z.array(z.string().min(1).max(256)).max(32);
const jobId = label;

/**
 * `inReplyTo` cites the envelope id a conversational body answers — the same
 * citation `postBusReply`, `comms bus post --reply-to` and the fleet reply
 * verbs stamp, which `busReplyCitations`, the conversation projection and the
 * pending-work sections already credit. It is a routing label, never proof
 * the cited message existed or was received.
 */
const replyCitation = { inReplyTo: label.optional() } as const;
export const noteBodySchema = z.object({
  kind: z.literal('note'), text, thread: label.optional(), refs: refs.optional(),
  ...replyCitation,
}).strict();
export const contextBodySchema = z.object({
  kind: z.literal('context'), text, thread: label.optional(), refs: refs.optional(),
  ...replyCitation,
}).strict();
/** The optional dispatch spec a work.post may carry; the feed job keeps it verbatim. */
export const workDispatchSchema = z.object({
  tier: z.enum(WORK_TIERS),
  scope: text.max(4000), acceptance: text.max(2000),
}).strict();
export type WorkDispatch = z.infer<typeof workDispatchSchema>;

export const workPostBodySchema = z.object({
  kind: z.literal('work.post'), jobId, title: z.string().min(1).max(256), provider: providerSchema.optional(),
  repo: repoSlugSchema, claimKeys: z.array(claimKeySchema).max(16),
  dispatch: workDispatchSchema.optional(),
}).strict();
/** The outcome codes a `work.result` body reports — reported evidence a
 * worker/peer posted, never a feed job status. */
export const WORK_RESULT_OUTCOMES = ['reserved', 'admitted', 'complete', 'failed'] as const;
export const workResultBodySchema = z.object({
  kind: z.literal('work.result'), jobId, claimKey: claimKeySchema,
  queueId: z.string().regex(/^peer-work-[a-f0-9]{32}$/),
  receiptId: z.string().regex(/^pw-[a-f0-9]{32}$/),
  outcome: z.enum(WORK_RESULT_OUTCOMES),
  reason: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/).optional(),
}).strict();
export type WorkResultOutcome = z.infer<typeof workResultBodySchema>['outcome'];
export const workClaimBodySchema = z.discriminatedUnion('op', [
  z.object({ kind: z.literal('work.claim'), op: z.literal('acquire'), jobId: jobId.optional(),
    claimKey: claimKeySchema, owner: label, leaseMs }).strict(),
  z.object({ kind: z.literal('work.claim'), op: z.literal('renew'), claimKey: claimKeySchema,
    token: claimToken, leaseMs }).strict(),
]);
export const workStatusBodySchema = z.object({
  kind: z.literal('work.status'), jobId, status: z.enum(WORK_STATUSES), detail: text.max(1024).optional(),
}).strict();
export const workReleaseBodySchema = z.object({
  kind: z.literal('work.release'), claimKey: claimKeySchema, token: claimToken,
  outcome: z.enum(['released', 'completed']),
}).strict();
export const wakeBodySchema = z.object({
  kind: z.literal('wake'), target: label, reason: text.max(512), jobId: jobId.optional(),
}).strict();

/** Validates `envelope.body` for v2 messages. v1 bodies without a v2 kind stay valid v1 bodies. */
export const busBodySchema = z.union([
  noteBodySchema, contextBodySchema, workPostBodySchema, workClaimBodySchema,
  workStatusBodySchema, workResultBodySchema, workReleaseBodySchema, wakeBodySchema,
]);

/**
 * The conversation label a `note`/`context` body carries in `thread`, or null
 * for every other body kind and shape. Thread reads match this field only: it
 * is the one v2 body field that ties a question and its answer together.
 */
export function busBodyThread(body: unknown): string | null {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  if (record['kind'] !== 'note' && record['kind'] !== 'context') return null;
  const thread = record['thread'];
  return typeof thread === 'string' && thread.length > 0 ? thread : null;
}

/**
 * The kind discriminator a retained body carries — the same discriminator
 * `busBodySummary` switches on, read verbatim and unvalidated: the v2 `kind`
 * field (`note`, `context`, `work.post`, `work.claim`, `work.status`,
 * `work.result`, `work.release`, `wake`), a `worker-handoff` assignment or a
 * notice kind that shares the store; failing that, the `protocol.kind` a
 * bus-transport v1 envelope wraps, then the `type`/`schema` discriminator the
 * kindless notices key on. A body carrying none of those fields returns null
 * and never matches a body-kind filter. The match is exact and
 * case-sensitive like every other own-field bus filter — an unrecognized but
 * printable value is an honest empty match, never an error and never a
 * widened one.
 */
export function busBodyKind(body: unknown): string | null {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  const field = (key: string): string | null => {
    const value = record[key];
    return typeof value === 'string' && value.trim() ? value : null;
  };
  const kind = field('kind');
  if (kind !== null) return kind;
  const proto = record['protocol'];
  if (proto !== null && typeof proto === 'object' && !Array.isArray(proto)) {
    const pk = (proto as Record<string, unknown>)['kind'];
    if (typeof pk === 'string' && pk.trim()) return pk;
  }
  return field('type') ?? field('schema');
}

/**
 * The outcome a `work.result` body reports — read verbatim and unvalidated
 * like `busBodyThread`/`busBodyKind`: the body's own `outcome` field when its
 * own `kind` is `work.result`, null for every other body kind and shape.
 * Scoping to the v2 `kind` field keeps a `work.release` body's own
 * `released`/`completed` outcome — a different vocabulary — and every
 * kindless notice out of a result-outcome match, so "which retained result
 * receipts report `failed`" is one exact-field read, never a substring or
 * a cross-kind conflation. A `work.result` body whose `outcome` is absent
 * or not a string reports null: no provable outcome, never a match.
 */
export function busBodyResultOutcome(body: unknown): string | null {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  if (record['kind'] !== 'work.result') return null;
  const outcome = record['outcome'];
  return typeof outcome === 'string' && outcome.length > 0 ? outcome : null;
}

/**
 * The claim keys a body declares — read verbatim and unvalidated like
 * `busBodyThread`/`busBodyKind`/`busBodyResultOutcome`: a `work.post` body's
 * `claimKeys` list, a `work.result`/`work.claim`/`work.release` body's own
 * `claimKey`, and nothing for every other body kind and shape. A declared
 * value that is not a string is dropped rather than trusted, so a malformed
 * retained body can never widen a claim-key match — `claimKeysOverlap`
 * parses both sides anyway and a malformed declared key simply never
 * overlaps. Bodies naming no key return an empty list: unknown stays out,
 * never a match.
 */
export function busBodyClaimKeys(body: unknown): string[] {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return [];
  const record = body as Record<string, unknown>;
  const kind = record['kind'];
  if (kind === 'work.post') {
    const keys = record['claimKeys'];
    return Array.isArray(keys) ? keys.filter((key): key is string => typeof key === 'string') : [];
  }
  if (kind === 'work.result' || kind === 'work.claim' || kind === 'work.release') {
    const key = record['claimKey'];
    return typeof key === 'string' && key.length > 0 ? [key] : [];
  }
  return [];
}

/**
 * Whether any claim key the body declares overlaps `key` under the same
 * `claimKeysOverlap` verdict claim acquire, the work feed's `--key` joins
 * and every other claim-key filter apply — a `repo:` query matches declared
 * `repo:`/`path:` keys in that repo, same-kind keys only otherwise, and a
 * body declaring no key never matches.
 */
export function busBodyClaimKeyMatch(body: unknown, key: string): boolean {
  return busBodyClaimKeys(body).some(declared => claimKeysOverlap(key, declared));
}

/**
 * Whether one claim key's own scope sits inside `repo` — the normalized
 * lowercase `owner/name` key `busWorkFeedRepoKey` returns: a `repo:`,
 * `path:` or `pr:` key naming it matches (`parseClaimKey` already
 * lowercases the repo), while `queue:` keys, `board:`/`team:` keys the
 * v2 grammar cannot parse and malformed values name no provable repo and
 * never match — the same scope rule `busClaimRepoMatch` applies to a
 * coordination claim row's own key.
 */
export function claimKeyRepoMatch(claimKey: string, repo: string): boolean {
  const parsed = parseClaimKey(claimKey);
  return parsed !== undefined && parsed.kind !== 'queue' && parsed.repo === repo;
}

/**
 * The repo slug a body provably declares — read verbatim and unvalidated
 * like `busBodyClaimKeys`: a `work.post` body's own `repo` field, null
 * for every other body kind and shape. A `work.post` is the only v2 body
 * carrying a repo field directly; claim-scoped bodies (`work.claim`,
 * `work.release`, `work.result`) name their repo through `claimKey`,
 * which `busBodyRepoMatch` reads via `busBodyClaimKeys` instead.
 */
export function busBodyRepo(body: unknown): string | null {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  if (record['kind'] !== 'work.post') return null;
  const repo = record['repo'];
  return typeof repo === 'string' && repo.length > 0 ? repo : null;
}

/**
 * Whether the body provably scopes to `repo` — the normalized lowercase
 * `owner/name` key `busWorkFeedRepoKey` returns, the same comparison the
 * work feed's `--repo` filter and `busClaimRepoMatch` apply: a
 * `work.post` body's own `repo` slug equal case-insensitively, OR any
 * claim key the body declares (`busBodyClaimKeys` — a `work.post` body's
 * `claimKeys` list or a `work.claim`/`work.release`/`work.result`
 * body's own `claimKey`) repo-scoped to it under `claimKeyRepoMatch`, so
 * "which retained envelopes concern this repo" is one exact-field read.
 * Bodies naming no repo — notes, contexts, statuses, wakes, handoffs,
 * claimable work — never match: unknown stays out, never a match.
 */
export function busBodyRepoMatch(body: unknown, repo: string): boolean {
  const own = busBodyRepo(body);
  if (own !== null && own.toLowerCase() === repo) return true;
  return busBodyClaimKeys(body).some(declared => claimKeyRepoMatch(declared, repo));
}

/**
 * The v2 body kinds that are bus operations rather than mail: `work.post`,
 * `work.status` and `work.result` mutate the work-feed projection,
 * `work.claim` and `work.release` execute against the coordination table.
 * Raw mail-append surfaces — `POST /api/verse/agent-bus`,
 * `phantom_agent_bus_post`, `comms bus post --file` and `comms bus
 * post-batch` — refuse them: each has a dedicated guarded verb
 * (`agents bus work post|status`, `agents bus claim`, the bounded peer
 * dispatch for `work.result`), and an operation body appended as mail
 * bypasses every feed and claim check those verbs run — one malformed
 * retained receipt refuses the whole work-feed projection until its TTL
 * ends, and the verbs then refuse to post until it clears.
 */
export const BUS_OPERATION_BODY_KINDS = [
  'work.post', 'work.status', 'work.result', 'work.claim', 'work.release',
] as const;
export type BusOperationBodyKind = typeof BUS_OPERATION_BODY_KINDS[number];

/**
 * The operational kind a body carries in its own `kind` field — the same
 * own-field discriminator `projectBusWorkFeed` and `executeBusClaimBody`
 * read — or null for mail (`note`, `context`, `wake`, group and notice
 * kinds) and every other shape. Exact and unvalidated like `busBodyKind`'s
 * own-field read: an unrecognized or differently-cased value is not an
 * operation and stays appendable mail, matching the projection which only
 * ever consumes these five spellings.
 */
export function busOperationBodyKind(body: unknown): BusOperationBodyKind | null {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  const kind = (body as Record<string, unknown>)['kind'];
  return typeof kind === 'string' && (BUS_OPERATION_BODY_KINDS as readonly string[]).includes(kind)
    ? kind as BusOperationBodyKind : null;
}

/** Where each operational kind is posted instead — a static routing hint, never authority. */
const BUS_OPERATION_BODY_USE: Record<BusOperationBodyKind, string> = {
  'work.post': 'agents bus work post',
  'work.status': 'agents bus work status',
  'work.result': 'agentnet peers dispatch',
  'work.claim': 'agents bus claim acquire|renew',
  'work.release': 'agents bus claim release',
};

export interface BusOperationBodyRefusal {
  status: 'refused';
  /** The operational kind the refused body carried. */
  kind: BusOperationBodyKind;
  /** The guarded verb family that posts this kind instead. */
  use: string;
}

/** The shared refusal every raw mail-append surface answers for an operation body. */
export function busOperationBodyRefusal(kind: BusOperationBodyKind): BusOperationBodyRefusal {
  return { status: 'refused', kind, use: BUS_OPERATION_BODY_USE[kind] };
}

// ─── Work feed ──────────────────────────────────────────────────────

export const workJobSchema = z.object({
  id: jobId,
  owner: label,
  /** Routing label the work.post announcement was addressed to. */
  to: label,
  provider: providerSchema,
  repo: repoSlugSchema,
  /** The announcement's own title and optional dispatch spec, carried so the feed names the work. */
  title: z.string().min(1).max(256),
  dispatch: workDispatchSchema.optional(),
  /**
   * The P0..P3 band the work.post announcement envelope carried — the one
   * priority field every bus read's `--priority` filter matches, kept on the
   * job so the feed answers "which announced work is urgent" under the same
   * rule inbox, wakes, dead-letters, thread and work mine apply. Optional
   * only because a job record a surface synthesized without the retained
   * announcement has none to report — the projection always stamps it, and
   * a job without one never matches a positive priority filter.
   */
  priority: z.enum(BUS_PRIORITIES).optional(),
  claimKeys: z.array(claimKeySchema).max(16),
  status: z.enum(WORK_STATUSES),
  /** The newest status's optional detail — why the job sits in its current
   * state. A newer status without one clears it; it is never accumulated. */
  detail: text.max(1024).optional(),
  updatedAt: epochMs,
}).strict();
export type WorkJob = z.infer<typeof workJobSchema>;

export const workFeedSchema = z.object({
  v: z.literal(2),
  jobs: z.array(workJobSchema).max(1024),
}).strict();

// ─── Contract summary (for `ashlr agents bus contract`) ─────────────

export function busV2ContractSummary() {
  return {
    schemaVersion: AGENT_BUS_V2_VERSION,
    providers: [...PROVIDERS],
    wakeKinds: [...WAKE_KINDS],
    bodyKinds: [...BODY_KINDS],
    workStatuses: [...WORK_STATUSES],
    workTiers: [...WORK_TIERS],
    claimKeyForms: ['repo:<owner/name>', 'path:<owner/name>:<glob>', 'queue:<queue id>', 'pr:<owner/name>#<n>'],
    claimLeaseMs: { min: CLAIM_MIN_LEASE_MS, max: CLAIM_MAX_LEASE_MS },
    claimsGrantExecutionAuthority: false,
  } as const;
}
