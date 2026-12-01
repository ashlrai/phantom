/** Read-only local evidence. Explicit projections prevent identities/config/errors escaping. */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { loadConfigReadOnlyStrict } from '../core/config.js';
import { readTelegramHealth, telegramEnabled } from '../core/integrations/telegram.js';
import { commsEnabled } from '../core/integrations/imessage.js';
import { readCommsRequests } from '../core/comms/requests.js';
import { inspectBusInbox } from '../core/fleet/bus-inbox.js';
import { readInboxEntries } from '../core/fleet/mason-inbox.js';
import { diagnoseEmailDrop, type EmailDiagnosis } from '../core/comms/email-diagnosis.js';
import { readOwnerCommsStatus, type OwnerCommsStatus } from '../core/comms/owner-thread.js';
import { fixedOwnerConfigDir, fixedOwnerRunsDir, loadOwnerThreadSettings } from '../core/comms/owner-channel.js';

type State = 'ok' | 'blocked' | 'unavailable' | 'unsupported';
interface Check { id: string; state: State; reason: string; nextStep: string }

export interface CommsDiagnoseDeps {
  /** Email-drop runs root; default ~/.ashlr-runs (test seam). Also the
   * owner-thread root when `ownerStatus` is not injected — the thread's
   * `leader/` store lives under the same runs dir. */
  runsDir?: string;
  /** Email evidence collector; default diagnoseEmailDrop (test seam). */
  diagnoseEmail?: (runsDir: string) => Promise<EmailDiagnosis>;
  /** Owner-thread status reader; default reads the fixed owner config/runs
   * dirs exactly as `phm comms status` does (test seam). */
  ownerStatus?: (runsDir: string) => OwnerCommsStatus;
}

export async function cmdCommsDiagnose(json: boolean, deps: CommsDiagnoseDeps = {}): Promise<number> {
  const checks: Check[] = [];
  const add = (id: string, state: State, reason: string, nextStep = 'phm comms diagnose --json'): void => {
    checks.push({ id, state, reason, nextStep });
  };
  let transport: 'telegram' | 'imessage' | 'unsupported' = 'unsupported';
  let enabled: boolean | null = null, configured: boolean | null = null;
  let credential: { present: boolean; source: 'config' | 'environment' | 'missing' } | null = null;
  try {
    const cfg = loadConfigReadOnlyStrict();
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
  // awaiting a reply, replies with unconfirmed fanout destinations and bus
  // mirrors still owed. The status read never throws on a damaged thread —
  // it reports null counts — and a throwing reader degrades this leg to
  // unavailable like every other evidence source; unknown stays unknown.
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
    add('owner-thread', 'blocked', 'owner-mirror-debt', 'phm comms status --json');
  } else {
    add('owner-thread', 'ok', 'owner-thread-clear');
  }
  add('delivery', 'unsupported', 'local-evidence-cannot-verify-end-to-end-delivery');
  const result = { schemaVersion: 1, readOnly: true, transport, enabled, configured, credential,
    requests: { pending, outstanding, availability: 'not-established',
      // `windowed` marks a tail-windowed store read and `skipped` counts
      // damaged rows the parse dropped: either way the counts above cover
      // only part of the queue — a proven floor, never the whole queue.
      // Absent on a complete read; the store being unreadable already
      // reports through `availability`/the check row, so both stay absent.
      ...(requestRead.windowed === true ? { windowed: true } : {}),
      ...(requestRead.skipped !== undefined ? { skipped: requestRead.skipped } : {}) },
    // The owner-thread leg's own counts, projected with the same
    // unknown-stays-unknown rule the check row applies: null counts mean the
    // thread could not be read, never a fabricated zero.
    ownerThread: ownerThread === null ? null : {
      availability: ownerThread.messages === null ? 'unavailable' : 'ok',
      awaitingReply: ownerThread.awaitingReply,
      undeliveredReplies: ownerThread.undeliveredReplies,
      pendingMirrors: ownerThread.pendingMirrors,
      halted: ownerThread.kill || ownerThread.paused,
    },
    email, checks };
  if (json) console.log(JSON.stringify(result));
  else {
    console.log('Channel diagnostics (local evidence only; delivery unverified)');
    for (const check of checks) console.log(`${check.id}: ${check.state} (${check.reason}); next: ${check.nextStep}`);
    if (requestRead.windowed === true) console.log('requests-store: read covered the newest tail only — older records unobserved');
    if (requestRead.skipped !== undefined && requestRead.skipped > 0) console.log(`requests-store: ${requestRead.skipped} damaged request record${requestRead.skipped === 1 ? '' : 's'} skipped — counts are a floor`);
    if (email.counts) console.log(`email-outbox-counts: queued=${email.counts.queued} drafted=${email.counts.drafted} sent=${email.counts.sent} stuck=${email.counts.stuck} (local evidence only)`);
    console.log('email: config and counts are local evidence only; not Gmail triage coverage or proof of delivery');
  }
  return checks.some(check => check.state === 'blocked' || check.state === 'unavailable') ? 1 : 0;
}
