import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..');

/**
 * Worker leftovers at the repo root. Fixed name list; the repo is never
 * scanned, so re-landing any absent name fails this suite.
 */
const STRAYS = [
  { name: 'debug-31b3.mjs', expect: 'absent' },
  { name: 'notes.md', expect: 'absent' },
  { name: 'task_plan.md', expect: 'absent' },
  { name: '.pr3510', expect: 'absent' },
  { name: 'GROWTH-AUDIT.md', expect: 'absent' },
  { name: 'HANDOFF-README.md', expect: 'absent' },
  { name: 'OPENDOT-STATUS.md', expect: 'absent' },
  { name: 'SLACK_SYNC_MASON_ONLY.md', expect: 'absent' },
  { name: 'RQ-REALPRTITLES2Q7', expect: 'absent' },
  // Fleet job leftovers (RQ-EO-PHX-ROOT-STRAYS-2-1215); none were referenced by product code.
  { name: 'BRIDGE_STAGED', expect: 'absent' },
  { name: 'handoff', expect: 'absent' },
  { name: 'review-patches', expect: 'absent' },
  { name: 'staging', expect: 'absent' },
  { name: '7573-unique-intent.patch', expect: 'absent' },
  { name: 'AUTHDRIFT-ROOT-1.notes.md', expect: 'absent' },
  { name: 'BRIDGE-TRIAGE-0.md', expect: 'absent' },
  { name: 'DRAIN_RESULTS.md', expect: 'absent' },
  // Fleet job evidence and scratch removed in the 4.0.1 cleanup; .gitignore keeps them out.
  { name: '.bridge-evidence', expect: 'absent' },
  { name: 'RESULT.md', expect: 'absent' },
  { name: 'ROLLOUT-40.md', expect: 'absent' },
  { name: 'RQ-DRAIN-PHX-AUTH-06-RESULT.md', expect: 'absent' },
  { name: 'RQ-DRAIN-PHX-REB-13-RESULT.md', expect: 'absent' },
  { name: 'RQ-DRAIN-PHX-REB-14-RESULT.md', expect: 'absent' },
  { name: 'RQ-DRAIN-PHX-REB-16-RESULT.md', expect: 'absent' },
  { name: 'RQ-DRAIN-PHX-REB-19-RESULT.md', expect: 'absent' },
  { name: 'RQ-DRAIN-PHX-REB-21-RESULT.md', expect: 'absent' },
  { name: 'bus-reachability-result.json', expect: 'absent' },
  { name: 'keep-list.tsv', expect: 'absent' },
  { name: 'master-green-result.md', expect: 'absent' },
  { name: 'phmdev-phantom-secrets.patch', expect: 'absent' },
  { name: 'temp_patch.md', expect: 'absent' },
  { name: 'usage-reader-audit.md', expect: 'absent' },
  // Stray generated fast-gate output and worker goal scratch removed from root/build.
  { name: 'fast-gate-plan.json', expect: 'absent' },
  { name: 'build/goal.json', expect: 'absent' },
  { name: 'review-patches/7169.patch', expect: 'absent' },
  { name: 'review-patches/7197.patch', expect: 'absent' },
  // Stale root audit/capture notes and sandbox-fallback handoff RESULT.md dumps
  // removed so contributor checkouts stay free of worker job evidence.
  { name: 'handoff/RQ-APP-UX-1/RESULT.md', expect: 'absent' },
  { name: 'handoff/RQ-DRAIN-PHX-AUTH-01/RESULT.md', expect: 'absent' },
  { name: 'handoff/RQ-DRAIN-PHX-REB-02/RESULT.md', expect: 'absent' },
  { name: 'handoff/RQ-DRAIN-PHX-REB-06/RESULT.md', expect: 'absent' },
  { name: 'handoff/RQ-DRAIN-PHX-REB-11/RESULT.md', expect: 'absent' },
  { name: 'handoff/RQ-DRAIN-PHX-REB-15/RESULT.md', expect: 'absent' },
  { name: 'handoff/RQ-DRAIN-PHX-REB-17/RESULT.md', expect: 'absent' },
  { name: 'handoff/RQ-DRAIN-PHX-REB-18/RESULT.md', expect: 'absent' },
  { name: 'handoff/RQ-DRAIN-PHX-REB-30/RESULT.md', expect: 'absent' },
  { name: 'handoff/RQ-XPLAT-1/RESULT.md', expect: 'absent' },
  // Stale sandbox-fallback dumps and completed handoff transfer notes removed
  // so contributor checkouts stay free of worker scratch and host notes.
  { name: 'BRIDGE_STAGED', expect: 'absent' },
  { name: 'handoff/RQ-XPLAT-1', expect: 'absent' },
  { name: 'handoff/PCEB-19', expect: 'absent' },
  { name: 'staging/mason-only', expect: 'absent' },
  // Stale root worker incident dump (created when sandbox hit EPERM on
  // ~/.ashlr-runs/leader/INCIDENTS.md); runtime code reads leader/INCIDENTS.md.
  { name: 'INCIDENTS.md', expect: 'absent' },
  // Kept: scripts/ci-queue-report.mjs --help sends readers to RQ-QUEUE.md
  // for the capture envelope format.
  { name: 'RQ-QUEUE.md', expect: 'kept' },
  // RQ-ROOT-ARTIFACTS-1 removed the checked-in journal. .gitignore still
  // re-includes !/usage-readings.log so a local operator log is not swept.
  { name: 'usage-readings.log', expect: 'absent' },
] as const;

describe('repo root strays', () => {
  it.each(STRAYS.filter(stray => stray.expect === 'absent'))('%s must not exist at the repo root', ({ name }) => {
    expect(existsSync(join(ROOT, name)), `${name} re-landed at the repo root`).toBe(false);
  });

  it.each(STRAYS.filter(stray => stray.expect === 'kept'))('%s is intentionally kept and must remain', ({ name }) => {
    expect(existsSync(join(ROOT, name)), `${name} is still referenced; see this suite for why`).toBe(true);
  });

  it('ignores root worker notes and handoff RESULT.md dumps in .gitignore', () => {
    const ignoreLines = readFileSync(join(ROOT, '.gitignore'), 'utf8')
      .split(/\r?\n/)
      .map(line => line.trim());
    expect(ignoreLines).toContain('/BRIDGE_NOTES.md');
    expect(ignoreLines).toContain('/BRIDGE_STAGED/');
    expect(ignoreLines).toContain('/INCIDENTS.md');
    expect(ignoreLines).toContain('/RESULT.md');
    expect(ignoreLines).toContain('handoff/**/RESULT.md');
    expect(ignoreLines).toContain('/staging/mason-only/');
    expect(ignoreLines).toContain('dist/');
    expect(ignoreLines).toContain('*.tsbuildinfo');
    expect(ignoreLines).toContain('desktop/src-tauri/target/');
    expect(ignoreLines).toContain('*.bak');
    expect(ignoreLines).toContain('*.orig');
    expect(ignoreLines).toContain('*.rej');
    expect(ignoreLines).toContain('*.swp');
  });
});
