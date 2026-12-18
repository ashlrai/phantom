import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  USAGE_ACTIVE_INTERVAL_MS, USAGE_PING_PAYLOAD_ENV, USAGE_PING_SEND_FLAG, USAGE_PING_STATE_ENV,
  isCi, isInternal, maybeSendUsagePing, planUsagePing, telemetryDisabledByEnv,
  usagePingChildEnv, usagePingSendArgv, usagePingSendMain, type UsagePayload,
} from '../src/core/metrics/usage-ping.js';

let dir: string;
let stateFile: string;
let sent: unknown[];
const fakeFetch = (async (_url: string, init: RequestInit) => {
  sent.push(JSON.parse(String(init.body)));
  return new Response('{}', { status: 202 });
}) as unknown as typeof fetch;
const quiet = { isTTY: false, write: () => true };
const base = (env: NodeJS.ProcessEnv = {}, now = new Date('2026-11-24T07:00:00Z')) =>
  ({ env, now: () => now, fetch: fakeFetch, stateFile, stderr: quiet, platform: 'darwin', arch: 'arm64' });

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'usage-ping-')); stateFile = join(dir, 'usage-telemetry.json'); sent = []; });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('usage ping', () => {
  it('sends one install ping with only the allowlisted fields', async () => {
    const p = await maybeSendUsagePing('phantom', '3.30.72', base());
    expect(p?.event).toBe('install');
    expect(Object.keys(sent[0] as object).sort()).toEqual(['arch', 'env', 'event', 'install_id', 'internal', 'os', 'schema', 'tool', 'version']);
    expect((sent[0] as { install_id: string }).install_id).toMatch(/^[0-9a-f-]{36}$/);
    expect((sent[0] as { env: string }).env).toBe('dev');
  });

  it('sends nothing again within a week, then one active ping', async () => {
    const t0 = new Date('2026-11-24T07:00:00Z');
    await maybeSendUsagePing('phantom', '1.0.0', base({}, t0));
    expect(await maybeSendUsagePing('phantom', '1.0.0', base({}, new Date(t0.getTime() + 2 * 3600_000)))).toBeNull();
    const later = await maybeSendUsagePing('phantom', '1.0.0', base({}, new Date(t0.getTime() + USAGE_ACTIVE_INTERVAL_MS)));
    expect(later?.event).toBe('active');
    expect(sent).toHaveLength(2);
    expect((sent[0] as { install_id: string }).install_id).toBe((sent[1] as { install_id: string }).install_id);
  });

  it.each([
    [{ ASHLR_TELEMETRY: '0' }], [{ ASHLR_TELEMETRY: 'off' }], [{ DO_NOT_TRACK: '1' }], [{ VITEST: 'true' }],
  ])('honors opt-out %o', async (env) => {
    expect(telemetryDisabledByEnv(env)).toBe(true);
    expect(await maybeSendUsagePing('phantom', '1.0.0', base(env))).toBeNull();
    expect(sent).toHaveLength(0);
  });

  it('honors "disabled": true in the state file', async () => {
    writeFileSync(stateFile, JSON.stringify({ disabled: true }));
    expect(await maybeSendUsagePing('phantom', '1.0.0', base())).toBeNull();
    expect(sent).toHaveLength(0);
  });

  it('tags CI and internal fleet machines', async () => {
    expect(isCi({ GITHUB_ACTIONS: 'true' })).toBe(true);
    expect(isCi({ CI: 'false' })).toBe(false);
    expect(isInternal({ ASHLR_INTERNAL: '1' }, {})).toBe(true);
    expect(isInternal({ GITHUB_REPOSITORY_OWNER: 'ashlrai' }, {})).toBe(true);
    expect(isInternal({}, { internal: true })).toBe(true);
    expect(isInternal({}, {})).toBe(false);
    const p = await maybeSendUsagePing('phantom', '1.0.0', base({ CI: 'true', ASHLR_INTERNAL: '1' }));
    expect(p).toMatchObject({ env: 'ci', internal: true });
  });

  it('never sends when state cannot be persisted', async () => {
    const p = await maybeSendUsagePing('phantom', '1.0.0', { ...base(), stateFile: join(dir, 'missing', '\0bad') });
    expect(p).toBeNull();
    expect(sent).toHaveLength(0);
  });

  it('prints the first-run notice once on a TTY', async () => {
    const lines: string[] = [];
    const tty = { isTTY: true, write: (s: string) => lines.push(s) };
    await maybeSendUsagePing('phantom', '1.0.0', { ...base(), stderr: tty });
    await maybeSendUsagePing('phantom', '1.0.0', { ...base({}, new Date('2026-12-30T00:00:00Z')), stderr: tty });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('ASHLR_TELEMETRY=0');
    expect(JSON.parse(readFileSync(stateFile, 'utf8')).noticeShownAt).toBeTruthy();
  });

  it('plans install, then active weekly', () => {
    const now = new Date('2026-11-24T00:00:00Z');
    expect(planUsagePing({}, now)).toBe('install');
    expect(planUsagePing({ installSentAt: now.toISOString() }, now)).toBeNull();
    expect(planUsagePing({ installSentAt: '2026-11-01T00:00:00Z' }, now)).toBe('active');
  });

  it('never rejects when the network fails, and retries at most hourly', async () => {
    const boom = (async () => { throw new Error('offline'); }) as unknown as typeof fetch;
    const t0 = new Date('2026-11-24T07:00:00Z');
    await expect(maybeSendUsagePing('phantom', '1.0.0', { ...base({}, t0), fetch: boom })).resolves.toBeNull();
    expect(await maybeSendUsagePing('phantom', '1.0.0', base({}, new Date(t0.getTime() + 60_000)))).toBeNull();
    expect(sent).toHaveLength(0);
    const retry = await maybeSendUsagePing('phantom', '1.0.0', base({}, new Date(t0.getTime() + 2 * 3600_000)));
    expect(retry?.event).toBe('install');
  });

  it('hands the send to the detached sender when no fetch seam is injected', async () => {
    const spawned: { payload: UsagePayload; stateFile: string }[] = [];
    const p = await maybeSendUsagePing('phantom', '3.30.72', {
      ...base(), fetch: undefined,
      spawnSender: (payload, file) => { spawned.push({ payload, stateFile: file }); return true; },
    });
    expect(p?.event).toBe('install');
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.stateFile).toBe(stateFile);
    expect(spawned[0]!.payload.tool).toBe('phantom');
    // The parent throttles (lastAttemptAt) but delivery bookkeeping stays with
    // the sender: installSentAt is absent until the child records it.
    const state = JSON.parse(readFileSync(stateFile, 'utf8'));
    expect(state.lastAttemptAt).toBeTruthy();
    expect(state.installId).toBe(spawned[0]!.payload.install_id);
    expect(state.installSentAt).toBeUndefined();
  });

  it('returns null when the detached sender cannot be spawned', async () => {
    const p = await maybeSendUsagePing('phantom', '1.0.0', { ...base(), fetch: undefined, spawnSender: () => false });
    expect(p).toBeNull();
  });

  it('still never sends on the spawn path when disabled or throttled', async () => {
    let calls = 0;
    const spawnSender = () => { calls += 1; return true; };
    await maybeSendUsagePing('phantom', '1.0.0', { ...base({ ASHLR_TELEMETRY: '0' }), fetch: undefined, spawnSender });
    expect(calls).toBe(0);
    await maybeSendUsagePing('phantom', '1.0.0', { ...base(), fetch: undefined, spawnSender });
    await maybeSendUsagePing('phantom', '1.0.0', { ...base({}, new Date('2026-11-24T07:30:00Z')), fetch: undefined, spawnSender });
    expect(calls).toBe(1);
  });
});

describe('usage ping sender process', () => {
  const payload: UsagePayload = {
    schema: 1, event: 'install', tool: 'phantom', version: '3.30.72',
    os: 'darwin', arch: 'arm64', env: 'dev', internal: false, install_id: 'i-1',
  };
  const sendEnv = (extra: NodeJS.ProcessEnv = {}) => ({
    [USAGE_PING_PAYLOAD_ENV]: JSON.stringify(payload),
    [USAGE_PING_STATE_ENV]: stateFile,
    ...extra,
  });
  const okFetch = (async () => new Response('{}', { status: 202 })) as unknown as typeof fetch;

  it('posts the payload and records installSentAt/lastActiveAt', async () => {
    writeFileSync(stateFile, JSON.stringify({ installId: 'i-1', lastAttemptAt: '2026-11-24T07:00:00Z' }));
    const code = await usagePingSendMain(sendEnv(), okFetch);
    expect(code).toBe(0);
    const state = JSON.parse(readFileSync(stateFile, 'utf8'));
    expect(state.installSentAt).toBeTruthy();
    expect(state.lastActiveAt).toBeTruthy();
    expect(state.installId).toBe('i-1');
    expect(state.lastAttemptAt).toBe('2026-11-24T07:00:00Z');
  });

  it('records no installSentAt for an active ping', async () => {
    writeFileSync(stateFile, JSON.stringify({ installId: 'i-1', installSentAt: '2026-11-01T00:00:00Z' }));
    const code = await usagePingSendMain(sendEnv({
      [USAGE_PING_PAYLOAD_ENV]: JSON.stringify({ ...payload, event: 'active' }),
    }), okFetch);
    expect(code).toBe(0);
    const state = JSON.parse(readFileSync(stateFile, 'utf8'));
    expect(state.installSentAt).toBe('2026-11-01T00:00:00Z');
    expect(state.lastActiveAt).toBeTruthy();
  });

  it('honors opt-outs and rejects malformed env without writing state', async () => {
    expect(await usagePingSendMain(sendEnv({ ASHLR_TELEMETRY: '0' }), okFetch)).toBe(0);
    expect(await usagePingSendMain({ [USAGE_PING_STATE_ENV]: stateFile }, okFetch)).toBe(2);
    expect(await usagePingSendMain(sendEnv({ [USAGE_PING_STATE_ENV]: 'relative/path' }), okFetch)).toBe(2);
    expect(await usagePingSendMain(sendEnv({ [USAGE_PING_PAYLOAD_ENV]: '{"schema":2}' }), okFetch)).toBe(2);
    expect(await usagePingSendMain(sendEnv({ [USAGE_PING_PAYLOAD_ENV]: '{oops' }), okFetch)).toBe(2);
    expect(existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : {}).toEqual({});
  });

  it('returns 1 on a failed send and leaves state alone (hourly retry bound)', async () => {
    const boom = (async () => { throw new Error('offline'); }) as unknown as typeof fetch;
    expect(await usagePingSendMain(sendEnv(), boom)).toBe(1);
    const res500 = (async () => new Response('{}', { status: 500 })) as unknown as typeof fetch;
    expect(await usagePingSendMain(sendEnv(), res500)).toBe(1);
  });

  it('builds the sender argv per runtime and a minimal child env', () => {
    const dist = usagePingSendArgv('file:///app/node_modules/@ashlr/phantom/dist/core/metrics/usage-ping.js');
    expect(dist.slice(1)).toEqual(['/app/node_modules/@ashlr/phantom/dist/core/metrics/usage-ping-send-process.js']);
    expect(usagePingSendArgv('file:///$bunfs/root/phantom')).toEqual([process.execPath, USAGE_PING_SEND_FLAG]);
    // tsx resolution needs a real source URL so createRequire can find tsx.
    const tsx = usagePingSendArgv(new URL('../src/core/metrics/usage-ping.ts', import.meta.url).href);
    expect(tsx[1]).toBe('--input-type=module');
    expect(tsx.join(' ')).toContain('usage-ping-send-process.ts');

    const env = usagePingChildEnv(payload, stateFile, { HOME: '/h', TOKEN_SHOULD_NOT_PASS: 'x', ASHLR_TELEMETRY: '0' });
    expect(env.HOME).toBe('/h');
    expect(env.ASHLR_TELEMETRY).toBe('0');
    expect(env['TOKEN_SHOULD_NOT_PASS']).toBeUndefined();
    expect(JSON.parse(env[USAGE_PING_PAYLOAD_ENV]!)).toEqual(payload);
    expect(env[USAGE_PING_STATE_ENV]).toBe(stateFile);
  });
});
