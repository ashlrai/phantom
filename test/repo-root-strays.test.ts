import { existsSync } from 'node:fs';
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
  { name: 'RQ-REALPRTITLES2Q7', expect: 'absent' },
  // Fleet job leftovers (RQ-EO-PHX-ROOT-STRAYS-2-1215); none were referenced by product code.
  { name: '.pr3510', expect: 'absent' },
  { name: 'BRIDGE_STAGED', expect: 'absent' },
  { name: 'handoff', expect: 'absent' },
  { name: 'review-patches', expect: 'absent' },
  { name: 'staging', expect: 'absent' },
  { name: 'pr-clear-1b-evidence', expect: 'absent' },
  { name: 'pr-clear-1b.tsv', expect: 'absent' },
  { name: '7573-unique-intent.patch', expect: 'absent' },
  { name: 'AUTHDRIFT-ROOT-1.notes.md', expect: 'absent' },
  { name: 'BRIDGE-TRIAGE-0.md', expect: 'absent' },
  { name: 'DESKTOP_UX_AUDIT.md', expect: 'absent' },
  { name: 'DRAIN_RESULTS.md', expect: 'absent' },
  { name: 'GROWTH-AUDIT.md', expect: 'absent' },
  { name: 'HANDOFF-README.md', expect: 'absent' },
  { name: 'OPENDOT-STATUS.md', expect: 'absent' },
  { name: 'RESULT.md', expect: 'absent' },
  { name: 'ROLLOUT-40.md', expect: 'absent' },
  { name: 'RQ-DRAIN-PHX-AUTH-06-RESULT.md', expect: 'absent' },
  { name: 'RQ-DRAIN-PHX-REB-13-RESULT.md', expect: 'absent' },
  { name: 'RQ-DRAIN-PHX-REB-14-RESULT.md', expect: 'absent' },
  { name: 'RQ-DRAIN-PHX-REB-16-RESULT.md', expect: 'absent' },
  { name: 'RQ-DRAIN-PHX-REB-19-RESULT.md', expect: 'absent' },
  { name: 'RQ-DRAIN-PHX-REB-21-RESULT.md', expect: 'absent' },
  { name: 'SHOTS.md', expect: 'absent' },
  { name: 'SLACK_SYNC_MASON_ONLY.md', expect: 'absent' },
  { name: 'bus-reachability-result.json', expect: 'absent' },
  { name: 'keep-list.tsv', expect: 'absent' },
  { name: 'master-green-result.md', expect: 'absent' },
  { name: 'phmdev-phantom-secrets.patch', expect: 'absent' },
  { name: 'temp_patch.md', expect: 'absent' },
  { name: 'usage-reader-audit.md', expect: 'absent' },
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
});
