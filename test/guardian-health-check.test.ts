import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { diagnose, collect } from '../tools/guardian-health-check/diagnose.mjs';

const now = 1_000_000_000_000;
const fresh = { statusMtimeMs: now - 60_000, loaded: true, logLines: ['tick ok'], now };

describe('guardian health check', () => {
  it('is healthy when all evidence is good', () => {
    expect(diagnose(fresh).overall).toBe('healthy');
  });
  it('flags stale status', () => {
    const r = diagnose({ ...fresh, statusMtimeMs: now - 60 * 60_000 });
    expect(r.checks.status.state).toBe('stale');
    expect(r.overall).toBe('unhealthy');
  });
  it('honours maxAgeMinutes', () => {
    expect(diagnose({ ...fresh, statusMtimeMs: now - 30 * 60_000, maxAgeMinutes: 60 }).checks.status.state).toBe('ok');
  });
  it('flags an unloaded service', () => {
    const r = diagnose({ ...fresh, loaded: false });
    expect(r.checks.service.state).toBe('unloaded');
    expect(r.overall).toBe('unhealthy');
  });
  it('flags log errors and reports the last one', () => {
    const r = diagnose({ ...fresh, logLines: ['ok', 'Traceback (most recent call last)', 'ok'] });
    expect(r.checks.log).toMatchObject({ state: 'errors', count: 1 });
    expect(r.overall).toBe('unhealthy');
  });
  it('reports unknown, not healthy, when evidence is missing', () => {
    const r = diagnose({ now });
    expect(Object.values(r.checks).map((c) => c.state)).toEqual(['unknown', 'unknown', 'unknown']);
    expect(r.overall).toBe('unknown');
    expect(diagnose({ ...fresh, loaded: null }).overall).toBe('unknown');
  });
  it('unhealthy outranks unknown', () => {
    expect(diagnose({ ...fresh, loaded: false, logLines: null }).overall).toBe('unhealthy');
  });
  it('collects from files and treats missing files as unknown', () => {
    const dir = mkdtempSync(join(tmpdir(), 'guardian-health-'));
    const status = join(dir, 'status.json');
    const log = join(dir, 'g.log');
    writeFileSync(status, '{}');
    writeFileSync(log, 'a\nERROR boom\n');
    utimesSync(status, 1000, 1000);
    const e = collect({ statusFile: status, logFile: log });
    expect(e.statusMtimeMs).toBe(1_000_000);
    expect(e.logLines).toEqual(['a', 'ERROR boom']);
    expect(e.loaded).toBeNull();
    const none = collect({ statusFile: join(dir, 'nope'), logFile: join(dir, 'nope') });
    expect(none).toEqual({ statusMtimeMs: null, loaded: null, logLines: null });
  });
  it('drops the partial first line when the log is larger than the tail window', () => {
    const dir = mkdtempSync(join(tmpdir(), 'guardian-health-'));
    const log = join(dir, 'g.log');
    // The 64 KiB tail window starts inside "terror", so its first fragment reads "error bytes".
    // Long lines keep the window under the 200-line cap, so the fragment would survive it.
    const window = 'error bytes\n' + `${'tick ok'.padEnd(1023, '.')}\n`.repeat(63) + `${'end'.padEnd(1011, '.')}\n`;
    expect(window.length).toBe(64 * 1024);
    writeFileSync(log, 'x'.repeat(1000) + '\nt' + window);
    const e = collect({ logFile: log });
    expect(e.logLines).toHaveLength(64);
    expect(e.logLines?.[0]).toMatch(/^tick ok/);
    expect(diagnose({ ...fresh, logLines: e.logLines }).checks.log.state).toBe('ok');
  });
  it('runs through the registry and prints unknown for empty input', () => {
    const out = spawnSync(process.execPath, [resolve('tools/registry.mjs'), 'run', 'guardian-health-check', '{}'], { encoding: 'utf8' });
    expect(JSON.parse(out.stdout).overall).toBe('unknown');
  });
});
