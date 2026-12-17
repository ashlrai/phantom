import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { cmdApprovals } from '../src/cli/approvals.js';
import { cmdCos } from '../src/cli/cos.js';
import { cmdFleetBurn, type FleetBurnDeps } from '../src/cli/fleet-burn.js';
import { cmdFleetStarved } from '../src/cli/fleet-starved.js';
import { cmdDocs } from '../src/cli/help.js';
import { cmdRoadmap } from '../src/cli/roadmap.js';
import { cmdWire } from '../src/cli/wire.js';
import { APPROVALS_SCHEMA, APPROVAL_ANSWER_SCHEMA } from '../src/core/fleet/approvals.js';
import { FLEET_STARVED_SCHEMA } from '../src/cli/fleet-starved.js';
import { BURN_WHO_SCHEMA } from '../src/core/usage/burn-who.js';

type JsonObject = Record<string, unknown>;
const tempDirs: string[] = [];

function scratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function captureStdout(run: () => Promise<number>): Promise<{ code: number; stdout: string }> {
  const chunks: string[] = [];
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    chunks.push(String(chunk));
    return true;
  });
  try {
    const code = await run();
    return { code, stdout: chunks.join('') };
  } finally {
    spy.mockRestore();
  }
}

async function captureConsole(run: () => Promise<number>): Promise<{ code: number; stdout: string }> {
  const lines: string[] = [];
  const out = vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => { lines.push(parts.join(' ')); });
  const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    const code = await run();
    return { code, stdout: lines.join('\n') };
  } finally {
    out.mockRestore();
    err.mockRestore();
  }
}

function parseJson(stdout: string): unknown {
  expect(stdout).not.toContain('\u001b');
  return JSON.parse(stdout);
}

function seedRoadmap(dir: string): void {
  writeFileSync(join(dir, 'M0.md'), ['# M0 — First', '', '- [ ] M0.1 first step', '', '## Acceptance checklist (gate)', '- [ ] green', ''].join('\n'));
  writeFileSync(join(dir, 'roadmap.md'), ['# Roadmap', '', '- [M0](M0.md)', ''].join('\n'));
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  delete process.env.ASHLR_RUNS_DIR;
});

describe('CLI JSON contracts for common phm commands', () => {
  it('phm docs --agent --json keeps the documented registry wrapper', async () => {
    const { code, stdout } = await captureStdout(() => cmdDocs(['--agent', '--json']));
    expect(code).toBe(0);
    const body = parseJson(stdout) as { commands: Array<Record<string, unknown>> };
    expect(Object.keys(body)).toEqual(['commands']);
    expect(body.commands.length).toBeGreaterThan(10);
    expect(Object.keys(body.commands[0]!).sort()).toEqual(['description', 'jsonShape', 'safety', 'usage']);
    expect(body.commands.some(command => command.usage === 'phm channels [--json]')).toBe(true);
    expect(body.commands.some(command => command.usage === 'phm wiki ecosystem --json')).toBe(true);
  });

  it('phm wire gemini --json keeps the write receipt envelope', async () => {
    const file = join(scratch('cli-json-wire-write-'), 'settings.json');
    const { code, stdout } = await captureStdout(() => cmdWire(['gemini', '--config', file, '--json']));
    expect(code).toBe(0);
    const body = parseJson(stdout) as JsonObject;
    expect(Object.keys(body).sort()).toEqual(['detected', 'errors', 'wired']);
    expect(body.detected).toEqual(['gemini']);
    expect(body.errors).toEqual([]);
    expect(body.wired).toEqual(['gemini']);
  });

  it('phm wire status <target> --json keeps the clients envelope', async () => {
    const file = join(scratch('cli-json-wire-status-'), 'settings.json');
    await cmdWire(['gemini', '--config', file, '--json']);
    const { code, stdout } = await captureStdout(() => cmdWire(['status', 'gemini', '--config', file, '--json']));
    expect(code).toBe(0);
    const body = parseJson(stdout) as { clients: Array<Record<string, unknown>> };
    expect(Object.keys(body)).toEqual(['clients']);
    expect(body.clients).toHaveLength(1);
    expect(Object.keys(body.clients[0]!).sort()).toEqual([
      'backupFound',
      'configFound',
      'configPath',
      'detected',
      'matchesExpected',
      'target',
      'wired',
    ]);
    expect(body.clients[0]).toMatchObject({ target: 'gemini', wired: true, matchesExpected: true, configFound: true });
  });

  it('phm approvals ask --json keeps the ask receipt contract', async () => {
    const home = scratch('cli-json-approvals-ask-');
    vi.stubEnv('HOME', home);
    const { code, stdout } = await captureConsole(() =>
      cmdApprovals(['ask', '--question', 'Use the example credit?', '--options', 'use it,not now', '--by', 'claude', '--json'], {
        options: { runsDir: join(home, '.ashlr-runs') },
      }),
    );
    expect(code).toBe(0);
    const body = parseJson(stdout) as JsonObject;
    expect(Object.keys(body).sort()).toEqual(['duplicate', 'id', 'ok', 'ref', 'schema']);
    expect(body.schema).toBe('approvals.ask.v1');
    expect(body.ok).toBe(true);
    expect(body.duplicate).toBe(false);
  });

  it('phm approvals --json keeps the approvals.v1 section layout', async () => {
    const home = scratch('cli-json-approvals-');
    vi.stubEnv('HOME', home);
    const { code, stdout } = await captureConsole(() => cmdApprovals(['--json'], { options: { runsDir: join(home, '.ashlr-runs') } }));
    expect(code).toBe(0);
    const body = parseJson(stdout) as JsonObject;
    expect(body.schema).toBe('approvals.v1');
    expect(Object.keys(body).sort()).toEqual([
      'asks',
      'drafts',
      'generatedAt',
      'holds',
      'pins',
      'proposals',
      'schema',
      'team',
      'teamApprovals',
    ].sort());
    expect((body.asks as JsonObject).schema).toBe(APPROVALS_SCHEMA);
    for (const key of ['teamApprovals', 'proposals', 'drafts', 'pins', 'holds'] as const) {
      expect(body[key]).toMatchObject({ state: expect.any(String), items: expect.any(Array) });
    }
  });

  it('phm approvals answer --json keeps the answer contract', async () => {
    const home = scratch('cli-json-approvals-answer-');
    vi.stubEnv('HOME', home);
    await cmdApprovals(['ask', '--question', 'Use the example credit?', '--options', 'use it,not now', '--by', 'claude'], {
      options: { runsDir: join(home, '.ashlr-runs') },
    });
    const localHuman = vi.fn(() => ({ kind: 'human' as const, id: 'human:example' }));
    const { code, stdout } = await captureConsole(() =>
      cmdApprovals(['answer', '1', 'use', 'it', '--json'], {
        options: { runsDir: join(home, '.ashlr-runs') },
        localHuman,
      }),
    );
    expect(code).toBe(0);
    const body = parseJson(stdout) as JsonObject;
    expect(body.schema).toBe(APPROVAL_ANSWER_SCHEMA);
    expect(Object.keys(body).sort()).toEqual(['answer', 'answeredAt', 'answeredBy', 'channel', 'id', 'question', 'reason', 'ref', 'schema', 'status']);
    expect(body).toMatchObject({ status: 'answered', answer: 'use it', channel: 'cli', answeredBy: 'mason' });
  });

  it('phm roadmap status --json keeps the roadmap/state object contract', async () => {
    const dir = scratch('cli-json-roadmap-');
    seedRoadmap(dir);
    const { code, stdout } = await captureConsole(() => cmdRoadmap(['status', '--dir', dir, '--json']));
    expect(code).toBe(0);
    const body = parseJson(stdout) as { roadmap: string; state: JsonObject };
    expect(Object.keys(body).sort()).toEqual(['roadmap', 'state']);
    expect(body.roadmap).toBe(join(dir, 'roadmap.md'));
    expect(body.state).toMatchObject({
      version: 1,
      roadmap: join(dir, 'roadmap.md'),
      active: null,
      milestones: {},
      updatedAt: expect.any(String),
    });
  });

  it('phm fleet burn --json keeps the usage burn envelope', async () => {
    const read: FleetBurnDeps['read'] = async () => ({
      schema: BURN_WHO_SCHEMA,
      v: 1,
      pool: 'claude',
      sentence: 'Claude is at 63%, spending about 6 points an hour; that lasts to its reset. Most starts: docs loop (0.7/h).',
      usedPercent: 63,
      pace1h: 6,
      pace6h: 6,
      paceNow: 6,
      paceBasis: '1h',
      resetAt: '2026-12-16T00:00:00.000Z',
      hoursToReset: 12,
      evenPacePercent: 57.1,
      emptyAt: null,
      idleHours: null,
      state: 'on-pace',
      reason: null,
      consumers: [{ name: 'docs loop', kind: 'loop', starts: 4, startsPerHour: 0.7, sharePercent: 50 }],
      startsNote: 'Shares count job starts in the last 6 hours, not tokens.',
    });
    const { code, stdout } = await captureConsole(() => cmdFleetBurn(['--json'], { read }));
    expect(code).toBe(0);
    const body = parseJson(stdout) as JsonObject;
    expect(body.schema).toBe(BURN_WHO_SCHEMA);
    expect(Object.keys(body).sort()).toEqual([
      'consumers',
      'emptyAt',
      'evenPacePercent',
      'hoursToReset',
      'idleHours',
      'pace1h',
      'pace6h',
      'paceBasis',
      'paceNow',
      'pool',
      'reason',
      'resetAt',
      'schema',
      'sentence',
      'startsNote',
      'state',
      'usedPercent',
      'v',
    ].sort());
    expect((body.consumers as Array<Record<string, unknown>>)[0]).toMatchObject({
      name: 'docs loop', kind: 'loop', starts: 4, startsPerHour: 0.7, sharePercent: 50,
    });
  });

  it('phm fleet starved --json keeps the fleet.starved.v1 report shape', async () => {
    const status = JSON.stringify({
      schema: 'dispatchd.status.v1',
      last_tick: '2026-12-15T10:00:00.000Z',
      admission: { cap: 48, running: 4, reason: null },
      lanes: { claude: { running: 0, target: 8, queued: 0, held: false } },
    });
    const read = {
      lanes: {
        claude: {
          free_slots: 8,
          ready_rows: 0,
          starved: true,
          starved_since: '2026-12-15T09:18:00.000Z',
          line: 'claude: 8 free slots, 0 ready rows for 42 min; next step: add work for claude',
        },
      },
      waiting_elsewhere: 3,
      open_rows: null,
    };
    const { code, stdout } = await captureConsole(() =>
      cmdFleetStarved(['--json'], async () => status, async () => read as never, Date.parse('2026-12-15T10:00:30.000Z')),
    );
    expect(code).toBe(1);
    const body = parseJson(stdout) as JsonObject;
    expect(body.schema).toBe(FLEET_STARVED_SCHEMA);
    expect(Object.keys(body).sort()).toEqual([
      'admission',
      'lanes',
      'open_rows',
      'readOnly',
      'schema',
      'starved_lanes',
      'status',
      'statusAsOf',
      'statusFresh',
      'waiting_elsewhere',
    ].sort());
    expect(body.admission).toMatchObject({ running: 4, cap: 48, reason: null, atCap: false });
    expect(body.starved_lanes).toEqual([{
      lane: 'claude',
      free_slots: 8,
      ready_rows: 0,
      starved: true,
      starved_since: '2026-12-15T09:18:00.000Z',
      line: 'claude: 8 free slots, 0 ready rows for 42 min; next step: add work for claude',
    }]);
  });

  it('phm cos ask --json keeps the intake receipt contract', async () => {
    const home = scratch('cli-json-cos-ask-');
    vi.stubEnv('HOME', home);
    process.env.ASHLR_RUNS_DIR = home;
    const { code, stdout } = await captureConsole(() => cmdCos(['ask', 'Prepare a project brief', '--channel', 'cli', '--json']));
    expect(code).toBe(0);
    const body = parseJson(stdout) as JsonObject;
    expect(Object.keys(body).sort()).toEqual(['ack', 'id', 'status']);
    expect(body).toMatchObject({ status: 'queued', ack: expect.any(String), id: expect.stringMatching(/^cos-[a-f0-9]{32}$/) });
  });

  it('phm cos status <id> --json keeps the durable intake status contract', async () => {
    const home = scratch('cli-json-cos-');
    vi.stubEnv('HOME', home);
    process.env.ASHLR_RUNS_DIR = home;

    const ask = await captureConsole(() => cmdCos(['ask', 'Prepare a project brief', '--channel', 'cli', '--json']));
    expect(ask.code).toBe(0);
    const queued = parseJson(ask.stdout) as { id: string };

    const status = await captureConsole(() => cmdCos(['status', queued.id, '--json']));
    expect(status.code).toBe(0);
    const body = parseJson(status.stdout) as JsonObject;
    expect(Object.keys(body).sort()).toEqual(['job', 'needsYou']);
    expect(body.needsYou).toBe(false);
    expect(body.job).toMatchObject({
      id: queued.id,
      status: 'READY',
      pool: 'work',
      tier: 'work',
      priority: 'P1',
      repo: 'ashlrai/phantom',
      deps: [],
      claims: [],
      scope: 'Prepare a project brief',
    });
  });
}, 20_000);
