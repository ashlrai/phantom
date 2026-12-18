import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { acquireCoordination, setCoordinationStoreTestHooksForTests } from '../src/core/agents/claim-store.js';
import { acquireLocalStoreLockWithOutcome, releaseLocalStoreLock } from '../src/core/fleet/local-store-lock.js';

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  setCoordinationStoreTestHooksForTests();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function acquireInput(root: string, key: string, owner: string, sourceId: string) {
  return { root, origin: 'resource' as const, key, owner, leaseMs: 60_000,
    leaseUntil: Date.now() + 60_000, sourceId };
}

/** Hold the coordination writer lock exactly as withStore does, so a mutation
 * sees a verified live owner on `coordination/writer.lock`. */
function holdWriterLock(root: string) {
  return acquireLocalStoreLockWithOutcome(join(root, 'coordination', 'writer.lock'), 0,
    { anchorPath: root, exactPrivateStorage: true });
}

describe('coordination writer lock wait', () => {
  it('queues a mutation behind a live holder for the bounded wait, then answers unavailable', () => {
    setCoordinationStoreTestHooksForTests({ lockWaitMs: 120 });
    const root = tempDir('coord-lock-');
    // Materialize the store layout (coordination dir + claims.json).
    expect(acquireCoordination(acquireInput(root, 'queue:seed', 'seed-owner', 'seed-1')).status).toBe('acquired');
    const held = holdWriterLock(root);
    expect(held.state).toBe('acquired');
    try {
      const started = performance.now();
      const result = acquireCoordination(acquireInput(root, 'queue:waiter', 'waiter-owner', 'waiter-1'));
      const elapsed = performance.now() - started;
      // A live holder past the whole bounded window is still an honest
      // unavailable — but only after waiting it out, never an instant fail.
      expect(result.status).toBe('unavailable');
      expect(elapsed).toBeGreaterThanOrEqual(75);
    } finally {
      releaseLocalStoreLock(held.lock);
    }
    // Once the holder releases, the same mutation acquires normally.
    expect(acquireCoordination(acquireInput(root, 'queue:waiter', 'waiter-owner', 'waiter-1')).status).toBe('acquired');
  });

  it('lets a second process wait out a live holder and acquire the lease', async () => {
    setCoordinationStoreTestHooksForTests({ lockWaitMs: 1_600 });
    const root = tempDir('coord-lock-');
    expect(acquireCoordination(acquireInput(root, 'queue:seed', 'seed-owner', 'seed-1')).status).toBe('acquired');
    const held = holdWriterLock(root);
    expect(held.state).toBe('acquired');
    const moduleUrl = pathToFileURL(resolve('src/core/agents/claim-store.ts')).href;
    const script = `import { acquireCoordination, setCoordinationStoreTestHooksForTests } from ${JSON.stringify(moduleUrl)};
      setCoordinationStoreTestHooksForTests({ lockWaitMs: 1600 });
      process.stdout.write('ready\\n');
      const result = acquireCoordination({ root: ${JSON.stringify(root)}, origin: 'resource',
        key: 'queue:child-job', owner: 'child-seat', leaseMs: 60_000,
        leaseUntil: Date.now() + 60_000, sourceId: 'child-1' });
      process.stdout.write(JSON.stringify({ status: result.status }));`;
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script],
      { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    let ready = false;
    child.stdout.on('data', data => {
      out += String(data);
      if (out.includes('ready\n')) ready = true;
    });
    child.stderr.on('data', data => { err += String(data); });
    const exited = new Promise<number | null>((accept, reject) => {
      child.on('error', reject);
      child.on('close', code => accept(code));
    });
    // Wait until the child is ready to start its bounded acquire so module-load
    // jitter does not consume the whole shortened wait window.
    const readyDeadline = Date.now() + 5_000;
    while (!ready) {
      if (Date.now() >= readyDeadline) throw new Error(`child readiness timeout: ${err || out}`);
      await new Promise(resolveWait => setTimeout(resolveWait, 10));
    }
    await new Promise(resolveWait => setTimeout(resolveWait, 125));
    releaseLocalStoreLock(held.lock);
    const code = await exited;
    if (code !== 0) throw new Error(`child exited ${code}: ${err}`);
    expect(JSON.parse(out.replace('ready\n', ''))).toEqual({ status: 'acquired' });
  });
});
