/**
 * improve.policy-document.v1 — the content-addressed store behind the
 * policyDigest fields improve.experiment.v1 records and the
 * improve.active-policy.v1 pointer pin.
 *
 * experiments.ts defines the digest contract — "sha256 of the canonical
 * active policy document" — but until now no canonical document existed
 * and no store mapped a digest to content: an operator registering an
 * experiment had to invent a serialization, compute a bare sha256, and
 * hope a future consumer would serialize identically; the verified
 * active-policy pointer could authorize a digest that referred to
 * nothing retrievable. experiment-backlog.ts names exactly this gap —
 * "no store maps a policyDigest to policy content" — and every dispatch
 * consumer the strategy document sketches (prompt fragments, bounded
 * routing weights, skill revisions, loop strategy) needs the same
 * referent before it can resolve an arm to behavior.
 *
 * A policy document is deliberately small and kind-agnostic:
 *
 *   {schema:'improve.policy-document.v1', kind, surface, revision, content}
 *
 *   - kind is the experiment kind the document is a candidate/base for
 *     ('routing' | 'prompt' | 'skill' | 'loop') — the same closed
 *     vocabulary experiments.ts enforces, so a document can never name
 *     a surface the experiment plane does not know.
 *   - surface names the policy surface inside the kind (e.g. a router
 *     weight table id, a prompt fragment id, a skill card revision
 *     selector) under the same bounded identifier rule experiment ids
 *     use.
 *   - revision is the policy's own human revision label — display
 *     metadata only; the digest, not the label, is the identity.
 *   - content is the policy payload as canonical JSON (bounded). What
 *     it means is the consuming surface's business; this store binds
 *     exact bytes, so two operators serializing "the same" policy
 *     differently produce different digests — which is the point: the
 *     digest names ONE document, never a family of spellings.
 *
 * policyDocumentDigest(doc) is sha256 over canonicalExperimentJson(doc)
 * — the same deterministic serialization experimentRecordDigest and
 * rowDigest use — so a digest minted here is exactly the policyDigest
 * shape DIGEST_RE validates in records and pointers.
 *
 * The store is policy-documents.jsonl beside experiments.jsonl and
 * active-policy.json under $ASHLR_HOME/improve (experimentStateDir()).
 * Rows are {v:1, at, digest, doc}: append-only, mode 0600, O_NOFOLLOW,
 * content-addressed — re-publishing identical content is an idempotent
 * no-op (stored:false), never a second row. There is no delete and no
 * update: a revised policy is a new document with a new digest, which
 * is what makes a pinned digest immutable evidence.
 *
 * Honesty rules, same as experiments.ts:
 *  - Read-only paths never write. put is the only writer and it refuses
 *    on an unreadable, non-file or oversized store rather than append
 *    into evidence it cannot verify.
 *  - Unknown stays unknown. A digest with no stored document reads
 *    'missing', a malformed digest 'invalid-digest', a damaged file
 *    its own state — never a guessed document. Corrupt lines are
 *    counted and reported, not silently skipped or allowed to blind
 *    the verifiable rows around them.
 *  - Bounded everywhere: document content, the whole store file and
 *    every identifier field carry explicit caps; past them the read is
 *    'too-large' or the document 'invalid-document', never truncated.
 *  - This module resolves digests to documents only. It does not
 *    dispatch, does not decide which document an arm should run, and
 *    does not gate activation — whether a resolved document is
 *    sufficient evidence for exposure is the experiment state
 *    machine's and the activation writer's call, not the store's.
 */
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import {
  canonicalExperimentJson,
  EXPERIMENT_ID_RE,
  EXPERIMENT_KINDS,
  experimentJournalPath,
  experimentStateDir,
  experimentStates,
  readExperimentJournal,
  type ExperimentJournalRead,
  type ExperimentKind,
  type ExperimentRecord,
} from './experiments.js';

export const POLICY_DOCUMENT_SCHEMA = 'improve.policy-document.v1' as const;

/** Whole-file bound for policy-documents.jsonl; past it reads are 'too-large', never truncated. */
export const POLICY_DOCUMENT_STORE_LIMIT = 4 * 1024 * 1024;
/** Canonical-JSON byte cap for a document's content payload. */
export const POLICY_DOCUMENT_CONTENT_MAX_BYTES = 32 * 1024;
/** Nesting cap for content — deeper structures refuse rather than risk unbounded recursion. */
const POLICY_CONTENT_MAX_DEPTH = 64;
const DIGEST_RE = /^[a-f0-9]{64}$/;

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Printable bounded text: 1-256 chars, no control characters (the record rule). */
const boundedText = (v: unknown): v is string =>
  typeof v === 'string' && v.length >= 1 && v.length <= 256 &&
  [...v].every((ch) => {
    const cp = ch.codePointAt(0)!;
    return cp >= 0x20 && cp !== 0x7f;
  });

// ---------------------------------------------------------------------------
// Document schema + canonical digest
// ---------------------------------------------------------------------------

export interface PolicyDocument {
  schema: typeof POLICY_DOCUMENT_SCHEMA;
  kind: ExperimentKind;
  surface: string;
  revision: string;
  /** The policy payload — any JSON value, already canonical-safe. */
  content: unknown;
}

/**
 * Guarded canonical JSON: identical output to canonicalExperimentJson for
 * JSON-safe input, null for anything JSON cannot carry (undefined,
 * functions, symbols, bigint, non-finite numbers, over-deep nesting).
 * canonicalExperimentJson itself cannot be used as the guard — its
 * JSON.stringify fallback would silently emit the literal "undefined".
 */
function canonicalJsonGuarded(value: unknown, depth: number): string | null {
  if (depth > POLICY_CONTENT_MAX_DEPTH) return null;
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      return Number.isFinite(value) ? JSON.stringify(value) : null;
    case 'string':
      return JSON.stringify(value);
    case 'object': {
      if (Array.isArray(value)) {
        const parts: string[] = [];
        for (const item of value) {
          const part = canonicalJsonGuarded(item, depth + 1);
          if (part === null) return null;
          parts.push(part);
        }
        return `[${parts.join(',')}]`;
      }
      const obj = value as Record<string, unknown>;
      const parts: string[] = [];
      for (const key of Object.keys(obj).sort()) {
        const part = canonicalJsonGuarded(obj[key], depth + 1);
        if (part === null) return null;
        parts.push(`${JSON.stringify(key)}:${part}`);
      }
      return `{${parts.join(',')}}`;
    }
    default:
      return null;
  }
}

const POLICY_DOCUMENT_KEYS = ['schema', 'kind', 'surface', 'revision', 'content'] as const;

/**
 * Strict document validation. Returns the document or null — a malformed
 * policy document is unknown evidence, never a guessed one. The content
 * payload must already be JSON-safe and fit the byte/depth caps; the
 * canonical serialization of the WHOLE document is what the digest pins.
 */
export function canonicalPolicyDocument(raw: unknown): PolicyDocument | null {
  if (!isObj(raw)) return null;
  const keys = Object.keys(raw);
  if (keys.length !== POLICY_DOCUMENT_KEYS.length || !POLICY_DOCUMENT_KEYS.every((k) => keys.includes(k))) {
    return null;
  }
  if (raw['schema'] !== POLICY_DOCUMENT_SCHEMA) return null;
  if (typeof raw['kind'] !== 'string' || !(EXPERIMENT_KINDS as readonly string[]).includes(raw['kind'])) return null;
  if (typeof raw['surface'] !== 'string' || !EXPERIMENT_ID_RE.test(raw['surface'])) return null;
  if (!boundedText(raw['revision'])) return null;
  const content = canonicalJsonGuarded(raw['content'], 0);
  if (content === null) return null;
  if (Buffer.byteLength(content, 'utf8') > POLICY_DOCUMENT_CONTENT_MAX_BYTES) return null;
  return {
    schema: POLICY_DOCUMENT_SCHEMA,
    kind: raw['kind'] as ExperimentKind,
    surface: raw['surface'],
    revision: raw['revision'],
    content: raw['content'],
  };
}

/** The canonical serialization a digest pins — identical to canonicalExperimentJson on a validated document. */
export function policyDocumentCanonicalJson(document: PolicyDocument): string {
  return canonicalExperimentJson(document);
}

/** sha256 of the canonical document — the policyDigest records and pointers pin. */
export function policyDocumentDigest(document: PolicyDocument): string {
  return sha256(policyDocumentCanonicalJson(document));
}

// ---------------------------------------------------------------------------
// Store (policy-documents.jsonl beside experiments.jsonl)
// ---------------------------------------------------------------------------

/** Directory holding experiments.jsonl, active-policy.json and policy-documents.jsonl. */
export function policyDocumentStorePath(dir: string = experimentStateDir()): string {
  return join(dir, 'policy-documents.jsonl');
}

interface StoreRow {
  v: 1;
  at: string;
  digest: string;
  doc: PolicyDocument;
}

export interface PolicyDocumentEntry {
  digest: string;
  document: PolicyDocument;
  /** Publication timestamp of the stored row. */
  at: string;
}

export type PolicyDocumentStoreRead =
  | { state: 'missing' | 'unreadable' | 'not-file' | 'too-large'; path: string; entries: PolicyDocumentEntry[]; corrupt: number }
  | { state: 'read'; path: string; entries: PolicyDocumentEntry[]; corrupt: number };

function readFileBounded(path: string, limit: number): { state: 'read'; text: string } | { state: 'missing' | 'unreadable' | 'not-file' | 'too-large' } {
  let fd: number;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { state: code === 'ENOENT' ? 'missing' : 'unreadable' };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { state: 'not-file' };
    if (st.size > limit) return { state: 'too-large' };
    const buf = Buffer.alloc(st.size);
    const n = readSync(fd, buf, 0, st.size, 0);
    return { state: 'read', text: buf.subarray(0, n).toString('utf8') };
  } finally {
    closeSync(fd);
  }
}

function parseStoreRow(line: string): StoreRow | null {
  let raw: unknown;
  try { raw = JSON.parse(line); } catch { return null; }
  if (!isObj(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r['v'] !== 1) return null;
  if (typeof r['at'] !== 'string' || Number.isNaN(Date.parse(r['at']))) return null;
  if (typeof r['digest'] !== 'string' || !DIGEST_RE.test(r['digest'])) return null;
  const doc = canonicalPolicyDocument(r['doc']);
  if (!doc) return null;
  // The row's claimed digest must equal the document's own digest — a row
  // whose content and label disagree is corrupt evidence, not a document.
  if (policyDocumentDigest(doc) !== r['digest']) return null;
  return { v: 1, at: r['at'], digest: r['digest'], doc };
}

/**
 * Read the whole store. File-level failures report their own state; a
 * damaged LINE is counted in `corrupt` and skipped so one torn append
 * cannot blind the verifiable documents around it — every returned entry
 * re-verified its digest at parse time.
 */
export function readPolicyDocumentStore(
  opts: { dir?: string; limitBytes?: number } = {},
): PolicyDocumentStoreRead {
  const path = policyDocumentStorePath(opts.dir);
  const file = readFileBounded(path, opts.limitBytes ?? POLICY_DOCUMENT_STORE_LIMIT);
  if (file.state !== 'read') {
    return { state: file.state, path, entries: [], corrupt: 0 };
  }
  const byDigest = new Map<string, PolicyDocumentEntry>();
  let corrupt = 0;
  for (const line of file.text.split('\n')) {
    if (line.trim() === '') continue;
    const row = parseStoreRow(line);
    if (!row) { corrupt += 1; continue; }
    // Content-addressed: a repeated digest is the same document; keep the
    // earliest publication stamp.
    if (!byDigest.has(row.digest)) {
      byDigest.set(row.digest, { digest: row.digest, document: row.doc, at: row.at });
    }
  }
  const entries = [...byDigest.values()].sort((a, b) =>
    a.at === b.at ? (a.digest < b.digest ? -1 : a.digest > b.digest ? 1 : 0) : (a.at < b.at ? -1 : 1));
  return { state: 'read', path, entries, corrupt };
}

export type PolicyDocumentPutResult =
  | { ok: true; digest: string; document: PolicyDocument; stored: boolean; corrupt: number; path: string }
  | { ok: false; reason: string };

/**
 * Publish a policy document. Validates strictly, digests canonically and
 * appends one row unless the digest is already stored (idempotent
 * re-publish). Refuses on an unreadable, non-file or oversized store —
 * appending into evidence that cannot be verified would corrupt the
 * audit trail the digest exists to protect.
 */
export function putPolicyDocument(
  raw: unknown,
  opts: { dir?: string; now?: () => string } = {},
): PolicyDocumentPutResult {
  const doc = canonicalPolicyDocument(raw);
  if (!doc) return { ok: false, reason: 'invalid-document' };
  const digest = policyDocumentDigest(doc);
  const store = readPolicyDocumentStore({ dir: opts.dir });
  if (store.state !== 'read' && store.state !== 'missing') {
    return { ok: false, reason: `store-${store.state}` };
  }
  if (store.entries.some((e) => e.digest === digest)) {
    return { ok: true, digest, document: doc, stored: false, corrupt: store.corrupt, path: store.path };
  }
  const path = store.path;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const row: StoreRow = { v: 1, at: (opts.now ?? (() => new Date().toISOString()))(), digest, doc };
  const line = `${JSON.stringify(row)}\n`;
  const noFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | noFollow, 0o600);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error('policy document store is not a regular file');
    writeSync(fd, line);
  } finally {
    closeSync(fd);
  }
  return { ok: true, digest, document: doc, stored: true, corrupt: store.corrupt, path };
}

export type PolicyDocumentRead =
  | { state: 'read'; path: string; digest: string; document: PolicyDocument; at: string }
  | { state: 'missing' | 'invalid-digest' | 'unreadable' | 'not-file' | 'too-large'; path: string; corrupt: number };

/** Resolve one digest to its stored document; every non-answer is an honest state. */
export function readPolicyDocument(
  digest: string,
  opts: { dir?: string } = {},
): PolicyDocumentRead {
  const path = policyDocumentStorePath(opts.dir);
  if (typeof digest !== 'string' || !DIGEST_RE.test(digest)) {
    return { state: 'invalid-digest', path, corrupt: 0 };
  }
  const store = readPolicyDocumentStore({ dir: opts.dir });
  if (store.state !== 'read') {
    return { state: store.state, path, corrupt: store.corrupt };
  }
  const entry = store.entries.find((e) => e.digest === digest);
  if (!entry) return { state: 'missing', path, corrupt: store.corrupt };
  return { state: 'read', path, digest: entry.digest, document: entry.document, at: entry.at };
}

// ---------------------------------------------------------------------------
// Experiment arm resolution — which stored document each arm's digest names
// ---------------------------------------------------------------------------

export type PolicyResolutionState = 'stored' | 'missing' | 'unknown';

export interface PolicyArmResolution {
  policyDigest: string;
  state: PolicyResolutionState;
  /** Present only when state is 'stored'. */
  kind?: ExperimentKind;
  surface?: string;
  revision?: string;
}

export interface ExperimentPolicyResolution {
  schema: 'improve.experiment-policy-resolution.v1';
  experimentId: string;
  /** Latest journaled state of the record the digests were read from. */
  state: ExperimentRecord['state'];
  kind: ExperimentKind;
  journal: { state: 'read'; rows: number };
  store: { state: PolicyDocumentStoreRead['state']; corrupt: number };
  base: PolicyArmResolution;
  candidate: PolicyArmResolution;
}

export type ExperimentPolicyResolutionResult =
  | { ok: true; resolution: ExperimentPolicyResolution }
  | { ok: false; reason: string };

function resolveDigest(store: PolicyDocumentStoreRead, digest: string): PolicyArmResolution {
  if (store.state !== 'read') return { policyDigest: digest, state: 'unknown' };
  const entry = store.entries.find((e) => e.digest === digest);
  if (!entry) return { policyDigest: digest, state: 'missing' };
  return {
    policyDigest: digest,
    state: 'stored',
    kind: entry.document.kind,
    surface: entry.document.surface,
    revision: entry.document.revision,
  };
}

/**
 * Resolve one journaled experiment's base and candidate policyDigests
 * against the document store — the audit answer "which arm policies are
 * backed by stored documents". The journal must verify (same fail-closed
 * read every experiment consumer uses); a store that did not read leaves
 * both arms 'unknown' rather than guessed. Read-only.
 */
export function experimentPolicyResolution(
  id: string,
  opts: { dir?: string } = {},
): ExperimentPolicyResolutionResult {
  const dir = opts.dir ?? experimentStateDir();
  const journal = readExperimentJournal(experimentJournalPath(dir));
  if (journal.state !== 'read') return { ok: false, reason: `journal-${journal.state}` };
  const record = experimentStates(journal).get(id);
  if (!record) return { ok: false, reason: 'unknown-experiment' };
  const store = readPolicyDocumentStore({ dir });
  return {
    ok: true,
    resolution: {
      schema: 'improve.experiment-policy-resolution.v1',
      experimentId: id,
      state: record.state,
      kind: record.kind,
      journal: { state: 'read', rows: journal.rows.length },
      store: { state: store.state, corrupt: store.corrupt },
      base: resolveDigest(store, record.base.policyDigest),
      candidate: resolveDigest(store, record.candidate.policyDigest),
    },
  };
}

// ---------------------------------------------------------------------------
// Bulk arm-policy map — every journaled experiment's arm resolutions at once
// ---------------------------------------------------------------------------

export interface ExperimentArmPolicies {
  base: PolicyArmResolution;
  candidate: PolicyArmResolution;
}

export interface ExperimentArmPolicyMap {
  schema: 'improve.experiment-arm-policy-map.v1';
  journal: { state: ExperimentJournalRead['state']; rows: number };
  store: { state: PolicyDocumentStoreRead['state']; corrupt: number };
  /** Latest journaled record's arm resolutions, keyed by experiment id. */
  experiments: Record<string, ExperimentArmPolicies>;
}

export type ExperimentArmPolicyMapResult =
  | { ok: true; map: ExperimentArmPolicyMap }
  | { ok: false; reason: string };

/**
 * Resolve EVERY journaled experiment's base and candidate policyDigests
 * against the document store in one journal+store read — the bulk form of
 * experimentPolicyResolution for surfaces that list all experiments at
 * once (`phm improve experiment status`). Same fail-closed journal read
 * and same per-digest resolveDigest states, so an arm reads identically
 * here and under `policy resolve <id>`: 'stored' only when a verified
 * document digests to the pinned value, 'missing' when an enumerable
 * store holds no match, 'unknown' when the store itself could not be
 * enumerated. A missing journal is a clean empty map; any other
 * non-readable journal refuses rather than guessing at arm policies.
 * Read-only.
 */
export function experimentArmPolicyMap(
  opts: { dir?: string; journalPath?: string } = {},
): ExperimentArmPolicyMapResult {
  // The store sits beside the journal by contract (policy-documents.jsonl
  // in the same state dir), so an explicit journalPath outside `dir`
  // resolves documents relative to the journal's own directory.
  const journalPath = opts.journalPath ?? experimentJournalPath(opts.dir ?? experimentStateDir());
  const storeDir = opts.dir ?? dirname(journalPath);
  const journal = readExperimentJournal(journalPath);
  if (journal.state !== 'read' && journal.state !== 'missing') {
    return { ok: false, reason: `journal-${journal.state}` };
  }
  const store = readPolicyDocumentStore({ dir: storeDir });
  const experiments: Record<string, ExperimentArmPolicies> = {};
  if (journal.state === 'read') {
    for (const [id, record] of experimentStates(journal)) {
      experiments[id] = {
        base: resolveDigest(store, record.base.policyDigest),
        candidate: resolveDigest(store, record.candidate.policyDigest),
      };
    }
  }
  return {
    ok: true,
    map: {
      schema: 'improve.experiment-arm-policy-map.v1',
      journal: { state: journal.state, rows: journal.rows.length },
      store: { state: store.state, corrupt: store.corrupt },
      experiments,
    },
  };
}
