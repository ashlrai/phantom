/**
 * Startup import budgets for the bare CLI entry (what every `phm` command,
 * `--version` and internal re-entry helper loads first) and the two heaviest
 * common paths: the MCP gateway (`phm mcp`, started by every editor session),
 * `phm doctor` / `phm init`, and `phm status --json` (what dashboards and
 * scripts poll).
 *
 * Startup time there is module loading: a profile of the gateway showed about
 * three quarters of `initialize` in resolve, stat, read, compile and link. So
 * this suite walks the STATIC import graph (what Node must load before the
 * first line of the command runs) and fails when a heavy graph that is only
 * needed by a later call becomes reachable again. Literal `import()` calls
 * are not followed: they are the fix, not the cost.
 *
 * Pure: parses source files, spawns nothing.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Static import and re-export specifiers that survive compilation. */
function staticSpecifiers(file: string): string[] {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.ES2022, false);
  const out: string[] = [];
  for (const node of source.statements) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      const named = clause && !clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings)
        ? clause.namedBindings.elements : null;
      if (clause?.isTypeOnly || (named && named.length > 0 && named.every(element => element.isTypeOnly))) continue;
      out.push(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const named = node.exportClause && ts.isNamedExports(node.exportClause) ? node.exportClause.elements : null;
      if (node.isTypeOnly || (named && named.length > 0 && named.every(element => element.isTypeOnly))) continue;
      out.push(node.moduleSpecifier.text);
    }
  }
  return out;
}

function resolveLocal(from: string, specifier: string): string | null {
  const base = resolve(dirname(from), specifier);
  for (const candidate of [base.replace(/\.js$/, '.ts'), base.replace(/\.js$/, '.tsx'), base.replace(/\.mjs$/, '.mts')]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/** Source files and bare packages Node loads before any code in `roots` runs. */
function startupClosure(roots: string[]): { files: Set<string>; packages: Set<string> } {
  const files = new Set<string>();
  const packages = new Set<string>();
  const stack = roots.map(root => resolve(ROOT, root));
  while (stack.length > 0) {
    const file = stack.pop()!;
    const rel = relative(ROOT, file).split('\\').join('/');
    if (files.has(rel)) continue;
    files.add(rel);
    for (const specifier of staticSpecifiers(file)) {
      if (!specifier.startsWith('.')) {
        if (!specifier.startsWith('node:')) packages.add(specifier);
        continue;
      }
      const target = resolveLocal(file, specifier);
      if (target) stack.push(target);
    }
  }
  return { files, packages };
}

describe('startup import graph', { timeout: 120_000 }, () => {
  it('keeps the config store and desktop index off the bare CLI entry', () => {
    // Every command pays for src/cli/index.ts's static graph before dispatch.
    // Only index/go/status/ls/open/tidy/config need these; they load on demand.
    const { files } = startupClosure(['src/cli/index.ts']);
    for (const onDemand of [
      'src/core/config.ts', // pulls the local store lock, private storage and secret scrubbing
      'src/core/index-engine.ts',
      'src/core/tidy.ts',
      'src/cli/open.ts',
      'src/cli/picker.ts',
      'src/cli/status.ts',
    ]) {
      expect(files, `${onDemand} is loaded by every phm command again`).not.toContain(onDemand);
    }
    // 29 source modules while those were static imports, 12 after.
    expect(files.size).toBeLessThan(20);
  });

  it('keeps call-time graphs off MCP gateway startup', () => {
    // What `phm mcp` loads before it can answer initialize and tools/list.
    const { files } = startupClosure([
      'src/cli/index.ts', 'src/cli/mcp.ts', 'src/core/mcp-gateway.ts', 'src/core/mcp-native-fleet.ts', 'src/core/mcp-registry.ts',
    ]);
    expect(files).toContain('src/core/mcp-native.ts');
    for (const callTime of [
      'src/core/comms/unified-inbox.ts', // 250+ modules; installed before the first tool call
      'src/core/comms/owner-channel.ts', // owner-thread tools
      'src/core/devin/service.ts', // agent roster's Devin probe
      'src/core/mcp-firm-resources.ts', // resources/list and resources/read
      'src/core/fleet/family-yield.ts', // family-named drop-job writes
      'src/core/fleet/stray-slots.ts',
    ]) {
      expect(files, `${callTime} is loaded at gateway startup again`).not.toContain(callTime);
    }
    // 794 source modules before these graphs became call-time imports, 174 after.
    expect(files.size).toBeLessThan(230);
  });

  it('keeps the disk census graph off the fleet CLI handler', () => {
    // formatFleetStatus renders a disk report; only the call-time scan reads wt-census.
    const { files } = startupClosure(['src/cli/fleet.ts']);
    expect(files).toContain('src/core/fleet/disk-attribution-format.ts');
    for (const scan of ['src/core/fleet/disk-attribution.ts', 'src/core/fleet/wt-census.ts', 'src/core/fleet/wt-audit.ts']) {
      expect(files, `${scan} is a static import of the fleet handler again`).not.toContain(scan);
    }
  });

  it('keeps the send gate and sandbox policy off the read-only bus handler', () => {
    // bus-unified checks the kill switch and pause flag only when it posts, so
    // the gate loads on the first send; listing and reading never need it.
    const { files } = startupClosure(['src/cli/bus.ts']);
    expect(files).toContain('src/core/agents/bus-unified.ts');
    for (const gate of ['src/core/agents/send-gate.ts', 'src/core/sandbox/policy.ts']) {
      expect(files, `${gate} is a static import of the bus handler again`).not.toContain(gate);
    }
  });

  it('keeps the drop-job writer graph and zod off phm doctor', () => {
    const { files, packages } = startupClosure(['src/cli/index.ts', 'src/cli/doctor-init.ts']);
    expect(files).toContain('src/core/doctor.ts');
    expect(files).not.toContain('src/core/fleet/drop-job-writer.ts');
    expect(files).not.toContain('src/core/fleet/family-yield.ts');
    expect([...packages]).not.toContain('zod');
    // 163 source modules while ingest-drift read its constants through the writer, 68 after.
    expect(files.size).toBeLessThan(100);
  });

  it('keeps the web API server graph off phm status --json', () => {
    // cmdStatus --json imports the first three; every snapshot then imports
    // fleet-truth, which imports lane-console. All five load on each call.
    const { files, packages } = startupClosure([
      'src/cli/index.ts',
      'src/core/verse/fleet-live-api.ts',
      'src/core/fabric/resource-view-store.ts',
      'src/core/fleet/live-status.ts',
      'src/core/fleet/fleet-truth.ts',
      'src/core/fleet/lane-console.ts',
    ]);
    expect(files).toContain('src/core/web/api-http-helpers.ts');
    // fleet-live-api needs only sendJson, readBody and passesMutationGate;
    // the web/api.ts barrel drags the whole HTTP server graph in with them.
    expect(files, 'src/core/web/api.ts is loaded by phm status --json again').not.toContain('src/core/web/api.ts');
    // The pure lane and route-key helpers live in small modules; loading the
    // Tier-1 planner for them used to add another ~450 source files.
    expect(files, 'src/core/fleet/dispatch-router.ts is loaded by phm status --json again')
      .not.toContain('src/core/fleet/dispatch-router.ts');
    expect([...packages]).not.toContain('tar');
    expect([...packages]).not.toContain('jose');
    // 895 source files through the router barrels before the read path was
    // split into its own small helpers.
    expect(files.size).toBeLessThan(250);
  });

  it('keeps zod off the lane console behind phm fleet reads', () => {
    // lane-console needs only readingIsFresh from usage/sensor-reading.ts,
    // which now builds its zod schema on first validation.
    const { files, packages } = startupClosure(['src/core/fleet/lane-console.ts']);
    expect(files).toContain('src/core/usage/sensor-reading.ts');
    expect([...packages]).not.toContain('zod');
    expect(files.size).toBeLessThan(70);
  });

  it('keeps the router outcome ledger and leader network off the lane console and owner mailbox', () => {
    // parseReadyTsv callers (72 CLI handlers) never read the jobs ledger, and
    // mailbox readers never deliver: both load their heavy graph on first call.
    const lane = startupClosure(['src/core/fleet/lane-console.ts']).files;
    expect(lane, 'router/outcomes.ts is loaded by lane-console startup again').not.toContain('src/core/router/outcomes.ts');
    expect(lane.size).toBeLessThan(40);
    const mailbox = startupClosure(['src/core/comms/leader-mailbox.ts']).files;
    expect(mailbox, 'leader-network-runtime.ts is loaded by leader-mailbox startup again')
      .not.toContain('src/core/agents/leader-network-runtime.ts');
  });

  it('keeps the outcome, audit and lifecycle readers off phm skills startup', () => {
    // Each skills verb loads its own core graph on first use, so usage and
    // bad-argument paths (and plain `list`) never load the trajectory reader.
    const { files } = startupClosure(['src/cli/skills.ts']);
    for (const callTime of [
      'src/core/fleet/skill-outcomes.ts',
      'src/core/fleet/skill-jobs-evidence.ts',
      'src/core/fleet/installed-panels.ts',
      'src/core/fleet/skill-list.ts',
      'src/core/fleet/skill-lifecycle.ts',
      'src/core/fleet/external-skill-audit.ts',
    ]) {
      expect(files, `${callTime} is loaded at phm skills startup again`).not.toContain(callTime);
    }
    // 450 source modules with every reader imported up front, 1 after.
    expect(files.size).toBeLessThan(5);
  });

  it('keeps the task router off phm select and the comms and bus status readers', () => {
    // The bandit needs one constant from learned-router.ts, and comms-agent
    // run.ts routes a lane only when no lane is injected.
    for (const [root, budget, before] of [
      ['src/cli/select.ts', 200, 420],
      ['src/cli/comms-agent.ts', 250, 481],
      ['src/cli/fleet-bus-status.ts', 400, 604],
    ] as const) {
      const { files } = startupClosure([root]);
      expect(files, `${root} loads src/core/run/router.ts again`).not.toContain('src/core/run/router.ts');
      expect(files, `${root} loads src/core/run/learned-router.ts again`).not.toContain('src/core/run/learned-router.ts');
      // `before` source modules while the router graph was static.
      expect(files.size, `${root} was ${before}`).toBeLessThan(budget);
    }
  });

  it('keeps the message reader off phm bus post, tail and ack', () => {
    // Agents post and tail on every job. The log needs agent-log.ts and the
    // --since parser, which used to live in the message reader.
    const { files, packages } = startupClosure(['src/cli/bus-log.ts']);
    expect(files).toContain('src/core/fleet/agent-log.ts');
    expect(files, 'phm bus post loads the message reader again').not.toContain('src/core/fleet/agent-messages.ts');
    expect([...packages]).toEqual([]);
    // 134 source modules through agent-messages.ts, 8 after.
    expect(files.size).toBeLessThan(15);
  });

  it('keeps the world reader off phm claim', () => {
    // work-visibility.ts serves `phm claim` and `phm context --for-agent`;
    // only the second reads the world model.
    const { files, packages } = startupClosure(['src/cli/work-visibility.ts']);
    expect(files).toContain('src/core/agents/claim-store.ts');
    expect(files, 'phm claim loads the world reader again').not.toContain('src/core/world/read.ts');
    expect([...packages]).not.toContain('tar');
    // 303 source modules while the world reader was a static import, 18 after.
    expect(files.size).toBeLessThan(30);
  });

  it('keeps the self-tick step graph off fleet self-tick --status, --last and --help', () => {
    // The fifteen step verbs load only once a pass starts. Before, the
    // read-only modes loaded 799 source modules (1.5 s for --help).
    const { files } = startupClosure(['src/cli/fleet-self-tick.ts']);
    for (const lazy of [
      'src/core/fleet/self-tick.ts', 'src/cli/fleet-planner-tick.ts', 'src/cli/fleet-reset-release.ts',
      'src/cli/fleet-cos-work.ts', 'src/cli/fleet-recheck-record.ts',
    ]) {
      expect(files, `phm fleet self-tick loads ${lazy} up front again`).not.toContain(lazy);
    }
    expect(files.size).toBeLessThan(20);
    // The last-run reader (also behind the Verse GET route and the MCP fleet
    // server) needs only the step order, which lives in the hooks leaf:
    // 257 source modules through self-tick.ts, 6 after.
    for (const reader of ['src/core/fleet/self-tick-last.ts', 'src/core/fleet/self-tick-status.ts']) {
      const closure = startupClosure([reader]).files;
      expect(closure, `${reader} loads the self-tick runner again`).not.toContain('src/core/fleet/self-tick.ts');
      expect(closure.size).toBeLessThan(15);
    }
  });

  it('keeps the world reader off the inbox and work-mine verbs that read leader-office assignments', () => {
    // unified-inbox.ts imports readLeaderOfficePending from leader-office.ts,
    // which used to import the world reader statically for one async call.
    const { files } = startupClosure(['src/core/agents/leader-office.ts']);
    expect(files, 'leader-office.ts loads the world reader again').not.toContain('src/core/world/read.ts');
    // 310 source modules while the world reader was a static import, 65 after.
    expect(files.size).toBeLessThan(100);
    const inbox = startupClosure(['src/cli/comms-inbox.ts']);
    expect(inbox.files, 'phm comms inbox loads the world reader again').not.toContain('src/core/world/read.ts');
  });

  it('keeps the web API router off every API handler that only writes a response', () => {
    // sendJson, readBody and passesMutationGate live in api-http-helpers.ts.
    // Importing them from web/api.ts pulled the whole router (863 modules)
    // into phm fleet map, fleet org and library, which only need a handler.
    const sources = [
      'src/cli/fleet-map.ts', 'src/cli/fleet-org.ts', 'src/cli/library.ts',
      'src/core/verse/fleet-org-map-api.ts', 'src/core/verse/leader-attachment-list.ts',
    ];
    for (const source of sources) {
      const { files } = startupClosure([source]);
      expect(files, `${source} loads the web API router again`).not.toContain('src/core/web/api.ts');
    }
    // 899 source modules before, 552 after (the rest is fleet-live-api.ts).
    expect(startupClosure(['src/cli/fleet-map.ts']).files.size).toBeLessThan(700);
    expect(startupClosure(['src/cli/library.ts']).files.size).toBeLessThan(100);
  });

  it('keeps the bus router, chat and fleet readers off phm agents', () => {
    // agents-bus-contract.ts is the `phm agents` dispatcher. It imported the
    // 3,000-line unified bus router, chat and the edges reader statically, so
    // `agents bus contract` and `agents list` loaded 851 modules for nothing.
    const { files } = startupClosure(['src/cli/agents-bus-contract.ts']);
    for (const lazy of [
      'src/cli/agents-bus-unified.ts', 'src/cli/agents-chat.ts', 'src/cli/agents.ts',
      'src/core/agents/bus-cli-adapters.ts', 'src/core/fleet/fleet-edges.ts', 'src/core/agents/channel-registry.ts',
    ]) {
      expect(files, `phm agents loads ${lazy} up front again`).not.toContain(lazy);
    }
    expect(files.size).toBeLessThan(60);
  });

  it('keeps single-verb readers off the unified bus router', () => {
    // Every `phm agents bus <verb>` (dm, post, inbox, claim, ...) and the bare
    // `phm agents` usage text load this router. Four verbs (status, work mine,
    // send, id list) pulled the seam registry, the run router and the provider
    // senders into all of them.
    const { files, packages } = startupClosure(['src/cli/agents-bus-unified.ts']);
    for (const lazy of [
      'src/core/agents/bus-work-mine.ts', 'src/core/agents/bus-work-mine-seats.ts',
      'src/core/agents/bus-status-channels.ts', 'src/core/agents/bus-status.ts',
      'src/core/agents/bus-provider-send.ts', 'src/core/bots/seats.ts',
    ]) {
      expect(files, `phm agents bus loads ${lazy} up front again`).not.toContain(lazy);
    }
    expect([...packages]).not.toContain('tar');
    expect([...packages]).not.toContain('jose');
    // 846 source modules before, 151 after.
    expect(files.size).toBeLessThan(190);
  });

  it('keeps the sub-CLIs off the phm comms dispatcher', () => {
    // comms.ts dispatches to six sub-CLIs; importing them statically cost
    // every `phm comms` verb the unified inbox and the diagnose graph.
    const { files } = startupClosure(['src/cli/comms.ts']);
    for (const lazy of [
      'src/cli/comms-inbox.ts', 'src/cli/comms-diagnose.ts', 'src/cli/comms-bus.ts',
      'src/cli/comms-owner-thread.ts', 'src/cli/comms-requests.ts', 'src/cli/comms-leader-network.ts',
    ]) {
      expect(files, `phm comms loads ${lazy} up front again`).not.toContain(lazy);
    }
    // 808 source modules before, 255 after (the rest is the comms cycle).
    expect(files.size).toBeLessThan(320);
  });

  it('keeps the router gateway off phm run and phm runs', () => {
    // Only a routed model flag needs it. 414 source modules before, 301 after.
    const { files } = startupClosure(['src/cli/run.ts']);
    expect(files, 'phm run loads the router gateway again').not.toContain('src/cli/router-gateway.ts');
    expect(files).toContain('src/core/router-gateway/config.ts');
    expect(files.size).toBeLessThan(360);
  });

  it('keeps the daemon loop off the first-run verbs (onboard, demo, stack)', () => {
    // `phm onboard` and `phm demo` only need tick() on one branch, and
    // `phm stack` reaches onboard.ts for promptConfirm. The loop pulled about
    // 450 modules in up front: 614/672/616 source modules before, 164/263/166
    // after (cold import 450 ms -> 125 ms for onboard and stack).
    for (const [root, max] of [['src/cli/onboard.ts', 220], ['src/cli/demo.ts', 320], ['src/cli/stack.ts', 220]] as const) {
      const { files } = startupClosure([root]);
      expect(files, `${root} loads the daemon loop up front again`).not.toContain('src/core/daemon/loop.ts');
      expect(files.size).toBeLessThan(max);
    }
  });

  it('keeps the leader-inbox and job-detail graphs off the unified bus readers', () => {
    // bus-unified only needs the 'leaders' constant and isFleetJobId, both
    // import-free in bus-envelope. 137 source modules before, about 46 after;
    // every bus-reading verb (sessions, comms, work-mine) inherits the saving.
    const { files } = startupClosure(['src/core/agents/bus-unified.ts']);
    expect(files, 'bus-unified loads the leader inbox graph again').not.toContain('src/core/fleet/bus-leader-inbox.ts');
    expect(files, 'bus-unified loads the job-detail graph again').not.toContain('src/core/fleet/runs-job-detail.ts');
    expect(files.size).toBeLessThan(70);
  });

  it('keeps the loop collector off the readers that only need the runs path or a file tail', () => {
    // runsRoot and readTail lived in metrics/loop-collect.ts, so 44 readers
    // loaded the whole collector (node profiles, queue admission, zod: 56
    // source modules and 95 package files) for a path join or a bounded read.
    // Both now sit in fleet/ledger-lines.ts, which imports node builtins only.
    const host = startupClosure(['src/core/fleet/ledger-lines.ts']);
    expect([...host.files]).toEqual(['src/core/fleet/ledger-lines.ts']);
    expect([...host.packages]).toEqual([]);
    // Source modules before -> after: fleet-ttm 57 -> 2, fleet-aborts 58 -> 3,
    // jobs-cost 94 -> 20, host-leftovers 90 -> 12, job-clocks 90 -> 16. model-caps
    // drops its private copy of runsRoot and stays at 3.
    for (const [root, max] of [
      ['src/cli/fleet-ttm.ts', 8], ['src/cli/fleet-aborts.ts', 8], ['src/cli/jobs-cost.ts', 30],
      ['src/core/fleet/host-leftovers.ts', 20], ['src/core/fleet/job-clocks.ts', 24], ['src/core/fleet/model-caps.ts', 8],
    ] as const) {
      const { files, packages } = startupClosure([root]);
      expect(files, `${root} loads the loop collector again; import runsRoot and readTail from fleet/ledger-lines.js`)
        .not.toContain('src/core/metrics/loop-collect.ts');
      expect([...packages], `${root} loads zod again`).not.toContain('zod');
      expect(files.size).toBeLessThan(max);
    }
  });

  it('keeps the lane console off importers of the parked-queue reader', () => {
    // runs-parked-queue needs parseReadyTsv only inside readFleetQueue, and
    // 344 CLI handlers reach this file for readSource or the ledger field
    // readers in empty-cause. 58 source modules before, 6 after.
    for (const [root, max] of [
      ['src/core/fleet/runs-parked-queue.ts', 12], ['src/core/fleet/empty-cause.ts', 14], ['src/core/fleet/fleet-held.ts', 16],
    ] as const) {
      const { files } = startupClosure([root]);
      expect(files, `${root} loads the lane console up front again`).not.toContain('src/core/fleet/lane-console.ts');
      expect(files.size).toBeLessThan(max);
    }
    // `phm fleet` itself: 70 source modules before, 26 after.
    expect(startupClosure(['src/cli/fleet.ts']).files.size).toBeLessThan(40);
  });

  it('keeps the forum service off importers of the channel envelope', () => {
    // Only an accepted message is handed to the forum. 133 source modules
    // before, 48 after; `phm today` 231 -> 150 and `phm asks` 174 -> 102 with
    // the two changes above.
    const { files } = startupClosure(['src/core/fleet/channel-envelope.ts']);
    expect(files, 'channel-envelope loads the forum service up front again').not.toContain('src/core/fleet/forum/service.ts');
    expect(files.size).toBeLessThan(60);
    expect(startupClosure(['src/cli/today.ts']).files.size).toBeLessThan(180);
    expect(startupClosure(['src/cli/asks.ts']).files.size).toBeLessThan(125);
  });

  it('keeps the desktop update verifier off readers of the installed app version', () => {
    // readInstalledBundleVersion and versionNewer live in release/train.ts
    // (builtins only); app-update-status.ts re-exports them. The runtime
    // identity, tailnet peer and release-chain verbs were 156-158 modules,
    // now 4-6.
    for (const root of ['src/cli/fleet-runtime-identity.ts', 'src/cli/fleet-release-chain.ts', 'src/core/fleet/runtime-identity.ts']) {
      const { files, packages } = startupClosure([root]);
      expect(files, `${root} loads the desktop update verifier again`).not.toContain('src/core/desktop/qualified-update.ts');
      expect(files).not.toContain('src/core/app-update-status.ts');
      expect([...packages]).not.toContain('tar');
    }
    expect(startupClosure(['src/cli/fleet-runtime-identity.ts']).files.size).toBeLessThan(30);
  });
});
