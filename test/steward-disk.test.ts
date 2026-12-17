import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultStewardPolicy, runSteward } from '../src/core/steward/disk.js';

let home: string;
const now = Date.now();
const file = (rel: string, kb: number, ageDays: number) => {
  const p = join(home, rel); mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, Buffer.alloc(kb * 1024, 7)); const t = (now - ageDays * 86_400_000) / 1000; utimesSync(p, t, t); return p;
};
const root = (policy: ReturnType<typeof defaultStewardPolicy>, id: string) => policy.roots.find((r) => r.id === id)!;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'phm-steward-')); });
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe('steward disk guardrails', () => {
  it('dry run reports but changes nothing', () => {
    const old = file('.codex/sessions/2026/08/a.jsonl', 10, 60);
    const r = runSteward(defaultStewardPolicy(home), { home, now });
    expect(r.applied).toBe(false);
    expect(r.roots.find((x) => x.id === 'codex-sessions')!.reclaimable.files).toBe(1);
    expect(existsSync(old)).toBe(true);
  });

  it('stamps the report with the measurement time and stays honest on a broken clock', () => {
    const r = runSteward(defaultStewardPolicy(home), { home, now });
    expect(r.generatedAt).toBe(new Date(now).toISOString());
    // A non-finite clock still returns a report — roots measure nothing and
    // the stamp is null rather than a fabricated or crashing timestamp.
    const broken = runSteward(defaultStewardPolicy(home), { home, now: Number.NaN });
    expect(broken.generatedAt).toBeNull();
    expect(broken.roots.every((x) => x.bytes === 0)).toBe(true);
  });

  it('deletes Phantom-owned logs by retention + quota, keeps recent/live, never follows symlinks', () => {
    const old = file('.ashlr/logs/old.log', 10, 30);
    const mid = file('.ashlr/logs/mid.log', 600, 3);
    const recent = file('.ashlr/logs/recent.log', 300, 2);
    const live = file('.ashlr/logs/live.log', 600, 0);
    const outside = file('precious/keep.txt', 1, 100);
    symlinkSync(join(home, 'precious'), join(home, '.ashlr/logs/link'));
    const policy = defaultStewardPolicy(home);
    root(policy, 'ashlr-logs').quotaMB = 1;
    const r = runSteward(policy, { home, now, apply: true });
    expect(existsSync(old)).toBe(false);
    expect(existsSync(mid)).toBe(false);
    expect(existsSync(recent)).toBe(true);
    expect(existsSync(live)).toBe(true);
    expect(existsSync(outside)).toBe(true);
    expect(r.deleted.files).toBe(2);
  });

  it('archives cold vendor sessions (verified gzip) instead of deleting; active sessions untouched', () => {
    const cold = file('.codex/sessions/2026/08/rollout-a.jsonl', 50, 60);
    const active = file('.codex/sessions/2026/10/rollout-b.jsonl', 50, 0);
    const r = runSteward(defaultStewardPolicy(home), { home, now, apply: true });
    expect(r.deleted.files).toBe(0);
    expect(r.archived.files).toBe(1);
    expect(existsSync(cold)).toBe(false);
    expect(existsSync(active)).toBe(true);
    const gz = join(home, '.ashlr/archive/codex-sessions/2026/08/rollout-a.jsonl.gz');
    expect(gunzipSync(readFileSync(gz)).length).toBe(50 * 1024);
  });

  it('report-only roots and roots equal to home are never modified', () => {
    const f = file('x/a.log', 1, 100);
    const r = runSteward({ minAgeMinutes: 0, archiveDir: join(home, '.ashlr/archive'), roots: [{ id: 'home', path: home, retentionDays: 0, quotaMB: 0, action: 'delete' }, { id: 'x', path: join(home, 'x'), retentionDays: 0, quotaMB: 0, action: 'report' }] }, { home, now, apply: true });
    expect(r.deleted.files).toBe(0);
    expect(existsSync(f)).toBe(true);
  });

  it('targets only supervisor retention under the runs root, preserving active worktrees and protected state', () => {
    const supervisorOld = file('.ashlr-runs/supervisor/run.2026-10-01T00-00-00.log', 10, 60);
    const supervisorRecent = file('.ashlr-runs/supervisor/run.recent.log', 10, 2);
    const worktreeArtifact = file('.ashlr-runs/wt/RQ-KEEP/target/payload', 10, 60);
    const queueState = file('.ashlr-runs/queue/status.json', 1, 60);
    const metricsState = file('.ashlr-runs/metrics/jobs.jsonl', 1, 60);

    const report = runSteward(defaultStewardPolicy(home), { home, now, apply: true });
    const runsRoot = report.roots.find((x) => x.id === 'ashlr-runs')!;

    expect(runsRoot.path).toBe(join(home, '.ashlr-runs/supervisor'));
    expect(existsSync(supervisorOld)).toBe(false);
    expect(existsSync(supervisorRecent)).toBe(true);
    expect(existsSync(worktreeArtifact)).toBe(true);
    expect(existsSync(queueState)).toBe(true);
    expect(existsSync(metricsState)).toBe(true);
    expect(report.deleted.files).toBe(1);
    expect(report.deleted.bytes).toBe(10 * 1024);
  });

  it('is safe to repeat once bounded supervisor retention has already cleaned the old logs', () => {
    const old = file('.ashlr-runs/supervisor/run.old.log', 8, 60);
    const first = runSteward(defaultStewardPolicy(home), { home, now, apply: true });
    expect(existsSync(old)).toBe(false);
    expect(first.deleted).toEqual({ files: 1, bytes: 8 * 1024 });

    const second = runSteward(defaultStewardPolicy(home), { home, now, apply: true });
    expect(second.deleted).toEqual({ files: 0, bytes: 0 });
    expect(second.roots.find((x) => x.id === 'ashlr-runs')!).toMatchObject({ exists: true, files: 0, bytes: 0, reclaimable: { files: 0, bytes: 0 } });
  });
});
