import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  foldReleaseTamperEvidence,
  parseReleaseTamperJournal,
  parseReleaseTamperStatus,
  releaseTamperBacklogItems,
  releaseTamperCells,
  RELEASE_TAMPER_MIN_DAYS,
  RELEASE_TAMPER_MIN_FAILS,
  RELEASE_TAMPER_WINDOW_MS,
} from '../src/core/improve/release-tamper-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const DAY = 86_400_000;
const NOW_MS = Date.parse('2026-11-28T12:00:00.000Z');
const pad = (n: number): string => String(n).padStart(2, '0');

/** The writer's verdict stamp `msAgo` ms before NOW_MS: local wall time, no zone token. */
function stamp(msAgo: number): string {
  const d = new Date(NOW_MS - msAgo);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** The status doc's checked_at `msAgo` ms before NOW_MS: local time with a numeric %z offset, the writer's iso() shape. */
function checkedAt(msAgo: number): string {
  const d = new Date(NOW_MS - msAgo);
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(abs / 60))}${pad(abs % 60)}`;
}

/** One journal line in the writer's shape: '<stamp> ok=<bool> releases=<n> findings=<n>'. */
function line(ok: boolean, releases: number, findings: number, msAgo: number): string {
  return `${stamp(msAgo)} ok=${ok ? 'True' : 'False'} releases=${releases} findings=${findings}`;
}

const OK = (msAgo: number): string => line(true, 89, 0, msAgo);
const FAIL = (msAgo: number, findings = 3): string => line(false, 89, findings, msAgo);

/**
 * n lines of one verdict spread across `days` distinct UTC days ending
 * today, so each day's block stays inside its own UTC day.
 */
function series(row: (msAgo: number) => string, days: number, perDay: number): string[] {
  const rows: string[] = [];
  for (let d = 0; d < days; d++) {
    for (let i = 0; i < perDay; i++) {
      rows.push(row(d * DAY + i * 600_000));
    }
  }
  return rows;
}

/** A status doc in the writer's shape; overrides merge into counts/findings. */
function statusDoc(overrides: Record<string, unknown> = {}): string {
  const doc: Record<string, unknown> = {
    check: 'RELEASE-TAMPER-CHECK-1-rev4',
    ok: true,
    checked_at: checkedAt(60_000),
    duration_s: 4889.16,
    releases_root: '/Users/example/.local/share/ashlr/releases',
    current_releases: {},
    counts: { releases: 89, releases_verified_ok: 58, releases_failed: 0, releases_legacy_no_manifest: 31, files_verified: 49807, bytes_verified: 991992811, findings: 0 },
    failed_releases: [],
    findings: [],
    findings_truncated: false,
    hash_cache: { hits: 314146, misses: 2204, ttl_s: 86400 },
    releases: [],
    status_file: '/Users/example/.ashlr-runs/watch/release-tamper-status.json',
    mode: 'live',
    ...overrides,
  };
  return JSON.stringify(doc);
}

const FAIL_STATUS = statusDoc({
  ok: false,
  counts: { releases: 89, releases_verified_ok: 57, releases_failed: 1, releases_legacy_no_manifest: 31, files_verified: 49807, bytes_verified: 991992811, findings: 2 },
  failed_releases: ['a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2'],
  findings: [
    { release: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2', path: 'dist/index.js', reason: 'sha-mismatch', expected_sha256: 'a'.repeat(64), actual_sha256: 'b'.repeat(64) },
    { release: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2', path: 'dist/extra.bin', reason: 'unlisted-file', actual_bytes: 12 },
    { release: null, path: '', reason: 'not a reason token!' },
  ],
});

describe('parseReleaseTamperJournal', () => {
  it('keeps on-contract verdict lines and resolves the local stamp', () => {
    const rows = [
      line(true, 89, 0, 3_600_000),
      line(false, 89, 3, 7_200_000),
      'status write failed: OSError', // untimestamped stderr noise — ignored, never counted
      'internal error: RuntimeError',
      'refused: path overrides need --fixture-mode',
      '',
    ].join('\n');
    const { lines, invalidRows } = parseReleaseTamperJournal(rows);
    expect(invalidRows).toBe(0);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ verdict: 'ok', releases: 89, findings: 0, detail: 'ok=True releases=89 findings=0' });
    expect(lines[1]).toMatchObject({ verdict: 'fail', releases: 89, findings: 3, detail: 'ok=False releases=89 findings=3' });
    // The stamp is local wall time: atMs must equal NOW_MS - msAgo exactly.
    expect(lines[0]!.atMs).toBe(NOW_MS - 3_600_000);
  });

  it('counts timestamped rows that fail the writer contract and ignores foreign text', () => {
    const rows = [
      'not a journal line',
      'partial append without stamp',
      '2026-11-28 07:00:00', // stamp only, no verdict
      '2026-11-28 07:00:00 ok=yes releases=89 findings=0', // non-bool ok
      '2026-11-28 07:00:00 ok=True releases=89', // missing findings
      '2026-11-28 07:00:00 ok=True releases=89 findings=0 extra', // trailing text
      '2026-11-28 07:00:00 ok=True releases=-1 findings=0', // negative count
      '2026-11-28 07:00:00 ok=True releases=89 findings=0 ', // trailing space
      '2026-02-30 10:00:00 ok=True releases=89 findings=0', // impossible calendar day
      '2026-11-28 24:00:00 ok=True releases=89 findings=0', // impossible clock hour
      '2026-11-28T07:00:00 ok=True releases=89 findings=0', // ISO stamp is not this writer
      '{"check":"RELEASE-TAMPER-CHECK-1-rev4","ok":true}', // a dry-run JSON blob line
      '',
    ].join('\n');
    const { lines, invalidRows } = parseReleaseTamperJournal(rows);
    expect(lines).toHaveLength(0);
    expect(invalidRows).toBe(8);
  });
});

describe('parseReleaseTamperStatus', () => {
  it('reads the writer doc: contract fields plus reason histogram and failed ids', () => {
    const view = parseReleaseTamperStatus(FAIL_STATUS);
    expect(view.availability).toBe('read');
    expect(view.ok).toBe(false);
    expect(view.mode).toBe('live');
    expect(view.check).toBe('RELEASE-TAMPER-CHECK-1-rev4');
    expect(view.releases).toBe(89);
    expect(view.releasesFailed).toBe(1);
    expect(view.findings).toBe(2);
    expect(view.findingsTruncated).toBe(false);
    expect(view.checkedAtMs).toBe(NOW_MS - 60_000);
    expect(view.reasonCounts).toEqual([
      { reason: 'sha-mismatch', count: 1 },
      { reason: 'unlisted-file', count: 1 },
    ]);
    expect(view.failedReleaseIds).toEqual(['a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2']);
  });

  it('marks non-contract content unparseable and keeps unknown fields null', () => {
    expect(parseReleaseTamperStatus('not json').availability).toBe('unparseable');
    expect(parseReleaseTamperStatus('{"ok":true}').availability).toBe('unparseable'); // no checked_at/counts
    expect(parseReleaseTamperStatus('{"ok":"yes","checked_at":"x","counts":{}}').availability).toBe('unparseable');
    const sparse = parseReleaseTamperStatus(JSON.stringify({ ok: false, checked_at: '2026-11-28T07:00:00-0500', counts: {} }));
    expect(sparse.availability).toBe('read');
    expect(sparse.ok).toBe(false);
    expect(sparse.releases).toBeNull();
    expect(sparse.reasonCounts).toEqual([]);
    expect(sparse.failedReleaseIds).toEqual([]);
  });
});

describe('foldReleaseTamperEvidence and releaseTamperCells', () => {
  it('folds in-window verdicts into per-verdict stats', () => {
    const rows = [
      ...series(OK, 1, 3),
      ...series(FAIL, RELEASE_TAMPER_MIN_DAYS, RELEASE_TAMPER_MIN_FAILS),
    ];
    const { lines } = parseReleaseTamperJournal(rows.join('\n'));
    const fold = foldReleaseTamperEvidence(lines, { nowMs: NOW_MS });
    expect(fold.records).toBe(rows.length);
    expect(fold.stats.get('ok')!.count).toBe(3);
    expect(fold.stats.get('fail')!.count).toBe(RELEASE_TAMPER_MIN_DAYS * RELEASE_TAMPER_MIN_FAILS);
    expect(fold.stats.get('fail')!.maxFindings).toBe(3);
    expect(fold.lagging).toBe(0);
  });

  it('emits check-failed only at the recurring bars', () => {
    const { lines } = parseReleaseTamperJournal(series(FAIL, RELEASE_TAMPER_MIN_DAYS, RELEASE_TAMPER_MIN_FAILS).join('\n'));
    const fold = foldReleaseTamperEvidence(lines, { nowMs: NOW_MS });
    const cells = releaseTamperCells(fold, parseReleaseTamperStatus(statusDoc()));
    expect(cells.map((c) => c.kind)).toEqual(['check-failed']);
    expect(cells[0]!.stat!.count).toBe(RELEASE_TAMPER_MIN_DAYS * RELEASE_TAMPER_MIN_FAILS);
  });

  it('keeps below-bar, single-day and out-of-window failures out of the cells', () => {
    const below = parseReleaseTamperJournal([
      ...series(FAIL, 1, RELEASE_TAMPER_MIN_FAILS + 2), // five fails, one UTC day only
      FAIL(3_600_000),
      FAIL(7_200_000), // two more fails still inside the same UTC day
    ].join('\n'));
    const foldBelow = foldReleaseTamperEvidence(below.lines, { nowMs: NOW_MS });
    expect(releaseTamperCells(foldBelow, parseReleaseTamperStatus(statusDoc()))).toEqual([]);

    const old = parseReleaseTamperJournal([
      ...series(FAIL, RELEASE_TAMPER_MIN_DAYS, RELEASE_TAMPER_MIN_FAILS),
      FAIL(RELEASE_TAMPER_WINDOW_MS + DAY), // outside window
      FAIL(-3_600_000), // beyond the 60s future skew
    ].join('\n'));
    const foldOld = foldReleaseTamperEvidence(old.lines, { nowMs: NOW_MS });
    expect(foldOld.outsideWindow).toBe(2);
    // The series still meets the bars on its own.
    expect(releaseTamperCells(foldOld, parseReleaseTamperStatus(statusDoc())).map((c) => c.kind)).toEqual(['check-failed']);
  });

  it('emits status-stale when verdicts keep landing beside an unusable status artifact', () => {
    const { lines } = parseReleaseTamperJournal(series(OK, RELEASE_TAMPER_MIN_DAYS, RELEASE_TAMPER_MIN_FAILS).join('\n'));
    const fold = foldReleaseTamperEvidence(lines, { nowMs: NOW_MS });
    for (const availability of ['missing', 'unreadable', 'unparseable'] as const) {
      const view = { ...parseReleaseTamperStatus(statusDoc()), availability, checkedAtMs: null };
      const cells = releaseTamperCells(fold, view);
      expect(cells.map((c) => c.kind)).toEqual(['status-stale']);
      expect(cells[0]!.verdicts).toBe(fold.records);
      expect(cells[0]!.verdictDays).toBe(RELEASE_TAMPER_MIN_DAYS);
    }
  });

  it('emits status-stale when parsed checked_at stops keeping up with the verdict stamps', () => {
    // Status checked_at is a week old; every in-window verdict lags it.
    const staleStatus = parseReleaseTamperStatus(statusDoc({ checked_at: checkedAt(RELEASE_TAMPER_WINDOW_MS + DAY) }));
    const { lines } = parseReleaseTamperJournal(series(OK, RELEASE_TAMPER_MIN_DAYS, RELEASE_TAMPER_MIN_FAILS).join('\n'));
    const fold = foldReleaseTamperEvidence(lines, { nowMs: NOW_MS, statusCheckedAtMs: staleStatus.checkedAtMs });
    expect(fold.lagging).toBe(fold.records);
    expect(fold.lagDays.size).toBe(RELEASE_TAMPER_MIN_DAYS);
    const cells = releaseTamperCells(fold, staleStatus);
    expect(cells.map((c) => c.kind)).toEqual(['status-stale']);
    expect(cells[0]!.verdicts).toBe(fold.records);
  });

  it('does not emit status-stale for a fresh status or too few lagging verdicts', () => {
    const freshStatus = parseReleaseTamperStatus(statusDoc());
    const { lines } = parseReleaseTamperJournal(series(OK, RELEASE_TAMPER_MIN_DAYS, RELEASE_TAMPER_MIN_FAILS).join('\n'));
    const fold = foldReleaseTamperEvidence(lines, { nowMs: NOW_MS, statusCheckedAtMs: freshStatus.checkedAtMs });
    // checked_at ~1min ago; verdicts are hours old — nothing lags.
    expect(fold.lagging).toBe(0);
    expect(releaseTamperCells(fold, freshStatus)).toEqual([]);

    // Two lagging verdicts stay under the recurring bar — a couple of
    // missed status writes is not yet evidence.
    const oneLag = parseReleaseTamperJournal([OK(3_600_000), OK(7_200_000)].join('\n'));
    const foldOne = foldReleaseTamperEvidence(oneLag.lines, { nowMs: NOW_MS, statusCheckedAtMs: NOW_MS - 30 * DAY });
    expect(foldOne.lagging).toBe(2);
    expect(releaseTamperCells(foldOne, { ...freshStatus, checkedAtMs: NOW_MS - 30 * DAY })).toEqual([]);
  });
});

describe('releaseTamperBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
  const NOW = new Date(NOW_MS);

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'release-tamper-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  /** A runs dir whose watch/ journals carry the given lines and status doc. */
  async function runsDir(name: string, rows: string[], status?: string | null): Promise<string> {
    const dir = join(home, name);
    await mkdir(join(dir, 'watch'), { recursive: true });
    await writeFile(join(dir, 'watch', 'release-tamper-check.launchd.log'), rows.join('\n') + '\n');
    if (status !== undefined && status !== null) {
      await writeFile(join(dir, 'watch', 'release-tamper-status.json'), status);
    }
    return dir;
  }

  it('emits a check-failed item enriched by the status snapshot reasons', async () => {
    const dir = await runsDir('runs-fail', series(FAIL, RELEASE_TAMPER_MIN_DAYS, RELEASE_TAMPER_MIN_FAILS), FAIL_STATUS);
    const items = await releaseTamperBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'release-tamper' });
    expect(item!.id).toMatch(/^fleet-release-tamper-[0-9a-f]{16}$/);
    expect(item!.title).toContain('tamper');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item!.prompt).toContain('watch/release-tamper-check.launchd.log');
    expect(item!.prompt).toContain('ok=False');
    expect(item!.prompt).toContain('release-tamper-check.py');
    expect(item!.prompt).toContain('sha-mismatch');
    expect(item!.prompt).toContain('unlisted-file');
    expect(item!.prompt).toContain('a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2');
    expect(item!.prompt).toContain('no-change');
    expect(item!.prompt).not.toContain('lower bound');
  });

  it('emits a status-stale item when verdicts recur beside a missing status file', async () => {
    const dir = await runsDir('runs-nostatus', series(OK, RELEASE_TAMPER_MIN_DAYS, RELEASE_TAMPER_MIN_FAILS), null);
    const items = await releaseTamperBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item!.title).toContain('status');
    expect(item!.prompt).toContain('missing');
    expect(item!.prompt).toContain('write_status');
    expect(validBacklogItem(item)).not.toBeNull();
  });

  it('emits a status-stale item when checked_at stops keeping up with verdict stamps', async () => {
    const dir = await runsDir(
      'runs-lag',
      series(OK, RELEASE_TAMPER_MIN_DAYS, RELEASE_TAMPER_MIN_FAILS),
      statusDoc({ checked_at: checkedAt(RELEASE_TAMPER_WINDOW_MS + DAY) }),
    );
    const items = await releaseTamperBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('status');
    expect(items[0]!.prompt).toContain('checked_at');
    expect(items[0]!.prompt).toContain('write_status');
  });

  it('emits both cells when failures recur and the status artifact is unusable', async () => {
    const dir = await runsDir('runs-both', series(FAIL, RELEASE_TAMPER_MIN_DAYS, RELEASE_TAMPER_MIN_FAILS), 'not json');
    const items = await releaseTamperBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items).toHaveLength(2);
    expect(new Set(items.map((i) => i.id)).size).toBe(2);
    const titles = items.map((i) => i.title).join(' ');
    expect(titles).toContain('tamper');
    expect(titles).toContain('status');
  });

  it('emits nothing for missing evidence, another repository, or below-bar verdicts', async () => {
    expect(await releaseTamperBacklogItems({ repo: 'ashlrai/phantom', runsDir: join(home, 'nope'), now: NOW })).toEqual([]);
    const empty = await runsDir('runs-empty', [], statusDoc());
    expect(await releaseTamperBacklogItems({ repo: 'ashlrai/phantom', runsDir: empty, now: NOW })).toEqual([]);

    // A couple of adverse verdicts is an ordinary bad stretch, not recurring evidence.
    const quiet = [FAIL(3_600_000), OK(7_200_000)];
    const dirQuiet = await runsDir('runs-quiet', quiet, statusDoc());
    expect(await releaseTamperBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirQuiet, now: NOW })).toEqual([]);

    // Enough fails, one UTC day only.
    const oneDay = series(FAIL, 1, RELEASE_TAMPER_MIN_FAILS + 2);
    const dirOneDay = await runsDir('runs-oneday', oneDay, statusDoc());
    expect(await releaseTamperBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirOneDay, now: NOW })).toEqual([]);

    // Clean verdicts with a fresh status doc never emit.
    const clean = series(OK, RELEASE_TAMPER_MIN_DAYS, RELEASE_TAMPER_MIN_FAILS + 1);
    const dirClean = await runsDir('runs-clean', clean, statusDoc());
    expect(await releaseTamperBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirClean, now: NOW })).toEqual([]);

    expect(await releaseTamperBacklogItems({ repo: 'ashlrai/lexicon', runsDir: dirQuiet, now: NOW })).toEqual([]);
    expect(await releaseTamperBacklogItems({ repo: '', runsDir: dirQuiet, now: NOW })).toEqual([]);
  });

  it('honours the journalPath/statusPath overrides and the item limit', async () => {
    const rows = series(FAIL, RELEASE_TAMPER_MIN_DAYS, RELEASE_TAMPER_MIN_FAILS);
    const dir = await runsDir('runs-limit', rows, FAIL_STATUS);
    const journal = join(dir, 'watch', 'release-tamper-check.launchd.log');
    const status = join(dir, 'watch', 'release-tamper-status.json');
    const direct = await releaseTamperBacklogItems({ repo: 'ashlrai/phantom', journalPath: journal, statusPath: status, now: NOW });
    expect(direct).toHaveLength(1);
    const limited = await releaseTamperBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW, limit: 1 });
    expect(limited).toHaveLength(1);
  });

  it('derives stable ids so a refresh re-adds nothing', async () => {
    const dir = await runsDir('runs-stable', series(FAIL, RELEASE_TAMPER_MIN_DAYS, RELEASE_TAMPER_MIN_FAILS), FAIL_STATUS);
    const opts = { repo: 'ashlrai/phantom', runsDir: dir, now: NOW };
    const first = await releaseTamperBacklogItems(opts);
    const second = await releaseTamperBacklogItems(opts);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first.every((i) => validBacklogItem(i) !== null)).toBe(true);
  });

  it('states truncation as a lower bound in every prompt', async () => {
    const rows = series(FAIL, RELEASE_TAMPER_MIN_DAYS, RELEASE_TAMPER_MIN_FAILS);
    // Pad the journal past the 4 MiB tail so the read reports truncated.
    const padText = 'x'.repeat(5 * 1024 * 1024);
    const dir = await runsDir('runs-trunc', [], FAIL_STATUS);
    await writeFile(join(dir, 'watch', 'release-tamper-check.launchd.log'), padText + '\n' + rows.join('\n') + '\n');
    const items = await releaseTamperBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: NOW });
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((i) => i.prompt.includes('lower bound'))).toBe(true);
  });

  it('appends release-tamper items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW_MS);
    try {
      const runs = join(home, '.ashlr-runs');
      await mkdir(join(runs, 'watch'), { recursive: true });
      await writeFile(join(runs, 'watch', 'release-tamper-check.launchd.log'), series(FAIL, RELEASE_TAMPER_MIN_DAYS, RELEASE_TAMPER_MIN_FAILS).join('\n') + '\n');
      await writeFile(join(runs, 'watch', 'release-tamper-status.json'), FAIL_STATUS);
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      const tamperItems = first.items.filter((i) => i.id.startsWith('fleet-release-tamper-'));
      expect(tamperItems).toHaveLength(1);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(tamperItems)).toBe(1);
      const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-release-tamper-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-release-tamper-'))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
