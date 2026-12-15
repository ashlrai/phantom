import { spawn } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { executableFile } from '../drive/nodes/provider-binary.js';
import { listAvailableSecretKeys } from '../integrations/phantom.js';
import { RESOURCE_CATALOG } from '../onboard/catalog.js';
import { asUsageRecord, isCodexHomePath } from '../usage/resource-usage-types.js';
import { readPoolFile } from './files.js';
import { metadataName } from './nodes.js';

const CLI_TO_POOL = {
  claude: 'claude-max', codex: 'codex', gemini: 'gemini', devin: 'devin',
  agy: 'google-ultra', ollama: 'ollama', 'cursor-agent': 'cursor',
} as const;
const STATUS: Readonly<Record<string, readonly string[]>> = {
  claude: ['auth', 'status', '--json'], codex: ['login', 'status'], 'cursor-agent': ['status'],
};

export const API_POOL_SECRETS: Readonly<Record<string, readonly string[]>> = {
  'openai-org': ['OPENAI_ADMIN_KEY', 'OPENAI_API_KEY'],
  'anthropic-org': ['ANTHROPIC_ADMIN_KEY', 'ANTHROPIC_API_KEY'],
  devin: ['DEVIN_API_KEY'], gemini: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
  'glm-lite': ['ZAI_API_KEY'], 'grok-bot': ['XAI_API_KEY'],
};

export const LOCAL_RUNTIME_IDS = ['ollama', 'lm-studio', 'omlx'] as const;
const runtimeEndpoint = new Map(RESOURCE_CATALOG.filter(item => item.kind === 'local')
  .map(item => [item.id, item.validateEndpoint!]));

export interface DiscoveryOptions {
  home: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  brokerNames?: () => readonly string[];
  fetch?: typeof globalThis.fetch;
  statusProbe?: typeof nativeStatus;
}

function nativeStatus(binary: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<'signed_in' | 'signed_out' | 'unknown'> {
  return new Promise(resolveStatus => {
    const child = spawn(binary, args, { env, stdio: 'ignore', windowsHide: true, timeout: 3_000, killSignal: 'SIGKILL' });
    child.once('error', () => resolveStatus('unknown'));
    child.once('close', code => resolveStatus(code === 0 ? 'signed_in' : code === 1 ? 'signed_out' : 'unknown'));
  });
}

export function installedPoolClis(options: DiscoveryOptions) {
  const directories = ((options.env ?? process.env).PATH ?? '').split(delimiter)
    .filter(path => path && !isCodexHomePath(path));
  return Object.entries(CLI_TO_POOL).flatMap(([name, poolId]) => {
    const names = process.platform === 'win32' ? [`${name}.exe`, `${name}.cmd`] : [name];
    const path = directories.flatMap(directory => names.map(filename => resolve(directory, filename))).find(executableFile);
    return path ? [{ name, poolId, path }] : [];
  });
}

export function discoveredSecretNames(options: DiscoveryOptions) {
  const envNames = Object.keys(options.env ?? process.env)
    .filter(name => Object.values(API_POOL_SECRETS).some(names => names.includes(name)));
  const brokerNames = options.brokerNames?.() ?? listAvailableSecretKeys({ foundry: { usePhantom: true } });
  return { env: envNames.sort(), broker: [...new Set(brokerNames.filter(name => metadataName.safeParse(name).success))].sort().slice(0, 256) };
}

function mcpConfigNames(file: string, format: 'json' | 'toml'): string[] {
  try {
    if (!lstatSync(file).isFile()) return [];
    // Codex user config is deliberately out of scope. Project config is allowed
    // only when its resolved path stays outside protected Codex home directories.
    const resolved = realpathSync(file);
    if (isCodexHomePath(resolved) && format !== 'toml') return [];
    const raw = readPoolFile(file, 512 * 1024);
    if (raw === undefined) return [];
    const config = asUsageRecord(format === 'toml' ? parseToml(raw) : JSON.parse(raw));
    const field = format === 'toml' ? 'mcp_servers' : 'mcpServers';
    const maps = [config?.[field], ...Object.values(asUsageRecord(config?.['projects']) ?? {})
      .map(project => asUsageRecord(project)?.[field])];
    return maps.flatMap(map => Object.keys(asUsageRecord(map) ?? {})).filter(name => metadataName.safeParse(name).success);
  } catch { return []; }
}

export function discoverMcpServers(home: string, cwd: string) {
  const codexExport = join(home, '.phantom', 'pools', 'codex-mcp.toml');
  const candidate = join(cwd, '.codex', 'config.toml');
  const projectConfig = () => {
    try {
      const realHome = realpathSync(home);
      const realProject = realpathSync(cwd);
      if (realProject === realHome || isCodexHomePath(realProject)) return [];
      const realConfig = realpathSync(candidate);
      // A project config is eligible only at its exact project location, and
      // never below the home directory's .codex* subtree.
      return realConfig === resolve(realProject, '.codex', 'config.toml') ? [candidate] : [];
    } catch { return []; }
  };
  return [
    { client: 'claude', files: [join(home, '.claude.json'), join(cwd, '.mcp.json')], format: 'json' as const },
    { client: 'cursor', files: [join(home, '.cursor', 'mcp.json'), join(cwd, '.cursor', 'mcp.json')], format: 'json' as const },
    { client: 'codex', files: [...projectConfig(), ...(safeCodexExport(codexExport) ? [codexExport] : [])], format: 'toml' as const },
  ].flatMap(({ client, files, format }) => [...new Set(files.flatMap(file => mcpConfigNames(file, format)))].sort()
    .map(name => ({ client, name, poolId: `mcp:${client}:${name}` }))
    .filter(server => metadataName.safeParse(server.poolId).success));
}

function safeCodexExport(path: string): boolean {
  try { return !isCodexHomePath(realpathSync(path)); } catch { return false; }
}

export async function localRuntimeModels(id: string, fetcher: typeof globalThis.fetch): Promise<number | null> {
  const url = runtimeEndpoint.get(id);
  if (!url) return null;
  try {
    const response = await fetcher(url, { redirect: 'error', signal: AbortSignal.timeout(1_500) });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      return null;
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > 1024 * 1024) return null;
        chunks.push(value);
      }
    } finally { await reader.cancel(); }
    const body = asUsageRecord(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    const models = body?.[id === 'ollama' ? 'models' : 'data'];
    return Array.isArray(models) && models.every(model => {
      const item = asUsageRecord(model);
      return typeof item?.[id === 'ollama' ? 'name' : 'id'] === 'string';
    }) ? models.length : null;
  } catch { return null; }
}

export async function discoverLocalPools(options: DiscoveryOptions) {
  const env = options.env ?? process.env;
  // Status commands are fixed and non-interactive. Keep only session location
  // metadata for the child, so API-key environments cannot stand in for login.
  const childEnv = Object.fromEntries(['PATH', 'USER', 'LOGNAME', 'SystemRoot', 'APPDATA', 'XDG_CONFIG_HOME',
    'XDG_DATA_HOME', 'XDG_STATE_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME'].map(name => [name, env[name]]));
  childEnv['HOME'] = options.home;
  childEnv['USERPROFILE'] = options.home;
  const [clis, runtimes] = await Promise.all([
    Promise.all(installedPoolClis(options).map(async ({ name, poolId, path }) => ({
      name, poolId, login: STATUS[name] && !path.toLowerCase().endsWith('.cmd')
        ? await (options.statusProbe ?? nativeStatus)(path, STATUS[name], childEnv) : 'unknown' as const,
    }))),
    Promise.all(LOCAL_RUNTIME_IDS.map(async id => ({ id, models: await localRuntimeModels(id, options.fetch ?? globalThis.fetch) }))),
  ]);
  return { clis, runtimes, secrets: discoveredSecretNames(options),
    mcp: discoverMcpServers(options.home, options.cwd ?? process.cwd()) };
}
