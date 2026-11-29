/**
 * Secrets jobs name the manual pull they need on every lifecycle surface.
 *
 * Every shipped automated runner — the pool worker, the reference runner and
 * the light recipe — refuses a job that declares secret NAMES, so the job
 * completes only through a manual `phm node pull` whose operator resolves each
 * name from the pulling machine's own custody. Routing still assigns it, but
 * plan and status annotate it so a secrets job never reads as work the node's
 * automation will pick up. The plan/status note appears only while the job
 * awaits a taker: pending, or running on a claim no live session can act on —
 * a claimed or finished secrets job needs none. The enqueue route answer names
 * the same note the moment the job is queued (the flags' --secrets is the
 * stored spec verbatim when enqueued:true), and the pull that claims it states
 * the custody rule where the operator needs it. Text only: the --json routes,
 * jobs and replies stay the pure scope-filtered projection.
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

describe('enqueue/pull secrets-job manual-pull story', () => {
  it('names the manual pull on a routed enqueue and the custody rule on its pull', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const deps = { store, phmVersion: version, cliBinaryDeps: none };
      expect(await cmdNodeFleet('join', ['--node', 'n', '--owner', 'acme', '--caps', 'build', '--json'], deps)).toBe(0);
      const session = (JSON.parse(lines.at(-1)!) as { session: number }).session;
      lines.length = 0;
      // The first routing answer for a secrets job names the manual pull it
      // needs — the same note plan prints — instead of reading as work the
      // node's automation will pick up.
      expect(await cmdNodeFleet('enqueue', ['--job', 'secy', '--owner', 'acme', '--secrets', 'DEPLOY_KEY'], deps)).toBe(0);
      const enq = lines.at(-1)!;
      expect(enq).toBe(`Enqueued secy. Routes to n (${NOTE}).`);
      // A plain job's route answer stays clean.
      lines.length = 0;
      expect(await cmdNodeFleet('enqueue', ['--job', 'plain', '--owner', 'acme'], deps)).toBe(0);
      expect(lines.at(-1)!).toBe('Enqueued plain. Routes to n.');
      // The idempotent retry keeps its own wording — no note, no route repeat.
      lines.length = 0;
      expect(await cmdNodeFleet('enqueue', ['--job', 'secy', '--owner', 'acme', '--secrets', 'DEPLOY_KEY'], deps)).toBe(0);
      expect(lines.at(-1)!).toContain('already exists');
      expect(lines.at(-1)!).not.toContain(NOTE);
      // The pull that claims the secrets job states the custody rule where the
      // operator needs it: names are references resolved on this machine,
      // never sent — and --decline hands back a name that cannot resolve.
      lines.length = 0;
      expect(await cmdNodeFleet('pull', ['--node', 'n', '--session', String(session)], deps)).toBe(0);
      const pull = lines.at(-1)!;
      expect(pull).toContain('Claimed secy (owner acme; secrets DEPLOY_KEY).');
      expect(pull).toContain('Secret names are references, not values');
      expect(pull).toContain('own custody');
      expect(pull).toContain('release with --decline');
      expect(pull).toContain('Run: phm node renew');
    } finally { vi.restoreAllMocks(); }
  });

  it('keeps the enqueue note off unrouted jobs, --json replies and plain pulls', async () => {
    const lines = capture();
    try {
      const store = new MemoryStore();
      const deps = { store, phmVersion: version, cliBinaryDeps: none };
      // No live node: the secrets job cannot route, so the fix — not the
      // secrets note — is what the enqueue answer carries, matching plan.
      expect(await cmdNodeFleet('enqueue', ['--job', 'secy', '--owner', 'acme', '--secrets', 'DEPLOY_KEY'], deps)).toBe(0);
      const unrouted = lines.at(-1)!;
      expect(unrouted).toContain('Enqueued secy.');
      expect(unrouted).not.toContain(NOTE);
      // --json enqueue stays the pure reply: enqueued + route, no note text.
      lines.length = 0;
      expect(await cmdNodeFleet('enqueue', ['--job', 'secy2', '--owner', 'acme', '--secrets', 'DEPLOY_KEY', '--json'], deps)).toBe(0);
      const jsonOut = JSON.parse(lines.at(-1)!);
      expect(jsonOut).toMatchObject({ command: 'enqueue', jobId: 'secy2', enqueued: true });
      expect(JSON.stringify(jsonOut)).not.toContain('manual pull');
      // A pull of a job with no secret names prints no custody line. The
      // pending secrets jobs above would win the claim on this store, so the
      // plain scenario runs on a fresh one.
      const store2 = new MemoryStore();
      const deps2 = { store: store2, phmVersion: version, cliBinaryDeps: none };
      expect(await cmdNodeFleet('join', ['--node', 'n', '--owner', 'acme', '--caps', 'build', '--json'], deps2)).toBe(0);
      const session = (JSON.parse(lines.at(-1)!) as { session: number }).session;
      lines.length = 0;
      expect(await cmdNodeFleet('enqueue', ['--job', 'plain', '--owner', 'acme', '--json'], deps2)).toBe(0);
      lines.length = 0;
      expect(await cmdNodeFleet('pull', ['--node', 'n', '--session', String(session)], deps2)).toBe(0);
      const plainPull = lines.at(-1)!;
      expect(plainPull).toContain('Claimed plain');
      expect(plainPull).not.toContain('Secret names are references');
    } finally { vi.restoreAllMocks(); }
  });
});
