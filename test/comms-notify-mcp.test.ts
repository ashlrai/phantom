/**
 * ashlr_comms_notify_rules + ashlr_comms_notify_route: the owner
 * update-routing reads over the native MCP surface — the same
 * readNotifyRules and planUpdateDelivery projections `phm notify rules
 * --json` and `phm notify route <update.json> --json` serve, reached
 * through the one shared adapter in `src/core/comms/notify-mcp.ts` that
 * the isolated fleet server's `fleet_notify_rules`/`fleet_notify_route`
 * also serve. `ashlr_comms_channels` reports each owner channel's
 * connectivity row and `ashlr_comms_status`/`ashlr_comms_diagnose` the
 * owner-thread adapters' live states — but an agent composing an owner
 * update still had to shell out for the routing table and the
 * per-update delivery plan; these two reads close that gap.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * the zero-argument rules schema, the bounded update/availability
 * route schema that refuses every unknown key before any store read,
 * the read-class KILL exemption and the shared secret scrub every
 * native result passes — while the reads themselves run against the
 * hermetic HOME exactly as `phm notify` resolves it: the owner config
 * dir stays server-owned at `<realHome>/.ashlr`, which neither HOME nor
 * ASHLR_* variables can retarget in production (under Vitest the
 * relocated HOME is the process home, so the fixtures below are the
 * same files `phm notify` would read). The deps seam is exercised
 * directly for the file-vs-defaults source and the
 * unavailable-on-throw honesty the live filesystem cannot be made to
 * produce on demand.
 *
 * Hermetic: HOME/ASHLR_HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; no real ~/.ashlr, ~/.ashlr-runs or agent-network.toml
 * is touched.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import {
  COMMS_NOTIFY_UPDATE_MAX_BYTES, parseCommsNotifyRouteArgs, parseCommsNotifyRulesArgs,
  readCommsNotifyRoute, readCommsNotifyRules,
  handleCommsNotifyRouteTool, handleCommsNotifyRulesTool,
} from '../src/core/comms/notify-mcp.js';
import type { NotifyDeliveryStep } from '../src/core/comms/notify-rules-schema.js';

const RULES = 'ashlr_comms_notify_rules';
const ROUTE = 'ashlr_comms_notify_route';

const NETWORK_TOML = [
  '[mason]',
  'identities = [',
  '  { channel = "imessage", id = "owner-one" },',
  '  { channel = "email", id = "owner@example.com" },',
  '  { channel = "bus", id = "local-owner" },',
  ']',
  '',
  '[team]',
  'identities = [',
  '  { channel = "imessage", id = "teammate-one" },',
  ']',
  '',
].join('\n');

let home: string;
let configDir: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'comms-notify-mcp-'));
  // Mirror the readiness fixture: HOME relocates the process home the
  // owner config dir resolves under, ASHLR_HOME the data root and
  // PHM_AGENT_ID the caller identity — every store root stays
  // server-owned under the stubbed home.
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('PHM_AGENT_ID', '');
  configDir = join(home, '.ashlr');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

/** Write the owner network allowlist and/or a rules override under the stubbed config dir. */
function writeNetwork(): void {
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, 'agent-network.toml'), NETWORK_TOML);
}
function writeRules(rules: Record<string, string>): void {
  mkdirSync(join(configDir, 'comms'), { recursive: true });
  writeFileSync(join(configDir, 'comms', 'notify-rules.json'), `${JSON.stringify({ version: 1, rules }, null, 2)}\n`);
}

describe('ashlr_comms_notify_* registration', () => {
  it('registers both tools read-class with their argument contracts', () => {
    expect(nativeToolSafety(RULES)).toBe('read');
    expect(nativeToolSafety(ROUTE)).toBe('read');
    const tools = listNativeTools();
    const rules = tools.find(tool => tool.name === RULES);
    const route = tools.find(tool => tool.name === ROUTE);
    expect(rules).toBeDefined();
    expect(route).toBeDefined();
    expect(rules!.inputSchema).toEqual({
      type: 'object', properties: {}, additionalProperties: false,
    });
    expect(route!.inputSchema).toMatchObject({
      type: 'object', required: ['update'], additionalProperties: false,
    });
    // tools/list order matches registration order: rules then route.
    expect(tools.indexOf(route!)).toBe(tools.indexOf(rules!) + 1);
  });
});

describe('adapter argument parsing', () => {
  it('accepts only an empty argument object for the rules view', () => {
    expect(parseCommsNotifyRulesArgs({})).toEqual({});
    for (const bad of [
      { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' }, { home: '/tmp' },
      { configDir: '/tmp/x' }, { dir: '/tmp/x' }, { type: 'decision' }, { channel: 'email' },
      { extra: 1 }, { json: true },
    ]) expect(parseCommsNotifyRulesArgs(bad)).toBeNull();
  });

  it('accepts the update object plus the bounded availability scenario', () => {
    // The fleet suite covers the shared parser's full vector; here the
    // contract that matters natively is update+availability in, parsed
    // fields out.
    const parsed = parseCommsNotifyRouteArgs({
      update: { type: 'decision', to: { channel: 'imessage', id: 'owner-one' } },
      availability: { imessage: 'available' },
    });
    expect(parsed).toEqual({
      update: { type: 'decision', to: { channel: 'imessage', id: 'owner-one' } },
      availability: { imessage: 'available' },
    });
    expect(parseCommsNotifyRouteArgs({ update: {} })).toEqual({ update: {}, availability: {} });
  });

  it('rejects a missing, mistyped or oversized update and every unknown key', () => {
    for (const bad of [
      {}, { update: 'decision' }, { update: { bogus: 1 } }, { update: { type: 42 } },
      { update: { to: { channel: 'imessage' } } },
      { update: { text: 'x'.repeat(COMMS_NOTIFY_UPDATE_MAX_BYTES) } },
      { update: {}, configDir: '/tmp/x' }, { update: {}, root: '/tmp' },
      { update: {}, availability: { slack: 'available' } },
      { update: {}, availability: { imessage: 'maybe' } },
    ]) expect(parseCommsNotifyRouteArgs(bad)).toBeNull();
  });

  it('refuses malformed calls at the handlers with the invalid verdict', async () => {
    await expect(handleCommsNotifyRulesTool({ root: '/tmp/fake' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsNotifyRouteTool({})).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsNotifyRouteTool({ update: { bogus: 1 } })).resolves.toEqual({ error: 'invalid' });
  });
});

describe('adapter readers [comms-notify-mcp]', () => {
  it('serves the defaults rules view with envelope metadata and the six rule rows', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'comms-notify-deps-'));
    try {
      const result = await readCommsNotifyRules({ configDir: () => dir });
      expect(result).toMatchObject({
        schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
        schema: 'phantom.notify.rules.v1', version: 1,
        source: 'defaults', problem: null, mirror: 'desktop',
      });
      expect(typeof result.generatedAt).toBe('string');
      const rules = (result as { rules: Array<{ type: string; channel: string; isDefault: boolean }> }).rules;
      expect(rules.map(row => row.type)).toEqual(['decision', 'incident', 'texts-digest', 'digest', 'shipped', 'fyi']);
      expect(rules.every(row => row.isDefault)).toBe(true);
      expect(rules.find(row => row.type === 'decision')?.channel).toBe('imessage');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails closed on reader failures without returning raw exceptions', async () => {
    const throwing = () => { throw new Error('fake private exception /secret/path'); };
    const rules = await readCommsNotifyRules({ configDir: throwing });
    expect(rules).toMatchObject({ status: 'unavailable', reason: 'notify-rules-unreadable' });
    const route = await readCommsNotifyRoute(
      { update: { type: 'decision' }, availability: {} }, { configDir: throwing },
    );
    expect(route).toMatchObject({ status: 'unavailable', reason: 'notify-route-unreadable' });
    for (const report of [rules, route]) {
      expect(JSON.stringify(report)).not.toContain('fake private exception');
      expect(JSON.stringify(report)).not.toContain('/secret/path');
    }
  });

  it('plans a decision update to iMessage plus the desktop mirror — sent always false', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'comms-notify-deps-'));
    try {
      writeFileSync(join(dir, 'agent-network.toml'), NETWORK_TOML);
      const result = await readCommsNotifyRoute(
        { update: { id: 'u-1', type: 'decision', text: 'Ship the fix?' }, availability: {} },
        { configDir: () => dir },
      );
      expect(result).toMatchObject({
        schema: 'phantom.notify.plan.v1', version: 1, sent: false,
        updateId: 'u-1', threadId: 'owner', type: 'decision', rule: 'decision',
        insideTeam: true, draftOnly: false, replyFormat: 'YES or NO', rulesSource: 'defaults',
      });
      const deliveries = (result as { deliveries: NotifyDeliveryStep[] }).deliveries;
      expect(deliveries).toEqual([
        { channel: 'imessage', role: 'primary', action: 'send', delivery: 'now', availability: 'unknown', threadId: 'owner' },
        { channel: 'desktop', role: 'mirror', action: 'send', delivery: 'now', availability: 'unknown', threadId: 'owner' },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('ashlr_comms_notify_* argument gates', () => {
  it('refuses every key on the rules view before any store read', async () => {
    for (const args of [
      { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' }, { home: '/tmp' },
      { configDir: '/tmp/x' }, { type: 'decision' }, { extra: 1 },
    ]) {
      const result = await callNativeTool(RULES, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
      expect(payload(result)).toEqual({ error: 'invalid' });
    }
  });

  it('refuses a missing update at the schema gate and malformed updates at the handler', async () => {
    // The pipeline's shallow schema check catches the absent required
    // `update` before the handler runs — a plain-text refusal, not the
    // handler's JSON verdict.
    const missing = await callNativeTool(ROUTE, {});
    expect(missing.isError).toBe(true);
    expect(missing.content[0]!.text).toContain('Invalid arguments');
    // `update: null` counts as absent to the required-argument check —
    // the same schema-gate refusal as a missing key.
    const nulled = await callNativeTool(ROUTE, { update: null });
    expect(nulled.isError).toBe(true);
    expect(nulled.content[0]!.text).toContain('Invalid arguments');
    for (const args of [
      { update: 'decision' },
      { update: { bogus: 1 } }, { update: { type: 42 } },
      { update: { to: { channel: 'imessage' } } },
      { update: {}, configDir: '/tmp/x' }, { update: {}, root: '/tmp' },
      { update: {}, availability: { slack: 'available' } },
      { update: {}, availability: { imessage: 'maybe' } },
      // Past the CLI's 64 KiB update-file bound — the one bound the
      // shallow schema cannot express, enforced by the adapter itself.
      { update: { text: 'x'.repeat(COMMS_NOTIFY_UPDATE_MAX_BYTES) } },
    ]) {
      const result = await callNativeTool(ROUTE, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
      expect(payload(result)).toEqual({ error: 'invalid' });
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'KILL'), 'killed\n');
    const result = await callNativeTool(RULES, {});
    expect(result.isError).not.toBe(true);
    expect(payload(result)).toMatchObject({ schema: 'phantom.notify.rules.v1', source: 'defaults' });
  });
});

describe('ashlr_comms_notify_* reads', () => {
  it('serves the defaults rules view through the stubbed process home', async () => {
    const report = payload(await callNativeTool(RULES, {}));
    expect(report).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      schema: 'phantom.notify.rules.v1', version: 1,
      source: 'defaults', problem: null, mirror: 'desktop',
    });
    const rules = report['rules'] as Array<{ type: string; channel: string; isDefault: boolean }>;
    expect(rules.map(row => row.type)).toEqual(['decision', 'incident', 'texts-digest', 'digest', 'shipped', 'fyi']);
  });

  it('serves the file rules and the network allowlist exactly as `phm notify` resolves them', async () => {
    writeNetwork();
    writeRules({ decision: 'email' });
    const rulesReport = payload(await callNativeTool(RULES, {}));
    expect(rulesReport).toMatchObject({ schema: 'phantom.notify.rules.v1', source: 'file' });
    const rules = rulesReport['rules'] as Array<{ type: string; channel: string; isDefault: boolean }>;
    expect(rules.find(row => row.type === 'decision')).toMatchObject({ channel: 'email', isDefault: false });

    const routeReport = payload(await callNativeTool(ROUTE, {
      update: { type: 'decision', text: 'Ship it?' },
      availability: { imessage: 'available' },
    }));
    expect(routeReport).toMatchObject({
      schema: 'phantom.notify.plan.v1', version: 1, sent: false,
      type: 'decision', rule: 'decision', rulesSource: 'file',
      insideTeam: true, draftOnly: false,
    });
    const deliveries = routeReport['deliveries'] as NotifyDeliveryStep[];
    // The owner rule override routes decision updates to email; the
    // decision route's own 'now' delivery is kept (email availability
    // stays unknown — a supplied scenario, never a live probe).
    expect(deliveries[0]).toMatchObject({ channel: 'email', role: 'primary', delivery: 'now', availability: 'unknown' });
    expect(deliveries.every(step => step.action === 'send' || step.action === 'draft')).toBe(true);
  });

  it('plans a draft — never a send — for a recipient outside the team allowlist', async () => {
    writeNetwork();
    const report = payload(await callNativeTool(ROUTE, {
      update: { type: 'fyi', to: { channel: 'imessage', id: 'stranger' } },
    }));
    expect(report).toMatchObject({
      type: 'fyi', insideTeam: false, draftOnly: true, sent: false,
      recipient: { channel: 'imessage', id: 'stranger' },
    });
    const deliveries = report['deliveries'] as NotifyDeliveryStep[];
    expect(deliveries.length).toBeGreaterThan(0);
    expect(deliveries.every(step => step.action === 'draft')).toBe(true);
  });

  it('classifies from text and keeps an unknown type on the desktop app only', async () => {
    writeNetwork();
    const shipped = payload(await callNativeTool(ROUTE, { update: { text: 'The fix merged to main' } }));
    expect(shipped).toMatchObject({ type: 'shipped', rule: 'shipped', rulesSource: 'defaults' });

    const unknown = payload(await callNativeTool(ROUTE, { update: { type: 'mystery' } }));
    expect(unknown).toMatchObject({ type: 'unknown', rule: null, replyFormat: null });
    expect(unknown['deliveries']).toEqual([
      { channel: 'desktop', role: 'primary', action: 'send', delivery: 'now', availability: 'unknown', threadId: 'owner' },
    ]);
  });
});
