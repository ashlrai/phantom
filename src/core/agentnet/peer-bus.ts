/** Authenticated peer coordination on the existing bus; messages grant no execution authority. */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { workPostBodySchema, workStatusBodySchema } from '../agents/bus-v2-schema.js';
import { readBusWorkFeed, runtimeProvider, type BusWorkFeedJob } from '../agents/bus-work-feed-read.js';
import { readAgentRegistry, resolveAgent } from '../agents/bus-identity.js';
import { recordWorkStatusCoordination, signalWorkClaimHolders, WORK_TERMINAL_STATUSES } from '../agents/bus-work-status-effects.js';
import { localWriteGate } from '../agents/send-gate.js';
import { configuredSlackCall, readSlackDeliveryPolicy } from '../agents/slack-leader.js';
import { evaluateSlackAudience } from '../agents/slack-audience.js';
import { deliverSlackEnvelope, observeSlackAudience, type SlackCall } from '../agents/slack-transport.js';
import { parseSlackThreadRef } from '../agents/slack-network.js';
import { buildPeerInboxAdmission, peerInboxAdmittedCallsigns } from '../agents/peer-inbox-admission.js';
import { appendBusInbox, scanBusInboxPage, BUS_INBOX_MAX_MESSAGES, BUS_INBOX_MAX_READ, type BusInboxReceipt } from '../fleet/bus-inbox.js';
import { appendNeedsMasonLine } from '../fleet/needs-mason-append.js';
import { acquireLocalStoreLockWithOutcome, releaseLocalStoreLock } from '../fleet/local-store-lock.js';
import { ensurePrivateDirectory, writePrivateFileAtomic } from '../verse/preferences.js';
import { scrubSecrets } from '../util/scrub.js';
import { agentnetPaths, authenticatePeer, callsignSchema, readPeerBindings, readPeerJson, type PeerSession } from './slack-identities.js';
import { peerInboxMessageMatches, type PeerInboxFilters } from './peer-inbox.js';
import { readWorkDispatchJournal, workDispatchResultBody } from './work-dispatch-journal.js';

export const PEER_MAX_HOPS = 8, PEER_PAIR_LIMIT = 6, PEER_WINDOW_MS = 60_000;
const idSchema = z.string().regex(/^peer-[a-f0-9-]{36}(?![\s\S])/);
const reference = z.string().min(1).max(128).regex(/^[a-zA-Z0-9_.:/#-]+(?![\s\S])/).refine(v => scrubSecrets(v) === v);
export const peerRequestSchema = z.object({
  toAgent: callsignSchema.optional(), channel: z.string().regex(/^[CG][A-Z0-9]{2,32}(?![\s\S])/).optional(),
  kind: z.enum(['task', 'review', 'handoff', 'query', 'social']), text: z.string().trim().min(1).max(12_000),
  refs: z.array(reference).max(32).default([]), threadId: reference.optional(), replyTo: idSchema.optional(),
  work: z.discriminatedUnion('kind', [workPostBodySchema, workStatusBodySchema]).optional(),
}).strict().refine(r => Boolean(r.toAgent) !== Boolean(r.channel))
  .refine(r => !r.work || (r.kind === 'task' && Boolean(r.toAgent) && scrubSecrets(JSON.stringify(r.work)) === JSON.stringify(r.work)));
export type PeerRequest = z.input<typeof peerRequestSchema>;
export const rowSchema = z.object({ id: idSchema, fromAgent: callsignSchema, target: reference, origin: idSchema,
  digest: z.string().regex(/^[a-f0-9]{64}(?![\s\S])/), hopCount: z.number().int().min(1).max(8), threadId: reference, at: z.number().int().nonnegative() }).strict();
type Row = z.infer<typeof rowSchema>;
export type { Row as PeerLedgerRow };
export interface PeerBusOptions {
  bindings?: string; busRoot?: string; runsDir?: string; now?: () => number;
  /** Trusted host broker seams; never selected by a message or a CLI flag. */
  call?: SlackCall; readPolicy?: typeof readSlackDeliveryPolicy;
}
export interface PeerResult {
  status: string; reason?: string; id?: string; origin?: string; hopCount?: number; slack?: string;
  /**
   * `work.status` posts only, on the accepted envelope: whether the job's
   * latest status was recorded in the shared coordination `statuses` table —
   * true when the row was written, false on a definitive refusal (store
   * full), null when the outcome is unknown. The same post-accept effect
   * `UnifiedSendResult.statusRecorded` reports on the local send path; absent
   * on every other body kind.
   */
  statusRecorded?: boolean | null;
  /**
   * `work.status` terminal posts only: distinct live claim-holder wake hints
   * recorded for the job's keys, capped at the fan-out bound. Absent on
   * non-terminal statuses; null when the live claim set could not be read
   * (unknown holders are never reported as none).
   */
  claimHoldersWoken?: number | null;
  /**
   * `work.status` terminal posts only: the full count of distinct live
   * claim-holder identities the job's keys overlap — the fan-out's whole
   * target set before the hint cap, so a `claimHoldersWoken` below it marks
   * a bounded fan-out, never a complete one. Absent and null on the same
   * conditions as `claimHoldersWoken`.
   */
  claimHolders?: number | null;
}

/** The owner rule the shared work-feed projection applies: the job owner's own
 * label, or any label resolving to the same registered identity. An unreadable
 * registry resolves nothing, so only exact label equality can pass — the same
 * answer the feed gives, which means an admitted status can never poison the
 * projection for every reader. */
function peerOwnsFeedJob(owner: string, callsign: string, busRoot: string): boolean {
  if (owner === callsign) return true;
  const registry = readAgentRegistry({ root: busRoot });
  if (registry.status !== 'ok') return false;
  const ownerId = resolveAgent(registry.registry, owner)?.id;
  return ownerId !== undefined && ownerId === resolveAgent(registry.registry, callsign)?.id;
}

export async function sendPeerMessage(input: unknown, session: PeerSession, options: PeerBusOptions = {}): Promise<PeerResult> {
  const parsed = peerRequestSchema.safeParse(input);
  if (!parsed.success) return { status: 'refused', reason: 'invalid-peer-message' };
  const blocked = localWriteGate();
  if (blocked) return blocked;
  let lock: ReturnType<typeof acquireLocalStoreLockWithOutcome>['lock'] = null;
  try {
    const paths = { ...agentnetPaths(), ...options }, now = (options.now ?? Date.now)();
    if (!Number.isSafeInteger(now) || now < 0) return { status: 'refused', reason: 'invalid-clock' };
    const peers = readPeerBindings(paths.bindings), sender = authenticatePeer(peers, session, now), request = parsed.data;
    const recipient = request.toAgent ? peers.find(p => p.callsign === request.toAgent && p.expiresAt > now) : undefined;
    if (request.toAgent && (!recipient || recipient.teamId !== sender.teamId || recipient.callsign === sender.callsign)) return { status: 'refused', reason: 'unknown-peer' };
    // A work.post joins the shared feed projection, which refuses its whole
    // read on an unattributable provider or a duplicate job id — the same
    // poison announceWork guards against. A work.status moves a job the feed
    // already shows, and the projection refuses its whole read on a foreign
    // owner's status. Verify both against the live feed first.
    const work = request.work;
    let statusJob: BusWorkFeedJob | undefined;
    if (work !== undefined) {
      if (work.kind === 'work.post' && work.provider === undefined) {
        const registry = readAgentRegistry({ root: paths.busRoot });
        const identity = registry.status === 'ok' ? resolveAgent(registry.registry, sender.callsign) : undefined;
        if (identity === undefined || runtimeProvider(identity) === undefined) {
          return { status: 'refused', reason: 'work-provider-required' };
        }
      }
      const feed = readBusWorkFeed({ root: paths.busRoot, now: () => now });
      if (feed.status !== 'ok') return { status: 'refused', reason: `work-feed-${feed.status}` };
      if (work.kind === 'work.post') {
        if (feed.jobs.some(job => job.id === work.jobId)) return { status: 'refused', reason: 'work-job-exists' };
      } else {
        const job = feed.jobs.find(candidate => candidate.id === work.jobId);
        if (job === undefined) return { status: 'refused', reason: 'work-job-unknown' };
        if (!peerOwnsFeedJob(job.owner, sender.callsign, paths.busRoot)) {
          return { status: 'refused', reason: 'work-status-not-owner' };
        }
        statusJob = job;
      }
    }
    const policyReader = options.readPolicy ?? (() => {
      const base = readSlackDeliveryPolicy();
      return base && { ...base, config: { ...base.config, ownUserId: sender.userId, ownBotId: sender.botId } };
    }), policy = policyReader();
    if (!policy || policy.config.teamId !== sender.teamId || policy.config.ownUserId !== sender.userId || policy.config.ownBotId !== sender.botId) return { status: 'refused', reason: 'bot-binding-mismatch' };
    const mapping = policy.config.map.find(m => request.channel ? m.channel === request.channel : m.topic === recipient?.topic);
    if (!mapping || !/^[CG]/.test(mapping.channel)) return { status: 'refused', reason: 'unmapped-team-channel' };
    const signal = AbortSignal.timeout(30_000), rawCall = options.call ?? configuredSlackCall(policy.config, signal);
    // Apply the mesh's stricter channel rule again when the broker refreshes its audience.
    const call: SlackCall = async (method, args, credential) => {
      const result = await rawCall(method, args, credential);
      if (method === 'conversations.info') {
        const c = result.channel as Record<string, unknown> | undefined;
        if (!c || (c.is_channel !== true && c.is_group !== true) || c.is_im === true || c.is_mpim === true ||
            c.is_shared !== false || c.is_ext_shared !== false || c.is_pending_ext_shared !== false) throw new Error('peer-channel-unproved');
      }
      return result;
    };
    const audience = await observeSlackAudience(call, mapping.channel);
    if (audience.complete !== true ||
        evaluateSlackAudience(policy.config, policy.teamIdentities, mapping.channel, audience).status !== 'postable' ||
        !audience.members.some(m => m.id === sender.userId) || (recipient && !audience.members.some(m => m.id === recipient.userId))) return { status: 'refused', reason: 'team-audience-unproved' };
    const currentSender = authenticatePeer(readPeerBindings(paths.bindings), session, (options.now ?? Date.now)());
    if (JSON.stringify(sender) !== JSON.stringify(currentSender) || localWriteGate()) return { status: 'refused', reason: 'peer-policy-changed' };
    const directory = join(paths.busRoot, 'agentnet'), file = join(directory, 'coordination.json');
    ensurePrivateDirectory(directory);
    const acquired = acquireLocalStoreLockWithOutcome(join(directory, 'writer.lock'), 0, { anchorPath: paths.busRoot, exactPrivateStorage: true });
    if (acquired.state !== 'acquired') return { status: 'refused', reason: 'peer-store-busy' };
    lock = acquired.lock;
    const rows = existsSync(file) ? z.array(rowSchema).max(1024).parse(readPeerJson(file, paths.busRoot)) : [];
    if (rows.some(r => r.at > now)) return { status: 'refused', reason: 'peer-clock-reversed' };
    const live = rows.filter(r => now - r.at < 86_400_000), target = request.toAgent ?? mapping.channel;
    const parent = request.replyTo ? live.find(r => r.id === request.replyTo) : undefined;
    if (!parent && request.threadId && live.some(r => r.threadId === request.threadId)) return { status: 'refused', reason: 'reply-parent-required' };
    if (request.replyTo && (!parent || (parent.target !== sender.callsign && parent.target !== mapping.channel))) return { status: 'refused', reason: 'invalid-parent' };
    const id = `peer-${randomUUID()}`, origin = parent?.origin ?? id, hopCount = (parent?.hopCount ?? 0) + 1;
    if (hopCount > PEER_MAX_HOPS || live.some(r => r.origin === origin && r.fromAgent === sender.callsign && r.target === target)) {
      const result = appendBusInbox({ id: `peer-escalation-${origin}`, from: 'agentnet', to: 'leaders', priority: 'P1', ttl: 86_400_000,
        body: { kind: 'peer.escalation', origin, reason: 'loop-or-hop-cap' } }, { root: paths.busRoot });
      if (result.status !== 'posted' && result.status !== 'duplicate') throw new Error('peer-escalation-unavailable');
      if (result.status === 'posted') appendNeedsMasonLine(paths.runsDir, `Agentnet loop/hop cap: ${origin}; inspect the agent bus.`);
      return { status: 'escalated', reason: 'loop-or-hop-cap', origin };
    }
    // Channel sends debit every currently eligible recipient pair as well as the channel.
    const eligible = recipient ? [] : peers.filter(p => p.callsign !== sender.callsign &&
      p.expiresAt > now && p.teamId === sender.teamId && audience.members.some(m => m.id === p.userId));
    const targets = recipient ? [recipient.callsign] : [target, ...eligible.map(p => p.callsign)];
    if (targets.some(t => live.filter(r => r.fromAgent === sender.callsign && r.target === t && now - r.at < PEER_WINDOW_MS).length >= PEER_PAIR_LIMIT)) return { status: 'refused', reason: 'pair-rate-limit' };
    if (live.length + targets.length > 1024) return { status: 'refused', reason: 'peer-store-full' };
    const threadId = parent?.threadId ?? request.threadId ?? origin;
    if (parent && request.threadId && request.threadId !== parent.threadId) return { status: 'refused', reason: 'thread-mismatch' };
    const slackThread = parseSlackThreadRef(threadId);
    if (threadId.startsWith('slack:') && (!slackThread || slackThread.teamId !== sender.teamId || slackThread.channelId !== mapping.channel)) return { status: 'refused', reason: 'foreign-thread' };
    const message = { fromAgent: sender.callsign, ...(recipient ? { toAgent: recipient.callsign } : { channel: mapping.channel }),
      kind: request.kind, text: scrubSecrets(request.text), refs: request.refs, threadId, origin, hopCount,
      // The validated parent citation lands on the wire: `peers read
      // --reply-to` answers "who answered envelope X" the way every other
      // bus read's reply-citation filter does, instead of leaving readers
      // to infer the parent from the shared threadId/origin alone.
      ...(parent === undefined ? {} : { replyTo: parent.id }) };
    const envelope = { id, from: sender.callsign, to: recipient?.callsign ?? mapping.topic, priority: 'P2' as const,
      ttl: 86_400_000, body: request.work ?? { kind: 'peer.message', peer: message } };
    const digest = createHash('sha256').update(JSON.stringify(envelope)).digest('hex');
    const row: Row = { id, fromAgent: sender.callsign, target, origin, hopCount, threadId, at: now, digest };
    // Reserve before publication. A crash may consume capacity, never allow a duplicate send.
    writePrivateFileAtomic(file, JSON.stringify([...live, ...targets.map(t => ({ ...row, target: t }))]));
    const posted = appendBusInbox(envelope, { root: paths.busRoot, now: () => now });
    if (posted.status !== 'posted') return { status: 'refused', reason: 'peer-bus-unavailable' };
    releaseLocalStoreLock(lock); lock = null;
    // An accepted peer work.status runs the same post-accept effects the local
    // send verb runs: the coordination `statuses` record on the newly-posted
    // envelope, and on a terminal status the claim-holder wake fan-out, so a
    // peer-announced job's lifecycle stays visible after feed retention and
    // its claim holders learn it ended. Both are best-effort like the local
    // path — a store fault reports unknown and never fails the accepted post.
    // The poster's callsign resolves through the same identity registry the
    // feed owner check used; an unresolvable callsign (or unreadable registry)
    // skips only its exact owner label, never a guessed identity.
    const workStatusFx: Pick<PeerResult, 'statusRecorded' | 'claimHoldersWoken' | 'claimHolders'> = {};
    if (work?.kind === 'work.status' && statusJob !== undefined) {
      workStatusFx.statusRecorded = recordWorkStatusCoordination({ jobId: statusJob.id,
        owner: statusJob.owner, provider: statusJob.provider, repo: statusJob.repo,
        claimKeys: statusJob.claimKeys, status: work.status },
        { root: paths.busRoot, now: () => now });
      if (WORK_TERMINAL_STATUSES.has(work.status)) {
        try {
          const registryRead = readAgentRegistry({ root: paths.busRoot });
          const registry = registryRead.status === 'ok' ? registryRead.registry : null;
          const poster = { identityId: registry === null ? null : resolveAgent(registry, sender.callsign)?.id ?? null,
            label: sender.callsign, from: sender.callsign };
          const fanout = signalWorkClaimHolders(statusJob, poster, registry, id,
            { root: paths.busRoot, runsRoot: paths.runsDir, now: () => now });
          workStatusFx.claimHoldersWoken = fanout === null ? null : fanout.woken;
          workStatusFx.claimHolders = fanout === null ? null : fanout.holders;
        } catch {
          workStatusFx.claimHoldersWoken = null;
          workStatusFx.claimHolders = null;
        }
      }
    }
    // The generic Slack drain refuses peer.message. Only this bound broker may adapt it.
    if (!policy.confirmedByMason) return { status: 'drafted', id, origin, hopCount, slack: 'approval-required', ...workStatusFx };
    const delivery = await deliverSlackEnvelope({ ...envelope, to: mapping.topic,
      body: { kind: 'note', text: JSON.stringify(request.work ?? message), thread: threadId } }, { ...policy, call, signal,
      stateRoot: join(directory, 'slack'), readPolicy: () => {
        try {
          const latestPolicy = policyReader();
          const bindings = readPeerBindings(paths.bindings), at = (options.now ?? Date.now)();
          const fresh = authenticatePeer(bindings, session, at);
          // A debited binding revoked, replaced or expired mid-flight cancels the post; the audience is never narrowed.
          for (const bound of recipient ? [recipient] : eligible) {
            if (!bindings.some(p => JSON.stringify(p) === JSON.stringify(bound) && p.expiresAt > at)) return undefined;
          }
          if (JSON.stringify(fresh) !== JSON.stringify(sender) || localWriteGate()) return undefined;
          return latestPolicy;
        } catch { return undefined; }
      } });
    return { status: 'posted', id, origin, hopCount, slack: delivery.status, ...workStatusFx };
  } catch { return { status: 'refused', reason: 'peer-state-or-transport-unavailable' }; }
  finally { releaseLocalStoreLock(lock); }
}

/** The sessioned read's own coverage of the coordination ledger — the same
 * 'missing'|'available'|'unavailable' `readPeerLedgerRows` reports
 * fleet-wide, kept local because peer-ledger already imports this module's
 * `rowSchema` and a shared call would cycle. 'missing' is a verified-absent
 * ledger; 'unavailable' means the file exists but fails the same custody,
 * shape or bound checks `sendPeerMessage` applies — the failure that leaves
 * every non-work.result admission unprovable. */
function readCoordinationLedger(busRoot: string): { status: 'missing' | 'available' | 'unavailable'; rows: Row[] } {
  const file = join(busRoot, 'agentnet', 'coordination.json');
  try {
    if (!existsSync(file)) return { status: 'missing', rows: [] };
    return { status: 'available',
      rows: z.array(rowSchema).max(1024).parse(readPeerJson(file, busRoot)) };
  } catch { return { status: 'unavailable', rows: [] }; }
}

/**
 * The admission inputs one peer-inbox read resolves once: the authenticated
 * peer, the coordination ledger's coverage, the dispatch journal's coverage
 * and the shared per-receipt admission predicate. The page read and the
 * `--matched` count share this loader, so a total can never disagree with
 * the page it summarizes about what counts as admitted.
 */
function peerInboxAdmission(session: PeerSession, options: PeerBusOptions) {
  const paths = { ...agentnetPaths(), ...options }, now = (options.now ?? Date.now)();
  const peer = authenticatePeer(readPeerBindings(paths.bindings), session, now);
  const ledger = readCoordinationLedger(paths.busRoot);
  const journal = readWorkDispatchJournal(paths.busRoot);
  // The shared peer-inbox admission rule `probePeerInbox` and the unified
  // inbox's peer-inbox source apply — this read keeps its own sessioned
  // store reads but the matching itself lives in `peer-inbox-admission`,
  // narrowed to the authenticated peer's callsign, so the three surfaces
  // can never disagree on what counts as admitted.
  const admission = buildPeerInboxAdmission({
    callsigns: new Set([peer.callsign]), ledgerRows: ledger.rows,
    dispatched: new Map(journal.receipts.map(receipt => [receipt.receiptId, receipt])),
    nowMs: now,
  });
  const admitted = (receipt: BusInboxReceipt): boolean => {
    const original = receipt.originalEnvelope;
    return original !== undefined && peerInboxAdmittedCallsigns(original, receipt.receivedAt,
      admission, dispatch => JSON.stringify(workDispatchResultBody(dispatch))).length > 0;
  };
  return { paths, now, ledger, journal, admitted, callsign: peer.callsign };
}

/** Raw bus labels are never identities. Only matching private admission receipts are peers. */
export function readPeerInbox(session: PeerSession, after = 0, options: PeerBusOptions = {}) {
  const { paths, now, ledger, journal, admitted, callsign } = peerInboxAdmission(session, options);
  const page = scanBusInboxPage(after, 100, { root: paths.busRoot, now: () => now, includeOriginalEnvelope: true });
  if (page.status !== 'ok') return { ...page, callsign, workResults: journal.status, coordination: ledger.status };
  // The coordination ledger is the admission proof for every non-work.result
  // peer message; unreadable, the admitted set is unprovable, so the read
  // answers 'unavailable' — the verdict `probePeerInbox` and the unified
  // inbox's peer-inbox source give — rather than serving journal-admitted
  // mail alone or throwing past the CLI's typed refusal. An unreadable
  // journal still degrades to `workResults` coverage: it proves only the
  // work.result half, so the ledger-admitted page stays servable.
  if (ledger.status === 'unavailable') {
    return { status: 'unavailable' as const, callsign, workResults: journal.status, coordination: ledger.status };
  }
  const messages = page.messages.filter(admitted)
    .map(({ cursor, receivedAt, envelope }) => ({ cursor, receivedAt, envelope }));
  return { ...page, callsign, messages, workResults: journal.status, coordination: ledger.status };
}

export type PeerInboxMatchCount =
  | { status: 'ok'; matched: number }
  | { status: 'invalid' | 'unavailable' | 'retryable' | 'full' | 'conflict' };

/**
 * The true filtered total `peers read --matched` reports: every live retained
 * receipt after `after` that the session's admission proofs AND the shared
 * post-admission filters keep — a bounded page walk under the identical
 * admission predicate the page read applies, so the count can never
 * disagree with the page it summarizes. A scan that fails mid-walk answers
 * its own status and the caller reports `matched` unknown, never an invented
 * count. An unreadable coordination ledger or dispatch journal leaves part of
 * the admission proof unprovable, so the count answers 'unavailable' rather
 * than silently undercounting; a verified-missing store proves nothing was
 * published through it and counts exactly.
 */
export function countPeerInboxMatches(session: PeerSession, after: number,
  filters: PeerInboxFilters, options: PeerBusOptions = {}): PeerInboxMatchCount {
  if (!Number.isSafeInteger(after) || after < 0) return { status: 'invalid' };
  const { paths, now, ledger, journal, admitted } = peerInboxAdmission(session, options);
  if (ledger.status === 'unavailable' || journal.status === 'unavailable') return { status: 'unavailable' };
  let cursor = after, matched = 0;
  // The page-walk bound the local bus count reads apply: the store's own
  // ceiling plus the extra page a full final page needs.
  for (let page = 0; page <= Math.ceil(BUS_INBOX_MAX_MESSAGES / BUS_INBOX_MAX_READ); page += 1) {
    const result = scanBusInboxPage(cursor, BUS_INBOX_MAX_READ,
      { root: paths.busRoot, now: () => now, includeOriginalEnvelope: true });
    if (result.status !== 'ok') return { status: result.status };
    for (const receipt of result.messages) {
      if (!admitted(receipt)) continue;
      const { cursor: rowCursor, receivedAt, envelope } = receipt;
      if (peerInboxMessageMatches({ cursor: rowCursor, receivedAt, envelope }, filters)) matched += 1;
    }
    if (result.messages.length < BUS_INBOX_MAX_READ || result.nextCursor <= cursor) break;
    cursor = result.nextCursor;
  }
  return { status: 'ok', matched };
}
