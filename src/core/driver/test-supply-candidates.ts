/**
 * test-supply-candidates.ts — the agent-derived candidate journal for the
 * DRIVER-3 regression-test supply seam.
 *
 * docs/TEST-SUPPLY.md names the gap this module closes: the gate's
 * --candidates input has exactly one machine producer (--emit-candidates,
 * the checkout's todo-mode declarations), and every other evidence class
 * — review findings, flake reports, coverage gaps an agent names — must
 * be derived by an agent into {repo, file, title} rows. Until now there
 * was no standard place to put them: an agent wrote a bespoke JSON file
 * per run and the scheduled probe (runTestSupplyProbe) could not see
 * that supply at all, so "is anyone feeding the supply pipeline" was
 * unmeasurable.
 *
 * The journal is <runsDir>/metrics/test-supply-candidates.jsonl — one
 * test-supply-candidate.v1 row per line:
 *
 *   {"v":1,"repo":"phantom","file":"src/x.test.ts","title":"handles y","at":"…","source":"review-finding"}
 *
 * `repo`, `file` and `title` are the same triple --candidates rows carry;
 * `at` (ISO timestamp) and `source` (bounded provenance label, e.g.
 * 'review-signals', 'flake-journal', 'manual') are optional and readers
 * ignore them — they exist so a later audit can attribute a row. Rows
 * are append-only evidence: O_APPEND writes are race-safe between
 * producers, and planTestSupply's own dedup collapses repeats, so a row
 * stays harmless until the case it names exists (then it drops
 * 'already-known'). Semantic validity — the .test.* file pattern, title
 * bounds — stays the planner's job exactly as for --candidates rows;
 * this reader validates only the row shape.
 *
 * Honesty rules:
 *  - Read-only and bounded. The file is stat-checked then read through
 *    readStableRegularFile (no symlink follow, owner-safe, 1 MiB cap —
 *    the same bound the gate's curated inputs use). A missing file is
 *    'absent', a designed empty source — most installs have no
 *    agent-derived supply yet; that is not an error and never a zero
 *    fabricated as evidence.
 *  - Malformed lines are counted, never guessed: a line that is not a
 *    v:1 object with string repo/file/title lands in `ignored`, and the
 *    valid rows still fold. Per-line tolerance is the journal
 *    convention — one bad row cannot darken the whole supply reading.
 *  - The probe journals counts only (state, valid rows, ignored lines)
 *    — never titles, paths or row text — matching every other supply
 *    tally it records.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { readStableRegularFile } from '../util/stable-file-read.js';
import type { TestSupplyCase } from './test-supply.js';

/** Journal path relative to the runs dir: metrics/test-supply-candidates.jsonl. */
export const TEST_SUPPLY_CANDIDATES_JOURNAL_RELATIVE = join('metrics', 'test-supply-candidates.jsonl');
/** The gate's curated-input bound — a candidates journal is the same class of evidence. */
export const TEST_SUPPLY_CANDIDATES_MAX_BYTES = 1024 * 1024;
/** One row never legitimately exceeds this; longer lines count ignored rather than parsed. */
const MAX_LINE_BYTES = 4096;

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/**
 * The runs dir the supply evidence lives under: $ASHLR_RUNS_DIR when set
 * and absolute (a relative or empty value is unset, never a
 * cwd-relative path), else ~/.ashlr-runs — the same resolution
 * defaultTestSupplyQueuePath applies.
 */
export function testSupplyRunsDir(homeDir: string = homedir()): string {
  const env = process.env['ASHLR_RUNS_DIR'];
  return env !== undefined && env.startsWith('/') ? env : join(homeDir, '.ashlr-runs');
}

/** Default candidates journal path for a home dir (default: os.homedir()). */
export function defaultTestSupplyCandidatesPath(homeDir: string = homedir()): string {
  return join(testSupplyRunsDir(homeDir), TEST_SUPPLY_CANDIDATES_JOURNAL_RELATIVE);
}

/** Journal read verdicts — 'absent' is the designed empty source. */
export type TestSupplyCandidatesState = 'absent' | 'read' | 'unreadable' | 'not-file' | 'too-large';

export interface TestSupplyCandidatesRead {
  state: TestSupplyCandidatesState;
  /** Valid v:1 candidate rows in file order — planner input, semantics unchecked. */
  cases: TestSupplyCase[];
  /** Non-empty lines seen. */
  rows: number;
  /** Lines that failed the row contract — counted, never guessed. */
  ignored: number;
}

function emptyRead(state: TestSupplyCandidatesState): TestSupplyCandidatesRead {
  return { state, cases: [], rows: 0, ignored: 0 };
}

/**
 * Read the candidates journal once. Never throws: every filesystem or
 * parse failure maps to a state plus whatever valid rows were recovered
 * before it — 'read' still carries its cases when later lines are
 * malformed, because per-line tolerance is the contract.
 */
export function readTestSupplyCandidatesFile(path: string): TestSupplyCandidatesRead {
  let size: number;
  try {
    const st = statSync(path);
    if (!st.isFile()) return emptyRead('not-file');
    if (st.size > TEST_SUPPLY_CANDIDATES_MAX_BYTES) return emptyRead('too-large');
    size = st.size;
  } catch (err) {
    return emptyRead((err as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'absent' : 'unreadable');
  }
  const read = readStableRegularFile(path, {
    anchorPath: dirname(path),
    maxFileBytes: TEST_SUPPLY_CANDIDATES_MAX_BYTES,
    remainingBytes: TEST_SUPPLY_CANDIDATES_MAX_BYTES,
  });
  if (!read.ok || read.bytesRead !== size) return emptyRead('unreadable');
  const cases: TestSupplyCase[] = [];
  let rows = 0;
  let ignored = 0;
  for (const line of read.text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    rows += 1;
    if (trimmed.length > MAX_LINE_BYTES) { ignored += 1; continue; }
    let parsed: unknown;
    try { parsed = JSON.parse(trimmed); } catch { ignored += 1; continue; }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) { ignored += 1; continue; }
    const record = parsed as Record<string, unknown>;
    if (record['v'] !== 1
        || typeof record['repo'] !== 'string'
        || typeof record['file'] !== 'string'
        || typeof record['title'] !== 'string') {
      ignored += 1;
      continue;
    }
    // Every row this reader returns is journal-derived supply: mark it so
    // plan drops can attribute consumed ('already-known') or malformed
    // ('invalid-input') journal candidates apart from checkout todo
    // declarations. `source` carries the row's own bounded provenance
    // label when present — never invented.
    const source = typeof record['source'] === 'string' && record['source'] !== ''
      ? record['source'].slice(0, 128)
      : undefined;
    cases.push({
      repo: record['repo'],
      file: record['file'],
      title: record['title'],
      journal: true,
      ...(source !== undefined ? { source } : {}),
    });
  }
  return { state: 'read', cases, rows, ignored };
}

/** One row an agent or producer appends to the journal. */
export interface TestSupplyCandidateAppend {
  repo: string;
  file: string;
  title: string;
  /** ISO timestamp; defaults to the append instant. */
  at?: string;
  /** Bounded provenance label ('review-signals', 'flake-journal', 'manual', ...). */
  source?: string;
}

/**
 * Append one test-supply-candidate.v1 row. Synchronous, bounded and
 * throws on contract violation (non-string or empty repo/file/title) or
 * fs failure — the caller owns retry policy. `at` defaults to now;
 * `source` is optional free-text provenance capped at 128 chars.
 */
export function appendTestSupplyCandidate(
  row: TestSupplyCandidateAppend,
  opts: { path?: string; now?: Date } = {},
): void {
  for (const [field, value] of [['repo', row.repo], ['file', row.file], ['title', row.title]] as const) {
    if (typeof value !== 'string' || value === '') {
      throw new Error(`test-supply candidate ${field} must be a non-empty string`);
    }
  }
  const path = opts.path ?? defaultTestSupplyCandidatesPath();
  mkdirSync(dirname(path), { recursive: true });
  const record: Record<string, unknown> = {
    v: 1,
    repo: row.repo,
    file: row.file,
    title: row.title,
    at: row.at ?? (opts.now ?? new Date()).toISOString(),
  };
  if (row.source !== undefined) record['source'] = row.source.slice(0, 128);
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | NO_FOLLOW, 0o600);
  try {
    appendFileSync(fd, `${JSON.stringify(record)}\n`, 'utf8');
  } finally {
    closeSync(fd);
  }
}
