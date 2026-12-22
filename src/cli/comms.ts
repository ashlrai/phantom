/**
 * M137/M147: `ashlr comms` — bidirectional channel CLI.
 *
 * Supports two transports selected by cfg.comms.channel:
 *   'imessage'  (default) — macOS iMessage via osascript + chat.db
 *   'telegram'            — Telegram Bot API (replaces broken iMessage-to-self)
 *
 * Subcommands:
 *   status                           Config + pending/outstanding + watermark.
 *   send-test                        Post + send a test 'report' to verify the channel.
 *   cycle                            Run one runCommsCycle (send pending + poll replies).
 *   ask "<text>" -o "a" -o "b"       Post a test question with numbered options.
 *   digest [--force]                 Change-driven digest (silent when nothing changed).
 *   ask-vision                       Leader tick + deliver the Leader thread (latest memo).
 *   ask-merges                       Post ship proposals for approval + run cycle.
 *   setup-telegram                   Print Telegram setup steps + discover chat id.
 *   telegram-brand [--apply --expected-bot-id <id>] [--json]
 *                                    Preview/update this bot's Phantom display profile.
 *
 * Exit codes: 0 success, 1 error, 2 bad usage.
 */

import { commsHealthLines } from '../core/comms/health-mcp.js';
import { readEnvironmentCredential } from '../core/integrations/secrets.js';
import { loadConfig, loadConfigReadOnly } from '../core/config.js';
import { commsEnabled } from '../core/integrations/imessage.js';
import { readTelegramHealth, telegramEnabled } from '../core/integrations/telegram.js';
import { listRequests, postRequest, readCommsQueue } from '../core/comms/requests.js';
import { runCommsCycle } from '../core/comms/dispatch.js';
import { registerCommsHandlers } from '../core/comms/handlers.js';
import { runChangeDigest, readDigestState, type ChangeDigestResult } from '../core/comms/change-digest.js';
import { type CommsMigrationSummary } from '../core/comms/migrations.js';
import { existsSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { ashlrHome } from '../core/cloud/store.js';
import { normalizeEmailDropAddress, readEmailDropConfig, writeEmailDropConfig } from '../core/comms/email-drop-config.js';
import { rejectUnknownOptions, type AllowedOptions } from './args.js';
import { cliErrorMessage, reportCliError } from './errors.js';
import { didYouMean } from './completions.js';
import { setTimeout as delay } from 'node:timers/promises';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function statePath(): string {
  return join(homedir(), '.ashlr', 'comms', 'state.json');
}

function loadWatermark(): number {
  try {
    if (!existsSync(statePath())) return 0;
    const raw = readFileSync(statePath(), 'utf8');
    const parsed = JSON.parse(raw) as { watermarkMs?: number };
    return typeof parsed.watermarkMs === 'number' ? parsed.watermarkMs : 0;
  } catch {
    return 0;
  }
}

// ---------------------------------------------------------------------------
// M177: per-run cadence tracking (atomic, never-throws)
// ---------------------------------------------------------------------------

function cadencePath(name: 'last-digest' | 'last-askvision'): string {
  return join(homedir(), '.ashlr', 'comms', `${name}.json`);
}

function readLastSent(name: 'last-digest' | 'last-askvision'): number {
  try {
    const p = cadencePath(name);
    if (!existsSync(p)) return 0;
    const raw = readFileSync(p, 'utf8');
    const parsed = JSON.parse(raw) as { sentAt?: number };
    return typeof parsed.sentAt === 'number' ? parsed.sentAt : 0;
  } catch {
    return 0;
  }
}

function writeLastSent(name: 'last-digest' | 'last-askvision', nowMs: number): void {
  try {
    const p = cadencePath(name);
    mkdirSync(join(homedir(), '.ashlr', 'comms'), { recursive: true });
    writeFileSync(p, JSON.stringify({ sentAt: nowMs }), 'utf8');
  } catch {
    // never-throws — a write failure must not break the poll cycle
  }
}

function isDue(name: 'last-digest' | 'last-askvision', intervalHours: number): boolean {
  const lastMs = readLastSent(name);
  if (lastMs === 0) return true;
  return Date.now() - lastMs >= intervalHours * 60 * 60 * 1000;
}

// ---------------------------------------------------------------------------
// 3.14: change-driven digest + Leader memo delivery — callable helpers (no
//       enabled guard, no top-level try/catch — callers handle that)
// ---------------------------------------------------------------------------

/**
 * Queue the change-driven digest (comms/change-digest.ts): a message only
 * when something changed since the last one — merges, PRs, reverts, seats,
 * cloud tasks, a new Leader memo — and at most one honest idle line per idle
 * stretch. Silent otherwise. Returns what happened, for the log.
 */
async function sendDigest(opts: { nowMs?: number } = {}): Promise<ChangeDigestResult> {
  return runChangeDigest(opts);
}

/**
 * Where the newest Leader memo is on its way to Mason's phone:
 * - `queued`        — in the Leader thread, pending for Telegram (the cycle drains it);
 * - `delivered`     — already sent;
 * - `failed`        — Telegram delivery gave up after its retries;
 * - `not-in-thread` — the memo exists but the thread did not post it (older
 *                     than 7 days, or skipped by the first-sync backlog limit);
 * - `no-memo`       — there is no successful Leader memo yet.
 */
export type LeaderBriefingOutcome = 'queued' | 'delivered' | 'failed' | 'not-in-thread' | 'no-memo';

export interface LeaderBriefingStatus {
  outcome: LeaderBriefingOutcome;
  memoId: string | null;
  deliveredAt: string | null;
}

/** Where memo `memoId`'s summary message stands in the Leader thread (syncs recent memos first). */
async function leaderMemoDelivery(memoId: string): Promise<LeaderBriefingStatus> {
  const thread = await import('../core/vision/leader-thread.js');
  thread.syncLeaderMemosToThread();
  const msg = thread
    .listThread({ limit: 200 })
    .filter((m) => m.kind === 'memo' && m.memoId === memoId)
    .pop();
  const state = msg?.delivery?.telegram;
  if (state === 'sent') return { outcome: 'delivered', memoId, deliveredAt: msg?.delivery?.sentAt ?? null };
  if (state === 'pending') return { outcome: 'queued', memoId, deliveredAt: null };
  if (state === 'failed') return { outcome: 'failed', memoId, deliveredAt: null };
  return { outcome: 'not-in-thread', memoId, deliveredAt: null };
}

/**
 * The daily "vision question" is the Leader's. It runs the SAME path as
 * `ashlr leader tick` — due class-B actions apply, due moves are graded, and a
 * Leader run starts only when one is due (06:30 cadence / merge, revert,
 * seat-reset, insight triggers; at most 3 a day; skipped when the evidence has
 * not changed; routed seat, no cloud fallback, dry run without a grant). The
 * legacy Strategist path is never reached from comms.
 *
 * 3.14: the memo is NOT posted as a comms request any more (the old
 * "Keep it / Veto this memo / Show full memo" question is retired). The
 * Leader thread owns memo delivery: syncLeaderMemosToThread() queues the memo
 * summary plus one message per question for Telegram, and the comms cycle
 * drains pendingOutbound('telegram') with [Approve] [Veto] [Details] buttons.
 * This reports where the newest memo stands.
 */
export async function sendLeaderBriefing(cfg: Awaited<ReturnType<typeof loadConfig>>): Promise<LeaderBriefingStatus> {
  const leader = await import('../core/vision/leader.js');
  const deps = await leader.loadDefaultLeaderRunDeps(cfg);
  await leader.leaderTick(deps, { awaitRun: true });
  const memo = leader.buildLeaderState(Date.now()).latest;
  if (!memo || memo.status !== 'ok') return { outcome: 'no-memo', memoId: null, deliveredAt: null };
  return leaderMemoDelivery(memo.id);
}

function logMigration(summary: CommsMigrationSummary | undefined): void {
  if (!summary) return;
  console.log(`comms migration ${summary.id}:`);
  for (const line of summary.log) console.log(`  ${line}`);
}

function parseArgs(args: string[]): { sub: string; text: string; options: string[] } {
  const sub = args[0] ?? 'status';
  let text = '';
  const options: string[] = [];
  let i = 1;
  while (i < args.length) {
    const a = args[i]!;
    if ((a === '-o' || a === '--option') && i + 1 < args.length) {
      options.push(args[i + 1]!);
      i += 2;
    } else if (!text && !a.startsWith('-')) {
      text = a;
      i++;
    } else {
      i++;
    }
  }
  return { sub, text, options };
}

// ---------------------------------------------------------------------------
// Subcommand implementations
// ---------------------------------------------------------------------------

/**
 * Shared refusal for every verb that needs a ready channel. A phone-number
 * handle would be coerced to a number by `config set`, so the example uses an
 * Apple ID address.
 */
export const COMMS_DISABLED_MESSAGE = 'comms disabled: no Telegram or iMessage channel is set up, so there is nowhere to send. '
  + 'For Telegram run `phm comms setup-telegram`; for iMessage run `phm config set comms.enabled true` and '
  + '`phm config set comms.imessageHandle you@icloud.com`. Then check with `phm comms status`.';

/** True when any configured channel is ready (iMessage or Telegram). */
function channelEnabled(cfg: Parameters<typeof commsEnabled>[0]): boolean {
  return commsEnabled(cfg) || telegramEnabled(cfg);
}

async function cmdStatus(): Promise<number> {
  const cfg = await loadConfig();
  const channel = cfg.comms?.channel ?? 'imessage';
  const isTelegram = telegramEnabled(cfg);
  const isIMessage = commsEnabled(cfg);
  const enabled = isTelegram || isIMessage;

  console.log('comms channel:');
  console.log(`  transport: ${channel}`);
  console.log(`  enabled:   ${enabled}`);

  if (channel === 'telegram' || isTelegram) {
    console.log(`  chat_id:   ${cfg.comms?.telegram?.chatId ?? '(unset)'}`);
    console.log(`  bot_token: ${cfg.comms?.telegram?.botToken ? '(set)' : readEnvironmentCredential('TELEGRAM_BOT_TOKEN') ? '(set via env)' : '(unset)'}`);
  } else {
    console.log(`  handle:    ${cfg.comms?.imessageHandle ?? '(unset)'}`);
    console.log(`  service:   ${cfg.comms?.service ?? 'iMessage'}`);
  }
  console.log(`  platform:  ${process.platform}`);
  console.log('');

  if (!enabled) {
    if (channel === 'telegram') {
      console.log('Telegram channel not configured. Run `phm comms setup-telegram` for setup steps.');
    } else {
      console.log('Channel disabled. Set cfg.comms.enabled=true and cfg.comms.imessageHandle in ~/.ashlr/config.json.');
      console.log('');
      console.log('macOS permissions needed:');
      console.log('  • System Settings → Privacy & Security → Automation → Terminal → Messages (to send)');
      console.log('  • System Settings → Privacy & Security → Full Disk Access → Terminal (to read chat.db)');
    }
    return 0;
  }

  // The honest queue read: an unreadable request store reports unknown
  // counts, never the fabricated zeros listRequests' silent degrade gives.
  const queue = readCommsQueue();
  const watermarkMs = loadWatermark();

  console.log(`pending requests:     ${queue.pending === null ? 'unknown' : queue.pending}`);
  console.log(`outstanding (sent):   ${queue.sent === null ? 'unknown' : queue.sent}`);
  if (queue.outstanding) {
    console.log(`  awaiting reply: [${queue.outstanding.id.slice(0, 8)}] "${queue.outstanding.text.slice(0, 60)}"`);
  } else if (queue.status === 'unavailable') {
    console.log('  awaiting reply:     unknown');
  }
  if (queue.windowed === true) {
    console.log('  coverage:          newest store tail only — older request records unobserved');
  }
  if ((queue.skipped ?? 0) > 0) {
    console.log(`  coverage:          ${queue.skipped} damaged request record${queue.skipped === 1 ? '' : 's'} skipped — counts are a floor`);
  }

  if (!isTelegram) {
    console.log(`watermark:            ${watermarkMs > 0 ? new Date(watermarkMs).toISOString() : '(none)'}`);
    console.log('');
    console.log('macOS permissions needed:');
    console.log('  • Automation → Messages  (send via osascript)');
    console.log('  • Full Disk Access        (read ~/Library/Messages/chat.db)');
  }

  return 0;
}

async function cmdSendTest(): Promise<number> {
  const cfg = await loadConfig();
  const isTelegram = telegramEnabled(cfg);

  if (!channelEnabled(cfg)) {
    console.error(COMMS_DISABLED_MESSAGE);
    return 1;
  }

  const channel = isTelegram ? 'Telegram' : 'iMessage';
  const id = postRequest({
    kind: 'test',
    type: 'report',
    text: `[Phantom test] ${channel} channel OK — ${new Date().toISOString()}`,
    options: [],
    meta: { source: 'send-test' },
  });

  console.log(`posted test report: ${id}`);
  const result = await runCommsCycle(cfg);
  logMigration(result.migration);
  console.log(`cycle: sent=${result.sent} resolved=${result.resolved}`);

  if (result.sent > 0) {
    console.log(`Test message sent via ${channel}.`);
    return 0;
  } else {
    console.error(`Send failed: the ${channel} channel did not accept the test message (it may be unconfigured or disabled). Fix: run \`phm comms status\` to see what is missing, then \`phm comms diagnose\`.`);
    return 1;
  }
}

async function cmdCycle(): Promise<number> {
  // Email remains available even when another transport is misconfigured.
  await cmdEmailCycle();
  const cfg = await loadConfig();
  if (cfg.comms?.channel === 'telegram' && cfg.comms.enabled && !telegramEnabled(cfg)) {
    console.error(readTelegramHealth(cfg).tokenPresent
      ? 'Telegram configuration incomplete: check the configured chat id.'
      : 'Telegram bot token missing. Run comms cycle through Phantom Secrets: phantom exec -- <ashlr command>.');
    return 1;
  }

  const priorTick = readTelegramHealth(cfg).leaderTick;
  if (priorTick === 'failed' || priorTick === 'spawn-failed') console.error('cycle: previous Leader tick failed; inspect Leader health and model availability.');

  // M177: throttled cadence — drive digest + ask-vision from the working poller.
  if (channelEnabled(cfg)) {
    const digestIntervalHours = cfg.comms?.digestIntervalHours ?? 6;
    const askVisionIntervalHours = cfg.comms?.askVisionIntervalHours ?? 24;

    // 3.15: with the Leader line on, the morning brief / evening recap carry
    // what shipped — the 6-hourly digest would repeat it, so it stays silent.
    const { leaderLineEnabled } = await import('../core/comms/leader-line.js');
    if (!leaderLineEnabled(cfg) && isDue('last-digest', digestIntervalHours)) {
      try {
        const digest = await sendDigest();
        // Evaluated once per interval whether or not it spoke.
        writeLastSent('last-digest', Date.now());
        console.log(digest.posted ? `cycle: digest queued (${digest.reason})` : `cycle: digest silent (${digest.reason})`);
      } catch {
        // never-throws — digest failure must not break the poll cycle
      }
    }

    if (isDue('last-askvision', askVisionIntervalHours)) {
      try {
        const { outcome, memoId } = await sendLeaderBriefing(cfg);
        // Checked once per interval whatever the outcome: a missing memo is
        // not retried every poll (the daemon's own tick runs the Leader).
        writeLastSent('last-askvision', Date.now());
        console.log(`cycle: leader memo ${memoId ?? '(none)'}: ${outcome}`);
      } catch {
        // never-throws — ask-vision failure must not break the poll cycle
      }
    }
  }

  // 3.14: Leader retries and working-hours check-ins without the daemon — a
  // detached `ashlr leader tick --wait` when a time-based run is due (cheap
  // state-file check; at most every 10 min; never throws).
  const wake = await (await import('./leader.js')).wakeLeaderIfDue(cfg);
  if (wake.started) console.log(`cycle: leader tick started (${wake.why})`);

  // Register M138 resolution handlers before the cycle polls/resolves.
  registerCommsHandlers(cfg);
  const result = await runCommsCycle(cfg);
  logMigration(result.migration);
  console.log(`cycle complete: sent=${result.sent} resolved=${result.resolved}`);
  return 0;
}

/** Shared configured email pass, also used by the scheduled comms cycle. */
async function cmdEmailCycle(): Promise<number> {
  try {
    const runsDir = join(homedir(), '.ashlr-runs');
    const email = await readEmailDropConfig(runsDir);
    if (email.state === 'invalid') {
      console.error(`cycle: email-drop config invalid at ${email.path}`);
      return 1;
    }
    else if (email.state === 'ok' && email.config && email.config.enabled !== false) {
      const { runEmailDropOnce } = await import('../core/comms/email-drop-bridge.js');
      const { inboxDir, outboxDir, processedDir, from } = email.config;
      const outDir = outboxDir ?? join(inboxDir, '..', 'outbox');
      const counts = await runEmailDropOnce({
        inboxDir, outboxDir: outDir,
        processedDir: processedDir ?? join(inboxDir, '..', 'processed'),
        allowedSenders: new Set(from), runsDir, busRoot: join(ashlrHome(), 'fleet'),
      });
      if (counts.unsafeFolder) console.error(`cycle: email-drop refused, the ${counts.unsafeFolder} folder is writable by other users; run chmod o-w on it`);
      console.log(`cycle: email-drop accepted=${counts.accepted} duplicate=${counts.duplicate} refused=${counts.refused} failed=${counts.failed}`);
      // RQ-PHX-EMAILOUTBOXSEND02: opt-in reply send. Off by default — a config
      // with no sendReplies field behaves exactly as before. A failed send
      // never fails the cycle; the counts line carries the outcome.
      if (email.config.sendReplies === true) {
        try {
          const { macMailTransport, sendEmailOutbox } = await import('../core/comms/email-outbox.js');
          const outbox = await sendEmailOutbox({ dir: outDir, allowedRecipients: new Set(from), transport: macMailTransport(), draftsRunsDir: runsDir });
          console.log(`cycle: email-outbox queued=${outbox.queued} sent=${outbox.sent} refused=${outbox.refused} failed=${outbox.failed} stuck=${outbox.stuck}${outbox.drafted ? ` drafted=${outbox.drafted}` : ''}`);
        } catch {
          console.error('cycle: email-outbox send failed');
        }
      }
      return counts.unsafeFolder || counts.failed > 0 ? 1 : 0;
    }
  } catch {
    console.error('cycle: email-drop failed');
    return 1;
  }
  return 0;
}

async function cmdSetupEmail(): Promise<number> {
  const runsDir = join(homedir(), '.ashlr-runs');
  const saved = await readEmailDropConfig(runsDir);
  if (saved.state === 'invalid') {
    console.error(`email-drop config invalid at ${saved.path}`);
    return 1;
  }
  const inbox = saved.config?.inboxDir ?? join(runsDir, 'email-drop', 'inbox');
  console.log('Phantom email drop setup');
  console.log(`Config: ${saved.path}`);
  console.log(`Inbound: ${inbox}`);
  console.log(`Outbound: ${saved.config?.outboxDir ?? join(inbox, '..', 'outbox')}`);
  console.log(`Processed (including refused senders): ${saved.config?.processedDir ?? join(inbox, '..', 'processed')}`);
  console.log('1. Create private drop directories (mode 0700). Use only the owner’s independently verified addresses for --from.');
  console.log(`2. Save configuration: phm comms email-drop ${JSON.stringify(inbox)} --from <verified-address> --save-config`);
  console.log('   A saved config enables polling; set "enabled": false in that file to pause it.');
  console.log('3. Mail.app → Settings → Rules → Add Rule: match From to a verified address; Run AppleScript.');
  console.log('   The rule script must save each message’s raw source as a unique *.eml in Inbound.');
  console.log('   Alternatively, have a trusted local forwarder write raw RFC 822 to a temporary file there, then rename to *.eml atomically.');
  console.log('   Preserve Message-ID and original From. Only trust Authentication-Results written by your receiving mail server; strip sender-supplied copies.');
  console.log('4. Existing operator pairing and exact-domain DKIM checks remain required. Pair through the established operator-secret flow before sending orders.');
  console.log('5. Run phm comms email-cycle to test; the existing phm comms cycle schedule polls the same config.');
  console.log('6. A local forwarder can send Outbound/*.reply.eml once, then archive sent files. For Mail.app delivery, opt in with --send-replies --save-config.');
  console.log('   Replies preserve In-Reply-To. Unknown senders are archived without an inbox entry or reply.');
  return 0;
}

// ---------------------------------------------------------------------------
// M138: digest — build oversight snapshot → send SMS-sized summary
// ---------------------------------------------------------------------------

async function cmdDigest(force: boolean): Promise<number> {
  const cfg = await loadConfig();

  if (!channelEnabled(cfg)) {
    console.error(COMMS_DISABLED_MESSAGE);
    return 1;
  }

  try {
    const digest = await sendDigest();
    let requestId = digest.requestId;
    if (!digest.posted) {
      if (!force) {
        const last = readDigestState()?.lastSentAt;
        console.log(`Nothing changed since the last digest${last ? ` (${last})` : ''} — nothing sent. Use --force to send the current state anyway.`);
        return 0;
      }
      const { buildStatusText } = await import('../core/comms/telegram-channel.js');
      requestId = postRequest({
        kind: 'fleet-digest',
        type: 'report',
        text: `No fleet changes since the last digest.\n${await buildStatusText(Date.now(), cfg.comms?.timeZone)}`,
        options: [],
        meta: { source: 'digest', reason: 'forced' },
      });
    }
    console.log(`queued digest: ${requestId ?? '(unknown)'} (${digest.posted ? digest.reason : 'forced'})`);
    registerCommsHandlers(cfg);
    const result = await runCommsCycle(cfg);
    logMigration(result.migration);
    console.log(`cycle: sent=${result.sent} resolved=${result.resolved}`);

    const delivered = requestId ? listRequests({ status: 'answered' }).some((r) => r.id === requestId) : false;
    if (delivered) {
      console.log('Digest sent.');
      return 0;
    }
    console.error('Digest queued but not sent yet — check the channel configuration (it retries on the next cycle).');
    return 1;
  } catch (err) {
    reportCliError(
      `Could not send the digest (${cliErrorMessage(err)}). ` +
      'Check the channel configuration with `phm comms diagnose`, then retry (`phm --debug comms digest` for a stack trace).',
      err,
    );
    return 1;
  }
}

// ---------------------------------------------------------------------------
// ask-vision — a Leader tick, then post the latest Leader memo (V3.10)
// ---------------------------------------------------------------------------

async function cmdAskVision(): Promise<number> {
  const cfg = await loadConfig();

  if (!channelEnabled(cfg)) {
    console.error(COMMS_DISABLED_MESSAGE);
    return 1;
  }

  try {
    console.log('Running a Leader tick (a due run on a local model can take several minutes)…');
    const before = await sendLeaderBriefing(cfg);
    const { memoId } = before;
    if (before.outcome === 'no-memo' || !memoId) {
      console.error('No Leader memo yet — run `phm leader run` (or wait for the 06:30 run), then try again.');
      return 1;
    }
    // Say exactly where the memo is: "already posted" used to mean only
    // "queued", while the memo sat undelivered behind a blocked queue.
    if (before.outcome === 'delivered') {
      console.log(`Leader memo ${memoId} was already delivered${before.deliveredAt ? ` at ${before.deliveredAt}` : ''}; running a cycle for anything else pending.`);
    } else if (before.outcome === 'queued') {
      console.log(`Leader memo ${memoId} is queued in the Leader thread, not delivered yet; sending now.`);
    } else if (before.outcome === 'failed') {
      console.error(`Leader memo ${memoId}: Telegram delivery failed after its retries — see \`phm leader\` / Phantom for the memo.`);
    } else {
      console.log(`Leader memo ${memoId} is not in the Leader thread (older than 7 days, or skipped as backlog) — nothing to deliver.`);
    }
    registerCommsHandlers(cfg);
    const result = await runCommsCycle(cfg);
    logMigration(result.migration);
    console.log(`cycle: sent=${result.sent} resolved=${result.resolved}`);

    if (before.outcome === 'delivered' || before.outcome === 'not-in-thread') return 0;
    if (before.outcome === 'failed') return 1;
    const after = await leaderMemoDelivery(memoId);
    if (after.outcome === 'delivered') {
      const dest = telegramEnabled(cfg)
        ? `Telegram (chat ${cfg.comms?.telegram?.chatId ?? '?'})`
        : cfg.comms?.imessageHandle ?? '?';
      console.log(`Leader memo ${memoId} delivered to ${dest}. Reply to it to talk to the Leader, or tap Approve / Veto / Details.`);
      return 0;
    }
    if (!telegramEnabled(cfg)) {
      console.log(`Leader memo ${memoId} is in the Leader thread; it is delivered over Telegram only (read it in Phantom or \`phm leader\`).`);
      return 0;
    }
    console.error(`Leader memo ${memoId} is queued but was not delivered — check the Telegram configuration (it retries on the next cycle).`);
    return 1;
  } catch (err) {
    reportCliError(
      `Could not deliver the Leader memo (${cliErrorMessage(err)}). ` +
      'Check the Telegram setup with `phm comms diagnose`, then retry (`phm --debug comms ask-vision` for a stack trace).',
      err,
    );
    return 1;
  }
}

async function cmdAsk(text: string, options: string[]): Promise<number> {
  if (!text) {
    console.error('usage: phm comms ask "<text>" -o "option1" -o "option2"');
    return 2;
  }
  if (options.length === 0) {
    console.error('ask needs at least one answer choice. Fix: add one or more -o options, e.g. `phm comms ask "Ship it?" -o "yes" -o "no"`.');
    return 2;
  }

  const cfg = await loadConfig();

  if (!channelEnabled(cfg)) {
    console.error(COMMS_DISABLED_MESSAGE);
    return 1;
  }

  const id = postRequest({
    kind: 'test-question',
    type: 'question',
    text,
    options,
    meta: { source: 'cli-ask' },
  });

  console.log(`posted question: ${id}`);
  const result = await runCommsCycle(cfg);
  logMigration(result.migration);
  console.log(`cycle: sent=${result.sent} resolved=${result.resolved}`);

  if (result.sent > 0) {
    const dest = telegramEnabled(cfg)
      ? `Telegram (chat ${cfg.comms?.telegram?.chatId ?? '?'})`
      : cfg.comms?.imessageHandle ?? '?';
    console.log(`Question sent to ${dest}. Reply with a number (or tap a button) to answer.`);
    return 0;
  } else {
    console.error('Send failed: the channel is not configured, or an earlier question is still waiting for an answer and blocks a new one. Fix: run `phm comms status` to see the channel and any open question, then retry.');
    return 1;
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

const COMMS_SUBCOMMANDS = ['inbox', 'bus', 'requests', 'leader-network', 'email-drop', 'email-cycle', 'setup-email', 'status', 'thread', 'send-owner', 'diagnose', 'send-test', 'cycle', 'ask', 'digest', 'ask-vision', 'ask-merges', 'setup-telegram', 'pair-telegram', 'telegram-brand'];
const COMMS_USAGE = `Usage: phm comms <${COMMS_SUBCOMMANDS.join('|')}>`;

function printCommsHelp(): void {
  console.log('');
  console.log('  Phantom comms — bidirectional operator channel (Telegram/iMessage)');
  console.log('');
  console.log(`  ${COMMS_USAGE}`);
  console.log('  Compatible alias: ashlr comms <command>');
  console.log('');
  console.log('    bus post|read|watch|next|claim  durable local agent message plane (bus --help)');
  console.log('    inbox [--source <n>] [--severity <band>] [--blocking] [--job <id>] [--since <15m|2h|1d|ISO>] [--json]');
  console.log('                               unified pending view: needs-you, teammate texts, drafts, unclaimed bus work, comms requests');
  console.log('    inbox read|post              Owner inbox for local operators (inbox --help)');
  console.log('    requests [--status s]... [--json]  the request ledger — every question/approval/report, newest first (requests --help)');
  console.log('    leader-network [--channel c] [--to a] [--job j] [--since t] [--before t] [--contains s] [--limit n] [--json]');
  console.log('                               the leader network route/digest ledger, newest first (leader-network --help)');
  console.log('    email-drop <dir> --from <a>  ingest .eml files from a drop folder (allowlisted From only)');
  console.log('    email-cycle                  process the enabled saved email drop configuration');
  console.log('    setup-email                  print drop paths and Mail.app / forwarder setup');
  console.log('    status [--json]              config + pending/outstanding + watermark; --json is the owner-thread adapter rollup');
  console.log('    thread [--limit n] [--channel c] [--since t] [--json]  the single owner thread, oldest first (--watch streams it)');
  console.log('    send-owner --text <message>  fan a leader reply out to the owner channel and the desktop thread');
  console.log('    send-test                    post + send a test report to verify the channel');
  console.log('    cycle                        run one send-pending + poll-replies pass');
  console.log('    ask "<text>" -o a -o b       post a question with numbered options');
  console.log('    digest [--force]             send what changed since the last digest (silent if nothing)');
  console.log('    diagnose [--json]            read-only channel diagnostics; never sends');
  console.log('    health [--json]              value-free Telegram poll heartbeat and offset');
  console.log('    ask-vision                   run a Leader tick + deliver the latest memo via the Leader thread');
  console.log('    ask-merges                   post ship proposals for approval + run cycle');
  console.log('    setup-telegram               print Telegram setup steps + discover chat id');
  console.log('    pair-telegram [--json]       locally pair the configured private owner; never prints credentials');
  console.log('    telegram-brand [--json]      preview the configured bot’s Phantom display profile');
  console.log('      --apply --expected-bot-id <id>  update default-locale profile and verify readback');
  console.log('');
}

/**
 * Options each comms verb reads. Anything else is refused before the verb runs:
 * `cycle --dry-run` used to send for real and `digest --forc` dropped the flag.
 * telegram-brand keeps its own strict parser.
 */
const COMMS_OPTIONS: Record<string, { allowed: AllowedOptions; usage: string }> = {
  diagnose:         { allowed: { flags: ['--json'] }, usage: 'usage: phm comms diagnose [--json]' },
  health:           { allowed: { flags: ['--json'] }, usage: 'usage: phm comms health [--json]' },
  status:           { allowed: { flags: ['--json'] }, usage: 'usage: phm comms status [--json]' },
  'send-test':      { allowed: {}, usage: 'usage: phm comms send-test' },
  'email-cycle':    { allowed: {}, usage: 'usage: phm comms email-cycle' },
  'setup-email':    { allowed: {}, usage: 'usage: phm comms setup-email' },
  cycle:            { allowed: {}, usage: 'usage: phm comms cycle' },
  ask:              { allowed: { values: ['-o', '--option'] }, usage: 'usage: phm comms ask "<text>" -o <option> [-o <option> ...]' },
  digest:           { allowed: { flags: ['--force'] }, usage: 'usage: phm comms digest [--force]' },
  'ask-vision':     { allowed: {}, usage: 'usage: phm comms ask-vision' },
  'ask-merges':     { allowed: {}, usage: 'usage: phm comms ask-merges' },
  'setup-telegram': { allowed: {}, usage: 'usage: phm comms setup-telegram' },
};

export async function cmdComms(args: string[]): Promise<number> {
  if (args[0] === 'pair-telegram') return (await import('./comms-telegram-pair.js')).cmdPairTelegram(args.slice(1));
  // Each sub-CLI loads on demand: importing all six up front made every
  // `phm comms` verb (and its usage text) load about 800 modules.
  if (args[0] === 'bus') return (await import('./comms-bus.js')).cmdCommsBus(args.slice(1));
  if (args[0] === 'inbox') return (await import('./comms-inbox.js')).cmdCommsInbox(args.slice(1));
  if (args[0] === 'email-drop') return cmdCommsEmailDrop(args.slice(1));
  if (args[0] === 'thread' || args[0] === 'send-owner') return (await import('./comms-owner-thread.js')).cmdCommsOwner(args);
  if (args[0] === 'owner') return (await import('./comms-owner-thread.js')).cmdCommsOwner(args.slice(1));
  if (args[0] === 'requests') return (await import('./comms-requests.js')).cmdCommsRequests(args.slice(1));
  if (args[0] === 'leader-network') return (await import('./comms-leader-network.js')).cmdCommsLeaderNetwork(args.slice(1));
  if (args.includes('--help') || args.includes('-h')) {
    printCommsHelp();
    return 0;
  }
  if (args[0] === 'telegram-brand') return cmdTelegramBrand(args.slice(1));
  const verb = args[0] ?? 'status';
  const spec = Object.hasOwn(COMMS_OPTIONS, verb) ? COMMS_OPTIONS[verb] : undefined;
  if (spec) {
    const bad = rejectUnknownOptions(args.slice(1), spec.allowed);
    if (bad) {
      // A --json read answers the usage refusal with the standard command
      // envelope on stdout — {schemaVersion, command, readOnly,
      // error:{code,message,fix}} — the same shape the fleet verbs and node
      // reads print, so a --json consumer never parses prose on stderr for
      // the verdict. --json is read off raw argv because the failing token
      // can precede it, and only verbs whose spec accepts --json take this
      // path: diagnose, health and status are all read-only reports, so the
      // envelope carries readOnly; a verb without a --json mode keeps the
      // text refusal (--json is itself the rejected option there).
      if (args.includes('--json') && spec.allowed.flags?.includes('--json')) {
        console.log(JSON.stringify({ schemaVersion: 1, command: verb, readOnly: true,
          error: { code: 'usage', message: `${bad.message}\n${spec.usage}`,
            fix: `Run: phm comms ${verb} --help` } }));
        return 2;
      }
      console.error(bad.message);
      console.error(spec.usage);
      return 2;
    }
  }
  const { sub, text, options } = parseArgs(args);

  switch (sub) {
    case 'diagnose':
      return (await import('./comms-diagnose.js')).cmdCommsDiagnose(args.includes('--json'));
    case 'health': {
      // The health leg is a read: loadConfigReadOnly resolves the same
      // config without bootstrapping or rewriting it the way loadConfig
      // does on a missing file, and commsHealthLines is the one renderer
      // `ashlr fleet comms-health` shares — the surfaces print
      // byte-identical lines and can never disagree.
      const health = readTelegramHealth(loadConfigReadOnly());
      console.log(args.includes('--json') ? JSON.stringify(health) : commsHealthLines(health).join('\n'));
      return 0;
    }
    case 'status':
      return args.includes('--json') ? (await import('./comms-owner-thread.js')).cmdCommsOwnerStatus(true) : cmdStatus();
    case 'send-test':
      return cmdSendTest();
    case 'email-cycle':
      return cmdEmailCycle();
    case 'setup-email':
      return cmdSetupEmail();
    case 'cycle':
      return cmdCycle();
    case 'ask':
      return cmdAsk(text, options);
    case 'digest':
      return cmdDigest(args.includes('--force'));
    case 'ask-vision':
      return cmdAskVision();
    case 'ask-merges':
      return cmdAskMerges();
    case 'setup-telegram':
      return cmdSetupTelegram();
    default:
      console.error(`unknown comms subcommand: ${sub}${didYouMean(sub, COMMS_SUBCOMMANDS) ? ` (did you mean ${didYouMean(sub, COMMS_SUBCOMMANDS)}?)` : ''}`);
      console.error(COMMS_USAGE);
      console.error('Run `phm comms --help` for what each subcommand does.');
      return 2;
  }
}

// ---------------------------------------------------------------------------
// RQ-PHX-EMAILDROPCHANNEL31: email-drop — .eml drop-folder → MASON-INBOX.md
// ---------------------------------------------------------------------------

const EMAIL_DROP_USAGE = 'usage: phm comms email-drop <inboxDir> --from <address> [--from <address> ...] [--outbox <dir>] [--processed <dir>] [--once | --watch <seconds>] [--save-config] [--send-replies] [--json]';

async function cmdCommsEmailDrop(args: string[]): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(`${EMAIL_DROP_USAGE}\nIngests every *.eml in <inboxDir> (name order), records messages whose From is allowlisted in the owner's inbox\nand the agent bus, writes a reply .eml per receipt, and moves handled files to processed/.\n--from is repeatable and required; unlisted senders are refused silently.\n--send-replies with --save-config lets 'ashlr comms cycle' send queued replies via Mail.app.\nDefaults: --outbox <inboxDir>/../outbox, --processed <inboxDir>/../processed, --once.`);
    return 0;
  }
  const badOption = rejectUnknownOptions(args, {
    flags: ['--once', '--json', '--save-config', '--send-replies'],
    values: ['--from', '--outbox', '--processed', '--watch'],
  });
  const badUsage = (message?: string): number => {
    if (message) console.error(message);
    console.error(EMAIL_DROP_USAGE);
    return 2;
  };
  if (badOption) return badUsage(badOption.message);

  let inboxDir: string | undefined;
  let outbox: string | undefined;
  let processed: string | undefined;
  let watchSeconds: number | undefined;
  let once = false;
  let json = false;
  let saveConfig = false;
  let sendReplies = false;
  const senders = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--from') {
      const address = normalizeEmailDropAddress(args[++i] ?? '');
      if (!address) return badUsage(`invalid --from address: ${args[i] ?? '(missing)'}`);
      senders.add(address);
    } else if (arg === '--outbox') {
      outbox = args[++i];
      if (!outbox) return badUsage();
    } else if (arg === '--processed') {
      processed = args[++i];
      if (!processed) return badUsage();
    } else if (arg === '--watch') {
      const raw = args[++i];
      const seconds = raw === undefined ? NaN : Number(raw);
      if (!Number.isFinite(seconds) || seconds < 1 || seconds > 86_400) return badUsage(`--watch requires 1..86400 seconds, got: ${raw ?? '(missing)'}`);
      watchSeconds = seconds;
    } else if (arg === '--once') {
      once = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--save-config') {
      saveConfig = true;
    } else if (arg === '--send-replies') {
      sendReplies = true;
    } else if (inboxDir === undefined && !arg.startsWith('-')) {
      inboxDir = arg;
    } else {
      return badUsage(`unexpected argument: ${arg}`);
    }
  }
  if (inboxDir === undefined) return badUsage();
  if (watchSeconds !== undefined && once) return badUsage('--once and --watch are mutually exclusive');
  if (senders.size === 0) {
    return badUsage('email-drop needs at least one --from <address>; with no allowlisted From address every message is refused');
  }

  const { runEmailDropOnce } = await import('../core/comms/email-drop-bridge.js');
  const options = {
    inboxDir,
    outboxDir: outbox ?? join(inboxDir, '..', 'outbox'),
    processedDir: processed ?? join(inboxDir, '..', 'processed'),
    allowedSenders: senders,
  };
  let savedConfig: string | undefined;
  const emit = (counts: { accepted: number; duplicate: number; refused: number; failed: number; unsafeFolder?: string }): void => {
    if (counts.unsafeFolder) console.error(`email-drop: refused, the ${counts.unsafeFolder} folder is writable by other users; run chmod o-w on it`);
    console.log(json
      ? JSON.stringify(savedConfig ? { ...counts, savedConfig } : counts)
      : `email-drop: accepted=${counts.accepted} duplicate=${counts.duplicate} refused=${counts.refused} failed=${counts.failed}`);
  };
  try {
    if (saveConfig) {
      savedConfig = await writeEmailDropConfig(join(homedir(), '.ashlr-runs'), {
        v: 1, inboxDir: resolve(options.inboxDir), outboxDir: resolve(options.outboxDir),
        processedDir: resolve(options.processedDir), from: [...senders],
        ...(sendReplies ? { sendReplies: true } : {}),
      });
      if (!json) console.log(`saved ${savedConfig}; \`ashlr comms cycle\` now runs the email drop every pass${sendReplies ? ' and sends queued replies via Mail.app' : ''}`);
    }
    if (watchSeconds === undefined) {
      emit(await runEmailDropOnce(options));
      return 0;
    }
    const controller = new AbortController();
    const stop = (): void => controller.abort();
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    try {
      while (!controller.signal.aborted) {
        emit(await runEmailDropOnce(options));
        if (controller.signal.aborted) break;
        await delay(watchSeconds * 1000, undefined, { signal: controller.signal }).catch(() => undefined);
      }
    } finally {
      process.removeListener('SIGINT', stop);
      process.removeListener('SIGTERM', stop);
    }
    return 0;
  } catch (error) {
    reportCliError(
      `Could not run email-drop (${cliErrorMessage(error)}). ` +
      'Check the inbox folder and channel config with `phm comms diagnose`, then retry (`phm --debug comms email-drop` for a stack trace).',
      error,
    );
    return 1;
  }
}

async function cmdTelegramBrand(args: string[]): Promise<number> {
  let apply = false, preview = false, json = false, expectedBotId: number | undefined;
  const seen = new Set<string>();
  const badUsage = (): number => {
    console.error('usage: phm comms telegram-brand [--preview | --apply --expected-bot-id <id>] [--json]');
    return 2;
  };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (seen.has(arg)) return badUsage();
    seen.add(arg);
    if (arg === '--apply') apply = true;
    else if (arg === '--preview') preview = true;
    else if (arg === '--json') json = true;
    else if (arg === '--expected-bot-id') {
      const value = args[++index];
      if (!value || !/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value))) return badUsage();
      expectedBotId = Number(value);
    } else return badUsage();
  }
  if (apply && (preview || expectedBotId === undefined) || !apply && expectedBotId !== undefined) return badUsage();
  try {
    // This explicit operation must not seed/repair configuration, enqueue messages,
    // or run the comms cycle. Existing other commands keep their loadConfig behavior.
    const { loadConfigReadOnlyStrict } = await import('../core/config.js');
    const { syncTelegramDisplayBrand } = await import('../core/integrations/telegram.js');
    const result = await syncTelegramDisplayBrand(loadConfigReadOnlyStrict(), { apply, expectedBotId });
    if (json) console.log(JSON.stringify(result));
    else {
      console.log(`Telegram Phantom profile: ${result.status}`);
      if (result.botId !== null) console.log(`  Bot ID: ${result.botId}${result.username ? ` (@${result.username})` : ''}`);
      for (const [field, value] of Object.entries(result.fields)) console.log(`  ${field}: ${value.state} → ${value.desired}`);
      for (const error of result.errors) console.log(`  ${error.stage}: ${error.reason}`);
    }
    return result.status === 'preview' || result.status === 'verified' ? 0 : 1;
  } catch {
    // Config errors can contain local paths; neither those nor provider exceptions
    // are part of this command's public diagnostics.
    if (json) console.log(JSON.stringify({ status: 'blocked', reason: 'configuration-or-operation-unavailable' }));
    else console.error('Telegram profile unavailable: configuration or operation could not be read safely.');
    return 1;
  }
}

// ---------------------------------------------------------------------------
// M147: setup-telegram — print setup steps + discover chat id
// ---------------------------------------------------------------------------

async function cmdSetupTelegram(): Promise<number> {
  console.log('');
  console.log('Telegram bot setup for Phantom');
  console.log('────────────────────────────────────────────────────────────────');
  console.log('');
  console.log('Step 1 — Create a bot via @BotFather');
  console.log('  1. Open Telegram and search for @BotFather');
  console.log('  2. Send: /newbot');
  console.log('  3. Follow prompts to name your bot (e.g. "Phantom")');
  console.log('  4. Copy the API token (looks like: 123456789:ABCDefgh...)');
  console.log('');
  console.log('Step 2 — Add the token to your Phantom configuration');
  console.log('  In ~/.ashlr/config.json, add:');
  console.log('  {');
  console.log('    "comms": {');
  console.log('      "enabled": true,');
  console.log('      "channel": "telegram",');
  console.log('      "telegram": {');
  console.log('        "botToken": "<YOUR_BOT_TOKEN>",');
  console.log('        "chatId": ""');
  console.log('      }');
  console.log('    }');
  console.log('  }');
  console.log('  (Or set TELEGRAM_BOT_TOKEN env var instead of botToken in config)');
  console.log('');
  console.log('Step 3 — Discover your chat id');
  console.log('  1. Send any message to your bot in Telegram (e.g. "hello")');
  console.log('  2. Run `phm comms setup-telegram` again — it will print your chat id');
  console.log('  3. Paste the chat id into cfg.comms.telegram.chatId');
  console.log('');

  // If a token is set, call getUpdates to discover the chat id
  const cfg = await loadConfig();
  const token = cfg.comms?.telegram?.botToken ?? readEnvironmentCredential('TELEGRAM_BOT_TOKEN');

  if (!token) {
    console.log('No bot token configured yet — complete Step 1 and 2 first.');
    return 0;
  }

  console.log('Bot token detected. Calling getUpdates to discover chat id...');

  try {
    // Import https dynamically (mirrors telegram.ts pattern; allows test mocks)
    const { request } = await import('node:https');
    const url = `https://api.telegram.org/bot${token}/getUpdates`;
    const body = JSON.stringify({ timeout: 0, limit: 10 });

    const data = await new Promise<unknown>((resolve) => {
      const parsed = new URL(url);
      const options = {
        hostname: parsed.hostname,
        port: 443,
        path: parsed.pathname,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
        },
        timeout: 10_000,
      };
      const req = request(options, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
          catch { resolve(null); }
        });
        res.on('error', () => resolve(null));
      });
      req.on('error', () => resolve(null));
      req.on('timeout', () => { req.destroy(); resolve(null); });
      req.write(body);
      req.end();
    });

    if (!data || typeof data !== 'object' || (data as Record<string, unknown>)['ok'] !== true) {
      // Scrub token from any error message
      const errDesc = String((data as Record<string, unknown>)?.['description'] ?? 'unknown error')
        .split(token).join('[REDACTED]');
      console.error(`getUpdates failed: ${errDesc}`);
      console.error('Check that your bot token is correct.');
      return 1;
    }

    const updates = (data as Record<string, unknown>)['result'];
    if (!Array.isArray(updates) || updates.length === 0) {
      console.log('No updates yet — send any message to your bot in Telegram, then re-run this command.');
      return 0;
    }

    const chatIds = new Set<string>();
    for (const upd of updates) {
      if (typeof upd !== 'object' || upd === null) continue;
      const u = upd as Record<string, unknown>;
      const chat = (u['message'] as Record<string, unknown> | undefined)?.['chat'] as Record<string, unknown> | undefined;
      if (chat?.['id']) chatIds.add(String(chat['id']));
    }

    if (chatIds.size === 0) {
      console.log('Found updates but no chat ids could be extracted. Try sending another message to your bot.');
      return 0;
    }

    console.log('');
    console.log('Discovered chat id(s):');
    for (const id of chatIds) {
      console.log(`  ${id}`);
    }
    console.log('');
    console.log('Paste the correct chat id into cfg.comms.telegram.chatId in ~/.ashlr/config.json.');
    return 0;
  } catch {
    console.error('Could not reach the Telegram API (getUpdates failed). Why: no network, or the bot token in the config is wrong. Fix: check your connection, then rerun `phm comms setup-telegram`.');
    return 1;
  }
}

// ---------------------------------------------------------------------------
// M139: ask-merges — post ship proposals for approval + run comms cycle
// ---------------------------------------------------------------------------

async function cmdAskMerges(): Promise<number> {
  const cfg = await loadConfig();

  if (!channelEnabled(cfg)) {
    console.error(COMMS_DISABLED_MESSAGE);
    return 1;
  }

  try {
    const { postShipProposalsForApproval } = await import('../core/comms/merge-requests.js');
    const { posted } = await postShipProposalsForApproval(cfg);
    console.log(`ask-merges: posted ${posted} approval request(s)`);

    registerCommsHandlers(cfg);
    const result = await runCommsCycle(cfg);
    logMigration(result.migration);
    console.log(`cycle: sent=${result.sent} resolved=${result.resolved}`);

    return 0;
  } catch (err) {
    reportCliError(
      `Could not post merge approval requests (${cliErrorMessage(err)}). ` +
      'Check the comms channels with `phm comms diagnose`, then retry (`phm --debug comms ask-merges` for a stack trace).',
      err,
    );
    return 1;
  }
}
