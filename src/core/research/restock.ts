/**
 * TOPICS.md research intake consumer: the in-repo caller for the DRIVER-3
 * restock seam (`src/core/driver/restock.ts` `restockQueue`). Reads the
 * declared `- ID | question` topics, plans the day's bounded
 * `RQ-RESEARCH-<yyyymmdd>-<topic>` queue lines, and — only when `apply` is
 * set — appends them to the queue file through the shared
 * `<queue>.research-digest.lock` transaction the digest review gate and the
 * ideation loop already use. Dry-run reads the queue once and writes
 * nothing; apply re-reads it under the lock so the daily quota and id dedup
 * always plan against fresh state. No timer is installed and nothing
 * dispatches: a caller decides when to run it (docs/RESEARCH-LOOP.md).
 *
 * The seam mints `ID (attrs): task` bodies; this consumer presents each as
 * the queue grammar's `- READY ID (attrs, enq=N): task` row — the same
 * status prefix every other router-queue.md writer uses — so the restocker
 * can pick the lines up. Only the presentation changes; id, attrs, task and
 * acceptance tail stay verbatim.
 */
import { restockQueue } from '../driver/restock.js';
import { readResearchFile, researchQueueTransaction } from './queue.js';

export interface ResearchRestockRunOptions {
  /** TOPICS.md path; its `- ID | question` bullets are the topic source. */
  topicsPath: string;
  /** Queue markdown path holding the full `- READY` history for quota/dedup. */
  queuePath: string;
  /** Case-insensitive literal phrases or ids excluded from minting. */
  holdList?: readonly string[];
  now?: Date;
  /** Lines per UTC day, 2-4; defaults to the seam's own target of 3. */
  dailyTarget?: number;
  /** Persist under the queue lock. Default false: plan only, no writes. */
  apply?: boolean;
}

export interface ResearchRestockRunResult {
  applied: boolean;
  generated: string;
  /** The `- READY` rows that were (or would be) appended to the queue. */
  added: string[];
}

const READY_PREFIX = '- READY ';

function readyRow(minted: string, enqSeconds?: number): string {
  const stamped = enqSeconds === undefined ? minted : minted.replace('):', `, enq=${enqSeconds}):`);
  return `${READY_PREFIX}${stamped}`;
}

export async function runResearchRestock(options: ResearchRestockRunOptions): Promise<ResearchRestockRunResult> {
  const now = options.now ?? new Date();
  const topics = await readResearchFile(options.topicsPath);
  const input = {
    topics,
    holdList: options.holdList ?? [],
    now,
    dailyTarget: options.dailyTarget,
  };
  if (options.apply !== true) {
    const queue = await readResearchFile(options.queuePath);
    const { added } = restockQueue({ ...input, queue });
    return { applied: false, generated: now.toISOString(), added: added.map(line => readyRow(line)) };
  }
  const enqSeconds = Math.floor(now.getTime() / 1000);
  const added = await researchQueueTransaction<string[]>(options.queuePath, async queue => {
    const rows = restockQueue({ ...input, queue }).added.map(line => readyRow(line, enqSeconds));
    return { lines: rows, result: rows };
  });
  return { applied: true, generated: now.toISOString(), added };
}
