/**
 * The pure half of order merge notices — the source-route parse, the
 * pending-notice planner and the dedupe-ledger read — split from
 * order-merge-notice.ts so readers that only need the plan (the unified
 * inbox's orders source, the improve backlog, the fleet order-notices
 * planner) never import the send path's leader-thread, bus-inbox and
 * local-store-lock machinery. `phm fleet order-notices` and the self-tick
 * order-notices step keep sending through order-merge-notice.ts, which
 * re-exports everything here so existing importers are unchanged.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { scrubSecrets } from '../util/scrub.js';
import type { OrderTraceV1 } from './order-trace.js';

export interface OrderMergeNotice { key: string; entryId: string; jobId: string; channel: string; text: string }

export function orderSourceRoute(source: string): { channel: string; entryId: string } | null {
  const match = /^([a-z0-9._-]{1,32}) \(([A-Za-z0-9._:-]{1,64})\)$/.exec(source);
  return match ? { channel: match[1]!, entryId: match[2]! } : null;
}

export function planOrderMergeNotices(trace: OrderTraceV1, sent: ReadonlySet<string>): OrderMergeNotice[] {
  const seen = new Set(sent);
  const notices: OrderMergeNotice[] = [];
  for (const order of trace.orders) {
    const route = orderSourceRoute(order.source);
    if (!route) continue;
    for (const job of order.jobs) {
      if (job.state !== 'merged') continue;
      for (const channel of new Set([route.channel, ...(order.alsoChannels ?? [])])) {
        const key = `${route.entryId}:${job.id}${channel === route.channel ? '' : `:${channel}`}`;
        if (seen.has(key)) continue;
        seen.add(key);
        notices.push({ ...route, channel, key, jobId: job.id,
          text: scrubSecrets(`Merged: ${job.id} for your ${order.key} order${job.url ? ` (${job.url})` : ''}.`).slice(0, 200) });
      }
    }
  }
  return notices;
}

/** Malformed rows are ignored; skipped routes are terminal just like successful sends. */
export function readOrderNoticeLedger(root: string): Set<string> {
  let text: string;
  try { text = readFileSync(join(root, 'queue', 'order-notices.jsonl'), 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Set(); throw error; }
  const seen = new Set<string>();
  for (const line of text.split('\n')) {
    try {
      const row: unknown = JSON.parse(line);
      if (row && typeof row === 'object' && 'key' in row && typeof row.key === 'string'
        && 'status' in row && (row.status === 'sent' || row.status === 'skipped')) seen.add(row.key);
    } catch { /* Partial or malformed rows do not prevent retries. */ }
  }
  return seen;
}
