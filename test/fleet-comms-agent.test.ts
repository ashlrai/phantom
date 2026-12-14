import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetCommsAgent } from '../src/cli/fleet-comms-agent.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import {
  COMMS_AGENT_ARCHIVE_FRAME_BEGIN, COMMS_AGENT_RUNS_FRAME_BEGIN,
  COMMS_DRAFTS_FRAME_BEGIN, COMMS_DRAFTS_FRAME_END,
  COMMS_INBOX_FRAME_BEGIN, COMMS_INBOX_FRAME_END,
} from '../src/core/agents/bus-cli-adapters.js';
import {
  commsDrafts, commsInbox,
} from '../src/core/comms-agent/run.js';
import {
  appendArchive, appendDraft, appendRunRecord, appendSendLog, writeInbox,
  type CommsDraft, type CommsRunRecord, type SendLogEntry,
} from '../src/core/comms-agent/store.js';
import type { CommsTransport } from '../src/core/comms-agent/policy.js';

/**
 * `ashlr fleet comms-agent status|runs|drafts|inbox|archive|sends`: the
 * fleet-CLI spelling of the Comms role's journal reads — the same
 * `commsStatus`/`commsRuns`/`commsDrafts`/`commsInbox`/`commsArchive`/
 * `commsSends` projections `phm comms-agent` and the six
 * `fleet_comms_agent_*`/`ashlr_comms_agent_*` MCP tools serve, so the
 * surfaces can never disagree. `run` and `intake` stay on the `phm`
 * spelling; every filter validates through the shared
 * `parseCommsAgent*Args` rule under the identical per-verb flag scoping.
 * `--dir <runs>` retargets the runs root exactly as `phm comms-agent`
 * resolves it; the standing-approvals file stays at its fixed owner path.
 * Hermetic: HOME/ASHLR_HOME/ASHLR_RUNS_DIR/PHM_AGENT_ID are stubbed per
 * test into a mkdtemp root; journals are written through the store's own
 * append helpers under `<runsDir>/comms-agent/`.
 */

let home: string;
let runsDir: string;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'fleet-comms-agent-')));
  vi.stubEnv('HOME', home);
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  runsDir = join(home, '.ashlr-runs');
  vi.stubEnv('ASHLR_RUNS_DIR', runsDir);
  vi.stubEnv('PHM_AGENT_ID', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

const output = () => vi.spyOn(console, 'log').mockImplementation(() => undefined);
const lastJson = (log: ReturnType<typeof output>): any =>
  JSON.parse(String(log.mock.calls.at(-1)?.[0]));

const inboxMessage = (id: string, extra: Record<string, unknown> = {}) => ({
  id, transport: 'email' as const, from: `${id}@example.com`,
  subject: `Subject ${id}`, body: `Body for ${id}`,
  receivedAt: '2026-01-02T00:00:00.000Z', ...extra,
});

const draft = (id: string, extra: Partial<CommsDraft> = {}): CommsDraft => ({
  id, status: 'pending', transport: 'email', recipient: 'ada@example.com',
  subject: `Re: ${id}`, body: `Reply body for ${id}`, messageId: `m-${id}`,
  createdAt: '2026-01-02T01:00:00.000Z', ...extra,
});

const runRecord = (at: string, kept = 1): CommsRunRecord => ({
  at, schema: 'comms-agent.run.v1', lane: 'local',
  laneReason: 'The router selected an available lane.',
  triage: { kept, archived: 1, drafted: 1, deleted: 0 },
  sends: [{ transport: 'email', recipient: 'ada@example.com', status: 'drafted', reason: 'Needs owner approval.' }],
  summaries: [{ id: 'mail-1', class: 'person', summary: 'Question from Ada' }],
});

const send = (at: string, transport: CommsTransport, recipient: string, credentialHandle: string | null = null): SendLogEntry =>
  ({ at, transport, recipient, credentialHandle, result: 'sent' });

describe('fleet comms-agent', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('comms-agent')).toEqual({
      module: './fleet-comms-agent.js', exportName: 'cmdFleetCommsAgent' });
    expect(FLEET_SUBCOMMAND_LOADERS['comms-agent']).toBeTypeOf('function');
  });

  it('status answers the role snapshot — verified zeros on an absent store, nulls on unreadable ones', async () => {
    const log = output();
    expect(await cmdFleetCommsAgent(['status', '--json'])).toBe(0);
    const empty = lastJson(log);
    expect(empty).toMatchObject({
      ok: true, schema: 'comms-agent.status.v1',
      role: { id: 'comms', lane: null, grokRequired: false },
      inbox: 0, drafts: 0, sendsLogged: 0, archived: 0,
      lastRun: { source: 'missing', run: null },
    });
    expect(empty).toHaveProperty('standingApprovals');

    // Fixtures land through the store's own writers under the stubbed
    // runs root — the same files `phm comms-agent` reads.
    await writeInbox(runsDir, [inboxMessage('mail-1'), inboxMessage('mail-2', { labels: ['bulk'] })]);
    await appendDraft(runsDir, draft('d-1'));
    await appendSendLog(runsDir, send('2026-01-02T02:00:00.000Z', 'email', 'ada@example.com', 'phm_mail_main'));
    await appendArchive(runsDir, { ...inboxMessage('old-1'), subject: 'Resolved mail' });
    await appendRunRecord(runsDir, runRecord('2026-01-03T00:00:00.000Z', 2));

    expect(await cmdFleetCommsAgent(['status', '--json'])).toBe(0);
    const snapshot = lastJson(log);
    expect(snapshot).toMatchObject({
      inbox: 2, drafts: 1, sendsLogged: 1, archived: 1,
      lastRun: { source: 'available' },
    });
    expect(snapshot.lastRun.run).toMatchObject({ at: '2026-01-03T00:00:00.000Z', kept: 2 });

    // A malformed inbox is unreadable, not empty: status says unknown.
    writeFileSync(join(runsDir, 'comms-agent', 'inbox.json'), '{ not json', { mode: 0o600 });
    expect(await cmdFleetCommsAgent(['status', '--json'])).toBe(0);
    expect(lastJson(log).inbox).toBeNull();
  });

  it('runs pages the pass journal newest-first under the shared window and limit rules', async () => {
    await appendRunRecord(runsDir, runRecord('2026-01-01T00:00:00.000Z', 1));
    await appendRunRecord(runsDir, runRecord('2026-01-02T00:00:00.000Z', 2));
    await appendRunRecord(runsDir, runRecord('2026-01-03T00:00:00.000Z', 3));
    const log = output();

    expect(await cmdFleetCommsAgent(['runs', '--json'])).toBe(0);
    const page = lastJson(log);
    expect(page).toMatchObject({ ok: true, schema: 'comms-agent.runs.v1', matched: 3, truncated: false, skipped: 0 });
    expect(page.runs.map((run: { at: string }) => run.at)).toEqual([
      '2026-01-03T00:00:00.000Z', '2026-01-02T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
    ]);
    expect(page.runs[0]).toMatchObject({
      lane: 'local', kept: 3, sendOutcomes: { sent: 0, drafted: 1, refused: 0 },
      summaries: [{ id: 'mail-1', class: 'person', summary: 'Question from Ada' }],
    });

    expect(await cmdFleetCommsAgent(['runs', '--since', '2026-01-02T00:00:00.000Z', '--before', '2026-01-03T00:00:00.000Z', '--json'])).toBe(0);
    const windowed = lastJson(log);
    expect(windowed.matched).toBe(1);
    expect(windowed.runs.map((run: { at: string }) => run.at)).toEqual(['2026-01-02T00:00:00.000Z']);

    expect(await cmdFleetCommsAgent(['runs', '--contains', 'router selected', '--limit', '1', '--json'])).toBe(0);
    const clipped = lastJson(log);
    expect(clipped.matched).toBe(3);
    expect(clipped.truncated).toBe(true);
    expect(clipped.runs).toHaveLength(1);

    // A damaged row could be a completed pass: skipped names it, never silent.
    writeFileSync(join(runsDir, 'comms-agent', 'runs.jsonl'), '{ not json\n', { mode: 0o600 });
    expect(await cmdFleetCommsAgent(['runs', '--json'])).toBe(0);
    expect(lastJson(log)).toMatchObject({ matched: 0, skipped: 1, runs: [] });
  });

  it('drafts lists the reply log under the identical status and selector grammar', async () => {
    await appendDraft(runsDir, draft('d-pending', { messageId: 'm-1' }));
    await appendDraft(runsDir, draft('d-sent', {
      status: 'sent', resolvedAt: '2026-01-02T03:00:00.000Z', recipient: 'grace@example.com',
    }));
    await appendDraft(runsDir, draft('d-bus', { transport: 'bus', recipient: 'ops-bus' }));
    const log = output();

    // Default scope is pending only — the same default `phm comms-agent drafts` keeps.
    expect(await cmdFleetCommsAgent(['drafts', '--json'])).toBe(0);
    const pending = lastJson(log);
    expect(pending).toMatchObject({ ok: true, matched: 2, truncated: false, skipped: 0 });
    expect(pending.drafts.map((row: { id: string }) => row.id).sort()).toEqual(['d-bus', 'd-pending']);

    expect(await cmdFleetCommsAgent(['drafts', '--status', 'sent', '--json'])).toBe(0);
    expect(lastJson(log).drafts.map((row: { id: string }) => row.id)).toEqual(['d-sent']);

    expect(await cmdFleetCommsAgent(['drafts', '--status', 'all', '--to', 'ada@example.com', '--json'])).toBe(0);
    expect(lastJson(log).drafts.map((row: { id: string }) => row.id)).toEqual(['d-pending']);

    expect(await cmdFleetCommsAgent(['drafts', '--message-id', 'm-d-bus', '--transport', 'bus', '--json'])).toBe(0);
    expect(lastJson(log).drafts.map((row: { id: string }) => row.id)).toEqual(['d-bus']);

    expect(await cmdFleetCommsAgent(['drafts', '--contains', 'REPLY BODY', '--limit', '1', '--json'])).toBe(0);
    const clipped = lastJson(log);
    expect(clipped.matched).toBe(2);
    expect(clipped.truncated).toBe(true);
    expect(clipped.drafts).toHaveLength(1);

    // --id is the draft id here, exactly like `phm comms-agent drafts --id`.
    expect(await cmdFleetCommsAgent(['drafts', '--id', 'd-sent', '--status', 'all', '--json'])).toBe(0);
    expect(lastJson(log).drafts.map((row: { id: string }) => row.id)).toEqual(['d-sent']);
  });

  it('inbox and archive serve the classified mail rows with the shared filters', async () => {
    await writeInbox(runsDir, [
      inboxMessage('person-1', { receivedAt: '2026-01-02T00:00:00.000Z' }),
      inboxMessage('bulk-1', { from: 'news@example.com', labels: ['bulk'], receivedAt: '2026-01-03T00:00:00.000Z' }),
      inboxMessage('bot-1', { transport: 'slack', from: 'alerts-bot', labels: ['bot'] }),
    ]);
    await appendArchive(runsDir, { ...inboxMessage('old-1', { from: 'bob@example.com' }), subject: 'Old resolved mail', receivedAt: '2025-12-01T00:00:00.000Z' });
    const log = output();

    expect(await cmdFleetCommsAgent(['inbox', '--json'])).toBe(0);
    const page = lastJson(log);
    expect(page).toMatchObject({ ok: true, schema: 'comms-agent.inbox.v1', pending: 3, matched: 3, truncated: false });
    expect(page.standingApprovals).toMatchObject({ accepted: true });
    const byId = Object.fromEntries(page.messages.map((row: { id: string }) => [row.id, row]));
    expect(byId['person-1']).toMatchObject({ class: 'person', transport: 'email', receivedAt: '2026-01-02T00:00:00.000Z' });
    expect(byId['bulk-1']).toMatchObject({ class: 'bulk' });
    expect(byId['bot-1']).toMatchObject({ class: 'bot', transport: 'slack' });
    // The excerpt contract: scrubbed opening text, never the stored body.
    expect(byId['person-1'].excerpt).toContain('Body for person-1');
    expect(byId['person-1']).not.toHaveProperty('body');

    expect(await cmdFleetCommsAgent(['inbox', '--class', 'bulk', '--json'])).toBe(0);
    expect(lastJson(log).messages.map((row: { id: string }) => row.id)).toEqual(['bulk-1']);
    expect(await cmdFleetCommsAgent(['inbox', '--from', 'news@example.com', '--json'])).toBe(0);
    expect(lastJson(log).messages.map((row: { id: string }) => row.id)).toEqual(['bulk-1']);
    expect(await cmdFleetCommsAgent(['inbox', '--transport', 'slack', '--contains', 'BODY FOR BOT-1', '--json'])).toBe(0);
    expect(lastJson(log).messages.map((row: { id: string }) => row.id)).toEqual(['bot-1']);
    expect(await cmdFleetCommsAgent(['inbox', '--since', '2026-01-03T00:00:00.000Z', '--json'])).toBe(0);
    expect(lastJson(log).messages.map((row: { id: string }) => row.id)).toEqual(['bulk-1']);

    expect(await cmdFleetCommsAgent(['archive', '--json'])).toBe(0);
    const archive = lastJson(log);
    expect(archive).toMatchObject({ ok: true, schema: 'comms-agent.archive.v1', matched: 1 });
    expect(archive.messages[0]).toMatchObject({ id: 'old-1', class: 'person', subject: 'Old resolved mail' });
    expect(await cmdFleetCommsAgent(['archive', '--from', 'nobody@example.com', '--json'])).toBe(0);
    expect(lastJson(log).matched).toBe(0);
  });

  it('sends pages the send ledger newest-first and never prints credential handles', async () => {
    await appendSendLog(runsDir, send('2026-01-01T00:00:00.000Z', 'email', 'ada@example.com', 'phm_mail_main'));
    await appendSendLog(runsDir, send('2026-01-02T00:00:00.000Z', 'imessage', '+15550001111'));
    await appendSendLog(runsDir, send('2026-01-03T00:00:00.000Z', 'email', 'grace@example.com', 'phm_mail_backup'));
    const log = output();

    expect(await cmdFleetCommsAgent(['sends', '--json'])).toBe(0);
    const page = lastJson(log);
    expect(page).toMatchObject({ ok: true, schema: 'comms-agent.sends.v1', matched: 3, truncated: false, skipped: 0 });
    expect(page.sends.map((row: { at: string }) => row.at)).toEqual([
      '2026-01-03T00:00:00.000Z', '2026-01-02T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
    ]);
    for (const row of page.sends) expect(row).not.toHaveProperty('credentialHandle');
    expect(JSON.stringify(page)).not.toContain('phm_mail');

    expect(await cmdFleetCommsAgent(['sends', '--transport', 'email', '--to', 'ada@example.com', '--json'])).toBe(0);
    expect(lastJson(log).sends.map((row: { recipient: string }) => row.recipient)).toEqual(['ada@example.com']);
    expect(await cmdFleetCommsAgent(['sends', '--since', '2026-01-02T00:00:00.000Z', '--limit', '1', '--json'])).toBe(0);
    const clipped = lastJson(log);
    expect(clipped.matched).toBe(2);
    expect(clipped.truncated).toBe(true);
    expect(clipped.sends).toHaveLength(1);
  });

  it('frames the mail-carrying reads as one bounded untrusted block', async () => {
    await writeInbox(runsDir, [inboxMessage('person-1')]);
    await appendDraft(runsDir, draft('d-1'));
    await appendArchive(runsDir, { ...inboxMessage('old-1'), subject: 'Resolved mail' });
    await appendRunRecord(runsDir, runRecord('2026-01-03T00:00:00.000Z'));
    const log = output();

    expect(await cmdFleetCommsAgent(['inbox', '--frame', 'claude'])).toBe(0);
    const framed = String(log.mock.calls.at(-1)?.[0]);
    expect(framed).toContain(COMMS_INBOX_FRAME_BEGIN);
    expect(framed).toContain(COMMS_INBOX_FRAME_END);
    expect(framed).toContain('Subject person-1');

    expect(await cmdFleetCommsAgent(['drafts', '--frame=codex', '--json'])).toBe(0);
    const draftsResult = lastJson(log);
    expect(draftsResult.framed).toContain(COMMS_DRAFTS_FRAME_BEGIN);
    expect(draftsResult.framed).toContain(COMMS_DRAFTS_FRAME_END);
    expect(draftsResult.drafts[0].id).toBe('d-1');

    expect(await cmdFleetCommsAgent(['archive', '--frame', 'claude', '--json'])).toBe(0);
    expect(lastJson(log).framed).toContain(COMMS_AGENT_ARCHIVE_FRAME_BEGIN);

    expect(await cmdFleetCommsAgent(['runs', '--frame', 'claude', '--json'])).toBe(0);
    expect(lastJson(log).framed).toContain(COMMS_AGENT_RUNS_FRAME_BEGIN);
  });

  it('--dir retargets the runs root exactly as the comms spelling resolves it', async () => {
    const other = realpathSync(mkdtempSync(join(tmpdir(), 'fleet-comms-agent-dir-')));
    try {
      await writeInbox(other, [inboxMessage('elsewhere-1')]);
      const log = output();
      // The stubbed ASHLR_RUNS_DIR root stays empty — --dir is what reaches
      // the other store, proving the flag is honored rather than ignored.
      expect(await cmdFleetCommsAgent(['inbox', '--dir', other, '--json'])).toBe(0);
      expect(lastJson(log).messages.map((row: { id: string }) => row.id)).toEqual(['elsewhere-1']);
      expect(await cmdFleetCommsAgent(['inbox', '--json'])).toBe(0);
      expect(lastJson(log).matched).toBe(0);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it('prints the identical document the shared core reads return', async () => {
    await writeInbox(runsDir, [inboxMessage('person-1'), inboxMessage('bulk-1', { labels: ['bulk'] })]);
    await appendDraft(runsDir, draft('d-1'));
    const log = output();

    expect(await cmdFleetCommsAgent(['inbox', '--class', 'person', '--json'])).toBe(0);
    const fleetInbox = lastJson(log);
    expect(fleetInbox).toEqual(await commsInbox(runsDir, {}, { class: 'person' }));

    expect(await cmdFleetCommsAgent(['drafts', '--status', 'all', '--json'])).toBe(0);
    expect(lastJson(log)).toEqual(await commsDrafts(runsDir, { status: 'all' }));
  });

  it('reports unavailable with the MCP reason when a store read throws', async () => {
    mkdirSync(join(runsDir, 'comms-agent', 'inbox.json'), { recursive: true });
    const log = output();
    expect(await cmdFleetCommsAgent(['inbox', '--json'])).toBe(1);
    expect(lastJson(log)).toEqual({
      schema: 'comms-agent.inbox.v1', status: 'unavailable', reason: 'comms-agent-inbox-unreadable' });
    // status degrades per-store instead: the same unreadable inbox is a
    // null count, never a thrown read — unknown stays unknown either way.
    expect(await cmdFleetCommsAgent(['status', '--json'])).toBe(0);
    expect(lastJson(log).inbox).toBeNull();
  });

  it('refuses the write verbs and every out-of-scope flag as usage', async () => {
    const log = output();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const argv of [
      [], ['bogus'], ['run'], ['intake'], ['status', 'extra'],
      ['status', '--limit', '5'], ['status', '--transport', 'email'], ['status', '--frame', 'claude'],
      ['runs', '--transport', 'email'], ['runs', '--status', 'sent'], ['runs', '--to', 'a@b.c'],
      ['runs', '--id', 'x'], ['runs', '--class', 'person'], ['runs', '--from', 'a@b.c'],
      ['runs', '--message-id', 'm'], ['runs', '--frame', 'claude', '--frame', 'codex'],
      ['drafts', '--class', 'person'], ['drafts', '--from', 'a@b.c'],
      ['inbox', '--status', 'sent'], ['inbox', '--to', 'a@b.c'], ['inbox', '--message-id', 'm'],
      ['archive', '--status', 'all'], ['sends', '--status', 'sent'], ['sends', '--id', 'x'],
      ['sends', '--frame', 'claude'], ['sends', '--class', 'person'],
      ['inbox', '--limit'], ['inbox', '--limit', '0'], ['inbox', '--limit', '201'], ['inbox', '--limit', 'x'],
      ['inbox', '--transport', 'carrier-pigeon'], ['inbox', '--class', 'bogus'],
      ['inbox', '--since', 'not-a-time'], ['drafts', '--status', 'bogus'],
      ['inbox', '--dir'], ['inbox', '--dir', runsDir, '--dir', runsDir],
      ['inbox', '--contains', 'a', '--contains', 'b'], ['inbox', '--bogus'],
      ['inbox', '--frame', 'not-a-cli'],
    ]) {
      expect(await cmdFleetCommsAgent(argv)).toBe(2);
    }
    // --json answers the standard read-only refusal envelope on stdout.
    expect(await cmdFleetCommsAgent(['inbox', '--bogus', '--json'])).toBe(2);
    expect(lastJson(log)).toMatchObject({
      schemaVersion: 1, command: 'comms-agent', readOnly: true,
      error: { code: 'usage' } });
  });

  it('prints usage on --help and exits 0', async () => {
    const log = output();
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await cmdFleetCommsAgent(['--help'])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet comms-agent');
    expect(err).not.toHaveBeenCalled();
  });
});
