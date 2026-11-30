/**
 * Built-in self-improvement backlog for Phantom (3.11 cloud lane).
 *
 * Each item is a COMPLETE brief for a Claude Code cloud session working in
 * ashlrai/phantom. The delivery contract (branch, draft PR, report block)
 * is appended by delivery-contract.ts — do not repeat it here. Items are
 * real gaps verified against master, highest leverage first. Operator and
 * Leader items are added at runtime in <cloudHome>/backlog.json.
 *
 * KEEP IT CURRENT: a stale item costs a whole cloud session that ends
 * "no-change". On 2026-10-15, 13 of the 14 items written for 3.10.1 were
 * already done on master (four of them confirmed by cloud sessions:
 * phantom #761, #762, #763 no-change and #766 partial), so they were
 * retired. Re-verify an item against master before adding it here.
 */
import type { CloudBacklogItem } from './types.js';
import type { MetricSpec } from '../improve/outcomes.js';

const REPO_NOTES = [
  'Repo: TypeScript (Node 22+/Bun), `npm ci` then verify with `npx tsc --noEmit -p tsconfig.json`,',
  '`npx tsc --noEmit -p src/web-ui/tsconfig.json`, `npx eslint <changed files>`, and the relevant',
  'tests: backend `npx vitest run <test files>`, web `npx vitest run --config vitest.config.web.ts <paths>`.',
  'Tests must stay HOME-isolated (never write a real ~/.ashlr). Never make paid model calls in tests.',
  'Some suites are macOS-only (sandbox-exec, custody, launchd); on Linux skip ones you did not touch.',
  'Keep changes focused; add a regression test for every behaviour change; write clear WHY comments.',
].join(' ');

const item = (id: string, priority: 1 | 2 | 3, area: string, title: string, task: string, metric?: MetricSpec): CloudBacklogItem =>
  Object.freeze({ id, priority, area, title, prompt: `${task}\n\n${REPO_NOTES}`, ...(metric ? { metric } : {}) });

/**
 * The repo's first declared outcome metric: scripts/metric-slot-plural-
 * count.mjs counts the `slot(s)` literal under src/ inside the measured
 * worktree — deterministic, dependency-free, and honest about its floor
 * (test fixtures and comments that must keep quoting the legacy wording
 * stay counted; only a decrease is an improvement).
 */
const SLOT_PLURAL_METRIC: MetricSpec = {
  name: 'slot-plural-literals',
  direction: 'decrease',
  runner: { kind: 'node', path: 'scripts/metric-slot-plural-count.mjs' },
};

export const BUILTIN_IMPROVEMENT_BACKLOG: readonly CloudBacklogItem[] = Object.freeze([
  item('server-slot-plurals', 2, 'ux', 'Pluralise runtime slot counts on the server',
    'User-facing reason strings still print the parenthesised plural "N slot(s)" instead of a plural sentence. Verified remaining sites on master: src/core/daemon/loop.ts, src/core/fleet/unfed-capacity.ts (two report lines), src/core/fleet/planner-autorun.ts and src/cli/fleet-stray-slots.ts; src/core/daemon/local-fleet.ts, src/core/fleet/tick-hooks-live.ts and src/core/fabric/resource-monitor.ts were already cleaned. Grep src/ for `slot(s)` and fix every remaining occurrence inside a user-facing reason or report string (test fixtures and comments that must keep quoting the legacy wording stay). Write "1 slot" / "2 slots" at the source with the shared countOf helper (src/core/fleet/dispatch-router.ts already exports it for its own reasons; reuse or move it rather than adding a second one). Keep machine-readable fields unchanged. Leave the web laneReasonText rewrite in src/web-ui/routes/verse/fleet/why-seat-model.ts and its fixtures in place: they exist to read OLDER daemons\' and the runtime journal\'s parenthesised wording — do not "fix" them. Update CLI/test expectations that pin the old strings.',
    SLOT_PLURAL_METRIC),
]);
