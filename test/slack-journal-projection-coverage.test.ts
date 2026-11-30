/**
 * Bounded Slack journal projection coverage: `readSlackJournal` keeps the
 * newest `limit` valid rows and flags `projectionOmitted` when valid stored
 * observations fall past it. Every surface consuming that read must carry
 * the flag rather than present retained-window counts as the whole journal:
 * the trace read (`journalProjectionOmitted`), `phm channels slack status`
 * (`journal.projectionOmitted`, and the all-ignored `next` step stays
 * unclaimed), both exit-0 verdicts (`fleet slack-trace`, `fleet
 * slack-evidence`), the dot-evidence packet and the desktop bridge view.
 * Fixture rows use the minimal valid shape so more than 4096 fit inside the
 * 256 KiB journal cap — the only way the flag is reachable at limit 4096.
 * Fake ids only; no sockets, credentials or message text.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readSlackRequestTrace, type SlackRequestTraceRead } from '../src/core/agents/slack-request-trace.js';
import { slackJournalPath } from '../src/core/agents/slack-journal.js';
import { buildSlackBridgeStatus } from '../src/core/agents/slack-status.js';
import { projectSlackBridgeStatus } from '../src/core/web/slack-bridge-read-api.js';
import { cmdFleetSlackTrace } from '../src/cli/fleet-slack-trace.js';
import { cmdFleetSlackEvidence } from '../src/cli/fleet-slack-evidence.js';
import { readSlackEvidenceBundle } from '../src/core/agents/slack-evidence-bundle.js';
import { buildDotEvidencePacket, type DotEvidenceDeps } from '../src/core/comms/dot-evidence-packet.js';

const CH = 'C0FAKE0099';
const THREAD = '1731000000.000100';
const MSG = '1731000010.000100';
const REPLY = '1731000050.000100';
const AT = '2026-11-14T00:00:00.000Z';
const NOW = new Date('2026-11-14T01:00:00.000Z');

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'slack-proj-coverage-'));
  roots.push(dir);
  return { runsDir: join(dir, 'runs'), stateRoot: join(dir, 'state'),
    configPath: join(dir, 'agent-network.toml'), commsPath: join(dir, 'comms.toml') };
}

/** >4096 minimal valid rows inside the 256 KiB cap: the projection drops the oldest. */
function writeCrowdedJournal(runsDir: string, rows = 4100): void {
  mkdirSync(join(runsDir, 'slack-bridge'), { recursive: true, mode: 0o700 });
  const line = '{"at":"2026-11-14T00:00:00.000Z","decision":"ignored"}\n';
  writeFileSync(slackJournalPath(runsDir), line.repeat(rows), { mode: 0o600 });
}

const answeredTrace = (omitted?: true): SlackRequestTraceRead => ({
  asOf: NOW.toISOString(),
  rows: [{ at: AT, channelId: CH, threadTs: THREAD, messageTs: MSG, ingress: 'posted', outcome: 'answered', replyTs: REPLY }],
  counts: { total: 1, answered: 1, uncertain: 0, busFailed: 0, unanswered: 0 },
  sources: { journal: 'ok', sends: 'ok' },
  ...(omitted === true ? { journalProjectionOmitted: true } : {}),
});

describe('slack journal projection coverage', () => {
  it('readSlackRequestTrace carries journalProjectionOmitted and the trace CLI refuses exit 0', async () => {
    const p = setup();
    writeCrowdedJournal(p.runsDir);
    const trace = readSlackRequestTrace({ runsDir: p.runsDir, stateRoot: p.stateRoot, now: () => NOW });
    expect(trace.sources.journal).toBe('ok');
    expect(trace.journalProjectionOmitted).toBe(true);
    // The retained window holds only ignored rows, so no trace rows exist.
    expect(trace.rows).toEqual([]);
    expect(trace.counts.total).toBe(0);

    // A complete window with the same all-answered evidence still exits 0;
    // the flag alone must block the verdict.
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const complete = await cmdFleetSlackTrace([], { readTrace: () => answeredTrace(), now: () => NOW });
    expect(complete).toBe(0);
    const omitted = await cmdFleetSlackTrace([], { readTrace: () => answeredTrace(true), now: () => NOW });
    expect(omitted).toBe(1);
    const json = await cmdFleetSlackTrace(['--json'], { readTrace: () => answeredTrace(true), now: () => NOW });
    expect(json).toBe(1);
    const payload = JSON.parse(String(log.mock.calls.at(-1)![0]));
    expect(payload.journalProjectionOmitted).toBe(true);
    expect(payload.counts).toEqual({ total: 1, answered: 1, uncertain: 0, busFailed: 0, unanswered: 0 });
  });

  it('fleet slack-trace human output names the omitted projection', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const code = await cmdFleetSlackTrace([], { readTrace: () => answeredTrace(true), now: () => NOW });
    expect(code).toBe(1);
    expect(log.mock.calls.map((c) => String(c[0])).join('\n'))
      .toContain('journal projection omitted valid stored rows');
  });

  it('fleet slack-evidence carries the flag through the bundle and refuses exit 0', async () => {
    const bundle = (omitted?: true) => ({
      schema: 'phantom.fleet.slack-evidence.v1' as const,
      scope: 'test scope', thread: THREAD, collectionScope: { thread: THREAD },
      asOf: NOW.toISOString(),
      rows: [{ at: AT, channelId: CH, threadTs: THREAD, messageTs: MSG, ingress: 'posted' as const, outcome: 'answered' as const, replyTs: REPLY }],
      counts: { total: 1, answered: 1, uncertain: 0, busFailed: 0, unanswered: 0 },
      sources: { journal: 'ok' as const, sends: 'ok' as const },
      ...(omitted === true ? { journalProjectionOmitted: true } : {}),
    }) as ReturnType<typeof readSlackEvidenceBundle>;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const complete = await cmdFleetSlackEvidence(['--thread', THREAD, '--json'], { readBundle: () => bundle() });
    expect(complete).toBe(0);
    const omitted = await cmdFleetSlackEvidence(['--thread', THREAD, '--json'], { readBundle: () => bundle(true) });
    expect(omitted).toBe(1);
  });

  it('buildSlackBridgeStatus reports journal.projectionOmitted and the desktop view carries it', () => {
    const p = setup();
    writeCrowdedJournal(p.runsDir);
    const status = buildSlackBridgeStatus({ ...p, now: () => NOW });
    expect(status.journal.state).toBe('ok');
    expect(status.journal.projectionOmitted).toBe(true);
    // Counts describe the retained newest window only: 4100 stored, 4096 kept.
    expect(status.journal.ignored).toBe(4096);
    expect(status.journal.ingested).toBe(0);
    const view = projectSlackBridgeStatus(status);
    expect(view.journal.projectionOmitted).toBe(true);
    expect(view.journal.ignored).toBe(4096);
  });

  it('a complete journal omits the flag everywhere', () => {
    const p = setup();
    mkdirSync(join(p.runsDir, 'slack-bridge'), { recursive: true, mode: 0o700 });
    writeFileSync(slackJournalPath(p.runsDir),
      '{"at":"2026-11-14T00:00:00.000Z","decision":"ignored","reason":"untrusted-sender"}\n', { mode: 0o600 });
    const status = buildSlackBridgeStatus({ ...p, now: () => NOW });
    expect(status.journal.projectionOmitted).toBeUndefined();
    expect(projectSlackBridgeStatus(status).journal.projectionOmitted).toBeUndefined();
    const trace = readSlackRequestTrace({ runsDir: p.runsDir, stateRoot: p.stateRoot, now: () => NOW });
    expect(trace.journalProjectionOmitted).toBeUndefined();
    expect('journalProjectionOmitted' in trace).toBe(false);
  });

  it('the all-ignored next step is not claimed over an omitted projection tail', () => {
    const p = setup();
    writeCrowdedJournal(p.runsDir);
    // A ready bridge config so nextStep reaches the journal-count branch.
    writeFileSync(p.configPath, `[team]
identities = [
  { channel = "slack", id = "U0FAKE0099" },
]

[slack]
team_id = "T0FAKE0099"
own_user_id = "U0FAKE0100"
own_bot_id = "B0FAKE0100"
bot_token_ref = "phm_SLACK_AGENTNET_BOT_TOKEN"
app_token_ref = "phm_SLACK_AGENTNET_APP_TOKEN"

[[slack.map]]
topic = "leaders"
channel = "C0FAKE0101"
`, { mode: 0o600 });
    const status = buildSlackBridgeStatus({ ...p, now: () => NOW });
    expect(status.ready).toBe(true);
    expect(status.journal.projectionOmitted).toBe(true);
    // Older ingested rows may sit in the dropped tail: "every observed event
    // was ignored" would be unproven, so the generic probe step stands.
    expect(status.next).toBe('mapping is ready; run phm channels slack probe --json for authenticated identity, then phm channels slack run --seconds 60 --json');
  });

  it('the dot-evidence packet carries journalProjectionOmitted on its slack section', () => {
    const deps: DotEvidenceDeps = {
      now: () => NOW,
      readRuntime: () => { throw new Error('no runtime'); },
      readTailnet: () => { throw new Error('no tailnet'); },
      readBoard: () => { throw new Error('no board'); },
      readSlack: () => answeredTrace(true),
      transport: { phantomToDot: 'unverified', teammateTransport: 'unverified', hostQualification: 'unverified' },
      bridgeOwner: () => null,
    };
    const packet = buildDotEvidencePacket(deps);
    expect(packet.slack).toEqual({
      counts: { total: 1, answered: 1, uncertain: 0, busFailed: 0, unanswered: 0 },
      sources: { journal: 'ok', sends: 'ok' },
      journalProjectionOmitted: true,
    });
    const complete = buildDotEvidencePacket({ ...deps, readSlack: () => answeredTrace() });
    expect(complete.slack).toEqual({
      counts: { total: 1, answered: 1, uncertain: 0, busFailed: 0, unanswered: 0 },
      sources: { journal: 'ok', sends: 'ok' },
    });
  });
});
