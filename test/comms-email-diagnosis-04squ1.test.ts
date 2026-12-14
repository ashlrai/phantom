import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { diagnoseEmailDrop, type EmailDiagnosis } from '../src/core/comms/email-diagnosis.js';
import { EMAIL_DROP_CONFIG_FILE, writeEmailDropConfig, type EmailDropConfig } from '../src/core/comms/email-drop-config.js';
import { cmdCommsDiagnose } from '../src/cli/comms-diagnose.js';
import type { CommsAgentStatusRead } from '../src/core/comms/diagnose.js';
import { writeInbox } from '../src/core/comms-agent/store.js';
import type { OwnerCommsStatus } from '../src/core/comms/owner-thread.js';
import { OWNER_THREAD_CLAIM_KEY, OWNER_THREAD_ID } from '../src/core/comms/leader-mailbox.js';

let root: string;
let oldHome: string | undefined;
let oldAshlrHome: string | undefined;
let home: string;
let runsDir: string;
let inboxDir: string;
let outboxDir: string;
let logs: string[];
let errors: string[];

const sender = 'operator@example.test';
const replyEml = (to = sender) => `To: ${to}\r\nSubject: Re: private subject\r\n\r\nreply body text\r\n`;
const COVERAGE = 'local-evidence-only-not-gmail-triage-or-proof-of-delivery';

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'email-diagnosis-'));
  oldHome = process.env.HOME; oldAshlrHome = process.env.ASHLR_HOME;
  home = join(root, 'home');
  process.env.HOME = home; process.env.ASHLR_HOME = join(home, '.ashlr');
  runsDir = join(root, 'runs');
  inboxDir = join(root, 'drop', 'inbox');
  outboxDir = join(root, 'drop', 'outbox'); // also join(inboxDir, '..', 'outbox')
  logs = []; errors = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logs.push(args.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.join(' ')); });
});
afterEach(() => {
  vi.restoreAllMocks();
  if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
  if (oldAshlrHome === undefined) delete process.env.ASHLR_HOME; else process.env.ASHLR_HOME = oldAshlrHome;
  rmSync(root, { recursive: true, force: true });
});

const saveConfig = (overrides: Partial<EmailDropConfig> = {}) =>
  writeEmailDropConfig(runsDir, { v: 1, inboxDir, outboxDir, from: [sender], ...overrides });
const dropReply = (dir: string, name: string, to?: string): void => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.reply.eml`), replyEml(to));
};
const check = (diagnosis: EmailDiagnosis, id: string) => {
  const found = diagnosis.checks.find((entry) => entry.id === id);
  expect(found, `expected check ${id}`).toBeDefined();
  return found!;
};

describe('diagnoseEmailDrop', () => {
  it('reports missing or invalid config without evaluating the rest', async () => {
    const missing = await diagnoseEmailDrop(runsDir);
    expect(missing).toMatchObject({
      config: 'missing', polling: 'unknown', sendReplies: 'unknown',
      outbox: 'not-established', counts: null, replies: 'not-configured', coverage: COVERAGE,
    });
    expect(missing.checks).toHaveLength(4);
    expect(check(missing, 'email-config')).toMatchObject({ state: 'unavailable', reason: 'email-config-missing', nextStep: 'phm comms setup-email' });
    for (const id of ['email-polling', 'email-send', 'email-outbox']) {
      expect(check(missing, id)).toMatchObject({ state: 'unavailable', reason: 'unknown-config-unusable' });
    }
    mkdirSync(join(runsDir, 'queue'), { recursive: true });
    writeFileSync(join(runsDir, EMAIL_DROP_CONFIG_FILE), '{"v":2}\n');
    const invalid = await diagnoseEmailDrop(runsDir);
    expect(invalid.config).toBe('invalid');
    expect(invalid.replies).toBe('not-configured');
    expect(check(invalid, 'email-config')).toMatchObject({ state: 'unavailable', reason: 'email-config-invalid' });
  });

  it('reports paused polling as blocked', async () => {
    await saveConfig({ enabled: false });
    const diagnosis = await diagnoseEmailDrop(runsDir);
    expect(diagnosis.polling).toBe('paused');
    expect(diagnosis.replies).toBe('paused');
    expect(check(diagnosis, 'email-config')).toMatchObject({ state: 'ok', reason: 'email-config-present' });
    expect(check(diagnosis, 'email-polling')).toMatchObject({ state: 'blocked', reason: 'email-polling-paused', nextStep: 'phm comms setup-email' });
  });

  it('distinguishes deliberate draft-only from replies awaiting the send cycle', async () => {
    // No outboxDir in config: exercises the same default the cycle uses.
    await writeEmailDropConfig(runsDir, { v: 1, inboxDir, from: [sender] });
    dropReply(outboxDir, 'held');
    const draftOnly = await diagnoseEmailDrop(runsDir);
    expect(draftOnly.sendReplies).toBe('disabled');
    expect(draftOnly.replies).toBe('draft-only');
    expect(draftOnly.outbox).toBe('ok');
    expect(draftOnly.counts).toEqual({ queued: 1, drafted: 0, sent: 0, stuck: 0 });
    expect(check(draftOnly, 'email-send')).toMatchObject({ state: 'unsupported', reason: 'send-replies-disabled-draft-only', nextStep: 'phm comms setup-email' });
    expect(check(draftOnly, 'email-outbox')).toMatchObject({ state: 'ok', reason: 'queued-replies-held-send-disabled', nextStep: 'phm fleet email-outbox --json' });

    await saveConfig({ sendReplies: true });
    const sending = await diagnoseEmailDrop(runsDir);
    expect(sending.replies).toBe('send-enabled');
    expect(check(sending, 'email-send')).toMatchObject({ state: 'ok', reason: 'send-replies-enabled' });
    expect(check(sending, 'email-outbox')).toMatchObject({ state: 'ok', reason: 'queued-replies-await-send-cycle', nextStep: 'phm comms email-cycle' });
  });

  it('never lets a missing, non-directory or unreadable outbox look healthy-empty', async () => {
    await saveConfig({ sendReplies: true });
    const missing = await diagnoseEmailDrop(runsDir);
    expect(missing.outbox).toBe('missing');
    expect(missing.counts).toBeNull();
    expect(missing.replies).toBe('blocked');
    expect(check(missing, 'email-outbox')).toMatchObject({ state: 'unavailable', reason: 'email-outbox-missing', nextStep: 'phm comms setup-email' });

    mkdirSync(join(outboxDir, '..'), { recursive: true });
    writeFileSync(outboxDir, 'not a directory');
    const notDirectory = await diagnoseEmailDrop(runsDir);
    expect(notDirectory.outbox).toBe('not-directory');
    expect(notDirectory.counts).toBeNull();
    expect(check(notDirectory, 'email-outbox')).toMatchObject({ state: 'unavailable', reason: 'email-outbox-not-directory' });
    rmSync(outboxDir);

    mkdirSync(outboxDir, { recursive: true });
    chmodSync(outboxDir, 0);
    try {
      const unreadable = await diagnoseEmailDrop(runsDir);
      expect(unreadable.outbox).toBe('unreadable');
      expect(unreadable.counts).toBeNull();
      expect(unreadable.replies).toBe('blocked');
      expect(check(unreadable, 'email-outbox')).toMatchObject({ state: 'unavailable', reason: 'email-outbox-unreadable' });
    } finally {
      chmodSync(outboxDir, 0o700);
    }
  });

  it('counts queued, drafted, sent and stuck artifacts distinctly', async () => {
    await saveConfig({ sendReplies: true });
    mkdirSync(outboxDir, { recursive: true });
    const empty = await diagnoseEmailDrop(runsDir);
    expect(empty.counts).toEqual({ queued: 0, drafted: 0, sent: 0, stuck: 0 });
    expect(empty.replies).toBe('send-enabled');
    expect(check(empty, 'email-outbox')).toMatchObject({ state: 'ok', reason: 'no-replies-observed' });

    dropReply(join(outboxDir, 'sending'), 'orphan');
    const stuck = await diagnoseEmailDrop(runsDir);
    expect(stuck.counts).toEqual({ queued: 0, drafted: 0, sent: 0, stuck: 1 });
    expect(stuck.replies).toBe('blocked');
    expect(check(stuck, 'email-outbox')).toMatchObject({ state: 'blocked', reason: 'stuck-replies-observed', nextStep: 'phm fleet email-outbox --json' });

    rmSync(join(outboxDir, 'sending'), { recursive: true });
    dropReply(join(outboxDir, 'drafted'), 'held');
    const drafted = await diagnoseEmailDrop(runsDir);
    expect(drafted.counts).toEqual({ queued: 0, drafted: 1, sent: 0, stuck: 0 });
    expect(check(drafted, 'email-outbox')).toMatchObject({ state: 'ok', reason: 'drafted-replies-await-approval', nextStep: 'phm drafts list --status pending --json' });

    rmSync(join(outboxDir, 'drafted'), { recursive: true });
    dropReply(join(outboxDir, 'sent'), 'done');
    const sent = await diagnoseEmailDrop(runsDir);
    expect(sent.counts).toEqual({ queued: 0, drafted: 0, sent: 1, stuck: 0 });
    expect(check(sent, 'email-outbox')).toMatchObject({ state: 'ok', reason: 'sent-replies-observed' });
  });

  it('degrades injected readers to fixed codes, never their internals', async () => {
    const missing = await diagnoseEmailDrop(join(root, 'unused'), {
      readConfig: async () => ({ state: 'missing', path: join(root, 'secret-config-path') }),
    });
    expect(missing.config).toBe('missing');
    expect(JSON.stringify(missing)).not.toContain('secret-config-path');
    const thrown = await diagnoseEmailDrop(join(root, 'unused'), {
      readConfig: async () => { throw new Error('reader exploded'); },
    });
    expect(thrown.config).toBe('invalid');
    expect(check(thrown, 'email-config')).toMatchObject({ state: 'unavailable', reason: 'email-config-invalid' });
    expect(JSON.stringify(thrown)).not.toContain('reader exploded');
  });
});

describe('cmdCommsDiagnose email leg', () => {
  it('adds email checks and structured evidence to --json while preserving existing fields', async () => {
    await saveConfig({ sendReplies: true });
    dropReply(outboxDir, 'queued-one');
    dropReply(join(outboxDir, 'sent'), 'sent-one');
    dropReply(join(outboxDir, 'sending'), 'stuck-one');
    const code = await cmdCommsDiagnose(true, { runsDir });
    expect(code).toBe(1);
    const result = JSON.parse(logs[0]!);
    expect(result.schemaVersion).toBe(1);
    expect(result.readOnly).toBe(true);
    for (const field of ['transport', 'enabled', 'configured', 'credential', 'requests', 'checks']) {
      expect(result).toHaveProperty(field);
    }
    expect(result.email).toEqual({
      config: 'ok', polling: 'enabled', sendReplies: 'enabled', outbox: 'ok',
      counts: { queued: 1, drafted: 0, sent: 1, stuck: 1 }, replies: 'blocked', coverage: COVERAGE,
    });
    const ids = result.checks.map((entry: { id: string }) => entry.id);
    expect(ids).toContain('requests');
    expect(ids.indexOf('email-config')).toBeGreaterThan(ids.indexOf('local-receiver'));
    expect(ids.indexOf('email-polling')).toBe(ids.indexOf('email-config') + 1);
    expect(ids.indexOf('email-send')).toBe(ids.indexOf('email-polling') + 1);
    expect(ids.indexOf('email-outbox')).toBe(ids.indexOf('email-send') + 1);
    expect(ids.at(-1)).toBe('delivery');
    expect(result.checks.find((entry: { id: string }) => entry.id === 'email-outbox'))
      .toMatchObject({ state: 'blocked', reason: 'stuck-replies-observed' });
  });

  it('projects no paths, addresses, subjects or body text in json or text', async () => {
    await saveConfig({ sendReplies: true });
    dropReply(outboxDir, 'q', 'stranger@example.test');
    await cmdCommsDiagnose(true, { runsDir });
    await cmdCommsDiagnose(false, { runsDir });
    const out = logs.join('\n');
    for (const marker of [root, outboxDir, inboxDir, runsDir, sender,
      'stranger@example.test', 'private subject', 'reply body text', EMAIL_DROP_CONFIG_FILE]) {
      expect(out).not.toContain(marker);
    }
  });

  it('prints the counts line and the local-evidence scope in text mode', async () => {
    await saveConfig({ sendReplies: true });
    dropReply(outboxDir, 'q');
    await cmdCommsDiagnose(false, { runsDir });
    const out = logs.join('\n');
    expect(out).toContain('email-outbox-counts: queued=1 drafted=0 sent=0 stuck=0 (local evidence only)');
    expect(out).toContain('email: config and counts are local evidence only; not Gmail triage coverage or proof of delivery');
    expect(out).toContain('email-send: ok (send-replies-enabled)');
    expect(out).toContain('email-outbox: ok (queued-replies-await-send-cycle)');
  });

  it('merges an injected collector and survives a throwing one', async () => {
    const seen: string[] = [];
    await cmdCommsDiagnose(true, {
      runsDir,
      diagnoseEmail: async (dir) => {
        seen.push(dir);
        return {
          config: 'ok', polling: 'enabled', sendReplies: 'disabled', outbox: 'ok',
          counts: { queued: 2, drafted: 0, sent: 0, stuck: 0 }, replies: 'draft-only', coverage: COVERAGE,
          checks: [{ id: 'email-send', state: 'unsupported', reason: 'send-replies-disabled-draft-only', nextStep: 'phm comms setup-email' }],
        };
      },
    });
    expect(seen).toEqual([runsDir]);
    const result = JSON.parse(logs[0]!);
    expect(result.email).toEqual({
      config: 'ok', polling: 'enabled', sendReplies: 'disabled', outbox: 'ok',
      counts: { queued: 2, drafted: 0, sent: 0, stuck: 0 }, replies: 'draft-only', coverage: COVERAGE,
    });
    expect(result.checks.find((entry: { id: string }) => entry.id === 'email-send'))
      .toMatchObject({ state: 'unsupported', reason: 'send-replies-disabled-draft-only' });

    const code = await cmdCommsDiagnose(true, {
      runsDir,
      diagnoseEmail: async () => { throw new Error('collector exploded'); },
    });
    expect(code).toBe(1);
    const failed = JSON.parse(logs[1]!);
    expect(failed.email).toMatchObject({ config: 'invalid', polling: 'unknown', sendReplies: 'unknown', outbox: 'not-established', counts: null, replies: 'not-configured', coverage: COVERAGE });
    expect(failed.checks.find((entry: { id: string }) => entry.id === 'email-config'))
      .toMatchObject({ state: 'unavailable', reason: 'email-evidence-unreadable' });
    expect(logs.join('\n')).not.toContain('collector exploded');
  });

  it('exits 0 when every leg including email is healthy', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'config.json'),
      JSON.stringify({ comms: { enabled: true, imessageHandle: '+15551234567' } }), { mode: 0o600 });
    const busDir = join(home, '.ashlr', 'fleet', 'bus-inbox');
    mkdirSync(busDir, { recursive: true });
    chmodSync(join(home, '.ashlr', 'fleet'), 0o700);
    chmodSync(busDir, 0o700);
    writeFileSync(join(busDir, 'messages.json'), JSON.stringify({ version: 2, highWater: 0, rows: [] }), { mode: 0o600 });
    mkdirSync(join(home, '.ashlr-runs', 'leader'), { recursive: true });
    writeFileSync(join(home, '.ashlr-runs', 'leader', 'MASON-INBOX.md'), '');
    // The teammate reply-gap leg reads the same bounded teammate-texts
    // store `phm comms status` reports as replyGap — a verified-empty
    // file proves no late replies; a missing one can only report
    // unknown, so the all-healthy fixture provisions it.
    const imDir = join(home, '.ashlr-runs', 'imessage');
    mkdirSync(imDir, { recursive: true });
    chmodSync(imDir, 0o700);
    writeFileSync(join(imDir, 'teammates.jsonl'), '', { mode: 0o600 });
    const emailRuns = join(home, '.ashlr-runs');
    await writeEmailDropConfig(emailRuns, { v: 1, inboxDir, outboxDir, from: [sender], sendReplies: true });
    mkdirSync(outboxDir, { recursive: true });
    // The iMessage readiness leg joins the same buildDoctorReport read
    // `phm imessage doctor` serves; this fixture's relocated home has no
    // chat.db, so the seam reports every gate ready like the rest of the
    // all-healthy fixture.
    expect(await cmdCommsDiagnose(true, {
      runsDir: emailRuns,
      imessageDoctor: async () => ({
        schemaVersion: 1, readOnly: true, ok: true,
        checks: [
          { id: 'config_handle', state: 'set', detail: '', fixHint: '' },
          { id: 'chat_db_readable', state: 'ok', detail: '', fixHint: '' },
          { id: 'responsible_binary', state: 'info', detail: '', fixHint: '' },
          { id: 'sqlite3_present', state: 'ok', detail: '', fixHint: '' },
          { id: 'automation_messages', state: 'ok', detail: '', fixHint: '' },
        ],
      }),
    })).toBe(0);
    const result = JSON.parse(logs[0]!);
    expect(result.checks.every((entry: { state: string }) => entry.state === 'ok' || entry.state === 'unsupported')).toBe(true);
    expect(result.email.replies).toBe('send-enabled');
    expect(errors).toEqual([]);
  });
});

describe('cmdCommsDiagnose owner-thread leg', () => {
  const ownerStatus = (over: Partial<OwnerCommsStatus> = {}): OwnerCommsStatus => ({
    schema: 'comms.owner-thread.status.v1',
    claimKey: OWNER_THREAD_CLAIM_KEY,
    threadId: OWNER_THREAD_ID,
    kill: false, paused: false,
    messages: 0, awaitingReply: 0, undeliveredReplies: 0, pendingMirrors: 0, pendingPlanReplies: 0,
    adapters: [], replyGap: [], receiptsCoverage: null, archivesCoverage: null,
    ...over,
  });
  const ownerCheck = (result: { checks: { id: string; state: string; reason: string }[] }) =>
    result.checks.find((entry) => entry.id === 'owner-thread');

  it('reports a clear thread as ok with its counts in the json evidence', async () => {
    const code = await cmdCommsDiagnose(true, {
      runsDir,
      ownerStatus: () => ownerStatus({ messages: 4, awaitingReply: 0, undeliveredReplies: 0, pendingMirrors: 0 }),
    });
    expect(code).toBe(1); // other legs still block on this bare fixture home
    const result = JSON.parse(logs[0]!);
    expect(ownerCheck(result)).toMatchObject({ state: 'ok', reason: 'owner-thread-clear' });
    expect(result.ownerThread).toEqual({
      availability: 'ok', awaitingReply: 0, archivesCoverage: null, undeliveredReplies: 0, receiptsCoverage: null, pendingMirrors: 0, pendingPlanReplies: 0, replyGapLate: 0, halted: false,
    });
    // The leg sits between the email checks and the always-last delivery check.
    const ids = result.checks.map((entry: { id: string }) => entry.id);
    expect(ids.indexOf('owner-thread')).toBeGreaterThan(ids.indexOf('local-receiver'));
    expect(ids.indexOf('teammate-reply-gap')).toBeGreaterThan(ids.indexOf('owner-thread'));
    expect(ids.at(-1)).toBe('delivery');
  });

  it('blocks on owner messages awaiting a reply and surfaces the count', async () => {
    await cmdCommsDiagnose(true, {
      runsDir,
      ownerStatus: () => ownerStatus({ messages: 9, awaitingReply: 2, undeliveredReplies: 1, pendingMirrors: 3, receiptsCoverage: { truncated: true, skipped: 2 } }),
    });
    const result = JSON.parse(logs[0]!);
    expect(ownerCheck(result)).toMatchObject({ state: 'blocked', reason: 'owner-messages-awaiting-reply' });
    expect(result.ownerThread).toMatchObject({ availability: 'ok', awaitingReply: 2, undeliveredReplies: 1, pendingMirrors: 3, pendingPlanReplies: 0 });
    // The receipts-tail coverage behind undeliveredReplies projects through
    // unchanged — a partial window marks the count as resting on partial
    // evidence, the same qualifier archivesCoverage gives awaitingReply.
    expect(result.ownerThread.receiptsCoverage).toEqual({ truncated: true, skipped: 2 });
  });

  it('blocks on undelivered replies, mirror debt, halt and pause in that evidence order', async () => {
    await cmdCommsDiagnose(true, { runsDir, ownerStatus: () => ownerStatus({ messages: 3, undeliveredReplies: 1 }) });
    expect(ownerCheck(JSON.parse(logs[0]!))).toMatchObject({ state: 'blocked', reason: 'owner-replies-undelivered' });
    await cmdCommsDiagnose(true, { runsDir, ownerStatus: () => ownerStatus({ messages: 3, pendingMirrors: 2 }) });
    expect(ownerCheck(JSON.parse(logs[1]!))).toMatchObject({ state: 'blocked', reason: 'owner-mirror-debt' });
    await cmdCommsDiagnose(true, { runsDir, ownerStatus: () => ownerStatus({ messages: 3, paused: true }) });
    expect(ownerCheck(JSON.parse(logs[2]!))).toMatchObject({ state: 'blocked', reason: 'comms-paused' });
    await cmdCommsDiagnose(true, { runsDir, ownerStatus: () => ownerStatus({ messages: 3, kill: true, paused: true }) });
    const killed = JSON.parse(logs[3]!);
    expect(ownerCheck(killed)).toMatchObject({ state: 'blocked', reason: 'kill-switch-halted' });
    expect(killed.ownerThread.halted).toBe(true);
  });

  it('blocks on unconfirmed plan-reply sends after mirror debt, never before', async () => {
    await cmdCommsDiagnose(true, { runsDir, ownerStatus: () => ownerStatus({ messages: 3, pendingPlanReplies: 2 }) });
    const result = JSON.parse(logs[0]!);
    expect(ownerCheck(result)).toMatchObject({ state: 'blocked', reason: 'owner-plan-reply-unconfirmed' });
    expect(result.ownerThread.pendingPlanReplies).toBe(2);
    // Mirror debt still reports first when both pend — the check order is stable.
    await cmdCommsDiagnose(true, { runsDir, ownerStatus: () => ownerStatus({ messages: 3, pendingMirrors: 1, pendingPlanReplies: 2 }) });
    expect(ownerCheck(JSON.parse(logs[1]!))).toMatchObject({ state: 'blocked', reason: 'owner-mirror-debt' });
  });

  it('blocks on a proven-late teammate reply gap beside the owner-thread leg', async () => {
    await cmdCommsDiagnose(true, {
      runsDir,
      ownerStatus: () => ownerStatus({
        replyGap: [
          { teammate: 'Dot', lastInboundAt: 1, lastOutboundAt: null, unansweredCount: 1, oldestUnansweredMs: 600_000, state: 'late' },
        ],
      }),
    });
    const result = JSON.parse(logs[0]!);
    const gapCheck = result.checks.find((entry: { id: string }) => entry.id === 'teammate-reply-gap');
    expect(gapCheck).toMatchObject({ state: 'blocked', reason: 'teammate-replies-late', nextStep: 'phm fleet teammate-texts' });
    // The owner-thread leg itself stays clear — the gap is teammate debt,
    // not owner<->leader thread debt — and only the proven-late count
    // projects, never the teammate label.
    expect(ownerCheck(result)).toMatchObject({ state: 'ok', reason: 'owner-thread-clear' });
    expect(result.ownerThread.replyGapLate).toBe(1);
    expect(logs[0]).not.toContain('Dot');
    // An unproven bounded read reports unavailable with a null count.
    await cmdCommsDiagnose(true, {
      runsDir,
      ownerStatus: () => ownerStatus({
        replyGap: [
          { teammate: 'Teammates', lastInboundAt: null, lastOutboundAt: null, unansweredCount: 0, oldestUnansweredMs: 0, state: 'unknown' },
        ],
      }),
    });
    const unproven = JSON.parse(logs[1]!);
    expect(unproven.checks.find((entry: { id: string }) => entry.id === 'teammate-reply-gap'))
      .toMatchObject({ state: 'unavailable', reason: 'teammate-reply-gap-unproven' });
    expect(unproven.ownerThread.replyGapLate).toBeNull();
  });

  it('reports an unreadable thread or a throwing reader as unavailable, never a fabricated zero', async () => {
    await cmdCommsDiagnose(true, {
      runsDir,
      ownerStatus: () => ownerStatus({ messages: null, awaitingReply: null, undeliveredReplies: null, pendingMirrors: null, pendingPlanReplies: null }),
    });
    const unreadable = JSON.parse(logs[0]!);
    expect(ownerCheck(unreadable)).toMatchObject({ state: 'unavailable', reason: 'owner-thread-unreadable' });
    expect(unreadable.ownerThread).toEqual({
      availability: 'unavailable', awaitingReply: null, archivesCoverage: null, undeliveredReplies: null, receiptsCoverage: null, pendingMirrors: null, pendingPlanReplies: null, replyGapLate: 0, halted: false,
    });
    await cmdCommsDiagnose(true, { runsDir, ownerStatus: () => { throw new Error('status exploded'); } });
    const thrown = JSON.parse(logs[1]!);
    expect(ownerCheck(thrown)).toMatchObject({ state: 'unavailable', reason: 'owner-thread-unreadable' });
    expect(thrown.ownerThread).toBeNull();
    expect(logs.join('\n')).not.toContain('status exploded');
  });
});

describe('cmdCommsDiagnose comms-agent leg', () => {
  const agentStatus = (over: Partial<CommsAgentStatusRead> = {}): CommsAgentStatusRead => ({
    inbox: 0, drafts: 0,
    kill: 'inactive', paused: false,
    standingApprovals: { accepted: true, reason: 'missing', approvalCount: 0, ownerCount: 0 },
    lastRun: { source: 'missing', run: null },
    ...over,
  });
  const agentCheck = (result: { checks: { id: string; state: string; reason: string }[] }) =>
    result.checks.find((entry) => entry.id === 'comms-agent');
  const availableRun: CommsAgentStatusRead['lastRun'] = { source: 'available', run: {
    at: '2026-02-01T00:00:00.000Z', lane: null, laneReason: 'r',
    kept: 1, archived: 0, drafted: 1,
    sendOutcomes: { sent: 0, drafted: 1, refused: 0 }, summaries: null,
  } };

  it('reports a clear role as ok with its projected evidence and check order', async () => {
    const code = await cmdCommsDiagnose(true, { runsDir, commsAgentStatus: async () => agentStatus() });
    expect(code).toBe(1); // other legs still block on this bare fixture home
    const result = JSON.parse(logs[0]!);
    expect(agentCheck(result)).toMatchObject({ state: 'ok', reason: 'comms-agent-clear' });
    expect(result.commsAgent).toEqual({
      inbox: 0, drafts: 0,
      lastRun: { source: 'missing', at: null },
      standingApprovals: { accepted: true, reason: 'missing', approvalCount: 0, ownerCount: 0 },
      halted: false,
    });
    // The leg sits after the reply-gap leg and before the always-last
    // delivery check.
    const ids = result.checks.map((entry: { id: string }) => entry.id);
    expect(ids.indexOf('comms-agent')).toBeGreaterThan(ids.indexOf('teammate-reply-gap'));
    expect(ids.at(-1)).toBe('delivery');
  });

  it('blocks when mail waits and no pass ever completed, reports pending mail once one has', async () => {
    await cmdCommsDiagnose(true, { runsDir, commsAgentStatus: async () => agentStatus({ inbox: 3 }) });
    expect(agentCheck(JSON.parse(logs[0]!))).toMatchObject({
      state: 'blocked', reason: 'comms-role-never-ran', nextStep: 'phm comms-agent run --json',
    });
    await cmdCommsDiagnose(true, {
      runsDir,
      commsAgentStatus: async () => agentStatus({ inbox: 2, lastRun: availableRun }),
    });
    const pending = JSON.parse(logs[1]!);
    expect(agentCheck(pending)).toMatchObject({ state: 'ok', reason: 'comms-agent-mail-pending' });
    expect(pending.commsAgent.lastRun).toEqual({ source: 'available', at: '2026-02-01T00:00:00.000Z' });
  });

  it('reports unavailable when the run journal cannot prove passes complete', async () => {
    await cmdCommsDiagnose(true, {
      runsDir,
      commsAgentStatus: async () => agentStatus({ inbox: 1, lastRun: { source: 'unavailable', run: null } }),
    });
    expect(agentCheck(JSON.parse(logs[0]!))).toMatchObject({ state: 'unavailable', reason: 'comms-role-run-unknown' });
  });

  it('blocks on an untrusted approvals file while replies pend and degrades when it is unreadable', async () => {
    // The role's passes complete — the send gate is what fails closed.
    await cmdCommsDiagnose(true, {
      runsDir,
      commsAgentStatus: async () => agentStatus({
        drafts: 2, lastRun: availableRun,
        standingApprovals: { accepted: false, reason: 'mode', approvalCount: 0, ownerCount: 0 },
      }),
    });
    expect(agentCheck(JSON.parse(logs[0]!))).toMatchObject({ state: 'blocked', reason: 'comms-agent-approvals-untrusted' });
    await cmdCommsDiagnose(true, {
      runsDir,
      commsAgentStatus: async () => agentStatus({ inbox: 1, lastRun: availableRun, standingApprovals: null }),
    });
    expect(agentCheck(JSON.parse(logs[1]!))).toMatchObject({ state: 'unavailable', reason: 'comms-agent-approvals-unreadable' });
    // With nothing pending the same untrusted verdict stays evidence —
    // no proven undone work, so the leg reports ok.
    await cmdCommsDiagnose(true, {
      runsDir,
      commsAgentStatus: async () => agentStatus({
        standingApprovals: { accepted: false, reason: 'mode', approvalCount: 0, ownerCount: 0 },
      }),
    });
    expect(agentCheck(JSON.parse(logs[2]!))).toMatchObject({ state: 'ok', reason: 'comms-agent-clear' });
  });

  it('reports unavailable on an unreadable inbox or a throwing reader, never a fabricated zero', async () => {
    await cmdCommsDiagnose(true, { runsDir, commsAgentStatus: async () => agentStatus({ inbox: null }) });
    const unreadable = JSON.parse(logs[0]!);
    expect(agentCheck(unreadable)).toMatchObject({ state: 'unavailable', reason: 'comms-agent-inbox-unreadable' });
    expect(unreadable.commsAgent.inbox).toBeNull();
    await cmdCommsDiagnose(true, { runsDir, commsAgentStatus: async () => { throw new Error('status exploded'); } });
    const thrown = JSON.parse(logs[1]!);
    expect(agentCheck(thrown)).toMatchObject({ state: 'unavailable', reason: 'comms-agent-unreadable' });
    expect(thrown.commsAgent).toBeNull();
    expect(logs.join('\n')).not.toContain('status exploded');
    // A non-object read degrades the same way.
    await cmdCommsDiagnose(true, { runsDir, commsAgentStatus: async () => 'garbage' as never });
    expect(agentCheck(JSON.parse(logs[2]!))).toMatchObject({ state: 'unavailable', reason: 'comms-agent-unreadable' });
  });

  it('reads the real commsStatus stores: pending mail with no run journal blocks as never-ran', async () => {
    await writeInbox(runsDir, [
      { id: 'mail-1', transport: 'email', from: 'ada@example.com', subject: 'Question', body: 'Can you look?' },
    ]);
    await cmdCommsDiagnose(true, { runsDir });
    const result = JSON.parse(logs[0]!);
    expect(agentCheck(result)).toMatchObject({ state: 'blocked', reason: 'comms-role-never-ran' });
    expect(result.commsAgent).toMatchObject({
      inbox: 1, drafts: 0,
      lastRun: { source: 'missing', at: null },
      halted: false,
    });
    // The projected evidence never carries the mail's sender, subject
    // or body — counts, verdicts and fixed codes only.
    expect(logs[0]).not.toContain('ada@example.com');
    expect(logs[0]).not.toContain('Can you look?');
  });
});
