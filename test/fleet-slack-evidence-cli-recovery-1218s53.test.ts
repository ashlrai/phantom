import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { cmdFleetSlackEvidence } from '../src/cli/fleet-slack-evidence.js';
import { fakeRequestId, replyKey, storeRow } from './helpers/slack-causal.js';

const thread = '1731000000.000100';
const channel = 'C0FAKE0001';
const message = '1731000010.000100';
const sibling = '1731000020.000100';
const sentinel = 'private-fixture-sentinel';
const messageText = 'private fixture message text';
const instant = '2024-11-07T18:00:00.000Z';
const args = ['--thread', thread, '--channel', channel, '--message', message, '--max-age-seconds', '60', '--json'];
const answered = { total: 1, answered: 1, uncertain: 0, busFailed: 0, unanswered: 0 };
const empty = { total: 0, answered: 0, uncertain: 0, busFailed: 0, unanswered: 0 };
const unanswered = { total: 1, answered: 0, uncertain: 0, busFailed: 0, unanswered: 1 };
const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// Include directory names and file bytes so each read is proven side-effect free.
function snapshot(root: string): string[] {
  const walk = (path: string): string[] => readdirSync(path).sort().flatMap(name => {
    const child = join(path, name);
    const label = relative(root, child);
    return statSync(child).isDirectory() ? [`dir:${label}`, ...walk(child)] : [`file:${label}:${readFileSync(child, 'base64')}`];
  });
  return walk(root);
}

describe('default CLI Slack evidence disk recovery', () => {
  it.each(['journal', 'sends'] as const)('rechecks %s after loss and restoration', async source => {
    const root = mkdtempSync(join(tmpdir(), 'slack-cli-recovery-'));
    roots.push(root);
    const home = join(root, 'home');
    const ashlr = join(root, 'ashlr');
    const runs = join(root, 'runs');
    const journal = join(runs, 'slack-bridge', 'journal.jsonl');
    const sends = join(ashlr, 'fleet', 'slack-transport', 'messages.json');
    mkdirSync(home, { recursive: true });
    mkdirSync(join(runs, 'slack-bridge'), { recursive: true });
    mkdirSync(join(ashlr, 'fleet', 'slack-transport'), { recursive: true });
    vi.stubEnv('HOME', home);
    vi.stubEnv('ASHLR_HOME', ashlr);
    vi.stubEnv('ASHLR_RUNS_DIR', runs);
    vi.useFakeTimers();
    vi.setSystemTime(new Date(instant));
    const journalBody = [message, sibling].map(ts => JSON.stringify({
      at: '2024-11-07T17:59:30.000Z', decision: 'ingested', bus: 'posted', channelId: channel,
      threadTs: thread, messageTs: ts, requestId: fakeRequestId(ts), reason: sentinel, text: messageText,
    })).join('\n') + '\n';
    const sendsBody = JSON.stringify({ version: 1, messages: {
      [replyKey(fakeRequestId(message))]: { ...storeRow({ channel, thread, state: 'sent', ts: '1731002390.000100' }), clientId: sentinel },
    } });
    writeFileSync(journal, journalBody, { mode: 0o600 });
    writeFileSync(sends, sendsBody, { mode: 0o600 });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const call = async () => {
      const before = snapshot(root);
      log.mockClear();
      const exit = await cmdFleetSlackEvidence(args);
      expect(snapshot(root)).toEqual(before);
      expect(log).toHaveBeenCalledTimes(1);
      const output = String(log.mock.calls[0]![0]);
      for (const secret of [root, sentinel, messageText, sibling]) expect(output).not.toContain(secret);
      expect(output).not.toMatch(/EISDIR|ENOENT|unreadable Slack journal/);
      const result = JSON.parse(output);
      expect(result).toMatchObject({ thread, collectionScope: { thread, channelId: channel },
        selection: { channelId: channel, messageTs: message }, freshness: { maxAgeSeconds: 60 } });
      expect(result.scope).toContain('does not prove current runtime reachability, durable task ownership, or execution');
      expect(result.rows.every((row: { messageTs: string }) => row.messageTs === message)).toBe(true);
      return { exit, result };
    };
    const healthy = await call();
    expect(healthy.result).toMatchObject({ sources: { journal: 'ok', sends: 'ok' }, counts: answered });
    expect(healthy.exit).toBe(0);
    expect(healthy.result).toMatchObject({ sources: { journal: 'ok', sends: 'ok' }, counts: answered,
      freshness: { verdict: 'fresh' }, rows: [{ channelId: channel, threadTs: thread, messageTs: message, ingress: 'posted', outcome: 'answered', replyTs: '1731002390.000100' }] });
    expect(healthy.result.rows).toHaveLength(1);

    const path = source === 'journal' ? journal : sends;
    rmSync(path);
    mkdirSync(path);
    const degraded = await call();
    expect(degraded.exit).toBe(1);
    expect(degraded.result).toMatchObject(source === 'journal'
      ? { sources: { journal: 'degraded', sends: 'ok' }, counts: empty, rows: [], freshness: { verdict: 'unknown' } }
      : { sources: { journal: 'ok', sends: 'missing' }, counts: unanswered, rows: [{ messageTs: message, outcome: 'unanswered' }], freshness: { verdict: 'fresh' } });
    expect(degraded.result.counts.answered).toBe(0);
    expect(degraded.result.rows.every((row: { replyTs?: string }) => row.replyTs === undefined)).toBe(true);

    rmSync(path, { recursive: true });
    writeFileSync(path, source === 'journal' ? journalBody : sendsBody, { mode: 0o600 });
    const recovered = await call();
    expect(recovered.exit).toBe(0);
    expect(recovered.result).toMatchObject({ sources: { journal: 'ok', sends: 'ok' }, counts: answered,
      freshness: { verdict: 'fresh' }, rows: healthy.result.rows });
    vi.setSystemTime(new Date('2024-11-07T18:00:31.000Z'));
    const stale = await call();
    expect(stale.exit).toBe(1);
    expect(stale.result).toMatchObject({ sources: { journal: 'ok', sends: 'ok' }, counts: answered,
      freshness: { verdict: 'stale' }, rows: healthy.result.rows });
  });
});
