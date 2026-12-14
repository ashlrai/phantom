/**
 * Runner for the DRIVER-3 regression-test supply seam — the core half of
 * `phm fleet test-supply`, the reviewed gate that gives
 * generateTestSupply/restockTestQueue a production caller. The seam stays
 * pure and caller-owned: this module only loads the caller's evidence
 * files, plans (dry-run) or plans-and-persists once under the shared
 * research-digest queue lock (--apply). It never invents candidates, and
 * every rejected, deduplicated or withheld candidate is reported back.
 */
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { readResearchFile, researchQueueRewriteTransaction } from '../research/queue.js';
import { readStableRegularFile } from '../util/stable-file-read.js';
import { restockTestQueue } from './restock.js';
import {
  readTestSupplyCandidatesFile,
  testSupplyRunsDir,
  type TestSupplyCandidatesState,
} from './test-supply-candidates.js';
import {
  planTestSupply,
  type TestSupplyCase,
  type TestSupplyInput,
  type TestSupplyPlan,
} from './test-supply.js';

const MAX_INPUT_BYTES = 1024 * 1024;
/**
 * The `existing` snapshot is different evidence: `phm fleet test-supply
 * --emit-existing` generates it by scanning every `.test.*` file in the
 * checkout, which today is ~80k case rows — several MB of compact JSON,
 * past the curated-input bound. The file is still a bounded,
 * owner-checked stable read; only its ceiling differs.
 */
const MAX_EXISTING_INPUT_BYTES = 32 * 1024 * 1024;

export const TEST_SUPPLY_REPORT_SCHEMA = 'fleet.test-supply.v1';

export interface TestSupplyRunInput {
  /** JSON array of {repo, file, title} candidate cases — required evidence. */
  candidatesPath: string;
  /** JSON array of {repo, file, title} cases already in the repository. */
  existingPath: string;
  /** Optional JSON array of {repo, file} files busy outside the queue. */
  activePath?: string;
  /**
   * Optional agent-derived candidates journal (test-supply-candidate.v1
   * JSONL, docs/TEST-SUPPLY.md). Its valid rows merge into the plan
   * after the --candidates rows; a missing file is 'absent', malformed
   * lines are counted ignored — the read never fails the run.
   */
  candidatesJournalPath?: string;
  /** Queue markdown the plan reads and --apply rewrites under the lock. */
  queuePath: string;
  /** Persist the minted lines (default false: plan only, no writes). */
  apply?: boolean;
}

export interface TestSupplyRunReport {
  schema: typeof TEST_SUPPLY_REPORT_SCHEMA;
  ok: true;
  applied: boolean;
  queue: string;
  inputs: { candidates: string; existing: string; active: string | null; candidatesJournal: string | null };
  counts: {
    candidates: number;
    existing: number;
    activeFiles: number;
    /** Valid journal rows merged into the plan; 0 when no journal was passed or it held none. */
    candidatesJournal: number;
    /** Journal lines that failed the row contract — counted, never guessed. */
    candidatesJournalIgnored: number;
  };
  /** The journal read verdict; null when --candidates-journal was not passed. */
  candidatesJournalState: TestSupplyCandidatesState | null;
  plan: TestSupplyPlan;
  /** Ids of the batches persisted by --apply; empty on a dry-run. */
  queued: string[];
}

/** Default queue: the same runs-dir resolution the starvation feed reads. */
export function defaultTestSupplyQueuePath(homeDir: string = homedir()): string {
  return join(testSupplyRunsDir(homeDir), 'queue', 'router-queue.md');
}

function readJsonArray(path: string, kind: string, maxBytes = MAX_INPUT_BYTES): unknown[] {
  const read = readStableRegularFile(path, {
    anchorPath: dirname(path),
    maxFileBytes: maxBytes,
    remainingBytes: maxBytes,
  });
  if (!read.ok) throw new Error(`cannot read ${kind} file ${path}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.text);
  } catch {
    throw new Error(`${kind} file ${path} is not valid JSON`);
  }
  if (!Array.isArray(parsed)) throw new Error(`${kind} file ${path} must contain a JSON array`);
  return parsed;
}

function requireStrings(entry: unknown, fields: readonly string[], where: string): Record<string, string> {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
    throw new Error(`${where} must be an object`);
  }
  const record = entry as Record<string, unknown>;
  for (const field of fields) {
    if (typeof record[field] !== 'string') throw new Error(`${where}.${field} must be a string`);
  }
  return record as Record<string, string>;
}

async function loadCases(path: string, kind: string, maxBytes?: number): Promise<TestSupplyCase[]> {
  return readJsonArray(path, kind, maxBytes).map((entry, index) => {
    const record = requireStrings(entry, ['repo', 'file', 'title'], `${kind}[${index}]`);
    return { repo: record['repo']!, file: record['file']!, title: record['title']! };
  });
}

async function loadActiveFiles(path: string): Promise<Pick<TestSupplyCase, 'repo' | 'file'>[]> {
  return readJsonArray(path, 'active').map((entry, index) => {
    const record = requireStrings(entry, ['repo', 'file'], `active[${index}]`);
    return { repo: record['repo']!, file: record['file']! };
  });
}

function report(
  input: TestSupplyRunInput,
  counts: TestSupplyRunReport['counts'],
  journalState: TestSupplyCandidatesState | null,
  plan: TestSupplyPlan,
  applied: boolean,
  queued: string[],
): TestSupplyRunReport {
  return {
    schema: TEST_SUPPLY_REPORT_SCHEMA,
    ok: true,
    applied,
    queue: input.queuePath,
    inputs: {
      candidates: input.candidatesPath,
      existing: input.existingPath,
      active: input.activePath ?? null,
      candidatesJournal: input.candidatesJournalPath ?? null,
    },
    counts,
    candidatesJournalState: journalState,
    plan,
    queued,
  };
}

/**
 * Plan the supply against the queue snapshot; with `apply` persist the
 * minted lines once under the shared research-digest lock via
 * restockTestQueue — the seam's own caller-owned contract. planTestSupply
 * runs inside the same lock on the same snapshot so the report describes
 * exactly what was persisted.
 */
export async function runTestSupply(input: TestSupplyRunInput): Promise<TestSupplyRunReport> {
  const fileCandidates = await loadCases(input.candidatesPath, 'candidates');
  const existing = await loadCases(input.existingPath, 'existing', MAX_EXISTING_INPUT_BYTES);
  const activeFiles = input.activePath === undefined ? [] : await loadActiveFiles(input.activePath);
  // The agent-derived journal merges after the --candidates rows so an
  // explicit caller file wins dedup ties; its read is tolerant — absent
  // is a designed empty source and malformed lines are counted ignored.
  const journal = input.candidatesJournalPath === undefined
    ? null
    : readTestSupplyCandidatesFile(input.candidatesJournalPath);
  const candidates = [...fileCandidates, ...(journal?.cases ?? [])];
  const counts = {
    candidates: fileCandidates.length,
    existing: existing.length,
    activeFiles: activeFiles.length,
    candidatesJournal: journal?.cases.length ?? 0,
    candidatesJournalIgnored: journal?.ignored ?? 0,
  };
  const supplyInput = (queue: string): TestSupplyInput => ({
    candidates,
    existing,
    activeFiles,
    queue,
  });

  if (input.apply !== true) {
    const queue = await readResearchFile(input.queuePath);
    return report(input, counts, journal?.state ?? null, planTestSupply(supplyInput(queue)), false, []);
  }

  return researchQueueRewriteTransaction(input.queuePath, async queue => {
    const restocked = restockTestQueue(supplyInput(queue));
    // Same pure input as restockTestQueue's internal plan: batches, drops and
    // withheld groups describe the lines `restocked.added` carries.
    const plan = planTestSupply(supplyInput(queue));
    return {
      queue: restocked.queue,
      result: report(input, counts, journal?.state ?? null, plan, true, plan.batches.map(batch => batch.id)),
    };
  });
}
