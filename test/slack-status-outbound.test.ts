/**
 * Slack bridge status `outbound` section - the send-side sibling of the
 * inbound `journal`: delivery outcomes and claim-notice pass tallies
 * folded from <runs>/slack-bridge/outbound.jsonl. Unknown stays unknown:
 * an unverifiable journal read reports null counts, a degraded parse
 * reports verified floors with `skipped`, and `next` names the reconcile
 * step only for adverse outcomes the retained window actually records.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { buildSlackBridgeStatus, slackBridgeStatusLines } from '../src/core/agents/slack-status.js';
import { recordSlackOutbound, slackOutboundJournalPath } from '../src/core/agents/slack-outbound.js';

const roots: string[] = [];
function root(): string {
  const dir = mkdtempSync(join(tmpdir(), 'slack-status-outbound-'));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const TOML = `[team]
identities = [ { channel = "slack", id = "U0TEAMHUMAN" } ]

[slack]
team_id = "T0WORKSPACE"
bot_token_ref = "phm_SLACK_AGENTNET_BOT_TOKEN"
app_token_ref = "phm_SLACK_AGENTNET_APP_TOKEN"

[[slack.map]]
topic = "leaders"
channel = "C0AGENTNET"
`;

function fixture(): { configPath: string; runsDir: string; commsPath: string } {
  const dir = root();
  const configPath = join(dir, 'agent-network.toml');
  writeFileSync(configPath, TOML, { mode: 0o600 });
  return { configPath, runsDir: join(dir, 'runs'), commsPath: join(dir, 'comms.toml') };
}

const READY_NEXT = 'mapping is ready; run phm channels slack probe --json for authenticated identity, then phm channels slack run --seconds 60 --json';

describe('buildSlackBridgeStatus outbound section', () => {
  it('reports a verified-absent journal as missing with real zero counts', () => {
    const status = buildSlackBridgeStatus(fixture());
    expect(status.outbound).toEqual({
      state: 'missing',
      lastAt: null,
      deliveries: { sent: 0, duplicate: 0, uncertain: 0, refused: 0 },
      passes: { completed: 0, degraded: 0, halted: 0, dryRun: 0 },
    });
    expect(status.next).toBe(READY_NEXT);
    expect(slackBridgeStatusLines(status).some((l) => l.startsWith('outbound: missing'))).toBe(true);
  });

  it('folds delivery outcomes and disjoint notice-pass buckets over the retained window', () => {
    const f = fixture();
    const rows: Parameters<typeof recordSlackOutbound>[0][] = [
      { at: '2026-01-01T00:00:00.000Z', kind: 'delivery', status: 'sent', topic: 'leaders' },
      { at: '2026-01-01T00:01:00.000Z', kind: 'delivery', status: 'sent' },
      { at: '2026-01-01T00:02:00.000Z', kind: 'delivery', status: 'duplicate' },
      { at: '2026-01-01T00:03:00.000Z', kind: 'delivery', status: 'uncertain', reason: 'post-uncertain', envelopeId: 'env-1' },
      { at: '2026-01-01T00:04:00.000Z', kind: 'delivery', status: 'refused', reason: 'audience-unproven', topic: 'leaders' },
      { at: '2026-01-01T00:05:00.000Z', kind: 'notice-pass', status: 'completed', planned: 3, sent: 3, failed: 0, skipped: 0 },
      { at: '2026-01-01T00:06:00.000Z', kind: 'notice-pass', status: 'completed', planned: 2, sent: 1, failed: 1 },
      { at: '2026-01-01T00:07:00.000Z', kind: 'notice-pass', status: 'dry-run', planned: 4 },
      { at: '2026-01-01T00:08:00.000Z', kind: 'notice-pass', status: 'board-unavailable', reason: 'board-read-failed' },
      { at: '2026-01-01T00:09:00.000Z', kind: 'notice-pass', status: 'error', reason: 'pass-threw' },
      { at: '2026-01-01T00:10:00.000Z', kind: 'notice-pass', status: 'ledger-unavailable' },
    ];
    for (const row of rows) expect(recordSlackOutbound(row, { runsDir: f.runsDir })).toBe('recorded');
    const status = buildSlackBridgeStatus(f);
    expect(status.outbound.state).toBe('ok');
    expect(status.outbound.lastAt).toBe('2026-01-01T00:10:00.000Z');
    expect(status.outbound.deliveries).toEqual({ sent: 2, duplicate: 1, uncertain: 1, refused: 1 });
    expect(status.outbound.passes).toEqual({ completed: 1, degraded: 1, halted: 3, dryRun: 1 });
    expect(status.outbound).not.toHaveProperty('skipped');
    expect(status.outbound).not.toHaveProperty('projectionOmitted');
    // Adverse sends take the next step over adverse passes.
    expect(status.next).toContain('2 Slack send outcome(s) unconfirmed or refused');
    expect(status.next).toContain('phm channels slack run --seconds 60 --json');
    expect(status.next).not.toContain('claim-notice');
  });

  it('names the claim-notice reconcile step when only passes are adverse', () => {
    const f = fixture();
    expect(recordSlackOutbound({ at: '2026-01-01T00:00:00.000Z', kind: 'delivery', status: 'sent' }, { runsDir: f.runsDir })).toBe('recorded');
    expect(recordSlackOutbound({ at: '2026-01-01T00:01:00.000Z', kind: 'notice-pass', status: 'prev-unavailable' }, { runsDir: f.runsDir })).toBe('recorded');
    expect(recordSlackOutbound({ at: '2026-01-01T00:02:00.000Z', kind: 'notice-pass', status: 'completed', failed: 2 }, { runsDir: f.runsDir })).toBe('recorded');
    const status = buildSlackBridgeStatus(f);
    expect(status.outbound.state).toBe('ok');
    expect(status.outbound.deliveries).toEqual({ sent: 1, duplicate: 0, uncertain: 0, refused: 0 });
    expect(status.outbound.passes).toEqual({ completed: 0, degraded: 1, halted: 1, dryRun: 0 });
    expect(status.next).toContain('2 Slack claim-notice pass(es) halted or degraded');
    expect(status.next).toContain('phm fleet claim-notices --dry-run --json');
  });

  it('keeps counts as verified floors and carries skipped on a degraded parse', () => {
    const f = fixture();
    const path = slackOutboundJournalPath(f.runsDir);
    mkdirSync(join(f.runsDir, 'slack-bridge'), { recursive: true, mode: 0o700 });
    writeFileSync(path,
      '{"at":"2026-01-01T00:00:00.000Z","kind":"delivery","status":"sent"}\n' +
      'this is not json\n' +
      '{"at":"2026-01-01T00:01:00.000Z","kind":"delivery","status":"refused","reason":"audience-unproven"}\n',
      { mode: 0o600 });
    const status = buildSlackBridgeStatus(f);
    expect(status.outbound.state).toBe('degraded');
    expect(status.outbound.skipped).toBe(1);
    expect(status.outbound.deliveries).toEqual({ sent: 1, duplicate: 0, uncertain: 0, refused: 1 });
    expect(status.outbound.passes).toEqual({ completed: 0, degraded: 0, halted: 0, dryRun: 0 });
    expect(status.outbound.lastAt).toBe('2026-01-01T00:01:00.000Z');
    expect(status.next).toContain('unconfirmed or refused');
  });

  it('reports null counts and the verify hint when the journal cannot be read', () => {
    const f = fixture();
    const path = slackOutboundJournalPath(f.runsDir);
    mkdirSync(join(f.runsDir, 'slack-bridge'), { recursive: true, mode: 0o700 });
    // Past the 256 KiB journal cap the bounded read refuses the file, so
    // the status read verifies no rows - counts stay unknown, never zero.
    writeFileSync(path, 'x'.repeat(300 * 1024), { mode: 0o600 });
    const status = buildSlackBridgeStatus(f);
    expect(status.outbound.state).toBe('degraded');
    expect(status.outbound.deliveries).toBeNull();
    expect(status.outbound.passes).toBeNull();
    expect(status.outbound.lastAt).toBeNull();
    expect(status.outbound).not.toHaveProperty('skipped');
    expect(status.outbound).not.toHaveProperty('projectionOmitted');
    expect(status.next).toBe('the Slack outbound journal could not be verified - inspect <runs>/slack-bridge/outbound.jsonl on the host');
    expect(slackBridgeStatusLines(status).some((l) => l.includes('counts=unknown'))).toBe(true);
  });

  it('marks counts as covering the retained projection when valid rows are omitted', () => {
    const f = fixture();
    const path = slackOutboundJournalPath(f.runsDir);
    mkdirSync(join(f.runsDir, 'slack-bridge'), { recursive: true, mode: 0o700 });
    // 4100 minimal valid rows fit under the 256 KiB cap but exceed the
    // 4096-entry projection - the oldest verified row is omitted and the
    // flag must say the counts cover the retained window only.
    const line = '{"at":"2026-01-01","kind":"delivery","status":"sent"}\n';
    writeFileSync(path, line.repeat(4100), { mode: 0o600 });
    const status = buildSlackBridgeStatus(f);
    expect(status.outbound.state).toBe('ok');
    expect(status.outbound.projectionOmitted).toBe(true);
    expect(status.outbound.deliveries?.sent).toBe(4096);
    expect(status.outbound.lastAt).toBe('2026-01-01');
    expect(status.next).toBe(READY_NEXT);
  });

  it('keeps config-step precedence over outbound hints', () => {
    const f = fixture();
    rmSync(f.configPath);
    expect(recordSlackOutbound({ at: '2026-01-01T00:00:00.000Z', kind: 'delivery', status: 'refused' }, { runsDir: f.runsDir })).toBe('recorded');
    const status = buildSlackBridgeStatus(f);
    expect(status.config.state).toBe('missing');
    expect(status.next).toContain('agent-network.toml');
  });
});
