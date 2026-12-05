/**
 * `phm node status`/`list` name each job's stored demands on its line.
 *
 * The --json view and a text pull already carry a job's required caps, pack
 * and secret NAMES, but the text status line showed only `job <id> <state>` —
 * a contributor surveying the queue could not tell what a job needs without
 * claiming it (pull) or reading --json. The line now appends `requires=`,
 * `pack=` and `secrets=` (names only, never values) for the fields the job
 * carries, so a bare connectivity-ping job keeps its one-word line. The
 * --json view stays the scope-filtered projection.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { DriveNodes, type NodesState, type NodesStore } from '../src/core/drive/nodes/index.js';
import { executeNodeFleet } from '../src/core/drive/nodes/commands.js';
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

/** The single job line out of a multi-line status render. */
const jobLine = (text: string, id: string): string =>
  text.split('\n').find(l => l.startsWith(`job ${id} `)) ?? '';

describe('status/list job spec words', () => {
  it('names required caps, pack and secret names on each job line', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const nodes = new DriveNodes(store);
      executeNodeFleet('join', ['--node', 'box', '--owner', 'acme', '--caps', 'codex,gh,build'], nodes);
      const taskText = 'Summarize the README in one line.';
      const digest = createHash('sha256').update(taskText).digest('hex');
      executeNodeFleet('enqueue', ['--job', 'full', '--owner', 'acme', '--pack', 'codex-file',
        '--requires', 'codex,gh', '--secrets', 'DEPLOY_KEY',
        '--task-part', taskText, '--task-sha256', `sha256:${digest}`], nodes);
      executeNodeFleet('enqueue', ['--job', 'req-only', '--owner', 'acme', '--requires', 'build'], nodes);
      executeNodeFleet('enqueue', ['--job', 'bare', '--owner', 'acme'], nodes);
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], { store, providerStates: () => [] })).toBe(0);
      const text = lines.at(-1)!;
      expect(jobLine(text, 'full')).toContain('pending requires=codex,gh pack=codex-file secrets=DEPLOY_KEY');
      expect(jobLine(text, 'req-only')).toContain('pending requires=build');
      expect(jobLine(text, 'req-only')).not.toContain('pack=');
      expect(jobLine(text, 'req-only')).not.toContain('secrets=');
      // A bare enqueue is a connectivity ping: no spec fields, one-word state
      // — plus the route destination every routable job line now names.
      expect(jobLine(text, 'bare')).toBe('job bare pending -> box');
      // list renders the same lines.
      lines.length = 0;
      expect(await cmdNodeFleet('list', ['--owner', 'acme'], { store, providerStates: () => [] })).toBe(0);
      const listed = lines.at(-1)!;
      expect(jobLine(listed, 'full')).toContain('requires=codex,gh pack=codex-file secrets=DEPLOY_KEY');
      expect(jobLine(listed, 'bare')).toBe('job bare pending -> box');
    } finally { vi.restoreAllMocks(); }
  });

  it('keeps the spec words on running and completed jobs too', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const nodes = new DriveNodes(store);
      const joined = executeNodeFleet('join', ['--node', 'box', '--owner', 'acme', '--caps', 'codex'], nodes);
      const session = String(joined['session']);
      executeNodeFleet('enqueue', ['--job', 'work', '--owner', 'acme', '--requires', 'codex', '--secrets', 'API_KEY'], nodes);
      const claim = (executeNodeFleet('pull', ['--node', 'box', '--session', session], nodes)['claim'] as
        { token: number; leaderToken: number });
      const lease = ['--job', 'work', '--node', 'box', '--session', session,
        '--token', String(claim.token), '--leader-token', String(claim.leaderToken)];
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], { store, providerStates: () => [] })).toBe(0);
      expect(jobLine(lines.at(-1)!, 'work')).toContain('running (claimed by box) requires=codex secrets=API_KEY');
      executeNodeFleet('complete', [...lease, '--result', 'done'], nodes);
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], { store, providerStates: () => [] })).toBe(0);
      expect(jobLine(lines.at(-1)!, 'work')).toContain('completed by box requires=codex secrets=API_KEY');
    } finally { vi.restoreAllMocks(); }
  });

  it('leaves the --json view as the scope-filtered projection', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const nodes = new DriveNodes(store);
      executeNodeFleet('join', ['--node', 'box', '--owner', 'acme', '--caps', 'codex'], nodes);
      executeNodeFleet('enqueue', ['--job', 'j', '--owner', 'acme', '--requires', 'codex', '--secrets', 'API_KEY'], nodes);
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme', '--json'], { store, providerStates: () => [] })).toBe(0);
      const parsed = JSON.parse(lines.at(-1)!);
      expect(parsed.jobs[0]).toMatchObject({ id: 'j', state: 'pending', requires: ['codex'], secrets: ['API_KEY'] });
      // The spec fields are structured data, not the text `requires=` rendering.
      expect(JSON.stringify(parsed)).not.toContain('requires=');
    } finally { vi.restoreAllMocks(); }
  });
});
