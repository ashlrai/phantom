/**
 * Retro + knowledge persistence (3.15) — private state under ~/.ashlr/learn.
 *
 *   ~/.ashlr/learn/retros/<id>.json     one RetroV1 per task end (0600)
 *   ~/.ashlr/learn/knowledge.json       the review queue + approved notes (0600)
 *   ~/.ashlr/learn/knowledge-hits.jsonl append-only injection hits (0600)
 *   ~/.ashlr/learn/knowledge-runs.jsonl append-only injection runs (0600)
 *   ~/.ashlr/learn/retro-sweep.json     last sweep time + cursors (0600)
 *   ~/.ashlr/learn/retro-sweeps.jsonl   one outcome row per completed sweep (0600)
 *   ~/.ashlr/learn/pruned.jsonl         one row per retention prune (0600)
 *
 * WHY async first: the Verse sidecar serves every route from one thread, so
 * the route reads and writes through fs/promises. The ONE synchronous reader,
 * `readApprovedKnowledgeSync`, exists for prompt builders that are themselves
 * synchronous (fleet brief assembly); it reads one small private file.
 *
 * WHY hits live in their own append-only file: the daemon records hits while
 * Verse records decisions. Two processes rewriting one JSON would lose one
 * side's write; an O_APPEND line never clobbers a decision.
 *
 * Every text field is scrubbed (secrets, home paths, emails) before it is
 * written. Directories are 0700, files 0600, writes are tmp + rename.
 * Paths re-resolve homedir() per call so tests can relocate HOME.
 */
import { createHash, randomBytes } from 'node:crypto';
import { constants, readFileSync } from 'node:fs';
import { appendFile, lstat, mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { scrubPrivateText } from '../../util/scrub.js';
import { acquireLocalStoreLock, ownsLocalStoreLock, releaseLocalStoreLock } from '../../fleet/local-store-lock.js';
import { writePrivateFileAtomicallyAsync } from '../../util/private-file-write.js';
import type { NightlyLesson, NightlyPrior, NightlyProposal, NightlyState } from './nightly-types.js';
import {
  KNOWLEDGE_EVIDENCE_MAX,
  KNOWLEDGE_NOTE_MAX_CHARS,
  RETRO_END_KINDS,
  TASK_KINDS,
  type KnowledgeEvidenceRef,
  type KnowledgeNoteV1,
  type KnowledgeScope,
  type RetroV1,
  type TaskKind,
} from './types.js';

/** Retro files kept on disk; the oldest are pruned past this. */
export const MAX_RETROS = 500;
/** Notes kept in the queue file; the oldest REJECTED are pruned first. */
const MAX_NOTES = 400;
/** The hits log is compacted once it passes this size. */
const HITS_COMPACT_BYTES = 256 * 1024;

export function learnHome(): string {
  return join(homedir(), '.ashlr', 'learn');
}
function retrosDir(): string {
  return join(learnHome(), 'retros');
}
export function knowledgePath(): string {
  return join(learnHome(), 'knowledge.json');
}
function knowledgeHitsPath(): string {
  return join(learnHome(), 'knowledge-hits.jsonl');
}
function sweepStatePath(): string {
  return join(learnHome(), 'retro-sweep.json');
}

export const NIGHTLY_MAX_BYTES = 8 * 1024 * 1024;
export const NIGHTLY_MAX_RECORDS = 10_000;

export function nightlyProposalsPath(): string {
  return join(learnHome(), 'retro-proposals.json');
}

/** Refuse redirected or externally writable paths, including parent directories. */
export async function inspectNightlyDirectory(input: boolean, create = false): Promise<void> {
  const directories = [join(homedir(), '.ashlr'), learnHome()];
  if (input) directories.push(join(learnHome(), 'retro-input'));
  for (const directory of directories) {
    if (create) {
      // Never recursively mkdir through a pre-existing symlinked parent.
      await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
      });
    }
    const s = await lstat(directory);
    if (!s.isDirectory() || s.isSymbolicLink() ||
      (typeof process.getuid === 'function' && s.uid !== process.getuid()) ||
      (process.platform !== 'win32' && (s.mode & 0o022) !== 0)) throw new Error('Unsafe nightly directory');
  }
}

/** Bounded stable read. Missing, torn, replaced and oversized sources are not empty evidence. */
export async function readNightlyFile(path: string, input: boolean): Promise<string> {
  await inspectNightlyDirectory(input);
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const before = await handle.stat();
    const named = await lstat(path);
    if (!before.isFile() || named.isSymbolicLink() || before.nlink !== 1 ||
      before.dev !== named.dev || before.ino !== named.ino || before.size > NIGHTLY_MAX_BYTES ||
      (typeof process.getuid === 'function' && before.uid !== process.getuid()) ||
      (process.platform !== 'win32' && (before.mode & 0o022) !== 0)) throw new Error('Unsafe nightly file');
    const bytes = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error('Short nightly read');
      offset += bytesRead;
    }
    const after = await handle.stat();
    const namedAfter = await lstat(path);
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs ||
      namedAfter.isSymbolicLink() || namedAfter.dev !== before.dev || namedAfter.ino !== before.ino ||
      namedAfter.size !== after.size || namedAfter.mtimeMs !== after.mtimeMs || namedAfter.ctimeMs !== after.ctimeMs) {
      throw new Error('Nightly file changed during read');
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } finally { await handle.close(); }
}

export async function readNightlyInputs(): Promise<{ jobs: unknown[]; reviews: unknown[] }> {
  const parse = (raw: string): unknown[] => {
    if (raw && !raw.endsWith('\n')) throw new Error('Incomplete nightly JSONL');
    const lines = raw.split('\n').filter((line) => line.trim());
    if (lines.length > NIGHTLY_MAX_RECORDS) throw new Error('Nightly input exceeds record bound');
    return lines.map((line) => JSON.parse(line) as unknown);
  };
  const [jobs, reviews] = await Promise.all([
    readNightlyFile(join(learnHome(), 'retro-input', 'jobs.jsonl'), true),
    readNightlyFile(join(learnHome(), 'retro-input', 'review-blocks.jsonl'), true),
  ]);
  return { jobs: parse(jobs), reviews: parse(reviews) };
}

/** Missing output is a first run. Corrupt or unsafe output must never reset deduplication. */
export async function readNightlyState(): Promise<NightlyState | null> {
  let raw: unknown;
  try { raw = JSON.parse(await readNightlyFile(nightlyProposalsPath(), false)) as unknown; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  if (!isRecord(raw) || raw['v'] !== 1 || raw['advisoryOnly'] !== true ||
    typeof raw['completedNight'] !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw['completedNight']) ||
    !['jobs', 'reviews', 'priors', 'lessons', 'proposals'].every((key) => Array.isArray(raw[key]) && raw[key].length <= NIGHTLY_MAX_RECORDS)) {
    throw new Error('Invalid nightly state');
  }
  return raw as unknown as NightlyState;
}

/** One cross-process transaction for deduplication, advisory outputs and completion. */
export async function updateNightlyState(
  update: (state: NightlyState | null) => Promise<NightlyState | null>,
): Promise<'busy' | 'not-due' | 'completed'> {
  await inspectNightlyDirectory(false, true);
  const lock = acquireLocalStoreLock(join(learnHome(), '.retro-nightly.lock'), 0, { anchorPath: homedir(), exactPrivateStorage: true });
  if (!lock) return 'busy';
  try {
    const state = await update(await readNightlyState());
    if (!state) return 'not-due';
    if ([state.jobs, state.reviews, state.priors, state.lessons, state.proposals].some((rows) => rows.length > NIGHTLY_MAX_RECORDS)) {
      throw new Error('Nightly output exceeds record bound');
    }
    const bytes = `${JSON.stringify(state, null, 2)}\n`;
    if (Buffer.byteLength(bytes) > NIGHTLY_MAX_BYTES) throw new Error('Nightly state exceeds byte bound');
    const target = nightlyProposalsPath();
    await writePrivateFileAtomicallyAsync(`${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`, target, bytes, {
      anchorPath: homedir(), label: 'nightly proposals',
      beforePublish: () => { if (!ownsLocalStoreLock(lock)) throw new Error('Nightly lock lost'); },
    });
    return 'completed';
  } finally { releaseLocalStoreLock(lock); }
}

// ---------------------------------------------------------------------------
// Nightly report (read-only projection of retro-proposals.json)
// ---------------------------------------------------------------------------

export const NIGHTLY_REPORT_SCHEMA = 'learn.nightly-report.v1';
/** Per-section item cap; counts always report the exact retained totals. */
const NIGHTLY_REPORT_LIST_LIMIT = 200;

export interface NightlyReportCounts {
  jobs: number;
  reviews: number;
  priors: number;
  lessons: number;
  proposals: number;
}

/**
 * Read-side fold of the nightly ONE-TEAM state for `phm improve nightly`.
 * 'read' is the only state with trustworthy content: 'missing' means no
 * completed nightly state exists (first run); 'unreadable' means the file was
 * unsafe, corrupt, oversized or changed during read. Counts and items stay
 * null/empty unless state==='read' — unknown stays unknown, never zero-filled.
 * Proposals remain advisory; this report never writes, attests or dispatches.
 */
export interface NightlyReport {
  schema: typeof NIGHTLY_REPORT_SCHEMA;
  state: 'read' | 'missing' | 'unreadable';
  /** Absolute path of the state file this report was folded from. */
  path: string;
  /** UTC night (YYYY-MM-DD) the retained state completed; null unless state==='read'. */
  completedNight: string | null;
  /** Exact retained row counts per section; null unless state==='read'. */
  counts: NightlyReportCounts | null;
  /** Items per section are capped at `limit`; compare against counts for the exact total. */
  limit: number;
  /** Advisory Beta posteriors per (repo, arm). */
  priors: NightlyPrior[];
  /** Pending lessons awaiting a proposal or human review. */
  lessons: NightlyLesson[];
  /** Proposed improvement jobs; advisory only. */
  proposals: NightlyProposal[];
}

function nightlyReportLimit(limit: number): number {
  if (!Number.isFinite(limit)) return NIGHTLY_REPORT_LIST_LIMIT;
  return Math.max(1, Math.min(Math.floor(limit), NIGHTLY_REPORT_LIST_LIMIT));
}

function unreadNightlyReport(state: 'missing' | 'unreadable', path: string, limit: number): NightlyReport {
  return {
    schema: NIGHTLY_REPORT_SCHEMA,
    state,
    path,
    completedNight: null,
    counts: null,
    limit: nightlyReportLimit(limit),
    priors: [],
    lessons: [],
    proposals: [],
  };
}

/** Pure fold of a validated NightlyState into the report shape. */
export function buildNightlyReport(state: NightlyState, limit = NIGHTLY_REPORT_LIST_LIMIT): NightlyReport {
  const cap = nightlyReportLimit(limit);
  return {
    schema: NIGHTLY_REPORT_SCHEMA,
    state: 'read',
    path: nightlyProposalsPath(),
    completedNight: state.completedNight,
    counts: {
      jobs: state.jobs.length,
      reviews: state.reviews.length,
      priors: state.priors.length,
      lessons: state.lessons.length,
      proposals: state.proposals.length,
    },
    limit: cap,
    priors: state.priors.slice(0, cap),
    lessons: state.lessons.slice(0, cap),
    proposals: state.proposals.slice(0, cap),
  };
}

/**
 * Read and fold the nightly state. Missing output reports state='missing';
 * unsafe, corrupt or raced output reports state='unreadable' — never throws,
 * so a degraded private file cannot take down the caller.
 */
export async function readNightlyReport(limit = NIGHTLY_REPORT_LIST_LIMIT): Promise<NightlyReport> {
  const path = nightlyProposalsPath();
  let state: NightlyState | null;
  try {
    state = await readNightlyState();
  } catch (error) {
    return unreadNightlyReport((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable', path, limit);
  }
  return state === null ? unreadNightlyReport('missing', path, limit) : buildNightlyReport(state, limit);
}

// ---------------------------------------------------------------------------
// Scrubbing + validation
// ---------------------------------------------------------------------------

/** Scrub and clamp one free-text field. Never throws. */
export function cleanText(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  let text: string;
  try {
    text = scrubPrivateText(value, { emails: true });
  } catch {
    text = value;
  }
  // eslint-disable-next-line no-control-regex -- strip C0 control characters (keep \t \n \r) from persisted text
  text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').replace(/[ \t]+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

export const RETRO_REPO_PATTERN = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
export const RETRO_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/;
const GLOB_PATTERN = /^[A-Za-z0-9_.*?{},/@+-]{1,160}$/;
const KNOWLEDGE_NOTE_ID_PATTERN = /^kn_[0-9a-f]{16}$/;

/** Validate + normalize a scope; returns null when it is not one. */
export function normalizeScope(raw: unknown): KnowledgeScope | null {
  if (!isRecord(raw)) return null;
  const repo = raw['repo'] === null || raw['repo'] === undefined ? null : typeof raw['repo'] === 'string' && RETRO_REPO_PATTERN.test(raw['repo']) ? raw['repo'] : undefined;
  if (repo === undefined) return null;
  const globsRaw = raw['pathGlobs'] ?? [];
  const kindsRaw = raw['taskKinds'] ?? [];
  if (!Array.isArray(globsRaw) || !Array.isArray(kindsRaw) || globsRaw.length > 12 || kindsRaw.length > TASK_KINDS.length) return null;
  const pathGlobs: string[] = [];
  for (const g of globsRaw) {
    if (typeof g !== 'string') return null;
    const glob = g.trim().replace(/^\.?\//, '');
    if (!GLOB_PATTERN.test(glob) || glob.includes('..')) return null;
    if (!pathGlobs.includes(glob)) pathGlobs.push(glob);
  }
  const taskKinds: TaskKind[] = [];
  for (const k of kindsRaw) {
    if (typeof k !== 'string' || !(TASK_KINDS as readonly string[]).includes(k)) return null;
    if (!taskKinds.includes(k as TaskKind)) taskKinds.push(k as TaskKind);
  }
  return { repo, pathGlobs, taskKinds };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRetro(raw: unknown): raw is RetroV1 {
  return isRecord(raw) && raw['v'] === 1 && typeof raw['id'] === 'string' && typeof raw['sourceKey'] === 'string'
    && typeof raw['endedAt'] === 'string' && (RETRO_END_KINDS as readonly string[]).includes(String(raw['endKind']))
    && Array.isArray(raw['candidates']) && Array.isArray(raw['doDifferently']);
}

const EVIDENCE_SHA = /^[0-9a-f]{40}$/;

/** Valid evidence refs only, deduplicated, at most KNOWLEDGE_EVIDENCE_MAX (newest kept); undefined when none. */
export function normalizeEvidence(raw: unknown): KnowledgeEvidenceRef[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: KnowledgeEvidenceRef[] = [];
  const seen = new Set<string>();
  for (const r of raw) {
    if (!isRecord(r) || (r['kind'] !== 'pr' && r['kind'] !== 'ci' && r['kind'] !== 'review')) continue;
    if (typeof r['repository'] !== 'string' || !RETRO_REPO_PATTERN.test(r['repository'])) continue;
    const number = Number.isSafeInteger(r['number']) && (r['number'] as number) > 0 ? r['number'] as number : null;
    const sha = typeof r['sha'] === 'string' && EVIDENCE_SHA.test(r['sha']) ? r['sha'] : null;
    const detail = typeof r['detail'] === 'string' ? cleanText(r['detail'], 120) || null : null;
    if (number === null && sha === null) continue;
    const ref: KnowledgeEvidenceRef = { kind: r['kind'], repository: r['repository'], number, sha, detail };
    const key = JSON.stringify(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(ref);
  }
  return out.length ? out.slice(-KNOWLEDGE_EVIDENCE_MAX) : undefined;
}

function isNote(raw: unknown): raw is KnowledgeNoteV1 {
  return isRecord(raw) && raw['v'] === 1 && typeof raw['id'] === 'string' && typeof raw['text'] === 'string'
    && (raw['status'] === 'pending' || raw['status'] === 'approved' || raw['status'] === 'rejected')
    && normalizeScope(raw['scope']) !== null;
}

/** Retro id from its source key: one task end ⇒ one retro, however often the sweep sees it. */
export function retroIdFor(sourceKey: string): string {
  return `rt_${createHash('sha256').update(sourceKey, 'utf8').digest('hex').slice(0, 20)}`;
}

/** Note id from its normalized text + scope: the same lesson suggested twice is one note. */
export function noteIdFor(text: string, scope: KnowledgeScope): string {
  const norm = text.toLowerCase().replace(/\s+/g, ' ').trim();
  const key = `${norm}\u0000${(scope.repo ?? '').toLowerCase()}\u0000${[...scope.pathGlobs].sort().join(',')}\u0000${[...scope.taskKinds].sort().join(',')}`;
  return `kn_${createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 16)}`;
}

// ---------------------------------------------------------------------------
// Low-level private I/O
// ---------------------------------------------------------------------------

async function ensurePrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
}

/** tmp (0600, exclusive) + rename. */
async function writePrivateAtomic(path: string, content: string): Promise<void> {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    await rename(tmp, path);
  } catch (err) {
    await unlink(tmp).catch(() => undefined);
    throw err;
  }
}

async function writePrivateJson(path: string, value: unknown, dir: string): Promise<void> {
  await ensurePrivateDir(dir);
  await writePrivateAtomic(path, `${JSON.stringify(value, null, 2)}\n`);
}

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as unknown;
  } catch {
    return null;
  }
}

/**
 * In-process serialization of read-modify-write on the knowledge file: the
 * Verse server can receive two decisions at once.
 */
let knowledgeChain: Promise<unknown> = Promise.resolve();
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const run = knowledgeChain.then(fn, fn);
  knowledgeChain = run.catch(() => undefined);
  return run;
}

// ---------------------------------------------------------------------------
// Retros
// ---------------------------------------------------------------------------

export async function retroExists(id: string): Promise<boolean> {
  try {
    await stat(join(retrosDir(), `${id}.json`));
    return true;
  } catch {
    return false;
  }
}

/** Persist a retro (text fields are expected to be clean already; they are scrubbed again). */
export async function saveRetro(retro: RetroV1): Promise<void> {
  const safe: RetroV1 = {
    ...retro,
    asked: cleanText(retro.asked, 600),
    happened: cleanText(retro.happened, 600),
    rootCause: retro.rootCause
      ? { ...retro.rootCause, detail: cleanText(retro.rootCause.detail, 400), label: cleanText(retro.rootCause.label, 60), evidence: cleanText(retro.rootCause.evidence, 80) }
      : null,
    doDifferently: retro.doDifferently.map((d) => cleanText(d, 300)).filter(Boolean).slice(0, 5),
    betterPrompt: retro.betterPrompt ? cleanText(retro.betterPrompt, 1200) || null : null,
    candidates: retro.candidates.map((c) => {
      const evidence = normalizeEvidence(c.evidence);
      return { text: cleanText(c.text, KNOWLEDGE_NOTE_MAX_CHARS), scope: c.scope, ...(evidence ? { evidence } : {}) };
    }).filter((c) => c.text).slice(0, 4),
  };
  await writePrivateJson(join(retrosDir(), `${safe.id}.json`), safe, retrosDir());
}

/** Newest first (by endedAt), bounded. Unreadable files are skipped. */
export async function listRetros(limit = MAX_RETROS): Promise<RetroV1[]> {
  let names: string[];
  try {
    names = (await readdir(retrosDir())).filter((n) => /^rt_[0-9a-f]{20}\.json$/.test(n));
  } catch {
    return [];
  }
  const out: RetroV1[] = [];
  for (const name of names.slice(0, MAX_RETROS * 2)) {
    const raw = await readJson(join(retrosDir(), name));
    if (isRetro(raw)) out.push(raw);
  }
  out.sort((a, b) => b.endedAt.localeCompare(a.endedAt) || a.id.localeCompare(b.id));
  return out.slice(0, limit);
}

/** Drop the oldest retros past MAX_RETROS. Best-effort; drops journal to pruned.jsonl. */
export async function pruneRetros(): Promise<number> {
  const all = await listRetros(MAX_RETROS * 2);
  const dropped = all.slice(MAX_RETROS);
  let removed = 0;
  for (const old of dropped) {
    await unlink(join(retrosDir(), `${old.id}.json`)).then(() => { removed += 1; }, () => undefined);
  }
  if (removed > 0) {
    await recordLearnPrune('retros', dropped.map((r) => ({
      id: r.id,
      kind: r.endKind,
      at: cleanPruneAt(r.endedAt),
      repo: r.repo ?? null,
      source: r.source,
    })));
  }
  return removed;
}

// ---------------------------------------------------------------------------
// Knowledge notes
// ---------------------------------------------------------------------------

interface KnowledgeFileV1 {
  v: 1;
  notes: KnowledgeNoteV1[];
}

function parseKnowledge(raw: unknown): KnowledgeNoteV1[] {
  if (!isRecord(raw) || raw['v'] !== 1 || !Array.isArray(raw['notes'])) return [];
  return raw['notes'].filter(isNote).map((n) => {
    const evidence = normalizeEvidence(n.evidence);
    const { evidence: _drop, ...rest } = n;
    return { ...rest, scope: normalizeScope(n.scope)!, ...(evidence ? { evidence } : {}) };
  });
}

export async function readKnowledge(): Promise<KnowledgeNoteV1[]> {
  return parseKnowledge(await readJson(knowledgePath()));
}

/**
 * Synchronous read of the APPROVED notes, for synchronous prompt builders.
 * One small private file under ~/.ashlr/learn — never an operator folder.
 */
export function readApprovedKnowledgeSync(): KnowledgeNoteV1[] {
  try {
    return parseKnowledge(JSON.parse(readFileSync(knowledgePath(), 'utf8')) as unknown).filter((n) => n.status === 'approved');
  } catch {
    return [];
  }
}

function pruneNotes(notes: KnowledgeNoteV1[]): { notes: KnowledgeNoteV1[]; dropped: KnowledgeNoteV1[] } {
  if (notes.length <= MAX_NOTES) return { notes, dropped: [] };
  const byAge = (a: KnowledgeNoteV1, b: KnowledgeNoteV1) => a.createdAt.localeCompare(b.createdAt);
  const rejected = notes.filter((n) => n.status === 'rejected').sort(byAge);
  const drop = new Set<string>();
  for (const n of rejected) {
    if (notes.length - drop.size <= MAX_NOTES) break;
    drop.add(n.id);
  }
  // Still over: the oldest PENDING go next. Approved notes are never pruned.
  const pending = notes.filter((n) => n.status === 'pending').sort(byAge);
  for (const n of pending) {
    if (notes.length - drop.size <= MAX_NOTES) break;
    drop.add(n.id);
  }
  return {
    notes: notes.filter((n) => !drop.has(n.id)),
    dropped: notes.filter((n) => drop.has(n.id)),
  };
}

/** Read-modify-write of the knowledge file, serialized in-process. */
export function updateKnowledge<T>(mutate: (notes: KnowledgeNoteV1[]) => { notes: KnowledgeNoteV1[]; result: T }): Promise<T> {
  return serialized(async () => {
    const current = await readKnowledge();
    const { notes, result } = mutate(current);
    const pruned = pruneNotes(notes);
    const file: KnowledgeFileV1 = { v: 1, notes: pruned.notes };
    await writePrivateJson(knowledgePath(), file, learnHome());
    if (pruned.dropped.length > 0) {
      await recordLearnPrune('notes', pruned.dropped.map((n) => ({
        id: n.id,
        kind: n.status,
        at: cleanPruneAt(n.createdAt),
        seen: n.seen,
        repo: n.scope.repo ?? null,
        source: n.source,
        text: n.text.slice(0, PRUNED_TEXT_CHARS),
      })));
    }
    return result;
  });
}

// ---------------------------------------------------------------------------
// Hits
// ---------------------------------------------------------------------------

/** Append one hit line per injected note. Fire-and-forget safe: never rejects. */
export async function recordKnowledgeHits(ids: readonly string[], at: string = new Date().toISOString()): Promise<void> {
  const clean = ids.filter((id) => KNOWLEDGE_NOTE_ID_PATTERN.test(id));
  if (clean.length === 0) return;
  try {
    await ensurePrivateDir(learnHome());
    await appendFile(knowledgeHitsPath(), clean.map((id) => `${JSON.stringify({ id, at })}\n`).join(''), { encoding: 'utf8', mode: 0o600 });
    const size = (await stat(knowledgeHitsPath())).size;
    if (size > HITS_COMPACT_BYTES) await compactHits();
  } catch {
    /* a lost hit is a lost counter, never a lost lesson */
  }
}

export interface HitTotals {
  hits: number;
  lastHitAt: string | null;
}

export async function readKnowledgeHits(): Promise<Map<string, HitTotals>> {
  const out = new Map<string, HitTotals>();
  let raw: string;
  try {
    raw = await readFile(knowledgeHitsPath(), 'utf8');
  } catch {
    return out;
  }
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as { id?: unknown; at?: unknown; n?: unknown };
      if (typeof row.id !== 'string' || typeof row.at !== 'string') continue;
      const n = typeof row.n === 'number' && Number.isInteger(row.n) && row.n > 0 ? row.n : 1;
      const prev = out.get(row.id) ?? { hits: 0, lastHitAt: null };
      out.set(row.id, { hits: prev.hits + n, lastHitAt: prev.lastHitAt && prev.lastHitAt > row.at ? prev.lastHitAt : row.at });
    } catch {
      /* skip a torn line */
    }
  }
  return out;
}

/** Rewrite the hits log as one summed line per note. */
async function compactHits(): Promise<void> {
  const totals = await readKnowledgeHits();
  const lines = [...totals].map(([id, t]) => JSON.stringify({ id, at: t.lastHitAt, n: t.hits })).join('\n');
  await writePrivateAtomic(knowledgeHitsPath(), lines ? `${lines}\n` : '').catch(() => undefined);
}

// ---------------------------------------------------------------------------
// Injection runs (trajectory correlation)
// ---------------------------------------------------------------------------
//
// knowledge-hits.jsonl counts injections for ranking; it carries no join key,
// so "which run saw this note, and how did that run end" was unanswerable.
// knowledge-runs.jsonl records one row per real injection — the trajectory id
// the dispatch minted (`run:<attemptId>`, the same key trajectory-records
// joins on) plus the note ids that reached its prompt — so a later read can
// attribute each note's served runs to terminal/realized trajectory outcomes.
// Cloud tasks keep their own attribution (cloud task `lessons` + the holdout
// trial) and never write here.

export function knowledgeRunsPath(): string {
  return join(learnHome(), 'knowledge-runs.jsonl');
}

/** Bounded opaque trajectory id — the `kind:body` shape trajectory records use. */
const RUN_ID_PATTERN = /^[A-Za-z][A-Za-z0-9]*:[A-Za-z0-9][A-Za-z0-9_.-]{0,220}$/;
/** Newest rows kept when the log compacts; the join window is far smaller. */
const RUNS_KEEP_ROWS = 2048;
/** Compact once the log passes this size (well under the kept-rows footprint). */
const RUNS_COMPACT_BYTES = 512 * 1024;
/** Tail bytes a read inspects; older rows are outside every join window. */
const RUNS_READ_BYTES = 2 * 1024 * 1024;
const RUNS_MAX_ROWS = 20_000;

/**
 * Append one injection-run row: the trajectory a note set was injected into.
 * Fire-and-forget safe: never rejects; a lost row is a lost correlation, never
 * a lost note. Invalid ids are dropped rather than recorded raw.
 */
export async function recordKnowledgeRuns(
  trajectoryId: string,
  ids: readonly string[],
  at: string = new Date().toISOString(),
): Promise<void> {
  const clean = [...new Set(ids.filter((id) => KNOWLEDGE_NOTE_ID_PATTERN.test(id)))].sort();
  if (!RUN_ID_PATTERN.test(trajectoryId) || clean.length === 0) return;
  try {
    await ensurePrivateDir(learnHome());
    await appendFile(knowledgeRunsPath(), `${JSON.stringify({ trajectoryId, ids: clean, at })}\n`, { encoding: 'utf8', mode: 0o600 });
    const size = (await stat(knowledgeRunsPath())).size;
    if (size > RUNS_COMPACT_BYTES) await compactRuns();
  } catch {
    /* a lost run row is a lost correlation, never a lost lesson */
  }
}

export interface KnowledgeRunsRead {
  /** 'missing' = no correlated injections recorded yet; 'degraded' = unsafe/unreadable. */
  state: 'read' | 'missing' | 'degraded';
  /** note id → distinct trajectory ids the note was injected into (retained tail). */
  byNote: Map<string, Set<string>>;
  /** The retained tail dropped older bytes — per-note run counts are a floor, not a total. */
  truncated: boolean;
}

/** Bounded tail read of the runs log; malformed lines are skipped, never fatal. */
export async function readKnowledgeRuns(): Promise<KnowledgeRunsRead> {
  const out: KnowledgeRunsRead = { state: 'read', byNote: new Map(), truncated: false };
  const file = knowledgeRunsPath();
  let raw: string;
  try {
    const size = (await stat(file)).size;
    if (size > RUNS_READ_BYTES) {
      out.truncated = true;
      const handle = await open(file, 'r');
      try {
        const buf = Buffer.alloc(RUNS_READ_BYTES);
        const { bytesRead } = await handle.read(buf, 0, RUNS_READ_BYTES, size - RUNS_READ_BYTES);
        raw = buf.subarray(0, bytesRead).toString('utf8');
        const nl = raw.indexOf('\n');
        if (nl >= 0) raw = raw.slice(nl + 1); // drop the partial first line
      } finally {
        await handle.close();
      }
    } else {
      raw = await readFile(file, 'utf8');
    }
  } catch (error) {
    out.state = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'degraded';
    return out;
  }
  let rows = 0;
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    if (++rows > RUNS_MAX_ROWS) { out.truncated = true; break; }
    try {
      const row = JSON.parse(line) as { trajectoryId?: unknown; ids?: unknown };
      if (typeof row.trajectoryId !== 'string' || !RUN_ID_PATTERN.test(row.trajectoryId) ||
        !Array.isArray(row.ids)) continue;
      for (const id of row.ids) {
        if (typeof id !== 'string' || !KNOWLEDGE_NOTE_ID_PATTERN.test(id)) continue;
        const set = out.byNote.get(id) ?? new Set<string>();
        set.add(row.trajectoryId);
        out.byNote.set(id, set);
      }
    } catch {
      /* skip a torn line */
    }
  }
  return out;
}

/** Rewrite the runs log as its newest RUNS_KEEP_ROWS rows. */
async function compactRuns(): Promise<void> {
  const file = knowledgeRunsPath();
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch {
    return;
  }
  const lines = raw.split('\n').filter((line) => line.trim());
  const kept = lines.slice(-RUNS_KEEP_ROWS);
  await writePrivateAtomic(file, kept.length ? `${kept.join('\n')}\n` : '').catch(() => undefined);
}

// ---------------------------------------------------------------------------
// Sweep state
// ---------------------------------------------------------------------------

export interface SweepStateV1 {
  v: 1;
  sweptAt: string | null;
  /** Retros created by the last sweep. */
  lastCreated: number;
  /** Model-pass calls per local day (YYYY-MM-DD), last 7 days kept. */
  modelCalls: Record<string, number>;
}

export async function readSweepState(): Promise<SweepStateV1> {
  const raw = await readJson(sweepStatePath());
  if (isRecord(raw) && raw['v'] === 1) {
    const calls: Record<string, number> = {};
    if (isRecord(raw['modelCalls'])) {
      for (const [day, n] of Object.entries(raw['modelCalls'])) {
        if (/^\d{4}-\d{2}-\d{2}$/.test(day) && typeof n === 'number' && Number.isInteger(n) && n >= 0) calls[day] = n;
      }
    }
    return {
      v: 1,
      sweptAt: typeof raw['sweptAt'] === 'string' ? raw['sweptAt'] : null,
      lastCreated: typeof raw['lastCreated'] === 'number' ? raw['lastCreated'] : 0,
      modelCalls: calls,
    };
  }
  return { v: 1, sweptAt: null, lastCreated: 0, modelCalls: {} };
}

export async function writeSweepState(state: SweepStateV1): Promise<void> {
  await writePrivateJson(sweepStatePath(), state, learnHome());
}

// ---------------------------------------------------------------------------
// Sweep journal (completed-sweep outcome evidence)
// ---------------------------------------------------------------------------
//
// runSweep returns {created, candidates, modelRefined, unavailable} but until
// now only POST /api/verse/learning/lessons/sweep callers saw it: the hourly
// sweep-timer and the stale-GET kick both discard the result, and
// retro-sweep.json keeps cursors only. A sweep whose sources keep failing
// produced created:0 with a fresh sweptAt — indistinguishable from a quiet
// window — so the learning pipeline could stall silently forever. This journal
// appends one learn.retro-sweep.v1 row per COMPLETED sweep; the self-
// improvement backlog folds it (src/core/improve/retro-sweep-backlog.ts).
// A sweep that throws mid-run writes no row: it did not complete.

export const RETRO_SWEEP_JOURNAL_SCHEMA = 'learn.retro-sweep.v1' as const;

/**
 * Closed vocabulary of unavailable-source labels runSweep can record.
 * The feed validates journal rows against it; sweep.ts's guard labels and
 * store-failure pushes must stay inside this list.
 */
export const RETRO_SWEEP_SOURCES = [
  'ledger',
  'inbox',
  'cloud',
  'devin',
  'leader',
  'outside-pr',
  'execution-feedback',
  'execution-feedback-partial',
  'execution-proposal-join',
  'retro-store',
  'knowledge-store',
] as const;
export type RetroSweepSource = (typeof RETRO_SWEEP_SOURCES)[number];

/** One learn.retro-sweep.v1 journal row: the completed sweep's outcome. */
export interface RetroSweepJournalRow {
  v: 1;
  /** ISO timestamp of the sweep (the same sweptAt the result carries). */
  sweptAt: string;
  /** Retros persisted this sweep. */
  created: number;
  /** Suggested-knowledge candidates enqueued this sweep. */
  candidates: number;
  /** Retros the optional model pass refined this sweep. */
  modelRefined: number;
  /** Sources that could not be read or written this sweep (deduped, sorted). */
  unavailable: string[];
}

/** Newest rows kept when the journal compacts; the feed's window is far smaller. */
const SWEEPS_KEEP_ROWS = 2048;
/** Compact once the journal passes this size (well under the kept-rows footprint). */
const SWEEPS_COMPACT_BYTES = 512 * 1024;
/** Tail bytes a read inspects; older rows are outside every recurrence window. */
const SWEEPS_READ_BYTES = 1024 * 1024;
const SWEEPS_MAX_ROWS = 8192;

export function retroSweepsPath(): string {
  return join(learnHome(), 'retro-sweeps.jsonl');
}

function cleanSweepCount(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/**
 * Append one completed-sweep outcome row. Fire-and-forget safe: never
 * rejects; a lost row is lost evidence, never a lost sweep. The row mirrors
 * RetroSweepResult; malformed counts clamp to 0 and unavailable labels are
 * deduped + sorted defensively.
 */
export async function recordRetroSweep(outcome: {
  sweptAt: string;
  created: number;
  candidates: number;
  modelRefined: number;
  unavailable: readonly string[];
}): Promise<void> {
  if (typeof outcome.sweptAt !== 'string' || !Number.isFinite(Date.parse(outcome.sweptAt))) return;
  const row: RetroSweepJournalRow = {
    v: 1,
    sweptAt: outcome.sweptAt,
    created: cleanSweepCount(outcome.created),
    candidates: cleanSweepCount(outcome.candidates),
    modelRefined: cleanSweepCount(outcome.modelRefined),
    unavailable: [...new Set(outcome.unavailable.filter((s): s is string => typeof s === 'string' && s.length > 0 && s.length <= 80))].sort(),
  };
  try {
    await ensurePrivateDir(learnHome());
    await appendFile(retroSweepsPath(), `${JSON.stringify(row)}\n`, { encoding: 'utf8', mode: 0o600 });
    const size = (await stat(retroSweepsPath())).size;
    if (size > SWEEPS_COMPACT_BYTES) await compactRetroSweeps();
  } catch {
    /* a lost journal row is lost evidence, never a lost sweep */
  }
}

export interface RetroSweepJournalRead {
  /** 'missing' = no completed sweep journaled yet; 'degraded' = unsafe/unreadable. */
  state: 'read' | 'missing' | 'degraded';
  /** Validated rows in file order (oldest → newest). */
  rows: RetroSweepJournalRow[];
  /** The bounded tail read dropped older bytes or hit the row cap. */
  truncated: boolean;
  /** Lines that failed the journal contract; skipped, never folded. */
  invalidRows: number;
}

function isSweepJournalRow(raw: unknown): raw is RetroSweepJournalRow {
  if (!isRecord(raw) || raw['v'] !== 1) return false;
  if (typeof raw['sweptAt'] !== 'string' || !Number.isFinite(Date.parse(raw['sweptAt']))) return false;
  for (const key of ['created', 'candidates', 'modelRefined'] as const) {
    const n = raw[key];
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) return false;
  }
  const unavailable = raw['unavailable'];
  if (!Array.isArray(unavailable)) return false;
  return unavailable.every((s) => typeof s === 'string' && (RETRO_SWEEP_SOURCES as readonly string[]).includes(s));
}

/** Bounded tail read of the sweep journal; malformed lines are counted, never fatal. */
export async function readRetroSweeps(): Promise<RetroSweepJournalRead> {
  const out: RetroSweepJournalRead = { state: 'read', rows: [], truncated: false, invalidRows: 0 };
  const file = retroSweepsPath();
  let raw: string;
  try {
    const size = (await stat(file)).size;
    if (size > SWEEPS_READ_BYTES) {
      out.truncated = true;
      const handle = await open(file, 'r');
      try {
        const buf = Buffer.alloc(SWEEPS_READ_BYTES);
        const { bytesRead } = await handle.read(buf, 0, SWEEPS_READ_BYTES, size - SWEEPS_READ_BYTES);
        raw = buf.subarray(0, bytesRead).toString('utf8');
        const nl = raw.indexOf('\n');
        if (nl >= 0) raw = raw.slice(nl + 1); // drop the partial first line
      } finally {
        await handle.close();
      }
    } else {
      raw = await readFile(file, 'utf8');
    }
  } catch (error) {
    out.state = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'degraded';
    return out;
  }
  let lines = 0;
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    if (++lines > SWEEPS_MAX_ROWS) { out.truncated = true; break; }
    try {
      const row = JSON.parse(line) as unknown;
      if (!isSweepJournalRow(row)) { out.invalidRows += 1; continue; }
      out.rows.push({ ...row, unavailable: [...new Set(row.unavailable)].sort() });
    } catch {
      out.invalidRows += 1;
    }
  }
  return out;
}

/** Rewrite the sweep journal as its newest SWEEPS_KEEP_ROWS rows. */
async function compactRetroSweeps(): Promise<void> {
  const file = retroSweepsPath();
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch {
    return;
  }
  const lines = raw.split('\n').filter((line) => line.trim());
  const kept = lines.slice(-SWEEPS_KEEP_ROWS);
  await writePrivateAtomic(file, kept.length ? `${kept.join('\n')}\n` : '').catch(() => undefined);
}

// ---------------------------------------------------------------------------
// Nightly retro run journal (per-attempt outcome evidence)
// ---------------------------------------------------------------------------
//
// runNightlyRetro (nightly.ts) returns {status, jobs, reviews, proposals} but
// until now only the sweep timer's onNightly observability callback saw it —
// and production wires no onNightly, so the result was discarded entirely.
// A due night whose run threw inside the state transaction — corrupt or
// unsafe retro-proposals.json, a malformed retro-input line, a conflicting
// observation, a failed private write — returned 'unavailable' with the same
// empty counts a quiet night carries, and the next due tick retried silently
// forever: the priors/lessons/proposals mining could stall with no surface
// ever turning it into work. This journal appends one journaled row per
// terminal attempt outcome — 'completed' (with the mined counts),
// 'unavailable' or 'busy' — under the same fire-and-forget contract
// recordRetroSweep keeps; the self-improvement backlog folds it
// (src/core/improve/nightly-retro-backlog.ts). Routine gate outcomes
// ('disabled' config, 'not-due' before 02:00 or already completed tonight)
// are schedule position, not run evidence, and write no row.

export const NIGHTLY_RETRO_JOURNAL_SCHEMA = 'learn.nightly-retro.v1' as const;

/** Terminal outcomes the journal records; routine gates ('disabled', 'not-due') never reach it. */
export const NIGHTLY_RETRO_STATUSES = ['completed', 'unavailable', 'busy'] as const;
export type NightlyRetroRunStatus = (typeof NIGHTLY_RETRO_STATUSES)[number];

/** One journaled nightly retro attempt: {v:1, at, status} plus counts on 'completed'. */
export interface NightlyRetroJournalRow {
  v: 1;
  /** ISO timestamp of the attempt (the run's own clock). */
  at: string;
  /** Terminal outcome the run recorded. */
  status: NightlyRetroRunStatus;
  /** Retained job-input rows — present only on 'completed'. */
  jobs?: number;
  /** Retained review-input rows — present only on 'completed'. */
  reviews?: number;
  /** Mined proposals this night — present only on 'completed'. */
  proposals?: number;
}

/** Newest rows kept when the journal compacts; the feed's window is far smaller. */
const NIGHTLY_RETRO_KEEP_ROWS = 2048;
/** Compact once the journal passes this size (well under the kept-rows footprint). */
const NIGHTLY_RETRO_COMPACT_BYTES = 512 * 1024;
/** Tail bytes a read inspects; older rows are outside every recurrence window. */
const NIGHTLY_RETRO_READ_BYTES = 1024 * 1024;
const NIGHTLY_RETRO_MAX_ROWS = 8192;

export function nightlyRetroPath(): string {
  return join(learnHome(), 'nightly-retro.jsonl');
}

function isNightlyCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isNightlyRetroJournalRow(raw: unknown): raw is NightlyRetroJournalRow {
  if (!isRecord(raw) || raw['v'] !== 1) return false;
  if (typeof raw['at'] !== 'string' || !Number.isFinite(Date.parse(raw['at']))) return false;
  const status = raw['status'];
  if (typeof status !== 'string' || !(NIGHTLY_RETRO_STATUSES as readonly string[]).includes(status)) return false;
  const keys = ['jobs', 'reviews', 'proposals'] as const;
  // 'completed' rows carry the mined counts; every other outcome records
  // status only — absent means unknown, never a fabricated zero.
  return status === 'completed'
    ? keys.every((key) => isNightlyCount(raw[key]))
    : keys.every((key) => raw[key] === undefined);
}

/**
 * Append one terminal nightly-retro outcome row. Fire-and-forget safe:
 * never rejects; a lost row is lost evidence, never a lost run. The row
 * mirrors NightlyRetroResult's journaled fields; malformed counts clamp to
 * 0 defensively and non-completed outcomes carry no counts. The write runs
 * the same directory safety inspection the state transaction uses, so a
 * redirected ~/.ashlr or learn directory can never become a journal sink,
 * and a planted or unsafe journal file is refused rather than appended.
 */
export async function recordNightlyRetroRun(outcome: {
  at: string;
  status: NightlyRetroRunStatus;
  jobs?: number;
  reviews?: number;
  proposals?: number;
}): Promise<void> {
  if (typeof outcome.at !== 'string' || !Number.isFinite(Date.parse(outcome.at))) return;
  if (!(NIGHTLY_RETRO_STATUSES as readonly string[]).includes(outcome.status)) return;
  const row: NightlyRetroJournalRow = { v: 1, at: outcome.at, status: outcome.status };
  if (outcome.status === 'completed') {
    row.jobs = cleanSweepCount(outcome.jobs);
    row.reviews = cleanSweepCount(outcome.reviews);
    row.proposals = cleanSweepCount(outcome.proposals);
  }
  try {
    await inspectNightlyDirectory(false, true);
    const file = nightlyRetroPath();
    try {
      const named = await lstat(file);
      if (!named.isFile() || named.isSymbolicLink() ||
        (typeof process.getuid === 'function' && named.uid !== process.getuid()) ||
        (process.platform !== 'win32' && (named.mode & 0o022) !== 0)) return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return;
    }
    await appendFile(file, `${JSON.stringify(row)}\n`, { encoding: 'utf8', mode: 0o600 });
    const size = (await stat(file)).size;
    if (size > NIGHTLY_RETRO_COMPACT_BYTES) await compactNightlyRetroRuns();
  } catch {
    /* a lost journal row is lost evidence, never a lost run */
  }
}

export interface NightlyRetroJournalRead {
  /** 'missing' = no journaled run yet; 'degraded' = unsafe/unreadable. */
  state: 'read' | 'missing' | 'degraded';
  /** Validated rows in file order (oldest → newest). */
  rows: NightlyRetroJournalRow[];
  /** The bounded tail read dropped older bytes or hit the row cap. */
  truncated: boolean;
  /** Lines that failed the journal contract; skipped, never folded. */
  invalidRows: number;
}

/** Bounded tail read of the nightly run journal; malformed lines are counted, never fatal. */
export async function readNightlyRetroRuns(): Promise<NightlyRetroJournalRead> {
  const out: NightlyRetroJournalRead = { state: 'read', rows: [], truncated: false, invalidRows: 0 };
  const file = nightlyRetroPath();
  let raw: string;
  try {
    const size = (await stat(file)).size;
    if (size > NIGHTLY_RETRO_READ_BYTES) {
      out.truncated = true;
      const handle = await open(file, 'r');
      try {
        const buf = Buffer.alloc(NIGHTLY_RETRO_READ_BYTES);
        const { bytesRead } = await handle.read(buf, 0, NIGHTLY_RETRO_READ_BYTES, size - NIGHTLY_RETRO_READ_BYTES);
        raw = buf.subarray(0, bytesRead).toString('utf8');
        const nl = raw.indexOf('\n');
        if (nl >= 0) raw = raw.slice(nl + 1); // drop the partial first line
      } finally {
        await handle.close();
      }
    } else {
      raw = await readFile(file, 'utf8');
    }
  } catch (error) {
    out.state = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'degraded';
    return out;
  }
  let lines = 0;
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    if (++lines > NIGHTLY_RETRO_MAX_ROWS) { out.truncated = true; break; }
    try {
      const row = JSON.parse(line) as unknown;
      if (!isNightlyRetroJournalRow(row)) { out.invalidRows += 1; continue; }
      out.rows.push(row);
    } catch {
      out.invalidRows += 1;
    }
  }
  return out;
}

/** Rewrite the nightly run journal as its newest NIGHTLY_RETRO_KEEP_ROWS rows. */
async function compactNightlyRetroRuns(): Promise<void> {
  const file = nightlyRetroPath();
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch {
    return;
  }
  const lines = raw.split('\n').filter((line) => line.trim());
  const kept = lines.slice(-NIGHTLY_RETRO_KEEP_ROWS);
  await writePrivateAtomic(file, kept.length ? `${kept.join('\n')}\n` : '').catch(() => undefined);
}

// ---------------------------------------------------------------------------
// Retention prune journal (dropped-record evidence)
// ---------------------------------------------------------------------------
//
// Both retention bounds destroy recorded learn evidence silently: pruneRetros
// unlinks the oldest retros past MAX_RETROS and pruneNotes drops the oldest
// REJECTED then PENDING notes past MAX_NOTES inside every updateKnowledge
// write. Until now a prune left no trace anywhere — the dropped retro or
// suggested lesson simply stopped existing, so a review queue or sweep
// cadence outpacing retention looked identical to a quiet store. This journal
// appends one learn.pruned.v1 row per prune pass that actually dropped
// records; the self-improvement backlog folds it
// (src/core/improve/learn-prune-backlog.ts). Rejected-note drops are the
// designed first target and journal alongside pending drops — the fold, not
// the writer, decides which statuses are evidence.

export const LEARN_PRUNE_JOURNAL_SCHEMA = 'learn.pruned.v1' as const;

/** What a prune pass dropped records from. */
export const LEARN_PRUNE_KINDS = ['retros', 'notes'] as const;
export type LearnPruneKind = (typeof LEARN_PRUNE_KINDS)[number];

/**
 * One dropped record's journal summary — the only surviving evidence once
 * the store write lands. `kind` carries the record's own class: a note's
 * status ('pending'/'rejected') or a retro's endKind. `at` is the record's
 * own timestamp (note createdAt / retro endedAt), null when unparseable.
 * `seen` is a pending note's re-suggestion count; `repo` the recorded repo
 * scope; `source` the recorded provenance; `text` a capped lesson snippet —
 * the note text is already scrubbed at enqueue and this file is private
 * 0600, and without it the journal cannot say WHICH lesson was lost.
 */
export interface LearnPruneItem {
  id: string;
  kind: string;
  at: string | null;
  seen?: number;
  repo?: string | null;
  source?: string;
  text?: string;
}

/** One learn.pruned.v1 journal row: one prune pass's dropped-record tally. */
export interface LearnPruneJournalRow {
  v: 1;
  /** ISO timestamp of the prune pass (the writer's own clock). */
  at: string;
  /** Which store bound pruned: 'retros' (MAX_RETROS) or 'notes' (MAX_NOTES). */
  kind: LearnPruneKind;
  /** Total records dropped this pass — items is a capped sample of them. */
  dropped: number;
  /**
   * 'notes' rows only: exact per-status drop counts over the full dropped
   * set (pending + rejected === dropped). The items sample is capped, so
   * the fold reads these — never the sample — for its tallies.
   */
  pending?: number;
  rejected?: number;
  /** Up to PRUNED_MAX_ITEMS per-record summaries, oldest first. */
  items: LearnPruneItem[];
}

/** Newest rows kept when the journal compacts; the feed's window is far smaller. */
const PRUNED_KEEP_ROWS = 2048;
/** Compact once the journal passes this size (well under the kept-rows footprint). */
const PRUNED_COMPACT_BYTES = 512 * 1024;
/** Tail bytes a read inspects; older rows are outside every recurrence window. */
const PRUNED_READ_BYTES = 1024 * 1024;
const PRUNED_MAX_ROWS = 8192;
/** Per-record summaries kept per journal row; `dropped` still counts the rest. */
const PRUNED_MAX_ITEMS = 25;
/** Capped lesson-snippet length inside a journaled note item. */
const PRUNED_TEXT_CHARS = 160;

export function learnPrunedPath(): string {
  return join(learnHome(), 'pruned.jsonl');
}

function cleanPruneAt(value: unknown): string | null {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;
}

function cleanPruneItem(raw: unknown): LearnPruneItem | null {
  if (!isRecord(raw) || typeof raw['id'] !== 'string' || raw['id'] === '' || raw['id'].length > 80) return null;
  if (typeof raw['kind'] !== 'string' || raw['kind'] === '' || raw['kind'].length > 80) return null;
  const item: LearnPruneItem = { id: raw['id'], kind: raw['kind'], at: cleanPruneAt(raw['at']) };
  if (typeof raw['seen'] === 'number' && Number.isSafeInteger(raw['seen']) && raw['seen'] >= 0) item.seen = raw['seen'];
  if (raw['repo'] === null) item.repo = null;
  else if (typeof raw['repo'] === 'string' && raw['repo'].length <= 200) item.repo = raw['repo'];
  if (typeof raw['source'] === 'string' && raw['source'].length <= 80) item.source = raw['source'];
  if (typeof raw['text'] === 'string' && raw['text'] !== '') item.text = raw['text'].slice(0, PRUNED_TEXT_CHARS);
  return item;
}

/**
 * Append one prune-pass row. Fire-and-forget safe: never rejects; a lost row
 * is lost evidence, never a lost prune. The caller shapes `items` — this
 * writer only enforces the row contract defensively (kind vocabulary, count
 * sanity, item cap).
 */
export async function recordLearnPrune(
  kind: LearnPruneKind,
  items: readonly LearnPruneItem[],
  at: string = new Date().toISOString(),
): Promise<void> {
  if (!(LEARN_PRUNE_KINDS as readonly string[]).includes(kind)) return;
  if (!Number.isFinite(Date.parse(at))) return;
  // Notes drops are only ever pending|rejected (approved notes are never
  // pruned), so the row's exact tallies ARE its drop count — computed over
  // the caller's full item list, never the capped sample.
  const relevant = kind === 'notes' ? items.filter((i) => i.kind === 'pending' || i.kind === 'rejected') : items;
  const clean = relevant.map(cleanPruneItem).filter((i): i is LearnPruneItem => i !== null).slice(0, PRUNED_MAX_ITEMS);
  const pending = kind === 'notes' ? relevant.filter((i) => i.kind === 'pending').length : undefined;
  const rejected = kind === 'notes' ? relevant.filter((i) => i.kind === 'rejected').length : undefined;
  const dropped = kind === 'notes' ? (pending ?? 0) + (rejected ?? 0) : Math.max(clean.length, relevant.length);
  if (dropped === 0) return;
  const row: LearnPruneJournalRow = {
    v: 1, at, kind, dropped, items: clean,
    ...(pending !== undefined ? { pending, rejected: rejected ?? 0 } : {}),
  };
  try {
    await ensurePrivateDir(learnHome());
    await appendFile(learnPrunedPath(), `${JSON.stringify(row)}\n`, { encoding: 'utf8', mode: 0o600 });
    const size = (await stat(learnPrunedPath())).size;
    if (size > PRUNED_COMPACT_BYTES) await compactLearnPruned();
  } catch {
    /* a lost journal row is lost evidence, never a lost prune */
  }
}

export interface LearnPruneJournalRead {
  /** 'missing' = no prune journaled yet; 'degraded' = unsafe/unreadable. */
  state: 'read' | 'missing' | 'degraded';
  /** Validated rows in file order (oldest → newest). */
  rows: LearnPruneJournalRow[];
  /** The bounded tail read dropped older bytes or hit the row cap. */
  truncated: boolean;
  /** Lines that failed the journal contract; skipped, never folded. */
  invalidRows: number;
}

function isPruneJournalRow(raw: unknown): raw is LearnPruneJournalRow {
  if (!isRecord(raw) || raw['v'] !== 1) return false;
  if (typeof raw['at'] !== 'string' || !Number.isFinite(Date.parse(raw['at']))) return false;
  if (typeof raw['kind'] !== 'string' || !(LEARN_PRUNE_KINDS as readonly string[]).includes(raw['kind'])) return false;
  const dropped = raw['dropped'];
  if (typeof dropped !== 'number' || !Number.isSafeInteger(dropped) || dropped < 1) return false;
  if (!Array.isArray(raw['items']) || raw['items'].length > PRUNED_MAX_ITEMS) return false;
  if (raw['kind'] === 'notes') {
    // Notes rows carry exact per-status tallies; they must account for every
    // dropped record — a partial tally is drifted evidence, not a smaller one.
    const pending = raw['pending'];
    const rejected = raw['rejected'];
    return typeof pending === 'number' && Number.isSafeInteger(pending) && pending >= 0
      && typeof rejected === 'number' && Number.isSafeInteger(rejected) && rejected >= 0
      && pending + rejected === dropped;
  }
  return raw['pending'] === undefined && raw['rejected'] === undefined;
}

/** Bounded tail read of the prune journal; malformed lines are counted, never fatal. */
export async function readLearnPruned(): Promise<LearnPruneJournalRead> {
  const out: LearnPruneJournalRead = { state: 'read', rows: [], truncated: false, invalidRows: 0 };
  const file = learnPrunedPath();
  let raw: string;
  try {
    const size = (await stat(file)).size;
    if (size > PRUNED_READ_BYTES) {
      out.truncated = true;
      const handle = await open(file, 'r');
      try {
        const buf = Buffer.alloc(PRUNED_READ_BYTES);
        const { bytesRead } = await handle.read(buf, 0, PRUNED_READ_BYTES, size - PRUNED_READ_BYTES);
        raw = buf.subarray(0, bytesRead).toString('utf8');
        const nl = raw.indexOf('\n');
        if (nl >= 0) raw = raw.slice(nl + 1); // drop the partial first line
      } finally {
        await handle.close();
      }
    } else {
      raw = await readFile(file, 'utf8');
    }
  } catch (error) {
    out.state = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'degraded';
    return out;
  }
  let lines = 0;
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    if (++lines > PRUNED_MAX_ROWS) { out.truncated = true; break; }
    try {
      const row = JSON.parse(line) as unknown;
      if (!isPruneJournalRow(row)) { out.invalidRows += 1; continue; }
      out.rows.push({
        ...row,
        kind: row.kind as LearnPruneKind,
        items: row.items.map(cleanPruneItem).filter((i): i is LearnPruneItem => i !== null),
      });
    } catch {
      out.invalidRows += 1;
    }
  }
  return out;
}

/** Rewrite the prune journal as its newest PRUNED_KEEP_ROWS rows. */
async function compactLearnPruned(): Promise<void> {
  const file = learnPrunedPath();
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch {
    return;
  }
  const lines = raw.split('\n').filter((line) => line.trim());
  const kept = lines.slice(-PRUNED_KEEP_ROWS);
  await writePrivateAtomic(file, kept.length ? `${kept.join('\n')}\n` : '').catch(() => undefined);
}
