import { injectedSlackCredentialResolver } from '../core/agents/slack-credentials.js';
/**
 * `phm channels slack` -- offline inspection of the Slack bridge adapter
 * (RQ-AGENTNET-SLACK-1).
 *
 *   slack status [--frame <cli>] [--json]       agent-network.toml parse state,
 *                                               bridge ids, mappings, phm_
 *                                               reference names (never values),
 *                                               journal counts, transport
 *                                               health (always unknown --
 *                                               status never probes), next step
 *   slack map [--topic <t>] [--snapshot <file>] [--frame <cli>] [--json]
 *                                               dry-run: topic<->channel table,
 *                                               one topic's route, and -- with a
 *                                               saved conversations.info/members
 *                                               snapshot -- the audience gates
 *                                               and send-policy verdict
 *
 * status/map are read-only. --frame <cli> prints the same read as one bounded
 * block marked untrusted under BEGIN/END UNTRUSTED SLACK BRIDGE STATUS or MAP
 * markers, with --json carrying it as framed beside the full report.
 * probe/run authenticate a host-injected bot and
 * run the bounded existing-bus transport without accepting token arguments.
 * Exit codes: 0 report printed, 1 input error, 2 bad usage.
 */
import { buildSlackBridgeStatus, buildSlackMapReport, slackFleetAsOf, slackWorkStatusLine, type SlackBridgeStatus, type SlackMapReport } from '../core/agents/slack-status.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameSlackBridgeMap, frameSlackBridgeStatus } from '../core/agents/bus-cli-adapters.js';
import type { SlackAudienceSnapshot } from '../core/agents/slack-audience.js';
import { readPrivateFileCapped } from '../core/verse/preferences.js';
import { rejectUnknownOptions } from './args.js';
import { createSlackApi, deliverSlackEnvelope, openSlackSocket, verifySlackIdentity, type SlackSocketSession } from '../core/agents/slack-transport.js';
import { loadAgentNetworkConfig, loadCommsConfirmation } from '../core/agents/slack-network.js';
import { listBusInboxAfter } from '../core/fleet/bus-inbox.js';
import { createSlackLeaderAdapter, flushSlackLeaderReplies, readSlackDeliveryPolicy } from '../core/agents/slack-leader.js';
import { ownerStatusReply } from '../core/agents/owner-status-reply.js';
import { defaultRuntimeLine } from '../core/agents/owner-status-runtime-line.js';
import { buildDotEvidencePacket } from '../core/comms/dot-evidence-packet.js';
import { formatDotEvidenceReply } from '../core/comms/dot-evidence-reply.js';
import { resolveDotBridgeOwner } from '../core/comms/dot-bridge-owner.js';
import { defaultDotEvidenceDeps } from './fleet-dot-evidence.js';
import { createClaimNoticeTick } from './channels-slack-claim-tick.js';
import { createSlackNoticeHealth } from './slack-notice-health.js';

/** Read-only Dot evidence for a long live-evidence ask (runtime, claims, bridge owner). */
const dotEvidenceReply = async (now: Date): Promise<string> =>
  formatDotEvidenceReply(buildDotEvidencePacket({ ...defaultDotEvidenceDeps(await resolveDotBridgeOwner()), now: () => now }));

const SLACK_USAGE = `usage: phm channels slack status [--frame <cli>] [--json]
       phm channels slack map [--topic <topic>] [--snapshot <file>] [--frame <cli>] [--json]
       phm channels slack probe [--json]
       phm channels slack run --seconds <1-300> [--json]`;

const SNAPSHOT_MAX_BYTES = 1024 * 1024;

function badUsage(message?: string): number {
  if (message) console.error(message);
  console.error(SLACK_USAGE);
  return 2;
}

function cell(value: string | number | boolean | null): string {
  if (value === null) return '-';
  if (value === true) return 'yes';
  if (value === false) return 'no';
  return String(value);
}

/** Pull `--frame <cli>`/`--frame=<cli>` out of a read verb's flag tail before
 * rejectUnknownOptions runs — the same two spellings and BUS_CLIS vocabulary
 * every bus read's --frame validates; returns null on a missing, flag-looking,
 * repeated or unknown value, which the caller reports as bad usage. */
function takeSlackFrame(args: string[]): { frame?: BusCli; rest: string[] } | null {
  let frame: BusCli | undefined;
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const inline = /^--frame=(.*)$/s.exec(arg);
    if (arg !== '--frame' && inline === null) { rest.push(arg); continue; }
    if (frame !== undefined) return null;
    const value = inline !== null ? inline[1]! : args[++i];
    if (value === undefined || value === '' || value.startsWith('--') ||
        !(BUS_CLIS as readonly string[]).includes(value)) return null;
    frame = value as BusCli;
  }
  return { frame, rest };
}

/** The human read's lines: the config/bridge/credentials/mappings/journal/
 * replies/work/transport rows — shared with the --frame read so the framed
 * block and the plain read can never disagree. */
function slackStatusLines(status: SlackBridgeStatus): string[] {
  const lines: string[] = [];
  lines.push(`config: ${status.config.state} (${status.config.path})`);
  lines.push(`slack section: ${status.slackSection}`);
  if (status.bridge !== null) {
    lines.push(`bridge: ${status.bridge.id}  team: ${status.bridge.teamId}`);
    lines.push(`self ids: user=${cell(status.bridge.ownUserId)} bot=${cell(status.bridge.ownBotId)}`);
  }
  lines.push(`credentials: phantom-secrets refs bot=${cell(status.credentials.botTokenRef)} app=${cell(status.credentials.appTokenRef)}`);
  lines.push(`mappings: ${status.mappings.length === 0 ? '(none)' : ''}`);
  for (const entry of status.mappings) lines.push(`  ${entry.topic} -> ${entry.channel}`);
  lines.push(`team identities: slack=${status.teamIdentities.slack} total=${status.teamIdentities.total}`);
  lines.push(`comms confirmedByMason: ${cell(status.comms.confirmedByMason)}`);
  lines.push(`journal: ${status.journal.state} ingested=${status.journal.ingested} ignored=${status.journal.ignored} last=${cell(status.journal.lastAt)}` +
    `${status.journal.projectionOmitted === true ? ' projectionOmitted=true (counts cover the retained window only)' : ''}` +
    `${status.journal.skipped !== undefined ? ` skipped=${status.journal.skipped} (damaged rows skipped)` : ''}`);
  const ignoredReasons = status.journal.ignoredReasons ?? [];
  lines.push(`ignored reasons: ${ignoredReasons.length === 0 ? 'none' : ignoredReasons.map((row) => `${row.reason}=${row.count}`).join(', ')}`);
  const r = status.replies;
  lines.push(`replies: ${r.state} answered=${r.answered} unanswered=${r.unanswered} oldest=${cell(r.oldestUnansweredAt)} uncertain=${r.uncertainSends} unverified=${r.unverified} uncertainRequests=${r.uncertainRequests} busFailed=${r.busFailed}` +
    `${r.sendsSkipped !== undefined ? ` sendsSkipped=${r.sendsSkipped} (counts cover verified receipts only)` : ''}`);
  lines.push(`work: ${status.work.inbox}; ${slackFleetAsOf(status.work)}${status.work.truncated ? '; latest only' : ''}`);
  for (const item of status.work.items) lines.push(`  ${item.id}: ${slackWorkStatusLine(status.work, { inReplyTo: item.id })}`);
  lines.push(`ready: ${cell(status.ready)}`);
  // Configuration readiness is not transport evidence: only an authenticated
  // probe/run observes health, so status reports the honest unknown triple.
  lines.push(`transport: health=${status.transport.health} observedAt=${status.transport.observedAt ?? 'unknown'} probe=${status.transport.probeCommand}`);
  if (status.next) lines.push(`next: ${status.next}`);
  return lines;
}

/** The human read's lines for the map dry-run — shared with the --frame read
 * so the framed block and the plain read can never disagree. */
function slackMapLines(report: SlackMapReport): string[] {
  const lines: string[] = [];
  lines.push(`config: ${report.config.state} (${report.config.path})`);
  if (report.bridge !== null) lines.push(`bridge: ${report.bridge.id}  team: ${report.bridge.teamId}`);
  lines.push('mappings:');
  for (const entry of report.mappings) lines.push(`  ${entry.topic} <-> ${entry.channel}   thread: ${entry.threadRefExample}`);
  if (report.mappings.length === 0) lines.push('  (none)');
  if (report.route !== undefined) {
    lines.push(report.route.ok
      ? `route: ${report.route.topic} -> ${report.route.channel}`
      : `route: ${report.route.topic} -> refused (${report.route.reason ?? 'unmapped-topic'})`);
  }
  if (report.audience !== undefined) {
    const audience = report.audience;
    lines.push(`audience: ${audience.status}${audience.reason ? ` (${audience.reason})` : ''} members=${audience.memberCount}`);
    if (audience.refusedMembers !== undefined) lines.push(`  refused members: ${audience.refusedMembers.join(', ')}`);
  }
  if (report.sendPolicy !== undefined) lines.push(`send policy: ${report.sendPolicy.status} (${report.sendPolicy.reason})`);
  lines.push(`comms confirmedByMason: ${cell(report.comms.confirmedByMason)}`);
  lines.push(report.note);
  return lines;
}

async function cmdSlackStatus(args: string[]): Promise<number> {
  const taken = takeSlackFrame(args);
  if (taken === null) return badUsage();
  const bad = rejectUnknownOptions(taken.rest, { flags: ['--json'] });
  if (bad) return badUsage(bad.message);
  const status = buildSlackBridgeStatus();
  const json = taken.rest.includes('--json');
  if (taken.frame !== undefined) {
    // The same lines the plain read prints, inside one bounded block marked
    // untrusted; --json carries it as framed beside the full report.
    const framed = frameSlackBridgeStatus(taken.frame, slackStatusLines(status));
    console.log(json ? JSON.stringify({ ...status, framed }, null, 2) : framed);
    return 0;
  }
  if (json) {
    console.log(JSON.stringify(status, null, 2));
    return 0;
  }
  for (const line of slackStatusLines(status)) console.log(line);
  return 0;
}

function readSnapshot(path: string): SlackAudienceSnapshot | null {
  const read = readPrivateFileCapped(path, SNAPSHOT_MAX_BYTES);
  if (read === null || read.truncated) return null;
  try {
    const parsed: unknown = JSON.parse(read.text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const conversation = (parsed as Record<string, unknown>)['conversation'];
    const members = (parsed as Record<string, unknown>)['members'];
    if (typeof conversation !== 'object' || conversation === null || Array.isArray(conversation)) return null;
    if (!Array.isArray(members) || members.some((member) => typeof member !== 'object' || member === null || Array.isArray(member))) return null;
    return { conversation: conversation as SlackAudienceSnapshot['conversation'], members: members as SlackAudienceSnapshot['members'] };
  } catch {
    return null;
  }
}

async function cmdSlackMap(args: string[]): Promise<number> {
  const taken = takeSlackFrame(args);
  if (taken === null) return badUsage();
  const rest = taken.rest;
  const bad = rejectUnknownOptions(rest, { flags: ['--json'], values: ['--topic', '--snapshot'] });
  if (bad) return badUsage(bad.message);
  let topic: string | undefined;
  let snapshotPath: string | undefined;
  let json = false;
  const positional: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === '--json') json = true;
    else if (arg === '--topic') topic = rest[++i];
    else if (arg === '--snapshot') snapshotPath = rest[++i];
    else if (!arg.startsWith('-')) positional.push(arg);
    else return badUsage(`unexpected argument: ${arg}`);
  }
  if (positional.length > 0) return badUsage(`unexpected argument: ${positional[0]}`);
  if (topic !== undefined && topic.trim() === '') return badUsage('--topic needs a bus topic label');

  let snapshot: SlackAudienceSnapshot | undefined;
  if (snapshotPath !== undefined) {
    const parsed = readSnapshot(snapshotPath);
    if (parsed === null) {
      const error = { ok: false, error: `snapshot is not readable or not a {conversation, members} JSON object: ${snapshotPath}` };
      if (json) console.log(JSON.stringify(error, null, 2));
      else console.error(error.error);
      return 1;
    }
    snapshot = parsed;
  }

  const report = buildSlackMapReport({
    ...(topic !== undefined ? { topic } : {}),
    ...(snapshot !== undefined ? { snapshot } : {}),
  });
  if (taken.frame !== undefined) {
    // The same lines the plain read prints, inside one bounded block marked
    // untrusted; --json carries it as framed beside the full report.
    const framed = frameSlackBridgeMap(taken.frame, slackMapLines(report));
    console.log(json ? JSON.stringify({ ...report, framed }, null, 2) : framed);
    return 0;
  }
  if (json) {
    console.log(JSON.stringify(report, null, 2));
    return 0;
  }
  for (const line of slackMapLines(report)) console.log(line);
  return 0;
}

/** Credentials are supplied to this host process, never accepted in CLI arguments. */
async function cmdSlackTransport(args: string[], run: boolean): Promise<number> {
  const bad = rejectUnknownOptions(args, { flags: ['--json'], values: run ? ['--seconds'] : [] });
  if (bad) return badUsage(bad.message);
  const at = args.indexOf('--seconds');
  const seconds = run ? Number(at >= 0 ? args[at + 1] : 60) : 0;
  if (run && (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 300)) return badUsage('--seconds must be 1 through 300');
  const parsed = loadAgentNetworkConfig();
  if (parsed.state !== 'ok' || !parsed.slack || parsed.slack === 'invalid') {
    console.log(JSON.stringify({ ok: false, reason: 'slack-not-configured', observedAt: new Date().toISOString() }));
    return 1;
  }
  const config = parsed.slack;
  const controller = new AbortController();
  const deadline = run ? Date.now() + seconds * 1000 : Infinity;
  const call = createSlackApi({ config, resolveCredential: injectedSlackCredentialResolver(config, process.env), signal: controller.signal });
  let socket: SlackSocketSession | undefined;
  let stopped = false;
  let disconnected = false;
  const stop = (): void => { stopped = true; controller.abort(); socket?.close(); };
  const deadlineTimer = run ? setTimeout(stop, seconds * 1000) : undefined;
  const sleep = (): Promise<void> => new Promise(resolve => {
    if (controller.signal.aborted) { resolve(); return; }
    const done = (): void => { clearTimeout(timer); controller.signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, 1000); controller.signal.addEventListener('abort', done, { once: true });
  });
  const counts = { sent: 0, duplicate: 0, uncertain: 0, refused: 0 };
  // Run mode only: proactive ASSIGNED / RELEASED / BLOCKED / VERIFIED notices.
  // The pass appends bus notes that the drain below delivers under its gates.
  const noticeHealth = createSlackNoticeHealth();
  const claimNotices = { passes: 0, sent: 0, failed: 0, skipped: 0,
    stage: 'durable-bus-enqueue', receiptKind: 'bus-note',
    sentMeaning: 'enqueued', skippedMeaning: 'enqueue-ledger-deduped',
    slackDelivery: 'unverified', health: noticeHealth.health };
  // Tick results expose no envelope correlation. Session transport successes
  // (including owner replies) cannot establish delivery of proactive notices.
  const totals = (): Record<string, unknown> => (run ? { ...counts, claimNotices,
    transport: { scope: 'all-session-slack-messages', ...counts } } : counts);
  try {
    await verifySlackIdentity(call, config);
    if (run) {
      socket = await openSlackSocket({ call, config, ingest: { config, teamIdentities: parsed.teamIdentities },
        signal: controller.signal,
        leaderAdapter: createSlackLeaderAdapter({ call, signal: controller.signal, statusReply: ownerStatusReply({ runtime: defaultRuntimeLine, evidence: dotEvidenceReply }) }),
        readIngest: () => {
          const current = readSlackDeliveryPolicy();
          return current && JSON.stringify(current.config) === JSON.stringify(config) ? { config, teamIdentities: current.teamIdentities } : undefined;
        },
        connect: url => new WebSocket(url) as unknown as SlackSocketSession });
      socket.addEventListener('close', () => { if (!stopped) { disconnected = true; stop(); } });
      socket.addEventListener('error', () => { if (!stopped) { disconnected = true; stop(); } });
      process.once('SIGTERM', stop); process.once('SIGINT', stop);
      const claimTick = createClaimNoticeTick();
      let cursor = 0;
      while (!stopped && Date.now() < deadline) {
        const owners = await flushSlackLeaderReplies({ call, signal: controller.signal });
        if (owners.state !== 'completed') throw new Error('leader-slack-unavailable');
        counts.sent += owners.sent;
        const attemptedAt = new Date().toISOString();
        const tick = await claimTick.maybeRun(controller.signal);
        noticeHealth.observe(tick, attemptedAt);
        if (tick.ran) {
          claimNotices.passes++; claimNotices.sent += tick.sent;
          claimNotices.failed += tick.failed; claimNotices.skipped += tick.deduped;
        }
        // The existing bus owns body persistence and TTL. Do not mirror private
        // iMessage/email input: the planner accepts only authored local results.
        const page = listBusInboxAfter(cursor, 100);
        if (page.status !== 'ok') throw new Error('bus-unavailable');
        for (const row of page.messages) {
          if (stopped || Date.now() >= deadline) break;
          cursor = row.cursor;
          if (!config.map.some(mapping => mapping.topic === row.envelope.to) || row.envelope.origin_bridge === config.bridgeId ||
              row.envelope.channel === 'imessage' || row.envelope.channel === 'email') continue;
          const ttl = row.envelope.ttl - Math.max(0, Date.now() - row.receivedAt);
          if (ttl <= 0) continue;
          const result = await deliverSlackEnvelope(row.envelope, { config, teamIdentities: parsed.teamIdentities,
            confirmedByMason: loadCommsConfirmation(), call, signal: controller.signal, readPolicy: () => readSlackDeliveryPolicy() });
          counts[result.status]++;
          // The channel API permits roughly one post/second. Never spin on an
          // uncertain outcome; a future pass performs read-only reconciliation.
          await sleep();
        }
        await sleep();
      }
      if (disconnected) throw new Error('slack-socket-disconnected');
    }
    console.log(JSON.stringify({ ok: true, teamId: config.teamId, userId: config.ownUserId, botId: config.ownBotId,
      mode: run ? 'socket-session' : 'authenticated-probe', ...totals(), observedAt: new Date().toISOString() }));
    return 0;
  } catch {
    if (run && controller.signal.aborted && !disconnected && (stopped || Date.now() >= deadline)) {
      console.log(JSON.stringify({ ok: true, mode: 'socket-session', stopped: 'bounded-stop', ...totals(), observedAt: new Date().toISOString() }));
      return 0;
    }
    console.log(JSON.stringify({ ok: false, reason: 'transport-unavailable-or-identity-mismatch', ...totals(), observedAt: new Date().toISOString() }));
    return 1;
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer);
    stop(); process.removeListener('SIGTERM', stop); process.removeListener('SIGINT', stop);
  }
}

export async function cmdChannelsSlack(args: string[]): Promise<number> {
  const sub = args[0];
  if (sub === '--help' || sub === '-h' || sub === 'help' || sub === undefined) {
    console.log(SLACK_USAGE);
    console.log('');
    console.log('  status/map inspect offline. --frame <cli> (claude, codex, devin, cursor or');
    console.log('  grok) prints the same read as one bounded block marked untrusted. probe/run');
    console.log('  require host-injected credentials, matching workspace/bot identity and');
    console.log('  explicitly approved team recipients.');
    return 0;
  }
  if (['status', 'map', 'probe', 'run'].includes(sub) && args.slice(1).some((arg) => arg === '--help' || arg === '-h')) {
    console.log(SLACK_USAGE);
    return 0;
  }
  if (sub === 'status') return cmdSlackStatus(args.slice(1));
  if (sub === 'map') return cmdSlackMap(args.slice(1));
  if (sub === 'probe') return cmdSlackTransport(args.slice(1), false);
  if (sub === 'run') return cmdSlackTransport(args.slice(1), true);
  return badUsage(`unknown slack subcommand: ${sub}`);
}
