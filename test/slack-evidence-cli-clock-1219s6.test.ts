import { afterEach, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { cmdFleetSlackEvidence } from '../src/cli/fleet-slack-evidence.js';
import { fakeRequestId, replyKey, storeRow } from './helpers/slack-causal.js';

const thread = '1731000000.000100';
const channel = 'C0FAKE0001';
const message = '1731000010.000100';
const sibling = '1731000020.000100';
const observed = '2024-11-07T17:59:30.000Z';
const healthy = '2024-11-07T18:00:00.000Z';
const privateText = 'synthetic-private-clock-fixture';
const roots: string[] = [];
const args = ['--thread', thread, '--channel', channel, '--message', message, '--max-age-seconds', '60', '--json'];
const answered = { total: 1, answered: 1, uncertain: 0, busFailed: 0, unanswered: 0 };

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function snapshot(root: string): string[] {
  const walk = (path: string): string[] => readdirSync(path).sort().flatMap(name => {
    const child = join(path, name);
    const label = relative(root, child);
    return statSync(child).isDirectory() ? [`dir:${label}`, ...walk(child)] : [`file:${label}:${readFileSync(child, 'base64')}`];
  });
  return walk(root);
}

it('rechecks selected disk evidence across clock changes without rewriting it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'slack-cli-clock-'));
  roots.push(root);
  const home = join(root, 'home');
  const ashlr = join(root, 'ashlr');
  const runs = join(root, 'runs');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(runs, 'slack-bridge'), { recursive: true });
  mkdirSync(join(ashlr, 'fleet', 'slack-transport'), { recursive: true });
  vi.stubEnv('HOME', home);
  vi.stubEnv('ASHLR_HOME', ashlr);
  vi.stubEnv('ASHLR_RUNS_DIR', runs);
  vi.useFakeTimers();
  const journal = [
    { at: observed, messageTs: message },
    { at: '2024-11-07T12:00:00.000Z', messageTs: sibling },
  ].map(row => JSON.stringify({ ...row, decision: 'ingested', bus: 'posted', channelId: channel,
    threadTs: thread, requestId: fakeRequestId(row.messageTs), text: privateText })).join('\n') + '\n';
  writeFileSync(join(runs, 'slack-bridge', 'journal.jsonl'), journal, { mode: 0o600 });
  writeFileSync(join(ashlr, 'fleet', 'slack-transport', 'messages.json'), JSON.stringify({ version: 1, messages: {
    [replyKey(fakeRequestId(message))]: storeRow({ channel, thread, state: 'sent', ts: '1731002390.000100' }),
  } }), { mode: 0o600 });
  const before = snapshot(root);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const call = async (instant: string) => {
    vi.setSystemTime(new Date(instant));
    log.mockClear();
    const exit = await cmdFleetSlackEvidence(args);
    expect(snapshot(root)).toEqual(before);
    expect(log).toHaveBeenCalledTimes(1);
    const output = String(log.mock.calls[0]![0]);
    for (const forbidden of [root, privateText, sibling, fakeRequestId(sibling)]) expect(output).not.toContain(forbidden);
    const result = JSON.parse(output);
    expect(result).toMatchObject({ thread, collectionScope: { thread, channelId: channel },
      selection: { channelId: channel, messageTs: message }, sources: { journal: 'ok', sends: 'ok' },
      freshness: { maxAgeSeconds: 60 }, rows: [{ channelId: channel, threadTs: thread, messageTs: message }] });
    expect(result.rows).toHaveLength(1);
    expect(result.journalProjectionOmitted).toBeUndefined();
    expect(result.journalSkipped).toBeUndefined();
    expect(result.scope).toContain('does not prove current runtime reachability, durable task ownership, or execution');
    return { exit, result };
  };
  const first = await call(healthy);
  expect(first.exit).toBe(0);
  expect(first.result).toMatchObject({ counts: answered, freshness: { verdict: 'fresh' }, rows: [{ outcome: 'answered' }] });
  const boundary = await call('2024-11-07T18:00:30.000Z');
  expect(boundary.exit).toBe(0);
  expect(boundary.result).toMatchObject({ counts: answered, freshness: { verdict: 'fresh' }, rows: first.result.rows });
  const expired = await call('2024-11-07T18:00:30.001Z');
  expect(expired.exit).toBe(1);
  expect(expired.result).toMatchObject({ counts: answered, freshness: { verdict: 'stale' }, rows: first.result.rows });
  const future = await call('2024-11-07T17:59:29.999Z');
  expect(future.exit).toBe(1);
  expect(future.result.freshness.verdict).not.toBe('fresh');
  expect(future.result.counts.answered).toBe(0);
  expect(future.result.rows[0].outcome).not.toBe('answered');
  const recovered = await call(healthy);
  expect(recovered.exit).toBe(0);
  expect(recovered.result).toMatchObject({ counts: answered, freshness: { verdict: 'fresh' }, rows: first.result.rows });
});
