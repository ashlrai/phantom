/**
 * Every read-only fleet verb that accepts --json answers a failure with a
 * typed envelope on stdout — {schemaVersion,command,readOnly,
 * error:{code,message,fix}} for command verbs, {schema:<report>,readOnly,
 * error} for schema-tagged reports (status fleet.v1, usage-audit
 * fleet.usage-motion.v1) — while stderr keeps the prose line and exit codes
 * stay pinned. Before this, a --json consumer got empty stdout and had to
 * parse stderr for the verdict; `fleet graph --queue-dir <relative>` was
 * silent on both streams.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleet } from '../src/cli/fleet.js';
import { loadConfig } from '../src/core/config.js';
import { buildFleetStatus } from '../src/core/fleet/status.js';
import { buildResourceStrategyReport } from '../src/core/autonomy/resource-strategy.js';
import { auditUsageMotion } from '../src/core/fleet/usage-motion-audit.js';
import { computeQualityMetrics } from '../src/core/fleet/quality-metrics.js';
import { buildOversightSnapshot } from '../src/core/fleet/oversight-export.js';
import { readJudgeTraces } from '../src/core/fleet/judge-trace.js';
import { judgeHealth } from '../src/core/fleet/judge-calibration.js';

vi.mock('../src/core/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/config.js')>();
  return { ...actual, loadConfig: vi.fn(actual.loadConfig) };
});
vi.mock('../src/core/fleet/status.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/fleet/status.js')>();
  return { ...actual, buildFleetStatus: vi.fn(actual.buildFleetStatus) };
});
vi.mock('../src/core/autonomy/resource-strategy.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/autonomy/resource-strategy.js')>();
  return { ...actual, buildResourceStrategyReport: vi.fn(actual.buildResourceStrategyReport) };
});
vi.mock('../src/core/fleet/usage-motion-audit.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/fleet/usage-motion-audit.js')>();
  return { ...actual, auditUsageMotion: vi.fn(actual.auditUsageMotion) };
});
vi.mock('../src/core/fleet/quality-metrics.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/fleet/quality-metrics.js')>();
  return { ...actual, computeQualityMetrics: vi.fn(actual.computeQualityMetrics) };
});
vi.mock('../src/core/fleet/oversight-export.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/fleet/oversight-export.js')>();
  return { ...actual, buildOversightSnapshot: vi.fn(actual.buildOversightSnapshot) };
});
vi.mock('../src/core/fleet/judge-trace.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/fleet/judge-trace.js')>();
  return { ...actual, readJudgeTraces: vi.fn(actual.readJudgeTraces) };
});
vi.mock('../src/core/fleet/judge-calibration.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/fleet/judge-calibration.js')>();
  return { ...actual, judgeHealth: vi.fn(actual.judgeHealth) };
});

async function runFleet(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  // vitest intercepts console.log ahead of process.stdout.write, so the JSON
  // envelopes (printed with console.log) need their own spy; the mock never
  // delegates, so the two captures cannot double-count.
  const logSpy = vi.spyOn(console, 'log').mockImplementation((...chunks: unknown[]) => {
    outChunks.push(chunks.map(String).join(' ') + '\n');
  });
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    outChunks.push(String(chunk));
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    errChunks.push(String(chunk));
    return true;
  });
  try {
    const code = await cmdFleet(args);
    return { code, out: outChunks.join(''), err: errChunks.join('') };
  } finally {
    logSpy.mockRestore();
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
}

afterEach(() => vi.restoreAllMocks());

describe('fleet --json failure envelopes', () => {
  it('status --json answers a config-load failure with the fleet.v1 error envelope', async () => {
    vi.mocked(loadConfig).mockImplementationOnce(() => { throw new Error('config boom'); });
    const { code, out, err } = await runFleet(['status', '--json']);
    expect(code).toBe(1);
    expect(JSON.parse(out)).toMatchObject({ schema: 'fleet.v1', readOnly: true, error: 'failed to load config' });
    expect(err).toContain('failed to load config.');
  });

  it('status --json answers a build failure with the fleet.v1 error envelope', async () => {
    vi.mocked(buildFleetStatus).mockRejectedValueOnce(new Error('status boom'));
    const { code, out, err } = await runFleet(['status', '--json']);
    expect(code).toBe(1);
    expect(JSON.parse(out)).toMatchObject({ schema: 'fleet.v1', readOnly: true, error: 'failed to build fleet status' });
    expect(err).toContain('failed to build fleet status: status boom');
  });

  it('status without --json keeps the prose-only failure', async () => {
    vi.mocked(loadConfig).mockImplementationOnce(() => { throw new Error('config boom'); });
    const { code, out, err } = await runFleet(['status']);
    expect(code).toBe(1);
    expect(out).toBe('');
    expect(err).toContain('failed to load config.');
  });

  it('direction --json answers a config-load failure with the command envelope', async () => {
    vi.mocked(loadConfig).mockImplementationOnce(() => { throw new Error('config boom'); });
    const { code, out, err } = await runFleet(['direction', '--json']);
    expect(code).toBe(1);
    expect(JSON.parse(out)).toMatchObject({ schemaVersion: 1, command: 'direction', readOnly: true,
      error: { code: 'error', message: 'failed to load config' } });
    expect(err).toContain('failed to load config.');
  });

  it('direction --json answers a build failure with the command envelope', async () => {
    vi.mocked(buildResourceStrategyReport).mockRejectedValueOnce(new Error('direction boom'));
    const { code, out, err } = await runFleet(['direction', '--json']);
    expect(code).toBe(1);
    expect(JSON.parse(out)).toMatchObject({ schemaVersion: 1, command: 'direction', readOnly: true,
      error: { code: 'error', message: 'failed to build autonomous direction report' } });
    expect(err).toContain('failed to build autonomous direction report: direction boom');
  });

  it.each([
    ['lanes', 'fleet lanes'],
    ['usage-audit', 'fleet usage-audit'],
    ['graph', 'fleet graph'],
  ])('%s --json answers a relative --queue-dir with a usage envelope', async (verb) => {
    const { code, out, err } = await runFleet([verb, '--queue-dir', 'relative', '--json']);
    expect(code).toBe(2);
    expect(JSON.parse(out)).toMatchObject({ schemaVersion: 1, command: verb, readOnly: true,
      error: { code: 'usage' } });
    expect(err).toContain('--queue-dir requires an absolute path');
  });

  it('graph --queue-dir relative without --json refuses on stderr only', async () => {
    const { code, out, err } = await runFleet(['graph', '--queue-dir', 'relative']);
    expect(code).toBe(2);
    expect(out).toBe('');
    expect(err).toContain('fleet graph: --queue-dir requires an absolute path');
  });

  it('usage-audit --json answers an audit failure with the fleet.usage-motion.v1 error envelope', async () => {
    vi.mocked(auditUsageMotion).mockRejectedValueOnce(new Error('audit boom'));
    const { code, out, err } = await runFleet(['usage-audit', '--json']);
    expect(code).toBe(2);
    expect(JSON.parse(out)).toMatchObject({ schema: 'fleet.usage-motion.v1', readOnly: true, error: 'usage audit unavailable' });
    expect(err).toContain('fleet usage-audit failed');
  });

  it('scorecard --json answers a bad --window with a usage envelope', async () => {
    const { code, out, err } = await runFleet(['scorecard', '--window', 'bogus', '--json']);
    expect(code).toBe(1);
    expect(JSON.parse(out)).toMatchObject({ schemaVersion: 1, command: 'scorecard', readOnly: true,
      error: { code: 'usage', message: '--window must be 7d, 30d, or all' } });
    expect(err).toContain('--window must be 7d, 30d, or all');
  });

  it('scorecard --json answers a metrics failure with an error envelope', async () => {
    vi.mocked(computeQualityMetrics).mockImplementationOnce(() => { throw new Error('metrics boom'); });
    const { code, out, err } = await runFleet(['scorecard', '--json']);
    expect(code).toBe(1);
    expect(JSON.parse(out)).toMatchObject({ schemaVersion: 1, command: 'scorecard', readOnly: true,
      error: { code: 'error', message: 'failed to compute quality metrics' } });
    expect(err).toContain('failed to compute quality metrics: metrics boom');
  });

  it('evidence --json answers a missing doctor/source with a usage envelope', async () => {
    const { code, out, err } = await runFleet(['evidence', '--json']);
    expect(code).toBe(2);
    expect(JSON.parse(out)).toMatchObject({ schemaVersion: 1, command: 'evidence', readOnly: true, error: { code: 'usage' } });
    expect(err).toContain('usage: ashlr fleet evidence doctor');
  });

  it('evidence doctor --json answers an unknown source with a usage envelope', async () => {
    const { code, out, err } = await runFleet(['evidence', 'doctor', 'bogus', '--json']);
    expect(code).toBe(2);
    expect(JSON.parse(out)).toMatchObject({ schemaVersion: 1, command: 'evidence', readOnly: true,
      error: { code: 'usage', message: expect.stringContaining('unknown evidence source: bogus') } });
    expect(err).toContain('unknown evidence source: bogus');
  });

  it('evidence doctor --json answers an unknown option with a usage envelope', async () => {
    const { code, out, err } = await runFleet(['evidence', 'doctor', 'decisions', '--bogus', '--json']);
    expect(code).toBe(2);
    expect(JSON.parse(out)).toMatchObject({ schemaVersion: 1, command: 'evidence', readOnly: true,
      error: { code: 'usage', message: expect.stringContaining('unknown evidence doctor option: --bogus') } });
    expect(err).toContain('unknown evidence doctor option: --bogus');
  });

  it('oversight --json answers a snapshot failure with an error envelope', async () => {
    vi.mocked(buildOversightSnapshot).mockImplementationOnce(() => { throw new Error('oversight boom'); });
    const { code, out, err } = await runFleet(['oversight', '--json']);
    expect(code).toBe(1);
    expect(JSON.parse(out)).toMatchObject({ schemaVersion: 1, command: 'oversight', readOnly: true,
      error: { code: 'error', message: 'failed to build oversight snapshot' } });
    expect(err).toContain('failed to build oversight snapshot: oversight boom');
  });

  it('judge-traces --json answers a read failure with an error envelope', async () => {
    vi.mocked(readJudgeTraces).mockImplementationOnce(() => { throw new Error('traces boom'); });
    const { code, out, err } = await runFleet(['judge-traces', '--json']);
    expect(code).toBe(1);
    expect(JSON.parse(out)).toMatchObject({ schemaVersion: 1, command: 'judge-traces', readOnly: true,
      error: { code: 'error', message: 'failed to read judge traces' } });
    expect(err).toContain('failed to read judge traces: traces boom');
  });

  it('judge-health --json answers a compute failure with an error envelope', async () => {
    vi.mocked(judgeHealth).mockRejectedValueOnce(new Error('health boom'));
    const { code, out, err } = await runFleet(['judge-health', '--json']);
    expect(code).toBe(1);
    expect(JSON.parse(out)).toMatchObject({ schemaVersion: 1, command: 'judge-health', readOnly: true,
      error: { code: 'error', message: 'failed to compute judge health' } });
    expect(err).toContain('failed to compute judge health: health boom');
  });
});
