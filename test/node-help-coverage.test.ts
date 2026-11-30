/**
 * test/node-help-coverage.test.ts — every `phm node` verb the dispatcher
 * answers must be discoverable in the agent-facing command registries:
 * HELP_ENTRIES (`phm help`, `phm help --search`, `phm docs cli` →
 * docs/CLI-REFERENCE.md) and AGENT_COMMANDS (`phm docs --agent`).
 *
 * The collapsed node rows once named only 7 of ~25 verbs, so an outside
 * contributor's agent running `phm help --search capacity` or `phm help
 * node` could not find documented commands (node capacity, measure, lanes,
 * task-digest, route, self-update, bridge). This pins the full surface.
 */

import { describe, expect, it, beforeEach, afterEach } from 'vitest';

import { AGENT_COMMANDS, cmdHelp, HELP_ENTRIES, searchHelpEntries } from '../src/cli/help.js';
import { NODE_FLEET_VERBS } from '../src/cli/node-fleet-usage.js';

/**
 * Verbs cmdNode routes outside the fleet block (node.ts): bootstrap and the
 * modules it lazy-imports. Pinned literally so a new extra verb fails here
 * until both registries name it; fleet verbs come from NODE_FLEET_VERBS so
 * the same holds for join/beat/enqueue additions.
 */
const EXTRA_NODE_VERBS = [
  'bootstrap', 'bridge', 'capacity', 'contributor', 'lanes', 'light', 'measure', 'pool',
  'replica', 'route', 'rpc', 'run-once', 'self-update', 'task-digest',
  'watch', 'worker',
] as const;

const ALL_NODE_VERBS = [...NODE_FLEET_VERBS, ...EXTRA_NODE_VERBS];

/** Words a usage cell names: `|`/space separated verbs and flags stay whole (`run-once`, `--json`). */
function usageTokens(text: string): Set<string> {
  return new Set(text.split(/[^a-zA-Z0-9-]+/).filter(Boolean));
}

const helpRowsForNode = HELP_ENTRIES.filter((e) => e.cmd.startsWith('node '));
const agentRowsForNode = AGENT_COMMANDS.filter((e) => e.usage.startsWith('phm node '));

describe('node verb coverage in the agent-facing registries', () => {
  it('names every fleet verb in a HELP_ENTRIES node row', () => {
    for (const verb of NODE_FLEET_VERBS) {
      const covered = helpRowsForNode.some((e) => usageTokens(e.cmd).has(verb));
      expect(covered, `phm help has no node row naming '${verb}'`).toBe(true);
    }
  });

  it('names every extra verb in a HELP_ENTRIES node row', () => {
    for (const verb of EXTRA_NODE_VERBS) {
      const covered = helpRowsForNode.some((e) => usageTokens(e.cmd).has(verb));
      expect(covered, `phm help has no node row naming '${verb}'`).toBe(true);
    }
  });

  it('names every node verb in an AGENT_COMMANDS row', () => {
    for (const verb of ALL_NODE_VERBS) {
      const covered = agentRowsForNode.some((e) => usageTokens(e.usage).has(verb));
      expect(covered, `phm docs --agent has no node row naming '${verb}'`).toBe(true);
    }
  });

  it('keeps the measured contributor commands findable through help --search', () => {
    for (const term of ['capacity', 'measure', 'task-digest', 'self-update', 'bridge']) {
      const hits = searchHelpEntries(term);
      expect(
        hits.some((e) => e.cmd.startsWith('node ')),
        `help --search ${term} finds no node command`,
      ).toBe(true);
    }
  });
});

describe('phm help node end to end', () => {
  let captured: string[] = [];
  let origLog: typeof console.log;

  beforeEach(() => {
    captured = [];
    origLog = console.log;
    console.log = (...args: unknown[]) => { captured.push(args.map(String).join(' ')); };
  });

  afterEach(() => {
    console.log = origLog;
  });

  it('lists the measured and ops verbs that were previously invisible', async () => {
    expect(await cmdHelp(['node'])).toBe(0);
    const text = captured.join('\n');
    for (const fragment of ['capacity|measure|lanes|task-digest', 'self-update', 'bridge', 'pool|watch|worker']) {
      expect(text, `phm help node omits ${fragment}`).toContain(fragment);
    }
  });

  it('surfaces node capacity for a capacity search', async () => {
    expect(await cmdHelp(['--search', 'capacity'])).toBe(0);
    expect(captured.join('\n')).toContain('node capacity');
  });
});
