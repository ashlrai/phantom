/**
 * Actionable error messages and --debug stack gating for the remaining
 * high-traffic surfaces this pass converted: `phm job|jobs` control verbs
 * (stop/say/notes/cost/tail/show/state), `phm jobs live --write`,
 * `phm jobs stuck`, `phm jobs yield --stop-file`, `phm jobs retry-empty`,
 * `phm log`, `phm usage`, `phm comms digest|ask-vision|email-drop|ask-merges`,
 * `phm comms bus --checkpoint`, `phm router tune`, `phm ci metrics|risk-tier`,
 * `phm docs cli`, `phm approvals`, `phm channels add`, `phm ask`,
 * `phm improve register`, `phm local-runtime logs`, `phm sweep report`,
 * `phm website`, and `phm fleet pools|usage-history|usage-brief`.
 *
 * Pure unit suite: command dependencies are injected or mocked so no ledger,
 * network, git/gh call or live user directory is touched. `phm check`
 * (cli/index.ts) and the TUI crash handler (tui/app.ts) share the same
 * writeCliError idiom but are not exercised here — index.ts runs main() on
 * import and the TUI path is wired to process-level fatal listeners.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const mocks = vi.hoisted(() => ({
  loadConfig: vi.fn(),
  loadConfigReadOnly: vi.fn(),
  requestJobControl: vi.fn(),
  sayToJob: vi.fn(),
  readJobNotes: vi.fn(),
  getFleetJobCost: vi.fn(),
  readJobWorkState: vi.fn(),
  getFrontierUsage: vi.fn(),
  runChangeDigest: vi.fn(),
  loadDefaultLeaderRunDeps: vi.fn(),
  leaderTick: vi.fn(),
  runEmailDropOnce: vi.fn(),
  postShipProposalsForApproval: vi.fn(),
  buildApprovalsProjection: vi.fn(),
  addChannel: vi.fn(),
  ask: vi.fn(),
  spawnSync: vi.fn(),
  websiteStatus: vi.fn(),
  syncCliReference: vi.fn(),
  writeStopFile: vi.fn(),
  writeLiveJobs: vi.fn(),
  tuneRouterWeights: vi.fn(),
  launchAgentLogPaths: vi.fn(),
  saveMetrics: vi.fn(),
}));

vi.mock('../src/core/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/config.js')>();
  return {
    ...actual,
    loadConfig: () => mocks.loadConfig(),
    loadConfigReadOnly: () => mocks.loadConfigReadOnly(),
  };
});

vi.mock('../src/core/fleet/job-control.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/core/fleet/job-control.js')>()),
  requestJobControl: (...a: unknown[]) => mocks.requestJobControl(...a),
}));

vi.mock('../src/core/fleet/job-notes.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/core/fleet/job-notes.js')>()),
  sayToJob: (...a: unknown[]) => mocks.sayToJob(...a),
  readJobNotes: (...a: unknown[]) => mocks.readJobNotes(...a),
}));

vi.mock('../src/core/fleet/runs-job-cost.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/core/fleet/runs-job-cost.js')>()),
  getFleetJobCost: (...a: unknown[]) => mocks.getFleetJobCost(...a),
}));

vi.mock('../src/core/fleet/job-work-state.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/core/fleet/job-work-state.js')>()),
  readJobWorkState: (...a: unknown[]) => mocks.readJobWorkState(...a),
}));

vi.mock('../src/core/usage/frontier-usage.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/core/usage/frontier-usage.js')>()),
  getFrontierUsage: (...a: unknown[]) => mocks.getFrontierUsage(...a),
}));

vi.mock('../src/core/comms/change-digest.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/core/comms/change-digest.js')>()),
  runChangeDigest: (...a: unknown[]) => mocks.runChangeDigest(...a),
}));

vi.mock('../src/core/vision/leader.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/core/vision/leader.js')>()),
  loadDefaultLeaderRunDeps: (...a: unknown[]) => mocks.loadDefaultLeaderRunDeps(...a),
  leaderTick: (...a: unknown[]) => mocks.leaderTick(...a),
}));

vi.mock('../src/core/comms/email-drop-bridge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/core/comms/email-drop-bridge.js')>()),
  runEmailDropOnce: (...a: unknown[]) => mocks.runEmailDropOnce(...a),
}));

vi.mock('../src/core/comms/merge-requests.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/core/comms/merge-requests.js')>()),
  postShipProposalsForApproval: (...a: unknown[]) => mocks.postShipProposalsForApproval(...a),
}));

vi.mock('../src/core/approvals/surface.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/core/approvals/surface.js')>()),
  buildApprovalsProjection: (...a: unknown[]) => mocks.buildApprovalsProjection(...a),
}));

vi.mock('../src/core/fleet/channels.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/core/fleet/channels.js')>()),
  addChannel: (...a: unknown[]) => mocks.addChannel(...a),
}));

vi.mock('../src/core/knowledge/ask.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/core/knowledge/ask.js')>()),
  ask: (...a: unknown[]) => mocks.ask(...a),
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  // The fixed macOS host probes (/bin/ls ACL check, vm_stat, sysctl) keep their
  // real semantics; only the commands under test see the stub (#14361, #14388).
  const probe = (command: unknown) => typeof command === 'string' &&
    (command === '/bin/ls' || /(?:^|\/)(?:vm_stat|sysctl)$/.test(command));
  return {
    ...actual,
    spawnSync: (...a: unknown[]) => probe(a[0])
      ? (actual.spawnSync as (...args: unknown[]) => unknown)(...a)
      : mocks.spawnSync(...a),
  };
});

vi.mock('../src/core/website/host-release.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/core/website/host-release.js')>()),
  websiteStatus: (...a: unknown[]) => mocks.websiteStatus(...a),
}));

vi.mock('../src/core/commands/cli-reference.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/core/commands/cli-reference.js')>()),
  syncCliReference: (...a: unknown[]) => mocks.syncCliReference(...a),
}));

vi.mock('../src/core/fleet/stop-file.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/core/fleet/stop-file.js')>()),
  writeStopFile: (...a: unknown[]) => mocks.writeStopFile(...a),
}));

vi.mock('../src/core/fleet/live-jobs.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/core/fleet/live-jobs.js')>()),
  writeLiveJobs: (...a: unknown[]) => mocks.writeLiveJobs(...a),
}));

vi.mock('../src/core/ci-metrics.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/core/ci-metrics.js')>()),
  saveMetrics: (...a: unknown[]) => mocks.saveMetrics(...a),
}));

vi.mock('../src/core/router/tune.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/core/router/tune.js')>()),
  tuneRouterWeights: (...a: unknown[]) => mocks.tuneRouterWeights(...a),
}));

vi.mock('../src/core/local-runtime/llama/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/core/local-runtime/llama/index.js')>()),
  launchAgentLogPaths: () => mocks.launchAgentLogPaths(),
}));

import { cmdJob, cmdJobControl, cmdJobNote, cmdJobTail } from '../src/cli/job.js';
import { cmdJobShow } from '../src/cli/job-show.js';
import { cmdJobs } from '../src/cli/jobs-empty.js';
import { cmdJobsLive } from '../src/cli/jobs-live.js';
import { cmdJobsStuck } from '../src/cli/jobs-stuck.js';
import { cmdJobsYield } from '../src/cli/jobs-yield.js';
import { cmdJobsRetryEmpty } from '../src/cli/jobs-retry-empty.js';
import { cmdLog } from '../src/cli/log.js';
import { cmdUsage } from '../src/cli/usage.js';
import { cmdComms } from '../src/cli/comms.js';
import { cmdCommsBus } from '../src/cli/comms-bus.js';
import { cmdRouterTune } from '../src/cli/router-tune.js';
import { cmdCiRiskTier } from '../src/cli/ci-risk-tier.js';
import { cmdCiMetrics } from '../src/cli/ci-metrics.js';
import { cmdDocsCli } from '../src/cli/docs-cli.js';
import { cmdApprovals } from '../src/cli/approvals.js';
import { cmdChannels } from '../src/cli/channels.js';
import { cmdAsk } from '../src/cli/ask.js';
import { cmdImprove } from '../src/cli/improve.js';
import { cmdLocalRuntime } from '../src/cli/local-runtime.js';
import { cmdSweep } from '../src/cli/sweep.js';
import { cmdWebsite } from '../src/cli/website.js';
import { cmdFleetPools } from '../src/cli/fleet-pools.js';
import { cmdFleetUsageHistory } from '../src/cli/fleet-usage-history.js';
import { cmdFleetUsageBrief } from '../src/cli/fleet-usage-brief.js';

let stderr = '';
let savedArgv: string[];
let savedRunsDir: string | undefined;
let savedWtDir: string | undefined;
let tmp: string;

function captureIo(): void {
  stderr = '';
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array, encOrCb?: unknown, cb?: unknown) => {
    const callback = typeof encOrCb === 'function' ? encOrCb : typeof cb === 'function' ? cb : null;
    if (callback) (callback as (e?: Error | null) => void)(null);
    return true;
  });
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    stderr += String(chunk);
    return true;
  });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
    stderr += parts.join(' ') + '\n';
  });
}

function errorWithStack(message: string, stackFrame = '    at secretInternals (/repo/src/internal.ts:42:9)'): Error {
  const err = new Error(message);
  err.stack = `Error: ${message}\n${stackFrame}\n    at async main (/repo/src/cli/index.ts:10:5)`;
  return err;
}

const ENABLED_CFG = { comms: { enabled: true, imessageHandle: 'me@icloud.com' } };

// A job kind with enough empty launches to earn a `stop` verdict — mirrors
// the fixtures in test/jobs-yield.test.ts.
const jrow = (fields: Record<string, unknown>) => JSON.stringify(fields);
const at = (hoursAgo: number) => new Date(Date.now() - hoursAgo * 3_600_000).toISOString();
const STOP_KIND_ROWS = Array.from({ length: 8 }, (_, i) => [
  jrow({ event: 'launch', job: `RQ-TESTSTOP-${i + 1}`, repo: 'phantom', lane: 'work', tier: 'mid', ts: at(2) }),
  jrow({ event: 'finish', job: `RQ-TESTSTOP-${i + 1}`, empty: true, ts: at(1) }),
]).flat();
const yieldReader = async (_path: string, onLine: (line: string) => void): Promise<boolean> => {
  for (const line of STOP_KIND_ROWS) onLine(line);
  return true;
};

beforeEach(() => {
  savedArgv = [...process.argv];
  process.argv = ['node', 'phm'];
  savedRunsDir = process.env.ASHLR_RUNS_DIR;
  savedWtDir = process.env.ASHLR_WT_DIR;
  // Rooted under the private HOME: macOS tmpdir() lives outside it (#14355).
  tmp = mkdtempSync(join(homedir(), 'errmsg-'));
  process.env.ASHLR_RUNS_DIR = tmp;
  process.env.ASHLR_WT_DIR = tmp;
  vi.clearAllMocks();
  mocks.loadConfig.mockReturnValue(ENABLED_CFG);
  mocks.loadConfigReadOnly.mockReturnValue({});
  mocks.launchAgentLogPaths.mockReturnValue({ stdout: join(tmp, 'no-stdout.log'), stderr: join(tmp, 'no-stderr.log') });
  captureIo();
});

afterEach(() => {
  process.argv = savedArgv;
  if (savedRunsDir === undefined) delete process.env.ASHLR_RUNS_DIR; else process.env.ASHLR_RUNS_DIR = savedRunsDir;
  if (savedWtDir === undefined) delete process.env.ASHLR_WT_DIR; else process.env.ASHLR_WT_DIR = savedWtDir;
  rmSync(tmp, { recursive: true, force: true });
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// phm job|jobs verbs
// ---------------------------------------------------------------------------

describe('phm job|jobs actionable errors', () => {
  it('jobs stop names the job, why, and the jobs-live + doctor fix; stack stays behind --debug', async () => {
    mocks.requestJobControl.mockRejectedValue(errorWithStack('dispatch ledger refused the write'));

    expect(await cmdJobControl('stop', ['RQ-TEST-1'])).toBe(1);
    expect(stderr).toContain('Could not stop job RQ-TEST-1');
    expect(stderr).toContain('dispatch ledger refused the write');
    expect(stderr).toContain('phm jobs live');
    expect(stderr).toContain('phm doctor');
    expect(stderr).toContain('phm --debug job stop RQ-TEST-1');
    expect(stderr).not.toContain('secretInternals');

    stderr = '';
    process.argv = ['node', 'phm', '--debug', 'job', 'stop', 'RQ-TEST-1'];
    expect(await cmdJobControl('stop', ['RQ-TEST-1'])).toBe(1);
    expect(stderr).toContain('secretInternals');
  });

  it('job say and job notes failures point at phm jobs live', async () => {
    mocks.sayToJob.mockRejectedValue(errorWithStack('job finished before the note landed'));
    expect(await cmdJobNote('say', ['RQ-TEST-1', 'also update the docs'])).toBe(1);
    expect(stderr).toContain('Could not send the note to job RQ-TEST-1');
    expect(stderr).toContain('job finished before the note landed');
    expect(stderr).toContain('phm jobs live');
    expect(stderr).toContain('phm --debug job say RQ-TEST-1');
    expect(stderr).not.toContain('secretInternals');

    stderr = '';
    mocks.readJobNotes.mockRejectedValue(errorWithStack('notes ledger truncated'));
    expect(await cmdJobNote('notes', ['RQ-TEST-1'])).toBe(1);
    expect(stderr).toContain('Could not list notes for job RQ-TEST-1');
    expect(stderr).toContain('notes ledger truncated');
    expect(stderr).toContain('phm jobs live');
  });

  it('job cost names the job and the ledgers fix', async () => {
    mocks.getFleetJobCost.mockRejectedValue(errorWithStack('jobs.jsonl unreadable'));
    expect(await cmdJob(['cost', 'RQ-TEST-1'])).toBe(1);
    expect(stderr).toContain('Could not read cost for job RQ-TEST-1');
    expect(stderr).toContain('jobs.jsonl unreadable');
    expect(stderr).toContain('phm jobs live');
    expect(stderr).toContain('phm doctor');
    expect(stderr).toContain('phm --debug job cost RQ-TEST-1');
    expect(stderr).not.toContain('secretInternals');
  });

  it('job tail and session tail name the mode and the debug spelling', async () => {
    const deps = { snapshot: () => Promise.reject(errorWithStack('tail ledger corrupt')) };
    expect(await cmdJobTail(['RQ-TEST-1'], deps)).toBe(1);
    expect(stderr).toContain('could not read the job tail for RQ-TEST-1');
    expect(stderr).toContain('tail ledger corrupt');
    expect(stderr).toContain('phm jobs live');
    expect(stderr).toContain('phm --debug job tail RQ-TEST-1');
    expect(stderr).not.toContain('secretInternals');

    stderr = '';
    expect(await cmdJobTail(['RQ-TEST-1'], deps, 'session')).toBe(1);
    expect(stderr).toContain('could not read the session tail for RQ-TEST-1');
    expect(stderr).toContain('phm --debug sessions tail RQ-TEST-1');
  });

  it('job show failure names the job and the jobs-live fix', async () => {
    const deps = { window: () => Promise.reject(errorWithStack('window read raced a prune')) };
    expect(await cmdJobShow(['RQ-TEST-1'], deps)).toBe(1);
    expect(stderr).toContain('could not read the window for job RQ-TEST-1');
    expect(stderr).toContain('window read raced a prune');
    expect(stderr).toContain('phm jobs live');
    expect(stderr).toContain('phm --debug job show RQ-TEST-1');
    expect(stderr).not.toContain('secretInternals');
  });

  it('jobs state names the id and points at phm jobs live', async () => {
    mocks.readJobWorkState.mockRejectedValue(errorWithStack('work-state file vanished'));
    expect(await cmdJobs(['state', 'RQ-TEST-1'])).toBe(2);
    expect(stderr).toContain('Could not read work state for job "RQ-TEST-1"');
    expect(stderr).toContain('work-state file vanished');
    expect(stderr).toContain('phm jobs live');
    expect(stderr).not.toContain('secretInternals');
  });

  it('jobs live --write failure names the path and the ls -ld fix', async () => {
    mocks.writeLiveJobs.mockRejectedValue(errorWithStack('EACCES: permission denied'));
    const target = join(tmp, 'out.json');
    const read = async () => ({ schema: 'jobs.live.v1' as const, generatedAt: '2026-01-01T00:00:00Z', known: false, jobs: [] });
    expect(await cmdJobsLive(['--write', target], read)).toBe(1);
    expect(stderr).toContain(`Could not write the live-jobs snapshot to ${target}`);
    expect(stderr).toContain('EACCES');
    expect(stderr).toContain('ls -ld');
    expect(stderr).not.toContain('secretInternals');
  });

  it('jobs stuck unknown markers point at phm doctor', async () => {
    const read = async () => ({ schema: 'jobs.stuck.v1' as const, generated_at: '2026-01-01T00:00:00Z', known: false, running: 0, stuck: [] });
    expect(await cmdJobsStuck([], read)).toBe(1);
    expect(stderr).toContain('Cannot read the run markers');
    expect(stderr).toContain('phm doctor');
  });

  it('jobs yield --stop-file write failure names the path and the ls -ld fix', async () => {
    mocks.writeStopFile.mockRejectedValue(errorWithStack('EACCES: permission denied'));
    const target = join(tmp, 'stop-file');
    expect(await cmdJobsYield(['--stop-file', '--out', target], yieldReader)).toBe(1);
    expect(stderr).toContain(`could not be written to ${target}`);
    expect(stderr).toContain('ls -ld');
  });

  it('jobs retry-empty failure names the queue and the dry-run preview fix', async () => {
    expect(await cmdJobsRetryEmpty(['--dry-run'])).toBe(1);
    expect(stderr).toContain('Could not retry empty jobs');
    expect(stderr).toContain('phm jobs retry-empty --dry-run');
    expect(stderr).toContain('phm --debug jobs retry-empty');
    expect(stderr).not.toContain('secretInternals');
  });
});

// ---------------------------------------------------------------------------
// phm log / usage / comms
// ---------------------------------------------------------------------------

describe('phm log / usage / comms actionable errors', () => {
  it('log read failure points at phm doctor and gates the stack', async () => {
    const read = () => Promise.reject(errorWithStack('worklog ledger locked'));
    expect(await cmdLog([], read)).toBe(1);
    expect(stderr).toContain('Could not read the job log');
    expect(stderr).toContain('worklog ledger locked');
    expect(stderr).toContain('phm doctor');
    expect(stderr).toContain('phm --debug log');
    expect(stderr).not.toContain('secretInternals');
  });

  it('usage frontier read failure points at phm doctor', async () => {
    mocks.getFrontierUsage.mockRejectedValue(errorWithStack('session file vanished'));
    expect(await cmdUsage([])).toBe(1);
    expect(stderr).toContain('Could not read frontier usage');
    expect(stderr).toContain('session file vanished');
    expect(stderr).toContain('phm doctor');
    expect(stderr).toContain('phm --debug usage');
    expect(stderr).not.toContain('secretInternals');
  });

  it('comms digest failure points at phm comms diagnose', async () => {
    mocks.runChangeDigest.mockRejectedValue(errorWithStack('sender queue overflow'));
    expect(await cmdComms(['digest'])).toBe(1);
    expect(stderr).toContain('Could not send the digest');
    expect(stderr).toContain('sender queue overflow');
    expect(stderr).toContain('phm comms diagnose');
    expect(stderr).toContain('phm --debug comms digest');
    expect(stderr).not.toContain('secretInternals');
  });

  it('comms ask-vision failure points at phm comms diagnose', async () => {
    mocks.loadDefaultLeaderRunDeps.mockResolvedValue({});
    mocks.leaderTick.mockRejectedValue(errorWithStack('leader model timed out'));
    expect(await cmdComms(['ask-vision'])).toBe(1);
    expect(stderr).toContain('Could not deliver the Leader memo');
    expect(stderr).toContain('leader model timed out');
    expect(stderr).toContain('phm comms diagnose');
    expect(stderr).toContain('phm --debug comms ask-vision');
    expect(stderr).not.toContain('secretInternals');
  });

  it('comms email-drop failure names phm comms diagnose', async () => {
    mocks.runEmailDropOnce.mockRejectedValue(errorWithStack('inbox dir is group-writable'));
    expect(await cmdComms(['email-drop', tmp, '--from', 'me@example.com'])).toBe(1);
    expect(stderr).toContain('Could not run email-drop');
    expect(stderr).toContain('inbox dir is group-writable');
    expect(stderr).toContain('phm comms diagnose');
    expect(stderr).toContain('phm --debug comms email-drop');
    expect(stderr).not.toContain('secretInternals');
  });

  it('comms ask-merges failure names phm comms diagnose', async () => {
    mocks.postShipProposalsForApproval.mockRejectedValue(errorWithStack('bus write refused'));
    expect(await cmdComms(['ask-merges'])).toBe(1);
    expect(stderr).toContain('Could not post merge approval requests');
    expect(stderr).toContain('bus write refused');
    expect(stderr).toContain('phm comms diagnose');
    expect(stderr).toContain('phm --debug comms ask-merges');
    expect(stderr).not.toContain('secretInternals');
  });

  it('comms bus --checkpoint open failure explains the private-directory rule', async () => {
    const missing = join(tmp, 'missing-dir', 'checkpoint.json');
    expect(await cmdCommsBus(['read', '--checkpoint', missing])).toBe(1);
    expect(stderr).toContain('Could not open or save the bus checkpoint');
    expect(stderr).toContain('private owned directory');
    expect(stderr).toContain('phm --debug comms bus');
  });
});

// ---------------------------------------------------------------------------
// fleet reads (privacy-safe fixed text)
// ---------------------------------------------------------------------------

describe('phm fleet usage reads keep privacy-safe text plus a fix step', () => {
  it('fleet pools names daemon status and doctor, never the thrown detail', async () => {
    const deps = { read: () => Promise.reject(errorWithStack('private path /Users/x/status.json')) };
    expect(await cmdFleetPools([], deps)).toBe(1);
    expect(stderr).toContain('Pool usage is unavailable');
    expect(stderr).toContain('phm daemon status');
    expect(stderr).toContain('phm doctor');
    expect(stderr).not.toContain('/Users/x');
    expect(stderr).not.toContain('secretInternals');
  });

  it('fleet usage-history offers doctor and dropping --stored-only', async () => {
    const read = () => Promise.reject(errorWithStack('private path /Users/x/history.json'));
    expect(await cmdFleetUsageHistory([], read)).toBe(1);
    expect(stderr).toContain('Unable to read usage history');
    expect(stderr).toContain('phm doctor');
    expect(stderr).toContain('--stored-only');
    expect(stderr).not.toContain('/Users/x');
  });

  it('fleet usage-brief offers doctor and dropping --stored-only', async () => {
    const read = () => Promise.reject(errorWithStack('private path /Users/x/brief.json'));
    expect(await cmdFleetUsageBrief([], read)).toBe(1);
    expect(stderr).toContain('Unable to read the usage briefing');
    expect(stderr).toContain('phm doctor');
    expect(stderr).toContain('--stored-only');
    expect(stderr).not.toContain('/Users/x');
  });
});

// ---------------------------------------------------------------------------
// approvals / channels / ask / improve / router / ci / docs
// ---------------------------------------------------------------------------

describe('approvals, channels, ask, improve, router, ci and docs errors', () => {
  it('approvals read failure points at phm doctor', async () => {
    mocks.buildApprovalsProjection.mockRejectedValue(errorWithStack('approvals ledger corrupt'));
    expect(await cmdApprovals([])).toBe(1);
    expect(stderr).toContain('Could not read pending approvals');
    expect(stderr).toContain('approvals ledger corrupt');
    expect(stderr).toContain('phm doctor');
    expect(stderr).toContain('phm --debug approvals');
    expect(stderr).not.toContain('secretInternals');
  });

  it('channels add failure names the config file and comms diagnose', async () => {
    mocks.addChannel.mockRejectedValue(errorWithStack('config write refused'));
    expect(await cmdChannels(['add', 'telegram', '123'])).toBe(1);
    expect(stderr).toContain('Could not add the telegram channel');
    expect(stderr).toContain('config write refused');
    expect(stderr).toContain('config.json');
    expect(stderr).toContain('phm comms diagnose');
    expect(stderr).toContain('phm --debug channels add');
    expect(stderr).not.toContain('secretInternals');
  });

  it('ask failure points at the local model via phm doctor and gates the stack', async () => {
    mocks.ask.mockRejectedValue(errorWithStack('model runner refused the request'));
    expect(await cmdAsk(['why is the sky blue?'])).toBe(1);
    expect(stderr).toContain('Ask could not answer');
    expect(stderr).toContain('model runner refused the request');
    expect(stderr).toContain('phm doctor');
    expect(stderr).toContain('phm --debug ask');
    expect(stderr).not.toContain('secretInternals');

    stderr = '';
    process.argv = ['node', 'phm', '--debug', 'ask', 'why?'];
    expect(await cmdAsk(['why is the sky blue?'])).toBe(1);
    expect(stderr).toContain('secretInternals');
  });

  it('improve register failure names the file and readable-JSON fix', async () => {
    const missing = join(tmp, 'no-such-proposal.json');
    expect(await cmdImprove(['register', missing])).toBe(1);
    expect(stderr).toContain('Could not register the proposal');
    expect(stderr).toContain(`${missing} is readable proposal JSON`);
    expect(stderr).not.toContain('secretInternals');

    stderr = '';
    const bad = join(tmp, 'bad.json');
    writeFileSync(bad, 'not json');
    expect(await cmdImprove(['register', bad])).toBe(1);
    expect(stderr).toContain('Could not register the proposal');
    expect(stderr).toContain(`${bad} is readable proposal JSON`);
  });

  it('router tune failure points at router models and phm doctor', async () => {
    mocks.tuneRouterWeights.mockRejectedValue(errorWithStack('jobs ledger truncated'));
    expect(await cmdRouterTune(['--root', tmp])).toBe(1);
    expect(stderr).toContain('Could not tune the router');
    expect(stderr).toContain('jobs ledger truncated');
    expect(stderr).toContain('phm router models');
    expect(stderr).toContain('phm doctor');
    expect(stderr).not.toContain('secretInternals');
  });

  it('ci risk-tier failure offers the explicit-paths fix', async () => {
    expect(await cmdCiRiskTier(['--paths-file', join(tmp, 'missing.txt')])).toBe(1);
    expect(stderr).toContain('Could not classify the CI risk tier');
    expect(stderr).toContain('phm ci risk-tier <file>');
    expect(stderr).not.toContain('secretInternals');
  });

  it('ci metrics failure names gh auth status', async () => {
    // Per-repo gh failures degrade to null entries inside computeDailyTtgS by
    // design; the command-level catch fires when the metrics file write fails.
    mocks.saveMetrics.mockRejectedValue(errorWithStack('EACCES: permission denied'));
    const deps = { gh: () => Promise.resolve('{"workflow_runs":[]}') };
    expect(await cmdCiMetrics([], deps)).toBe(1);
    expect(stderr).toContain('Could not compute CI metrics');
    expect(stderr).toContain('EACCES');
    expect(stderr).toContain('gh auth status');
    expect(stderr).toContain('phm --debug ci-metrics');
    expect(stderr).not.toContain('secretInternals');
  });

  it('docs cli sync failure names the file and the writable-checkout fix', async () => {
    mocks.syncCliReference.mockRejectedValue(errorWithStack('EACCES: permission denied'));
    expect(await cmdDocsCli([], [], tmp)).toBe(1);
    expect(stderr).toContain('Could not sync');
    expect(stderr).toContain('EACCES');
    expect(stderr).toContain('writable');
    expect(stderr).not.toContain('secretInternals');
  });
});

// ---------------------------------------------------------------------------
// local-runtime logs / sweep / website
// ---------------------------------------------------------------------------

describe('local-runtime logs, sweep and website errors', () => {
  it('local-runtime logs missing file points at status and start', async () => {
    expect(await cmdLocalRuntime(['logs'])).toBe(1);
    expect(stderr).toContain('no runtime log yet');
    expect(stderr).toContain('phm local-runtime status');
    expect(stderr).toContain('phm local-runtime start');
  });

  it('local-runtime logs read failure names the path and the ls -l fix', async () => {
    const log = join(tmp, 'stderr.log');
    mkdirSync(log); // a directory: statSync passes, readFileSync throws EISDIR
    mocks.launchAgentLogPaths.mockReturnValue({ stdout: join(tmp, 'o.log'), stderr: log });
    expect(await cmdLocalRuntime(['logs'])).toBe(1);
    expect(stderr).toContain(`Could not read the runtime log at ${log}`);
    expect(stderr).toContain('ls -l');
    expect(stderr).toContain('phm --debug local-runtime logs');
    expect(stderr).not.toContain('secretInternals');
  });

  it('sweep report spawn failure names the direct script invocation', async () => {
    mocks.spawnSync.mockReturnValue({ error: errorWithStack('spawn node ENOENT'), status: null });
    expect(await cmdSweep(['report'])).toBe(1);
    expect(stderr).toContain('Could not run the sweep report');
    expect(stderr).toContain('spawn node ENOENT');
    expect(stderr).toContain('node scripts/must-earn-its-place.mjs');
    expect(stderr).toContain('phm --debug sweep report');
    expect(stderr).not.toContain('secretInternals');

    stderr = '';
    process.argv = ['node', 'phm', '--debug', 'sweep', 'report'];
    expect(await cmdSweep(['report'])).toBe(1);
    expect(stderr).toContain('secretInternals');
  });

  it('website failure offers phm website status', async () => {
    mocks.websiteStatus.mockImplementation(() => { throw errorWithStack('host release ledger missing'); });
    expect(await cmdWebsite(['status'])).toBe(1);
    expect(stderr).toContain('Could not complete `phm website status`');
    expect(stderr).toContain('host release ledger missing');
    expect(stderr).toContain('`phm website status`');
    expect(stderr).not.toContain('secretInternals');
  });
});
