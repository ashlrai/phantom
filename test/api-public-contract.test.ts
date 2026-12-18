/**
 * api-public-contract.test.ts — pins the published package surface. The
 * package.json `exports` map sends every programmatic consumer of
 * @ashlr/phantom through four barrels: `.` → src/api/index.ts, `./core` →
 * src/api/core.ts, `./types` → src/api/types.ts and `./plugin` →
 * src/api/plugin.ts. No suite imported the barrels, so a dropped or
 * accidentally added export would only surface as a broken downstream tool.
 *
 * The contract under test is the barrel itself — the curated name list —
 * plus the safety properties its own headers promise:
 *   - `applyProposal` is deliberately NOT exported: approval stays
 *     human-gated through the CLI/web; only the pending-proposal CREATE path
 *     (createProposal) is public.
 *   - `./types` is type-only: at runtime it must emit zero values.
 *   - `./plugin` exposes the authoring helpers, never the registry/host
 *     internals (loadEnabledPlugins, manifest readers, wrappers).
 *
 * The exact name sets are pinned so a new public export is always a
 * deliberate diff — the same "add exports deliberately, never wholesale"
 * rule each barrel's header states. Pure in-process imports; no I/O, no HOME
 * reads, no subprocesses.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import * as api from '../src/api/index.js';
import * as core from '../src/api/core.js';
import * as plugin from '../src/api/plugin.js';
import * as types from '../src/api/types.js';

/** The curated value surface of `./core` — every name src/api/core.ts exports. */
const CORE_EXPORTS = [
  'CONFIG_PATH',
  'appendHubEntry',
  'ask',
  'buildEffectiveConfigSnapshot',
  'buildGraph',
  'buildOrientation',
  'buildRollup',
  'buildSeamRegistry',
  'buildSnapshot',
  'callNativeTool',
  'createProposal',
  'defaultConfig',
  'estimateRun',
  'estimateSwarm',
  'getProviderRegistry',
  'impact',
  'isNativeTool',
  'listNativeTools',
  'listProposals',
  'listReports',
  'listRuns',
  'listSwarms',
  'loadBacklog',
  'loadConfig',
  'loadEffectiveConfigSnapshot',
  'loadGenome',
  'loadIndex',
  'loadPreviousReport',
  'loadProposal',
  'loadRun',
  'loadSwarm',
  'nativeToolDefs',
  'pendingCount',
  'readAudit',
  'recall',
  'saveConfig',
  'startGraphServer',
].sort();

describe('published package contract (package.json exports)', () => {
  it('maps every public subpath at a barrel that exists', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      exports: Record<string, { import?: string }>;
    };
    const subpaths = Object.keys(pkg.exports).sort();
    expect(subpaths).toEqual(['.', './core', './package.json', './plugin', './types', './universe']);
    expect(pkg.exports['.']?.import).toBe('./dist/api/index.js');
    expect(pkg.exports['./core']?.import).toBe('./dist/api/core.js');
    expect(pkg.exports['./types']?.import).toBe('./dist/api/types.js');
    expect(pkg.exports['./plugin']?.import).toBe('./dist/api/plugin.js');
  });

  it('./core exports exactly the curated value surface', () => {
    expect(Object.keys(core).sort()).toEqual(CORE_EXPORTS);
  });

  it('every ./core value is callable, except the CONFIG_PATH constant', () => {
    for (const name of CORE_EXPORTS) {
      const value = (core as Record<string, unknown>)[name];
      if (name === 'CONFIG_PATH') expect(value).toBe(core.CONFIG_PATH);
      else expect(typeof value, name).toBe('function');
    }
    expect(core.CONFIG_PATH).toMatch(/config\.json$/);
  });

  it('. re-exports all of ./core plus the webhook handler — the surfaces never disagree', () => {
    expect(Object.keys(api).sort()).toEqual([...CORE_EXPORTS, 'createGithubWebhookHandler'].sort());
    for (const name of CORE_EXPORTS) {
      expect((api as Record<string, unknown>)[name], name).toBe((core as Record<string, unknown>)[name]);
    }
    expect(typeof api.createGithubWebhookHandler).toBe('function');
  });

  it('keeps gated mutation and server internals OUT of the public surface', () => {
    // The header contract: approval/apply stays human-gated; only the pending
    // proposal CREATE path is public.
    const names = new Set([...Object.keys(api), ...Object.keys(core)]);
    for (const gated of [
      'applyProposal',
      'approveProposal',
      'rejectProposal',
      'handleBotTemplates',
      'handleTeamInvites',
      'loadEnabledPlugins',
    ]) {
      expect(names.has(gated), gated).toBe(false);
    }
    expect(typeof api.createProposal).toBe('function');
  });

  it('./types emits no runtime values — the type surface is erasable', () => {
    expect(Object.keys(types)).toEqual([]);
  });

  it('./plugin exposes the authoring helpers and nothing else at runtime', () => {
    expect(Object.keys(plugin).sort()).toEqual(['PLUGIN_API_VERSION', 'definePlugin']);
    expect(plugin.PLUGIN_API_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('definePlugin is the identity helper its contract describes', () => {
    const authored = { activate: () => ({}) };
    expect(plugin.definePlugin(authored)).toBe(authored);
  });

  it('the exported functions actually work: config default and native tool registry', () => {
    expect(core.defaultConfig().version).toBe(1);
    const defs = core.nativeToolDefs();
    expect(Array.isArray(defs)).toBe(true);
    expect(defs.length).toBeGreaterThan(0);
    for (const def of defs) {
      expect(typeof def.name).toBe('string');
      expect(core.isNativeTool(def.name), def.name).toBe(true);
    }
    expect(core.listNativeTools().map((t) => t.name)).toEqual(defs.map((d) => d.name));
  });
});
