/**
 * RQ-PHX-EMAILDIAGNOSE04SQU1 — the comms diagnose projection behind
 * `phm comms diagnose --json` and the fleet MCP `fleet_comms_diagnose`
 * tool: one read-only rollup answering "is comms healthy" from local
 * evidence alone.
 *
 * The projection joins the same per-leg reads the CLI always ran —
 * transport/credential/poller from the comms config, the request ledger,
 * the local bus inbox, the local receiver inbox, the email-drop leg
 * (`diagnoseEmailDrop`), the owner-thread status and the always-
 * unsupported end-to-end delivery check — into one fixed-code check list
 * plus the structured evidence fields. Every leg degrades independently:
 * an unreadable store reports `unavailable` with null counts — unknown
 * stays unknown, never a fabricated zero — and a throwing collector is
 * caught per leg so one broken source never takes down the report.
 *
 * Projections only: fixed codes, counts and booleans leave this module —
 * never paths, handles, addresses, subjects, bodies, tokens or exception
 * text. Nothing here sends, polls, pairs, writes a cursor or alters comms
 * configuration; `readOnly` stays true on every result.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { loadConfigReadOnlyStrict } from '../config.js';
import { readTelegramHealth, telegramEnabled } from '../integrations/telegram.js';
import { commsEnabled } from '../integrations/imessage.js';
import { readCommsRequests } from './requests.js';
import { inspectBusInbox } from '../fleet/bus-inbox.js';
import { readInboxEntries } from '../fleet/mason-inbox.js';
import { diagnoseEmailDrop, type EmailDiagnosis } from './email-diagnosis.js';
import { readOwnerCommsStatus, type OwnerCommsStatus } from './owner-thread.js';
import type { OwnerThreadArchiveCoverage } from './owner-thread-archive.js';
import type { DeliveryReceiptCoverage } from '../leader/delivery-receipts.js';
import { fixedOwnerConfigDir, fixedOwnerRunsDir, loadOwnerThreadSettings } from './owner-channel.js';
import type { AshlrConfig } from '../types.js';

export type CommsDiagnoseState = 'ok' | 'blocked' | 'unavailable' | 'unsupported';
export interface CommsDiagnoseCheck { id: string; state: CommsDiagnoseState; reason: string; nextStep: string }

export interface CommsDiagnoseDeps {
  /** Email-drop runs root; default ~/.ashlr-runs (test seam). Also the
   * owner-thread root when `ownerStatus` is not injected — the thread's
   * `leader/` store lives under the same runs dir. */
  runsDir?: string;
  /** Comms config loader; default loadConfigReadOnlyStrict (test seam). */
  cfg?: () => AshlrConfig;
  /** Email evidence collector; default diagnoseEmailDrop (test seam). */
  diagnoseEmail?: (runsDir: string) => Promise<EmailDiagnosis>;
  /** Owner-thread status reader; default reads the fixed owner config/runs
   * dirs exactly as `phm comms status` does (test seam). */
  ownerStatus?: (runsDir: string) => OwnerCommsStatus;
}

export interface CommsDiagnoseResult {
  schemaVersion: 1;
  readOnly: true;
  transport: 'telegram' | 'imessage' | 'unsupported';
  enabled: boolean | null;
  configured: boolean | null;
  credential: { present: boolean; source: 'config' | 'environment' | 'missing' } | null;
  requests: {
    pending: number | null;
    outstanding: number | null;
    availability: 'not-established';
    /** `windowed` marks a tail-windowed store read and `skipped` counts
     * damaged rows the parse dropped: either way the counts above cover
     * only part of the queue — a proven floor, never the whole queue.
     * Absent on a complete read; the store being unreadable already
     * reports through `availability`/the check row, so both stay absent. */
    windowed?: true;
    skipped?: number;
  };
  /** The owner-thread leg's own counts, projected with the same
   * unknown-stays-unknown rule the check row applies: null counts mean the
   * thread could not be read, never a fabricated zero. `archivesCoverage`
   * reports how much of the archive set the awaiting count could prove —
   * `skipped > 0` or null means it is a floor over the live window and
   * readable archives — and `receiptsCoverage` does the same for the
   * bounded delivery-receipts tail behind `undeliveredReplies`. */
  ownerThread: {
    availability: 'ok' | 'unavailable';
    awaitingReply: number | null;
    archivesCoverage: OwnerThreadArchiveCoverage | null;
    undeliveredReplies: number | null;
    /** Coverage of the bounded delivery-receipts tail behind
     * `undeliveredReplies` — `truncated` or a nonzero `skipped` means a
     * reply's 'delivered' receipt may sit beyond the window or inside a
     * damaged row, so the count rests on partial evidence; null when the
     * thread is unreadable. */
    receiptsCoverage: DeliveryReceiptCoverage | null;
    pendingMirrors: number | null;
    /** PLAN-LOG reply sends the owner-reply ledger still records 'pending'
     * — projected from the same `readOwnerCommsStatus` count; null when the
     * ledger could not be read, never a fabricated zero. */
    pendingPlanReplies: number | null;
    /** Teammates whose oldest unanswered text crossed the shared late
     * threshold — the proven-`late` count folded from the same status
     * read's `replyGap` rows `phm comms status --json` reports and the
     * unified inbox's `teammate-reply-late` items name; null when the
     * status read failed or the bounded teammate-store read could not
     * prove coverage (the synthetic `unknown` row), never a fabricated
     * zero. Independent of `availability`: the gap reads the teammate
     * inbox, not the thread, so it stays proven while the thread counts
     * are null. */
    replyGapLate: number | null;
    halted: boolean;
  } | null;
  email: Omit<EmailDiagnosis, 'checks'>;
  checks: CommsDiagnoseCheck[];
}

/**
 * One comms diagnose read — the identical projection `phm comms diagnose
 * --json` prints, so the CLI and `fleet_comms_diagnose` can never diverge.
 * Never throws: every leg catches its own failure into a fixed-code check.
 */
export async function diagnoseComms(deps: CommsDiagnoseDeps = {}): Promise<CommsDiagnoseResult> {
  const checks: CommsDiagnoseCheck[] = [];
  const add = (id: string, state: CommsDiagnoseState, reason: string, nextStep = 'phm comms diagnose --json'): void => {
    checks.push({ id, state, reason, nextStep });
  };
  let transport: 'telegram' | 'imessage' | 'unsupported' = 'unsupported';
  let enabled: boolean | null = null, configured: boolean | null = null;
  let credential: { present: boolean; source: 'config' | 'environment' | 'missing' } | null = null;
  try {
    const cfg = (deps.cfg ?? loadConfigReadOnlyStrict)();
    transport = cfg.comms?.channel === 'telegram' ? 'telegram'
      : cfg.comms?.channel === undefined || cfg.comms.channel === 'imessage' ? 'imessage' : 'unsupported';
    enabled = cfg.comms?.enabled === true;
    configured = transport === 'telegram' ? telegramEnabled({ ...cfg, comms: { ...cfg.comms!, enabled: true } })
      : transport === 'imessage' ? Boolean(cfg.comms?.imessageHandle) : false;
    add('transport', enabled && configured ? 'ok' : 'blocked',
      !enabled ? 'transport-disabled' : configured ? 'transport-configured-not-delivery-proof' : 'transport-incomplete');
    if (transport === 'telegram') {
      const health = readTelegramHealth(cfg);
      credential = { present: health.tokenPresent, source: !health.tokenPresent ? 'missing'
        : typeof cfg.comms?.telegram?.botToken === 'string' ? 'config' : 'environment' };
      add('credential', health.tokenPresent ? 'ok' : 'blocked', health.tokenPresent ? 'credential-present' : 'credential-missing');
      add('telegram-poller', !configured ? 'blocked' : health.error ? 'blocked' : health.pollerAlive ? 'ok' : 'blocked',
        !configured ? 'telegram-incomplete' : health.error ? 'telegram-health-error'
          : health.pollerAlive ? 'recent-poll-heartbeat-not-delivery-proof' : 'poller-stale-or-never-polled', 'phm comms health --json');
    } else {
      add('credential', 'unsupported', 'transport-has-no-supported-credential-reader');
      add('poller', 'unsupported', 'transport-has-no-supported-health-reader');
      // commsEnabled includes the platform guard; it is not a send operation.
      if (transport === 'imessage' && !commsEnabled(cfg)) add('imessage-runtime', 'unavailable', 'imessage-runtime-not-ready');
    }
  } catch {
    add('configuration', 'unavailable', 'configuration-unreadable');
  }
  // The honest request-store read: an unreadable store reports unknown
  // counts — never the fabricated zeros listRequests' silent degrade gives —
  // the same degrade-to-unavailable rule the bus and receiver legs apply.
  const requestRead = readCommsRequests();
  const pending = requestRead.status === 'unavailable' ? null
    : requestRead.requests.filter(row => row?.status === 'pending').length;
  const outstanding = requestRead.status === 'unavailable' ? null
    : requestRead.requests.filter(row => row?.status === 'sent' && row?.type !== 'report').length;
  add('requests', requestRead.status === 'unavailable' ? 'unavailable'
    : (pending ?? 0) > 0 || (outstanding ?? 0) > 0 ? 'blocked' : 'ok',
    requestRead.status === 'unavailable' ? 'requests-store-unavailable'
    : (pending ?? 0) > 0 ? 'pending-requests-observed'
    : (outstanding ?? 0) > 0 ? 'awaiting-reply-observed' : 'no-requests-observed-reader-may-degrade');
  const bus = inspectBusInbox();
  add('local-bus', bus.source === 'available' ? 'ok' : 'unavailable', `bus-source-${bus.source}`, 'phm comms bus status');
  const inbox = await readInboxEntries();
  add('local-receiver', inbox.sourceState === 'healthy' ? 'ok' : 'unavailable',
    `receiver-inbox-source-${inbox.sourceState}`, 'phm comms inbox read --json');
  // Email leg (RQ-PHX-EMAILDIAGNOSE04SQU1): saved email-drop config + reply
  // outbox, projected as the same fixed-code checks. counts/config are local
  // evidence — not Gmail triage coverage or proof of delivery.
  let email: Omit<EmailDiagnosis, 'checks'>;
  try {
    const { checks: emailChecks, ...evidence } =
      await (deps.diagnoseEmail ?? diagnoseEmailDrop)(deps.runsDir ?? join(homedir(), '.ashlr-runs'));
    email = evidence;
    for (const check of emailChecks) checks.push(check);
  } catch {
    // A collector failure must never take down the rest of the report.
    email = {
      config: 'invalid', polling: 'unknown', sendReplies: 'unknown',
      outbox: 'not-established', counts: null, replies: 'not-configured',
      coverage: 'local-evidence-only-not-gmail-triage-or-proof-of-delivery',
    };
    add('email-config', 'unavailable', 'email-evidence-unreadable');
  }
  // Owner-thread leg: the canonical owner<->leader record's own health —
  // an unreadable thread, halted or paused adapters, owner messages still
  // awaiting a reply, replies with unconfirmed fanout destinations, bus
  // mirrors still owed and PLAN-LOG reply sends the owner-reply ledger
  // still records 'pending'. The status read never throws on a damaged
  // thread — it reports null counts — and a throwing reader degrades this
  // leg to unavailable like every other evidence source; unknown stays
  // unknown.
  let ownerThread: OwnerCommsStatus | null = null;
  try {
    ownerThread = (deps.ownerStatus ?? ((dir: string) => readOwnerCommsStatus({
      runsDir: dir,
      settings: loadOwnerThreadSettings(fixedOwnerConfigDir()),
    })))(deps.runsDir ?? fixedOwnerRunsDir());
  } catch { ownerThread = null; }
  if (ownerThread === null || ownerThread.messages === null) {
    add('owner-thread', 'unavailable', 'owner-thread-unreadable', 'phm comms status --json');
  } else if (ownerThread.kill) {
    add('owner-thread', 'blocked', 'kill-switch-halted', 'phm fleet resume');
  } else if (ownerThread.paused) {
    add('owner-thread', 'blocked', 'comms-paused', 'send "resume" as the owner or clear ~/.ashlr/comms/pause.json');
  } else if ((ownerThread.awaitingReply ?? 0) > 0) {
    add('owner-thread', 'blocked', 'owner-messages-awaiting-reply', 'phm comms thread --awaiting --json');
  } else if ((ownerThread.undeliveredReplies ?? 0) > 0) {
    add('owner-thread', 'blocked', 'owner-replies-undelivered', 'phm comms thread --undelivered --json');
  } else if ((ownerThread.pendingMirrors ?? 0) > 0) {
    add('owner-thread', 'blocked', 'owner-mirror-debt', 'phm comms thread --mirror-pending --json');
  } else if ((ownerThread.pendingPlanReplies ?? 0) > 0) {
    // A plan-reply send the ledger still records 'pending' answers
    // 'Previous send is unconfirmed; not sending twice.' on every later
    // pass — agent work to reconcile the unproven send, the same debt the
    // unified inbox's `owner-reply` source itemizes.
    add('owner-thread', 'blocked', 'owner-plan-reply-unconfirmed', 'phm owner reply --dry-run --json');
  } else {
    add('owner-thread', 'ok', 'owner-thread-clear');
  }
  // The teammate reply-gap leg rides the same owner-status read: a
  // teammate text unanswered past the shared late threshold is comms
  // debt the owner-thread checks cannot see — `phm comms status --json`
  // reports the per-teammate `replyGap` rows and the unified inbox lists
  // each proven-late teammate as a `teammate-reply-late` warn. Only a
  // proven 'late' row blocks; the synthetic 'unknown' row means the
  // bounded teammate-store read could not prove coverage, so the leg
  // reports unavailable rather than a fabricated all-clear, and a thrown
  // status read leaves the leg unreadable like every other evidence
  // source.
  const replyGaps = ownerThread?.replyGap;
  if (ownerThread === null) {
    add('teammate-reply-gap', 'unavailable', 'owner-comms-status-unreadable');
  } else if (replyGaps?.some(gap => gap.state === 'late' && gap.unansweredCount > 0)) {
    add('teammate-reply-gap', 'blocked', 'teammate-replies-late', 'phm fleet teammate-texts');
  } else if (replyGaps?.some(gap => gap.state === 'unknown')) {
    add('teammate-reply-gap', 'unavailable', 'teammate-reply-gap-unproven');
  } else {
    add('teammate-reply-gap', 'ok',
      (replyGaps ?? []).length === 0 ? 'no-teammate-texts-observed' : 'teammate-replies-current');
  }
  add('delivery', 'unsupported', 'local-evidence-cannot-verify-end-to-end-delivery');
  return {
    schemaVersion: 1, readOnly: true, transport, enabled, configured, credential,
    requests: {
      pending, outstanding, availability: 'not-established',
      ...(requestRead.windowed === true ? { windowed: true as const } : {}),
      ...(requestRead.skipped !== undefined ? { skipped: requestRead.skipped } : {}),
    },
    ownerThread: ownerThread === null ? null : {
      availability: ownerThread.messages === null ? 'unavailable' : 'ok',
      awaitingReply: ownerThread.awaitingReply,
      archivesCoverage: ownerThread.archivesCoverage,
      undeliveredReplies: ownerThread.undeliveredReplies,
      receiptsCoverage: ownerThread.receiptsCoverage,
      pendingMirrors: ownerThread.pendingMirrors,
      pendingPlanReplies: ownerThread.pendingPlanReplies,
      replyGapLate: ownerThread.replyGap.some(gap => gap.state === 'unknown') ? null
        : ownerThread.replyGap.filter(gap => gap.state === 'late' && gap.unansweredCount > 0).length,
      halted: ownerThread.kill || ownerThread.paused,
    },
    email, checks,
  };
}
