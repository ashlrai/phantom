/**
 * Phantom telemetry (docs/architecture/metrics.md). Local-first, append-only
 * JSONL at $ASHLR_HOME/metrics/events.jsonl; sharing is opt-in. Secret-shaped
 * values are refused, never recorded. The journal self-compacts on append past
 * JOURNAL_COMPACT_TRIGGER_BYTES so recordEvent-written rows never cross
 * readTelemetry's 64 MiB read bound.
 */
import { appendFileSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { ashlrHome } from '../cloud/store.js';
import { assertNoSecrets } from '../teams/store.js';
import { ensurePrivateDirectory, readPrivateFileCapped } from '../verse/preferences.js';

const TELEMETRY_SCHEMA_VERSION = 1 as const;

/** Dimensions every event is attributed to. */
export interface Attribution { sessionId: string; agent: string; model?: string; resource?: string; strategy?: string; process?: string; taskType?: string; repo?: string; owner?: 'personal' | 'company' | `client:${string}` }

export type TelemetryEvent =
  | ({ kind: 'session.started' } & Base)
  | ({ kind: 'session.ended'; outcome: 'success' | 'failure' | 'abandoned'; wallMs: number } & Base)
  // A usage row carries at least one honest token measure: the recorded
  // input/output split, or — for lanes that record only a total — totalTokens.
  | ({ kind: 'usage'; inputTokens: number; outputTokens: number; totalTokens?: number; cachedTokens?: number; costUsd?: number; wallMs?: number } & Base)
  | ({ kind: 'usage'; totalTokens: number; inputTokens?: number; outputTokens?: number; cachedTokens?: number; costUsd?: number; wallMs?: number } & Base)
  | ({ kind: 'tool.called'; tool: string; ok: boolean; ms?: number } & Base)
  /** One `decide` call: the option picked (or "unknown"), never the question or context. */
  | ({ kind: 'decision'; choice: string; options: number; confidence: number; ms: number; attempts: number } & Base)
  | ({ kind: 'pr.opened' | 'pr.merged' | 'pr.reverted'; pr: PrRef } & Base)
  | ({ kind: 'pr.rated'; pr: PrRef; rater: 'human' | 'llm-judge'; rating: number /* 1..5 */; rubric?: string } & Base);

interface Base extends Attribution { v: 1; id: string; ts: string }
export interface PrRef { repo: string; number: number; additions?: number; deletions?: number; files?: number; diffLines?: number; areas?: string[]; userFacing?: boolean; risk?: 'low' | 'medium' | 'high'; ciPassedFirstTry?: boolean; reviewFindings?: number; followUpFixes?: number; coverageDelta?: number; deployedToProduction?: boolean }

/**
 * The recorded `areas` label alphabet — directory-ish labels like
 * `src/core/router`, `docs`, `contrib/mac`, `test`, `family:PHX` or
 * `rebase:cluster`. Bounded to the producer's own alphabet; anything
 * else is not area evidence. Both `areas` producers validate against
 * it — pr-lifecycle.ts's jobs-ledger fold and the outside-PR channel's
 * path derivation (pr-areas.ts) — so the fleet and community vocabularies
 * cannot drift apart.
 */
export const PR_AREA_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_./:@-]{0,199}$/;

/** Most area labels one PR may record — the validator below refuses longer lists, so producers must stay under it. */
export const PR_AREAS_MAX = 50;

/**
 * The recorded area labels that name a product surface a user touches —
 * matched as the whole label or a `/`-bounded prefix, so `src/web-ui-x`
 * never reads as `src/web-ui`. Deliberately narrow: internal machinery
 * areas, test trees and the family:/rebase: labels that name no surface
 * are absent, and absence stays absent — the field is only ever stamped
 * `true` on positive surface evidence, never `false` on a guess, because
 * a change scoped to shared code can still ship a user-visible result.
 */
export const USER_FACING_AREA_ROOTS = [
  'src/web-ui', 'src/tui', 'src/raycast', 'src/cli',
  'desktop', 'site', 'docs',
] as const;

export function userFacingArea(area: string): boolean {
  return USER_FACING_AREA_ROOTS.some((root) => area === root || area.startsWith(`${root}/`));
}

/**
 * Trim and validate one recorded area label; null when the value is not
 * a usable label — the contract every `areas` producer applies to its
 * evidence before stamping.
 */
export function prAreaLabel(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const area = value.trim();
  return PR_AREA_PATTERN.test(area) ? area : null;
}

export function metricsFile(): string { return join(ashlrHome(), 'metrics', 'events.jsonl'); }

/**
 * The journal is append-only, so without a bound it eventually crosses
 * readTelemetry's 64 MiB read cap and every consumer (metrics rollup, the
 * improve gather, the telemetry-quality fold) goes blind until someone
 * rotates the file by hand. recordEvent therefore rewrites the journal once
 * it passes this trigger, keeping the newest complete lines that fit the
 * keep budget — the same self-compaction the rate-limit and retro journals
 * already run. The kept window also stays inside the telemetry-quality
 * backlog's 16 MiB tail read, so its fold keeps seeing the whole retained
 * journal whenever the file sits at the keep bound.
 */
const JOURNAL_COMPACT_TRIGGER_BYTES = 32 * 1024 * 1024;
const JOURNAL_KEEP_BYTES = 16 * 1024 * 1024;

/**
 * Rewrite the journal keeping the newest complete lines within
 * JOURNAL_KEEP_BYTES. Custody mirrors the append path: only a regular,
 * single-link, self-owned file at the path we appended to is replaced, and
 * the rename is skipped if the file changed while it was being read so a
 * concurrent append is never dropped. Best effort — the append already
 * landed, so a failed compaction must not fail the record.
 */
function compactTelemetryJournal(expected: { dev: number; ino: number }): void {
  try {
    const path = metricsFile();
    const before = lstatSync(path);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 ||
        before.dev !== expected.dev || before.ino !== expected.ino ||
        (process.getuid && before.uid !== process.getuid()) ||
        before.size <= JOURNAL_COMPACT_TRIGGER_BYTES) return;
    const lines = readFileSync(path, 'utf8').split('\n');
    const kept: string[] = [];
    let bytes = 0;
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]!;
      if (line === '') continue;
      const size = Buffer.byteLength(line) + 1;
      if (kept.length > 0 && bytes + size > JOURNAL_KEEP_BYTES) break;
      kept.push(line);
      bytes += size;
    }
    if (kept.length === 0) return;
    const after = lstatSync(path);
    if (after.dev !== expected.dev || after.ino !== expected.ino ||
        after.size !== before.size || after.mtimeMs !== before.mtimeMs) return;
    const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      writeFileSync(tmp, kept.reverse().join('\n') + '\n', { flag: 'wx', mode: 0o600 });
      renameSync(tmp, path);
    } catch {
      try { unlinkSync(tmp); } catch { /* the temp file may never have been created */ }
    }
  } catch {
    // Compaction is an optimisation; the append already landed.
  }
}

// Distribute over event variants so callers retain each kind's required fields.
type InputOf<T> = T extends Base ? Omit<T, 'v' | 'id' | 'ts'> & { ts?: string } : never;
export type TelemetryInput = InputOf<TelemetryEvent>;

const text = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= 500;
const nonnegative = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const attribution = ['sessionId', 'agent', 'model', 'resource', 'strategy', 'process', 'taskType', 'repo', 'owner'];
const fields: Record<string, string[]> = {
  'session.started': [], 'session.ended': ['outcome', 'wallMs'],
  usage: ['inputTokens', 'outputTokens', 'totalTokens', 'cachedTokens', 'costUsd', 'wallMs'],
  'tool.called': ['tool', 'ok', 'ms'],
  decision: ['choice', 'options', 'confidence', 'ms', 'attempts'],
  'pr.opened': ['pr'], 'pr.merged': ['pr'], 'pr.reverted': ['pr'],
  'pr.rated': ['pr', 'rater', 'rating', 'rubric'],
};

/** Validate CLI JSON and saved records before they can affect storage or scores. */
function validInput(v: unknown): v is TelemetryInput {
  if (!object(v) || !text(v.kind) || !Object.hasOwn(fields, v.kind) || !text(v.sessionId) || !text(v.agent)) return false;
  const allowed = new Set([...attribution, 'kind', 'ts', ...fields[v.kind]!]);
  if (Object.keys(v).some((k) => !allowed.has(k))) return false;
  if (attribution.some((k) => v[k] !== undefined && !text(v[k]))) return false;
  if (v.owner !== undefined && v.owner !== 'personal' && v.owner !== 'company' && !/^client:[a-z0-9._-]+$/i.test(String(v.owner))) return false;
  if (v.ts !== undefined && (!text(v.ts) || !/^\d{4}-\d{2}-\d{2}T/.test(v.ts) || !Number.isFinite(Date.parse(v.ts)))) return false;
  for (const k of ['inputTokens', 'outputTokens', 'totalTokens', 'cachedTokens', 'costUsd', 'wallMs', 'ms']) {
    if (v[k] !== undefined && !nonnegative(v[k])) return false;
  }
  if (v.kind === 'usage' && !((nonnegative(v.inputTokens) && nonnegative(v.outputTokens)) || nonnegative(v.totalTokens))) return false;
  if (v.kind === 'session.ended' && (!['success', 'failure', 'abandoned'].includes(String(v.outcome)) || !nonnegative(v.wallMs))) return false;
  if (v.kind === 'tool.called' && (!text(v.tool) || typeof v.ok !== 'boolean')) return false;
  if (v.kind === 'decision' && (!text(v.choice) || ![v.options, v.confidence, v.ms, v.attempts].every(nonnegative) || (v.confidence as number) > 1)) return false;
  if (v.kind.startsWith('pr.')) {
    const p = v.pr;
    if (!object(p) || !text(p.repo) || !/^[a-z0-9-]+\/[a-z0-9._-]+$/i.test(p.repo) || !nonnegative(p.number) || !Number.isInteger(p.number) || p.number < 1) return false;
    const counts = ['additions', 'deletions', 'files', 'diffLines', 'reviewFindings', 'followUpFixes'];
    const flags = ['userFacing', 'ciPassedFirstTry', 'deployedToProduction'];
    if (Object.keys(p).some((k) => !['repo', 'number', ...counts, ...flags, 'areas', 'risk', 'coverageDelta'].includes(k))) return false;
    if (counts.some((k) => p[k] !== undefined && (!nonnegative(p[k]) || !Number.isInteger(p[k])))) return false;
    if (flags.some((k) => p[k] !== undefined && typeof p[k] !== 'boolean')) return false;
    if (p.areas !== undefined && (!Array.isArray(p.areas) || p.areas.length > PR_AREAS_MAX || !p.areas.every(text))) return false;
    if (p.risk !== undefined && !['low', 'medium', 'high'].includes(String(p.risk))) return false;
    if (p.coverageDelta !== undefined && (typeof p.coverageDelta !== 'number' || !Number.isFinite(p.coverageDelta) || Math.abs(p.coverageDelta) > 100)) return false;
  }
  if (v.kind === 'pr.rated' && (!['human', 'llm-judge'].includes(String(v.rater)) || typeof v.rating !== 'number' || !Number.isFinite(v.rating) || v.rating < 1 || v.rating > 5 || (v.rubric !== undefined && !text(v.rubric)))) return false;
  return true;
}

export function recordEvent(input: TelemetryInput): TelemetryEvent {
  assertNoSecrets(input);
  if (!validInput(input)) throw new Error('Invalid telemetry event.');
  const ev = { ...input, v: TELEMETRY_SCHEMA_VERSION, id: `${Date.now().toString(36)}-${randomBytes(6).toString('hex')}`, ts: input.ts ? new Date(input.ts).toISOString() : new Date().toISOString() } as TelemetryEvent;
  ensurePrivateDirectory(ashlrHome());
  ensurePrivateDirectory(join(ashlrHome(), 'metrics'));
  const fd = openSync(metricsFile(), constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  let compact: { dev: number; ino: number } | undefined;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid())) throw new Error('Unsafe telemetry file.');
    fchmodSync(fd, 0o600);
    appendFileSync(fd, JSON.stringify(ev) + '\n');
    const after = fstatSync(fd);
    if (after.size > JOURNAL_COMPACT_TRIGGER_BYTES) compact = { dev: after.dev, ino: after.ino };
  } finally { closeSync(fd); }
  if (compact) compactTelemetryJournal(compact);
  return ev;
}

export function readTelemetry(): TelemetryEvent[] {
  const file = readPrivateFileCapped(metricsFile(), 64 * 1024 * 1024);
  if (!file) return [];
  if (file.truncated) throw new Error('Telemetry exceeds the local read limit.');
  return file.text.split('\n').flatMap((line) => {
    try {
      const e: unknown = JSON.parse(line);
      if (!object(e) || e.v !== TELEMETRY_SCHEMA_VERSION || !text(e.id) || !text(e.ts)) return [];
      const { v: _v, id: _id, ...input } = e;
      if (!validInput(input)) return [];
      assertNoSecrets(e);
      return [{ ...input, v: TELEMETRY_SCHEMA_VERSION, id: e.id, ts: e.ts } as TelemetryEvent];
    } catch { return []; }
  });
}
