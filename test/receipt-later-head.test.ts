/**
 * receipt.v1 later[] signed newest-entry anchor (HEAD): deleting the newest
 * entry is detected; a missing HEAD is reported as unanchored, never as
 * tip-verified. Hermetic HOME; keys generated at runtime.
 */
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendReceiptLater, emitReceiptV1, readReceiptV1, receiptsDir } from '../src/core/receipt/receipt-store.js';
import type { ReceiptV1Body } from '../src/core/receipt/receipt-v1.js';
import { cmdFleetReceipt } from '../src/cli/receipt.js';

const origHome = process.env.HOME;
let tmpHome: string;
beforeEach(() => { tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ashlr-receipt-head-')); process.env.HOME = tmpHome; });
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(tmpHome, { recursive: true, force: true }); process.env.HOME = origHome; });

const OID = (): string => randomBytes(20).toString('hex');
function body(runId: string): ReceiptV1Body {
  return {
    schema: 'receipt.v1', run_id: runId, created_at: '2026-10-25T06:00:00Z', repo: 'ashlrai/phantom', base_oid: null, head_oid: null,
    identity: { engine: 'aider', seat: null, locus_pin_id: null, locus_observed: false },
    secrets: { initialized: null, status_schema: null, wrap: null, preflight: { verdict: null, exit: null }, injected_names_count: null, injected_names_digest: null,
      audit: { enabled: null, chain_verified: null, first_seq: null, last_seq: null } },
    spend: { tokens_in: null, tokens_out: null, acu: null, wall_ms: 10 },
    change: { diff_sha256: null, files_touched: 1, lines: 2, outside_grant_scope: [], grant_digest: null },
    approvals: [], efficiency: null, outcome: { execution: 'producer-succeeded' }, later: [],
  };
}
const dir = (run: string) => path.join(receiptsDir(), `${run}.later`);
const headFile = (run: string) => path.join(dir(run), 'HEAD.json');
function seed(run: string, n: number): void {
  expect(emitReceiptV1(body(run)).ok).toBe(true);
  for (let i = 0; i < n; i++) expect(appendReceiptLater(run, 'merge', { merge_oid: OID(), pr_number: i + 1, method: 'squash', merged_at: '2026-10-25T07:00:00Z' }).ok).toBe(true);
}

describe('receipt later[] HEAD anchor', () => {
  it('no entries: anchor none, no HEAD file', () => {
    seed('r0', 0);
    expect(readReceiptV1('r0')).toMatchObject({ ok: true, anchor: 'none' });
    expect(fs.existsSync(headFile('r0'))).toBe(false);
  });

  it('each append re-anchors HEAD at the tip, written 0600', () => {
    seed('r1', 3);
    expect(readReceiptV1('r1')).toMatchObject({ ok: true, anchor: 'verified' });
    const h = JSON.parse(fs.readFileSync(headFile('r1'), 'utf8'));
    expect(h).toMatchObject({ schema: 'receipt.v1.later-head', run_id: 'r1', count: 3 });
    if (process.platform !== 'win32') expect(fs.statSync(headFile('r1')).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(dir('r1')).filter((n) => n.startsWith('.tmp-'))).toEqual([]);
  });

  it('deleting the newest entry is detected (later-truncated), and appends refuse', () => {
    seed('r2', 3);
    fs.unlinkSync(path.join(dir('r2'), '02.json'));
    expect(readReceiptV1('r2')).toEqual({ ok: false, reason: 'later-truncated' });
    expect(appendReceiptLater('r2', 'ci', { conclusion: 'success' })).toEqual({ ok: false, reason: 'receipt-not-verified' });
  });

  it('deleting every entry is detected too', () => {
    seed('r3', 1);
    fs.unlinkSync(path.join(dir('r3'), '00.json'));
    expect(readReceiptV1('r3')).toEqual({ ok: false, reason: 'later-truncated' });
  });

  it('a HEAD from another chain state, edited, or replayed from another run fails closed', () => {
    seed('r4', 2);
    const old = fs.readFileSync(headFile('r4'), 'utf8');
    appendReceiptLater('r4', 'ci', { conclusion: 'success' });
    appendReceiptLater('r4', 'ci', { conclusion: 'failure' });
    fs.writeFileSync(headFile('r4'), old); // stale by two: neither verified nor lagging
    expect(readReceiptV1('r4')).toEqual({ ok: false, reason: 'later-head-mismatch' });
    const h = JSON.parse(old); h.count = 4;
    fs.writeFileSync(headFile('r4'), JSON.stringify(h));
    expect(readReceiptV1('r4')).toEqual({ ok: false, reason: 'later-head-invalid' });
    seed('r5', 4);
    fs.copyFileSync(headFile('r5'), headFile('r4'));
    expect(readReceiptV1('r4')).toEqual({ ok: false, reason: 'later-head-invalid' });
    fs.writeFileSync(headFile('r4'), '{not json');
    expect(readReceiptV1('r4')).toEqual({ ok: false, reason: 'later-head-invalid' });
  });

  it('HEAD one behind (crash between link and rewrite) reads as lagging; the next append re-anchors', () => {
    seed('r6', 2);
    const behind = fs.readFileSync(headFile('r6'), 'utf8');
    appendReceiptLater('r6', 'ci', { conclusion: 'success' });
    fs.writeFileSync(headFile('r6'), behind);
    expect(readReceiptV1('r6')).toMatchObject({ ok: true, anchor: 'lagging' });
    appendReceiptLater('r6', 'ci', { conclusion: 'failure' });
    expect(readReceiptV1('r6')).toMatchObject({ ok: true, anchor: 'verified' });
  });

  it('missing HEAD with entries is unanchored (reported, not tip-verified); the next append anchors it', async () => {
    seed('r7', 2);
    fs.unlinkSync(headFile('r7'));
    expect(readReceiptV1('r7')).toMatchObject({ ok: true, anchor: 'unanchored' });
    let buf = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((c: string | Uint8Array) => { buf += String(c); return true; });
    await cmdFleetReceipt(['verify', 'r7']);
    expect(buf).toContain('tip NOT anchored');
    appendReceiptLater('r7', 'ci', { conclusion: 'success' });
    expect(readReceiptV1('r7')).toMatchObject({ ok: true, anchor: 'verified' });
  });

  it('a symlinked HEAD fails closed', () => {
    if (process.platform === 'win32') return;
    seed('r8', 1);
    const real = path.join(tmpHome, 'elsewhere.json');
    fs.renameSync(headFile('r8'), real);
    fs.symlinkSync(real, headFile('r8'));
    expect(readReceiptV1('r8')).toEqual({ ok: false, reason: 'later-head-invalid' });
  });
});
