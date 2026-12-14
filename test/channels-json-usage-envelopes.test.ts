import { afterEach, describe, expect, it, vi } from 'vitest';

import { cmdChannels } from '../src/cli/channels.js';
import { cmdFleetChannelHealth } from '../src/cli/fleet-channel-health.js';
import { cmdFleetCommsReadiness } from '../src/cli/fleet-comms-readiness.js';
import { cmdFleetImessagePath } from '../src/cli/fleet-imessage-path.js';
import { cmdFleetImessageAcks } from '../src/cli/fleet-imessage-acks.js';

/**
 * Every read-only channels/iMessage surface still answering a --json usage
 * refusal with bare stderr prose now prints the typed envelope its success
 * payload names — {schema, readOnly, error} for schema-carrying reports,
 * {v: 1, readOnly, error} for the v:1 family, {schemaVersion, command,
 * readOnly, error:{code,message,fix}} for the fleet command reports — while
 * the usage text stays on stderr and the exit code stays 2. --json is read
 * off raw argv, so it counts even when it sits after the token that fails.
 * Writes and transport verbs keep the text refusal. channels reply-state is
 * covered by the work-item read envelope iteration and is not repeated here.
 */

function spies() {
  const out: string[] = [];
  const errors: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line?: unknown) => { out.push(String(line ?? '')); });
  vi.spyOn(console, 'error').mockImplementation((line?: unknown) => { errors.push(String(line ?? '')); });
  return { out, errors };
}

function lastJson(lines: string[]): Record<string, unknown> {
  return JSON.parse(lines.at(-1)!) as Record<string, unknown>;
}

afterEach(() => { vi.restoreAllMocks(); });

describe('channels --json usage envelopes', () => {
  it('phm channels overview refuses with the phantom.channels.v1 envelope', async () => {
    const { out, errors } = spies();
    expect(await cmdChannels(['--json', '--bogus'])).toBe(2);
    expect(lastJson(out)).toMatchObject({ schema: 'phantom.channels.v1', readOnly: true,
      error: 'unknown option: --bogus' });
    expect(errors.join('\n')).toContain('usage: phm channels');
  });

  it('phm channels status refuses with the v:1 envelope', async () => {
    const { out, errors } = spies();
    expect(await cmdChannels(['status', '--bogus', '--json'])).toBe(2);
    expect(lastJson(out)).toMatchObject({ v: 1, readOnly: true, error: 'unknown option: --bogus' });
    expect(errors.join('\n')).toContain('usage: phm channels');
  });

  it('phm channels add stays a text refusal — it is not read-only', async () => {
    const { out, errors } = spies();
    expect(await cmdChannels(['add', 'telegram', '--json', '--bogus'])).toBe(2);
    expect(out).toEqual([]);
    expect(errors.join('\n')).toContain('usage: phm channels');
  });

  it('phm channels slack status refuses with the v:1 envelope', async () => {
    const { out, errors } = spies();
    expect(await cmdChannels(['slack', 'status', '--bogus', '--json'])).toBe(2);
    expect(lastJson(out)).toMatchObject({ v: 1, readOnly: true, error: 'unknown option: --bogus' });
    expect(errors.join('\n')).toContain('usage: phm channels slack status');
  });

  it('phm channels slack map refuses positional and flag errors with the v:1 envelope', async () => {
    const { out } = spies();
    expect(await cmdChannels(['map', 'extra', '--json'])).toBe(2);
    expect(lastJson(out)).toMatchObject({ v: 1, readOnly: true, error: 'unexpected argument: extra' });
    expect(await cmdChannels(['slack', 'map', '--topic', '   ', '--json'])).toBe(2);
    expect(lastJson(out)).toMatchObject({ v: 1, readOnly: true, error: '--topic needs a bus topic label' });
  });

  it('phm channels slack probe/run keep the text refusal — they are not read-only', async () => {
    const { out, errors } = spies();
    expect(await cmdChannels(['slack', 'probe', '--bogus', '--json'])).toBe(2);
    expect(await cmdChannels(['slack', 'run', '--seconds', '0', '--json'])).toBe(2);
    expect(out).toEqual([]);
    expect(errors.join('\n')).toContain('usage: phm channels slack');
  });
});

describe('fleet channel read --json usage envelopes', () => {
  it('phm fleet channel-health refuses with the command envelope', async () => {
    const { out, errors } = spies();
    expect(await cmdFleetChannelHealth(['--json', 'extra'])).toBe(2);
    expect(lastJson(out)).toMatchObject({ schemaVersion: 1, command: 'channel-health', readOnly: true,
      error: { code: 'usage', fix: 'Run: phm fleet channel-health --help' } });
    expect(errors.join('\n')).toContain('Usage: ashlr fleet channel-health');
  });

  it('phm fleet comms-readiness refuses with the cutover schema envelope', async () => {
    const { out, errors } = spies();
    expect(await cmdFleetCommsReadiness(['--bogus', '--json'])).toBe(2);
    expect(lastJson(out)).toMatchObject({ schema: 'fleet.comms-cutover-readiness.v1', readOnly: true,
      error: 'Usage: ashlr fleet comms-readiness [--json]' });
    expect(errors.join('\n')).toContain('Usage: ashlr fleet comms-readiness');
  });

  it('phm fleet imessage-path refuses with the path schema envelope', async () => {
    const { out, errors } = spies();
    expect(await cmdFleetImessagePath(['--json', '--json'])).toBe(2);
    expect(lastJson(out)).toMatchObject({ schema: 'fleet.imessage-path.v1', readOnly: true,
      error: 'Usage: ashlr fleet imessage-path [--json]' });
    expect(errors.join('\n')).toContain('Usage: ashlr fleet imessage-path');
  });

  it('phm fleet imessage-acks refuses with the command envelope on injected channels', async () => {
    const out: string[] = [];
    const errors: string[] = [];
    const deps = { runsDir: '/nonexistent', output: (line: string) => { out.push(line); }, error: (line: string) => { errors.push(line); } };
    expect(await cmdFleetImessageAcks(['--limit', '0', '--json'], deps)).toBe(2);
    expect(JSON.parse(out.at(-1)!)).toMatchObject({ schemaVersion: 1, command: 'imessage-acks', readOnly: true,
      error: { code: 'usage', fix: 'Run: phm fleet imessage-acks --help' } });
    expect(errors.join('\n')).toContain('Usage: phm fleet imessage-acks');
  });

  it('fleet reads without --json keep stdout silent', async () => {
    const { out, errors } = spies();
    expect(await cmdFleetChannelHealth(['extra'])).toBe(2);
    expect(await cmdFleetCommsReadiness(['extra'])).toBe(2);
    expect(await cmdFleetImessagePath(['extra'])).toBe(2);
    expect(out).toEqual([]);
    expect(errors.join('\n')).toContain('Usage:');
  });
});
