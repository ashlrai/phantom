/**
 * Runner for the DRIVER-3 research restock seam — the core half of
 * `phm fleet research-restock`, the reviewed gate that gives
 * restockQueue/generateResearchLines a production caller. The seam stays
 * pure and caller-owned: this module only loads the caller's topics file
 * and the queue snapshot, plans (dry-run) or plans-and-persists once under
 * the shared research-digest queue lock (--apply). It never invents topics
 * or holds, and every minted RQ-RESEARCH-<yyyymmdd>-<topic> line is
 * reported back verbatim.
 */
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { readResearchFile, researchQueueRewriteTransaction } from '../research/queue.js';
import { readStableRegularFile } from '../util/stable-file-read.js';
import { restockQueue } from './restock.js';

/** TOPICS.md is a topic list, never a document — same 256 KiB bound the intake feed applies. */
export const RESEARCH_RESTOCK_TOPICS_MAX_BYTES = 256 * 1024;

export const RESEARCH_RESTOCK_REPORT_SCHEMA = 'fleet.research-restock.v1';

/** The topic-line grammar generateResearchLines accepts (src/core/driver/research-restock.ts). */
const TOPIC_LINE = /^- ([A-Z][A-Z0-9-]{0,63}) \| (.+)$/;
/** The daily-id grammar the seam counts toward its per-UTC-day quota. */
const QUEUE_ID = /\bRQ-[A-Z0-9][A-Z0-9-]*\b/gi;

export interface ResearchRestockRunInput {
  /** TOPICS.md contents path — the '- ID | question' bullet file the seam reads. */
  topicsPath: string;
  /** Queue markdown the plan reads and --apply rewrites under the lock. */
  queuePath: string;
  /**
   * Hold phrases the seam must not schedule — topic IDs, queue IDs or
   * literal question phrases, matched case-insensitively. Omitted means
   * the explicit empty list the seam contract requires.
   */
  holdList?: readonly string[];
  /** Lines per UTC day; the seam enforces its own 2-4 bound. */
  dailyTarget?: number;
  /** Clock for the day stamp and topic rotation (default: new Date()). */
  now?: Date;
  /** Persist the minted lines (default false: plan only, no writes). */
  apply?: boolean;
}

export interface ResearchRestockRunReport {
  schema: typeof RESEARCH_RESTOCK_REPORT_SCHEMA;
  ok: true;
  applied: boolean;
  topics: string;
  queue: string;
  /** UTC day the seam stamped, YYYYMMDD — the RQ-RESEARCH-<day>- prefix. */
  day: string;
  dailyTarget: number;
  counts: {
    /** Distinct topic ids the topics file's grammar-matched bullets declare. */
    topicIds: number;
    /** Distinct RQ-RESEARCH-<day>-* ids already present in the queue snapshot. */
    existingToday: number;
    /** Non-empty hold phrases supplied to the seam. */
    holds: number;
  };
  /** The minted queue lines, verbatim; empty when the seam adds nothing. */
  added: string[];
}

/** Default queue: the same runs-dir resolution the test-supply gate and intake feed read. */
export function defaultResearchRestockQueuePath(homeDir: string = homedir()): string {
  const env = process.env['ASHLR_RUNS_DIR'];
  const runsDir = env !== undefined && env.startsWith('/') ? env : join(homeDir, '.ashlr-runs');
  return join(runsDir, 'queue', 'router-queue.md');
}

function seamDay(now: Date): string {
  return now.toISOString().slice(0, 10).replaceAll('-', '');
}

/** Same grammar the seam applies: distinct ids over '- ID | question' bullets. */
function countTopicIds(topics: string): number {
  const ids = new Set<string>();
  for (const line of topics.split(/\r?\n/)) {
    const match = TOPIC_LINE.exec(line);
    if (match) ids.add(match[1]!);
  }
  return ids.size;
}

/** Same count the seam makes: distinct queue ids already carrying today's prefix. */
function countExistingToday(queue: string, day: string): number {
  const prefix = `RQ-RESEARCH-${day}-`;
  const ids = new Set((queue.match(QUEUE_ID) ?? []).map(id => id.toUpperCase()));
  return [...ids].filter(id => id.startsWith(prefix)).length;
}

function report(
  input: ResearchRestockRunInput,
  counts: ResearchRestockRunReport['counts'],
  added: string[],
  applied: boolean,
  now: Date,
): ResearchRestockRunReport {
  return {
    schema: RESEARCH_RESTOCK_REPORT_SCHEMA,
    ok: true,
    applied,
    topics: input.topicsPath,
    queue: input.queuePath,
    day: seamDay(now),
    dailyTarget: input.dailyTarget ?? 3,
    counts,
    added,
  };
}

/**
 * Plan the restock against the queue snapshot; with `apply` persist the
 * minted lines once under the shared research-digest lock via
 * restockQueue — the seam's own caller-owned contract. The counts describe
 * the same snapshot the plan ran on, so the report is exactly what a
 * reviewer approves.
 */
export async function runResearchRestock(input: ResearchRestockRunInput): Promise<ResearchRestockRunReport> {
  const topicsRead = readStableRegularFile(input.topicsPath, {
    anchorPath: dirname(input.topicsPath),
    maxFileBytes: RESEARCH_RESTOCK_TOPICS_MAX_BYTES,
    remainingBytes: RESEARCH_RESTOCK_TOPICS_MAX_BYTES,
  });
  if (!topicsRead.ok) throw new Error(`cannot read topics file ${input.topicsPath}`);
  const topics = topicsRead.text;
  const holdList = input.holdList ?? [];
  const now = input.now ?? new Date();
  const seamInput = (queue: string) => ({
    topics,
    queue,
    holdList,
    now,
    ...(input.dailyTarget !== undefined ? { dailyTarget: input.dailyTarget } : {}),
  });
  const countsFor = (queue: string): ResearchRestockRunReport['counts'] => ({
    topicIds: countTopicIds(topics),
    existingToday: countExistingToday(queue, seamDay(now)),
    holds: holdList.filter(hold => hold.trim() !== '').length,
  });

  if (input.apply !== true) {
    const queue = await readResearchFile(input.queuePath);
    const { added } = restockQueue(seamInput(queue));
    return report(input, countsFor(queue), added, false, now);
  }

  return researchQueueRewriteTransaction(input.queuePath, async queue => {
    const restocked = restockQueue(seamInput(queue));
    return {
      queue: restocked.queue,
      result: report(input, countsFor(queue), restocked.added, true, now),
    };
  });
}
