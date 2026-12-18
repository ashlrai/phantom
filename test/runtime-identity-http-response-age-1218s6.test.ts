import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { PROCESS_SNAPSHOT_MAX_AGE_MS as BOUND } from '../src/core/fleet/claim-execution-evidence.js';
import type { RuntimeIdentityDeps } from '../src/core/fleet/runtime-identity.js';
import { createFleetRuntimeIdentityApi, VERSE_FLEET_RUNTIME_IDENTITY_PATH as PATH } from '../src/core/verse/fleet-runtime-identity-api.js';
import type { VerseApiContext } from '../src/core/verse/verse-api.js';

vi.mock('../src/core/fleet/node-reach-view.js', () => ({ readNodeReachSources: () => ({}), nodeReachView: () => [] }));

const END = Date.parse('2026-11-13T18:00:00.000Z');
const reason = 'runtime identity: invalid or stale observation; all fields unknown';

async function request(observed: number, advance = false, staleState = false) {
  let clock = END;
  const identityDeps: RuntimeIdentityDeps = {
    now: () => new Date(observed), homeDir: () => '/fake', hostname: () => { if (advance) clock += BOUND + 1; return 'fake-host'; },
    platform: () => 'fake-platform', statePath: () => '/fake/state',
    statMtimeMs: () => observed - (staleState ? 1_000_000 : 0),
    readSourcePackageJson: () => '{"version":"1.2.3"}', installedVersion: () => '1.2.2',
    exec: () => '{"Self":{"HostName":"fake-tailnet"}}',
  };
  let body = '';
  const res = { writeHead() { return this; }, end(text: string) { body = text; } } as unknown as ServerResponse;
  await createFleetRuntimeIdentityApi({ identityDeps, now: () => new Date(clock) })(
    {} as VerseApiContext, {} as IncomingMessage, res, PATH, 'GET',
  );
  return JSON.parse(body);
}

describe('runtime identity HTTP observation age', () => {
  it.each([0, BOUND])('retains a fresh observation at age %i', async age => {
    const result = await request(END - age);
    expect(result.generatedAt).toBe(new Date(END).toISOString());
    expect(result.identity).toMatchObject({ host: 'fake-host', tailnetName: 'fake-tailnet', installedVersion: '1.2.2' });
  });

  it.each([BOUND + 1, -1, Number.NaN])('degrades an invalid observation at age %i', async age => {
    const result = await request(END - age);
    expect(result.generatedAt).toBe(new Date(END).toISOString());
    expect(result.identity).toEqual({ host: 'unknown', platform: 'unknown', asOf: 'unknown',
      installedVersion: 'unknown', sourceVersion: 'unknown', versionDrift: false,
      fleetState: { path: 'unknown', mtime: 'unknown', ageSeconds: 'unknown', stale: 'unknown' },
      tailnetName: 'unknown', reasons: [reason] });
    expect(JSON.stringify(result)).not.toContain('fake');
  });

  it('uses the completion clock when reading crosses the bound', async () => {
    const result = await request(END, true);
    expect(result.generatedAt).toBe(new Date(END + BOUND + 1).toISOString());
    expect(result.identity.reasons).toEqual([reason]);
    expect(result.identity.host).toBe('unknown');
  });

  it('preserves a fresh observation of stale fleet state', async () => {
    const result = await request(END, false, true);
    expect(result.identity.fleetState.stale).toBe(true);
    expect(result.identity.host).toBe('fake-host');
  });
});
