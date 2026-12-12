import { createHash } from 'node:crypto';
import { appendFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { readEmailDropConfig } from '../comms/email-drop-config.js';
import { ensurePrivateDirectory } from '../verse/preferences.js';
import { postLeaderMessage } from '../vision/leader-thread.js';
import { appendBusInbox } from './bus-inbox.js';
import { acquireLocalStoreLockWithOutcome, releaseLocalStoreLock } from './local-store-lock.js';
import { readOrderNoticeLedger, type OrderMergeNotice } from './order-notice-plan.js';

// The pure plan/ledger half lives in order-notice-plan.ts so plan-only
// readers never import this module's send path; re-exported here so every
// existing importer keeps resolving the same symbols.
export { orderSourceRoute, planOrderMergeNotices, readOrderNoticeLedger } from './order-notice-plan.js';
export type { OrderMergeNotice } from './order-notice-plan.js';

export type OrderMergeNoticeSenders = Partial<Record<string, (notice: OrderMergeNotice) => Promise<void>>>;

const postBusNotice = async (notice: OrderMergeNotice): Promise<void> => {
  const id = createHash('sha256').update(notice.key).digest('hex').slice(0, 32);
  const result = appendBusInbox({ id: `order-merged-${id}`, from: 'planner', to: 'mason', priority: 'P2',
    ttl: 7 * 24 * 60 * 60 * 1000, body: { kind: 'order-merged', channel: notice.channel, text: notice.text } });
  if (result.status !== 'posted' && result.status !== 'duplicate') throw new Error('bus unavailable');
};

/**
 * Queues the notice as a `*.reply.eml` in the email-drop outbox; delivery (and
 * its recipient allowlist) stays with `ashlr fleet email-outbox --send`.
 * Throws unless the saved config names exactly one allowed sender, so the
 * notice is counted failed and retried instead of being marked skipped.
 */
export function createEmailNoticeSender(runsDir: string = join(homedir(), '.ashlr-runs')): (notice: OrderMergeNotice) => Promise<void> {
  return async notice => {
    const { config } = await readEmailDropConfig(runsDir);
    if (!config || config.from.length !== 1) throw new Error('email-drop config needs exactly one allowed sender');
    const outbox = config.outboxDir ?? join(config.inboxDir, '..', 'outbox');
    ensurePrivateDirectory(outbox);
    const name = `order-merged-${createHash('sha256').update(notice.key).digest('hex').slice(0, 32)}.reply.eml`;
    const tmp = join(outbox, `.${name}.${process.pid}.tmp`);
    const text = notice.text.replace(/[\r\n]+/g, ' ');
    try {
      writeFileSync(tmp, `To: ${config.from[0]}\r\nSubject: Phantom: merged for your order\r\n\r\n${text}\r\n`, { mode: 0o600 });
      renameSync(tmp, join(outbox, name));
    } catch (error) { rmSync(tmp, { force: true }); throw error; }
  };
}

const defaultSenders: OrderMergeNoticeSenders = {
  email: createEmailNoticeSender(),
  desktop: postBusNotice, phone: postBusNotice, page: postBusNotice,
  telegram: async notice => { postLeaderMessage({ channel: 'telegram', kind: 'update', text: notice.text }); },
};

export async function sendOrderMergeNotices(root: string, notices: readonly OrderMergeNotice[],
  senders: OrderMergeNoticeSenders = defaultSenders, opts: { now?: () => number } = {}): Promise<{ sent: number; skipped: number; failed: number }> {
  const counts = { sent: 0, skipped: 0, failed: 0 };
  if (!notices.length) return counts;
  const ledger = join(root, 'queue', 'order-notices.jsonl');
  try {
    ensurePrivateDirectory(dirname(ledger));
    const acquired = acquireLocalStoreLockWithOutcome(`${ledger}.lock`, 0);
    if (acquired.state !== 'acquired') return counts;
    try {
      const seen = readOrderNoticeLedger(root);
      // A newline also isolates any truncated final row from the next record.
      for (const notice of notices) {
        if (seen.has(notice.key)) continue;
        const send = Object.hasOwn(senders, notice.channel) ? senders[notice.channel] : undefined;
        try {
          if (send) await send(notice);
          const status = send ? 'sent' : 'skipped';
          appendFileSync(ledger, `\n${JSON.stringify({ key: notice.key, status, channel: notice.channel,
            at: new Date((opts.now ?? Date.now)()).toISOString(),
            ...(!send ? { reason: 'channel has no sender' } : {}) })}\n`, { mode: 0o600 });
          seen.add(notice.key);
          counts[status]++;
        } catch { counts.failed++; }
      }
    } finally { releaseLocalStoreLock(acquired.lock); }
  } catch { counts.failed++; }
  return counts;
}
