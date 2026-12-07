/**
 * The cross-tool smoke harness (scripts/companion-workflow-smoke.mjs) must
 * classify real seams correctly. Fake stdio MCP servers stand in for the
 * companion binaries. RQ-INT-3 additionally calls the reviewed real Lexicon
 * package through Phantom's CLI gateway (public npm access on a cold run).
 */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { COMPANION_RELEASES } from '../src/core/companion-inventory.js';

// @ts-expect-error -- plain ESM script without type declarations
import * as smoke from '../scripts/companion-workflow-smoke.mjs';

const dir = mkdtempSync(join(tmpdir(), 'phm-smoke-test-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// RQ-INT-3: exercise the released producer, not a lookalike server. This lives
// in the existing real-I/O lane and needs no credentials or optional CI flag.
// A cold run requires the public npm registry; installation is isolated and
// lifecycle scripts are disabled. The gateway itself starts an offline file.
describe('Phantom CLI → reviewed Lexicon MCP', () => {
  it('discovers and calls normalization through the gateway and forwards validation errors', async () => {
    const home = join(dir, 'lexicon-roundtrip');
    mkdirSync(home, { recursive: true });
    const env = smoke.smokeEnv(home) as Record<string, string>;
    const prefix = join(home, 'producer');
    const release = COMPANION_RELEASES.find(item => item.id === 'lexicon')!;
    await promisify(execFile)(process.platform === 'win32' ? 'npm.cmd' : 'npm', [
      'install', '--prefix', prefix, '--ignore-scripts', '--no-audit', '--no-fund',
      '--registry=https://registry.npmjs.org', `@ashlr/lexicon@${release.version}`,
    ], { cwd: home, env, timeout: 90_000, maxBuffer: 1024 * 1024 });
    const server = join(prefix, 'node_modules', '@ashlr', 'lexicon', 'dist', 'mcp', 'server.js');
    const vocabulary = join(home, 'lexicon.yaml');
    writeFileSync(vocabulary, 'version: 1\nterms:\n  - canonical: QueueWidget\n    aliases: [queue widgit]\n');
    writeFileSync(join(home, '.mcp.json'), JSON.stringify({ mcpServers: {
      lexicon: { command: process.execPath, args: [server], env: {
        LEXICON_PATH: vocabulary, LEXICON_CWD: home,
      } },
    } }));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', import.meta.resolve('tsx'), join(process.cwd(), 'src', 'cli', 'index.ts'), 'mcp'],
      cwd: home, env, stderr: 'pipe',
    });
    let diagnostics = '';
    transport.stderr?.on('data', chunk => { diagnostics += String(chunk); });
    const client = new Client({ name: 'phantom-lexicon-integration', version: '1.0.0' });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      expect(tools.find(tool => tool.name === 'lexicon__normalize_transcript')?.inputSchema)
        .toMatchObject({ type: 'object', required: ['text'] });
      const result = await client.callTool({ name: 'lexicon__normalize_transcript', arguments: {
        text: 'Build the queue widgit today.',
      } });
      expect(result.isError).not.toBe(true);
      const content = result.content as { type: string; text: string }[];
      expect(content[0]?.type).toBe('text');
      expect(JSON.parse(content[0]!.text)).toMatchObject({
        output: 'Build the QueueWidget today.', changed: true,
        replacements: [expect.objectContaining({ canonical: 'QueueWidget' })],
      });
      const dryRun = await client.callTool({ name: 'lexicon__normalize_transcript', arguments: {
        text: 'Build the queue widgit today.', dryRun: true,
      } });
      expect(JSON.parse((dryRun.content as { text: string }[])[0]!.text)).toMatchObject({
        output: 'Build the queue widgit today.', changed: false,
      });
      const invalid = await client.callTool({ name: 'lexicon__normalize_transcript', arguments: { text: 42 } });
      expect(invalid.isError).toBe(true);
      expect(diagnostics).not.toContain('queue widgit');
      expect(diagnostics).not.toContain('QueueWidget');
    } finally {
      await client.close();
      await transport.close();
    }
  }, 120_000);
});

function fakeServer(name: string, { tools, answer, noise = false }: { tools: string[]; answer?: string; noise?: boolean }): string {
  const path = join(dir, `${name}.mjs`);
  writeFileSync(path, `
import { createInterface } from 'node:readline';
${noise ? "process.stdout.write('starting server...\\n');" : ''}
createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  const result = msg.method === 'initialize'
    ? { protocolVersion: ${answer ? JSON.stringify(answer) : 'msg.params.protocolVersion'}, capabilities: { tools: {} }, serverInfo: { name: ${JSON.stringify(name)}, version: '1.0.0' } }
    : { tools: ${JSON.stringify(tools)}.map(name => ({ name, inputSchema: { type: 'object' } })) };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
});
`);
  return path;
}

const lexicon = smoke.MCP_SERVERS.find((server: { id: string }) => server.id === 'lexicon');

async function handshake(path: string, protocolVersion = '2025-06-18') {
  const env = smoke.smokeEnv(dir);
  const result = await smoke.mcpHandshake(path, { env, cwd: dir, protocolVersion, timeoutMs: 10_000 });
  return smoke.evaluateHandshake(lexicon, protocolVersion, result);
}

describe('companion workflow smoke', () => {
  it('initializes the Stack project vault before Phantom runs its credential-wrapped status', async () => {
    const root = mkdtempSync(join(dir, 'stack-transport-'));
    const secrets = join(root, 'phantom.mjs');
    const stack = join(root, 'stack.mjs');
    const phm = join(root, 'phm.mjs');
    writeFileSync(secrets, `
import { writeFileSync } from 'node:fs';
if (process.argv[2] === 'init' && process.env.PHANTOM_VAULT_PASSPHRASE) writeFileSync('.phantom.toml', 'fixture');
else process.exitCode = 1;
`);
    writeFileSync(stack, `console.log(JSON.stringify({ services: [{ name: 'openai' }, { name: 'supabase' }] }));`);
    writeFileSync(phm, `
import { existsSync } from 'node:fs';
if (process.argv[2] === 'companions') console.log(JSON.stringify({ companions: [] }));
else if (process.argv[2] === 'stack' && existsSync('.phantom.toml') && process.env.PHANTOM_VAULT_PASSPHRASE)
  console.log(JSON.stringify({ services: ['openai', 'supabase'] }));
else process.exitCode = 1;
`);
    const report = await smoke.runSmoke({ phm, stackBin: stack, secretsBin: secrets });
    expect(report.checks.find((check: { id: string }) => check.id === 'stack:status-json')).toMatchObject({ status: 'pass' });
    expect(report.checks.find((check: { id: string }) => check.id === 'phm:stack-status')).toMatchObject({ status: 'pass' });
  });

  it('isolates real ecosystem discovery from competing PATH launchers', async () => {
    const root = mkdtempSync(join(dir, 'ecosystem-path-'));
    const home = join(root, 'home');
    const wrappers = join(root, 'npm-bin');
    mkdirSync(home);
    mkdirSync(wrappers);
    const native: Record<string, string> = {};
    for (const probe of ['locus-mcp', 'mdopener-mcp']) {
      const file = join(root, probe);
      // Discovery reads headers only. Gateway protocol behavior is covered by
      // the fake server below, so these inert native fixtures are never run.
      writeFileSync(file, Buffer.from('cffaedfe00000000', 'hex'));
      chmodSync(file, 0o700);
      native[probe] = file;
      const wrapper = join(wrappers, probe);
      writeFileSync(wrapper, '#!/usr/bin/env node\nthrow new Error("must not execute wrapper");\n');
      chmodSync(wrapper, 0o700);
    }
    const env = smoke.smokeEnv(home, [wrappers]);
    const server = fakeServer('isolated-gateway', { tools: ['locus__locus_whoami', 'ashlr-md__open_file'] });
    const phm = join(root, 'phm.mjs');
    writeFileSync(phm, `
import { execFileSync } from 'node:child_process';
if (process.argv.includes('ecosystem')) {
  const output = execFileSync(${JSON.stringify(process.execPath)}, [
    '--import', ${JSON.stringify(import.meta.resolve('tsx'))},
    ${JSON.stringify(join(process.cwd(), 'src/cli/index.ts'))}, ...process.argv.slice(2)
  ], { env: process.env });
  if (!JSON.parse(output).added.includes('ashlr-md')) throw new Error('source CLI must discover MD');
  process.stdout.write(output);
} else await import(${JSON.stringify(server)});
`);
    const checks = await smoke.phantomGateway({
      phm, locusMcp: native['locus-mcp'], mdopenerMcp: native['mdopener-mcp'],
    }, env, { root, home });
    expect(checks).toHaveLength(3);
    expect(checks.every((check: [string, { status: string }]) => check[1].status === 'pass')).toBe(true);
    const settings = JSON.parse(readFileSync(join(env.ASHLR_HOME, 'settings.json'), 'utf8'));
    expect(settings.mcpServers.locus.command).toBe(realpathSync(native['locus-mcp']!));
    expect(settings.mcpServers['ashlr-md'].command).toBe(realpathSync(native['mdopener-mcp']!));
  });

  it('routes MD through a published CLI that discovers only Locus', async () => {
    const root = mkdtempSync(join(dir, 'published-md-'));
    const home = join(root, 'home');
    mkdirSync(home);
    const env = smoke.smokeEnv(home);
    const server = fakeServer('published-md', { tools: ['locus__locus_whoami', 'ashlr-md__open_file'] });
    const phm = join(root, 'phm.mjs');
    writeFileSync(phm, `
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
if (process.argv.includes('ecosystem')) {
  mkdirSync(process.env.ASHLR_HOME, { recursive: true });
  writeFileSync(join(process.env.ASHLR_HOME, 'settings.json'), JSON.stringify({ mcpServers: { locus: { command: 'locus-mcp' } } }));
} else await import(${JSON.stringify(server)});
`);
    const checks = await smoke.phantomGateway({ phm, locusMcp: server, mdopenerMcp: server }, env, { root, home });
    expect(checks).toHaveLength(3);
    expect(checks.every((check: [string, { status: string }]) => check[1].status === 'pass')).toBe(true);
    const settings = JSON.parse(readFileSync(join(env.ASHLR_HOME, 'settings.json'), 'utf8'));
    expect(settings.mcpServers['ashlr-md']).toEqual({ command: server, args: [] });
  });

  it.each(['legacy', 'json', 'missing', 'invalid', 'failed', 'unregistered'])(
    'verifies persisted ecosystem registration with %s CLI output', async mode => {
      const root = mkdtempSync(join(dir, 'ecosystem-'));
      const home = join(root, 'home');
      mkdirSync(home);
      const env = smoke.smokeEnv(home);
      const phm = join(root, 'phm.mjs');
      const server = fakeServer(`gateway-${mode}`, { tools: ['locus__locus_whoami'] });
      writeFileSync(phm, `
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
if (process.argv.includes('ecosystem')) {
  mkdirSync(process.env.ASHLR_HOME, { recursive: true });
  const mode = ${JSON.stringify(mode)};
  const settings = { mcpServers: mode === 'unregistered' ? {} : { locus: { command: 'locus-mcp' } } };
  if (mode !== 'missing') writeFileSync(join(process.env.ASHLR_HOME, 'settings.json'), mode === 'invalid' ? '{' : JSON.stringify(settings));
  console.log(mode === 'json' ? JSON.stringify({ added: ['locus'] }) : 'Registered 1 server(s)');
  if (mode === 'failed') process.exitCode = 1;
} else await import(${JSON.stringify(server)});
`);
      const checks = await smoke.phantomGateway({ phm, locusMcp: server }, env, { root, home });
      expect(checks[0]).toMatchObject(['phm:mcp-ecosystem', { status: ['legacy', 'json'].includes(mode) ? 'pass' : 'fail' }]);
      if (['legacy', 'json'].includes(mode)) {
        expect(checks).toHaveLength(3);
        expect(checks.every((check: [string, { status: string }]) => check[1].status === 'pass')).toBe(true);
      } else expect(checks).toHaveLength(1);
    },
  );

  it('passes a server that echoes the client protocol and lists the required tools', async () => {
    const path = fakeServer('good', { tools: ['normalize_transcript', 'serve_status', 'extra'] });
    await expect(handshake(path)).resolves.toMatchObject({ status: 'pass' });
  });

  it('warns, without failing, when a server answers an older accepted protocol', async () => {
    const path = fakeServer('older', { tools: ['normalize_transcript', 'serve_status'], answer: '2024-11-05' });
    await expect(handshake(path)).resolves.toMatchObject({ status: 'warn' });
  });

  it('fails a server that writes non-protocol text to stdout', async () => {
    const path = fakeServer('noisy', { tools: ['normalize_transcript', 'serve_status'], noise: true });
    const check = await handshake(path);
    expect(check.status).toBe('fail');
    expect(check.detail).toContain('non-JSON');
  });

  it('fails a server missing a tool agents rely on, or answering an unknown protocol', async () => {
    const missing = await handshake(fakeServer('missing', { tools: ['normalize_transcript'] }));
    expect(missing).toMatchObject({ status: 'fail' });
    expect(missing.detail).toContain('serve_status');
    const unknown = await handshake(fakeServer('future', { tools: ['normalize_transcript', 'serve_status'], answer: '2099-01-01' }));
    expect(unknown).toMatchObject({ status: 'fail' });
  });

  it('reports a server that exits during the handshake instead of hanging', async () => {
    const path = join(dir, 'crash.mjs');
    writeFileSync(path, "process.stderr.write('boom'); process.exit(3);\n");
    await expect(smoke.mcpHandshake(path, { env: smoke.smokeEnv(dir), cwd: dir, protocolVersion: '2025-06-18', timeoutMs: 10_000 }))
      .rejects.toThrow(/exited 3|boom/u);
  });

  it('records a server that exits before reading stdin as a failure, not an EPIPE crash', async () => {
    const path = join(dir, 'gone.mjs');
    writeFileSync(path, 'process.exit(0);\n');
    await expect(smoke.mcpHandshake(path, { env: smoke.smokeEnv(dir), cwd: dir, protocolVersion: '2025-06-18', timeoutMs: 10_000 }))
      .rejects.toThrow(/exited|EPIPE|stdin/u);
    // A large input written to a process that never reads it must not crash the smoke.
    const result = await smoke.run(path, [], { env: smoke.smokeEnv(dir), cwd: dir, input: 'x'.repeat(8 * 1024 * 1024), timeoutMs: 10_000 });
    expect(result).toMatchObject({ code: 0, timedOut: false });
  });

  it.skipIf(process.platform === 'win32')('bounds a timeout even when a grandchild holds stdout open', async () => {
    const result = await smoke.run('/bin/sh', ['-c', 'sleep 8 & wait'], { env: smoke.smokeEnv(dir), cwd: dir, timeoutMs: 500 });
    expect(result.timedOut).toBe(true);
    expect(result.ms).toBeLessThan(4_000);
  });

  it.skipIf(process.platform === 'win32')('returns once the child exits even if a background grandchild keeps stdout', async () => {
    const result = await smoke.run('/bin/sh', ['-c', 'sleep 8 & echo done'], { env: smoke.smokeEnv(dir), cwd: dir, timeoutMs: 20_000 });
    expect(result).toMatchObject({ code: 0, timedOut: false });
    expect(result.stdout).toContain('done');
    expect(result.ms).toBeLessThan(4_000);
  });

  it('treats a newer companion release as drift, not a broken seam', () => {
    const reviewedRelease = { version: '0.5.4', sourceCommit: 'x', url: 'u', contract: 'c' };
    expect(smoke.evaluateCompanion({ status: 'known-interface', version: '0.5.4', reviewedRelease, guidance: '' }).status).toBe('pass');
    expect(smoke.evaluateCompanion({ status: 'unsupported-version', version: '0.5.5', reviewedRelease, guidance: '' }).status).toBe('warn');
    expect(smoke.evaluateCompanion({ status: 'wrong-product', version: null, reviewedRelease, guidance: 'g' }).status).toBe('fail');
  });

  it('runs Node entrypoints under this Node and parses explicit binary flags only', () => {
    expect(smoke.commandFor('/x/server.mjs', ['a'])).toEqual([process.execPath, ['/x/server.mjs', 'a']]);
    expect(smoke.commandFor('/x/locus', [])).toEqual(['/x/locus', []]);
    expect(smoke.parseArgs(['--json', '--locus-bin', '/x/locus'])).toMatchObject({ json: true, locusBin: '/x/locus' });
    expect(() => smoke.parseArgs(['--nope'])).toThrow('Unknown argument');
    expect(() => smoke.parseArgs(['--stack-bin'])).toThrow('requires a path');
  });

  it('never inherits credentials or the real home into companion processes', () => {
    const env = smoke.smokeEnv(dir);
    expect(env.HOME).toBe(dir);
    expect(env.LOCUS_HOME).toBe(join(dir, '.locus'));
    for (const key of ['OPENAI_API_KEY', 'GITHUB_TOKEN', 'LOCUS_CONTROL_CAPABILITY', 'PHANTOM_VAULT_PASSPHRASE']) {
      expect(env[key]).toBeUndefined();
    }
  });

  it('resolves published binaries from an npm prefix, keeps explicit flags, and names every gap', () => {
    const prefix = join(dir, 'prefix');
    const pkg = (name: string, version: string, files: string[] = []) => {
      const root = join(prefix, 'node_modules', ...name.split('/'));
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, 'package.json'), JSON.stringify({ name, version }));
      for (const file of files) { mkdirSync(join(root, file, '..'), { recursive: true }); writeFileSync(join(root, file), ''); }
    };
    const bin = join(prefix, 'node_modules', '.bin');
    mkdirSync(bin, { recursive: true });
    const exe = (name: string) => process.platform === 'win32' ? `${name}.cmd` : name;
    for (const name of ['phm', 'phantom', 'lexicon', 'lexicon-mcp', 'stack']) writeFileSync(join(bin, exe(name)), '');
    pkg('@ashlr/phantom', '3.0.0');
    pkg('phantom-secrets', '0.7.9');
    pkg('@ashlr/lexicon', '0.5.4', ['plugin/hook.mjs']);
    pkg('@ashlr/stack', '0.1.1');
    const resolved = smoke.resolvePublished(prefix, { stackBin: '/explicit/stack' });
    expect(resolved.options).toMatchObject({ phm: join(bin, exe('phm')), secretsBin: join(bin, exe('phantom')),
      lexiconBin: join(bin, exe('lexicon')), lexiconMcp: join(bin, exe('lexicon-mcp')),
      lexiconHook: join(prefix, 'node_modules', '@ashlr', 'lexicon', 'plugin', 'hook.mjs') });
    expect(resolved.options.stackBin).toBeUndefined();
    expect(resolved.skipReasons.stackBin).toBeUndefined();
    expect(resolved.skipReasons.locusBin).toBe('locus-cli is not installed');
    expect(resolved.skipReasons.stackMcp).toBe('ashlr-stack-mcp is not installed');
    expect(resolved.skipReasons.mdopen).toBe('Ashlr MD release was not installed');
    expect(resolved.packages).toContainEqual({ name: 'ashlrai/ashlr-md (GitHub release)', version: null });
    expect(resolved.packages).toContainEqual({ name: '@ashlr/stack', version: '0.1.1' });
    expect(resolved.packages).toContainEqual({ name: 'locus-cli', version: null });
    expect(smoke.parseArgs(['--prefix', prefix])).toMatchObject({ published: true, prefix });
  });

  it('resolves Ashlr MD from its unpacked GitHub release, or names why it could not', () => {
    const prefix = join(dir, 'md-prefix');
    const lib = join(prefix, 'ashlr-md', 'root', 'usr', 'lib', 'Ashlr MD');
    mkdirSync(lib, { recursive: true });
    writeFileSync(join(lib, 'mdopen'), '');
    const found = smoke.resolvePublished(prefix, { mdRelease: { version: '0.4.0' } });
    expect(found.options.mdopen).toBe(join(lib, 'mdopen'));
    expect(found.skipReasons.mdopenerMcp).toBe('Ashlr MD 0.4.0 release ships no mdopener-mcp');
    expect(found.packages).toContainEqual({ name: 'ashlrai/ashlr-md (GitHub release)', version: '0.4.0' });
    const failed = smoke.resolvePublished(prefix, { mdRelease: { reason: 'curl exit 6' } });
    expect(failed.options.mdopen).toBeUndefined();
    expect(failed.skipReasons.mdopen).toBe('curl exit 6');
  });

  it('carries published skip reasons and package versions into the report', async () => {
    const report = await smoke.runSmoke({ skipReasons: { mdopen: 'Ashlr MD has no npm package' }, packages: [{ name: 'x', version: '1' }] });
    expect(report.checks.find((check: { id: string }) => check.id === 'md:mdopen')).toMatchObject({ status: 'skip', detail: 'Ashlr MD has no npm package' });
    expect(report.published.packages).toEqual([{ name: 'x', version: '1' }]);
  });

  it('drives the Ashlr.AI Plugin router the way its manifest does and checks an ashlr__grep match', async () => {
    const plugin = join(dir, 'plugin');
    mkdirSync(join(plugin, 'scripts'), { recursive: true });
    // Stands in for scripts/bootstrap.mjs: answers with the files under CLAUDE_PROJECT_DIR that hold the pattern.
    writeFileSync(join(plugin, 'scripts', 'bootstrap.mjs'), `
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
if (process.argv[2] !== 'servers/_router.ts' || process.env.ASHLR_NO_AUTO_INSTALL !== '1') process.exit(4);
createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  let result;
  if (msg.method === 'initialize') result = { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'ashlr-router', version: 'dev' } };
  else if (msg.method === 'tools/list') result = { tools: ['ashlr__grep', 'ashlr__read', 'ashlr__tree'].map(name => ({ name, inputSchema: { type: 'object' } })) };
  else {
    const { pattern, cwd } = msg.params.arguments;
    const hits = cwd === process.env.CLAUDE_PROJECT_DIR ? readdirSync(cwd).filter(file => readFileSync(join(cwd, file), 'utf8').includes(pattern)) : [];
    result = { content: [{ type: 'text', text: hits.map(file => file + ': ' + pattern).join('\\n') || 'no matches for ' + pattern }] };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
});
`);
    const report = await smoke.runSmoke({ pluginDir: plugin });
    const byId = Object.fromEntries(report.checks.map((check: { id: string; status: string }) => [check.id, check.status]));
    expect(byId).toMatchObject({ 'plugin:mcp:2025-06-18': 'pass', 'plugin:mcp:2025-03-26': 'pass', 'plugin:grep': 'pass' });
    expect(smoke.parseArgs(['--plugin-dir', plugin]).pluginDir).toBe(plugin);
    const missing = await smoke.runSmoke({ pluginDir: dir });
    expect(missing.checks.find((check: { id: string }) => check.id === 'plugin:mcp')).toMatchObject({ status: 'fail' });
  });

  it('fails an ashlr__grep result that only echoes the pattern or reports an error', () => {
    const text = (value: string, isError = false) => ({ result: { content: [{ type: 'text', text: value }], ...(isError ? { isError } : {}) } });
    expect(smoke.evaluatePluginGrep(text('no matches for phm_plugin_smoke_needle'))).toMatchObject({ status: 'fail' });
    expect(smoke.evaluatePluginGrep(text('smoke.py: phm_plugin_smoke_needle', true))).toMatchObject({ status: 'fail' });
    expect(smoke.evaluatePluginGrep({ error: { code: -32602 } })).toMatchObject({ status: 'fail' });
    expect(smoke.evaluatePluginGrep(text('{"path":"smoke.py","line":"phm_plugin_smoke_needle = 1"}'))).toMatchObject({ status: 'pass' });
  });

  it('resolves the published ashlr-plugin package as the plugin directory', () => {
    const prefix = join(dir, 'plugin-prefix');
    const root = join(prefix, 'node_modules', 'ashlr-plugin');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'ashlr-plugin', version: '1.36.4' }));
    const resolved = smoke.resolvePublished(prefix);
    expect(resolved.options.pluginDir).toBe(join(root, '.'));
    expect(resolved.packages).toContainEqual({ name: 'ashlr-plugin', version: '1.36.4' });
  });

  it('accepts --cortex-url only as an http(s) URL, kept verbatim', () => {
    expect(smoke.parseArgs(['--cortex-url', 'https://cortex.example/api/mcp'])).toMatchObject({ cortexUrl: 'https://cortex.example/api/mcp' });
    expect(() => smoke.parseArgs(['--cortex-url', 'cortex.example'])).toThrow('http(s) URL');
  });

  it('passes Cortex only on a non-cacheable 401 Bearer challenge that never echoes the token', async () => {
    const { createServer } = await import('node:http');
    let reply = (_auth: string | undefined) => ({ status: 401, headers: { 'www-authenticate': 'Bearer realm="cortex"', 'cache-control': 'no-store' }, body: { jsonrpc: '2.0', error: { code: -32001, message: 'Unauthorized' }, id: null } as unknown });
    const server = createServer((req, res) => {
      const answer = reply(req.headers.authorization);
      res.writeHead(answer.status, { 'content-type': 'application/json', ...answer.headers });
      res.end(JSON.stringify(answer.body));
    });
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/mcp`;
    try {
      expect(await smoke.cortexMcpAuth(url)).toMatchObject({ status: 'pass' });
      const base = reply;
      reply = auth => ({ ...base(auth), body: { error: { code: -32001, message: `bad ${auth}` } } });
      expect((await smoke.cortexMcpAuth(url)).detail).toContain('echoed the token');
      reply = auth => ({ ...base(auth), headers: { 'cache-control': 'no-store' } });
      expect((await smoke.cortexMcpAuth(url)).detail).toContain('no Bearer challenge');
      reply = () => ({ status: 503, headers: {}, body: { error: { code: -32002, message: 'no database' } } });
      expect(await smoke.cortexMcpAuth(url)).toMatchObject({ status: 'fail', detail: expect.stringContaining('503 no database') });
      reply = () => ({ status: 200, headers: {}, body: { jsonrpc: '2.0', id: 1, result: {} } });
      expect((await smoke.cortexMcpAuth(url)).detail).toContain('HTTP 200, expected 401');
    } finally {
      server.close();
    }
  });

  it('passes a Locus credential that resolves or is refused before launch, never a child run without it', () => {
    expect(smoke.evaluateLocusCredential('PHM_SMOKE_CRED match\nPHM_SMOKE_EXIT 0\n', 'phm:')).toMatchObject({ status: 'pass' });
    const refused = 'error: phm: credential references are not supported by this Locus\nPHM_SMOKE_EXIT 2\n';
    expect(smoke.evaluateLocusCredential(refused, 'phm:', '', { refusalOk: true })).toEqual({ status: 'pass', detail: 'locus exec refused before launch (exit 2): error: phm: credential references are not supported by this Locus' });
    expect(smoke.evaluateLocusCredential(refused, 'env:')).toMatchObject({ status: 'fail', detail: expect.stringContaining('did not resolve (exit 2)') });
    const silent = 'warn unresolved credentials: provider=github source=phantom code=unavailable\nPHM_SMOKE_CRED unset\nPHM_SMOKE_EXIT 0\n';
    expect(smoke.evaluateLocusCredential(silent, 'phm:', '', { refusalOk: true })).toMatchObject({ status: 'fail', detail: expect.stringContaining('the child ran with GH_TOKEN unset (exit 0)') });
    expect(smoke.evaluateLocusCredential('PHM_SMOKE_EXIT 1\n', 'phm:', '', { refusalOk: true })).toMatchObject({ status: 'fail' });
    expect(smoke.evaluateLocusCredential('PHM_SMOKE_CRED match\n', 'phm:', ('sk-smoke-' + 'NEVER-IN-AGENT-ENV-0123456789abcdef'))).toMatchObject({ status: 'fail' });
  });

  it("passes a call routed through Phantom's gateway only when it returns the stored name and never the value", () => {
    const text = (value: string, isError = false) => ({ result: { content: [{ type: 'text', text: value }], ...(isError ? { isError } : {}) } });
    expect(smoke.evaluateGatewaySecrets(text('{"count":1,"secrets":[{"name":"OPENAI_API_KEY"}]}'))).toMatchObject({ status: 'pass' });
    expect(smoke.evaluateGatewaySecrets(text('Vault locked, not empty.', true))).toMatchObject({ status: 'fail' });
    expect(smoke.evaluateGatewaySecrets({ error: { code: -32603, message: 'Unknown tool' } })).toMatchObject({ status: 'fail' });
    expect(smoke.evaluateGatewaySecrets(text('OPENAI_API_KEY=' + ('sk-smoke-' + 'NEVER-IN-AGENT-ENV-0123456789abcdef'))).detail).toContain('stored value');
    expect(smoke.GATEWAY_SERVERS.map((server: { tool: string }) => server.tool)).toEqual(['phantom-secrets__phantom_list_secrets', 'locus__locus_whoami', 'ashlr-md__open_file']);
  });

  it('wires Stack to the Phantom Secrets vault and checks its env diff through CLI and MCP', async () => {
    const bin = join(dir, 'vault-bins');
    mkdirSync(bin, { recursive: true });
    const write = (name: string, body: string) => { writeFileSync(join(bin, name), `#!/usr/bin/env node\n${body}`, { mode: 0o755 }); return join(bin, name); };
    const phantom = write('phantom', `const fs = require('node:fs');
if (process.argv[2] === 'init') fs.writeFileSync('.phantom.toml', '');
if (process.argv[2] === 'add') fs.writeFileSync('.env', process.argv[3] + '=phm_x\\n');`);
    const diff = 'SUPABASE_URL\\nSUPABASE_ANON_KEY\\n';
    const stack = write('stack', `const [cmd, sub] = process.argv.slice(2);
if (cmd === 'status') console.log(JSON.stringify({ phantom: { installed: true, secret_count: require('node:fs').existsSync('.env') ? 1 : 0 } }));
else if (cmd === 'env' && sub === 'diff') { process.stdout.write('${diff}'); process.exit(1); }`);
    const stackMcp = fakeServer('stack-vault', { tools: ['stack_env_diff'] });
    if (process.platform === 'win32') return;
    const report = await smoke.runSmoke({ stackBin: stack, secretsBin: phantom, stackMcp });
    const byId = (id: string) => report.checks.find((check: { id: string }) => check.id === id);
    expect(byId('stack:phantom-vault')).toMatchObject({ status: 'pass' });
    expect(byId('stack:env-diff')).toMatchObject({ status: 'pass' });
    // The fake MCP server answers tools/call with nothing, which is not an env diff.
    expect(byId('stack:mcp-env-diff')).toMatchObject({ status: 'fail' });
    expect(smoke.evaluateEnvDiff('SUPABASE_URL SUPABASE_ANON_KEY OPENAI_API_KEY', 'x')).toMatchObject({ status: 'fail' });
    expect(smoke.evaluateEnvDiff('SUPABASE_URL SUPABASE_ANON_KEY ' + ('sk-smoke-' + 'NEVER-IN-AGENT-ENV-0123456789abcdef'), 'x').detail).toContain('printed the stored value');
  });

  it('skips every check, and passes, when no companion binary is given', async () => {
    const report = await smoke.runSmoke({ json: true });
    expect(report.schema).toBe('phm.companion-workflow-smoke/v1');
    expect(report.ok).toBe(true);
    expect(report.checks.length).toBeGreaterThan(0);
    expect(report.checks.every((check: { status: string }) => check.status === 'skip')).toBe(true);
  });
});
