/**
 * The fleet diagnostic read verbs answer a --json usage refusal with the
 * standard read-only command envelope on stdout —
 * {schemaVersion,command,readOnly,error:{code,message,fix}} — while stderr
 * keeps the prose line and exit codes stay pinned (2 usage, 1 unreadable
 * evidence). --json is read off raw argv because the failing token can
 * precede the flag. Before this, a --json consumer got empty stdout (or, for
 * login-health and map, no message at all) and had to guess the verdict.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetDailyReds } from '../src/cli/fleet-daily-reds.js';
import { cmdFleetGlance } from '../src/cli/fleet-glance.js';
import { cmdFleetHealthAge } from '../src/cli/fleet-health-age.js';
import { cmdFleetLeftovers } from '../src/cli/fleet-leftovers.js';
import { cmdFleetLoginHealth } from '../src/cli/fleet-login-health.js';
import { cmdFleetMachine } from '../src/cli/fleet-machine.js';
import { cmdFleetMap } from '../src/cli/fleet-map.js';
import { cmdFleetMapMessages } from '../src/cli/fleet-map-messages.js';
import { cmdFleetMessages } from '../src/cli/fleet-messages.js';
import { cmdFleetMergePace } from '../src/cli/fleet-merge-pace.js';
import { cmdFleetModelVerify } from '../src/cli/fleet-model-verify.js';
import { cmdFleetQueueLint } from '../src/cli/fleet-queue-lint.js';

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map(d => rm(d, { recursive: true, force: true })));
});

/** Captures console.log (envelopes), console.error and stderr.write (prose). */
function capture() {
  const out: string[] = [], err: string[] = [], stderr: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...chunks: unknown[]) => { out.push(chunks.map(String).join(' ') + '\n'); });
  vi.spyOn(console, 'error').mockImplementation((...chunks: unknown[]) => { err.push(chunks.map(String).join(' ') + '\n'); });
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => { stderr.push(String(chunk)); return true; });
  return { out, err, stderr };
}

function expectUsageEnvelope(out: string[], command: string, message?: string): void {
  expect(out).toHaveLength(1);
  expect(JSON.parse(out[0]!)).toMatchObject({
    schemaVersion: 1, command, readOnly: true,
    error: { code: 'usage', ...(message === undefined ? {} : { message: expect.stringContaining(message) }), fix: expect.stringContaining('--help') },
  });
}

describe('fleet read verbs answer --json usage refusals with the command envelope', () => {
  it('daily-reds', async () => {
    const { out, stderr } = capture();
    expect(await cmdFleetDailyReds(['--bogus', '--json'])).toBe(2);
    expectUsageEnvelope(out, 'daily-reds', 'usage: ashlr fleet daily-reds');
    expect(stderr.join('')).toContain('usage: ashlr fleet daily-reds');
    out.length = 0; stderr.length = 0;
    expect(await cmdFleetDailyReds(['--bogus'])).toBe(2);
    expect(out).toHaveLength(0);
    expect(stderr.join('')).toContain('usage: ashlr fleet daily-reds');
  });

  it('glance, including a duplicated --json and a --root with no value', async () => {
    const { out, err } = capture();
    expect(await cmdFleetGlance(['--bogus', '--json'])).toBe(2);
    expectUsageEnvelope(out, 'glance', 'Usage: ashlr fleet glance');
    expect(err.join('')).toContain('Usage: ashlr fleet glance');
    out.length = 0; err.length = 0;
    expect(await cmdFleetGlance(['--json', '--json'])).toBe(2);
    expectUsageEnvelope(out, 'glance');
    out.length = 0; err.length = 0;
    expect(await cmdFleetGlance(['--root', '--json'])).toBe(2);
    expectUsageEnvelope(out, 'glance');
    out.length = 0; err.length = 0;
    expect(await cmdFleetGlance(['--bogus'])).toBe(2);
    expect(out).toHaveLength(0);
    expect(err.join('')).toContain('Usage: ashlr fleet glance');
  });

  it('health-age, including a duplicated --json', async () => {
    const { out, err } = capture();
    expect(await cmdFleetHealthAge(['--bogus', '--json'])).toBe(2);
    expectUsageEnvelope(out, 'health-age', 'phm fleet health-age');
    expect(err.join('')).toContain('phm fleet health-age');
    out.length = 0;
    expect(await cmdFleetHealthAge(['--json', '--json'])).toBe(2);
    expectUsageEnvelope(out, 'health-age');
    out.length = 0; err.length = 0;
    expect(await cmdFleetHealthAge(['--bogus'])).toBe(2);
    expect(out).toHaveLength(0);
    expect(err.join('')).toContain('phm fleet health-age');
  });

  it('leftovers without reading', async () => {
    const { out } = capture();
    const read = vi.fn();
    expect(await cmdFleetLeftovers(['--bogus', '--json'], read)).toBe(2);
    expectUsageEnvelope(out, 'leftovers', 'Usage: phm fleet leftovers');
    expect(read).not.toHaveBeenCalled();
    out.length = 0;
    expect(await cmdFleetLeftovers(['--json', '--json'], read)).toBe(2);
    expectUsageEnvelope(out, 'leftovers');
    expect(read).not.toHaveBeenCalled();
  });

  it('login-health, which used to refuse silently', async () => {
    const { out, err } = capture();
    const read = vi.fn(async () => '');
    expect(await cmdFleetLoginHealth(['--write', '--json'], read)).toBe(2);
    expectUsageEnvelope(out, 'login-health', 'Usage: ashlr fleet login-health');
    expect(err.join('')).toContain('Usage: ashlr fleet login-health');
    out.length = 0;
    expect(await cmdFleetLoginHealth(['--json', '--json'], read)).toBe(2);
    expectUsageEnvelope(out, 'login-health');
    expect(read).not.toHaveBeenCalled();
    out.length = 0; err.length = 0;
    expect(await cmdFleetLoginHealth(['--write'], read)).toBe(2);
    expect(out).toHaveLength(0);
    expect(err.join('')).toContain('Usage: ashlr fleet login-health');
    expect(read).not.toHaveBeenCalled();
  });

  it('machine', async () => {
    const { out, err } = capture();
    expect(await cmdFleetMachine(['--bogus', '--json'])).toBe(2);
    expectUsageEnvelope(out, 'machine', 'Usage: phm fleet machine');
    expect(err.join('')).toContain('Usage: phm fleet machine');
    out.length = 0;
    expect(await cmdFleetMachine(['--json', '--json'])).toBe(2);
    expectUsageEnvelope(out, 'machine');
  });

  it('map, including a bad --minutes value and a duplicated flag', async () => {
    const { out, stderr } = capture();
    expect(await cmdFleetMap(['--bogus', '--json'])).toBe(2);
    expectUsageEnvelope(out, 'map', 'Usage: phm fleet map');
    expect(stderr.join('')).toContain('Usage: phm fleet map');
    out.length = 0; stderr.length = 0;
    expect(await cmdFleetMap(['--minutes', '0', '--json'])).toBe(2);
    expectUsageEnvelope(out, 'map');
    out.length = 0;
    expect(await cmdFleetMap(['--json', '--json'])).toBe(2);
    expectUsageEnvelope(out, 'map');
    out.length = 0; stderr.length = 0;
    expect(await cmdFleetMap(['--bogus'])).toBe(2);
    expect(out).toHaveLength(0);
    expect(stderr.join('')).toContain('Usage: phm fleet map');
  });

  it('map messages and fleet messages share the envelope under their own command names', async () => {
    const { out, err } = capture();
    expect(cmdFleetMapMessages(['--bogus', '--json'])).toBe(2);
    expectUsageEnvelope(out, 'map-messages', 'Usage: phm fleet map messages');
    expect(err.join('')).toContain('phm fleet map messages');
    out.length = 0; err.length = 0;
    // A well-formed flag with a bad value refuses with that value's own error.
    expect(cmdFleetMapMessages(['--since', 'soon', '--json'])).toBe(2);
    expect(JSON.parse(out[0]!)).toMatchObject({ schemaVersion: 1, command: 'map-messages', readOnly: true,
      error: { code: 'usage', message: expect.stringContaining('--since takes') } });
    expect(err.join('')).toContain('--since takes');
    out.length = 0; err.length = 0;
    expect(await cmdFleetMessages(['--bogus', '--json'])).toBe(2);
    expectUsageEnvelope(out, 'messages', 'Usage: phm fleet messages');
    expect(err.join('')).toContain('phm fleet messages');
    out.length = 0;
    expect(await cmdFleetMessages(['--bogus'])).toBe(2);
    expect(out).toHaveLength(0);
    expect(err.join('')).toContain('phm fleet messages');
  });

  it('merge-pace', async () => {
    const { out, err } = capture();
    expect(await cmdFleetMergePace(['--bogus', '--json'], vi.fn(), Date.now())).toBe(2);
    expectUsageEnvelope(out, 'merge-pace', 'Usage: ashlr fleet merge-pace');
    expect(err.join('')).toContain('invalid fleet merge-pace arguments');
    out.length = 0;
    expect(await cmdFleetMergePace(['--json', '--json'], vi.fn(), Date.now())).toBe(2);
    expectUsageEnvelope(out, 'merge-pace');
  });

  it('model-verify', async () => {
    const { out, err } = capture();
    expect(await cmdFleetModelVerify(['--bogus', '--json'], {})).toBe(2);
    expectUsageEnvelope(out, 'model-verify', 'Usage: phm fleet model-verify');
    expect(err.join('')).toContain('Usage: phm fleet model-verify');
    out.length = 0;
    expect(await cmdFleetModelVerify(['--json', '--json'], {})).toBe(2);
    expectUsageEnvelope(out, 'model-verify');
  });
});

describe('fleet queue-lint --json failures', () => {
  it('answers a usage refusal with the command envelope on out and keeps stderr prose', async () => {
    const out: string[] = [], errors: string[] = [];
    const deps = { out: (s: string) => out.push(s), error: (s: string) => errors.push(s) };
    expect(await cmdFleetQueueLint(['--bad', '--json'], deps)).toBe(2);
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0]!)).toMatchObject({ schemaVersion: 1, command: 'queue-lint', readOnly: true,
      error: { code: 'usage', message: 'Usage: ashlr fleet queue-lint [--json]', fix: expect.stringContaining('--help') } });
    expect(errors).toEqual(['Usage: ashlr fleet queue-lint [--json]']);
    out.length = 0; errors.length = 0;
    expect(await cmdFleetQueueLint(['--bad'], deps)).toBe(2);
    expect(out).toHaveLength(0);
    expect(errors).toEqual(['Usage: ashlr fleet queue-lint [--json]']);
  });

  it('answers an unreadable queue read with the envelope on out and keeps the queue.lint.error.v1 stderr payload', async () => {
    const home = await mkdtemp(join(tmpdir(), 'queue-lint-envelope-')); dirs.push(home);
    const runsDir = join(home, 'runs');
    const out: string[] = [], errors: string[] = [];
    const deps = { home, runsDir, out: (s: string) => out.push(s), error: (s: string) => errors.push(s) };
    expect(await cmdFleetQueueLint(['--json'], deps)).toBe(1);
    expect(JSON.parse(out[0]!)).toMatchObject({ schemaVersion: 1, command: 'queue-lint', readOnly: true,
      error: { code: 'error', message: 'Unable to read queue files', fix: expect.stringContaining('queue') } });
    expect(JSON.parse(errors[0]!)).toEqual({ schema: 'queue.lint.error.v1', error: 'Unable to read queue files' });
    out.length = 0; errors.length = 0;
    expect(await cmdFleetQueueLint([], deps)).toBe(1);
    expect(out).toHaveLength(0);
    expect(errors).toEqual(['Unable to read queue files']);
  });
});
