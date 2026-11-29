/**
 * `phm node plan`/`status` name the manual pull a secrets job needs, and a
 * text `pull` states the resolution contract where the operator acts on it.
 *
 * Every shipped automated runner — the pool worker, the reference runner and
 * the light recipe — refuses a job that declares secret NAMES, so the job
 * completes only through a manual `phm node pull` whose operator resolves each
 * name from the pulling machine's own custody. Routing still assigns it, but
 * plan and status annotate it so a secrets job never reads as work the node's
 * automation will pick up. The note appears only while the job awaits a taker:
 * pending, or running on a claim no live session can act on — a claimed or
 * finished secrets job needs none. The pull itself names the contract beside
 * the claim: names only, resolved locally, values never sent. Text only: the
 * --json routes, jobs and pull stay the pure scope-filtered projection.
 */
import { describe, expect, it, vi } from 'vitest';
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

/** No agent-CLI binary exists: explicit --caps build is not an agent CLI anyway. */
const none: ProviderBinaryDeps = { home: '/nonexistent-home', execPath: '/nonexistent/node', executable: () => false };
/** A real version on every call keeps the self-update drift tag off the node lines. */
const version = () => '3.30.89';
const NOTE = 'secrets DEPLOY_KEY — manual pull; automated runners decline secret jobs';

describe('plan/status secrets-job manual-pull note', () => {
  it('annotates a routed secrets job in plan and a pending one in status, leaving plain jobs clean', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      expect(await cmdNodeFleet('join', ['--node', 'n', '--owner', 'acme', '--caps', 'build', '--json'],
        { store, phmVersion: version, cliBinaryDeps: none })).toBe(0);
      lines.length = 0;
      expect(await cmdNodeFleet('enqueue', ['--job', 'secy', '--owner', 'acme', '--secrets', 'DEPLOY_KEY', '--json'],
        { store })).toBe(0);
      expect(await cmdNodeFleet('enqueue', ['--job', 'plain', '--owner', 'acme', '--json'],
        { store })).toBe(0);
      lines.length = 0;
      expect(await cmdNodeFleet('plan', ['--owner', 'acme'],
        { store, phmVersion: version, cliBinaryDeps: none })).toBe(0);
      const plan = lines.at(-1)!;
      expect(plan).toContain(`secy -> n (${NOTE})`);
      expect(plan).toContain('plain -> n');
      expect(plan).not.toContain('plain -> n (secrets');
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'],
        { store, phmVersion: version, cliBinaryDeps: none })).toBe(0);
      const status = lines.at(-1)!;
      expect(status).toContain(`job secy pending (${NOTE})`);
      expect(status).toContain('job plain pending');
      expect(status).not.toContain('job plain pending (secrets');
    } finally { vi.restoreAllMocks(); }
  });

  it('drops the note once the secrets job is claimed, and restores it when the claim lapses', async () => {
    const lines = capture();
    try {
      let now = 1_000_000;
      const store = new MemoryStore();
      const deps = { store, now: () => now, phmVersion: version, cliBinaryDeps: none };
      expect(await cmdNodeFleet('join', ['--node', 'n', '--owner', 'acme', '--caps', 'build', '--json'], deps)).toBe(0);
      const session = (JSON.parse(lines.at(-1)!) as { session: number }).session;
      lines.length = 0;
      expect(await cmdNodeFleet('enqueue', ['--job', 'secy', '--owner', 'acme', '--secrets', 'DEPLOY_KEY', '--json'], deps)).toBe(0);
      lines.length = 0;
      // Pull the secrets job: it is now running under a live claim, so status
      // must not keep telling the operator it still needs a manual pull.
      expect(await cmdNodeFleet('pull', ['--node', 'n', '--session', String(session), '--json'], deps)).toBe(0);
      const claim = (JSON.parse(lines.at(-1)!) as { claim: { jobId: string; token: number; leaderToken: number } }).claim;
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      expect(lines.at(-1)!).toContain('job secy running (claimed by n)');
      expect(lines.at(-1)!).not.toContain(NOTE);
      // Completing it ends the story: a finished secrets job carries no note.
      expect(await cmdNodeFleet('complete', ['--job', claim.jobId, '--node', 'n', '--session', String(session),
        '--token', String(claim.token), '--leader-token', String(claim.leaderToken), '--result', 'done', '--json'], deps)).toBe(0);
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      expect(lines.at(-1)!).toContain('job secy completed by n');
      expect(lines.at(-1)!).not.toContain(NOTE);
      // A second secrets job pulled then left to lapse reads as awaiting a
      // taker again — the note returns with the re-routable claim.
      expect(await cmdNodeFleet('enqueue', ['--job', 'secy2', '--owner', 'acme', '--secrets', 'DEPLOY_KEY', '--json'], deps)).toBe(0);
      lines.length = 0;
      expect(await cmdNodeFleet('pull', ['--node', 'n', '--session', String(session), '--json'], deps)).toBe(0);
      const claim2 = (JSON.parse(lines.at(-1)!) as { claim: { jobId: string } }).claim;
      expect(claim2.jobId).toBe('secy2');
      lines.length = 0;
      // Past the 30 s claim and node TTLs the claim and session are both dead:
      // the job stays 'running' with no live claim, so it awaits a taker. With
      // no live node it is also unrouted, so the line carries the join fix —
      // the secrets note precedes it so the fix's command still ends the line.
      now += 31_000;
      expect(await cmdNodeFleet('status', ['--owner', 'acme'], deps)).toBe(0);
      const lapsed = lines.at(-1)!;
      expect(lapsed).toContain(`job secy2 running (no live claim) (${NOTE}) — No live node belongs to owner 'acme'`);
    } finally { vi.restoreAllMocks(); }
  });

  it('states the secrets contract on a text pull of a secret job, and only there', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const deps = { store, phmVersion: version, cliBinaryDeps: none };
      expect(await cmdNodeFleet('join', ['--node', 'n', '--owner', 'acme', '--caps', 'build', '--json'], deps)).toBe(0);
      const session = (JSON.parse(lines.at(-1)!) as { session: number }).session;
      lines.length = 0;
      expect(await cmdNodeFleet('enqueue', ['--job', 'secy', '--owner', 'acme', '--secrets', 'DEPLOY_KEY', '--json'], deps)).toBe(0);
      expect(await cmdNodeFleet('enqueue', ['--job', 'plain', '--owner', 'acme', '--json'], deps)).toBe(0);
      lines.length = 0;
      // Jobs route in enqueue order, so the first pull claims the secrets job.
      expect(await cmdNodeFleet('pull', ['--node', 'n', '--session', String(session)], deps)).toBe(0);
      const secy = lines.at(-1)!;
      expect(secy).toContain('Claimed secy (owner acme; secrets DEPLOY_KEY).');
      expect(secy).toContain('Secrets DEPLOY_KEY are names only');
      expect(secy).toContain("this machine's own custody");
      expect(secy).toContain('names, never values');
      expect(secy).toContain('every shipped automated runner declines secret jobs');
      // The plain job's pull carries no secrets paragraph.
      lines.length = 0;
      expect(await cmdNodeFleet('pull', ['--node', 'n', '--session', String(session)], deps)).toBe(0);
      const plain = lines.at(-1)!;
      expect(plain).toContain('Claimed plain (owner acme).');
      expect(plain).not.toContain('names only');
      // --json stays the pure projection: names ride job.secrets, no note text.
      lines.length = 0;
      expect(await cmdNodeFleet('enqueue', ['--job', 'secy2', '--owner', 'acme', '--secrets', 'DEPLOY_KEY', '--json'], deps)).toBe(0);
      lines.length = 0;
      expect(await cmdNodeFleet('pull', ['--node', 'n', '--session', String(session), '--json'], deps)).toBe(0);
      const pulled = JSON.parse(lines.at(-1)!);
      expect(pulled.job.secrets).toEqual(['DEPLOY_KEY']);
      expect(JSON.stringify(pulled)).not.toContain('names only');
    } finally { vi.restoreAllMocks(); }
  });

  it('leaves the --json plan and status views as the pure scope-filtered projection', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const deps = { store, phmVersion: version, cliBinaryDeps: none };
      expect(await cmdNodeFleet('join', ['--node', 'n', '--owner', 'acme', '--caps', 'build', '--json'], deps)).toBe(0);
      lines.length = 0;
      expect(await cmdNodeFleet('enqueue', ['--job', 'secy', '--owner', 'acme', '--secrets', 'DEPLOY_KEY', '--json'], deps)).toBe(0);
      lines.length = 0;
      expect(await cmdNodeFleet('plan', ['--owner', 'acme', '--json'], deps)).toBe(0);
      const plan = JSON.parse(lines.at(-1)!);
      expect(plan.routes).toEqual([expect.objectContaining({ jobId: 'secy', nodeId: 'n' })]);
      expect(JSON.stringify(plan)).not.toContain('manual pull');
      lines.length = 0;
      expect(await cmdNodeFleet('status', ['--owner', 'acme', '--json'], deps)).toBe(0);
      const status = JSON.parse(lines.at(-1)!);
      // Secret NAMES already ride JobView.secrets in --json; the note text does not.
      expect(status.jobs[0].secrets).toEqual(['DEPLOY_KEY']);
      expect(JSON.stringify(status)).not.toContain('manual pull');
    } finally { vi.restoreAllMocks(); }
  });
});
