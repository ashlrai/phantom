/**
 * `phm node pull --json` `next` keep-alive follows the job's work, not a
 * blanket --watch. Text mode names `renew --watch` only for a job carrying a
 * pack or embedded task text — real work that outlives the 30-second claim
 * lease — and leaves a bare connectivity ping (no task, no pack) on the
 * plain renew, since the ping finishes inside the window. The --json `next`
 * field is the same command for scripted pullers, so it applies the same
 * hasWork rule: a ping's `next` is the plain renew and a work job's `next`
 * ends in --watch.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it, vi, afterEach } from 'vitest';
import type { NodesState, NodesStore } from '../src/core/drive/nodes/index.js';
import type { ProviderBinaryDeps } from '../src/core/drive/nodes/provider-binary.js';
import { emptyState } from '../src/core/drive/nodes/state.js';
import { cmdNodeFleet } from '../src/cli/node-fleet.js';

class MemoryStore implements NodesStore {
  state = emptyState();
  transaction<T>(fn: (state: NodesState) => T): T {
    const draft = structuredClone(this.state);
    const result = fn(draft);
    this.state = draft;
    return structuredClone(result);
  }
}

function capture() {
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => { lines.push(String(line)); });
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => { lines.push(String(line)); });
  return lines;
}
const lastJson = (lines: string[]) => JSON.parse(lines.at(-1)!);
afterEach(() => vi.restoreAllMocks());

/** No agent-CLI binary exists: explicit --caps build is not an agent CLI anyway. */
const none: ProviderBinaryDeps = { home: '/nonexistent-home', execPath: '/nonexistent/node', executable: () => false };
/** A real version on every call keeps the self-update drift tag off the node lines. */
const version = () => '3.30.89';

async function joinAndSession(lines: string[], deps: object): Promise<number> {
  expect(await cmdNodeFleet('join', ['--node', 'n', '--owner', 'acme', '--caps', 'build', '--json'], deps)).toBe(0);
  return lastJson(lines).session as number;
}

describe('phm node pull --json next', () => {
  it('names a plain renew for a connectivity ping and renew --watch for a job carrying work', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const deps = { store, phmVersion: version, cliBinaryDeps: none };
      const session = await joinAndSession(lines, deps);

      // A bare enqueue is the documented connectivity ping: no pack, no task.
      lines.length = 0;
      expect(await cmdNodeFleet('enqueue', ['--job', 'ping', '--owner', 'acme', '--json'], deps)).toBe(0);
      lines.length = 0;
      expect(await cmdNodeFleet('pull', ['--node', 'n', '--session', String(session), '--json'], deps)).toBe(0);
      const ping = lastJson(lines);
      expect(ping.pulled).toBe(true);
      expect(ping.next).toContain('phm node renew --job ping --node n --session ' + session);
      expect(ping.next).not.toContain('--watch');

      // Complete the ping so the node is free for the work job.
      const pingClaim = ping.claim as { token: number; leaderToken: number };
      lines.length = 0;
      expect(await cmdNodeFleet('complete', ['--job', 'ping', '--node', 'n', '--session', String(session),
        '--token', String(pingClaim.token), '--leader-token', String(pingClaim.leaderToken),
        '--result', 'pong', '--json'], deps)).toBe(0);

      // A job naming a pack is real work even with no embedded task text.
      lines.length = 0;
      expect(await cmdNodeFleet('enqueue', ['--job', 'work', '--owner', 'acme', '--pack', 'testpack', '--json'], deps)).toBe(0);
      lines.length = 0;
      expect(await cmdNodeFleet('pull', ['--node', 'n', '--session', String(session), '--json'], deps)).toBe(0);
      const work = lastJson(lines);
      expect(work.pulled).toBe(true);
      expect(work.job.pack).toBe('testpack');
      expect(work.next).toContain('phm node renew --job work --node n --session ' + session);
      expect(work.next).toContain('--watch');
    } finally { vi.restoreAllMocks(); }
  });

  it('names renew --watch for a job carrying embedded task text', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const deps = { store, phmVersion: version, cliBinaryDeps: none };
      const session = await joinAndSession(lines, deps);

      // codex-file requires the embedded task pair; the store verifies the
      // digest over the exact joined text, the same check task-digest prints.
      const taskText = 'fix the thing';
      const digest = 'sha256:' + createHash('sha256').update(taskText, 'utf8').digest('hex');
      lines.length = 0;
      expect(await cmdNodeFleet('enqueue', ['--job', 'taskjob', '--owner', 'acme',
        '--pack', 'codex-file', '--task-part', taskText, '--task-sha256', digest, '--json'], deps)).toBe(0);
      lines.length = 0;
      expect(await cmdNodeFleet('pull', ['--node', 'n', '--session', String(session), '--json'], deps)).toBe(0);
      const pulled = lastJson(lines);
      expect(pulled.pulled).toBe(true);
      expect(pulled.job.task.text).toBe(taskText);
      expect(pulled.next).toContain('--watch');
    } finally { vi.restoreAllMocks(); }
  });
});
