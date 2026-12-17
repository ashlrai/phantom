import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The unified inbox has no static fleet/apps-* import (Tier-1 boundary), so the
// apps-recovery source exists only in processes that install it.
describe('unified inbox apps-recovery install', () => {
  let runsDir: string;
  beforeEach(() => { vi.resetModules(); runsDir = mkdtempSync(join(tmpdir(), 'inbox-apps-')); });
  afterEach(() => { vi.unstubAllEnvs(); rmSync(runsDir, { recursive: true, force: true }); });

  const read = async () => {
    const { readUnifiedInbox } = await import('../src/core/comms/unified-inbox.js');
    return readUnifiedInbox({ runsDir, filter: { source: 'apps-recovery' } });
  };

  it('reports the source unavailable, never empty, until the installer module loads', { timeout: 60_000 }, async () => {
    const inbox = await read();
    expect(inbox.sources['apps-recovery']).toEqual({ state: 'unavailable', pending: null });
  });

  it('reads the retained apps-watch store once installed', { timeout: 60_000 }, async () => {
    await import('../src/core/comms/unified-inbox-apps-recovery.js');
    const inbox = await read();
    expect(inbox.sources['apps-recovery']).toEqual({ state: 'healthy', pending: 0 });
  });

  // The MCP gateway registers the fleet tools at startup; loading the inbox
  // graph there cost every `phm mcp` start about 250 modules.
  it('is installed by the gateway on the first ashlr_comms_inbox call, not at registration or unrelated tool calls', { timeout: 120_000 }, async () => {
    vi.stubEnv('ASHLR_RUNS_DIR', runsDir);
    const { registerFleetNativeTools } = await import('../src/core/mcp-native-fleet.js');
    const { callNativeTool, listNativeTools } = await import('../src/core/mcp-native.js');
    registerFleetNativeTools();
    expect(listNativeTools().some(tool => tool.name === 'phantom_fleet_apps_history')).toBe(true);
    expect((await read()).sources['apps-recovery']).toEqual({ state: 'unavailable', pending: null });

    expect((await callNativeTool('phantom_fleet_apps_history', {})).isError).toBeFalsy();
    expect((await read()).sources['apps-recovery']).toEqual({ state: 'unavailable', pending: null });

    expect((await callNativeTool('ashlr_comms_inbox', { source: 'apps-recovery' })).isError).toBeFalsy();
    expect((await read()).sources['apps-recovery']).toEqual({ state: 'healthy', pending: 0 });
  });
});
