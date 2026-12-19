import { afterEach, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { cmdFleetSlackEvidence } from '../src/cli/fleet-slack-evidence.js';
import { SLACK_JOURNAL_MAX_BYTES } from '../src/core/agents/slack-journal.js';
import { fakeRequestId, replyKey, storeRow } from './helpers/slack-causal.js';

const thread = '1731000000.000100';
const channel = 'C0FAKE0001';
const message = '1731000010.000100';
const reply = '1731002390.000100';
const sentinel = 'private-fixture-sentinel';
const messageText = 'private fixture message text';
const roots: string[] = [];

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

it('refuses an answered selection while the journal projection omits rows and recovers after restoration', async () => {
  const root = mkdtempSync(join(tmpdir(), 'slack-cli-projection-'));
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
  vi.setSystemTime(new Date('2024-11-07T18:00:00.000Z'));

  const requestId = fakeRequestId(message);
  const key = replyKey(requestId);
  const completeJournal = JSON.stringify({
    at: '2024-11-07T17:59:30.000Z', decision: 'ingested', bus: 'posted', channelId: channel,
    threadTs: thread, messageTs: message, requestId, reason: sentinel, text: messageText,
  }) + '\n';
  const sendsBody = JSON.stringify({ version: 1, messages: {
    [key]: { ...storeRow({ channel, thread, state: 'sent', ts: reply }), clientId: sentinel },
  } });
  writeFileSync(journal, completeJournal, { mode: 0o600 });
  writeFileSync(sends, sendsBody, { mode: 0o600 });
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const call = async () => {
    const before = snapshot(root);
    log.mockClear();
    const exit = await cmdFleetSlackEvidence(['--thread', thread, '--channel', channel, '--message', message, '--max-age-seconds', '60', '--json']);
    expect(snapshot(root)).toEqual(before);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]).toHaveLength(1);
    const output = String(log.mock.calls[0]![0]);
    for (const privateValue of [root, home, ashlr, runs, requestId, key, sentinel, messageText]) expect(output).not.toContain(privateValue);
    const result = JSON.parse(output);
    expect(result).toMatchObject({ thread, collectionScope: { thread, channelId: channel },
      selection: { channelId: channel, messageTs: message }, sources: { journal: 'ok', sends: 'ok' },
      counts: { total: 1, answered: 1, uncertain: 0, busFailed: 0, unanswered: 0 },
      freshness: { maxAgeSeconds: 60, verdict: 'fresh' },
      rows: [{ channelId: channel, threadTs: thread, messageTs: message, ingress: 'posted', outcome: 'answered', replyTs: reply }] });
    expect(result.rows).toHaveLength(1);
    expect(result.scope).toContain('does not prove current runtime reachability, durable task ownership, or execution');
    return { exit, result };
  };

  const complete = await call();
  expect(complete.exit).toBe(0);
  expect(complete.result.journalProjectionOmitted).toBeUndefined();

  const ignored = '{"at":"2024-11-07T17:59:00.000Z","decision":"ignored"}\n';
  const crowded = ignored.repeat(4100) + completeJournal;
  expect(Buffer.byteLength(crowded, 'utf8')).toBeLessThan(SLACK_JOURNAL_MAX_BYTES);
  writeFileSync(journal, crowded, { mode: 0o600 });
  const omitted = await call();
  expect(omitted.exit).toBe(1);
  expect(omitted.result.journalProjectionOmitted).toBe(true);
  expect(omitted.result.rows).toEqual(complete.result.rows);
  expect(readFileSync(sends, 'utf8')).toBe(sendsBody);

  writeFileSync(journal, completeJournal, { mode: 0o600 });
  const recovered = await call();
  expect(recovered.exit).toBe(0);
  expect(recovered.result.journalProjectionOmitted).toBeUndefined();
  expect(recovered.result.rows).toEqual(complete.result.rows);
  expect(readFileSync(sends, 'utf8')).toBe(sendsBody);
});
