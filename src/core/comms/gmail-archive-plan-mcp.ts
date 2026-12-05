/**
 * fleet_gmail_archive_plan_latest / ashlr_comms_gmail_archive_plan_latest —
 * the one read of the latest saved Gmail archive plan per inbox, shared so
 * the isolated fleet server and the native MCP gateway can never disagree on
 * what the saved plans mean. Reads the same saved file the desktop app shows
 * — comms/gmail-archive-plan-latest.json under the server-owned runs dir
 * (never a caller-supplied directory, root or cwd). Counts describe the
 * scanned sample only: overTargetScope is 'sample' and liveInboxTargetState
 * stays 'unknown' — a saved plan never proves live inbox health or that
 * archiving happened, even when the sample is under target. Counts and
 * sender addresses only — never subjects, bodies, message ids or absolute
 * paths. The plan proposes; this read never moves, archives, sends or
 * deletes mail and writes nothing. A missing, unreadable, oversized or
 * invalid file reports state missing with no plans, never an invented plan.
 * Never throws.
 *
 * Where ashlr_comms_inbox's gmail source flattens only the over-target plans
 * into ranked gmail-over-target items and ashlr_comms_email_outbox covers
 * only the reply-outbox census, no other native read answers "which inboxes
 * have a saved archive plan, how far over target is each sample and who are
 * the top senders" in one call, so an MCP-connected agent on the native
 * gateway had to shell out to `phm` or reach for the isolated fleet server.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readGmailArchivePlanLatest } from './gmail-archive-plan-latest.js';

const MAX_INBOX_FILTER = 64;

export interface FleetGmailArchivePlanLatestArgs { inbox?: string }

export interface FleetGmailArchivePlanLatestReport {
  schema: 'fleet.mcp.gmail-archive-plan-latest.v1';
  state: 'present' | 'missing';
  plans: {
    inbox: string;
    at: string;
    /** Unread count inside the saved sample scan; not the live inbox total. */
    unread: number;
    target: number;
    archiveCount: number;
    /** Compatibility comparison of saved-sample unread > target, not inbox health. */
    overTarget: boolean;
    /** The comparison covers only the saved sample scan. */
    overTargetScope: 'sample';
    /** A saved sample cannot establish whether the live inbox meets its target. */
    liveInboxTargetState: 'unknown';
    /** Seconds since this plan was saved; null when its timestamp is unparseable. */
    ageSeconds: number | null;
    topSenders: { sender: string; count: number }[];
  }[];
}

/** Runtime argument validation: only an optional `inbox` string (max 64 chars); any other key is rejected. */
export function parseFleetGmailArchivePlanLatestArgs(args: Record<string, unknown> | undefined): FleetGmailArchivePlanLatestArgs | null {
  const a = args ?? {};
  if (Object.keys(a).some(k => k !== 'inbox')) return null;
  if (a.inbox === undefined) return {};
  if (typeof a.inbox !== 'string' || a.inbox.length > MAX_INBOX_FILTER) return null;
  return { inbox: a.inbox };
}

export function readFleetGmailArchivePlanLatest(
  args: FleetGmailArchivePlanLatestArgs = {},
  runsDir: string = join(homedir(), '.ashlr-runs'),
  now: () => Date = () => new Date(),
): FleetGmailArchivePlanLatestReport {
  const latest = readGmailArchivePlanLatest(runsDir);
  if (!latest) return { schema: 'fleet.mcp.gmail-archive-plan-latest.v1', state: 'missing', plans: [] };
  const nowMs = now().getTime();
  const plans = latest.plans
    .filter(p => args.inbox === undefined || p.inbox === args.inbox)
    .map(p => {
      const at = Date.parse(p.at);
      return {
        ...p,
        overTarget: p.unread > p.target,
        overTargetScope: 'sample' as const,
        liveInboxTargetState: 'unknown' as const,
        ageSeconds: Number.isFinite(at) ? Math.max(0, Math.floor((nowMs - at) / 1000)) : null,
      };
    });
  return { schema: 'fleet.mcp.gmail-archive-plan-latest.v1', state: 'present', plans };
}

/**
 * Execute one `ashlr_comms_gmail_archive_plan_latest` call on the native
 * gateway. The parser's `inbox`-only allowlist refuses every other key —
 * caller directory, root, cwd or path — before the read runs; the runs dir
 * resolves the real account home server-side at ~/.ashlr-runs, the same root
 * the fleet tool reads. Malformed arguments come back as an `{ error }`
 * refusal payload (the native pipeline flags it `isError`); a well-formed
 * call returns the saved-plan report verbatim — its own present/missing
 * honesty, never an invented plan.
 */
export async function handleCommsGmailArchivePlanLatestTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseFleetGmailArchivePlanLatestArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readFleetGmailArchivePlanLatest(parsed);
}
