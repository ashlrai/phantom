/**
 * test-supply-probe.ts — the scheduled, read-only half of the DRIVER-3
 * regression-test supply gate.
 *
 * `phm fleet test-supply` is a reviewed gate: a human or agent assembles
 * {repo,file,title} evidence files and dry-runs or --applys the plan.
 * docs/TEST-SUPPLY.md names the missing piece — "no scheduled consumer
 * runs the gate" — so whether the designed supply could mint anything
 * was never measured: the todo-declaration candidate class
 * (--emit-candidates) existed only as an on-demand scan nobody ran, and
 * the starvation feed (src/core/improve/test-supply-backlog.ts) could
 * only report the binary "zero RQ-TESTSUPPLY- ids in the queue" reading.
 *
 * runTestSupplyProbe is that scheduled consumer's dry-run: it scans the
 * fleet checkout once through the same inventoryTestCases the emit flags
 * use, folds the agent-derived candidates journal
 * (metrics/test-supply-candidates.jsonl — test-supply-candidate.v1 rows
 * agents append for evidence classes no scan can see) in after the todo
 * declarations, reads the queue through the same bounded contract the
 * gate's dry-run uses, and folds both through the same pure
 * planTestSupply — then reports what the gate WOULD do, without writing
 * a queue line, taking the queue lock, or touching the checkout. The
 * daemon's
 * 'test-supply-probe' off-tick job runs it in a child process (the scan
 * is a synchronous ~7s parse of every .test.* file — it must never block
 * the tick loop) on the self-improvement cadence, self-throttled to one
 * scan per TEST_SUPPLY_PROBE_MIN_INTERVAL_MS by the pass journal's own
 * rows, and journals each pass through
 * src/core/improve/test-supply-probe-pass-journal.ts.
 *
 * The apply half is opt-in: docs/TEST-SUPPLY.md names the missing
 * apply-time consumer — nothing turned a reviewed plan into queued
 * RQ-TESTSUPPLY- lines unattended. When the caller passes
 * `apply: true` (the daemon arms it only while
 * `foundry.testSupplyApply === true` — queue writes spend dispatch
 * capacity, so arming is the owner's decision, never a silent spend)
 * and the dry-run plan minted at least one batch, the same pass
 * persists those lines through restockTestQueue inside
 * researchQueueRewriteTransaction — the reviewed gate's own
 * caller-owned contract, re-planned on the fresh queue snapshot the
 * lock hands it so a queue that moved since the preview is never
 * written against stale evidence. The apply outcome rides the supply
 * block as `applyState`/`applied` (counts only); a busy lock, an
 * unwritable queue or a plan that minted nothing is a designed
 * non-write, never a thrown pass.
 *
 * Honesty rules:
 *  - Read-only unless armed. With `apply` unset the checkout is read
 *    through inventoryTestCases' bounded walk, the queue through a
 *    bounded regular-file read matching the gate's 1 MiB contract and
 *    nothing is written and no network is touched; planTestSupply is
 *    pure — batches, drops and withheld groups are tallies, never
 *    minted lines. Only an armed pass writes, and only the minted
 *    READY lines restockTestQueue returns.
 *  - Designed absences stay designed. A missing checkout root ('missing')
 *    is a clean empty source — an install without the fleet checkout has
 *    no supply to measure, not a failure. A missing queue ('queue-dark'
 *    with queueState 'missing') means no queue exists to plan against.
 *  - Unknown stays unknown. Plan-derived fields exist only when the queue
 *    read 'read'; a queue in any other state leaves them absent — the
 *    scan tallies still report what the checkout held. Apply fields
 *    exist only on an armed pass; `applied` counts persisted lines,
 *    never a guess.
 *  - Never throws. Every failure path returns state 'error' with bounded
 *    error text; the child entry and the daemon job both rely on that.
 *    An armed apply that fails reports applyState 'failed'/'busy'
 *    inside a still-'probed' result — the measurement succeeded, only
 *    the optional write did not.
 */
import { constants as fsConstants, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';

import { researchQueueRewriteTransaction } from '../research/queue.js';
import {
  defaultTestSupplyCandidatesPath,
  readTestSupplyCandidatesFile,
  type TestSupplyCandidatesState,
} from './test-supply-candidates.js';
import {
  defaultTestSupplyCasesRoot,
  inventoryTestCases,
  type TestCaseInventory,
} from './test-case-inventory.js';
import { restockTestQueue } from './restock.js';
import { defaultTestSupplyQueuePath } from './test-supply-run.js';
import {
  planTestSupply,
  type TestSupplyCase,
  type TestSupplyPlan,
} from './test-supply.js';

/** The queue file bound the gate itself enforces (readResearchFile's 1 MiB default and its queue size limit). */
export const TEST_SUPPLY_PROBE_MAX_QUEUE_BYTES = 1024 * 1024;
/** The fleet's own repository label — the checkout convention's repo. */
const FLEET_REPO = 'phantom';
/** Same census pattern test-supply-backlog.ts applies to router-queue.md. */
const TESTSUPPLY_JOB_ID = /\bRQ-TESTSUPPLY-[A-Z0-9][A-Z0-9-]*/g;
/** Error text bound inside an 'error' result before the journal's own scrub/bound. */
const MAX_ERROR_CHARS = 200;

/** Queue read verdicts — the states a probe row's supply.queueState carries. */
export type TestSupplyProbeQueueState = 'read' | 'missing' | 'unreadable' | 'not-file' | 'too-large';

/**
 * The armed apply half's outcome on a scanned pass. Present only when the
 * caller armed `apply` — absent means the pass stayed a pure dry-run.
 *  - 'applied' — restockTestQueue persisted at least one minted READY line.
 *  - 'empty'   — the plan minted nothing to persist (all withheld, dropped
 *                or already queued on the fresh in-lock snapshot).
 *  - 'busy'    — the shared research-digest queue lock was held by another
 *                writer; this pass persisted nothing and retries next scan.
 *  - 'failed'  — the apply threw for any other reason (queue vanished or
 *                became unwritable mid-pass, plan or write error).
 */
export type TestSupplyApplyState = 'applied' | 'empty' | 'busy' | 'failed';

/**
 * What one probe pass measured. Present only when the checkout scan ran
 * (result.state 'probed' or 'queue-dark'); null on 'missing', 'fresh'
 * (a parent-side throttle row — runTestSupplyProbe never returns it) and
 * 'error'. Plan-derived fields are absent unless queueState is 'read'.
 */
export interface TestSupplyProbeSupply {
  /** .test.* files the bounded inventory parsed successfully. */
  filesScanned: number;
  /** Files skipped: oversize, unreadable, symlink refusal, parse failure or budget stop. */
  filesSkipped: number;
  /** Non-todo cases the scan found — the --existing snapshot's row count. */
  cases: number;
  /** Todo-mode cases the scan found — the --emit-candidates row count. */
  todos: number;
  /** Distinct .test.* files holding at least one todo-mode case. */
  todoFiles: number;
  /** The inventory hit its file-count budget — coverage is partial. */
  truncatedFiles: boolean;
  /** The inventory hit its total-bytes budget — coverage is partial. */
  truncatedBytes: boolean;
  /** The queue read verdict; plan fields exist only on 'read'. */
  queueState: TestSupplyProbeQueueState;
  /** planTestSupply batches that would mint — absent when the queue was not read. */
  batches?: number;
  /** Groups withheld below the 4-case minimum. */
  withheldBelowMinimum?: number;
  /** Groups withheld because the queue already records their batch id. */
  withheldAlreadyQueued?: number;
  /** Candidates dropped as already-known against the existing snapshot. */
  droppedAlreadyKnown?: number;
  /** Candidates dropped because their file is busy in the queue. */
  droppedFileBusy?: number;
  /** Candidates dropped as invalid input. */
  droppedInvalidInput?: number;
  /** Distinct RQ-TESTSUPPLY- ids inside the queue text. */
  queueIds?: number;
  /**
   * The agent-derived candidates journal read verdict
   * (test-supply-candidates.jsonl under the runs dir's metrics/).
   * 'absent' is the designed empty source — most installs have no
   * agent-derived supply yet. Absent only on supply blocks journaled
   * before the field existed.
   */
  journalState?: TestSupplyCandidatesState;
  /** Valid v:1 journal rows folded into the plan after the todo candidates. */
  journalCandidates?: number;
  /** Journal lines that failed the row contract — counted, never guessed. */
  journalIgnored?: number;
  /**
   * Journal-sourced plan drops by reason — present only on 'read' queue
   * passes like the other plan tallies. already-known + invalid-input are
   * the permanently dead share of the agent-derived journal (the named
   * case shipped, or the row can never become one); file-busy is
   * transient and stays out of any exhaustion reading.
   */
  journalDroppedAlreadyKnown?: number;
  journalDroppedInvalidInput?: number;
  journalDroppedFileBusy?: number;
  /**
   * The armed apply half's outcome — present only when the caller passed
   * `apply: true` on a 'probed' pass (a queue-dark or unarmed pass carries
   * neither field). 'applied' pairs with `applied` > 0; the other states
   * persisted nothing.
   */
  applyState?: TestSupplyApplyState;
  /** READY lines restockTestQueue persisted this pass; present only on 'applied'. */
  applied?: number;
}

export type TestSupplyProbeState =
  /** Checkout root absent — designed absence, no scan ran. */
  | 'missing'
  /** Scan and plan completed; the gate's dry-run verdict is in supply. */
  | 'probed'
  /** Scan completed but the queue could not be read — plan fields absent. */
  | 'queue-dark'
  /** The pass threw before reporting — error carries bounded text. */
  | 'error'
  /** Parent-side throttle row: a scan landed inside the interval — journaled for heartbeat, never returned by runTestSupplyProbe. */
  | 'fresh';

export interface TestSupplyProbeResult {
  state: TestSupplyProbeState;
  /** The checkout root attempted (null when state 'missing' resolved no path). */
  root: string | null;
  supply: TestSupplyProbeSupply | null;
  /** Bounded scrubbed-free error text; present only on 'error'. */
  error?: string;
}

export interface TestSupplyProbeOptions {
  /** Checkout root scanned (default: defaultTestSupplyCasesRoot() — ~/Projects/ashlrai/phantom). */
  root?: string;
  /** Fleet repo label stamped on emitted rows and stamped into plan input (default 'phantom'). */
  repo?: string;
  /** Queue markdown the plan reads (default: defaultTestSupplyQueuePath()). */
  queuePath?: string;
  /** Agent-derived candidates journal the plan folds in (default: defaultTestSupplyCandidatesPath() — the runs dir's metrics/test-supply-candidates.jsonl). */
  candidatesPath?: string;
  /**
   * Arm the apply half: on a 'probed' pass whose plan minted at least one
   * batch, persist the minted READY lines through restockTestQueue under
   * the shared research-digest queue lock (default false — the pass stays
   * a pure dry-run and writes nothing). Queue writes spend dispatch
   * capacity; the daemon arms this only while foundry.testSupplyApply is
   * true, so unattended apply is always an explicit owner decision.
   */
  apply?: boolean;
  /** Home for the default root/queue/candidates resolution (default: os.homedir()). */
  homeDir?: string;
  /** Inventory bound overrides (tests); production uses the module defaults. */
  maxFiles?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
}

function boundedError(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return text.replace(/[\r\n\t]+/g, ' ').slice(0, MAX_ERROR_CHARS);
}

/**
 * Classify the queue read exactly as the gate experiences it: the file
 * must exist, be a regular file, fit the 1 MiB bound and decode — the
 * same refusals readResearchFile applies, named so the journal can
 * signal which one fired. 'missing' is a designed absence (no queue yet);
 * the rest are degraded evidence.
 */
async function readProbeQueue(queuePath: string): Promise<{ state: TestSupplyProbeQueueState; text?: string }> {
  let size: number;
  try {
    const st = statSync(queuePath);
    if (!st.isFile()) return { state: 'not-file' };
    if (st.size > TEST_SUPPLY_PROBE_MAX_QUEUE_BYTES) return { state: 'too-large' };
    size = st.size;
  } catch (err) {
    return { state: (err as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'missing' : 'unreadable' };
  }
  // Read through the same no-follow bounded open the gate uses: a queue
  // swapped to a symlink or grown past the bound between stat and read
  // refuses rather than planning against different evidence.
  let handle;
  try {
    handle = await open(queuePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch {
    return { state: 'unreadable' };
  }
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size > TEST_SUPPLY_PROBE_MAX_QUEUE_BYTES) return { state: 'unreadable' };
    const buffer = Buffer.alloc(size + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== size) return { state: 'unreadable' };
    return { state: 'read', text: buffer.subarray(0, bytesRead).toString('utf8') };
  } catch {
    return { state: 'unreadable' };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Distinct todo-carrying files — the groups the planner could form. */
function todoFilesOf(todos: readonly { file: string }[]): number {
  return new Set(todos.map((todo) => todo.file)).size;
}

/** Fold the pure plan into the bounded supply tallies the journal carries. */
function planTallies(plan: TestSupplyPlan, queueText: string): Pick<
  TestSupplyProbeSupply,
  | 'batches' | 'withheldBelowMinimum' | 'withheldAlreadyQueued'
  | 'droppedAlreadyKnown' | 'droppedFileBusy' | 'droppedInvalidInput' | 'queueIds'
  | 'journalDroppedAlreadyKnown' | 'journalDroppedInvalidInput' | 'journalDroppedFileBusy'
> {
  let withheldBelowMinimum = 0;
  let withheldAlreadyQueued = 0;
  let droppedAlreadyKnown = 0;
  let droppedFileBusy = 0;
  let droppedInvalidInput = 0;
  // Journal-sourced drop tallies: a candidates-journal row that drops
  // 'already-known' named a case the checkout already implements — the
  // supply it asked for shipped, so the row is consumed evidence, never
  // pending work. 'invalid-input' rows can never become cases. Together
  // they measure how much of the agent-derived journal still names
  // missing cases; file-busy stays transient and out of the dead count.
  let journalDroppedAlreadyKnown = 0;
  let journalDroppedInvalidInput = 0;
  let journalDroppedFileBusy = 0;
  for (const group of plan.withheld) {
    if (group.reason === 'below-minimum') withheldBelowMinimum += 1;
    else withheldAlreadyQueued += 1;
  }
  for (const drop of plan.dropped) {
    if (drop.journal === true) {
      if (drop.reason === 'already-known') journalDroppedAlreadyKnown += 1;
      else if (drop.reason === 'invalid-input') journalDroppedInvalidInput += 1;
      else journalDroppedFileBusy += 1;
    }
    if (drop.reason === 'already-known') droppedAlreadyKnown += 1;
    else if (drop.reason === 'file-busy') droppedFileBusy += 1;
    else droppedInvalidInput += 1;
  }
  return {
    batches: plan.batches.length,
    withheldBelowMinimum,
    withheldAlreadyQueued,
    droppedAlreadyKnown,
    droppedFileBusy,
    droppedInvalidInput,
    journalDroppedAlreadyKnown,
    journalDroppedInvalidInput,
    journalDroppedFileBusy,
    queueIds: new Set(queueText.match(TESTSUPPLY_JOB_ID) ?? []).size,
  };
}

/**
 * Persist the plan's minted lines through the reviewed gate's own
 * caller-owned contract. restockTestQueue re-plans on the fresh queue
 * snapshot the shared research-digest lock hands it — never the preview
 * text — so a queue that moved between the probe's read and the lock is
 * written against current evidence, and already-queued ids withheld on
 * the fresh snapshot simply mint nothing. A plan that previewed zero
 * batches short-circuits without taking the lock; a held lock is 'busy'
 * (another writer owns the queue — retry next scan), any other throw is
 * 'failed'. Never throws: the probe's measurement already succeeded.
 */
async function applyTestSupplyPlan(input: {
  queuePath: string;
  candidates: readonly TestSupplyCase[];
  existing: readonly TestSupplyCase[];
  plan: TestSupplyPlan;
}): Promise<{ state: TestSupplyApplyState; applied: number }> {
  if (input.plan.batches.length === 0) return { state: 'empty', applied: 0 };
  try {
    const added = await researchQueueRewriteTransaction(input.queuePath, async queue => {
      const restocked = restockTestQueue({
        candidates: input.candidates,
        existing: input.existing,
        activeFiles: [],
        queue,
      });
      return { queue: restocked.queue, result: restocked.added.length };
    });
    return added > 0 ? { state: 'applied', applied: added } : { state: 'empty', applied: 0 };
  } catch (err) {
    return { state: (err as NodeJS.ErrnoException)?.code === 'EEXIST' ? 'busy' : 'failed', applied: 0 };
  }
}

/**
 * Scan the checkout and dry-run the supply gate once. Never throws:
 * 'missing' when the root is absent, 'error' on any failure, 'queue-dark'
 * when the scan landed but the queue refused, 'probed' on a full
 * scan+plan. The result carries only tallies — no titles, paths or queue
 * text — so it is safe to journal and print. With `apply` armed a
 * 'probed' pass whose plan minted batches also persists them; the
 * outcome rides supply.applyState/applied.
 */
export async function runTestSupplyProbe(opts: TestSupplyProbeOptions = {}): Promise<TestSupplyProbeResult> {
  const home = opts.homeDir ?? homedir();
  const root = opts.root ?? defaultTestSupplyCasesRoot(home);
  try {
    const st = statSync(root);
    if (!st.isDirectory()) {
      return { state: 'error', root, supply: null, error: 'checkout root is not a directory' };
    }
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'ENOENT'
      ? { state: 'missing', root: null, supply: null }
      : { state: 'error', root, supply: null, error: boundedError(err) };
  }
  try {
    const repo = opts.repo ?? FLEET_REPO;
    const inventory: TestCaseInventory = inventoryTestCases({
      root,
      repo,
      ...(opts.maxFiles !== undefined ? { maxFiles: opts.maxFiles } : {}),
      ...(opts.maxFileBytes !== undefined ? { maxFileBytes: opts.maxFileBytes } : {}),
      ...(opts.maxTotalBytes !== undefined ? { maxTotalBytes: opts.maxTotalBytes } : {}),
    });
    const queuePath = opts.queuePath ?? defaultTestSupplyQueuePath(home);
    const queue = await readProbeQueue(queuePath);
    // The agent-derived journal is the second candidate class: valid
    // v:1 rows merge after the todo declarations so checkout-declared
    // supply wins dedup ties, and its read verdict rides the supply
    // block — 'absent' is designed, degraded states are counts only.
    const journal = readTestSupplyCandidatesFile(
      opts.candidatesPath ?? defaultTestSupplyCandidatesPath(home),
    );
    const supply: TestSupplyProbeSupply = {
      filesScanned: inventory.filesScanned,
      filesSkipped: inventory.filesSkipped,
      cases: inventory.cases.length,
      todos: inventory.todos.length,
      todoFiles: todoFilesOf(inventory.todos),
      truncatedFiles: inventory.truncated.files,
      truncatedBytes: inventory.truncated.totalBytes,
      queueState: queue.state,
      journalState: journal.state,
      journalCandidates: journal.cases.length,
      journalIgnored: journal.ignored,
    };
    if (queue.state !== 'read' || queue.text === undefined) {
      return { state: 'queue-dark', root, supply };
    }
    const candidates = [...inventory.todos, ...journal.cases];
    const plan = planTestSupply({
      candidates,
      existing: inventory.cases,
      activeFiles: [],
      queue: queue.text,
    });
    const probed: TestSupplyProbeSupply = { ...supply, ...planTallies(plan, queue.text) };
    if (opts.apply === true) {
      const applied = await applyTestSupplyPlan({
        queuePath,
        candidates,
        existing: inventory.cases,
        plan,
      });
      probed.applyState = applied.state;
      if (applied.state === 'applied') probed.applied = applied.applied;
    }
    return { state: 'probed', root, supply: probed };
  } catch (err) {
    return { state: 'error', root, supply: null, error: boundedError(err) };
  }
}

/**
 * Child-process entry behind the daemon's `test-supply-probe` off-tick
 * job (src/core/driver/test-supply-probe-child.ts, spawned by path like
 * ready-bridge-child): run the probe with production defaults and
 * return the result for stdout. Never throws — a catastrophic failure
 * still prints an 'error' result so the parent can journal it.
 */
export async function runTestSupplyProbeReport(opts: TestSupplyProbeOptions = {}): Promise<TestSupplyProbeResult> {
  try {
    return await runTestSupplyProbe(opts);
  } catch (err) {
    return { state: 'error', root: null, supply: null, error: boundedError(err) };
  }
}
