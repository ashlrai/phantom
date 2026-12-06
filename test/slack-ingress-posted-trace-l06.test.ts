import { afterEach, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cmdFleetSlackTrace } from '../src/cli/fleet-slack-trace.js';
import { recordSlackObservation } from '../src/core/agents/slack-journal.js';
import { fakeRequestId } from './helpers/slack-causal.js';

const POSTED = 'C0FAKE0001';
const UNKNOWN = 'C0FAKE0002';
const THREAD = '1731000000.000100';
const MESSAGE = '1731000010.000100';
const AT = new Date(1731000010000).toISOString();
const NOW = new Date(1731000100000);
const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'slack-ingress-l06-'));
  roots.push(root);
  const deps = { runsDir: join(root, 'runs'), stateRoot: join(root, 'state'), now: () => NOW };
  const observation = {
    at: AT, decision: 'ingested', threadTs: THREAD, messageTs: MESSAGE, authorId: 'U0FAKE0001',
  } as const;
  expect(recordSlackObservation({
    ...observation, channelId: POSTED, bus: 'posted',
    requestId: fakeRequestId(`${POSTED}:${THREAD}:${MESSAGE}`),
  }, deps)).toBe('recorded');
  expect(recordSlackObservation({
    ...observation, channelId: UNKNOWN,
    requestId: fakeRequestId(`${UNKNOWN}:${THREAD}:${MESSAGE}`),
  }, deps)).toBe('recorded');
  mkdirSync(deps.stateRoot, { recursive: true, mode: 0o700 });
  writeFileSync(join(deps.stateRoot, 'messages.json'), JSON.stringify({
    version: 1, messages: {},
  }), { mode: 0o600 });
  return deps;
}

it('reports posted and missing bus evidence distinctly in fleet slack-trace JSON', async () => {
  const deps = fixture();
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  await cmdFleetSlackTrace(['--json'], deps);

  expect(log).toHaveBeenCalledOnce();
  const { rows }: { rows: { channelId: string; ingress: string }[] } = JSON.parse(log.mock.calls[0]![0]);
  expect(rows).toHaveLength(2);
  expect(Object.fromEntries(rows.map(({ channelId, ingress }) => [channelId, ingress]))).toEqual({
    [POSTED]: 'posted',
    [UNKNOWN]: 'unknown',
  });
});
