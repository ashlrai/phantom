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
import { NODE_CAPACITY_USAGE } from '../src/cli/node-capacity.js';
import { NODE_FLEET_USAGE, NODE_FLEET_VERBS } from '../src/cli/node-fleet-usage.js';
import { NODE_FLEET_FLAGS } from '../src/core/drive/nodes/commands.js';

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

  it('keeps the outside-contributor vocabulary findable through help --search', () => {
    // The community on-ramp's own words: an agent exploring with
    // `phm help --search contribute`, `--search community` or the
    // add-a-computer doc title must land on the contributor enrollment,
    // node-join and supply rows — a miss reads as "no such command".
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['contribute', 'node contributor'],
      ['community', 'node contributor'],
      ['contributor', 'node contributor'],
      ['add computer', 'node join'],
      ['add-a-computer', 'node join'],
      ['starter', 'fleet supply'],
    ];
    for (const [term, prefix] of cases) {
      const hits = searchHelpEntries(term);
      expect(
        hits.some((e) => e.cmd.startsWith(prefix)),
        `help --search ${term} finds no ${prefix} row`,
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

describe('fleet usage synopsis covers the accepted flag set', () => {
  const usageLines = NODE_FLEET_USAGE.split('\n\n')[0]!.split('\n').map(line => line.trim());
  // `list` and `status` share one synopsis line (`phm node list|status`).
  const synopsisFor = (verb: string): string => {
    const needle = verb === 'list' || verb === 'status' ? 'list|status' : verb;
    const line = usageLines.find(candidate => candidate.replace(/^Usage:\s*/, '').startsWith(`phm node ${needle} `));
    expect(line, `NODE_FLEET_USAGE has no synopsis line for 'phm node ${verb}'`).toBeDefined();
    return line!;
  };
  const namedFlags = (line: string): Set<string> => new Set(line.match(/--[a-z][a-z0-9-]*/g) ?? []);
  const parserFlags = (verb: string): string[] => [
    ...NODE_FLEET_FLAGS[verb]!.value,
    ...(NODE_FLEET_FLAGS[verb]!.boolean ?? []),
  ];
  // Flags a synopsis may name that the verb parser never sees: --json is
  // universal, --watch/--every are stripped by the keep-alive wrappers on
  // exactly the three verbs whose synopses nest them, and --task-file is
  // resolved into --task-part args by the enqueue wrapper before parsing —
  // runNodeFleet and the SSH endpoint never see it.
  const acceptedFlags = (verb: string): Set<string> => new Set([
    ...parserFlags(verb),
    '--json',
    ...(verb === 'join' || verb === 'beat' || verb === 'renew' ? ['--watch', '--every'] : []),
    ...(verb === 'enqueue' ? ['--task-file'] : []),
  ]);

  it('names every flag the fleet parser accepts', () => {
    for (const verb of NODE_FLEET_VERBS) {
      const named = namedFlags(synopsisFor(verb));
      const missing = parserFlags(verb).filter(flag => !named.has(flag));
      expect(missing, `'phm node ${verb}' accepts ${missing.join(', ')} but its usage line does not name it`).toEqual([]);
    }
  });

  it('names no flag the fleet parser would reject', () => {
    for (const verb of NODE_FLEET_VERBS) {
      const named = namedFlags(synopsisFor(verb));
      const rejected = [...named].filter(flag => !acceptedFlags(verb).has(flag));
      expect(rejected, `'phm node ${verb}' usage line names ${rejected.join(', ')}, which the verb rejects`).toEqual([]);
    }
  });
});

describe('node route catalog rows name the accepted flag set', () => {
  // `phm node route` is an extra verb: its canonical usage lives in
  // NODE_CAPACITY_USAGE, outside the NODE_FLEET_USAGE table the synopsis
  // tests above pin, so its two catalog rows drifted — they named
  // --outcomes-ledger while omitting --outcomes entirely. Both registries
  // must name every flag the route parser accepts and none it rejects.
  const routeSynopsis = NODE_CAPACITY_USAGE.split('\n').map(line => line.trim())
    .find(line => line.startsWith('phm node route '));
  const namedFlags = (text: string): Set<string> => new Set(text.match(/--[a-z][a-z0-9-]*/g) ?? []);
  const canonical = namedFlags(routeSynopsis ?? '');
  // AGENT_COMMANDS nests self-update after the route synopsis behind a '|' —
  // the inner (--capacity|--capacity-dir) alternation never spells 'phm node',
  // so slicing at the self-update command keeps only route's flags.
  const catalogRows: ReadonlyArray<readonly [string, string]> = [
    ['AGENT_COMMANDS', (AGENT_COMMANDS.find(e => e.usage.startsWith('phm node route '))?.usage ?? '')
      .slice(0, (AGENT_COMMANDS.find(e => e.usage.startsWith('phm node route '))?.usage ?? '').indexOf('phm node self-update'))],
    ['HELP_ENTRIES', HELP_ENTRIES.find(e => e.cmd.startsWith('node route '))?.cmd ?? ''],
  ];

  it('finds the canonical synopsis and both catalog rows', () => {
    expect(routeSynopsis, 'NODE_CAPACITY_USAGE has no route synopsis line').toBeDefined();
    expect(canonical.size).toBeGreaterThan(0);
    for (const [label, text] of catalogRows) {
      expect(text.length, `${label} has no node route row`).toBeGreaterThan(0);
    }
  });

  it.each(catalogRows)('%s names every flag route accepts', (_label, text) => {
    const named = namedFlags(text);
    const missing = [...canonical].filter(flag => !named.has(flag));
    expect(missing, `the row accepts ${missing.join(', ')} nowhere — an agent reading it cannot discover the flag`).toEqual([]);
  });

  it.each(catalogRows)('%s names no flag route rejects', (_label, text) => {
    const named = namedFlags(text);
    const rejected = [...named].filter(flag => !canonical.has(flag));
    expect(rejected, `the row names ${rejected.join(', ')}, which route rejects`).toEqual([]);
  });
});
