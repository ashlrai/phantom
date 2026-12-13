import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildFleetVerbCatalog, inferVerbEffect, type FleetVerbEffect } from '../src/core/fleet/fleet-verb-catalog.js';

const EFFECTS: readonly FleetVerbEffect[] = ['read', 'apply-gated', 'writes', 'unknown'];

function realSource(verb: string): string | null {
  try { return readFileSync(new URL(`../src/cli/fleet-${verb}.ts`, import.meta.url), 'utf8'); }
  catch { return null; }
}

describe('fleet verb catalog effect inference', () => {
  it('marks a verb with no write signals as read', () => {
    const source = "const usage = 'Usage: ashlr fleet merge-pace [--json]';\n"
      + "import { readFile } from 'node:fs/promises';\n"
      + 'export async function cmdFleetMergePace() { console.log((await readFile("m", "utf8")).length); return 0; }';
    expect(inferVerbEffect(source)).toBe('read');
  });

  it('marks an --apply-flag verb as apply-gated even when it can write', () => {
    const source = "const usage = 'Usage: ashlr fleet stray-stop [--apply]';\n"
      + "if (arg === '--apply') apply = true;\n"
      + 'if (apply) await killStray(pid);';
    expect(inferVerbEffect(source)).toBe('apply-gated');
  });

  it('marks a direct node:fs write as writes', () => {
    const source = "import { writeFile } from 'node:fs/promises';\n"
      + 'export async function cmdFleetWrite() { await writeFile("/tmp/x", "1"); return 0; }';
    expect(inferVerbEffect(source)).toBe('writes');
  });

  it('marks a parseArgs apply option as apply-gated', () => {
    // node:util parseArgs spells the opt-in flag as an option key, never as a
    // quoted '--apply' literal — without this the export verb reads as 'read'.
    const source = "import { parseArgs } from 'node:util';\n"
      + "const { values } = parseArgs({ options: { apply: { type: 'boolean' }, json: { type: 'boolean' } } });";
    expect(inferVerbEffect(source)).toBe('apply-gated');
  });

  it('marks a quoted --trust-worktree gate as apply-gated', () => {
    // done-evaluate refuses without the trust flag and executes the contract's
    // commands with it — an opt-in gate, not a plain read and not unconditional.
    const source = "if (arg === '--trust-worktree') trusted = true;";
    expect(inferVerbEffect(source)).toBe('apply-gated');
  });

  it('marks a gh pr close argv as writes', () => {
    const source = 'const result = await run(\'gh\', [\'pr\', \'close\', String(n), \'--repo\', REPO]);';
    expect(inferVerbEffect(source)).toBe('writes');
  });

  it('marks an unreadable source as unknown', () => {
    expect(inferVerbEffect(null)).toBe('unknown');
    expect(buildFleetVerbCatalog(['ghost'], () => null)[0]).toEqual({ verb: 'ghost', usage: null, summary: null, effect: 'unknown' });
  });

  it('keeps the effect field inside the catalog entry for every verb', () => {
    const entries = buildFleetVerbCatalog(
      ['needs-resolve', 'stray-stop', 'landed-sweep', 'merge-pace', 'queue-age'],
      realSource,
    );
    for (const entry of entries) expect(EFFECTS).toContain(entry.effect);
  });

  it('does not mark needs-resolve, stray-stop or landed-sweep as read over the real registry', () => {
    const entries = buildFleetVerbCatalog(['needs-resolve', 'stray-stop', 'landed-sweep'], realSource);
    for (const entry of entries) {
      expect(entry.effect, `${entry.verb} must not classify as read`).not.toBe('read');
    }
    expect(entries.find(e => e.verb === 'stray-stop')?.effect).toBe('apply-gated');
    expect(entries.find(e => e.verb === 'landed-sweep')?.effect).toBe('apply-gated');
  });

  it('marks the bus/work-feed and fleet report reads as read over the real registry', () => {
    // These verbs' only write-path signal was a data identifier or pure helper
    // whose name opens with a mutating lead word — claimKey, launchGuard, runMs,
    // readReadyRetryBlocks, parseClaimKey and the like, plus report fields
    // (retryJobs), dep option names (writeAudit), a comment mention (sendGate),
    // local read helpers (runEvalReport, openError) and hold-list path
    // variables (holdFile/holdPath/holdSource). The catalog must report them
    // 'read' so an agent can tell a report from a mutation.
    const reads = [
      'admission', 'bus-follow', 'bus-status', 'bus-thread', 'canary-ladder',
      'caps-route', 'channel-health', 'ci-nightly', 'claim-execution', 'coding-regret',
      'coding-sample', 'defer-stale', 'dot-evidence', 'draft-check',
      'edges', 'email-diagnosis', 'eval-report', 'gmail-status', 'idle-slots', 'job-precheck',
      'job-read', 'job-shape', 'lane-stall', 'lane-starve', 'launch-stall',
      'launch-wait', 'launchable', 'launches', 'message-graph', 'messages',
      'needs', 'peer-ledger', 'queue-shape', 'rebase-plan', 'recheck',
      'returns-check', 'review-pick', 'route-pins', 'router-weights',
      'run-events', 'runtime', 'session-economics', 'slack-trace',
      'staging-inventory', 'staging-inventory-batch', 'stranded', 'surface-owner',
      'trim', 'update-why', 'vitals', 'wakes', 'work-board', 'work-feed',
      'work-mine', 'work-state', 'work-statuses', 'work-trace', 'write-budget',
    ];
    const entries = buildFleetVerbCatalog(reads, realSource);
    for (const entry of entries) {
      expect(entry.effect, `${entry.verb} is a read-only report`).toBe('read');
    }
  });

  it('keeps verbs that share allowlisted names but really mutate out of read', () => {
    // The same claimKey/claimNotice*/resolve*/run*/archive* identifiers appear in
    // mutating verbs; each carries a real write signal of its own and must stay
    // non-read — the allowlist names are pure, never the write.
    const writers = [
      'needs-resolve', 'claim-drift', 'claim-notices', 'claim-bind', 'coordination',
      'imessage-tasks', 'teammate-tasks', 'reserves', 'gmail-archive-plan',
      'gmail-triage', 'staging-inventory-retry', 'cos-loop', 'session',
      'post-merge-verify', 'chief-of-staff', 'merge-batch-run',
      'planner', 'local-gate', 'gate-run', 'config', 'usage', 'output-eval',
      'reverts', 'guidance', 'leader-seat', 'leader-facts', 'roster', 'org-sync',
      'app-ensure', 'self-tick-check',
    ];
    const entries = buildFleetVerbCatalog(writers, realSource);
    for (const entry of entries) {
      expect(entry.effect, `${entry.verb} must not classify as read`).not.toBe('read');
    }
  });

  it('reports verbs whose writes hide in core or behind opt-in flags', () => {
    // owner-pull appends to the owner thread, proof capture writes the proof
    // bundle and open-prs rewrites its snapshot cache — all inside src/core,
    // invisible to the per-file scan, so the catalog pins them 'writes'.
    // done-evaluate refuses without --trust-worktree and eval-prs-export and
    // imessage-tasks preview by default: opt-in gates report 'apply-gated',
    // never a misleading 'read'.
    // The second group writes on a subcommand or flag the per-file scan
    // cannot see either: bus-peers --to posts to the bus, context-pack build
    // requires its CTXPACK audit append, cos ask enqueues intake, cos-decline
    // writes delivery state, install writes the review bundle, intent-import
    // transacts the ledger, lane-auth raises Asks cards, pulse --alerts
    // notifies, report-ledger-build writes report files and review-take
    // claims on the coordination ledger.
    const entries = buildFleetVerbCatalog(
      ['owner-pull', 'proof', 'open-prs', 'done-evaluate', 'eval-prs-export', 'imessage-tasks',
        'bus-peers', 'context-pack', 'cos', 'cos-decline', 'install', 'intent-import',
        'lane-auth', 'pulse', 'report-ledger-build', 'review-take'],
      realSource,
    );
    const byVerb = new Map(entries.map(entry => [entry.verb, entry.effect]));
    expect(byVerb.get('owner-pull')).toBe('writes');
    expect(byVerb.get('proof')).toBe('writes');
    expect(byVerb.get('open-prs')).toBe('writes');
    expect(byVerb.get('done-evaluate')).toBe('apply-gated');
    expect(byVerb.get('eval-prs-export')).toBe('apply-gated');
    expect(byVerb.get('imessage-tasks')).toBe('apply-gated');
    for (const verb of ['bus-peers', 'context-pack', 'cos', 'cos-decline', 'install',
      'intent-import', 'lane-auth', 'pulse', 'report-ledger-build', 'review-take']) {
      expect(byVerb.get(verb), `${verb} writes on a path the scan cannot see`).toBe('writes');
    }
  });

  it('resolves a coordination delegation shim to the delegated subcommand effect', () => {
    const shim = (sub: string) => `export const usage = 'Usage: ashlr fleet demo [--json]';\n`
      + `export async function cmdFleetDemo(args: string[]) { return cmdFleetCoordination(['${sub}', ...args]); }`;
    // The shim's own source carries no write signal — the per-file scan alone
    // would report 'read' for every one of these.
    expect(inferVerbEffect(shim('post'))).toBe('read');
    const entries = buildFleetVerbCatalog(['demo'], verb => verb === 'demo' ? shim('post') : realSource(verb));
    expect(entries[0]?.effect).toBe('writes');
    expect(buildFleetVerbCatalog(['demo'], () => shim('inbox'))[0]?.effect).toBe('read');
    // A delegation the table does not know reports unknown, never a guessed read.
    expect(buildFleetVerbCatalog(['demo'], () => shim('mystery'))[0]?.effect).toBe('unknown');
  });

  it('classifies the real coordination aliases by their delegated subcommand', () => {
    const entries = buildFleetVerbCatalog(
      ['assign', 'board', 'claim', 'handoff', 'inbox', 'post', 'release'],
      realSource,
    );
    const byVerb = new Map(entries.map(entry => [entry.verb, entry.effect]));
    expect(byVerb.get('assign')).toBe('writes');
    expect(byVerb.get('claim')).toBe('writes');
    expect(byVerb.get('handoff')).toBe('writes');
    expect(byVerb.get('post')).toBe('writes');
    expect(byVerb.get('release')).toBe('writes');
    expect(byVerb.get('board')).toBe('read');
    expect(byVerb.get('inbox')).toBe('read');
  });

  it('covers every coordination subcommand a fleet shim delegates to', () => {
    // Drift guard: any fleet-<verb>.ts forwarding a literal subcommand to
    // cmdFleetCoordination must land in COORDINATION_SUB_EFFECTS, or the
    // catalog reports 'unknown' instead of guessing.
    const cliDir = new URL('../src/cli/', import.meta.url);
    const delegated = new Map<string, string>();
    for (const file of readdirSync(cliDir)) {
      if (!/^fleet-[a-z0-9-]+\.ts$/.test(file)) continue;
      const source = readFileSync(new URL(file, cliDir), 'utf8');
      const sub = /\bcmdFleetCoordination\(\[\s*'([a-z]+)'/.exec(source)?.[1];
      if (sub !== undefined) delegated.set(file, sub);
    }
    expect(delegated.size).toBeGreaterThan(0);
    for (const [file, sub] of delegated) {
      const source = readFileSync(new URL(file, cliDir), 'utf8');
      const verb = file.replace(/^fleet-/, '').replace(/\.ts$/, '');
      const entry = buildFleetVerbCatalog([verb], name => name === verb ? source : null)[0];
      expect(entry?.effect, `${file} delegates '${sub}' with no catalog effect`).not.toBe('unknown');
    }
  });
});
