import { realpathSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { isCodexHomePath } from '../usage/resource-usage-types.js';
import { scrubSecrets } from '../util/scrub.js';
import { API_POOL_SECRETS, LOCAL_RUNTIME_IDS, localRuntimeModels } from './discovery.js';
import { assertPoolDirectory, poolsDirectory, readPoolFile, withPoolsLock, writePoolFile } from './files.js';
import { metadataName } from './nodes.js';
import { BUILTIN_SESSIONS, sessionReader } from './session-readers.js';
import type { PoolConnector, PoolKind, UsageReader } from './types.js';

const idSchema = metadataName.refine(id => id.toLowerCase() !== 'nodes');
const labelSchema = z.string().trim().min(1).max(120).refine(label => !/[\p{Cc}\p{Cf}]/u.test(label) && scrubSecrets(label) === label);
const unitSchema = z.enum(['percent', 'usd', 'acu', 'tokens', 'requests', 'models']);
const operator = z.object({
  kind: z.literal('operator'), windowId: metadataName, unit: unitSchema,
  used: z.number().nonnegative(), limit: z.number().positive().nullable(),
  observedAt: z.string().datetime(), resetAt: z.string().datetime().nullable(),
}).strict().refine(row => row.unit !== 'percent' || (row.limit === 100 && row.used <= 100));
const session = z.object({
  kind: z.literal('session'),
  url: z.string().max(512).url().refine(value => {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash;
    } catch { return false; }
  }),
  pattern: z.enum(['percent-used', 'acu-pair', 'usd-total']),
  windowId: metadataName.optional(),
}).strict();
const manifestSchema = z.object({
  id: idSchema,
  label: labelSchema,
  kind: z.enum(['subscription-cli', 'api-key', 'promo-credit', 'sdk', 'mcp', 'local-runtime', 'agent-channel', 'plugin']),
  provider: metadataName,
  auth: z.array(z.object({ name: metadataName,
    backend: z.enum(['keychain', 'phantom-secrets', '1password', 'env', 'grok-vault']).optional() }).strict()).max(16).default([]),
  readers: z.array(z.union([session, operator])).max(16).default([]),
}).strict();

export type PoolManifest = z.infer<typeof manifestSchema>;

export function suggestedPool(id: string): PoolManifest | undefined {
  const site = BUILTIN_SESSIONS.find(entry => entry.id === id);
  const local = LOCAL_RUNTIME_IDS.some(runtime => runtime === id);
  const mcp = /^mcp:(claude|codex|cursor):[A-Za-z0-9_.:-]+$/.exec(id);
  const auth = Object.hasOwn(API_POOL_SECRETS, id) ? API_POOL_SECRETS[id]!.map(name => ({ name })) : [];
  if (!site && !local && !mcp && !auth.length && !['cursor', 'google-ultra'].includes(id)) return undefined;
  const kind: PoolKind = local ? 'local-runtime' : mcp ? 'mcp'
    : id.endsWith('-org') || id === 'grok-bot' ? 'api-key' : 'subscription-cli';
  return { id, label: site?.label ?? id, provider: mcp?.[1] ?? id, kind, auth, readers: site ? [site.spec] : [] };
}

function manifestPath(home: string, id: string): string {
  return join(poolsDirectory(home), `${encodeURIComponent(idSchema.parse(id).toLowerCase())}.json`);
}

function parseManifest(raw: string): PoolManifest {
  const manifest = manifestSchema.parse(JSON.parse(raw));
  if (scrubSecrets(raw) !== raw) throw new Error('Pool manifests contain metadata only.');
  return manifest;
}

export function readPoolManifest(home: string, id: string): PoolManifest | undefined {
  const path = manifestPath(home, id);
  assertPoolDirectory(poolsDirectory(home));
  const raw = readPoolFile(path);
  if (raw === undefined) return undefined;
  const manifest = parseManifest(raw);
  if (manifestPath(home, manifest.id) !== path) throw new Error('Pool manifest ID does not match its filename.');
  return manifest;
}

export function addPool(home: string, idOrFile: string): PoolManifest {
  let manifest = suggestedPool(idOrFile);
  if (!manifest) {
    if (!idOrFile.toLowerCase().endsWith('.json') || isCodexHomePath(idOrFile)) {
      throw new Error('Supply a discovered pool ID or a declarative JSON manifest.');
    }
    const path = realpathSync(idOrFile);
    if (isCodexHomePath(path)) throw new Error('Pool manifest path refused.');
    const input = readPoolFile(idOrFile);
    if (input === undefined) throw new Error('Pool manifest is missing.');
    manifest = parseManifest(input);
  }
  const validated = manifestSchema.parse(manifest);
  return withPoolsLock(poolsDirectory(home), () => {
    const previous = readPoolManifest(home, validated.id);
    if (previous && JSON.stringify(previous) !== JSON.stringify(validated)) throw new Error('Pool ID already registered.');
    if (!previous) writePoolFile(manifestPath(home, validated.id), validated);
    return validated;
  });
}

export function removePool(home: string, id: string): boolean {
  return withPoolsLock(poolsDirectory(home), () => {
    try { unlinkSync(manifestPath(home, id)); return true; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  });
}

/** Declarative readers share the connector contract. No dispatch authority is
 * derived from discovery or from imported reader configuration. */
export function manifestConnector(manifest: PoolManifest): PoolConnector {
  const readers = manifest.readers.map((spec): UsageReader => {
    if (spec.kind === 'session') return sessionReader(manifest.id, spec);
    return { kind: 'operator', minIntervalS: 0, async read(ctx) {
      const { observedAt, resetAt, windowId, used, limit, unit } = spec;
      if (Date.parse(observedAt) > ctx.now() || (resetAt !== null && Date.parse(resetAt) <= ctx.now())) {
        return { state: 'stale', needs: 'Enter a current operator reading.' };
      }
      return [{ poolId: manifest.id, reader: 'operator', node: ctx.node, confidence: 'estimated',
        observedAt, resetAt, windowId, used, limit, unit }];
    } };
  });
  if (manifest.kind === 'local-runtime' && LOCAL_RUNTIME_IDS.some(id => id === manifest.id)) {
    readers.push({ kind: 'api', minIntervalS: 60, async read(ctx) {
      const used = await localRuntimeModels(manifest.id, ctx.fetch);
      return used === null ? { state: 'unknown', needs: 'Local runtime model endpoint unavailable.' } : [{
        poolId: manifest.id, reader: 'api', node: ctx.node, windowId: 'installed-models', unit: 'models',
        used, limit: null, resetAt: null, observedAt: new Date(ctx.now()).toISOString(), confidence: 'verified',
      }];
    } });
  }
  return {
    id: manifest.id, label: manifest.label, kind: manifest.kind, provider: manifest.provider, auth: manifest.auth,
    capabilities: { models: [], contextTokens: null, tools: [], strengths: [], unattended: false },
    limits: { windows: [], hardCapUsd: null, spendFree: 'unproven' },
    cost: { basis: manifest.kind === 'local-runtime' ? 'free' : manifest.kind === 'subscription-cli' ? 'included' : 'metered',
      expiresUnused: false },
    readers, dispatch: { mode: 'none', lane: null },
  };
}

export function registeredPoolManifests(home: string): PoolManifest[] {
  const directory = poolsDirectory(home);
  assertPoolDirectory(directory);
  let files: string[];
  try { files = readdirSync(directory); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return files.filter(file => file.endsWith('.json') && file !== 'nodes.json').flatMap(file => {
    try {
      const manifest = readPoolManifest(home, decodeURIComponent(file.slice(0, -5)));
      return manifest ? [manifest] : [];
    } catch { return []; }
  });
}
