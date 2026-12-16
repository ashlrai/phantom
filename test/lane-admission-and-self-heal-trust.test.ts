import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  dispatcherAdmissionHeadroom,
  laneLaunchTarget,
  validDispatcherAdmissionDecision,
} from '../src/core/fleet/lane-launch-target.js';
import { readLedgerLines } from '../src/core/fleet/ledger-lines.js';
import { ownerDisplayName } from '../src/core/owner-display.js';
import {
  isActionableSelfHealFailureText,
  isActionableSelfHealItem,
  isTrustedCaptureRepairItem,
  isTrustedDiagnosticResliceItem,
  isTrustedGeneratedRepairItem,
  isTrustedProposalRepairItem,
  SELF_HEAL_ITEM_MAX_AGE_MS,
} from '../src/core/fleet/self-heal-trust.js';
import type { WorkItem } from '../src/core/types/backlog.js';

describe('laneLaunchTarget', () => {
  it('never exceeds the configured target and keeps it when the reading is absent', () => {
    expect(laneLaunchTarget(5, 2)).toBe(2);
    expect(laneLaunchTarget(5, 9)).toBe(5);
    expect(laneLaunchTarget(5, null)).toBe(5);
    expect(laneLaunchTarget(5, undefined)).toBe(5);
    expect(laneLaunchTarget(5, 0)).toBe(0);
  });
});

describe('dispatcher admission', () => {
  it('accepts legacy records without verdict fields and requires present fields to agree', () => {
    expect(validDispatcherAdmissionDecision(undefined, undefined)).toBe(true);
    expect(validDispatcherAdmissionDecision(undefined, 'stop')).toBe(true);
    expect(validDispatcherAdmissionDecision(undefined, 'maybe')).toBe(false);
    expect(validDispatcherAdmissionDecision(true, 'admit')).toBe(true);
    expect(validDispatcherAdmissionDecision(false, 'stop')).toBe(true);
    expect(validDispatcherAdmissionDecision(true, 'stop')).toBe(false);
    expect(validDispatcherAdmissionDecision(false, 'admit')).toBe(false);
    expect(validDispatcherAdmissionDecision('yes', undefined)).toBe(false);
  });

  it('reports remaining slots for an admitting snapshot of this tick', () => {
    expect(dispatcherAdmissionHeadroom({ ts: 't1', cap: 10, running: 4, admit: true, decision: 'admit' }, 't1')).toBe(6);
    expect(dispatcherAdmissionHeadroom({ cap: 3, running: 5 }, 't1')).toBe(0);
  });

  it('reports zero headroom when the dispatcher stopped admission, whatever the counts say', () => {
    expect(dispatcherAdmissionHeadroom({ cap: 10, running: 1, admit: false, decision: 'stop' }, 't')).toBe(0);
    expect(dispatcherAdmissionHeadroom({ cap: 10, running: 1, gate_reason: 'quota' }, 't')).toBe(0);
    expect(dispatcherAdmissionHeadroom({ running: 1, admit: false }, 't')).toBe(0);
    expect(dispatcherAdmissionHeadroom({ cap: 10, running: 1, gate_reason: '   ' }, 't')).toBe(9);
  });

  it('returns null for stale, malformed or contradictory snapshots', () => {
    expect(dispatcherAdmissionHeadroom({ ts: 'old', cap: 10, running: 1 }, 'new')).toBeNull();
    expect(dispatcherAdmissionHeadroom(null, 't')).toBeNull();
    expect(dispatcherAdmissionHeadroom([], 't')).toBeNull();
    expect(dispatcherAdmissionHeadroom('x', 't')).toBeNull();
    expect(dispatcherAdmissionHeadroom({ cap: 10, running: 1, admit: true, decision: 'stop' }, 't')).toBeNull();
    expect(dispatcherAdmissionHeadroom({ cap: -1, running: 1 }, 't')).toBeNull();
    expect(dispatcherAdmissionHeadroom({ cap: 1.5, running: 1 }, 't')).toBeNull();
    expect(dispatcherAdmissionHeadroom({ cap: '10', running: 1 }, 't')).toBeNull();
    expect(dispatcherAdmissionHeadroom({}, 't')).toBeNull();
  });
});

describe('ownerDisplayName', () => {
  it('uses a trimmed, plain, short name and otherwise falls back to "the owner"', () => {
    expect(ownerDisplayName('  Ada Lovelace ')).toBe('Ada Lovelace');
    expect(ownerDisplayName('')).toBe('the owner');
    expect(ownerDisplayName('   ')).toBe('the owner');
    expect(ownerDisplayName(42)).toBe('the owner');
    expect(ownerDisplayName(undefined)).toBe('the owner');
    expect(ownerDisplayName('x'.repeat(121))).toBe('the owner');
    expect(ownerDisplayName('x'.repeat(120))).toBe('x'.repeat(120));
  });

  it('rejects names carrying control, format or line-separator characters', () => {
    for (const bad of ['Ada\nLovelace', 'Ada‮Lovelace', 'Ada​Lovelace', 'Ada Lovelace', 'Ada\u001b[31m']) {
      expect(ownerDisplayName(bad)).toBe('the owner');
    }
  });
});

describe('readLedgerLines', () => {
  const roots: string[] = [];
  afterEach(async () => { await Promise.all(roots.splice(0).map(r => rm(r, { recursive: true, force: true }))); });
  const tmp = async (): Promise<string> => { const d = await mkdtemp(join(tmpdir(), 'ledger-lines-')); roots.push(d); return d; };

  it('delivers every line of a regular file (CRLF included) and reports success', async () => {
    const dir = await tmp();
    const file = join(dir, 'l.jsonl');
    await writeFile(file, 'a\r\nb\n\nc');
    const seen: string[] = [];
    expect(await readLedgerLines(file, l => seen.push(l))).toBe(true);
    expect(seen).toEqual(['a', 'b', '', 'c']);
  });

  it('reports failure for a missing path, a directory and a symlink', async () => {
    const dir = await tmp();
    const file = join(dir, 'l.jsonl');
    await writeFile(file, 'x\n');
    await mkdir(join(dir, 'd'));
    await symlink(file, join(dir, 'link'));
    const seen: string[] = [];
    expect(await readLedgerLines(join(dir, 'nope'), l => seen.push(l))).toBe(false);
    expect(await readLedgerLines(join(dir, 'd'), l => seen.push(l))).toBe(false);
    expect(await readLedgerLines(join(dir, 'link'), l => seen.push(l))).toBe(false);
    expect(seen).toEqual([]);
  });
});

const NOW = Date.parse('2026-12-16T00:00:00Z');
const ISO = (offsetMs: number): string => new Date(NOW - offsetMs).toISOString();
function item(over: Partial<WorkItem>): WorkItem {
  return {
    id: 'repo:x:000000000000', repo: '/r', source: 'self', title: '', detail: '', value: 3, effort: 3,
    score: 1, ts: ISO(1000), tags: [], ...over,
  } as WorkItem;
}
const HEX = 'abcdef012345';

const reslice = (o: Partial<WorkItem> = {}): WorkItem => item({
  id: `r:proposal-repair-nodiff:${HEX}`,
  tags: ['proposal-repair', 'diagnostic-reslice', 'dispatch-no-diff-reslice'],
  detail: 'Diagnostic reslice: x\nOriginal work item: y\nDispatch outcome: empty-diff\nAction: reslice',
  ...o,
});
const capture = (o: Partial<WorkItem> = {}): WorkItem => item({
  id: `r:proposal-repair-capture:${HEX}`,
  tags: ['self-heal', 'proposal-repair', 'dispatch-capture-repair', 'capture-gate'],
  detail: 'Dispatch capture repair: x\nOriginal work item: y\nDispatch outcome: gate-blocked\nDiff metadata: files=2\nFailure: z\nProduce a fresh complete fix',
  ...o,
});
const proposal = (o: Partial<WorkItem> = {}): WorkItem => item({
  id: `r:proposal-repair:${HEX}`,
  tags: ['self-heal', 'proposal-repair', 'verify'],
  detail: 'Proposal repair: a\nProposal: b\nOriginal work item: c\nProduce a fresh complete fix',
  ...o,
});

describe('trusted generated repair items', () => {
  it('recognise each well-formed generated shape, and the union accepts all three', () => {
    expect(isTrustedDiagnosticResliceItem(reslice())).toBe(true);
    expect(isTrustedCaptureRepairItem(capture())).toBe(true);
    expect(isTrustedProposalRepairItem(proposal())).toBe(true);
    for (const i of [reslice(), capture(), proposal()]) expect(isTrustedGeneratedRepairItem(i)).toBe(true);
  });

  it('never trust an item that did not come from the self scanner', () => {
    for (const [fn, make] of [
      [isTrustedDiagnosticResliceItem, reslice], [isTrustedCaptureRepairItem, capture], [isTrustedProposalRepairItem, proposal],
    ] as const) {
      expect(fn(make({ source: 'todo' as WorkItem['source'] }))).toBe(false);
    }
  });

  it('require the exact id shape (12 hex digits, right kind)', () => {
    expect(isTrustedDiagnosticResliceItem(reslice({ id: 'r:proposal-repair-nodiff:abc' }))).toBe(false);
    expect(isTrustedCaptureRepairItem(capture({ id: `r:proposal-repair-capture:${HEX}0` }))).toBe(false);
    expect(isTrustedProposalRepairItem(proposal({ id: `r:proposal-repair:${'g'.repeat(12)}` }))).toBe(false);
    expect(isTrustedProposalRepairItem(proposal({ id: `r:proposal-repair-capture:${HEX}` }))).toBe(false);
    expect(isTrustedCaptureRepairItem(capture({ id: `r:proposal-repair:${HEX}` }))).toBe(false);
  });

  it('require every tag and every marker line in the body', () => {
    for (const t of reslice().tags) expect(isTrustedDiagnosticResliceItem(reslice({ tags: reslice().tags.filter(x => x !== t) }))).toBe(false);
    for (const t of capture().tags) expect(isTrustedCaptureRepairItem(capture({ tags: capture().tags.filter(x => x !== t) }))).toBe(false);
    for (const t of proposal().tags) expect(isTrustedProposalRepairItem(proposal({ tags: proposal().tags.filter(x => x !== t) }))).toBe(false);
    expect(isTrustedDiagnosticResliceItem(reslice({ detail: 'Diagnostic reslice: x\nOriginal work item: y\nAction: reslice' }))).toBe(false);
    expect(isTrustedCaptureRepairItem(capture({ detail: capture().detail.replace('Failure: z\n', '') }))).toBe(false);
    expect(isTrustedProposalRepairItem(proposal({ detail: proposal().detail.replace('Proposal: b\n', '') }))).toBe(false);
  });

  it('treat a missing tags array as no tags instead of throwing', () => {
    expect(isTrustedProposalRepairItem(proposal({ tags: undefined as unknown as string[] }))).toBe(false);
  });

  it('accept a capture repair with no diff metadata only when the failure text is actionable', () => {
    const noMeta = (failure: string): WorkItem => capture({
      detail: `Dispatch capture repair: x\nOriginal work item: y\nDispatch outcome: proposal-capture-error\nFailure: ${failure}\nProduce a fresh complete fix`,
    });
    expect(isTrustedCaptureRepairItem(noMeta('src/a.ts:10:2 error expected string'))).toBe(true);
    expect(isTrustedCaptureRepairItem(noMeta('something odd happened'))).toBe(false);
  });
});

describe('isActionableSelfHealFailureText', () => {
  it('accepts real compiler, test and panic output', () => {
    for (const t of [
      'error TS2322: Type string is not assignable',
      'src/foo.ts:12:3 - error something',
      'FAIL test/a.test.ts',
      'AssertionError: expected 1 to be 2',
      "thread 'main' panicked at src/lib.rs",
    ]) expect(isActionableSelfHealFailureText(t)).toBe(true);
  });

  it('rejects empty text, plain prose and environment noise even when it mentions an error', () => {
    for (const t of ['', '   ', 'all good', 'ENOENT: no such file, error TS2322', 'process killed after TypeError', 'ok 1 - passes', 'TAP version 13\nFAIL x']) {
      expect(isActionableSelfHealFailureText(t)).toBe(false);
    }
  });
});

describe('isActionableSelfHealItem', () => {
  const failing = (o: Partial<WorkItem> = {}): WorkItem =>
    item({ tags: ['self-heal'], detail: 'error TS2322: bad', ...o });

  it('needs the self-heal tag and a recent, non-future timestamp', () => {
    expect(isActionableSelfHealItem(failing(), { nowMs: NOW })).toBe(true);
    expect(isActionableSelfHealItem(failing({ tags: [] }), { nowMs: NOW })).toBe(false);
    expect(isActionableSelfHealItem(failing({ ts: 'garbage' }), { nowMs: NOW })).toBe(false);
    expect(isActionableSelfHealItem(failing({ ts: ISO(-60_000) }), { nowMs: NOW })).toBe(false);
  });

  it('expires after the max age, which can be overridden', () => {
    expect(isActionableSelfHealItem(failing({ ts: ISO(SELF_HEAL_ITEM_MAX_AGE_MS) }), { nowMs: NOW })).toBe(true);
    expect(isActionableSelfHealItem(failing({ ts: ISO(SELF_HEAL_ITEM_MAX_AGE_MS + 1) }), { nowMs: NOW })).toBe(false);
    expect(isActionableSelfHealItem(failing({ ts: ISO(5000) }), { nowMs: NOW, maxAgeMs: 1000 })).toBe(false);
  });

  it('accepts trusted reslice and capture repairs without failure text, but not a bare proposal repair', () => {
    expect(isActionableSelfHealItem(reslice({ tags: [...reslice().tags, 'self-heal'] }), { nowMs: NOW })).toBe(true);
    expect(isActionableSelfHealItem(capture(), { nowMs: NOW })).toBe(true);
    expect(isActionableSelfHealItem(proposal(), { nowMs: NOW })).toBe(false);
  });

  it('rejects a self-heal item whose text is noise', () => {
    expect(isActionableSelfHealItem(failing({ detail: 'command not found: tsc' }), { nowMs: NOW })).toBe(false);
  });
});
