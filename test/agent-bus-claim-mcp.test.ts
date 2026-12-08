/**
 * ashlr_agent_bus_claim: the unified agent-bus claim verbs over the native
 * MCP surface — the same claimNextBusWork / mutateBusWorkClaim /
 * executeBusClaimBody / claimBusWorkJob / claimNextBusWorkJob cores the
 * `agents bus`, `comms bus` and `fleet bus-next` CLIs dispatch to, with the
 * bus store, identity registry, coordination table and claim journal all
 * resolving server-side under the stubbed ASHLR_HOME exactly as `phm`
 * resolves them.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * schema validation, the per-op key allowlist, KILL refusal and the shared
 * secret scrub every native result passes — while `handleAgentBusClaimTool`
 * is exercised directly for the claim lifecycle, because the 64-hex fencing
 * token the acquire returns is secret-shaped and arrives `[REDACTED]` over
 * MCP by design; renew/release/complete take that token as an argument,
 * which the scrub never touches, so a caller holding one (the CLI prints it
 * unscrubbed) drives the full lifecycle here.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; envelopes and work.post announcements are appended through
 * the same appendBusInbox the CLI uses. No real ~/.ashlr is touched.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import { handleAgentBusClaimTool } from '../src/core/agents/bus-claim-mcp.js';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import type { BusEnvelope } from '../src/core/fleet/bus-envelope.js';

const NAME = 'ashlr_agent_bus_claim';
const TOKEN_RE = /^[a-f0-9]{64}$/;

let home: string;
let fleetRoot: string;


beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bus-claim-mcp-'));
  // Mirror the h1 fixture: ASHLR_HOME relocates the data root while the
  // policy authority (KILL sentinel) stays under HOME/.ashlr.
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('PHM_AGENT_ID', '');
  fleetRoot = join(home, '.ashlr', 'fleet');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;
const adapter = (args: Record<string, unknown>) =>
  handleAgentBusClaimTool(args) as Promise<Record<string, unknown>>;

function post(envelope: Partial<BusEnvelope> & { id: string }, body: unknown = { kind: 'chat', text: 'hi' }) {
  const full: BusEnvelope = {
    from: 'agent-1', to: 'worker-a', priority: 'P2',
    ttl: 86_400_000, body, ...envelope,
  } as BusEnvelope;
  expect(appendBusInbox(full, { root: fleetRoot }).status).toBe('posted');
}

function postWork(jobId: string, claimKeys: string[], to = 'agent:worker-a',
  priority: 'P0' | 'P1' | 'P2' | 'P3' = 'P2') {
  const body = { kind: 'work.post', jobId, title: `Job ${jobId}`, repo: 'a/b', claimKeys, provider: 'devin' };
  const posted = appendBusInbox({
    id: `w-post-${jobId}`, from: 'agent-1', to, priority, ttl: 86_400_000, body,
  }, { root: fleetRoot });
  expect(posted.status).toBe('posted');
}

describe('ashlr_agent_bus_claim registration', () => {
  it('is an append-class native tool with the claim op enum', () => {
    expect(nativeToolSafety(NAME)).toBe('append');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', required: ['op'], additionalProperties: false,
      properties: { op: { enum: ['next', 'message', 'claim', 'work-claim', 'work-claim-next'] } },
    });
  });
});

describe('ashlr_agent_bus_claim argument gates', () => {
  it('refuses a missing or unknown op before any store read', async () => {
    for (const args of [{}, { op: 'bogus' }, { op: 7 }]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError).toBe(true);
    }
  });

  it('refuses caller roots, runs dirs, wait budgets and clocks on every op', async () => {
    for (const op of ['next', 'message', 'claim', 'work-claim', 'work-claim-next']) {
      for (const key of ['root', 'runsDir', 'waitMs', 'now', 'cwd']) {
        const result = await callNativeTool(NAME, { op, [key]: '/tmp/evil' });
        expect(result.isError, `${op} ${key}`).toBe(true);
      }
    }
  });

  it('refuses argument keys the op does not take', async () => {
    // `job` is a work-claim/work-claim-next key, never a next/message/claim key.
    for (const op of ['next', 'message', 'claim']) {
      const result = await callNativeTool(NAME, { op, job: 'RQ-1', to: 'worker-a', owner: 'w', leaseMs: 1, action: 'acquire', id: 'x' });
      expect(result.isError, op).toBe(true);
    }
    // `claimKey` belongs to op claim only.
    expect((await callNativeTool(NAME, { op: 'work-claim', job: 'RQ-1', owner: 'w', leaseMs: 1, claimKey: 'repo:a/b' })).isError).toBe(true);
  });

  it('enforces the per-action key sets the CLI flag lists enforce', async () => {
    // message acquire takes owner+leaseMs, never a token.
    expect((await callNativeTool(NAME, { op: 'message', action: 'acquire', id: 'm-1', owner: 'w', leaseMs: 60_000, token: 'a'.repeat(64) })).isError).toBe(true);
    // message renew takes the token, never owner/leaseMs.
    expect((await callNativeTool(NAME, { op: 'message', action: 'renew', id: 'm-1', token: 'a'.repeat(64), owner: 'w' })).isError).toBe(true);
    // claim release takes token+outcome, never owner/leaseMs.
    expect((await callNativeTool(NAME, { op: 'claim', action: 'release', claimKey: 'repo:a/b', token: 'a'.repeat(64), outcome: 'released', leaseMs: 1 })).isError).toBe(true);
    // claim renew never takes an outcome.
    expect((await callNativeTool(NAME, { op: 'claim', action: 'renew', claimKey: 'repo:a/b', token: 'a'.repeat(64), leaseMs: 60_000, outcome: 'released' })).isError).toBe(true);
  });

  it('requires the fields each op cannot default', async () => {
    expect((await callNativeTool(NAME, { op: 'message', action: 'acquire', id: 'm-1', leaseMs: 60_000 })).isError).toBe(true); // no owner, no PHM_AGENT_ID
    expect((await callNativeTool(NAME, { op: 'next', leaseMs: 60_000 })).isError).toBe(true); // no to, no PHM_AGENT_ID
    expect((await callNativeTool(NAME, { op: 'claim', action: 'acquire', claimKey: 'repo:a/b', owner: 'w' })).isError).toBe(true); // no leaseMs
    expect((await callNativeTool(NAME, { op: 'work-claim', job: 'RQ-1', leaseMs: 60_000 })).isError).toBe(true); // no owner
    expect((await callNativeTool(NAME, { op: 'work-claim-next', leaseMs: 60_000 })).isError).toBe(true); // no to/self
  });

  it('is refused on every op while the kill switch is engaged', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    for (const args of [
      { op: 'next', to: 'worker-a', owner: 'w', leaseMs: 1 },
      { op: 'message', action: 'acquire', id: 'm-1', owner: 'w', leaseMs: 1 },
      { op: 'claim', action: 'acquire', claimKey: 'repo:a/b', owner: 'w', leaseMs: 1 },
      { op: 'work-claim', job: 'RQ-1', owner: 'w', leaseMs: 1 },
      { op: 'work-claim-next', to: 'worker-a', owner: 'w', leaseMs: 1 },
    ]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, args.op).toBe(true);
      expect(result.content[0]!.text).toContain('kill switch');
    }
  });
});

describe('ashlr_agent_bus_claim op next', () => {
  it('atomically claims the oldest highest-priority claimable envelope and reports the dry well honestly', async () => {
    post({ id: 'work-low', priority: 'P3' }, { kind: 'work', text: 'low' });
    post({ id: 'work-high', priority: 'P0' }, { kind: 'work', text: 'high' });
    post({ id: 'chat-only' }, { kind: 'chat', text: 'not work' });

    const first = payload(await callNativeTool(NAME, { op: 'next', to: 'worker-a', owner: 'worker-a', leaseMs: 60_000 }));
    expect(first).toMatchObject({ schema: 'agent-bus.claim.v1', op: 'next', status: 'acquired' });
    expect((first['receipt'] as { envelope: { id: string } }).envelope.id).toBe('work-high');

    // The lower-priority claimable receipt is next in bus-next order.
    const second = payload(await callNativeTool(NAME, { op: 'next', to: 'worker-a', owner: 'worker-a', leaseMs: 60_000 }));
    expect(second).toMatchObject({ status: 'acquired' });
    expect((second['receipt'] as { envelope: { id: string } }).envelope.id).toBe('work-low');

    // Both claimable receipts are now held — the honest dry well reports them.
    const dry = payload(await callNativeTool(NAME, { op: 'next', to: 'worker-a', owner: 'worker-a', leaseMs: 60_000 }));
    expect(dry).toMatchObject({ status: 'empty', candidates: 2, held: 2 });
    expect(dry['error']).toBeUndefined();
  });

  it('defaults to and owner to PHM_AGENT_ID like the CLI positional', async () => {
    vi.stubEnv('PHM_AGENT_ID', 'worker-a');
    post({ id: 'work-self' }, { kind: 'work', text: 'for me' });
    const result = payload(await callNativeTool(NAME, { op: 'next', leaseMs: 60_000 }));
    expect(result).toMatchObject({ status: 'acquired' });
    expect((result['receipt'] as { envelope: { id: string } }).envelope.id).toBe('work-self');
  });

  it('narrows the claimable set with the shared bus-read filters', async () => {
    post({ id: 'work-alpha', priority: 'P2' }, { kind: 'work', text: 'alpha task' });
    post({ id: 'work-beta', priority: 'P2' }, { kind: 'work', text: 'beta task' });
    const result = payload(await callNativeTool(NAME, { op: 'next', to: 'worker-a', owner: 'w', leaseMs: 60_000, contains: 'beta' }));
    expect(result).toMatchObject({ status: 'acquired' });
    expect((result['receipt'] as { envelope: { id: string } }).envelope.id).toBe('work-beta');
    // A filter that excludes everything is an honest empty, never an error.
    const dry = payload(await callNativeTool(NAME, { op: 'next', to: 'worker-a', owner: 'w', leaseMs: 60_000, contains: 'gamma' }));
    expect(dry).toMatchObject({ status: 'empty', candidates: 0, held: 0 });
  });

  it('scrubs the secret-shaped fencing token from MCP output while the claim still lands', async () => {
    post({ id: 'work-token' }, { kind: 'work', text: 'held' });
    const result = payload(await callNativeTool(NAME, { op: 'next', to: 'worker-a', owner: 'worker-a', leaseMs: 60_000 }));
    expect(result).toMatchObject({ status: 'acquired' });
    // The handler minted a real token; the shared scrub redacts it in transit.
    expect(result['token']).toBe('[REDACTED]');
  });
});

describe('adapter claim lifecycle (unscrubbed handler result)', () => {
  it('op message runs acquire/renew/release/complete on a live envelope', async () => {
    post({ id: 'msg-1' });
    const acquired = await adapter({ op: 'message', action: 'acquire', id: 'msg-1', owner: 'worker-a', leaseMs: 60_000 });
    expect(acquired).toMatchObject({ status: 'acquired', op: 'message' });
    const token = acquired['token'] as string;
    expect(token).toMatch(TOKEN_RE);

    // renew takes the fencing token alone — owner/leaseMs are refused above.
    expect(await adapter({ op: 'message', action: 'renew', id: 'msg-1', token })).toMatchObject({ status: 'renewed' });
    expect(await adapter({ op: 'message', action: 'release', id: 'msg-1', token })).toMatchObject({ status: 'released' });

    // A second acquire after release succeeds; complete settles it for good.
    const again = await adapter({ op: 'message', action: 'acquire', id: 'msg-1', owner: 'worker-a', leaseMs: 60_000 });
    expect(again).toMatchObject({ status: 'acquired' });
    expect(await adapter({ op: 'message', action: 'complete', id: 'msg-1', token: again['token'] as string })).toMatchObject({ status: 'completed' });
    const afterComplete = await adapter({ op: 'message', action: 'acquire', id: 'msg-1', owner: 'worker-a', leaseMs: 60_000 });
    // 'completed' is an honest terminal status the CLI also exits 0 on — the
    // message is done, so there is nothing left to claim, never an error.
    expect(afterComplete).toMatchObject({ status: 'completed' });
    expect(afterComplete['error']).toBeUndefined();
  });

  it('op message reports missing and mismatched-token honestly', async () => {
    post({ id: 'msg-2' });
    expect(await adapter({ op: 'message', action: 'acquire', id: 'msg-404', owner: 'w', leaseMs: 60_000 }))
      .toMatchObject({ status: 'missing', error: 'missing' });
    expect(await adapter({ op: 'message', action: 'renew', id: 'msg-2', token: 'a'.repeat(64) }))
      .toMatchObject({ status: 'lost', error: 'lost' });
  });

  it('op claim acquires, renews and releases a v2 claim key through the coordination table', async () => {
    const acquired = await adapter({
      op: 'claim', action: 'acquire', claimKey: 'repo:a/b', owner: 'worker-a', leaseMs: 600_000, id: 'op-acq',
    });
    expect(acquired).toMatchObject({ v: 2, status: 'acquired', op: 'claim' });
    const claim = acquired['claim'] as { claimKey: string; owner: string; token: string; leaseUntil: number };
    expect(claim.claimKey).toBe('repo:a/b');
    expect(claim.owner).toBe('worker-a');
    expect(claim.token).toMatch(TOKEN_RE);

    expect(await adapter({ op: 'claim', action: 'renew', claimKey: 'repo:a/b', token: claim.token, leaseMs: 600_000 }))
      .toMatchObject({ status: 'renewed' });
    expect(await adapter({ op: 'claim', action: 'release', claimKey: 'repo:a/b', token: claim.token, outcome: 'completed' }))
      .toMatchObject({ status: 'completed' });
  });

  it('op claim reports a live conflict with the holder and never the token', async () => {
    await adapter({ op: 'claim', action: 'acquire', claimKey: 'queue:RQ-X', owner: 'worker-a', leaseMs: 600_000 });
    const conflict = await adapter({ op: 'claim', action: 'acquire', claimKey: 'queue:RQ-X', owner: 'worker-b', leaseMs: 600_000 });
    expect(conflict['status']).toBe('conflict');
    expect(conflict['error']).toBe('conflict');
    expect(JSON.stringify(conflict)).not.toContain('token');
    expect((conflict['holder'] as { owner: string }).owner).toBe('worker-a');
  });

  it('op claim rejects a malformed claim key before touching the table', async () => {
    await expect(adapter({ op: 'claim', action: 'acquire', claimKey: 'not-a-key', owner: 'w', leaseMs: 1 })).rejects.toThrow();
  });
});

describe('ashlr_agent_bus_claim op work-claim', () => {
  it('claims a declared key of an announced work-feed job', async () => {
    postWork('RQ-M1', ['queue:RQ-M1', 'repo:a/b']);
    const result = await adapter({ op: 'work-claim', job: 'RQ-M1', owner: 'worker-a', leaseMs: 600_000, id: 'op-wc' });
    expect(result).toMatchObject({ status: 'acquired', op: 'work-claim' });
    const claim = result['claim'] as { claimKey: string; owner: string; token: string };
    expect(claim.claimKey).toBe('queue:RQ-M1');
    expect(claim.owner).toBe('worker-a');
    expect(claim.token).toMatch(TOKEN_RE);
    expect((result['job'] as { id: string }).id).toBe('RQ-M1');
  });

  it('refuses an undeclared key and an unknown job honestly', async () => {
    postWork('RQ-M2', ['queue:RQ-M2']);
    expect(await adapter({ op: 'work-claim', job: 'RQ-M2', key: 'repo:z/z', owner: 'w', leaseMs: 1_000 }))
      .toMatchObject({ status: 'refused', error: 'refused' });
    expect(await adapter({ op: 'work-claim', job: 'RQ-GONE', owner: 'w', leaseMs: 1_000 }))
      .toMatchObject({ status: 'invalid', error: 'invalid' });
  });
});

describe('ashlr_agent_bus_claim op work-claim-next', () => {
  it('atomically claims the next claimable work-feed job under the feed filters', async () => {
    postWork('RQ-N1', ['queue:RQ-N1'], 'agent:worker-a');
    postWork('RQ-N2', ['queue:RQ-N2'], 'agent:worker-b');
    const result = await adapter({ op: 'work-claim-next', to: 'agent:worker-a', owner: 'worker-a', leaseMs: 600_000 });
    expect(result).toMatchObject({ status: 'acquired', op: 'work-claim-next' });
    expect((result['job'] as { id: string }).id).toBe('RQ-N1');
    const claim = result['claim'] as { claimKey: string; token: string };
    expect(claim.claimKey).toBe('queue:RQ-N1');
    expect(claim.token).toMatch(TOKEN_RE);

    // worker-b's job is still open; worker-a's addressed set is now dry.
    const dry = await adapter({ op: 'work-claim-next', to: 'agent:worker-a', owner: 'worker-a', leaseMs: 600_000 });
    expect(dry).toMatchObject({ status: 'empty' });
    expect(dry['error']).toBeUndefined();
    const other = await adapter({ op: 'work-claim-next', to: 'agent:worker-b', owner: 'worker-b', leaseMs: 600_000 });
    expect(other).toMatchObject({ status: 'acquired' });
    expect((other['job'] as { id: string }).id).toBe('RQ-N2');
  });

  it('honors the job and repo filters and reports an honest empty', async () => {
    postWork('RQ-F1', ['queue:RQ-F1'], 'agent:worker-a');
    const miss = await adapter({ op: 'work-claim-next', to: 'agent:worker-a', owner: 'w', leaseMs: 1_000, job: 'RQ-OTHER' });
    expect(miss).toMatchObject({ status: 'empty', candidates: 0 });
    const hit = await adapter({ op: 'work-claim-next', to: 'agent:worker-a', owner: 'w', leaseMs: 1_000, repo: 'A/B' });
    expect(hit).toMatchObject({ status: 'acquired' });
    expect((hit['job'] as { id: string }).id).toBe('RQ-F1');
  });

  it('honors the announcement priority band and refuses a value outside P0..P3', async () => {
    // The newest addressed job announced at P3; the P0 job is older — the
    // band filter is what selects it, exactly like the CLI --priority flag.
    postWork('RQ-P-OLD', ['queue:RQ-P-OLD'], 'agent:worker-a', 'P0');
    postWork('RQ-P-NEW', ['queue:RQ-P-NEW'], 'agent:worker-a', 'P3');
    const urgent = await adapter({ op: 'work-claim-next', to: 'agent:worker-a', owner: 'w', leaseMs: 600_000, priority: 'P0' });
    expect(urgent).toMatchObject({ status: 'acquired', op: 'work-claim-next' });
    expect((urgent['job'] as { id: string }).id).toBe('RQ-P-OLD');
    const calm = await adapter({ op: 'work-claim-next', to: 'agent:worker-a', owner: 'w', leaseMs: 600_000, priority: 'P3' });
    expect(calm).toMatchObject({ status: 'acquired' });
    expect((calm['job'] as { id: string }).id).toBe('RQ-P-NEW');
    // A band nothing announced drains honestly; a bad band is refused before the feed read.
    expect(await adapter({ op: 'work-claim-next', to: 'agent:worker-a', owner: 'w', leaseMs: 1_000, priority: 'P1' }))
      .toMatchObject({ status: 'empty', candidates: 0 });
    await expect(adapter({ op: 'work-claim-next', to: 'agent:worker-a', owner: 'w', leaseMs: 1_000, priority: 'P9' }))
      .rejects.toThrow('priority must be one of');
  });

  it('honors the claim-key overlap filter and refuses a malformed key', async () => {
    postWork('RQ-K1', ['queue:RQ-K1', 'repo:a/b'], 'agent:worker-a');
    postWork('RQ-K2', ['queue:RQ-K2', 'repo:c/d'], 'agent:worker-a');
    // repo:a/b overlaps only RQ-K1's declaration; the lease lands on the
    // overlapping declared key, never the non-overlapping queue slot the
    // default order would prefer.
    const claimed = await adapter({ op: 'work-claim-next', to: 'agent:worker-a', owner: 'w', leaseMs: 600_000, key: 'repo:a/b' });
    expect(claimed).toMatchObject({ status: 'acquired', op: 'work-claim-next' });
    expect((claimed['job'] as { id: string }).id).toBe('RQ-K1');
    expect((claimed['claim'] as { claimKey: string }).claimKey).toBe('repo:a/b');
    // A well-formed key nothing overlaps drains honestly; a malformed one
    // is refused before the feed read.
    expect(await adapter({ op: 'work-claim-next', to: 'agent:worker-a', owner: 'w', leaseMs: 1_000, key: 'repo:z/z' }))
      .toMatchObject({ status: 'empty', candidates: 0 });
    await expect(adapter({ op: 'work-claim-next', to: 'agent:worker-a', owner: 'w', leaseMs: 1_000, key: 'bogus' }))
      .rejects.toThrow('key must be a v2 claim key');
  });

  it('honors the diverged filter and refuses a non-boolean value', async () => {
    postWork('RQ-D1', ['queue:RQ-D1'], 'agent:worker-a');
    postWork('RQ-D2', ['queue:RQ-D2'], 'agent:worker-a');
    // A terminal work.result newer than the announcement diverges RQ-D1
    // while it still reads open — the work feed --diverged verdict.
    const result = appendBusInbox({
      id: 'd1-result', from: 'agent-9', to: 'agent:worker-a', priority: 'P2', ttl: 86_400_000,
      body: { kind: 'work.result', jobId: 'RQ-D1', claimKey: 'queue:RQ-D1',
        queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        receiptId: 'pw-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', outcome: 'complete' },
    }, { root: fleetRoot, now: () => Date.now() + 3_600_000 });
    expect(result.status).toBe('posted');

    const claimed = await adapter({ op: 'work-claim-next', to: 'agent:worker-a', owner: 'w', leaseMs: 600_000, diverged: true });
    expect(claimed).toMatchObject({ status: 'acquired', op: 'work-claim-next' });
    expect((claimed['job'] as { id: string }).id).toBe('RQ-D1');

    // RQ-D1's only key is held and RQ-D2 was never diverged — the filtered
    // well reads its one held candidate honestly.
    const dry = await adapter({ op: 'work-claim-next', to: 'agent:worker-a', owner: 'w', leaseMs: 1_000, diverged: true });
    expect(dry).toMatchObject({ status: 'empty', candidates: 1, held: 1 });
    // diverged:false is the absent filter — the unfiltered walk still sees
    // the open non-diverged job.
    const unfiltered = await adapter({ op: 'work-claim-next', to: 'agent:worker-a', owner: 'w', leaseMs: 600_000, diverged: false });
    expect(unfiltered).toMatchObject({ status: 'acquired' });
    expect((unfiltered['job'] as { id: string }).id).toBe('RQ-D2');

    await expect(adapter({ op: 'work-claim-next', to: 'agent:worker-a', owner: 'w', leaseMs: 1_000, diverged: 'yes' }))
      .rejects.toThrow('diverged must be a boolean');
  });
});