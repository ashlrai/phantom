/**
 * dispatch-events-path-02 — the lane-streaks route reads the runs-ROOT
 * dispatch journal with real files and the default reader: the root log
 * works, the planner journal at queue/dispatch-events.log is a different
 * stream and is never served, and a missing root answers `unavailable`.
 * dispatchEventsCandidates keeps its queue-first order for planner-journal
 * readers. Fake lanes only.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createRunsHistoryApi,
  VERSE_RUNS_HISTORY_LANE_STREAKS_PATH as PATH,
  type RunsHistoryApiDeps,
} from '../src/core/verse/runs-history-api.js';
import { dispatchEventsCandidates } from '../src/core/fleet/dispatch-events-path.js';
import { cmdFleetLaneStreaks, readDispatchEventsLog } from '../src/cli/fleet-lane-streaks.js';
import type { VerseApiContext } from '../src/core/verse/verse-api.js';

const ctx = { token: 'fixture-token', allowDispatch: false } as VerseApiContext;
const savedHome = process.env.HOME!;
let home = '';
const extraDirs: string[] = [];

/** `YYYY-MM-DD HH:MM:SS` five minutes ago in the log's wall-clock convention. */
const stamp = () => new Date(Date.now() - 5 * 60_000).toISOString().slice(0, 19).replace('T', ' ');
const log = (lane: string) => `${stamp()} LAUNCH RQ-FX1A1102X8 fixture-repo ${lane} mid\n`;
/** A planner-journal row: the queue stream's own vocabulary, never a dispatch event. */
const plannerLog = () => `${stamp()} PLANNER_TICK run reason=idle free=2\n`;

async function relocate(): Promise<string> {
  home = await mkdtemp(join(tmpdir(), 'runs-'));
  process.env.HOME = home;
  return join(home, '.ashlr-runs');
}

/** A second runs dir outside HOME for ASHLR_RUNS_DIR fixtures; cleaned in afterEach. */
async function envRunsDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'runs-env-'));
  extraDirs.push(dir);
  return dir;
}

async function writeEventsLog(runsDir: string, lane: string): Promise<void> {
  await mkdir(runsDir, { recursive: true });
  await writeFile(join(runsDir, 'dispatch-events.log'), log(lane));
}

async function writePlannerLog(runsDir: string): Promise<void> {
  await mkdir(join(runsDir, 'queue'), { recursive: true });
  await writeFile(join(runsDir, 'queue', 'dispatch-events.log'), plannerLog());
}

afterEach(async () => {
  process.env.HOME = savedHome;
  vi.unstubAllEnvs();
  if (home) await rm(home, { recursive: true, force: true });
  home = '';
  await Promise.all(extraDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe('dispatchEventsCandidates', () => {
  it('orders the queue log first and the runs-root log second', () => {
    expect(dispatchEventsCandidates('/runs-fixture')).toEqual([
      join('/runs-fixture', 'queue', 'dispatch-events.log'),
      join('/runs-fixture', 'dispatch-events.log'),
    ]);
  });
});

describe('lane-streaks route with real files', () => {
  const deps: RunsHistoryApiDeps = {
    sample: vi.fn(async () => true),
    readHistory: vi.fn(async () => { throw new Error('unused'); }),
  };

  async function call() {
    const req = new PassThrough() as IncomingMessage & PassThrough;
    Object.assign(req, { method: 'GET', url: `${PATH}?minutes=60`, headers: {} });
    req.end();
    let status = 0;
    let payload = '';
    const res = {
      writeHead(code: number) { status = code; return this; },
      end(chunk?: string) { payload = chunk ?? ''; return this; },
    } as unknown as ServerResponse;
    const handled = await createRunsHistoryApi(deps)(ctx, req, res, PATH, 'GET');
    return { handled, status, json: JSON.parse(payload) as Record<string, unknown> };
  }

  const writeLog = async (relative: string, lane: string) => {
    const file = join(process.env.HOME!, '.ashlr-runs', ...relative.split('/'));
    await mkdir(join(file, '..'), { recursive: true });
    await writeFile(file, log(lane));
  };

  it('reads the runs-root journal when only dispatch-events.log exists', async () => {
    await relocate();
    await writeLog('dispatch-events.log', 'root-fx-lane');
    const result = await call();
    expect(result.handled).toBe(true);
    expect(result.json).toMatchObject({ v: 1, source: 'ok', windowMinutes: 60 });
    expect(result.json.lanes).toEqual([
      expect.objectContaining({ lane: 'root-fx-lane', launches: 1 }),
    ]);
  });

  it('never serves the planner journal: queue/dispatch-events.log alone is unavailable', async () => {
    await relocate();
    const runsDir = join(process.env.HOME!, '.ashlr-runs');
    await writePlannerLog(runsDir);
    const result = await call();
    expect(result.status).toBe(200);
    expect(result.json).toMatchObject({ v: 1, source: 'unavailable', lanes: [] });
  });

  it('reads the runs-root journal when both logs exist', async () => {
    await relocate();
    const runsDir = join(process.env.HOME!, '.ashlr-runs');
    await writePlannerLog(runsDir);
    await writeLog('dispatch-events.log', 'root-fx-lane');
    const result = await call();
    expect(result.json).toMatchObject({ source: 'ok' });
    expect(result.json.lanes).toEqual([
      expect.objectContaining({ lane: 'root-fx-lane', launches: 1 }),
    ]);
  });

  it('answers unavailable when neither log exists', async () => {
    await relocate();
    const result = await call();
    expect(result.status).toBe(200);
    expect(result.json).toMatchObject({ v: 1, source: 'unavailable', lanes: [] });
  });

  it('the CLI reader resolves the runs-root journal on an explicit runs dir', async () => {
    const runsDir = await relocate();
    await writeEventsLog(runsDir, 'root-fx-lane');
    expect(await readDispatchEventsLog(runsDir)).toContain('root-fx-lane');
  });

  it('the CLI reader ignores the planner journal even when it exists', async () => {
    const runsDir = await relocate();
    await writePlannerLog(runsDir);
    expect(await readDispatchEventsLog(runsDir)).toBeNull();
  });

  it('the default reader and the route honor ASHLR_RUNS_DIR outside the stubbed home', async () => {
    const runsDir = await mkdtemp(join(tmpdir(), 'runs-env-'));
    const previous = process.env.ASHLR_RUNS_DIR;
    try {
      await relocate();
      await writeEventsLog(runsDir, 'env-fx-lane');
      process.env.ASHLR_RUNS_DIR = runsDir;
      expect(await readDispatchEventsLog()).toContain('env-fx-lane');
      const result = await call();
      expect(result.handled).toBe(true);
      expect(result.json).toMatchObject({ v: 1, source: 'ok', windowMinutes: 60 });
      expect(result.json.lanes).toEqual([
        expect.objectContaining({ lane: 'env-fx-lane', launches: 1 }),
      ]);
    } finally {
      if (previous === undefined) delete process.env.ASHLR_RUNS_DIR;
      else process.env.ASHLR_RUNS_DIR = previous;
      await rm(runsDir, { recursive: true, force: true });
    }
  });
});

describe('dispatch-events.log runs-dir resolution', () => {
  it('the default reader honors an absolute ASHLR_RUNS_DIR over the home runs dir', async () => {
    const homeRuns = await relocate();
    await writeEventsLog(homeRuns, 'home-fx-lane');
    const envRuns = await envRunsDir();
    await writeEventsLog(envRuns, 'env-fx-lane');
    vi.stubEnv('ASHLR_RUNS_DIR', envRuns);
    expect(await readDispatchEventsLog()).toContain('env-fx-lane');
    expect(await readDispatchEventsLog()).not.toContain('home-fx-lane');
  });

  it('a relative ASHLR_RUNS_DIR is not honored; the home runs dir applies', async () => {
    const runsDir = await relocate();
    await writeEventsLog(runsDir, 'home-fx-lane');
    vi.stubEnv('ASHLR_RUNS_DIR', 'relative/runs');
    expect(await readDispatchEventsLog()).toContain('home-fx-lane');
  });

  it('fleet lane-streaks reads ASHLR_RUNS_DIR when no reader is injected', async () => {
    await relocate();
    const envRuns = await envRunsDir();
    await writeEventsLog(envRuns, 'env-fx-lane');
    vi.stubEnv('ASHLR_RUNS_DIR', envRuns);
    const lines: string[] = [];
    const code = await cmdFleetLaneStreaks(['--json'], { now: () => Date.now(), out: line => lines.push(line) });
    expect(code).toBe(0);
    const report = JSON.parse(lines[0]!) as { source: string; lanes: { lane: string }[] };
    expect(report.source).toBe('ok');
    expect(report.lanes.map(l => l.lane)).toContain('env-fx-lane');
  });

  it('the lane-streaks route honors deps.runsDir like the other file-backed endpoints', async () => {
    await relocate();
    const runsDir = await envRunsDir();
    await writeEventsLog(runsDir, 'dep-fx-lane');
    const req = new PassThrough() as IncomingMessage & PassThrough;
    Object.assign(req, { method: 'GET', url: `${PATH}?minutes=60`, headers: {} });
    req.end();
    let payload = '';
    const res = {
      writeHead() { return this; },
      end(chunk?: string) { payload = chunk ?? ''; return this; },
    } as unknown as ServerResponse;
    const handled = await createRunsHistoryApi({
      sample: vi.fn(async () => true),
      readHistory: vi.fn(async () => { throw new Error('unused'); }),
      runsDir,
    })(ctx, req, res, PATH, 'GET');
    expect(handled).toBe(true);
    const report = JSON.parse(payload) as { source: string; lanes: { lane: string }[] };
    expect(report.source).toBe('ok');
    expect(report.lanes.map(l => l.lane)).toContain('dep-fx-lane');
  });
});
