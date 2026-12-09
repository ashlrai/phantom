import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  claimedRequestHashes, DUPLICATE_REQUEST, readReadyDuplicateRequests, requestHash,
} from '../src/core/fleet/duplicate-request.js';
import { currentUnfed } from '../src/core/fleet/unfed-capacity.js';
import {
  derivedRowCodes, marketContext, marketLaneView, parseReadyMarketRows, readyMarketLine,
} from '../src/core/fleet/unfed-market.js';

const NOW_MS = Date.parse('2026-11-26T12:00:00Z');
const READY = 'RQ-T-1\tphantom\tclaude\twork\t/runs/queue/prompts/RQ-T-1.md\n'
  + 'RQ-T-2\tphantom\tdevin\tmid\t/runs/queue/prompts/RQ-T-2.md\n'
  + 'RQ-T-3\tphantom\tcodex-personal\tfast\t/runs/queue/prompts/RQ-T-3.md\n';

const line = (row: Record<string, unknown>): string => JSON.stringify(row);

describe('requestHash', () => {
  // Every expected digest was computed by running contrib/mac/launch_precheck.py
  // request_hash on the same inputs — the port must match byte for byte.
  const vectors: [string, string, string, string | null][] = [
    ['RQ-T-1', 'phantom',
      'Job RQ-T-1 (pool claude, tier work, repo phantom). Task from the Ashlr router queue, verbatim:\n\n'
      + 'RQ-T-1 (P1, pool=codex, tier=fast, repo=phantom, size<=40): Fix the bug in src/foo.ts carefully\n',
      'fee8438bafae16b3885c6c74d3076cae58f5c6f1e97e3324942a95e37332998b'],
    ['RQ-T-1', 'phantom',
      'prelude text\nRQ-T-1 (P2, size<=10, pool=devin): Different task body entirely here\ntrailer\n',
      'f0a0d491a63d88a5f31164d9889f0e221fe69dea37d5f5517df2854ce86d3df6'],
    ['RQ-T-2', 'ashlr-plugin',
      'RQ-T-2 (work, needs=gh): Implement the feature request now please\n',
      'ced9c450a8c898308154f58a5475a4038f58be0c9ad13c7e2c511a84dee36a6c'],
    ['RQ-FIXUP-phantom-1234', 'phantom',
      'RQ-FIXUP-phantom-1234 (P1): repair the failing check on PR 1234 now\n',
      '057c4d8211bf2d1da36432ec2570c7ac3c4f6357e31e57f654a88311ad2ef866'],
    ['RQ-REBASE-locus-77-ab12cd3', 'locus',
      'Job RQ-REBASE-locus-77-ab12cd3 (pool x, tier y, repo locus). Task from the Ashlr router queue, verbatim:\n\n'
      + 'RQ-REBASE-locus-77-ab12cd3 (P2, repo=other): rebase the locus work now\n',
      'b7357c0536b16b4e962a21b5c67ebbf1dec05257737fde11a46226fe919a80f1'],
    ['RQ-DRAIN-PHX-REB-12', 'phantom',
      'Job RQ-DRAIN-PHX-REB-12 (pool x, tier y, repo z). Task from the Ashlr router queue, verbatim:\n\n'
      + 'RQ-DRAIN-PHX-REB-12 (P2): rebase the phantom reb work now\n',
      '10cd94868588f3b823f419bdd4cca0a1415a95a00507ffee839c09088b54c1db'],
    ['RQ-T-3', 'phantom', 'RQ-T-3 (): exactly sixteen chars\n',
      '3f4ed89c87e301eba3fa12cd24e17a6ea2cf29f48c8286250581a4912334697c'],
    // ensure_ascii escapes non-ASCII as \uXXXX / surrogate pairs; astral
    // characters count once against the 16-char bound (the u flag).
    ['RQ-T-4', 'phantom',
      'RQ-T-4 (attrs): text with unicode café and emoji 😀 inside\n',
      '92053dda54862a75643754f7d2fed702fb7e05c02ed505b8427fd7a83cfac60d'],
    ['RQ-T-5', 'phantom',
      'two lines\nRQ-T-5 (a): first task line here ok\nRQ-T-5 (b): second task line here ok\n',
      null],
    ['RQ-T-6', 'phantom', 'RQ-T-6 (a): short\n', null],
    ['RQ-T-7', '', 'RQ-T-7 (P1): task for empty repo cell hash\n',
      '2aaf9f27004097d4caffbabef84ad26106023da7636484d1172002f9d9ed29f9'],
    ['RQ-T-8', 'phantom',
      'lead\nJob RQ-T-8 (pool claude, tier work, repo phantom). Task from the Ashlr router queue, verbatim:\n\n'
      + 'RQ-T-8 (x): boilerplate strip test case here\n',
      'a5187f7c51279024db88ed7c97a8409a2e92a2a465bc5eab47740b5692dd0bae'],
    // repo=/tier= with empty values and uppercase POOL= stay attrs; P01
    // drops as a priority token; attrs sort before hashing.
    ['RQ-T-9', 'phantom',
      'RQ-T-9 (repo=, POOL=x, P, P01, p2, tier=, size<=5): attr edge cases for the hash check\n',
      '0de35f67cc037ff243f6b127763c2ccb5d224cf41350219a3f15cd8117555db9'],
    ['RQ-T-10', 'phantom',
      'RQ-T-10 (b, a, c): unsorted attrs get sorted before hashing here\n',
      'acd1fdb023cb3a14cceb535b5a1a5fe59229b0f92c3201267868fbf3a28e6105'],
    // The task-line search is line-anchored: a job id mid-line is not a task.
    ['RQ-T-11', 'phantom', 'prefix-only-no-newline RQ-T-11 (x): task text that continues\n', null],
    ['RQ-T-12', 'phantom', 'RQ-T-12 (x): leading spaces            in text matter here\n',
      'd708c2342c03068d42ad914e4eec39f4bbe2de325938b078c87c8842baf7796d'],
  ];
  it.each(vectors)('matches launch_precheck.request_hash for %s', (job, repo, prompt, want) => {
    expect(requestHash(job, repo, prompt)).toBe(want);
  });

  it('returns null for an empty prompt and a missing task line', () => {
    expect(requestHash('RQ-T-1', 'phantom', '')).toBeNull();
    expect(requestHash('RQ-T-1', 'phantom', 'no task line here\n')).toBeNull();
  });

  it('is job-id independent — that is what makes it a duplicate detector', () => {
    // The id selects the task line and feeds repair_target, but never enters
    // the payload: two job ids over identical request bodies hash alike.
    const a = requestHash('RQ-T-1', 'phantom',
      'RQ-T-1 (P1): identical request body for the dedupe check\n');
    const b = requestHash('RQ-T-2', 'phantom',
      'RQ-T-2 (P1): identical request body for the dedupe check\n');
    expect(a).not.toBeNull();
    expect(a).toBe(b);
  });
});

describe('claimedRequestHashes', () => {
  const owners = new Set(['RQ-OWNER', 'RQ-OTHER']);

  it('maps each claimed hash to its owner, last claim row winning', () => {
    const jobs = claimedRequestHashes([
      // dispatchd's {row['job']: row} fold keeps each job's LAST claim row
      // wholesale: the hashless and [h1,h2] claims are superseded by [h3].
      line({ event: 'claim', job: 'RQ-OWNER' }),
      line({ event: 'claim', job: 'RQ-OWNER', request_hashes: ['h1', 'h2'] }),
      line({ event: 'claim', job: 'RQ-OWNER', request_hashes: ['h3'] }),
      line({ event: 'claim', job: 'RQ-OTHER', request_hashes: ['h4', 7, null] }),
      line({ event: 'claim', job: 'RQ-NOT-OWNER', request_hashes: ['h5'] }),
      line({ event: 'launch', job: 'RQ-OWNER', request_hashes: ['h6'] }),
    ].join('\n'), owners);
    // Non-list request_hashes and non-string entries contribute nothing,
    // and only event=='claim' rows count — a launch row's hashes do not.
    expect(jobs.get('h3')).toBe('RQ-OWNER');
    expect(jobs.get('h4')).toBe('RQ-OTHER');
    expect(jobs.has('h1')).toBe(false);
    expect(jobs.has('h2')).toBe(false);
    expect(jobs.has('h5')).toBe(false);
    expect(jobs.has('h6')).toBe(false);
    expect(jobs.size).toBe(2);
  });

  it('a last claim row without hashes releases the owner\'s earlier claims', () => {
    const jobs = claimedRequestHashes([
      line({ event: 'claim', job: 'RQ-OWNER', request_hashes: ['h1'] }),
      line({ event: 'claim', job: 'RQ-OWNER' }),
    ].join('\n'), owners);
    expect(jobs.size).toBe(0);
  });

  it('lets a later owner overwrite a shared hash, like dict.update', () => {
    const jobs = claimedRequestHashes([
      line({ event: 'claim', job: 'RQ-OWNER', request_hashes: ['shared'] }),
      line({ event: 'claim', job: 'RQ-OTHER', request_hashes: ['shared'] }),
    ].join('\n'), owners);
    expect(jobs.get('shared')).toBe('RQ-OTHER');
  });

  it('skips malformed lines and non-record rows', () => {
    const jobs = claimedRequestHashes([
      'not json',
      '42',
      line({ event: 'claim', job: 'RQ-OWNER', request_hashes: 'h1' }),
      line({ event: 'claim', job: 'RQ-OWNER', request_hashes: ['ok'] }),
    ].join('\n'), owners);
    expect([...jobs.entries()]).toEqual([['ok', 'RQ-OWNER']]);
  });
});

describe('readReadyDuplicateRequests', () => {
  const PROMPT = 'Job RQ-T-1 (pool claude, tier work, repo phantom). Task from the Ashlr router queue, verbatim:\n\n'
    + 'RQ-T-1 (P1, pool=codex, tier=fast, repo=phantom, size<=40): Fix the bug in src/foo.ts carefully\n';
  // request_hash is job-id independent — the id only selects which line is
  // the task and feeds repair_target — so a re-queued duplicate under any
  // job id carries the same request identity. The claim row records
  // request_hashes verbatim, so it holds the digest the ready row's own
  // prompt produces.
  const dupHash = requestHash('RQ-T-1', 'phantom', PROMPT)!;
  const jobsLedger = (hashes: unknown) => [
    line({ event: 'claim', job: 'RQ-OWNER', launch_dedupe: true, request_hashes: hashes }),
    line({ event: 'launch', job: 'RQ-OWNER' }),
  ].join('\n');
  const io = (bodies: Record<string, string>) => ({
    readPrompt: async (path: string) => bodies[path] ?? '',
  });

  it('returns undefined without ready text or a jobs ledger', async () => {
    await expect(readReadyDuplicateRequests(null, null, jobsLedger([dupHash]))).resolves.toBeUndefined();
    await expect(readReadyDuplicateRequests(READY, null, null)).resolves.toBeUndefined();
  });

  it('names the owner whose live claim holds the row\'s request hash', async () => {
    const dup = await readReadyDuplicateRequests(READY, null, jobsLedger([dupHash]), {
      io: io({ '/runs/queue/prompts/RQ-T-1.md': PROMPT }),
    });
    expect(dup?.get('RQ-T-1')).toBe('RQ-OWNER');
    expect(dup?.has('RQ-T-2')).toBe(false);
    expect(dup?.has('RQ-T-3')).toBe(false);
  });

  it('requires the owner to still be an ACTIVE_LAUNCHES member', async () => {
    // A finished owner's claim keeps its request_hashes but releases the
    // attempt — dispatchd's request_owners excludes it, so the ready row
    // scores unmodelled rather than wrongly deferred.
    const released = [
      line({ event: 'claim', job: 'RQ-OWNER', launch_dedupe: true, request_hashes: [dupHash] }),
      line({ event: 'launch', job: 'RQ-OWNER' }),
      line({ event: 'finish', job: 'RQ-OWNER' }),
    ].join('\n');
    const dup = await readReadyDuplicateRequests(READY, null, released, {
      io: io({ '/runs/queue/prompts/RQ-T-1.md': PROMPT }),
    });
    expect(dup?.size).toBe(0);
  });

  it('keeps a self-owned hash in the map for the owner != j exception', async () => {
    const selfOwned = [
      line({ event: 'claim', job: 'RQ-T-1', launch_dedupe: true, request_hashes: [dupHash] }),
      line({ event: 'launch', job: 'RQ-T-1' }),
    ].join('\n');
    const dup = await readReadyDuplicateRequests(READY, null, selfOwned, {
      io: io({ '/runs/queue/prompts/RQ-T-1.md': PROMPT }),
    });
    expect(dup?.get('RQ-T-1')).toBe('RQ-T-1');
  });

  it('fails open per row when the prompt cell does not resolve', async () => {
    const dup = await readReadyDuplicateRequests(READY, null, jobsLedger([dupHash]), {
      io: io({}),
    });
    expect(dup?.size).toBe(0);
  });

  it('reads each distinct prompt cell once', async () => {
    const seen: string[] = [];
    const ready = READY + 'RQ-T-1\tphantom\tclaude\twork\t/runs/queue/prompts/RQ-T-1.md\n';
    await readReadyDuplicateRequests(ready, null, jobsLedger([dupHash]), {
      io: { readPrompt: async (path: string) => { seen.push(path); return ''; } },
    });
    expect(seen).toEqual(['/runs/queue/prompts/RQ-T-1.md', '/runs/queue/prompts/RQ-T-2.md', '/runs/queue/prompts/RQ-T-3.md']);
  });

  it('retains a leading UTF-8 BOM when hashing prompt files on disk to match dispatchd rd()', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'phantom-dup-bom-'));
    try {
      await mkdir(join(dir, 'queue', 'prompts'), { recursive: true });
      const promptPath = join(dir, 'queue', 'prompts', 'RQ-BOM-1.md');
      const body = 'Job RQ-BOM-1 (pool claude, tier work, repo phantom). Task from the Ashlr router queue, verbatim:\n\n'
        + 'RQ-BOM-1 (P1, size<=40): Fix the bug in src/foo.ts carefully\n';
      await writeFile(promptPath, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(body, 'utf8')]));
      const readyLine = `RQ-BOM-1\tphantom\tclaude\twork\t${promptPath}\n`;
      // Python's open(..., encoding='utf-8').read() retains '\uFEFF' in the hashed text.
      const bomHash = requestHash('RQ-BOM-1', 'phantom', `\uFEFF${body}`)!;
      const noBomHash = requestHash('RQ-BOM-1', 'phantom', body)!;
      expect(bomHash).not.toBe(noBomHash);
      const ledger = (hash: string) => [
        line({ event: 'claim', job: 'RQ-OWNER', launch_dedupe: true, request_hashes: [hash] }),
        line({ event: 'launch', job: 'RQ-OWNER' }),
      ].join('\n');
      // No io seam: the default probe must read the BOM'd file like rd() does.
      const dup = await readReadyDuplicateRequests(readyLine, null, ledger(bomHash));
      expect(dup?.get('RQ-BOM-1')).toBe('RQ-OWNER');
      const mismatched = await readReadyDuplicateRequests(readyLine, null, ledger(noBomHash));
      expect(mismatched?.has('RQ-BOM-1')).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('duplicate_request through the market replay', () => {
  const ctx = marketContext({ slots: '{}', nowMs: NOW_MS })!;
  const dups = new Map([['RQ-T-1', 'RQ-OWNER']]);
  const rowFor = (map: ReadonlyMap<string, string> | null = dups) =>
    parseReadyMarketRows(READY, null, null, null, null, null, null, null, null, map).rows;

  it('populates duplicateOwner from the map and leaves clean rows null', () => {
    const rows = rowFor();
    expect(rows[0]!.duplicateOwner).toBe('RQ-OWNER');
    expect(rows[1]!.duplicateOwner ?? null).toBeNull();
    expect(rows[2]!.duplicateOwner ?? null).toBeNull();
  });

  it('replaces deferred_after_selection on every lane view', () => {
    const [row] = rowFor();
    const view = marketLaneView('claude', 0, 2, false, ctx);
    expect(derivedRowCodes(row!, 'claude', view)).toEqual([DUPLICATE_REQUEST]);
    const personal = marketLaneView('codex-personal', 0, 2, false, ctx);
    expect(derivedRowCodes(row!, 'codex-personal', personal)).toEqual([DUPLICATE_REQUEST]);
  });

  it('keeps genuine market rejections beside the deferral', () => {
    const [row] = rowFor();
    const view = marketLaneView('codex-local', 0, 2, false, ctx);
    const codes = derivedRowCodes(row!, 'codex-local', view);
    expect(codes).toContain('tier_unavailable');
    expect(codes).toContain(DUPLICATE_REQUEST);
    expect(codes).not.toContain('deferred_after_selection');
  });

  it('splits around the dead-supply order like dispatchd', () => {
    // retired() drops before the duplicate check; RESULT/lease drops follow
    // it — so a retired row reports retired, a result_pr row reports the
    // duplicate deferral dispatchd would emit this tick.
    const retired = new Map([['RQ-T-1', 'retired']]);
    const [retiredRow] = parseReadyMarketRows(READY, null, null, null, null, null, retired, null, null, dups).rows;
    const view = marketLaneView('claude', 0, 2, false, ctx);
    expect(derivedRowCodes(retiredRow!, 'claude', view)).toEqual(['retired']);
    for (const code of ['result_pr', 'result_empty', 'batch_leased']) {
      const dead = new Map([['RQ-T-1', code]]);
      const [row] = parseReadyMarketRows(READY, null, null, null, null, null, dead, null, null, dups).rows;
      expect(derivedRowCodes(row!, 'claude', view)).toEqual([DUPLICATE_REQUEST]);
    }
  });

  it('never defers a job against itself', () => {
    const self = new Map([['RQ-T-1', 'RQ-T-1']]);
    const [row] = rowFor(self);
    const view = marketLaneView('claude', 0, 2, false, ctx);
    expect(derivedRowCodes(row!, 'claude', view)).toEqual(['deferred_after_selection']);
  });

  it('loses to active_attempt and wins over emptySkip, pacing and worktree', () => {
    const view = marketLaneView('claude', 0, 2, false, ctx);
    const active = new Set(['RQ-T-1']);
    const [activeRow] = parseReadyMarketRows(READY, null, null, null, null, null, null, null, active, dups).rows;
    expect(derivedRowCodes(activeRow!, 'claude', view)).toEqual(['active_attempt']);
    const skips = new Map([['RQ-T-1', 'task_empty_repeat_24h']]);
    const [skipRow] = parseReadyMarketRows(READY, null, null, null, null, skips, null, null, null, dups).rows;
    expect(derivedRowCodes(skipRow!, 'claude', view)).toEqual([DUPLICATE_REQUEST]);
    const wt = new Map([['RQ-T-1', 'worktree_pending_reap']]);
    const [wtRow] = parseReadyMarketRows(READY, null, null, null, null, null, null, wt, null, dups).rows;
    expect(derivedRowCodes(wtRow!, 'claude', view)).toEqual([DUPLICATE_REQUEST]);
  });

  it('leaves rows unchanged when no duplicate evidence is supplied', () => {
    const [row] = rowFor(null);
    expect(row!.duplicateOwner ?? null).toBeNull();
    const view = marketLaneView('claude', 0, 2, false, ctx);
    expect(derivedRowCodes(row!, 'claude', view)).toEqual(['deferred_after_selection']);
  });

  it('readyMarketLine resolves the same duplicateOwner field', () => {
    const row = readyMarketLine(READY.split('\n')[0]!, null, null, null, null, null, null, null, null, dups);
    expect(row !== null && row !== 'invalid' ? row.duplicateOwner : null).toBe('RQ-OWNER');
  });
});

describe('duplicate_request through currentUnfed', () => {
  const row = (job: string, lane: string) => [job, 'phantom', lane, 'work', `/q/prompts/${job}.md`].join('\t');
  const statusWith = (lanes: Record<string, unknown>) => JSON.stringify({ lanes });
  const LANES = {
    claude: { running: 0, target: 2, held: false },
    'codex-personal': { running: 0, target: 2, held: false },
  };

  it('names the deferral instead of feedable deferred_after_selection', () => {
    const report = currentUnfed(statusWith(LANES), row('RQ-A', 'claude') + '\n', {
      slots: '{}',
      duplicateRequests: new Map([['RQ-A', 'RQ-OWNER']]),
      nowMs: NOW_MS,
    });
    const claude = report.resources.find(r => r.lane === 'claude')!;
    expect(claude.hintedBlocked?.[DUPLICATE_REQUEST]).toBe(1);
    expect(claude.hintedBlocked?.['deferred_after_selection']).toBeUndefined();
    const personal = report.resources.find(r => r.lane === 'codex-personal')!;
    expect(personal.blocked[DUPLICATE_REQUEST]).toBe(1);
    expect(personal.blocked['deferred_after_selection']).toBeUndefined();
    expect(personal.feedable).toBe(0);
  });
});
