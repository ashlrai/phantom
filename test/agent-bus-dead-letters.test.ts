import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import type { BusEnvelope } from '../src/core/fleet/bus-envelope.js';
import { registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import { readBusDeadLetters } from '../src/core/agents/bus-dead-letters.js';
import { runAgentsBusUnified } from '../src/cli/agents-bus-unified.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function setup(at = 1_000) {
  const base = mkdtempSync(join(tmpdir(), 'bus-dead-letters-'));
  dirs.push(base);
  const clock = { now: at };
  return { root: join(base, 'fleet'), now: () => clock.now, clock };
}

function register(root: string, ...handles: string[]): void {
  for (const handle of handles) {
    expect(registerAgentIdentity({ handle }, { root }).status).toBe('created');
  }
}

/** The sink's wire body (bus-transport-file `createFileDeadLetterSink`): a
 * protocol status whose payload carries the deadLetter summary, the
 * payloadDropped flag and the kept original transport envelope or null. */
const deadLetterBody = (over: { id?: string; from?: string; to?: string; kind?: string;
    reason?: string; priority?: string; attempts?: number; payloadDropped?: boolean;
    withPayload?: boolean; bare?: boolean; bogusReason?: boolean; envelopeBody?: unknown } = {}) => ({
  protocol: { version: 1, kind: 'status' },
  correlation_id: 'corr-dead-1',
  payload: {
    ...(over.bare === true ? {} : {
      deadLetter: {
        id: over.id ?? 'orig-env-1', from: over.from ?? 'agent:nova', to: over.to ?? 'agent:atlas',
        kind: over.kind ?? 'task', priority: over.priority ?? 'P1', correlationId: 'corr-dead-1',
        reason: over.bogusReason === true ? 'mystery' : over.reason ?? 'exhausted', deadLetteredAt: 1_000,
        attempts: Array.from({ length: over.attempts ?? 2 }, (_, i) => ({
          attempt: i + 1, transport: 'fake-transport', outcome: 'retryable', at: 900 - i,
        })),
      },
    }),
    payloadDropped: over.payloadDropped ?? false,
    envelope: over.withPayload === false || over.bare === true ? null : {
      id: over.id ?? 'orig-env-1', from: over.from ?? 'agent:nova', to: over.to ?? 'agent:atlas',
      kind: over.kind ?? 'task', priority: over.priority ?? 'P1',
      body: over.envelopeBody ?? { kind: 'work', text: 'fake lost work' },
      correlationId: 'corr-dead-1', ttlMs: 3_600_000,
    },
  },
});

const postLetter = (options: ReturnType<typeof setup>, id: string, body: unknown,
  extra: Partial<BusEnvelope> = {}) => {
  const posted = appendBusInbox({ id, from: 'bus-router', to: 'bus.dead-letter',
    priority: 'P1', ttl: 120_000, body: body as BusEnvelope['body'], ...extra },
    { root: options.root, now: options.now });
  expect(posted.status).toBe('posted');
};

const ok = (result: ReturnType<typeof readBusDeadLetters>) => {
  expect(result.status).toBe('ok');
  if (result.status !== 'ok') throw new Error('unreachable');
  return result;
};

describe('readBusDeadLetters', () => {
  it('lists every live dead letter fleet-wide with its parsed report', () => {
    const options = setup();
    register(options.root, 'atlas', 'nova', 'ghost');
    postLetter(options, 'dl-p0', deadLetterBody({ to: 'agent:atlas', reason: 'no-route', attempts: 0 }), { priority: 'P0' });
    postLetter(options, 'dl-alias', deadLetterBody({ id: 'orig-2', to: 'agent:ghost', kind: 'review' }));
    postLetter(options, 'dl-bare', deadLetterBody({ bare: true }));
    postLetter(options, 'dl-bogus', deadLetterBody({ id: 'orig-4', reason: undefined, bogusReason: true }));
    // Ordinary mail is never a dead letter.
    appendBusInbox({ id: 'plain', from: 'agent:nova', to: 'agent:atlas', priority: 'P1', ttl: 60_000,
      body: { kind: 'note', text: 'hi' } }, { root: options.root, now: options.now });

    const result = ok(readBusDeadLetters({ root: options.root, now: options.now }));
    expect(result.source).toBe('available');
    expect(result.matched).toBe(4);
    expect(result.omitted).toBe(0);
    expect(result.truncated).toBe(false);
    // Claim order: the P0 letter first, then cursor order.
    expect(result.letters.map(item => item.id)).toEqual(['dl-p0', 'dl-alias', 'dl-bare', 'dl-bogus']);
    expect(result.letters[0]).toMatchObject({
      originalId: 'orig-env-1', to: 'agent:atlas', from: 'agent:nova', fromAgent: 'nova',
      kind: 'task', reason: 'no-route', reasonKind: 'no-route', attempts: 0,
      payloadDropped: false, priority: 'P0' });
    expect(result.letters[0]!.summary).toContain('dead letter no-route');
    expect(result.letters[0]!.summary).toContain('agent:nova → agent:atlas');
    expect(result.letters[1]).toMatchObject({ id: 'dl-alias', originalId: 'orig-2',
      to: 'agent:ghost', kind: 'review', attempts: 2, reasonKind: 'exhausted' });
    // A body the defensive read cannot parse still lists — facts stay null,
    // the classified reason is 'other', never a guessed value.
    expect(result.letters[2]).toMatchObject({ id: 'dl-bare', originalId: null, to: null, from: null,
      fromAgent: null, kind: null, reason: null, reasonKind: 'other', attempts: null,
      payloadDropped: false });
    expect(result.letters[2]!.summary).toBe('dead letter');
    // A recorded reason outside the closed set classifies as 'other' but
    // keeps its verbatim string.
    expect(result.letters[3]).toMatchObject({ id: 'dl-bogus', reason: 'mystery', reasonKind: 'other' });
    for (const item of result.letters) {
      expect(Date.parse(item.expiresAt)).toBeGreaterThan(Date.parse(item.ts));
    }
  });

  it('filters by reason, sender, recipient, channel, topic, kind, id, contains and time', () => {
    const options = setup();
    register(options.root, 'atlas', 'nova', 'ghost');
    postLetter(options, 'dl-a', deadLetterBody({ id: 'orig-a', from: 'agent:nova', to: 'agent:atlas', reason: 'exhausted' }));
    postLetter(options, 'dl-b', deadLetterBody({ id: 'orig-b', from: 'agent:ghost', to: 'group:eng:alerts', reason: 'expired', kind: 'note' }));
    postLetter(options, 'dl-c', deadLetterBody({ id: 'orig-c', from: 'agent:nova', to: 'agent:ghost', reason: 'no-route', payloadDropped: true, withPayload: false }));

    const base = { root: options.root, now: options.now };
    expect(ok(readBusDeadLetters({ ...base, reason: 'expired' })).letters.map(i => i.id)).toEqual(['dl-b']);
    expect(ok(readBusDeadLetters({ ...base, reason: 'other' })).matched).toBe(0);
    // --from resolves the original sender through the registry: agent:nova's
    // letters are dl-a and dl-c; ghost's is dl-b.
    expect(ok(readBusDeadLetters({ ...base, from: 'nova' })).letters.map(i => i.id)).toEqual(['dl-a', 'dl-c']);
    expect(ok(readBusDeadLetters({ ...base, from: 'agent:ghost' })).letters.map(i => i.id)).toEqual(['dl-b']);
    expect(ok(readBusDeadLetters({ ...base, excludeFrom: 'nova' })).letters.map(i => i.id)).toEqual(['dl-b']);
    // --to resolves the original recipient the same way.
    expect(ok(readBusDeadLetters({ ...base, to: 'atlas' })).letters.map(i => i.id)).toEqual(['dl-a']);
    // --channel keeps reports whose original recipient is a room address.
    expect(ok(readBusDeadLetters({ ...base, channel: 'eng' })).letters.map(i => i.id)).toEqual(['dl-b']);
    // --topic keeps reports whose original recipient is a well-formed
    // group:<room>:<topic> address carrying that exact topic component —
    // dl-b's group:eng:alerts matches 'alerts' across every room, while the
    // room name itself, an agent address and a bare group:<room> never do.
    expect(ok(readBusDeadLetters({ ...base, topic: 'alerts' })).letters.map(i => i.id)).toEqual(['dl-b']);
    expect(ok(readBusDeadLetters({ ...base, topic: 'eng' })).matched).toBe(0);
    expect(ok(readBusDeadLetters({ ...base, topic: 'missing' })).matched).toBe(0);
    // --channel and --topic compose into one room AND one topic.
    expect(ok(readBusDeadLetters({ ...base, channel: 'eng', topic: 'alerts' })).letters.map(i => i.id)).toEqual(['dl-b']);
    expect(ok(readBusDeadLetters({ ...base, channel: 'ops', topic: 'alerts' })).matched).toBe(0);
    // --body-kind keeps the original envelope kind.
    expect(ok(readBusDeadLetters({ ...base, bodyKind: 'note' })).letters.map(i => i.id)).toEqual(['dl-b']);
    // --id matches the letter's own wire id or the original's.
    expect(ok(readBusDeadLetters({ ...base, id: 'dl-c' })).letters.map(i => i.id)).toEqual(['dl-c']);
    expect(ok(readBusDeadLetters({ ...base, id: 'orig-b' })).letters.map(i => i.id)).toEqual(['dl-b']);
    // --contains matches the report facts, never the routing labels or ids.
    expect(ok(readBusDeadLetters({ ...base, contains: 'payload dropped' })).letters.map(i => i.id)).toEqual(['dl-c']);
    expect(ok(readBusDeadLetters({ ...base, contains: 'orig-a' })).matched).toBe(0);
    expect(ok(readBusDeadLetters({ ...base, contains: 'no-route' })).letters.map(i => i.id)).toEqual(['dl-c']);
    // --since/--before bound the letter's receipt time.
    options.clock.now += 60_000;
    postLetter(options, 'dl-d', deadLetterBody({ id: 'orig-d' }));
    const cutoff = options.clock.now;
    expect(ok(readBusDeadLetters({ ...base, since: cutoff })).letters.map(i => i.id)).toEqual(['dl-d']);
    expect(ok(readBusDeadLetters({ ...base, before: cutoff })).letters.map(i => i.id)).toEqual(['dl-a', 'dl-b', 'dl-c']);
    // --priority keeps the letter's own band.
    expect(ok(readBusDeadLetters({ ...base, priority: 'P0' })).matched).toBe(0);
  });

  it('filters by claim-key overlap on the retained ORIGINAL envelope body', () => {
    const options = setup();
    register(options.root, 'atlas', 'nova');
    // A work.post body declaring two claim keys — the same evidence a live
    // work.post envelope carries, retained inside the letter's payload.
    postLetter(options, 'dl-post', deadLetterBody({ id: 'orig-post',
      envelopeBody: { kind: 'work.post', text: 'lost announcement',
        claimKeys: ['repo:acme/app', 'path:acme/app:src/**'] } }));
    // A work.claim body's own claimKey — single-key evidence.
    postLetter(options, 'dl-claim', deadLetterBody({ id: 'orig-claim',
      envelopeBody: { kind: 'work.claim', claimKey: 'queue:job-9', text: 'lost claim' } }));
    // A work.result body's own claimKey under a different repo.
    postLetter(options, 'dl-result', deadLetterBody({ id: 'orig-result',
      envelopeBody: { kind: 'work.result', claimKey: 'repo:other/repo', outcome: 'complete' } }));
    // The default retained body declares no claim keys — never matches.
    postLetter(options, 'dl-keyless', deadLetterBody({ id: 'orig-keyless' }));
    // A dropped payload kept no envelope — unknown stays out, never a match.
    postLetter(options, 'dl-dropped', deadLetterBody({ id: 'orig-dropped',
      payloadDropped: true, withPayload: false }));
    // A body the report cannot parse keeps no provable retained body either.
    postLetter(options, 'dl-bare', deadLetterBody({ bare: true }));

    const base = { root: options.root, now: options.now };
    const ids = (key: string) => ok(readBusDeadLetters({ ...base, key })).letters.map(i => i.id);
    // A repo: query overlaps declared repo: AND path: keys in that repo.
    expect(ids('repo:acme/app')).toEqual(['dl-post']);
    // A path: query overlaps a declared path: glob in the same repo.
    expect(ids('path:acme/app:src/components/Button.tsx')).toEqual(['dl-post']);
    // Same-kind keys only otherwise: queue: never crosses to repo:.
    expect(ids('queue:job-9')).toEqual(['dl-claim']);
    expect(ids('repo:other/repo')).toEqual(['dl-result']);
    // A well-formed key nothing declares is an honest empty match.
    expect(ids('pr:acme/app#7')).toEqual([]);
    // Filters compose: --to still narrows inside the key match.
    expect(ok(readBusDeadLetters({ ...base, key: 'repo:acme/app', to: 'atlas' })).matched).toBe(1);
    // Malformed values are invalid reads, never widened or empty pages.
    for (const bad of ['bogus', 'repo:', 'queue:has space', '', 'repo:bad key/name']) {
      expect(readBusDeadLetters({ ...base, key: bad }), bad).toMatchObject({ status: 'invalid' });
    }
  });

  it('filters by the job id the retained ORIGINAL envelope body names', () => {
    const options = setup();
    register(options.root, 'atlas', 'nova');
    // The feed jobId citation kinds: work.post, work.result and wake.
    postLetter(options, 'dl-post', deadLetterBody({ id: 'orig-post',
      envelopeBody: { kind: 'work.post', jobId: 'RQ-100', text: 'lost announcement' } }));
    postLetter(options, 'dl-result', deadLetterBody({ id: 'orig-result',
      envelopeBody: { kind: 'work.result', jobId: 'RQ-200', outcome: 'failed' } }));
    postLetter(options, 'dl-wake', deadLetterBody({ id: 'orig-wake',
      envelopeBody: { kind: 'wake', jobId: 'RQ-300' } }));
    // A job:<id> thread label on a note body cites the same job.
    postLetter(options, 'dl-note', deadLetterBody({ id: 'orig-note',
      envelopeBody: { kind: 'note', thread: 'job:RQ-100', text: 'lost note' } }));
    // A worker-handoff taskId cites its fleet job the same way.
    postLetter(options, 'dl-handoff', deadLetterBody({ id: 'orig-handoff',
      envelopeBody: { kind: 'worker-handoff', taskId: 'RQ-HANDOFF-1', prompt: 'pick up' } }));
    // No job citation — never matches.
    postLetter(options, 'dl-keyless', deadLetterBody({ id: 'orig-keyless' }));
    // A dropped payload kept no envelope — unknown stays out, never a match.
    postLetter(options, 'dl-dropped', deadLetterBody({ id: 'orig-dropped',
      payloadDropped: true, withPayload: false }));
    // A body the report cannot parse keeps no provable retained body either.
    postLetter(options, 'dl-bare', deadLetterBody({ bare: true }));

    const base = { root: options.root, now: options.now };
    const ids = (job: string) => ok(readBusDeadLetters({ ...base, job })).letters.map(i => i.id);
    // work.post's jobId and the note's job:<id> thread label both cite RQ-100.
    expect(ids('RQ-100')).toEqual(['dl-post', 'dl-note']);
    expect(ids('RQ-200')).toEqual(['dl-result']);
    expect(ids('RQ-300')).toEqual(['dl-wake']);
    expect(ids('RQ-HANDOFF-1')).toEqual(['dl-handoff']);
    // A well-formed id nothing cites is an honest empty match, and the
    // job:<id> bucket spelling is not itself a job id — exact match only.
    expect(ids('RQ-999')).toEqual([]);
    expect(ids('job:RQ-100')).toEqual([]);
    // Filters compose: --to still narrows inside the job match.
    expect(ok(readBusDeadLetters({ ...base, job: 'RQ-100', to: 'atlas' })).matched).toBe(2);
    // Malformed values are invalid reads, never widened or empty pages.
    for (const bad of ['has space', '', 'x'.repeat(129)]) {
      expect(readBusDeadLetters({ ...base, job: bad }), bad).toMatchObject({ status: 'invalid' });
    }
  });

  it('filters by thread label, reply citation and result outcome on the retained ORIGINAL body', () => {
    const options = setup();
    register(options.root, 'atlas', 'nova');
    // The v2 thread label lives on note/context bodies only — a work.post
    // body's own thread field is never read by busBodyThread.
    postLetter(options, 'dl-note', deadLetterBody({ id: 'orig-note',
      envelopeBody: { kind: 'note', thread: 'ops-alerts', text: 'lost note' } }));
    postLetter(options, 'dl-context', deadLetterBody({ id: 'orig-context',
      envelopeBody: { kind: 'context', thread: 'ops-alerts', text: 'lost context' } }));
    postLetter(options, 'dl-post', deadLetterBody({ id: 'orig-post',
      envelopeBody: { kind: 'work.post', thread: 'ops-alerts', jobId: 'RQ-1', text: 'lost post' } }));
    // Any body's own inReplyTo field cites exactly; the replyTo alias is
    // a different property and never counts.
    postLetter(options, 'dl-reply', deadLetterBody({ id: 'orig-reply',
      envelopeBody: { kind: 'note', inReplyTo: 'env-parent-1', text: 'lost reply' } }));
    postLetter(options, 'dl-alias', deadLetterBody({ id: 'orig-alias',
      envelopeBody: { kind: 'note', replyTo: 'env-parent-1', text: 'lost alias' } }));
    // work.result bodies carry the outcome; a work.release body's
    // released/completed vocabulary is a different kind entirely.
    postLetter(options, 'dl-failed', deadLetterBody({ id: 'orig-failed',
      envelopeBody: { kind: 'work.result', outcome: 'failed', jobId: 'RQ-2' } }));
    postLetter(options, 'dl-complete', deadLetterBody({ id: 'orig-complete',
      envelopeBody: { kind: 'work.result', outcome: 'complete' } }));
    postLetter(options, 'dl-release', deadLetterBody({ id: 'orig-release',
      envelopeBody: { kind: 'work.release', outcome: 'complete' } }));
    // No provable fields — a keyless body, a dropped payload and an
    // unparseable report all stay out of every body-derived match.
    postLetter(options, 'dl-keyless', deadLetterBody({ id: 'orig-keyless' }));
    postLetter(options, 'dl-dropped', deadLetterBody({ id: 'orig-dropped',
      payloadDropped: true, withPayload: false }));
    postLetter(options, 'dl-bare', deadLetterBody({ bare: true }));

    const base = { root: options.root, now: options.now };
    const ids = (filter: { thread?: string; inReplyTo?: string; result?: 'reserved' | 'admitted' | 'complete' | 'failed' }) =>
      ok(readBusDeadLetters({ ...base, ...filter })).letters.map(i => i.id);
    // --thread keeps note/context bodies carrying the label, claim order
    // is cursor order inside one band.
    expect(ids({ thread: 'ops-alerts' })).toEqual(['dl-note', 'dl-context']);
    expect(ids({ thread: 'job:RQ-1' })).toEqual([]);
    // --in-reply-to is the own-property exact match — the replyTo alias
    // body never lists.
    expect(ids({ inReplyTo: 'env-parent-1' })).toEqual(['dl-reply']);
    expect(ids({ inReplyTo: 'env-parent' })).toEqual([]);
    // --result keeps work.result bodies reporting that outcome; the
    // release body's 'complete' is not a result outcome.
    expect(ids({ result: 'failed' })).toEqual(['dl-failed']);
    expect(ids({ result: 'complete' })).toEqual(['dl-complete']);
    expect(ids({ result: 'reserved' })).toEqual([]);
    // Filters compose: --to still narrows inside the thread match.
    expect(ok(readBusDeadLetters({ ...base, thread: 'ops-alerts', to: 'atlas' })).matched).toBe(2);
    // Malformed values are invalid reads, never widened or empty pages.
    for (const bad of ['has space', '', 'x'.repeat(129)]) {
      expect(readBusDeadLetters({ ...base, thread: bad }), `thread ${bad}`).toMatchObject({ status: 'invalid' });
      expect(readBusDeadLetters({ ...base, inReplyTo: bad }), `inReplyTo ${bad}`).toMatchObject({ status: 'invalid' });
    }
    for (const bad of ['bogus', 'FAILED', '']) {
      expect(readBusDeadLetters({ ...base, result: bad as never }), `result ${bad}`).toMatchObject({ status: 'invalid' });
    }
  });

  it('filters by repo scope on the retained ORIGINAL envelope body', () => {
    const options = setup();
    register(options.root, 'atlas', 'nova');
    // A work.post body's own repo slug — the match is case-insensitive.
    postLetter(options, 'dl-post', deadLetterBody({ id: 'orig-post',
      envelopeBody: { kind: 'work.post', jobId: 'RQ-1', repo: 'Acme/App', text: 'lost announcement' } }));
    // Repo-scoped claim keys on claim bodies name the same repo — a
    // repo: key and a path: key both scope to it.
    postLetter(options, 'dl-repo-key', deadLetterBody({ id: 'orig-repo-key',
      envelopeBody: { kind: 'work.claim', claimKey: 'repo:acme/app', text: 'lost claim' } }));
    postLetter(options, 'dl-path-key', deadLetterBody({ id: 'orig-path-key',
      envelopeBody: { kind: 'work.claim', claimKey: 'path:acme/app:src/**', text: 'lost path claim' } }));
    // A queue: key names no repo and never matches.
    postLetter(options, 'dl-queue', deadLetterBody({ id: 'orig-queue',
      envelopeBody: { kind: 'work.claim', claimKey: 'queue:job-9', text: 'lost queue claim' } }));
    // A work.post announced for a different repo never matches.
    postLetter(options, 'dl-other', deadLetterBody({ id: 'orig-other',
      envelopeBody: { kind: 'work.post', repo: 'other/repo', text: 'lost other post' } }));
    // No repo evidence — a keyless body, a dropped payload and an
    // unparseable report all stay out of the repo match.
    postLetter(options, 'dl-keyless', deadLetterBody({ id: 'orig-keyless' }));
    postLetter(options, 'dl-dropped', deadLetterBody({ id: 'orig-dropped',
      payloadDropped: true, withPayload: false }));
    postLetter(options, 'dl-bare', deadLetterBody({ bare: true }));

    const base = { root: options.root, now: options.now };
    const ids = (repo: string) => ok(readBusDeadLetters({ ...base, repo })).letters.map(i => i.id);
    // The work.post's own repo slug matches case-insensitively, and the
    // repo:/path: claim keys scope to the same repo — claim order is
    // cursor order inside one band.
    expect(ids('acme/app')).toEqual(['dl-post', 'dl-repo-key', 'dl-path-key']);
    expect(ids('ACME/APP')).toEqual(['dl-post', 'dl-repo-key', 'dl-path-key']);
    expect(ids('other/repo')).toEqual(['dl-other']);
    // A well-formed slug nothing scopes to is an honest empty match.
    expect(ids('missing/repo')).toEqual([]);
    // Filters compose: --to still narrows inside the repo match.
    expect(ok(readBusDeadLetters({ ...base, repo: 'acme/app', to: 'atlas' })).matched).toBe(3);
    // Malformed values are invalid reads, never widened or empty pages.
    for (const bad of ['bogus', 'repo:', 'has space', '', 'a/b/c', 'repo:bad key/name']) {
      expect(readBusDeadLetters({ ...base, repo: bad }), bad).toMatchObject({ status: 'invalid' });
    }
  });

  it('keeps only the --to agent and --with peer exchange on the ORIGINAL endpoints, either direction', () => {
    const options = setup();
    register(options.root, 'atlas', 'nova', 'ghost');
    // The exchange's two legs: peer -> agent and agent -> peer.
    postLetter(options, 'dl-in', deadLetterBody({ id: 'orig-in', from: 'agent:nova', to: 'agent:atlas' }));
    postLetter(options, 'dl-out', deadLetterBody({ id: 'orig-out', from: 'agent:atlas', to: 'agent:nova' }));
    // Same recipient, third-party sender: not the exchange.
    postLetter(options, 'dl-third', deadLetterBody({ id: 'orig-third', from: 'agent:ghost', to: 'agent:atlas' }));
    // A room-addressed report: a group: address is never an identity label.
    postLetter(options, 'dl-room', deadLetterBody({ id: 'orig-room', from: 'agent:nova', to: 'group:eng:alerts' }));
    // A report proving no original endpoints never lists under --with.
    postLetter(options, 'dl-bare', deadLetterBody({ bare: true }));

    const base = { root: options.root, now: options.now };
    // Both legs of the atlas<->nova exchange list; claim order is cursor
    // order inside one priority band.
    expect(ok(readBusDeadLetters({ ...base, to: 'atlas', with: 'nova' })).letters.map(i => i.id))
      .toEqual(['dl-in', 'dl-out']);
    // Refs resolve through the registry like every bus sender filter —
    // handle, agent: address and alias spellings name the same exchange.
    expect(ok(readBusDeadLetters({ ...base, to: 'agent:atlas', with: 'agent:nova' })).matched).toBe(2);
    // The pairwise replaces the --to recipient predicate, so the agent's
    // own outbound leg lists even though its ORIGINAL recipient is the
    // peer — `--to atlas` alone would never show it.
    expect(ok(readBusDeadLetters({ ...base, to: 'atlas' })).letters.map(i => i.id))
      .toEqual(['dl-in', 'dl-third']);
    // The pairwise names whichever peer the exchange is with: atlas<->ghost
    // keeps the third-party leg that `--to atlas --with nova` excluded.
    expect(ok(readBusDeadLetters({ ...base, to: 'atlas', with: 'ghost' })).letters.map(i => i.id))
      .toEqual(['dl-third']);
    // A peer nothing pairs with is an honest empty match — an unresolvable
    // ref keeps exact-label matching and never widens.
    expect(ok(readBusDeadLetters({ ...base, to: 'atlas', with: 'phantom' })).matched).toBe(0);
    // --from still composes on the ORIGINAL sender inside the exchange.
    expect(ok(readBusDeadLetters({ ...base, to: 'atlas', with: 'nova', from: 'atlas' })).letters.map(i => i.id))
      .toEqual(['dl-out']);
    // --with requires --to: with no addressed agent there is no exchange
    // for the peer to pair with — invalid before any store read.
    expect(readBusDeadLetters({ ...base, with: 'nova' }))
      .toMatchObject({ status: 'invalid' });
    expect(readBusDeadLetters({ ...base, to: 'atlas', with: 'has space' }))
      .toMatchObject({ status: 'invalid' });
  });

  it('caps the page at --limit while matched reports the filtered total', () => {
    const options = setup();
    register(options.root, 'atlas');
    for (let i = 0; i < 5; i += 1) {
      postLetter(options, `dl-${i}`, deadLetterBody({ id: `orig-${i}` }));
    }
    const result = ok(readBusDeadLetters({ root: options.root, now: options.now, limit: 2 }));
    expect(result.matched).toBe(5);
    expect(result.letters).toHaveLength(2);
    // `omitted` counts the filtered rows the cap hid — the same
    // matched-before-slice / omitted-beyond-page pair the claims list and
    // work feed report, never a partial matched.
    expect(result.omitted).toBe(3);
    expect(result.truncated).toBe(true);
    const whole = ok(readBusDeadLetters({ root: options.root, now: options.now }));
    expect(whole.truncated).toBe(false);
    expect(whole.omitted).toBe(0);
    // A filter that matches fewer than the cap still reports an honest zero.
    expect(ok(readBusDeadLetters({ root: options.root, now: options.now, limit: 2, priority: 'P0' })))
      .toMatchObject({ matched: 0, omitted: 0, truncated: false, letters: [] });
  });

  it('skips expired letters and reports a verified-missing store honestly', () => {
    const options = setup();
    postLetter(options, 'dl-live', deadLetterBody({}), { ttl: 1_000 });
    options.clock.now += 2_000;
    const result = ok(readBusDeadLetters({ root: options.root, now: options.now }));
    expect(result.source).toBe('available');
    expect(result.matched).toBe(0);
    expect(result.letters).toEqual([]);

    const empty = setup();
    const missing = ok(readBusDeadLetters({ root: empty.root, now: empty.now }));
    expect(missing).toMatchObject({ source: 'missing', matched: 0, omitted: 0, truncated: false, letters: [] });
  });

  it('reports the receipt\'s own receivedAt+ttl deadline when the letter is stamped ahead of the reader clock', () => {
    const options = setup(10_000);
    register(options.root, 'atlas');
    // The letter lands stamped at t=10_000 with a 5s TTL; a reader whose
    // clock sits at t=4_000 — cross-machine skew on a shared store — still
    // lists it (zero elapsed is live) and must report the real deadline
    // t=15_000, the same `receivedAt + ttl` bound work mine applies, not a
    // clamp to its own now+ttl that would call the letter dead early.
    postLetter(options, 'dl-future', deadLetterBody({ to: 'agent:atlas' }), { ttl: 5_000 });
    options.clock.now = 4_000;
    const result = ok(readBusDeadLetters({ root: options.root, now: options.now }));
    expect(result.matched).toBe(1);
    expect(result.letters[0]!.expiresAt).toBe(new Date(15_000).toISOString());
  });

  it('skips a damaged retained row and counts it instead of failing the whole read', () => {
    const options = setup();
    register(options.root, 'atlas');
    postLetter(options, 'dl-1', deadLetterBody({ to: 'agent:atlas' }));
    postLetter(options, 'dl-2', deadLetterBody({ id: 'orig-2', to: 'agent:atlas', reason: 'expired' }));
    appendBusInbox({ id: 'plain', from: 'agent:nova', to: 'agent:atlas', priority: 'P1', ttl: 60_000,
      body: { kind: 'note', text: 'hi' } }, { root: options.root, now: options.now });

    // A clean scan verifies every row: skipped is the real zero, never absent.
    const clean = ok(readBusDeadLetters({ root: options.root, now: options.now }));
    expect(clean).toMatchObject({ source: 'available', matched: 2, skipped: 0 });

    // Corrupting the first retained row must not hide the surviving letter —
    // the strict paged read answered unavailable for the whole fleet list.
    const file = join(options.root, 'bus-inbox', 'messages.json');
    const snapshot = JSON.parse(readFileSync(file, 'utf8'));
    snapshot.rows[0].envelope = {};
    writeFileSync(file, JSON.stringify(snapshot));

    const result = ok(readBusDeadLetters({ root: options.root, now: options.now }));
    expect(result).toMatchObject({ source: 'available', matched: 1, skipped: 1 });
    expect(result.letters.map(item => item.id)).toEqual(['dl-2']);
    // The surviving letter keeps its real expiry deadline.
    expect(Date.parse(result.letters[0]!.expiresAt)).toBeGreaterThan(Date.parse(result.letters[0]!.ts));
  });

  it('reports unavailable on an unreadable store and invalid on bad filters', () => {
    const options = setup();
    postLetter(options, 'dl-1', deadLetterBody({}));
    writeFileSync(join(options.root, 'bus-inbox', 'messages.json'), '{invalid', { mode: 0o600 });
    expect(readBusDeadLetters({ root: options.root, now: options.now }))
      .toMatchObject({ status: 'unavailable' });

    const fresh = setup();
    expect(readBusDeadLetters({ root: fresh.root, now: fresh.now, contains: '   ' }))
      .toMatchObject({ status: 'invalid' });
    expect(readBusDeadLetters({ root: fresh.root, now: fresh.now, limit: 0 }))
      .toMatchObject({ status: 'invalid' });
    expect(readBusDeadLetters({ root: fresh.root, now: fresh.now, reason: 'bogus' as never }))
      .toMatchObject({ status: 'invalid' });
    expect(readBusDeadLetters({ root: fresh.root, now: fresh.now, topic: 'BAD TOPIC!' }))
      .toMatchObject({ status: 'invalid' });
    expect(readBusDeadLetters({ root: fresh.root, now: fresh.now, since: -1 }))
      .toMatchObject({ status: 'invalid' });
  });
});

describe('agents bus dead-letters (cli)', () => {
  async function run(args: string[], root: string, env: NodeJS.ProcessEnv = {}) {
    const out: string[] = [], err: string[] = [];
    const code = await runAgentsBusUnified([...args, '--root', root, '--json'], t => out.push(t), t => err.push(t), env);
    return { code, out: out.join('\n'), err: err.join('\n'),
      json: out.length ? JSON.parse(out.join('\n')) : err.length ? JSON.parse(err.join('\n')) : null };
  }

  it('lists dead letters as JSON and as human lines', async () => {
    const options = setup(Date.now());
    register(options.root, 'atlas', 'nova');
    postLetter(options, 'dl-1', deadLetterBody({ to: 'agent:atlas', reason: 'no-route' }));

    const json = await run(['dead-letters'], options.root);
    expect(json.code).toBe(0);
    expect(json.json).toMatchObject({ status: 'ok', source: 'available', matched: 1, omitted: 0, truncated: false });
    expect(json.json.letters[0]).toMatchObject({ id: 'dl-1', reasonKind: 'no-route', to: 'agent:atlas' });

    const filtered = await run(['dead-letters', '--reason', 'expired'], options.root);
    expect(filtered.json).toMatchObject({ matched: 0, letters: [] });

    // --topic narrows on the original recipient's group-address topic; a
    // topic nothing carries is an honest empty match.
    postLetter(options, 'dl-2', deadLetterBody({ id: 'orig-2', to: 'group:eng:alerts' }));
    const byTopic = await run(['dead-letters', '--topic', 'alerts'], options.root);
    expect(byTopic.json).toMatchObject({ matched: 1 });
    expect(byTopic.json.letters[0]).toMatchObject({ id: 'dl-2', to: 'group:eng:alerts' });
    const composed = await run(['dead-letters', '--channel', 'eng', '--topic', 'alerts'], options.root);
    expect(composed.json).toMatchObject({ matched: 1 });
    const wrongRoom = await run(['dead-letters', '--channel', 'ops', '--topic', 'alerts'], options.root);
    expect(wrongRoom.json).toMatchObject({ matched: 0, letters: [] });
    const noTopic = await run(['dead-letters', '--topic', 'deploys'], options.root);
    expect(noTopic.json).toMatchObject({ matched: 0, letters: [] });
    const badTopic = await run(['dead-letters', '--topic', 'BAD TOPIC!'], options.root);
    expect(badTopic.code).toBe(2);
  });

  it('filters by --key on the retained original body and refuses a malformed key', async () => {
    const options = setup(Date.now());
    register(options.root, 'atlas', 'nova');
    postLetter(options, 'dl-post', deadLetterBody({ id: 'orig-post',
      envelopeBody: { kind: 'work.post', text: 'lost announcement', claimKeys: ['repo:acme/app'] } }));
    postLetter(options, 'dl-claim', deadLetterBody({ id: 'orig-claim',
      envelopeBody: { kind: 'work.claim', claimKey: 'queue:job-9' } }));
    postLetter(options, 'dl-keyless', deadLetterBody({ id: 'orig-keyless' }));

    const byRepo = await run(['dead-letters', '--key', 'repo:acme/app'], options.root);
    expect(byRepo.code).toBe(0);
    expect(byRepo.json).toMatchObject({ matched: 1 });
    expect(byRepo.json.letters.map((item: { id: string }) => item.id)).toEqual(['dl-post']);

    const byQueue = await run(['dead-letters', '--key', 'queue:job-9'], options.root);
    expect(byQueue.json.letters.map((item: { id: string }) => item.id)).toEqual(['dl-claim']);

    // A path: glob is wider than the printable-label bound — spaces and
    // wildcards are legal claim-key syntax, never a usage error; a glob in
    // a repo nothing declares is an honest empty match.
    const byPath = await run(['dead-letters', '--key', 'path:other/repo:src/my dir/**'], options.root);
    expect(byPath.code).toBe(0);
    expect(byPath.json).toMatchObject({ matched: 0, letters: [] });

    const bad = await run(['dead-letters', '--key', 'bogus'], options.root);
    expect(bad.code).toBe(2);
  });

  it('filters by --job on the retained original body and refuses a malformed job', async () => {
    const options = setup(Date.now());
    register(options.root, 'atlas', 'nova');
    postLetter(options, 'dl-post', deadLetterBody({ id: 'orig-post',
      envelopeBody: { kind: 'work.post', jobId: 'RQ-100', text: 'lost announcement' } }));
    postLetter(options, 'dl-note', deadLetterBody({ id: 'orig-note',
      envelopeBody: { kind: 'note', thread: 'job:RQ-100', text: 'lost note' } }));
    postLetter(options, 'dl-keyless', deadLetterBody({ id: 'orig-keyless' }));

    const byJob = await run(['dead-letters', '--job', 'RQ-100'], options.root);
    expect(byJob.code).toBe(0);
    expect(byJob.json).toMatchObject({ matched: 2 });
    expect(byJob.json.letters.map((item: { id: string }) => item.id)).toEqual(['dl-post', 'dl-note']);

    // A well-formed id nothing cites is an honest empty match.
    const none = await run(['dead-letters', '--job', 'RQ-999'], options.root);
    expect(none.code).toBe(0);
    expect(none.json).toMatchObject({ matched: 0, letters: [] });

    const bad = await run(['dead-letters', '--job', 'has space'], options.root);
    expect(bad.code).toBe(2);
    expect(bad.json).toMatchObject({ status: 'invalid' });
  });

  it('filters by --thread, --in-reply-to and --result on the retained original body', async () => {
    const options = setup(Date.now());
    register(options.root, 'atlas', 'nova');
    postLetter(options, 'dl-note', deadLetterBody({ id: 'orig-note',
      envelopeBody: { kind: 'note', thread: 'ops-alerts', text: 'lost note' } }));
    postLetter(options, 'dl-reply', deadLetterBody({ id: 'orig-reply',
      envelopeBody: { kind: 'note', inReplyTo: 'env-parent-1', thread: 'ops-alerts', text: 'lost reply' } }));
    postLetter(options, 'dl-failed', deadLetterBody({ id: 'orig-failed',
      envelopeBody: { kind: 'work.result', outcome: 'failed', jobId: 'RQ-2' } }));
    postLetter(options, 'dl-keyless', deadLetterBody({ id: 'orig-keyless' }));

    const byThread = await run(['dead-letters', '--thread', 'ops-alerts'], options.root);
    expect(byThread.code).toBe(0);
    expect(byThread.json).toMatchObject({ matched: 2 });
    expect(byThread.json.letters.map((item: { id: string }) => item.id)).toEqual(['dl-note', 'dl-reply']);

    const byReply = await run(['dead-letters', '--in-reply-to', 'env-parent-1'], options.root);
    expect(byReply.code).toBe(0);
    expect(byReply.json.letters.map((item: { id: string }) => item.id)).toEqual(['dl-reply']);

    const byResult = await run(['dead-letters', '--result', 'failed'], options.root);
    expect(byResult.code).toBe(0);
    expect(byResult.json.letters.map((item: { id: string }) => item.id)).toEqual(['dl-failed']);

    // The filters compose, and a value outside the vocabulary or label
    // bound is refused before any store read — --result's enum check is a
    // usage error, the label-bound pair an 'invalid' core result.
    const composed = await run(['dead-letters', '--thread', 'ops-alerts', '--in-reply-to', 'env-parent-1'], options.root);
    expect(composed.json).toMatchObject({ matched: 1 });
    expect(composed.json.letters.map((item: { id: string }) => item.id)).toEqual(['dl-reply']);
    const badResult = await run(['dead-letters', '--result', 'bogus'], options.root);
    expect(badResult.code).toBe(2);
    expect(badResult.json).toMatchObject({ error: 'invalid-argument' });
    for (const args of [['--thread', 'has space'], ['--in-reply-to', 'has space']]) {
      const bad = await run(['dead-letters', ...args], options.root);
      expect(bad.code, args.join(' ')).toBe(2);
      expect(bad.json).toMatchObject({ status: 'invalid' });
    }
  });

  it('filters by --repo on the retained original body and refuses a malformed repo', async () => {
    const options = setup(Date.now());
    register(options.root, 'atlas', 'nova');
    postLetter(options, 'dl-post', deadLetterBody({ id: 'orig-post',
      envelopeBody: { kind: 'work.post', repo: 'Acme/App', text: 'lost announcement' } }));
    postLetter(options, 'dl-claim', deadLetterBody({ id: 'orig-claim',
      envelopeBody: { kind: 'work.claim', claimKey: 'path:acme/app:src/**' } }));
    postLetter(options, 'dl-queue', deadLetterBody({ id: 'orig-queue',
      envelopeBody: { kind: 'work.claim', claimKey: 'queue:job-9' } }));
    postLetter(options, 'dl-keyless', deadLetterBody({ id: 'orig-keyless' }));

    // The work.post's own repo slug matches case-insensitively and the
    // path: claim key scopes to the same repo; the queue: key and the
    // keyless body never match.
    const byRepo = await run(['dead-letters', '--repo', 'acme/app'], options.root);
    expect(byRepo.code).toBe(0);
    expect(byRepo.json).toMatchObject({ matched: 2 });
    expect(byRepo.json.letters.map((item: { id: string }) => item.id)).toEqual(['dl-post', 'dl-claim']);
    const upper = await run(['dead-letters', '--repo', 'ACME/APP'], options.root);
    expect(upper.json).toMatchObject({ matched: 2 });

    // A well-formed slug nothing scopes to is an honest empty match, and
    // a value outside the owner/name grammar is an invalid read.
    const none = await run(['dead-letters', '--repo', 'missing/repo'], options.root);
    expect(none.code).toBe(0);
    expect(none.json).toMatchObject({ matched: 0, letters: [] });
    const bad = await run(['dead-letters', '--repo', 'bogus'], options.root);
    expect(bad.code).toBe(2);
    expect(bad.json).toMatchObject({ status: 'invalid' });
  });

  it('filters to the --to/--with exchange and refuses --with without --to', async () => {
    const options = setup(Date.now());
    register(options.root, 'atlas', 'nova', 'ghost');
    postLetter(options, 'dl-in', deadLetterBody({ id: 'orig-in', from: 'agent:nova', to: 'agent:atlas' }));
    postLetter(options, 'dl-out', deadLetterBody({ id: 'orig-out', from: 'agent:atlas', to: 'agent:nova' }));
    postLetter(options, 'dl-third', deadLetterBody({ id: 'orig-third', from: 'agent:ghost', to: 'agent:atlas' }));

    const exchange = await run(['dead-letters', '--to', 'atlas', '--with', 'nova'], options.root);
    expect(exchange.code).toBe(0);
    expect(exchange.json).toMatchObject({ matched: 2 });
    expect(exchange.json.letters.map((item: { id: string }) => item.id)).toEqual(['dl-in', 'dl-out']);

    // --with without --to is a usage-level invalid, exit 2.
    const anchorless = await run(['dead-letters', '--with', 'nova'], options.root);
    expect(anchorless.code).toBe(2);
    expect(anchorless.json).toMatchObject({ status: 'invalid' });
  });

  it('prints human lines, a missing-store note and usage errors', async () => {
    const options = setup(Date.now());
    register(options.root, 'atlas');
    postLetter(options, 'dl-1', deadLetterBody({ to: 'agent:atlas', reason: 'no-route' }));
    const out: string[] = [];
    const code = await runAgentsBusUnified(['dead-letters', '--root', options.root], t => out.push(t), () => {});
    expect(code).toBe(0);
    const text = out.join('\n');
    expect(text).toContain('dl-1');
    expect(text).toContain('dead letter no-route');
    expect(text).toContain('matched=1 shown=1 omitted=0');

    const empty = setup();
    const emptyOut: string[] = [];
    const emptyCode = await runAgentsBusUnified(['dead-letters', '--root', empty.root],
      t => emptyOut.push(t), () => {});
    expect(emptyCode).toBe(0);
    expect(emptyOut.join('\n')).toContain('dead-letter store missing');
    expect(emptyOut.join('\n')).toContain('matched=0 shown=0 omitted=0');

    const bad = await run(['dead-letters', '--reason', 'bogus'], options.root);
    expect(bad.code).toBe(2);

    const extra = await run(['dead-letters', 'surplus'], options.root);
    expect(extra.code).toBe(2);
  });

  it('reports damaged-row coverage on human and JSON output', async () => {
    const options = setup(Date.now());
    register(options.root, 'atlas');
    postLetter(options, 'dl-1', deadLetterBody({ to: 'agent:atlas' }));
    postLetter(options, 'dl-2', deadLetterBody({ id: 'orig-2', to: 'agent:atlas' }));
    const file = join(options.root, 'bus-inbox', 'messages.json');
    const snapshot = JSON.parse(readFileSync(file, 'utf8'));
    snapshot.rows[0].envelope = {};
    writeFileSync(file, JSON.stringify(snapshot));

    const out: string[] = [];
    expect(await runAgentsBusUnified(['dead-letters', '--root', options.root],
      t => out.push(t), () => {})).toBe(0);
    const text = out.join('\n');
    expect(text).toContain('dl-2');
    expect(text).not.toContain('dl-1 ');
    expect(text).toContain('Skipped 1 damaged bus record.');

    const json = await run(['dead-letters'], options.root);
    expect(json.code).toBe(0);
    expect(json.json).toMatchObject({ status: 'ok', source: 'available', matched: 1, skipped: 1 });
  });

  it('frames the dead-letter list as bounded untrusted data', async () => {
    const options = setup(Date.now());
    register(options.root, 'atlas', 'nova');
    postLetter(options, 'dl-1', deadLetterBody({ to: 'agent:atlas', reason: 'no-route' }));

    // --json carries the frame as `framed` beside the full projection.
    const framed = await run(['dead-letters', '--frame', 'claude'], options.root);
    expect(framed.code).toBe(0);
    expect(framed.json.framed).toContain('BEGIN UNTRUSTED AGENT BUS DEAD LETTERS');
    expect(framed.json.framed).toContain('dl-1');
    expect(framed.json.framed).toContain('matched=1 shown=1 omitted=0');
    expect(framed.json.framed).toContain('END UNTRUSTED AGENT BUS DEAD LETTERS');

    // Human (non-json) output is the bare frame, not a JSON envelope.
    const text: string[] = [];
    expect(await runAgentsBusUnified(['dead-letters', '--frame', 'grok', '--root', options.root],
      t => text.push(t), () => {}, {})).toBe(0);
    expect(text.join('\n')).toContain('BEGIN UNTRUSTED AGENT BUS DEAD LETTERS');
    expect(text.join('\n')).not.toContain('"status"');

    // A verified-missing store frames its own missing line, never an
    // invented letter.
    const missing = setup();
    const missingJson = await run(['dead-letters', '--frame', 'claude'], missing.root);
    expect(missingJson.code).toBe(0);
    expect(missingJson.json.framed).toContain('dead-letter store missing');
    expect(missingJson.json.framed).toContain('BEGIN UNTRUSTED AGENT BUS DEAD LETTERS');

    const bad = await run(['dead-letters', '--frame', 'gemini'], options.root);
    expect(bad.code).toBe(2);
  });
});
