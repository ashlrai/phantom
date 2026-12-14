/**
 * `ashlr fleet comms-status` — the fleet-CLI spelling of `phm comms status
 * --json`, the owner comms status rollup (`readOwnerCommsStatus`, the
 * `comms.owner-thread.status.v1` projection). Both spellings run the one
 * core read, so the surfaces can never disagree: same object under
 * --json, same `ownerCommsStatusLines` human rendering by default, same
 * null-count honesty. The gap this closes: the unified comms inbox's
 * `owner-mirror-pending` and `comms-request-undelivered` items deep-link
 * `phm comms status --json` — a spelling an agent confined to
 * `ashlr fleet` could not run — while `fleet_comms_status` and
 * `ashlr_comms_status` already serve the identical projection over MCP.
 *
 * Hermetic: injected status reads and crafted owner-thread fixtures
 * under temp runs dirs — never the real home, owner config, owner thread
 * or pause/kill stores.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleet } from '../src/cli/fleet-entry.js';
import { cmdFleetCommsStatus, type FleetCommsStatusDeps } from '../src/cli/fleet-comms-status.js';
import { cmdCommsOwnerStatus } from '../src/cli/comms-owner-thread.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import {
  ownerCommsStatusLines, readOwnerCommsStatus,
  type OwnerCommsStatus, type OwnerThreadOptions,
} from '../src/core/comms/owner-thread.js';
import type { OwnerThreadSettings } from '../src/core/comms/owner-channel.js';

const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true }));
});

const settings: OwnerThreadSettings = {
  owners: {
    desktop: 'local-owner', telegram: 'telegram:100', email: 'email:owner@example.com',
    imessage: 'owner@example.com', slack: 'U0123456789',
  },
  secretHandles: { telegram: 'phm_TELEGRAM_BOT_TOKEN', email: 'phm_EMAIL_CREDENTIAL', slack: 'phm_SLACK_BOT_TOKEN' },
  imessageBridge: 'loopback',
  confirmed: true,
  team: [
    { channel: 'bus', id: 'local-owner' },
    { channel: 'telegram', id: 'telegram:100' },
    { channel: 'email', id: 'email:owner@example.com' },
    { channel: 'imessage', id: 'owner@example.com' },
    { channel: 'slack', id: 'U0123456789' },
  ],
};

const status = (over: Partial<OwnerCommsStatus> = {}): OwnerCommsStatus => ({
  schema: 'comms.owner-thread.status.v1',
  claimKey: 'queue:RQ-COMMS-UNIFIED-1',
  threadId: 'owner',
  kill: false,
  paused: false,
  messages: 4,
  awaitingReply: 1,
  undeliveredReplies: 0,
  pendingMirrors: 0,
  pendingPlanReplies: 0,
  receiptsCoverage: null,
  archivesCoverage: { archives: 0, skipped: 0 },
  adapters: [{
    id: 'desktop', configured: true, enabled: true, halted: false,
    secretHandle: null, reason: 'Native desktop thread is configured.', nextStep: null,
  }],
  replyGap: [{
    teammate: 'Teammate', lastInboundAt: null, lastOutboundAt: null,
    unansweredCount: 0, oldestUnansweredMs: 0, state: 'unknown',
  }],
  ...over,
});

/** A temp runs dir; `corrupt` writes an unreadable owner-thread record. */
function runsDir(corrupt = false): string {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-comms-status-'));
  roots.push(dir);
  const leader = join(dir, 'leader');
  mkdirSync(leader, { recursive: true });
  if (corrupt) writeFileSync(join(leader, 'owner-thread.json'), '{not json');
  return dir;
}

function ownerOptions(dir: string, over: Partial<OwnerThreadOptions> = {}): OwnerThreadOptions {
  return {
    runsDir: dir,
    settings,
    now: () => 1_700_000_000_000,
    halted: false,
    paused: false,
    ...over,
  };
}

/** Run one spelling capturing exactly its own stdout/stderr lines. */
async function capture(run: () => Promise<number>): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [], err: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { out.push(String(a[0])); });
  const error = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { err.push(String(a[0])); });
  try {
    return { code: await run(), out, err };
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
}

const fleet = (args: string[], d: FleetCommsStatusDeps = {}) =>
  capture(() => cmdFleetCommsStatus(args, d));

describe('fleet comms-status', () => {
  it('is registered under the fleet naming convention and resolves through the dispatcher', async () => {
    expect(resolveFleetSubcommand('comms-status')).toEqual({
      module: './fleet-comms-status.js', exportName: 'cmdFleetCommsStatus' });
    expect('comms-status' in FLEET_SUBCOMMAND_LOADERS).toBe(true);
    // --help through the real dispatcher prints usage and exits 0 — the
    // convention path hands argv to the module before the generic scan.
    const { code, out } = await capture(() => cmdFleet(['comms-status', '--help']));
    expect(code).toBe(0);
    expect(out[0]).toContain('Usage: ashlr fleet comms-status');
  });

  it('prints fleet usage for --help/-h anywhere and exits 0 without running the read', async () => {
    const spy = vi.fn(status);
    const { code, out, err } = await fleet(['--json', '--help'], { status: spy });
    expect(code).toBe(0);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain('Usage: ashlr fleet comms-status');
    expect(err).toHaveLength(0);
    expect(spy).not.toHaveBeenCalled();
    const short = await fleet(['-h'], { status: spy });
    expect(short.code).toBe(0);
    expect(short.out[0]).toContain('Usage: ashlr fleet comms-status');
    expect(spy).not.toHaveBeenCalled();
  });

  it('rejects every other token as usage — exit 2, usage on stderr', async () => {
    const spy = vi.fn(status);
    for (const args of [['--bogus'], ['extra'], ['status'], ['send-owner'], ['--root', '/tmp'], ['--json', '--json'], ['--json', 'x'], ['--frame', 'claude']]) {
      const { code, out, err } = await fleet(args, { status: spy });
      expect(code).toBe(2);
      expect(err.join('\n')).toContain('Usage: ashlr fleet comms-status');
      expect(spy).not.toHaveBeenCalled();
      if (args.includes('--json')) {
        expect(out).toHaveLength(1);
        expect(JSON.parse(out[0]!).error.code).toBe('usage');
      } else {
        expect(out).toHaveLength(0);
      }
    }
  });

  it('answers a --json usage error with the typed command envelope on stdout', async () => {
    const { code, out, err } = await fleet(['--bogus', '--json']);
    expect(code).toBe(2);
    expect(err.join('\n')).toContain('Usage: ashlr fleet comms-status');
    expect(out).toHaveLength(1);
    const body = JSON.parse(out[0]!);
    expect(body).toMatchObject({
      schemaVersion: 1, command: 'comms-status', readOnly: true,
      error: { code: 'usage', fix: 'Run: phm fleet comms-status --help' },
    });
    expect(typeof body.error.message).toBe('string');
    expect(body.error.message).toContain('Usage: ashlr fleet comms-status');
  });

  it('prints the comms.owner-thread.status.v1 object under --json and the shared human lines by default', async () => {
    const d = { status: () => status() };
    const json = await fleet(['--json'], d);
    expect(json.code).toBe(0);
    expect(json.err).toHaveLength(0);
    expect(json.out).toHaveLength(1);
    expect(JSON.parse(json.out[0]!)).toEqual(status());
    const human = await fleet([], d);
    expect(human.code).toBe(0);
    expect(human.err).toHaveLength(0);
    expect(human.out).toHaveLength(1);
    expect(human.out[0]).toBe(ownerCommsStatusLines(status()).join('\n'));
    expect(human.out[0]).toContain('awaiting reply: 1');
    expect(human.out[0]).toContain('  desktop: enabled');
  });

  it('is byte-identical to `phm comms status --json` and its owner-status view for the same thread', async () => {
    const dir = runsDir();
    const leader = join(dir, 'leader');
    mkdirSync(leader, { recursive: true });
    writeFileSync(join(leader, 'owner-thread.json'), JSON.stringify({
      v: 1, threadId: 'owner', deliveries: {},
      messages: [{
        seq: 1, id: 'm1', idempotencyKey: 'inbound-key-1', channel: 'desktop',
        senderId: 'local-owner', direction: 'inbound',
        at: '2026-11-18T10:00:00.000Z', text: 'status check',
      }],
    }));
    const options = ownerOptions(dir);
    const commsJson = await capture(() => cmdCommsOwnerStatus(true, options));
    const fleetJson = await fleet(['--json'], { status: () => readOwnerCommsStatus(options) });
    expect(fleetJson.code).toBe(0);
    expect(commsJson.code).toBe(0);
    // The --json spellings print the same comms.owner-thread.status.v1
    // object byte for byte.
    expect(fleetJson.out).toEqual(commsJson.out);
    expect(JSON.parse(fleetJson.out[0]!)).toMatchObject({
      schema: 'comms.owner-thread.status.v1',
      claimKey: 'queue:RQ-COMMS-UNIFIED-1', threadId: 'owner',
      messages: 1, awaitingReply: 1, undeliveredReplies: 0,
    });
    // And the human spellings print the same ownerCommsStatusLines.
    const commsHuman = await capture(() => cmdCommsOwnerStatus(false, options));
    const fleetHuman = await fleet([], { status: () => readOwnerCommsStatus(options) });
    expect(fleetHuman.code).toBe(0);
    expect(fleetHuman.out).toEqual([commsHuman.out.join('\n')]);
    expect(fleetHuman.out[0]).toContain('awaiting reply: 1');
  });

  it('serves the real readOwnerCommsStatus projection from a crafted thread, read-only', async () => {
    const dir = runsDir();
    const leader = join(dir, 'leader');
    mkdirSync(leader, { recursive: true });
    writeFileSync(join(leader, 'owner-thread.json'), JSON.stringify({
      v: 1, threadId: 'owner', deliveries: {},
      messages: [{
        seq: 1, id: 'm1', idempotencyKey: 'inbound-key-1', channel: 'desktop',
        senderId: 'local-owner', direction: 'inbound',
        at: '2026-11-18T10:00:00.000Z', text: 'status check',
      }],
    }));
    const { code, out } = await fleet(['--json'], { status: () => readOwnerCommsStatus(ownerOptions(dir)) });
    expect(code).toBe(0);
    const report = JSON.parse(out[0]!) as OwnerCommsStatus;
    expect(report.schema).toBe('comms.owner-thread.status.v1');
    expect(report.claimKey).toBe('queue:RQ-COMMS-UNIFIED-1');
    expect(report.messages).toBe(1);
    // One live inbound no recorded outbound cites: the awaiting mark is real.
    expect(report.awaitingReply).toBe(1);
    expect(report.undeliveredReplies).toBe(0);
    // Every configured channel reports enabled under the crafted settings;
    // secret handles surface as names only, never values.
    expect(report.adapters.map(adapter => adapter.id)).toEqual(['desktop', 'telegram', 'email', 'imessage', 'slack']);
    expect(report.adapters.every(adapter => adapter.enabled)).toBe(true);
    expect(report.adapters.find(adapter => adapter.id === 'telegram')?.secretHandle).toBe('phm_TELEGRAM_BOT_TOKEN');
    // No teammate evidence under the temp runs dir: the gap read is unknown, never ok.
    expect(report.replyGap).toEqual([expect.objectContaining({ state: 'unknown' })]);
    // The wire carries each secret handle's configured name — the settings
    // store names only, so a value can never reach the document.
    expect(out[0]).toContain('phm_TELEGRAM_BOT_TOKEN');
  });

  it('keeps counts null when the thread cannot be read — unknown stays unknown, never 0', async () => {
    const dir = runsDir(true);
    const { code, out } = await fleet(['--json'], { status: () => readOwnerCommsStatus(ownerOptions(dir)) });
    expect(code).toBe(0);
    const report = JSON.parse(out[0]!) as OwnerCommsStatus;
    expect(report.schema).toBe('comms.owner-thread.status.v1');
    expect(report.messages).toBeNull();
    expect(report.awaitingReply).toBeNull();
    expect(report.undeliveredReplies).toBeNull();
    // Adapter states still answer from settings alone.
    expect(report.adapters).toHaveLength(5);
    const human = await fleet([], { status: () => readOwnerCommsStatus(ownerOptions(dir)) });
    expect(human.out[0]).toContain('messages: unknown');
    expect(human.out[0]).toContain('awaiting reply: unknown');
  });

  it('propagates a throwing read the same way `phm comms status` does — never an invented rollup', async () => {
    const spy = vi.fn(() => { throw new Error('owner config store unreadable'); });
    await expect(fleet(['--json'], { status: spy })).rejects.toThrow('owner config store unreadable');
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
