import { EventEmitter } from 'node:events';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ReaderSecrets } from '../src/core/pools/types.js';
import * as grantsModule from '../src/core/pools/secret-grants.js';
import { auditPath, grantSecret, grantsPath, readGrants, revokeSecret } from '../src/core/pools/secret-grants.js';
import * as brokerModule from '../src/core/pools/secrets.js';
import {
  SecretRefusal, createSecretBroker, execWithSecrets, importSecret, listSecrets, parsePoolSecretsConfig,
  readerGrantee, scrubReaderOutput, type SecretBrokerDeps, type SecurityRunner,
} from '../src/core/pools/secrets.js';

// Not key shaped on purpose: only known-value redaction can catch it, and no secret gate trips on it.
const VALUE = ['fixture', 'value', '0123456789abcdef'].join('-');
const LANE = 'lane:openai-api';

/** An in-memory Keychain behind the /usr/bin/security argv the broker uses. Records every call. */
function fakeKeychain(initial: Record<string, string> = {}) {
  const items = new Map(Object.entries(initial));
  const calls: Array<{ args: string[]; stdin: string | null }> = [];
  const keyOf = (args: string[]): string => `${args[args.indexOf('-s') + 1]}/${args.includes('-a') ? args[args.indexOf('-a') + 1] : ''}`;
  const run: SecurityRunner = async (args, stdin) => {
    calls.push({ args, stdin });
    if (args[0] === '-i' && stdin !== null) {
      const words = stdin.trim().split(' ');
      items.set(keyOf(words), words[words.indexOf('-w') + 1]!);
      return { code: 0, stdout: '', timedOut: false };
    }
    const held = items.get(keyOf(args));
    if (held === undefined) return { code: 44, stdout: '', timedOut: false };
    return { code: 0, stdout: args.includes('-w') ? `${held}\n` : '', timedOut: false };
  };
  return { run, calls, items };
}

/** A spawn double: records argv and env, then prints whatever `prints` returns for that env. */
function fakeSpawn(prints: (env: NodeJS.ProcessEnv, argv: string[]) => string = () => '') {
  const calls: Array<{ argv: string[]; env: NodeJS.ProcessEnv; shell: unknown }> = [];
  const spawn = ((command: string, args: string[], options: { env: NodeJS.ProcessEnv; shell?: unknown }) => {
    const argv = [command, ...args];
    calls.push({ argv, env: options.env, shell: options.shell });
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true });
    setImmediate(() => {
      // Small chunks, so a printed value always straddles chunk boundaries.
      const text = prints(options.env, argv);
      for (let i = 0; i < text.length; i += 7) child.stdout.write(text.slice(i, i + 7));
      child.stdout.end();
      child.stderr.end();
      setImmediate(() => child.emit('close', 0, null));
    });
    return child;
  }) as unknown as NonNullable<SecretBrokerDeps['spawn']>;
  return { spawn, calls };
}

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'pool-secrets-')); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

const audit = (): Array<Record<string, unknown>> =>
  readFileSync(auditPath(home), 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);

describe('secret broker surface', () => {
  it('exports no function that returns a value to callers', () => {
    expect(Object.keys(brokerModule).sort()).toEqual([
      'DEFAULT_SECRET_BACKENDS', 'KEYCHAIN_SERVICE', 'SecretRefusal', 'createSecretBroker', 'execWithSecrets',
      'importSecret', 'listSecrets', 'parsePoolSecretsConfig', 'readerGrantee', 'scrubReaderOutput',
    ]);
    const broker = createSecretBroker(LANE, { home, platform: 'linux', env: {} });
    expect(Object.keys(broker).sort()).toEqual(['backendOf', 'grantee', 'grants', 'has', 'inject', 'needs', 'request', 'run']);
    expect(Object.keys(grantsModule).some(name => /value|reveal|get/i.test(name))).toBe(false);
    // A pool reader's context takes the broker as its `secrets` (types.ts ReaderSecrets).
    const forReader: ReaderSecrets = broker;
    expect(forReader.inject).toBe(broker.inject);
  });

  it('rejects a malformed grantee', () => {
    expect(() => createSecretBroker('mason', { home })).toThrow(SecretRefusal);
    expect(readerGrantee('anthropic-org', 'api')).toBe('reader:anthropic-org.api');
  });
});

describe('grants', () => {
  it('no grant means no injection, and a revoke takes effect on an already issued handle', async () => {
    const keychain = fakeKeychain({ 'phantom/OPENAI_API_KEY': VALUE });
    const { spawn, calls } = fakeSpawn();
    const broker = createSecretBroker(LANE, { home, platform: 'darwin', env: {}, security: keychain.run, spawn });
    const ref = { name: 'OPENAI_API_KEY' };

    expect(await broker.has(ref)).toBe(true);
    expect(await broker.inject(ref, 'env')).toBeNull();
    expect(await broker.needs(ref)).toBe(`grant it: phm secrets grant OPENAI_API_KEY ${LANE}`);
    // Refused before any value read: only attribute probes reached the Keychain.
    expect(keychain.calls.some(call => call.args.includes('-w'))).toBe(false);

    await grantSecret('OPENAI_API_KEY', 'lane:other', home);
    expect(await broker.inject(ref, 'env')).toBeNull();

    expect(await grantSecret('OPENAI_API_KEY', LANE, home)).toBe(true);
    expect(await grantSecret('OPENAI_API_KEY', LANE, home)).toBe(false);
    expect(await broker.grants(ref)).toEqual(['lane:openai-api', 'lane:other']);
    const handle = await broker.inject(ref, { into: 'env' });
    expect(handle).toEqual({ name: 'OPENAI_API_KEY', into: 'env', target: 'OPENAI_API_KEY' });

    expect(await revokeSecret('OPENAI_API_KEY', LANE, home)).toBe(true);
    await expect(broker.run('tool', [], { handles: [handle!] })).rejects.toThrow(`${LANE} has no grant for OPENAI_API_KEY.`);
    expect(calls).toEqual([]);
  });

  it('refuses a handle the broker did not issue', async () => {
    const keychain = fakeKeychain({ 'phantom/OPENAI_API_KEY': VALUE });
    const { spawn, calls } = fakeSpawn();
    await grantSecret('OPENAI_API_KEY', LANE, home);
    const broker = createSecretBroker(LANE, { home, platform: 'darwin', env: {}, security: keychain.run, spawn });
    await expect(broker.run('tool', [], { handles: [{ name: 'OPENAI_API_KEY', into: 'env', target: 'OPENAI_API_KEY' }] }))
      .rejects.toThrow(SecretRefusal);
    const header = await createSecretBroker(LANE, { home, platform: 'darwin', env: {}, security: keychain.run }).inject({ name: 'OPENAI_API_KEY' }, 'header', 'x-api-key');
    await expect(broker.run('tool', [], { handles: [header!] })).rejects.toThrow(SecretRefusal);
    expect(calls).toEqual([]);
  });

  it('keeps grants in a private file and validates names and grantees', async () => {
    await expect(grantSecret('lowercase', LANE, home)).rejects.toThrow(/Secret names/);
    await expect(grantSecret('OPENAI_API_KEY', 'user:mason', home)).rejects.toThrow(/A grantee/);
    await grantSecret('ANTHROPIC_ADMIN_KEY', 'reader:anthropic-org.api', home);
    await grantSecret('ANTHROPIC_ADMIN_KEY', 'connector:custom-vllm', home);
    expect(JSON.parse(readFileSync(grantsPath(home), 'utf8'))).toEqual({
      version: 1, grants: { ANTHROPIC_ADMIN_KEY: ['connector:custom-vllm', 'reader:anthropic-org.api'] },
    });
    if (process.platform !== 'win32') expect(statSync(grantsPath(home)).mode & 0o077).toBe(0);
    expect(await revokeSecret('ANTHROPIC_ADMIN_KEY', 'lane:nobody', home)).toBe(false);
  });

  it.runIf(process.platform !== 'win32')('fails closed on a grants file another account could write', async () => {
    await grantSecret('OPENAI_API_KEY', LANE, home);
    chmodSync(grantsPath(home), 0o666);
    const read = await readGrants(home);
    expect(read.grants).toEqual({});
    expect(read.problem).toMatch(/writable by another account/);
    const keychain = fakeKeychain({ 'phantom/OPENAI_API_KEY': VALUE });
    const broker = createSecretBroker(LANE, { home, platform: 'darwin', env: {}, security: keychain.run });
    expect(await broker.inject({ name: 'OPENAI_API_KEY' }, 'env')).toBeNull();
    await expect(grantSecret('OPENAI_API_KEY', 'lane:other', home)).rejects.toThrow(/writable by another account/);
  });

  it('drops malformed entries from a hand-edited grants file', async () => {
    mkdirSync(join(home, '.phantom', 'secrets'), { recursive: true, mode: 0o700 });
    writeFileSync(grantsPath(home), JSON.stringify({ grants: { OPENAI_API_KEY: [LANE, 'everyone', 7], 'bad name': [LANE], DEVIN_API_KEY: 'lane:devin' } }), { mode: 0o600 });
    expect((await readGrants(home)).grants).toEqual({ OPENAI_API_KEY: [LANE] });
  });
});

describe('injection into a child environment', () => {
  it('puts the value in the child env, never in argv, audits by name and scrubs output', async () => {
    const keychain = fakeKeychain({ 'phantom/OPENAI_API_KEY': VALUE });
    // The child prints its key on a finished line and again on a line with no newline.
    const { spawn, calls } = fakeSpawn(env => `key=${env['OPENAI_API_KEY']}\nagain ${env['OPENAI_API_KEY']} done`);
    await grantSecret('OPENAI_API_KEY', LANE, home);
    const broker = createSecretBroker(LANE, {
      home, platform: 'darwin', env: { PATH: '/usr/bin' }, security: keychain.run, spawn, now: () => Date.parse('2026-12-15T07:00:00Z'),
    });
    const handle = await broker.inject({ name: 'OPENAI_API_KEY' }, 'env');
    const result = await broker.run('codex', ['exec', '--json'], { handles: [handle!] });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.argv).toEqual(['codex', 'exec', '--json']);
    expect(calls[0]!.shell).toBe(false);
    expect(calls[0]!.env['OPENAI_API_KEY']).toBe(VALUE);
    expect(calls[0]!.env['PATH']).toBe('/usr/bin');
    // argv never carries a value: not the child's, not any /usr/bin/security call's.
    expect(JSON.stringify(calls.map(call => call.argv))).not.toContain(VALUE);
    expect(JSON.stringify(keychain.calls.map(call => call.args))).not.toContain(VALUE);

    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain(VALUE);
    expect(result.stdout).toContain('key=');
    expect(result.stdout).toContain('done');

    expect(audit()).toEqual([{ name: 'OPENAI_API_KEY', grantee: LANE, ts: '2026-12-15T07:00:00.000Z', into: 'env', backend: 'keychain' }]);
    expect(readFileSync(auditPath(home), 'utf8')).not.toContain(VALUE);
    expect(JSON.stringify(handle)).not.toContain(VALUE);
  });

  it('scrubs a real child that prints its environment, in streaming mode', async () => {
    await grantSecret('DEVIN_API_KEY', 'lane:devin', home);
    const seen: string[] = [];
    const result = await execWithSecrets('lane:devin', process.execPath,
      ['-e', 'process.stdout.write("v=" + process.env.DEVIN_API_KEY + "\\n"); process.stderr.write(process.env.DEVIN_API_KEY); process.exit(7)'],
      { onStdout: text => seen.push(text), onStderr: text => seen.push(text) },
      { home, platform: 'linux', env: { ...process.env, DEVIN_API_KEY: VALUE }, config: { backends: ['env'] } });
    expect(result).toEqual({ code: 7, injected: ['DEVIN_API_KEY'] });
    expect(seen.join('')).toContain('v=');
    expect(seen.join('')).not.toContain(VALUE);
    expect(audit()).toMatchObject([{ name: 'DEVIN_API_KEY', grantee: 'lane:devin', into: 'env', backend: 'env' }]);
  });

  it('reads an aliased Keychain item in place and can rename the target variable', async () => {
    const keychain = fakeKeychain({ 'ashlr-openai-org/': VALUE });
    const { spawn, calls } = fakeSpawn();
    await grantSecret('OPENAI_ADMIN_KEY', 'reader:openai-org.api', home);
    const broker = createSecretBroker('reader:openai-org.api', {
      home, platform: 'darwin', env: {}, security: keychain.run, spawn,
      config: parsePoolSecretsConfig({ keychain: { aliases: { OPENAI_ADMIN_KEY: 'ashlr-openai-org' } } }),
    });
    expect(await broker.backendOf({ name: 'OPENAI_ADMIN_KEY' })).toBe('keychain');
    const handle = await broker.inject({ name: 'OPENAI_ADMIN_KEY' }, 'env', 'OPENAI_API_KEY');
    await broker.run('reader', [], { handles: [handle!] });
    expect(calls[0]!.env['OPENAI_API_KEY']).toBe(VALUE);
    expect(keychain.calls.every(call => call.args.includes('ashlr-openai-org') && !call.args.includes('-a'))).toBe(true);
  });

  it('wraps with phantom exec for the Phantom Secrets backend and never holds the value', async () => {
    const { spawn, calls } = fakeSpawn((_env, argv) => (argv[1] === 'list' ? '[{"name":"ANTHROPIC_API_KEY"}]' : ''));
    await grantSecret('ANTHROPIC_API_KEY', 'lane:claude-api', home);
    const broker = createSecretBroker('lane:claude-api', {
      home, platform: 'linux', env: {}, spawn, secretsTransport: () => '/opt/bin/phantom', config: { backends: ['phantom-secrets'] },
    });
    expect(await broker.has({ name: 'ANTHROPIC_API_KEY' })).toBe(true);
    expect(await broker.has({ name: 'OPENAI_API_KEY' })).toBe(false);
    // The transport injects under the secret's own name and cannot build a header.
    expect(await broker.inject({ name: 'ANTHROPIC_API_KEY' }, 'env', 'OTHER_NAME')).toBeNull();
    expect(await broker.inject({ name: 'ANTHROPIC_API_KEY' }, 'header', 'x-api-key')).toBeNull();
    const handle = await broker.inject({ name: 'ANTHROPIC_API_KEY' }, 'env');
    await broker.run('claude', ['-p'], { handles: [handle!] });
    const launch = calls.at(-1)!;
    expect(launch.argv).toEqual(['/opt/bin/phantom', 'exec', '--', 'claude', '-p']);
    expect(launch.env['ANTHROPIC_API_KEY']).toBeUndefined();
    expect(audit()).toMatchObject([{ name: 'ANTHROPIC_API_KEY', backend: 'phantom-secrets' }]);
  });

  it('treats denied Phantom Secrets discovery as not held', async () => {
    const broker = createSecretBroker(LANE, {
      home, platform: 'linux', env: {}, config: { backends: ['phantom-secrets'] },
      secretsTransport: () => { throw new Error('discovery was denied'); },
    });
    expect(await broker.has({ name: 'OPENAI_API_KEY' })).toBe(false);
  });

  it('hands 1Password a reference for op run to resolve inside the child', async () => {
    const { spawn, calls } = fakeSpawn();
    await grantSecret('ZAI_API_KEY', 'lane:zai', home);
    const config = parsePoolSecretsConfig({ backends: ['1password'], onepassword: { refs: { ZAI_API_KEY: 'op://Fleet/zai/credential', BAD: 'https://x' } } });
    expect(config.onepassword!.refs).toEqual({ ZAI_API_KEY: 'op://Fleet/zai/credential' });
    const broker = createSecretBroker('lane:zai', { home, platform: 'linux', env: {}, spawn, config, findBinary: name => `/usr/local/bin/${name}` });
    const handle = await broker.inject({ name: 'ZAI_API_KEY' }, 'env');
    await broker.run('zai', ['run'], { handles: [handle!] });
    expect(calls[0]!.argv).toEqual(['/usr/local/bin/op', 'run', '--', 'zai', 'run']);
    expect(calls[0]!.env['ZAI_API_KEY']).toBe('op://Fleet/zai/credential');
    expect(await createSecretBroker('lane:zai', { home, platform: 'linux', env: {}, config, findBinary: () => undefined }).has({ name: 'ZAI_API_KEY' })).toBe(false);
  });

  it('follows the configured backend order and a pinned backend', async () => {
    const keychain = fakeKeychain({ 'phantom/OPENAI_API_KEY': VALUE });
    const base = { home, platform: 'darwin' as const, env: { OPENAI_API_KEY: 'from-the-environment' }, security: keychain.run };
    expect(await createSecretBroker(LANE, base).backendOf({ name: 'OPENAI_API_KEY' })).toBe('keychain');
    expect(await createSecretBroker(LANE, { ...base, config: parsePoolSecretsConfig({ backends: ['env', 'keychain', 'nonsense'] }) })
      .backendOf({ name: 'OPENAI_API_KEY' })).toBe('env');
    expect(await createSecretBroker(LANE, base).backendOf({ name: 'OPENAI_API_KEY', backend: 'env' })).toBe('env');
    // grok-vault is a provisioning bridge: its names are served from the Keychain, the vault is never called.
    expect(await createSecretBroker(LANE, base).backendOf({ name: 'OPENAI_API_KEY', backend: 'grok-vault' })).toBe('keychain');
    expect(await createSecretBroker(LANE, { ...base, env: { OPENAI_API_KEY: 'phm_placeholder' } }).backendOf({ name: 'OPENAI_API_KEY', backend: 'env' })).toBeNull();
  });

  it('refuses inside a sealed job environment', async () => {
    await grantSecret('OPENAI_API_KEY', LANE, home);
    const { spawn, calls } = fakeSpawn();
    const broker = createSecretBroker(LANE, { home, platform: 'linux', env: { OPENAI_API_KEY: VALUE, LOCUS_SESSION_ID: 's1' }, spawn, config: { backends: ['env'] } });
    const handle = await broker.inject({ name: 'OPENAI_API_KEY' }, 'env');
    await expect(broker.run('tool', [], { handles: [handle!] })).rejects.toThrow(/sealed jobs/);
    expect(calls).toEqual([]);
  });
});

describe('injection into a request header', () => {
  const setup = async (respond: (headers: Headers) => Response) => {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const fetchDouble = (async (url: URL, init: RequestInit) => {
      requests.push({ url: String(url), init });
      return respond(init.headers as Headers);
    }) as unknown as typeof fetch;
    await grantSecret('ANTHROPIC_ADMIN_KEY', 'reader:anthropic-org.api', home);
    const broker = createSecretBroker('reader:anthropic-org.api', {
      home, platform: 'linux', env: { ANTHROPIC_ADMIN_KEY: VALUE }, fetch: fetchDouble, config: { backends: ['env'] },
    });
    return { broker, requests };
  };

  it('builds the header inside the broker and scrubs what comes back', async () => {
    const { broker, requests } = await setup(headers =>
      new Response(`rejected key ${headers.get('x-api-key')}`, { status: 401, headers: { 'x-echo': String(headers.get('authorization')) } }));
    const key = await broker.inject({ name: 'ANTHROPIC_ADMIN_KEY' }, 'header', 'x-api-key');
    const bearer = await broker.inject({ name: 'ANTHROPIC_ADMIN_KEY' }, 'header', 'Authorization: Bearer');
    const response = await broker.request('https://api.anthropic.com/v1/organizations/cost_report', { headers: { accept: 'application/json' } }, [key!, bearer!]);

    const sent = requests[0]!.init.headers as Headers;
    expect(sent.get('x-api-key')).toBe(VALUE);
    expect(sent.get('authorization')).toBe(`Bearer ${VALUE}`);
    expect(sent.get('accept')).toBe('application/json');
    expect(requests[0]!.init.redirect).toBe('error');
    expect(response.status).toBe(401);
    expect(JSON.stringify(response)).not.toContain(VALUE);
    expect(response.text).toContain('rejected key');
    expect(audit().map(row => [row['name'], row['into']])).toEqual([['ANTHROPIC_ADMIN_KEY', 'header'], ['ANTHROPIC_ADMIN_KEY', 'header']]);
    expect(readFileSync(auditPath(home), 'utf8')).not.toContain(VALUE);
  });

  it('sends secrets over https only, never overrides a caller header, and hides transport errors', async () => {
    const { broker, requests } = await setup(() => { throw new Error(`socket closed while sending ${VALUE}`); });
    const key = await broker.inject({ name: 'ANTHROPIC_ADMIN_KEY' }, 'header', 'x-api-key');
    await expect(broker.request('http://example.com/usage', {}, [key!])).rejects.toThrow('Secrets are sent over https only.');
    await expect(broker.request('https://example.com/usage', { headers: { 'X-Api-Key': 'mine' } }, [key!])).rejects.toThrow(/set by the broker/);
    expect(requests).toEqual([]);
    const failure = await broker.request('https://example.com/usage', {}, [key!]).catch((error: Error) => error);
    expect((failure as Error).message).toBe('The request failed.');
    expect(await broker.inject({ name: 'ANTHROPIC_ADMIN_KEY' }, 'header', 'bad header name')).toBeNull();
    expect(await broker.inject({ name: 'ANTHROPIC_ADMIN_KEY' }, 'header')).toBeNull();
  });
});

describe('phm secrets import', () => {
  it('sends the value to the Keychain on stdin, never in argv', async () => {
    const keychain = fakeKeychain();
    const done = await importSecret('OPENAI_API_KEY', { from: 'env' }, { home, platform: 'darwin', env: { OPENAI_API_KEY: `${VALUE}\n` }, security: keychain.run });
    expect(done).toEqual({ name: 'OPENAI_API_KEY', backend: 'keychain' });
    expect(JSON.stringify(done)).not.toContain(VALUE);
    expect(JSON.stringify(keychain.calls.map(call => call.args))).not.toContain(VALUE);
    const write = keychain.calls.find(call => call.stdin !== null)!;
    expect(write.args).toEqual(['-i']);
    expect(write.stdin).toBe(`add-generic-password -U -s phantom -a OPENAI_API_KEY -l phantom-OPENAI_API_KEY -T /usr/bin/security -w ${VALUE}\n`);
    expect(keychain.items.get('phantom/OPENAI_API_KEY')).toBe(VALUE);

    // Provisioned once, then served like any Keychain secret.
    await grantSecret('OPENAI_API_KEY', LANE, home);
    const broker = createSecretBroker(LANE, { home, platform: 'darwin', env: {}, security: keychain.run });
    expect(await broker.inject({ name: 'OPENAI_API_KEY', backend: 'grok-vault' }, 'env')).not.toBeNull();
  });

  it('stores under --as, and takes a piped value', async () => {
    const keychain = fakeKeychain();
    await importSecret('GROK_EXPORT', { from: 'env', as: 'DEVIN_API_KEY' }, { home, platform: 'darwin', env: { GROK_EXPORT: VALUE }, security: keychain.run });
    await importSecret('ZAI_API_KEY', { from: 'stdin', stdin: `${VALUE}\n` }, { home, platform: 'darwin', env: {}, security: keychain.run });
    expect([...keychain.items.keys()].sort()).toEqual(['phantom/DEVIN_API_KEY', 'phantom/ZAI_API_KEY']);
  });

  it('refuses values it cannot pass safely, with messages that never quote them', async () => {
    const keychain = fakeKeychain();
    const deps = (value: string | undefined, platform: NodeJS.Platform = 'darwin'): SecretBrokerDeps =>
      ({ home, platform, env: value === undefined ? {} : { OPENAI_API_KEY: value }, security: keychain.run });
    const refused = async (value: string | undefined, platform?: NodeJS.Platform): Promise<string> =>
      (await importSecret('OPENAI_API_KEY', { from: 'env' }, deps(value, platform)).catch((error: Error) => error) as Error).message;

    const injected = `${VALUE} -A; delete-generic-password`;
    for (const message of [await refused(injected), await refused(`${VALUE}"quoted`), await refused('short')]) {
      expect(message).toMatch(/does not pass to the Keychain/);
      expect(message).not.toContain(VALUE);
    }
    expect(await refused(undefined)).toBe('OPENAI_API_KEY is not set in this environment.');
    expect(await refused('phm_placeholder_token')).toMatch(/placeholder/);
    expect(await refused(VALUE, 'linux')).toMatch(/macOS Keychain/);
    await expect(importSecret('OPENAI_API_KEY', { from: 'env' }, {
      ...deps(VALUE), config: parsePoolSecretsConfig({ keychain: { aliases: { OPENAI_API_KEY: { service: 'ashlr-openai-org' } } } }),
    })).rejects.toThrow(/aliased to an existing Keychain item/);
    expect(keychain.calls.filter(call => call.stdin !== null)).toEqual([]);
  });

  it('reports a Keychain that did not keep the item', async () => {
    const security: SecurityRunner = async args => ({ code: args[0] === '-i' ? 0 : 44, stdout: '', timedOut: false });
    await expect(importSecret('OPENAI_API_KEY', { from: 'env' }, { home, platform: 'darwin', env: { OPENAI_API_KEY: VALUE }, security }))
      .rejects.toThrow('The Keychain did not keep OPENAI_API_KEY.');
  });
});

describe('phm secrets list and exec', () => {
  it('lists names, backends, grantees and last use, never a value', async () => {
    const keychain = fakeKeychain({ 'phantom/OPENAI_API_KEY': VALUE });
    const { spawn } = fakeSpawn();
    const deps: SecretBrokerDeps = { home, platform: 'darwin', env: {}, security: keychain.run, spawn, now: () => Date.parse('2026-12-15T08:30:00Z') };
    await grantSecret('OPENAI_API_KEY', LANE, home);
    await grantSecret('DEVIN_API_KEY', 'lane:devin', home);
    await execWithSecrets(LANE, 'codex', [], { onStdout: () => {}, onStderr: () => {} }, deps);
    const listing = await listSecrets(deps);
    expect(listing).toEqual({
      schema: 'secrets.list.v1',
      backends: ['keychain', 'phantom-secrets', '1password', 'env', 'grok-vault'],
      secrets: [
        { name: 'DEVIN_API_KEY', backend: null, grantees: ['lane:devin'], lastUsed: null },
        { name: 'OPENAI_API_KEY', backend: 'keychain', grantees: [LANE], lastUsed: '2026-12-15T08:30:00.000Z' },
      ],
    });
    expect(JSON.stringify(listing)).not.toContain(VALUE);
    expect(keychain.calls.filter(call => call.args.includes('-w'))).toHaveLength(1); // the exec, not the listing
  });

  it('exec refuses before launching when nothing is granted or a granted secret is missing', async () => {
    const { spawn, calls } = fakeSpawn();
    const deps: SecretBrokerDeps = { home, platform: 'linux', env: {}, spawn, config: { backends: ['env'] } };
    const sinks = { onStdout: () => {}, onStderr: () => {} };
    await expect(execWithSecrets(LANE, 'codex', [], sinks, deps)).rejects.toThrow(`No secrets are granted to ${LANE}.`);
    await grantSecret('OPENAI_API_KEY', LANE, home);
    await expect(execWithSecrets(LANE, 'codex', [], sinks, deps))
      .rejects.toThrow('OPENAI_API_KEY cannot be injected: store it: phm secrets import --from env OPENAI_API_KEY.');
    await expect(execWithSecrets(LANE, 'codex', [], { ...sinks, only: ['DEVIN_API_KEY'] }, deps)).rejects.toThrow(`${LANE} has no grant for DEVIN_API_KEY.`);
    expect(calls).toEqual([]);
  });

  it('exec --only narrows the injected set', async () => {
    const { spawn, calls } = fakeSpawn();
    await grantSecret('OPENAI_API_KEY', LANE, home);
    await grantSecret('OPENAI_ADMIN_KEY', LANE, home);
    const result = await execWithSecrets(LANE, 'codex', [], { only: ['OPENAI_API_KEY'], onStdout: () => {}, onStderr: () => {} },
      { home, platform: 'linux', env: { OPENAI_API_KEY: VALUE, OPENAI_ADMIN_KEY: `${VALUE}-admin` }, spawn, config: { backends: ['env'] } });
    expect(result.injected).toEqual(['OPENAI_API_KEY']);
    expect(audit().map(row => row['name'])).toEqual(['OPENAI_API_KEY']);
    expect(calls).toHaveLength(1);
  });
});

describe('reader output', () => {
  it('runs the secret scrubber over every string a reader returns', () => {
    const shaped = `sk-${'a1b2c3d4'.repeat(4)}`;
    expect(scrubReaderOutput(`token ${shaped}`)).not.toContain(shaped);
    const needs = scrubReaderOutput({ state: 'needs_secret' as const, needs: `provider said ${shaped}` });
    expect(needs.state).toBe('needs_secret');
    expect(needs.needs).not.toContain(shaped);
    const [reading] = scrubReaderOutput([{
      poolId: 'openai-org', windowId: 'month', used: 12, limit: 100, unit: 'usd' as const, resetAt: null,
      observedAt: '2026-12-15T07:00:00Z', reader: 'api' as const, node: 'local', confidence: 'verified' as const, reason: `bad key ${shaped}`,
    }]);
    expect(reading!.used).toBe(12);
    expect(reading!.reason).not.toContain(shaped);
  });
});
