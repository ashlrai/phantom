/**
 * Test-supply restock consumer: the in-repo caller for the DRIVER-3
 * regression-test seam (`src/core/driver/test-supply.ts`
 * `generateTestSupply`, wrapped by `restockTestQueue` in
 * `src/core/driver/restock.ts`). Until now neither symbol had a production
 * caller and no journal recorded missing-case evidence, so the designed
 * supply — RQ-TESTSUPPLY-<digest> P1 batches of 4-8 missing test cases per
 * .test.* file — could starve silently (the gap
 * src/core/improve/test-supply-backlog.ts reports).
 *
 * The seam is pure and caller-owned by design; this module is the
 * deliberate consumer until the driver's restock tick exists:
 *
 *  - Candidates come from a DECLARED corpus file (docs/TEST-SUPPLY.md is
 *    the canonical one): `- <repo> | <test-file> | <case title> |
 *    <evidence>` bullets outside code fences. Every entry must name its
 *    evidence — an undeclared or invented title has no place in the
 *    corpus. The parser only extracts the triple; the seam's own
 *    validation (repo/file shape, title length and control characters)
 *    still applies.
 *  - `existing` cases are scanned from the checkout itself, and only for
 *    candidate files whose repo matches the checkout's repo label — the
 *    dedup key is repo+file+title, so scanning unrelated files or other
 *    repos' candidates would be wasted reads or wrong attribution. The
 *    scan is a bounded regex pass over `it(`/`test(`/`fit(`/`xit(` title
 *    literals (direct calls and the `.each`/`.skipIf`/`.runIf`/`.repeat`
 *    collector form); it is best-effort — titles it cannot see (computed
 *    names, custom test fixtures) simply weaken dedup, they never mint a
 *    wrong row, and the queue's own RQ-TESTSUPPLY id dedup is the hard
 *    guarantee against re-queueing an identical batch.
 *  - `activeFiles` is empty: no journal records per-file claims outside
 *    the queue (jobs.jsonl carries job lifecycle, not touched paths), so
 *    there is no honest non-queue claim evidence to feed the seam. The
 *    queue's own READY/CLAIMED/RUNNING scan inside generateTestSupply
 *    still blocks files the queue already targets.
 *  - Dry-run is the default: the queue is read once and the plan is
 *    reported, nothing is written. `--apply` re-reads the corpus, re-scans
 *    the checkout and re-reads the queue inside the shared
 *    `<queue>.research-digest.lock` transaction (the same lock
 *    research-digest --apply and the ideation loop serialize on — one
 *    lock domain per queue file) and appends the minted `- READY`
 *    rows stamped with `enq=` like every other queue writer. No timer is
 *    installed and nothing dispatches: unattended P1 queueing stays an
 *    owner decision.
 */
import { readFileSync, statSync } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';

import { readResearchFile, researchQueueTransaction } from '../research/queue.js';
import { restockTestQueue } from './restock.js';
import type { TestSupplyCase, TestSupplyInput } from './test-supply.js';

/** One declared missing-case triple plus its evidence note (parser output keeps only the triple). */
export interface TestSupplyCandidate extends TestSupplyCase {
  /** Free-text evidence the corpus line carried; never reaches the queue. */
  evidence: string;
}

export interface TestSupplyCorpus {
  candidates: TestSupplyCandidate[];
  /** `- ` bullets that did not yield repo | file | title | evidence. */
  malformed: number;
}

const BULLET_RE = /^\s*-\s+/;
const FENCE_RE = /^\s*(?:```|~~~)/;

/**
 * Parse the declared corpus. Only `- ` bullets outside fenced code blocks
 * are entries; all other Markdown — including `- ` examples inside ```
 * fences — is ignored. A bullet needs four non-empty `|`-separated fields —
 * repo, file, title and evidence — so an entry without a stated evidence
 * counts as malformed instead of quietly becoming queue work. Fields after
 * the third pipe join back into the evidence note.
 */
export function parseTestSupplyCorpus(text: string): TestSupplyCorpus {
  const candidates: TestSupplyCandidate[] = [];
  let malformed = 0;
  let fenced = false;
  for (const line of text.split(/\r?\n/)) {
    if (FENCE_RE.test(line)) { fenced = !fenced; continue; }
    if (fenced || !BULLET_RE.test(line)) continue;
    const fields = line.replace(BULLET_RE, '').split('|').map(field => field.trim());
    // Repo is the last path segment lowercased — the same name both
    // vocabularies record (`ashlrai/phantom` and `phantom` are one repo).
    const repo = (fields[0] ?? '').split('/').pop()!.trim().toLowerCase();
    const file = fields[1] ?? '';
    const title = fields[2] ?? '';
    const evidence = fields.slice(3).join(' | ').trim();
    if (repo === '' || file === '' || title === '' || evidence === '') {
      malformed += 1;
      continue;
    }
    candidates.push({ repo, file, title, evidence });
  }
  return { candidates, malformed };
}

// ---------------------------------------------------------------------------
// Existing-case scan (bounded, candidate-file-scoped)
// ---------------------------------------------------------------------------

/** Same file shape the seam's validFile accepts: repo-relative *.test.* only. */
const SCAN_FILE_RE = /^(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_.-]+\.test\.[cm]?[jt]sx?$/;
/** Per-file read cap; a larger test file is skipped and counted, never half-read. */
export const TEST_RESTOCK_MAX_FILE_BYTES = 1024 * 1024;

/**
 * Direct case calls: `it('t')`, `test.skip('t')`, `xit.todo('t')` — member
 * chains of argument-less modifiers only. `.each`/`.skipIf`/`.runIf`/
 * `.repeat` take an argument and return a collector, so they are excluded
 * here and handled by COLLECTOR_RE.
 */
const DIRECT_TITLE_RE = /\b(?:it|test|fit|xit)(?:\s*\.\s*(?!each\b|skipIf\b|runIf\b|repeat\b)[A-Za-z_$][\w$]*)*\s*\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/g;

/**
 * Collector calls: `it.each(table)('t %s')`, `it.skipIf(cond)('t')`,
 * `test.runIf(cond)('t')`, `it.repeat(n)('t')`, including the tagged-
 * template table form `it.each`…`('t')`. The argument group allows one
 * level of nested parentheses (call arguments inside the table/condition);
 * deeper nesting simply misses the title — best-effort dedup, never a
 * wrong row.
 */
const COLLECTOR_TITLE_RE = /\b(?:it|test|fit|xit)(?:\s*\.\s*(?:each|skipIf\b|runIf\b|repeat\b))(?:\s*\.\s*(?!each\b|skipIf\b|runIf\b|repeat\b)[A-Za-z_$][\w$]*)*\s*(?:`(?:\\.|[^`\\])*`|\((?:[^()]|\([^()]*\))*\))\s*\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/g;

function fileSize(path: string): number | null {
  try { return statSync(path).size; } catch { return null; }
}

/**
 * Extract declared case titles from one test file's text. Raw literals are
 * returned unnormalized — generateTestSupply's caseKey applies the same
 * trim/whitespace/case fold to candidates and existing cases alike.
 */
export function extractTestTitles(text: string): string[] {
  const titles = new Set<string>();
  for (const re of [DIRECT_TITLE_RE, COLLECTOR_TITLE_RE]) {
    re.lastIndex = 0;
    for (const match of text.matchAll(re)) titles.add(match[2]!);
  }
  return [...titles];
}

export interface ExistingCaseScan {
  cases: TestSupplyCase[];
  /** Candidate files that could not be read or exceeded the byte cap. */
  unreadableFiles: number;
}

/**
 * Scan the checkout for cases already present in the given candidate
 * files. Only files that (a) appear in `candidates` and (b) resolve inside
 * `repoRoot` are read — the dedup key is per file, so nothing else can
 * match. Returns [] cases plus the unreadable count; a missing file simply
 * contributes no cases (a not-yet-written test file).
 */
export function scanExistingCases(
  repoRoot: string,
  repo: string,
  candidates: readonly TestSupplyCandidate[],
): ExistingCaseScan {
  const root = resolve(repoRoot);
  const files = new Set<string>();
  for (const candidate of candidates) {
    if (candidate.repo !== repo || !SCAN_FILE_RE.test(candidate.file)) continue;
    files.add(candidate.file);
  }
  const cases: TestSupplyCase[] = [];
  let unreadableFiles = 0;
  for (const file of files) {
    const path = resolve(root, file);
    if (path !== root && !path.startsWith(root + sep)) { unreadableFiles += 1; continue; }
    const size = fileSize(path);
    if (size === null || size > TEST_RESTOCK_MAX_FILE_BYTES) { unreadableFiles += 1; continue; }
    let text: string;
    try { text = readFileSync(path, 'utf8'); } catch { unreadableFiles += 1; continue; }
    for (const title of extractTestTitles(text)) cases.push({ repo, file, title });
  }
  return { cases, unreadableFiles };
}

// ---------------------------------------------------------------------------
// Repo label for scanned cases
// ---------------------------------------------------------------------------

const REPO_LABEL_RE = /^[a-z0-9][a-z0-9-]*$/;

function repoLabel(value: string): string | null {
  const label = value.trim().toLowerCase();
  return REPO_LABEL_RE.test(label) ? label : null;
}

/**
 * The checkout's repo label: explicit `repo` wins, then package.json's
 * `name` last segment (`@scope/name` -> `name`), then the directory
 * basename. Null when none yields a seam-valid label — scanned cases then
 * carry no usable repo and are skipped rather than mislabeled.
 */
export function resolveScanRepo(repoRoot: string, repo?: string): string | null {
  if (repo !== undefined) return repoLabel(repo);
  try {
    const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as { name?: unknown };
    if (typeof pkg.name === 'string') {
      const segment = pkg.name.split('/').pop() ?? '';
      const label = repoLabel(segment);
      if (label !== null) return label;
    }
  } catch { /* fall through to the directory name */ }
  return repoLabel(basename(repoRoot));
}

// ---------------------------------------------------------------------------
// Public: runTestSupplyRestock
// ---------------------------------------------------------------------------

export interface TestRestockRunOptions {
  /** Declared corpus file (`- repo | file | title | evidence` bullets). */
  candidatesPath: string;
  /** Queue markdown path holding the full `- READY` history for dedup. */
  queuePath: string;
  /** Checkout root the existing-case scan reads; candidate files resolve under it. */
  repoRoot: string;
  /** Repo label scanned cases carry; default derived from repoRoot (see resolveScanRepo). */
  repo?: string;
  /** Persist under the queue lock. Default false: plan only, no writes. */
  apply?: boolean;
  /** Clock for the enq= stamp (default: now). */
  now?: Date;
}

export interface TestRestockRunResult {
  applied: boolean;
  candidates: number;
  malformed: number;
  /** Repo label the existing-case scan used; null when none resolved (scan skipped). */
  existingRepo: string | null;
  existingCases: number;
  /** Candidate files that could not be read or exceeded the byte cap. */
  unreadableFiles: number;
  /** The `- READY` rows that were (or would be) appended to the queue. */
  added: string[];
}

function enqStamp(line: string, epochSeconds: number): string {
  return line.replace('):', `, enq=${epochSeconds}):`);
}

export async function runTestSupplyRestock(options: TestRestockRunOptions): Promise<TestRestockRunResult> {
  // Gather inside the plan step so --apply re-reads the corpus and re-scans
  // the checkout under the queue lock — the same fresh-state rule the queue
  // re-read follows. Dry-run gathers once with no lock.
  const gather = async () => {
    const corpusText = await readResearchFile(options.candidatesPath);
    const corpus = parseTestSupplyCorpus(corpusText);
    const candidates = corpus.candidates.map(({ evidence: _evidence, ...rest }) => rest);
    const existingRepo = resolveScanRepo(options.repoRoot, options.repo);
    const scan = existingRepo === null
      ? { cases: [] as TestSupplyCase[], unreadableFiles: 0 }
      : scanExistingCases(options.repoRoot, existingRepo, corpus.candidates);
    return {
      input: {
        candidates,
        existing: scan.cases,
        // No journal records per-file claims outside the queue — see header.
        activeFiles: [] as TestSupplyInput['activeFiles'],
      } satisfies Omit<TestSupplyInput, 'queue'>,
      counts: {
        candidates: candidates.length,
        malformed: corpus.malformed,
        existingRepo,
        existingCases: scan.cases.length,
        unreadableFiles: scan.unreadableFiles,
      },
    };
  };
  if (options.apply !== true) {
    const queue = await readResearchFile(options.queuePath);
    const { input, counts } = await gather();
    const { added } = restockTestQueue({ ...input, queue });
    return { applied: false, ...counts, added };
  }
  const enqSeconds = Math.floor((options.now ?? new Date()).getTime() / 1000);
  const { added, counts } = await researchQueueTransaction<{
    added: string[];
    counts: Omit<TestRestockRunResult, 'applied' | 'added'>;
  }>(options.queuePath, async queue => {
    const { input, counts } = await gather();
    const rows = restockTestQueue({ ...input, queue }).added.map(line => enqStamp(line, enqSeconds));
    return { lines: rows, result: { added: rows, counts } };
  });
  return { applied: true, ...counts, added };
}
