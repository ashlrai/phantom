import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { classifyTeammateIntent, readTeammateTexts, type TeammateText } from './imessage-teammate-inbox.js';
import { emptyOwnerSettings } from './owner-channel.js';
import { buildSlackBridgeStatus } from '../agents/slack-status.js';
import { postOwnerThreadNotice } from './owner-thread.js';

/** The inbox reader supplies pending texts with answered markers already removed. Intents the inbox classifier marks `ignore` (acknowledgements, patch artifacts) need no reply, so they never raise an owner notice; they are not marked answered here. */
export function findOverdueTeammateTexts(pending: readonly TeammateText[], opts: { now: number; thresholdMs?: number }): TeammateText[] {
  return pending.filter(t => opts.now - Date.parse(t.at) > (opts.thresholdMs ?? 5 * 60_000)
      && classifyTeammateIntent(t.text) !== 'ignore')
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.rowid - b.rowid);
}

export async function noticeOverdueTeammateTexts(opts: { runsDir: string; now?: () => number; apply?: boolean }): Promise<{ state: 'ok' | 'unavailable'; raised: number; skipped: number }> {
  let raised = 0, skipped = 0;
  try {
    const now = (opts.now ?? Date.now)();
    const inbox = readTeammateTexts({ runsDir: opts.runsDir, now: () => now });
    // A tail-truncated (`windowed`) read leaves older records unobserved, so
    // `texts` is a proven floor, not the whole pending set — marking its
    // overdue rows seen while older ones stay invisible would silently drop
    // their notices. Fail closed on partial coverage exactly as on a
    // degraded or missing store.
    if (inbox.sourceState !== 'healthy' || inbox.windowed === true) return { state: 'unavailable', raised, skipped };
    const path = join(opts.runsDir, 'queue', 'teammate-overdue-seen.json');
    let ids: number[] = [];
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
      if (!Array.isArray(parsed) || !parsed.every(id => Number.isSafeInteger(id) && id > 0)) throw new Error('invalid seen file');
      ids = parsed.slice(-500) as number[];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    for (const text of findOverdueTeammateTexts(inbox.texts, { now })) {
      if (ids.includes(text.rowid) || !opts.apply) { skipped++; continue; }
      const excerpt = text.text.slice(0, 80).replace(/[\r\n\t]+/g, ' ');
      const result = await postOwnerThreadNotice(`Teammate texted ${Math.floor((now - Date.parse(text.at)) / 60_000)} min ago, no reply yet: ${excerpt}`, `teammate-overdue-${text.rowid}`, {
        runsDir: opts.runsDir, now: () => now, settings: emptyOwnerSettings(),
      });
      if (result.status !== 'accepted' && result.status !== 'duplicate') return { state: 'unavailable', raised, skipped };
      ids = [...ids, text.rowid].slice(-500);
      mkdirSync(join(opts.runsDir, 'queue'), { recursive: true, mode: 0o700 });
      const tmp = `${path}.${randomUUID()}.tmp`;
      try { writeFileSync(tmp, JSON.stringify(ids), { mode: 0o600, flag: 'wx' }); renameSync(tmp, path); }
      finally { try { unlinkSync(tmp); } catch { /* already renamed */ } }
      if (result.status === 'accepted') raised++; else skipped++;
    }
    return { state: 'ok', raised, skipped };
  } catch { return { state: 'unavailable', raised, skipped }; }
}

/** Raises one owner-thread notice per ingested Slack request that has had no same-thread reply for over the threshold. The journal holds no message text, so notices carry ids and age only. */
export async function noticeOverdueSlackRequests(opts: { runsDir: string; now?: () => number; apply?: boolean; stateRoot?: string; thresholdMs?: number }): Promise<{ state: 'ok' | 'unavailable'; raised: number; skipped: number }> {
  let raised = 0, skipped = 0;
  try {
    const now = (opts.now ?? Date.now)();
    const status = buildSlackBridgeStatus({ runsDir: opts.runsDir, ...(opts.stateRoot ? { stateRoot: opts.stateRoot } : {}), now: () => new Date(now) });
    const { replies } = status;
    // `journal.projectionOmitted` means the bounded journal projection left
    // valid older observations unobserved — the very rows the oldest-first
    // overdue scan needs — so the candidate set is a floor, not the whole
    // journal. `buildSlackBridgeStatus` already treats that flag as degraded
    // for its `next` step; the notice fails closed on it the same way.
    if (replies.state !== 'ok' || status.journal.projectionOmitted === true) return { state: 'unavailable', raised, skipped };
    const path = join(opts.runsDir, 'queue', 'slack-overdue-seen.json');
    let keys: string[] = [];
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
      if (!Array.isArray(parsed) || !parsed.every(k => typeof k === 'string')) throw new Error('invalid seen file');
      keys = parsed.slice(-500) as string[];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const rows = [
      ...replies.unansweredSample.map(r => ({ ...r, failed: false })),
      ...replies.busFailedSample.map(r => ({ ...r, failed: true })),
    ];
    for (const row of rows) {
      const age = now - Date.parse(row.at);
      if (!(age > (opts.thresholdMs ?? 5 * 60_000))) continue;
      const key = `slack-overdue-${row.channelId}-${row.messageTs}`;
      if (keys.includes(key) || !opts.apply) { skipped++; continue; }
      const result = await postOwnerThreadNotice(row.failed
        ? `BUS-FAILED: Slack request in ${row.channelId} (thread ${row.threadTs}) was received ${Math.floor(age / 60_000)} min ago but its bus publish failed or was not confirmed; reply evidence for it may still exist. Check: phm channels slack status --json`
        : `Slack request in ${row.channelId} (thread ${row.threadTs}) has waited ${Math.floor(age / 60_000)} min with no reply under its Leader reply key. Check: phm channels slack status --json`, key, {
        runsDir: opts.runsDir, now: () => now, settings: emptyOwnerSettings(),
      });
      if (result.status !== 'accepted' && result.status !== 'duplicate') return { state: 'unavailable', raised, skipped };
      keys = [...keys, key].slice(-500);
      mkdirSync(join(opts.runsDir, 'queue'), { recursive: true, mode: 0o700 });
      const tmp = `${path}.${randomUUID()}.tmp`;
      try { writeFileSync(tmp, JSON.stringify(keys), { mode: 0o600, flag: 'wx' }); renameSync(tmp, path); }
      finally { try { unlinkSync(tmp); } catch { /* already renamed */ } }
      if (result.status === 'accepted') raised++; else skipped++;
    }
    return { state: 'ok', raised, skipped };
  } catch { return { state: 'unavailable', raised, skipped }; }
}
