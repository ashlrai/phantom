/**
 * ashlr_comms_gmail_triage_latest / ashlr_comms_gmail_archive_plan_latest:
 * the saved Gmail inbox-health reads over the native MCP surface — the same
 * readFleetGmailTriageLatest / readFleetGmailArchivePlanLatest projections
 * the isolated fleet server's fleet_gmail_triage_latest /
 * fleet_gmail_archive_plan_latest serve (through the
 * src/mcp/fleet-gmail-*.ts shims re-exporting the shared
 * src/core/comms/gmail-*-mcp.ts adapters).
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline — the
 * schema check plus the shared parsers' strict allowlists (no arguments at
 * all for triage; only `inbox` for the archive plan) that refuse caller
 * dirs, roots, cwds, runs dirs and every foreign key before any filesystem
 * read, the read-class KILL exemption and the honest present/missing
 * degradation a missing, unreadable, oversized or invalid saved file
 * reports — while the reads themselves run against a stubbed HOME exactly
 * as `phm` resolves it: the saved comms/gmail-*-latest.json files under
 * `<home>/.ashlr-runs`, the same server-owned runs root the fleet tools
 * read.
 *
 * Hermetic: HOME/ASHLR_HOME are stubbed per test into a mkdtemp root;
 * fixtures are written under that root only. No real ~/.ashlr is touched.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import {
  handleCommsGmailTriageLatestTool,
  parseFleetGmailTriageLatestArgs,
  readFleetGmailTriageLatest,
} from '../src/core/comms/gmail-triage-mcp.js';
import {
  handleCommsGmailArchivePlanLatestTool,
  parseFleetGmailArchivePlanLatestArgs,
  readFleetGmailArchivePlanLatest,
} from '../src/core/comms/gmail-archive-plan-mcp.js';
import {
  parseFleetGmailTriageLatestArgs as parseTriageShimArgs,
  readFleetGmailTriageLatest as readTriageShim,
} from '../src/mcp/fleet-gmail-triage-latest.js';
import {
  parseFleetGmailArchivePlanLatestArgs as parsePlanShimArgs,
  readFleetGmailArchivePlanLatest as readPlanShim,
} from '../src/mcp/fleet-gmail-archive-plan-latest.js';
import {
  gmailArchivePlanLatestPath, writeGmailArchivePlanLatest,
} from '../src/core/comms/gmail-archive-plan-latest.js';
import {
  gmailTriageLatestPath, writeGmailTriageLatest,
} from '../src/core/comms/gmail-triage-latest.js';
import { killSwitchPath } from '../src/core/sandbox/policy.js';

const TRIAGE_TOOL = 'ashlr_comms_gmail_triage_latest';
const PLAN_TOOL = 'ashlr_comms_gmail_archive_plan_latest';

let home: string;
let runsDir: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'comms-gmail-mcp-'));
  runsDir = join(home, '.ashlr-runs');
  vi.stubEnv('HOME', home);
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

function saveTriage(unreadInSample: number, target = 100, dir = '/fake/Inbox'): void {
  writeGmailTriageLatest(runsDir, {
    dir, scanned: 200, updates: 5, drafted: 3, review: 2, failed: 1,
    unreadInSample, target, archiveCandidateCount: 7, now: () => new Date('2026-11-09T12:00:00Z'),
  });
}
function savePlan(inbox: string, unread: number, target = 100): void {
  writeGmailArchivePlanLatest(runsDir, {
    inbox, unread, target, archiveCount: Math.max(0, unread - target),
    topSenders: [{ sender: 'news@example.test', count: 40 }], now: () => new Date('2026-11-09T12:00:00Z'),
  });
}
function saveTriageRaw(text: string): void {
  const path = gmailTriageLatestPath(runsDir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}
function savePlanRaw(text: string): void {
  const path = gmailArchivePlanLatestPath(runsDir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

describe('gmail saved-sample tool registration', () => {
  it('registers both as read-class native tools with their strict schemas', () => {
    for (const name of [TRIAGE_TOOL, PLAN_TOOL]) {
      expect(nativeToolSafety(name)).toBe('read');
      expect(listNativeTools().some(tool => tool.name === name)).toBe(true);
    }
    const triage = listNativeTools().find(tool => tool.name === TRIAGE_TOOL);
    expect(triage!.inputSchema).toEqual({ type: 'object', properties: {}, additionalProperties: false });
    const plan = listNativeTools().find(tool => tool.name === PLAN_TOOL);
    expect(plan!.inputSchema).toEqual({
      type: 'object',
      properties: {
        inbox: { type: 'string', maxLength: 64, description: expect.any(String) },
      },
      additionalProperties: false,
    });
  });
});

describe('adapter argument parsing', () => {
  it('triage accepts only empty or undefined args identically on both surfaces', () => {
    expect(parseFleetGmailTriageLatestArgs(undefined)).toEqual({});
    expect(parseFleetGmailTriageLatestArgs({})).toEqual({});
    expect(parseTriageShimArgs(undefined)).toEqual({});
    expect(parseTriageShimArgs({})).toEqual({});
    for (const key of ['dir', 'path', 'root', 'cwd', 'runsDir', 'inbox', 'home', 'extra']) {
      expect(parseFleetGmailTriageLatestArgs({ [key]: '/tmp' })).toBeNull();
      expect(parseTriageShimArgs({ [key]: '/tmp' })).toBeNull();
    }
  });

  it('archive plan accepts only an optional short inbox string on both surfaces', () => {
    expect(parseFleetGmailArchivePlanLatestArgs(undefined)).toEqual({});
    expect(parseFleetGmailArchivePlanLatestArgs({})).toEqual({});
    expect(parseFleetGmailArchivePlanLatestArgs({ inbox: 'work@example.test' })).toEqual({ inbox: 'work@example.test' });
    expect(parsePlanShimArgs({ inbox: 'work@example.test' })).toEqual({ inbox: 'work@example.test' });
    for (const bad of [
      { inbox: 'x'.repeat(65) }, { inbox: 5 }, { inbox: null }, { inbox: true },
      { dir: '/tmp/x' }, { root: '/tmp/x' }, { runsDir: '/tmp/x' }, { cwd: '/tmp' },
      { path: '/tmp/x' }, { home: '/tmp' }, { extra: 1 },
    ]) {
      expect(parseFleetGmailArchivePlanLatestArgs(bad)).toBeNull();
      expect(parsePlanShimArgs(bad)).toBeNull();
    }
  });
});

describe('adapter reader honesty', () => {
  it('triage reports missing for an absent, invalid-JSON or wrong-schema file', () => {
    const missing = {
      schema: 'fleet.mcp.gmail-triage-latest.v1', state: 'missing', latest: null, overTarget: null,
      overTargetScope: 'unknown', ageSeconds: null, liveInboxTargetState: 'unknown', inboxes: [],
      inboxLabelIdentity: 'directory-basename-unverified',
    };
    expect(readFleetGmailTriageLatest(runsDir)).toEqual(missing);
    expect(readTriageShim(runsDir)).toEqual(missing);
    saveTriageRaw('{not json');
    expect(readFleetGmailTriageLatest(runsDir)).toEqual(missing);
    saveTriageRaw(JSON.stringify({ schema: 'other.v1', at: 'x', dir: 'y' }));
    expect(readFleetGmailTriageLatest(runsDir)).toEqual(missing);
  });

  it('triage reports present counts, sample-scoped overTarget and age', () => {
    saveTriage(150);
    const over = readFleetGmailTriageLatest(runsDir, () => new Date('2026-11-09T12:01:30Z'));
    expect(over).toMatchObject({
      schema: 'fleet.mcp.gmail-triage-latest.v1', state: 'present', overTarget: true,
      overTargetScope: 'sample', liveInboxTargetState: 'unknown', ageSeconds: 90,
      inboxLabelIdentity: 'directory-basename-unverified',
    });
    expect(over.latest).toMatchObject({ scanned: 200, unreadInSample: 150, target: 100, dir: 'Inbox' });
    expect(over.inboxes).toHaveLength(1);
    saveTriage(80);
    expect(readFleetGmailTriageLatest(runsDir).overTarget).toBe(false);
  });

  it('archive plan reports missing for absent or invalid files and never invents plans', () => {
    const missing = { schema: 'fleet.mcp.gmail-archive-plan-latest.v1', state: 'missing', plans: [] };
    expect(readFleetGmailArchivePlanLatest({}, runsDir)).toEqual(missing);
    expect(readPlanShim({}, runsDir)).toEqual(missing);
    savePlanRaw('{not json');
    expect(readFleetGmailArchivePlanLatest({}, runsDir)).toEqual(missing);
    savePlanRaw(JSON.stringify({ schema: 'other.v1', plans: [] }));
    expect(readFleetGmailArchivePlanLatest({}, runsDir)).toEqual(missing);
  });

  it('archive plan computes per-inbox overTarget and honours the inbox filter', () => {
    savePlan('work@example.test', 150);
    savePlan('home@example.test', 20);
    const all = readFleetGmailArchivePlanLatest({}, runsDir, () => new Date('2026-11-09T12:01:00Z'));
    expect(all.state).toBe('present');
    expect(all.plans).toHaveLength(2);
    expect(all.plans.find(p => p.inbox === 'work@example.test')).toMatchObject({
      unread: 150, target: 100, archiveCount: 50, overTarget: true,
      overTargetScope: 'sample', liveInboxTargetState: 'unknown', ageSeconds: 60,
      topSenders: [{ sender: 'news@example.test', count: 40 }],
    });
    expect(all.plans.find(p => p.inbox === 'home@example.test')).toMatchObject({ overTarget: false });
    const one = readFleetGmailArchivePlanLatest({ inbox: 'home@example.test' }, runsDir);
    expect(one.plans.map(p => p.inbox)).toEqual(['home@example.test']);
    expect(readFleetGmailArchivePlanLatest({ inbox: 'nobody@example.test' }, runsDir))
      .toMatchObject({ state: 'present', plans: [] });
  });
});

describe('gmail saved-sample argument gates', () => {
  it('refuses every foreign key on both tools before any filesystem read', async () => {
    for (const args of [
      { dir: '/tmp/fake' }, { root: '/tmp/fake' }, { runsDir: '/tmp/fake' }, { cwd: '/tmp' },
      { path: '/tmp/x' }, { home: '/tmp' }, { inbox: 'x'.repeat(65) }, { inbox: 5 }, { extra: 1 },
    ]) {
      const triage = await callNativeTool(TRIAGE_TOOL, args);
      expect(triage.isError, `triage ${JSON.stringify(args)}`).toBe(true);
      const plan = await callNativeTool(PLAN_TOOL, args);
      expect(plan.isError, `plan ${JSON.stringify(args)}`).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    saveTriage(150);
    savePlan('work@example.test', 150);
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(killSwitchPath(), 'killed\n');
    try {
      const triage = await callNativeTool(TRIAGE_TOOL, {});
      expect(triage.isError).not.toBe(true);
      expect(payload(triage)).toMatchObject({ state: 'present', overTarget: true });
      const plan = await callNativeTool(PLAN_TOOL, { inbox: 'work@example.test' });
      expect(plan.isError).not.toBe(true);
      expect(payload(plan)).toMatchObject({ state: 'present' });
    } finally {
      rmSync(killSwitchPath(), { force: true });
    }
  });
});

describe('gmail saved-sample native reads', () => {
  it('serves the saved triage result through the native handler at the server-owned runs root', async () => {
    saveTriage(150);
    const result = await callNativeTool(TRIAGE_TOOL, {});
    expect(result.isError).not.toBe(true);
    const out = payload(result);
    expect(out).toMatchObject({
      schema: 'fleet.mcp.gmail-triage-latest.v1', state: 'present',
      overTarget: true, overTargetScope: 'sample', liveInboxTargetState: 'unknown',
      inboxLabelIdentity: 'directory-basename-unverified',
    });
    const text = result.content[0]!.text;
    expect(text).not.toContain(home);
    expect(text).not.toContain(runsDir);
    expect(text).not.toContain('PRIVATE-MARKER');
  });

  it('reports missing honestly when no triage file exists', async () => {
    const result = await callNativeTool(TRIAGE_TOOL, {});
    expect(result.isError).not.toBe(true);
    expect(payload(result)).toMatchObject({
      schema: 'fleet.mcp.gmail-triage-latest.v1', state: 'missing',
      latest: null, overTarget: null, overTargetScope: 'unknown', ageSeconds: null, inboxes: [],
    });
  });

  it('serves the saved archive plans, honours inbox and leaks no paths', async () => {
    savePlan('work@example.test', 150);
    savePlan('home@example.test', 20);
    const all = await callNativeTool(PLAN_TOOL, {});
    expect(all.isError).not.toBe(true);
    const allOut = payload(all);
    expect(allOut).toMatchObject({ schema: 'fleet.mcp.gmail-archive-plan-latest.v1', state: 'present' });
    expect((allOut.plans as unknown[]).length).toBe(2);
    const one = await callNativeTool(PLAN_TOOL, { inbox: 'work@example.test' });
    expect(one.isError).not.toBe(true);
    const oneOut = payload(one);
    expect(oneOut.state).toBe('present');
    const plans = oneOut.plans as Array<Record<string, unknown>>;
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({ unread: 150, overTarget: true, overTargetScope: 'sample', liveInboxTargetState: 'unknown' });
    const text = all.content[0]!.text + one.content[0]!.text;
    expect(text).not.toContain(home);
    expect(text).not.toContain(runsDir);
  });

  it('reports missing honestly when no archive plan file exists', async () => {
    const result = await callNativeTool(PLAN_TOOL, {});
    expect(result.isError).not.toBe(true);
    expect(payload(result)).toEqual({
      schema: 'fleet.mcp.gmail-archive-plan-latest.v1', state: 'missing', plans: [],
    });
  });

  it('handleComms*Tool refuses bad args and serves good ones identically to the fleet surface', async () => {
    expect(await handleCommsGmailTriageLatestTool({ dir: '/tmp/x' })).toEqual({ error: 'invalid' });
    expect(await handleCommsGmailArchivePlanLatestTool({ dir: '/tmp/x' })).toEqual({ error: 'invalid' });
    expect(await handleCommsGmailArchivePlanLatestTool({ inbox: 'x'.repeat(65) })).toEqual({ error: 'invalid' });
    saveTriage(150);
    savePlan('work@example.test', 150);
    const triage = await handleCommsGmailTriageLatestTool({});
    const triageFleet = readTriageShim(runsDir);
    expect(triage).toMatchObject({ state: 'present', overTarget: true });
    expect(triageFleet).toMatchObject({ state: 'present', overTarget: true });
    const plan = await handleCommsGmailArchivePlanLatestTool({ inbox: 'work@example.test' });
    const planFleet = readPlanShim({ inbox: 'work@example.test' }, runsDir);
    expect(plan).toMatchObject({ state: 'present' });
    expect(planFleet).toMatchObject({ state: 'present' });
  });
});
