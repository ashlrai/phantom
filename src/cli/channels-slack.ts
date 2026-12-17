import { injectedSlackCredentialResolver } from '../core/agents/slack-credentials.js';
/**
 * `phm channels slack` -- offline inspection of the Slack bridge adapter
 * (RQ-AGENTNET-SLACK-1).
 *
 *   slack status [--json]                       agent-network.toml parse state,
 *                                               bridge ids, mappings, phm_
 *                                               reference names (never values),
 *                                               journal counts, transport
 *                                               health (always unknown --
 *                                               status never probes), next step
 *   slack map [--topic <t>] [--snapshot <file>] [--json]
 *                                               dry-run: topic<->channel table,
 *                                               one topic's route, and -- with a
 *                                               saved conversations.info/members
 *                                               snapshot -- the audience gates
 *                                               and send-policy verdict
 *
 * status/map are read-only. probe/run authenticate a host-injected bot and
 * run the bounded existing-bus transport without accepting token arguments.
 * Exit codes: 0 report printed, 1 input error, 2 bad usage.
 */
import { buildSlackBridgeStatus, buildSlackMapReport, readSlackAudienceSnapshotFile, slackBridgeStatusLines, slackMapReportLines } from '../core/agents/slack-status.js';
import { frameSlackMap, frameSlackStatus, getBusCliAdapter } from '../core/agents/bus-cli-adapters.js';
import type { SlackAudienceSnapshot } from '../core/agents/slack-audience.js';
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

function connectSlackSocket(url: string): SlackSocketSession {
  const ws = new WebSocket(url);
  return {
    get readyState() { return ws.readyState; },
    addEventListener(type, handler) {
      ws.addEventListener(type, event => {
        handler('data' in event ? { data: event.data } : {});
      });
    },
    send(data) { ws.send(data); },
    close() { ws.close(); },
  };
}

const SLACK_USAGE = `usage: phm channels slack status [--json] [--frame <cli>]
       phm channels slack map [--topic <topic>] [--snapshot <file>] [--json] [--frame <cli>]
       phm channels slack probe [--json]
       phm channels slack run --seconds <1-300> [--json]`;

function badUsage(message?: string): number {
  if (message) console.error(message);
  console.error(SLACK_USAGE);
  return 2;
}

/** status/map are read-only, so a refused read answers --json with the same
 * {v: 1, readOnly, error} envelope family the other v:1 fleet reports print —
 * a parser never reads prose on stderr for the verdict. --json is read off
 * raw argv because the failing token can precede it; the usage text still
 * goes to stderr and the exit code stays 2. probe/run are not read-only and
 * keep the text refusal. */
function refuseRead(args: string[], message: string): number {
  if (args.includes('--json')) console.log(JSON.stringify({ v: 1, readOnly: true, error: message }));
  return badUsage(message);
}

async function cmdSlackStatus(args: string[]): Promise<number> {
  const bad = rejectUnknownOptions(args, { flags: ['--json'], values: ['--frame'] });
  if (bad) return refuseRead(args, bad.message);
  let frame: string | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--frame') frame = args[++i];
  }
  const adapter = frame === undefined ? undefined : getBusCliAdapter(frame);
  if (frame !== undefined && adapter === undefined) return refuseRead(args, `unknown --frame cli: ${frame}`);
  const status = buildSlackBridgeStatus();
  const lines = slackBridgeStatusLines(status);
  if (adapter !== undefined) {
    const framed = frameSlackStatus(adapter.cli, lines);
    if (args.includes('--json')) {
      console.log(JSON.stringify({ ...status, framed }));
    } else {
      console.log(framed);
    }
    return 0;
  }
  if (args.includes('--json')) {
    console.log(JSON.stringify(status, null, 2));
    return 0;
  }
  for (const line of lines) console.log(line);
  return 0;
}

async function cmdSlackMap(args: string[]): Promise<number> {
  const bad = rejectUnknownOptions(args, { flags: ['--json'], values: ['--topic', '--snapshot', '--frame'] });
  if (bad) return refuseRead(args, bad.message);
  let frame: string | undefined;
  let topic: string | undefined;
  let snapshotPath: string | undefined;
  let json = false;
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json') json = true;
    else if (arg === '--topic') topic = args[++i];
    else if (arg === '--snapshot') snapshotPath = args[++i];
    else if (arg === '--frame') frame = args[++i];
    else if (!arg.startsWith('-')) positional.push(arg);
    else return refuseRead(args, `unexpected argument: ${arg}`);
  }
  if (positional.length > 0) return refuseRead(args, `unexpected argument: ${positional[0]}`);
  if (topic !== undefined && topic.trim() === '') return refuseRead(args, '--topic needs a bus topic label');
  const adapter = frame === undefined ? undefined : getBusCliAdapter(frame);
  if (frame !== undefined && adapter === undefined) return refuseRead(args, `unknown --frame cli: ${frame}`);

  let snapshot: SlackAudienceSnapshot | undefined;
  if (snapshotPath !== undefined) {
    const parsed = readSlackAudienceSnapshotFile(snapshotPath);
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
  if (adapter !== undefined) {
    const framed = frameSlackMap(adapter.cli, slackMapReportLines(report));
    console.log(json ? JSON.stringify({ ...report, framed }) : framed);
    return 0;
  }
  if (json) {
    console.log(JSON.stringify(report, null, 2));
    return 0;
  }
  for (const line of slackMapReportLines(report)) console.log(line);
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
        connect: connectSlackSocket });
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
    console.log('  status/map inspect offline. probe/run require host-injected credentials,');
    console.log('  matching workspace/bot identity and explicitly approved team recipients.');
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
