import { relativeTime } from '../../../lib/relative-time.js';

/** 4 missed 30 s polls: past this a successful reading is shown as old. */
const STALE_MS = 120_000;

export interface SlackBridgeReadInput {
  status: string;
  error?: Error;
  hasData: boolean;
  updatedAt?: number | null;
}

/**
 * Says when the Slack bridge read failed or went stale. Text holds only an age
 * and fixed words, never the error message. Pure: the caller passes `nowMs`.
 */
export function slackBridgeReadNote(read: SlackBridgeReadInput, nowMs: number): { tone: 'warn' | 'muted'; text: string } | null {
  const at = typeof read.updatedAt === 'number' && Number.isFinite(read.updatedAt) ? read.updatedAt : null;
  const age = at === null ? null : relativeTime(at, nowMs)?.text ?? null;
  if (read.status === 'error') {
    if (!read.hasData) return { tone: 'warn', text: 'Slack bridge status unreadable · retrying' };
    return { tone: 'warn', text: `Slack bridge reading from ${age ?? 'an earlier refresh'} · last refresh failed` };
  }
  if (read.hasData && at !== null && age !== null && nowMs - at > STALE_MS) {
    return { tone: 'muted', text: `Slack bridge reading from ${age}` };
  }
  return null;
}
