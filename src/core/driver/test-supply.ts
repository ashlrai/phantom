import { createHash } from 'node:crypto';

export interface TestSupplyCase {
  repo: string;
  file: string;
  /** Exact test title or other stable case identity. */
  title: string;
  /**
   * Set only on candidates folded in from the agent-derived candidates
   * journal (test-supply-candidates.jsonl): the row's own bounded
   * provenance label when it carried one. Planning reads repo/file/title
   * alone — the marker exists so plan drops can attribute their source
   * (a journal row that drops 'already-known' is consumed supply, never
   * a todo declaration that was always known).
   */
  source?: string;
  /** True when the candidate came from the agent-derived candidates journal. */
  journal?: true;
}

export interface TestSupplyInput {
  candidates: readonly TestSupplyCase[];
  /** Cases already present in the repository, from the caller's current snapshot. */
  existing: readonly TestSupplyCase[];
  /** Files targeted by other active jobs, including claims outside the queue. */
  activeFiles: readonly Pick<TestSupplyCase, 'repo' | 'file'>[];
  /** Fresh full queue snapshot. Call and persist under the queue's lock. */
  queue: string;
}

/** One minted RQ-TESTSUPPLY batch: its queue id, target and ready line. */
export interface TestSupplyBatch {
  id: string;
  repo: string;
  file: string;
  /** Cases carried by the emitted line (at most 8). */
  cases: number;
  /** Normalized titles the line names, in batch order. */
  titles: string[];
  line: string;
}

export type TestSupplyDropReason = 'invalid-input' | 'already-known' | 'file-busy';

/** A candidate that produced no case: rejected input, a known case, or a busy file. */
export interface TestSupplyDrop {
  repo: string;
  file: string;
  title: string;
  reason: TestSupplyDropReason;
  /** Provenance carried through from the dropped candidate, when it had one. */
  source?: string;
  /** True when the dropped candidate came from the agent-derived candidates journal. */
  journal?: true;
}

export type TestSupplyWithheldReason = 'below-minimum' | 'already-queued';

/** A file group that accumulated candidates but minted no line this pass. */
export interface TestSupplyWithheld {
  repo: string;
  file: string;
  /** Candidate cases grouped for the file. */
  cases: number;
  reason: TestSupplyWithheldReason;
}

/** The full planning reading: minted batches plus why evidence did not mint. */
export interface TestSupplyPlan {
  batches: TestSupplyBatch[];
  dropped: TestSupplyDrop[];
  withheld: TestSupplyWithheld[];
}

const fileKey = (item: Pick<TestSupplyCase, 'repo' | 'file'>): string => `${item.repo}\0${item.file}`;
const caseKey = (item: TestSupplyCase): string => `${fileKey(item)}\0${item.title.trim().replace(/\s+/g, ' ').toLowerCase()}`;
/**
 * The repo-relative `.test.*` path shape every case row must carry — the
 * same pattern the planner's file check applies to `file`, exported so the
 * case-inventory scanner pre-filters identically instead of drifting.
 */
export const TEST_SUPPLY_FILE_PATTERN = /^(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_.-]+\.test\.[cm]?[jt]sx?$/;
const validRepo = (repo: string): boolean => /^[a-z0-9][a-z0-9-]*$/.test(repo);
const validFilePath = (file: string): boolean =>
  TEST_SUPPLY_FILE_PATTERN.test(file) &&
  !file.split('/').some(part => part === '.' || part === '..');

/** The contract field a candidate fails — repo slug, .test.* path, or title bounds. */
export type TestSupplyCaseField = 'repo' | 'file' | 'title';

export type TestSupplyAdmission =
  | { ok: true; title: string }
  | { ok: false; field: TestSupplyCaseField };

/**
 * The planner's per-candidate admission check, exported so producers —
 * the candidates-journal append path — refuse exactly what
 * planTestSupply would drop 'invalid-input' instead of writing a row the
 * planner must later reject. `title` on success is the normalized form
 * (trimmed, whitespace-collapsed) the planner matches on.
 */
export function admitTestSupplyCase(item: TestSupplyCase): TestSupplyAdmission {
  if (!validRepo(item.repo)) return { ok: false, field: 'repo' };
  if (!validFilePath(item.file)) return { ok: false, field: 'file' };
  const title = item.title.trim().replace(/\s+/g, ' ');
  const hasControl = [...item.title].some(character => character.charCodeAt(0) < 32);
  if (!title || title.length > 120 || hasControl || /[\u007f\u2028\u2029|]/.test(item.title)) {
    return { ok: false, field: 'title' };
  }
  return { ok: true, title };
}

const ECHO_REPO_FILE_CHARS = 200;
const ECHO_TITLE_CHARS = 160;

/**
 * Plan at most one batch per file. Fewer than four remaining cases wait for a
 * later pass. Pure: the same input always yields the same plan, so a caller
 * may run it for review and again inside the queue lock.
 */
export function planTestSupply(input: TestSupplyInput): TestSupplyPlan {
  const seen = new Set(input.existing.map(caseKey));
  const busy = new Set(input.activeFiles.map(fileKey));
  // Generated rows carry an unambiguous target marker. Also recognize ordinary active
  // queue rows mentioning a test path, scoped to their repository.
  for (const line of input.queue.split(/\r?\n/)) {
    if (!/^\s*-?\s*(?:READY|CLAIMED|RUNNING)\b/i.test(line)) continue;
    const repo = /\brepo=(?:ashlrai\/)?([a-z0-9-]+)\b/i.exec(line)?.[1];
    if (!repo) continue;
    for (const match of line.matchAll(/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_.-]+\.test\.[cm]?[jt]sx?\b/g)) {
      busy.add(fileKey({ repo, file: match[0] }));
    }
  }
  const groups = new Map<string, TestSupplyCase[]>();
  const dropped: TestSupplyDrop[] = [];
  const drop = (item: TestSupplyCase, title: string, reason: TestSupplyDropReason): void => {
    dropped.push({
      repo: item.repo.slice(0, ECHO_REPO_FILE_CHARS),
      file: item.file.slice(0, ECHO_REPO_FILE_CHARS),
      title: title.slice(0, ECHO_TITLE_CHARS),
      reason,
      ...(item.source !== undefined ? { source: item.source } : {}),
      ...(item.journal === true ? { journal: true as const } : {}),
    });
  };
  for (const item of input.candidates) {
    const admission = admitTestSupplyCase(item);
    if (!admission.ok) {
      drop(item, item.title, 'invalid-input');
      continue;
    }
    const normalized = { ...item, title: admission.title };
    const key = caseKey(normalized);
    if (seen.has(key)) {
      drop(item, admission.title, 'already-known');
      continue;
    }
    seen.add(key);
    const file = fileKey(item);
    if (busy.has(file)) {
      drop(item, admission.title, 'file-busy');
      continue;
    }
    const group = groups.get(file) ?? [];
    group.push(normalized);
    groups.set(file, group);
  }
  const batches: TestSupplyBatch[] = [];
  const withheld: TestSupplyWithheld[] = [];
  for (const cases of groups.values()) {
    const { repo, file } = cases[0];
    if (cases.length < 4) {
      withheld.push({ repo, file, cases: cases.length, reason: 'below-minimum' });
      continue;
    }
    const batch = cases.slice(0, 8);
    const digest = createHash('sha256').update(JSON.stringify(batch.map(caseKey))).digest('hex').slice(0, 16).toUpperCase();
    const id = `RQ-TESTSUPPLY-${digest}`;
    if (new RegExp(`\\b${id}\\b`, 'i').test(input.queue)) {
      withheld.push({ repo, file, cases: cases.length, reason: 'already-queued' });
      continue;
    }
    const titles = batch.map(item => item.title);
    batches.push({
      id,
      repo,
      file,
      cases: batch.length,
      titles,
      line: `- READY ${id} (P1, pool=codex-personal, tier=work, repo=${repo}, size<=200, src=leader): Add tests to ${file} for: ${titles.join(' | ')}. Run the affected tests.`,
    });
  }
  return { batches, dropped, withheld };
}

/** The minted `- READY` lines, one per eligible file group. */
export function generateTestSupply(input: TestSupplyInput): string[] {
  return planTestSupply(input).batches.map(batch => batch.line);
}
