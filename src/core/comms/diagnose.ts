/**
 * RQ-PHX-EMAILDIAGNOSE04SQU1 — the comms diagnose projection behind
 * `phm comms diagnose --json`, `ashlr fleet comms-diagnose` and the
 * fleet MCP `fleet_comms_diagnose`/`ashlr_comms_diagnose` tools: one
 * read-only rollup answering "is comms healthy" from local
 * evidence alone.
 *
 * The projection joins the same per-leg reads the CLI always ran —
 * transport/credential/poller from the comms config, the iMessage
 * readiness leg (`buildDoctorReport`, the same read-only report `phm
 * imessage doctor` serves, gated on a configured iMessage handle), the
 * request ledger,
 * the local bus inbox, the local receiver inbox, the email-drop leg
 * (`diagnoseEmailDrop`), the owner-thread status, the teammate
 * reply-gap read, the Comms-role status (`commsStatus` — the agent that
 * triages `comms-agent/inbox.json` and sends owner-approved replies)
 * and the always-unsupported end-to-end delivery check — into one
 * fixed-code check list plus the structured evidence fields. Every leg
 * degrades independently:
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
import { buildDoctorReport, commsEnabled, type DoctorCheck } from '../integrations/imessage.js';
import { readCommsRequests } from './requests.js';
import { inspectBusInbox } from '../fleet/bus-inbox.js';
import { readInboxEntries } from '../fleet/mason-inbox.js';
import { diagnoseEmailDrop, type EmailDiagnosis } from './email-diagnosis.js';
import { readOwnerCommsStatus, type OwnerCommsStatus } from './owner-thread.js';
import { commsApprovals, commsStatus, type CommsStandingApprovals } from '../comms-agent/run.js';
import { commsRunsRoot } from '../comms-agent/store.js';
import type { OwnerThreadArchiveCoverage } from './owner-thread-archive.js';
import type { DeliveryReceiptCoverage } from '../leader/delivery-receipts.js';
import { fixedOwnerConfigDir, fixedOwnerRunsDir, loadOwnerThreadSettings } from './owner-channel.js';
import type { AshlrConfig } from '../types.js';

export type CommsDiagnoseState = 'ok' | 'blocked' | 'unavailable' | 'unsupported';
export interface CommsDiagnoseCheck { id: string; state: CommsDiagnoseState; reason: string; nextStep: string }

/** The `commsStatus` fields the diagnose leg keeps — the pending
 * inbox/draft depths, the KILL/pause halt flags the send gate answers
 * to, the standing-approvals trust verdict and the last completed
 * pass's journal read; ledger depths, adapter names, run summaries and
 * store paths stay with `phm comms-agent status` and `agents bus
 * status`. */
export type CommsAgentStatusRead = Pick<
  Awaited<ReturnType<typeof commsStatus>>,
  'inbox' | 'drafts' | 'kill' | 'paused' | 'standingApprovals' | 'lastRun'
>;

/** The Comms-role leg's projection of the `commsStatus` read — the
 * same store health `agents bus status`'s commsAgent section reports,
 * reduced to what the verdict needs. `inbox`/`drafts` are null when
 * their stores cannot be read, `lastRun.at` is null unless a pass
 * record was read, `standingApprovals` is null when the owner file
 * cannot be read at all and the whole field is null when the status
 * read itself fails — unknown stays unknown, never a fabricated zero.
 * `halted` mirrors the send gate's own `kill !== 'inactive' || paused`
 * verdict. */
export interface CommsDiagnoseAgentLeg {
  inbox: number | null;
  drafts: number | null;
  lastRun: { source: 'missing' | 'available' | 'unavailable'; at: string | null };
  standingApprovals: CommsStandingApprovals | null;
  halted: boolean;
}

/** The `buildDoctorReport` read `phm imessage doctor` serves — the
 * iMessage readiness leg's evidence source. */
export type IMessageDoctorRead = Awaited<ReturnType<typeof buildDoctorReport>>;

export interface CommsDiagnoseDeps {
  /** Email-drop runs root; default ~/.ashlr-runs (test seam). Also the
   * owner-thread root when `ownerStatus` is not injected — the thread's
   * `leader/` store lives under the same runs dir — and the Comms-role
   * store root when `commsAgentStatus` is not injected: `commsRunsRoot`
   * resolves $ASHLR_RUNS_DIR then ~/.ashlr-runs exactly as `phm
   * comms-agent status` does. */
  runsDir?: string;
  /** Comms config loader; default loadConfigReadOnlyStrict (test seam). */
  cfg?: () => AshlrConfig;
  /** Email evidence collector; default diagnoseEmailDrop (test seam). */
  diagnoseEmail?: (runsDir: string) => Promise<EmailDiagnosis>;
  /** Owner-thread status reader; default reads the fixed owner config/runs
   * dirs exactly as `phm comms status` does (test seam). */
  ownerStatus?: (runsDir: string) => OwnerCommsStatus;
  /** Comms-role status reader; default `commsStatus` over
   * `commsRunsRoot(runsDir)` — the same store root `phm comms-agent
   * status` resolves (test seam). */
  commsAgentStatus?: (runsDir: string) => Promise<CommsAgentStatusRead>;
  /** iMessage readiness reader; default `buildDoctorReport({ cfg })` —
   * the same read-only report `phm imessage doctor` serves, run only when
   * the resolved transport is iMessage and a handle is configured (test
   * seam). */
  imessageDoctor?: (cfg: AshlrConfig | null) => Promise<IMessageDoctorRead>;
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
    /** Pending requests whose consecutive send attempts keep failing —
     * the same `sendFailures` count `phm comms requests` prints per row
     * and the unified inbox's request items suffix, folded to one
     * ledger-wide count here. Only a `pending` row carries a live
     * failure count (`noteSendFailure` touches pending rows alone; an
     * answered/expired row's count is resolved history and a sent row's
     * send already landed), so the count reads pending rows only. Null
     * when the store is unreadable — unknown stays unknown, never a
     * fabricated zero. */
    sendFailing: number | null;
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
  /** The Comms-role leg's own counts — the same `commsStatus` read
   * `agents bus status`'s commsAgent section and `phm comms-agent
   * status` serve, projected to what the check verdict needs; null
   * when the status read itself fails, never a fabricated healthy
   * report. */
  commsAgent: CommsDiagnoseAgentLeg | null;
  checks: CommsDiagnoseCheck[];
}

const legCount = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

/**
 * Project one `commsStatus`-shaped read to the leg's evidence — every
 * field coerces independently exactly as the bus-status probe's
 * commsAgent section does, so the two surfaces can never disagree
 * about what the role's stores reported: a count that is not a safe
 * integer reads null (unknown), a verdict that is not its contract
 * shape reads null through the shared `commsApprovals` coercion, and a
 * `lastRun` whose source says 'available' but carries no readable `at`
 * degrades to 'unavailable' — a pass may have run, the answer is
 * unknown, never reported as never-ran. A non-object read reports null
 * — the whole leg unreadable.
 */
function projectCommsAgentLeg(read: unknown): CommsDiagnoseAgentLeg | null {
  if (read === null || typeof read !== 'object' || Array.isArray(read)) return null;
  const status = read as Record<string, unknown>;
  const lastRunRaw = status.lastRun;
  const lastRun = lastRunRaw !== null && typeof lastRunRaw === 'object' && !Array.isArray(lastRunRaw)
    ? lastRunRaw as Record<string, unknown> : null;
  const run = lastRun?.run;
  const at = run !== null && typeof run === 'object' && !Array.isArray(run)
    && typeof (run as Record<string, unknown>).at === 'string'
    ? (run as Record<string, unknown>).at as string : null;
  const source = lastRun?.source === 'missing' || lastRun?.source === 'available' || lastRun?.source === 'unavailable'
    ? lastRun.source : 'unavailable';
  return {
    inbox: legCount(status.inbox),
    drafts: legCount(status.drafts),
    lastRun: { source: source === 'available' && at === null ? 'unavailable' : source, at },
    standingApprovals: commsApprovals(status.standingApprovals),
    halted: status.kill !== 'inactive' || status.paused === true,
  };
}

/** The iMessage readiness leg's one next step — the same read-only
 * report `phm imessage doctor` prints, where the rollup keeps only the
 * fixed-code verdict and never the check prose. */
const IMESSAGE_DOCTOR_NEXT = 'phm imessage doctor --json';

/**
 * Per-doctor-check projection to the rollup's check ids and fixed-code
 * reasons. The doctor report's `detail`/`fixHint` prose — app names,
 * paths, allowlist counts — never crosses this boundary: only each
 * check's verdict state maps, so the rollup can name WHICH readiness
 * gate fails without carrying environment descriptions. `null` marks a
 * doctor check with no readiness verdict to project (`responsible_binary`
 * is info-only context). A doctor state outside the check's own
 * vocabulary reports `unavailable` under the check's fallback reason —
 * unknown stays unknown, never an invented pass or fail.
 */
const IMESSAGE_DOCTOR_CHECKS: Record<DoctorCheck['id'], {
  id: string;
  verdicts: Record<string, { state: CommsDiagnoseState; reason: string }>;
  fallback: string;
} | null> = {
  config_handle: {
    id: 'imessage-config',
    verdicts: {
      set: { state: 'ok', reason: 'imessage-handle-configured' },
      not_set: { state: 'blocked', reason: 'imessage-handle-not-set' },
      unavailable: { state: 'unavailable', reason: 'imessage-config-unreadable' },
    },
    fallback: 'imessage-config-unknown',
  },
  chat_db_readable: {
    id: 'imessage-chat-db',
    verdicts: {
      ok: { state: 'ok', reason: 'imessage-chat-db-readable' },
      blocked_full_disk_access: { state: 'blocked', reason: 'imessage-full-disk-access-required' },
      missing: { state: 'blocked', reason: 'imessage-chat-db-missing' },
    },
    fallback: 'imessage-chat-db-unknown',
  },
  sqlite3_present: {
    id: 'imessage-sqlite3',
    verdicts: {
      ok: { state: 'ok', reason: 'imessage-sqlite3-present' },
      missing: { state: 'blocked', reason: 'imessage-sqlite3-missing' },
    },
    fallback: 'imessage-sqlite3-unknown',
  },
  automation_messages: {
    id: 'imessage-automation',
    verdicts: {
      ok: { state: 'ok', reason: 'imessage-automation-authorized' },
      blocked: { state: 'blocked', reason: 'imessage-automation-denied' },
      error: { state: 'blocked', reason: 'imessage-automation-error' },
      // No send attempted yet: the Automation/Messages permission is
      // unproven, not failed — unavailable, never an all-clear.
      unknown: { state: 'unavailable', reason: 'imessage-automation-unproven' },
    },
    fallback: 'imessage-automation-unknown',
  },
  responsible_binary: null,
};

/** Project one doctor read's checks to the rollup's fixed-code list. */
function projectIMessageDoctorChecks(rows: readonly DoctorCheck[]): CommsDiagnoseCheck[] {
  const out: CommsDiagnoseCheck[] = [];
  for (const row of rows) {
    const spec = IMESSAGE_DOCTOR_CHECKS[row.id];
    if (spec == null) continue;
    const verdict = spec.verdicts[row.state] ?? { state: 'unavailable' as const, reason: spec.fallback };
    out.push({ id: spec.id, state: verdict.state, reason: verdict.reason, nextStep: IMESSAGE_DOCTOR_NEXT });
  }
  return out;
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
  let loadedCfg: AshlrConfig | null = null;
  try {
    const cfg = (deps.cfg ?? loadConfigReadOnlyStrict)();
    loadedCfg = cfg;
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
  // iMessage readiness leg: when the resolved transport is iMessage and a
  // handle is configured, the rollup joins the same read-only
  // `buildDoctorReport` `phm imessage doctor` serves — chat.db readability
  // (Full Disk Access), sqlite3 presence and the Automation/Messages
  // permission last-send evidence — projected to fixed-code checks, so an
  // agent asking "is comms healthy" no longer has to know to check a
  // second surface for the one transport whose credential/poller legs
  // stay unsupported. The gate is the configured handle, not the channel
  // default: transport resolves 'imessage' for an absent comms.channel
  // too, and an unconfigured install already reports transport-incomplete
  // — spending the doctor read's subprocess probes on it would prove
  // nothing new. A throwing or malformed read degrades the leg to one
  // unavailable check; a doctor state outside its own vocabulary reports
  // unavailable the same way — unknown stays unknown, never an all-clear.
  if (transport === 'imessage' && configured === true) {
    let doctorChecks: CommsDiagnoseCheck[] | null = null;
    try {
      const report = await (deps.imessageDoctor ?? ((c) => buildDoctorReport({ cfg: c })))(loadedCfg);
      doctorChecks = report !== null && typeof report === 'object' && Array.isArray(report.checks)
        ? projectIMessageDoctorChecks(report.checks) : null;
    } catch { doctorChecks = null; }
    if (doctorChecks === null) {
      add('imessage-doctor', 'unavailable', 'imessage-doctor-unreadable', IMESSAGE_DOCTOR_NEXT);
    } else {
      for (const check of doctorChecks) checks.push(check);
    }
  }
  // The honest request-store read: an unreadable store reports unknown
  // counts — never the fabricated zeros listRequests' silent degrade gives —
  // the same degrade-to-unavailable rule the bus and receiver legs apply.
  const requestRead = readCommsRequests();
  const pending = requestRead.status === 'unavailable' ? null
    : requestRead.requests.filter(row => row?.status === 'pending').length;
  const outstanding = requestRead.status === 'unavailable' ? null
    : requestRead.requests.filter(row => row?.status === 'sent' && row?.type !== 'report').length;
  // A pending row carrying sendFailures is a request whose sends the
  // transport keeps rejecting — each failure counts toward the
  // undelivered-expiry budget, so it is different comms debt than a
  // healthy pending row and the check names it apart. The count is a
  // safe-integer read of the store's own field: a malformed value is
  // not a failure count, and an unreadable store reports null.
  const sendFailing = requestRead.status === 'unavailable' ? null
    : requestRead.requests.filter(row => row?.status === 'pending' &&
        typeof row?.sendFailures === 'number' && Number.isSafeInteger(row.sendFailures) && row.sendFailures > 0).length;
  // A windowed tail read or dropped damaged rows leave every count above a
  // proven floor, never the whole queue — the same partial-coverage rule
  // commsRequestsPendingOutbound applies on the channels overview and the
  // windowed/skipped flags the result already carries. Observed debt still
  // blocks; only the all-clear degrades, because rows the read could not
  // see may still hold live pending requests.
  const requestPartial = requestRead.status === 'available' &&
    (requestRead.windowed === true || (requestRead.skipped ?? 0) > 0);
  add('requests', requestRead.status === 'unavailable' ? 'unavailable'
    : (pending ?? 0) > 0 || (outstanding ?? 0) > 0 ? 'blocked'
    : requestPartial ? 'unavailable' : 'ok',
    requestRead.status === 'unavailable' ? 'requests-store-unavailable'
    : (pending ?? 0) > 0 ? ((sendFailing ?? 0) > 0 ? 'pending-requests-send-failing' : 'pending-requests-observed')
    : (outstanding ?? 0) > 0 ? 'awaiting-reply-observed'
    : requestPartial ? 'requests-store-partial-coverage' : 'no-requests-observed-reader-may-degrade',
    requestPartial && (pending ?? 0) === 0 && (outstanding ?? 0) === 0
      ? 'phm comms requests --json' : undefined);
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
  // Comms-role leg: the agent that triages comms-agent/inbox.json and
  // sends owner-approved replies is the one comms surface no diagnose
  // check covered — `agents bus status` probes the same `commsStatus`
  // read but the "is comms healthy" rollup never asked whether the
  // role's passes complete or its send gate trusts the owner file.
  // Pending mail with no completed pass ever journaled blocks as
  // never-ran; an unreadable run journal while mail waits reports
  // unavailable rather than guessing; and a standing-approvals verdict
  // the send gate cannot prove — unreadable, or present-but-untrusted
  // while replies still pend — degrades or blocks because executeSend
  // fails closed on it and pending replies would sit drafted forever.
  // The read resolves its store root through commsRunsRoot exactly as
  // `phm comms-agent status` does, and a throwing read degrades like
  // every other leg.
  let commsAgent: CommsDiagnoseAgentLeg | null = null;
  try {
    commsAgent = projectCommsAgentLeg(await (deps.commsAgentStatus ?? commsStatus)(
      commsRunsRoot(deps.runsDir)));
  } catch { commsAgent = null; }
  if (commsAgent === null) {
    add('comms-agent', 'unavailable', 'comms-agent-unreadable', 'phm comms-agent status --json');
  } else if (commsAgent.inbox === null) {
    add('comms-agent', 'unavailable', 'comms-agent-inbox-unreadable', 'phm comms-agent status --json');
  } else if (commsAgent.inbox > 0 && commsAgent.lastRun.source === 'missing') {
    add('comms-agent', 'blocked', 'comms-role-never-ran', 'phm comms-agent run --json');
  } else if (commsAgent.inbox > 0 && commsAgent.lastRun.source === 'unavailable') {
    add('comms-agent', 'unavailable', 'comms-role-run-unknown', 'phm comms-agent status --json');
  } else {
    const approvals = commsAgent.standingApprovals;
    const workPends = commsAgent.inbox > 0 || (commsAgent.drafts ?? 0) > 0;
    if (workPends && approvals === null) {
      add('comms-agent', 'unavailable', 'comms-agent-approvals-unreadable', 'phm comms-agent status --json');
    } else if (workPends && approvals !== null && !approvals.accepted) {
      add('comms-agent', 'blocked', 'comms-agent-approvals-untrusted', 'phm comms-agent status --json');
    } else {
      add('comms-agent', 'ok', commsAgent.inbox === 0 ? 'comms-agent-clear' : 'comms-agent-mail-pending');
    }
  }
  add('delivery', 'unsupported', 'local-evidence-cannot-verify-end-to-end-delivery');
  return {
    schemaVersion: 1, readOnly: true, transport, enabled, configured, credential,
    requests: {
      pending, outstanding, sendFailing, availability: 'not-established',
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
    email, commsAgent, checks,
  };
}

/**
 * The human-readable lines `phm comms diagnose` and `ashlr fleet
 * comms-diagnose` both print — one renderer in core so the two spellings
 * can never disagree on a check's verdict, count or coverage note. Every
 * line is fixed-code evidence: check ids, states, reasons and next steps
 * plus the request-store and email-outbox counts the result already
 * carries — never paths, handles, addresses, subjects, bodies, tokens or
 * exception text.
 */
export function commsDiagnoseLines(result: CommsDiagnoseResult): string[] {
  const lines = ['Channel diagnostics (local evidence only; delivery unverified)'];
  for (const check of result.checks) lines.push(`${check.id}: ${check.state} (${check.reason}); next: ${check.nextStep}`);
  if (result.requests.windowed === true) lines.push('requests-store: read covered the newest tail only — older records unobserved');
  if (result.requests.skipped !== undefined && result.requests.skipped > 0) lines.push(`requests-store: ${result.requests.skipped} damaged request record${result.requests.skipped === 1 ? '' : 's'} skipped — counts are a floor`);
  if (result.requests.sendFailing !== null && result.requests.sendFailing > 0) lines.push(`requests-store: ${result.requests.sendFailing} pending request${result.requests.sendFailing === 1 ? '' : 's'} recording failed sends — each rejection counts toward the undelivered-expiry budget`);
  if (result.email.counts) lines.push(`email-outbox-counts: queued=${result.email.counts.queued} drafted=${result.email.counts.drafted} sent=${result.email.counts.sent} stuck=${result.email.counts.stuck} (local evidence only)`);
  lines.push('email: config and counts are local evidence only; not Gmail triage coverage or proof of delivery');
  return lines;
}
