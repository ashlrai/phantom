/**
 * Doc facts: the commands, verbs and flags that agent-facing docs show in
 * inline code must exist in the CLI.
 *
 * Every `phm …` / `ashlr …` code span — and the same argv spelled through the
 * source runners (`npm run dev --`, `npx tsx src/cli/index.ts`) or the built
 * entry points (`node bin/ashlr`, `node dist/cli/index.js`), which dispatch
 * the same command table — plus every fenced line that starts with one of
 * them, in the listed docs and website pages is checked against
 * the sources of truth: the top-level command must be in TOP_LEVEL_COMMANDS
 * (itself pinned to the dispatch switch by cli-registry-drift.test.ts), a
 * literal second word must be one of the verbs shell completion offers for
 * that command (when completion lists any), and every `--flag` must appear
 * in src/. A stale doc fails here with the file and line to fix.
 * No network, no subprocesses.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { TOP_LEVEL_COMMANDS, cmdCompletions } from '../src/cli/completions.js';
import { contributorPlan } from '../src/core/drive/nodes/contributor.js';

const ROOT = join(__dirname, '..');

/** Entry points and agent-facing docs held to the current CLI. */
const DOCS = [
  'README.md',
  'docs/ECOSYSTEM-MAP.md',
  'AGENTS.md',
  'CLAUDE.md',
  'CONTRIBUTING.md',
  'docs/AGENT-OPERATIONS.md',
  'docs/AGENT-MCP-CLI.md',
  'docs/CLI-AGENT-READINESS.md',
  'docs/HUB-REFERENCE.md',
  'docs/MISSION-OS.md',
  'docs/README.md',
  'docs/SELF-HOSTING.md',
  // Guides the start-here sections of README.md and docs/README.md send
  // agents to next.
  'docs/QUICKSTART.md',
  'docs/add-a-computer.md',
  'docs/AGENT-NETWORK.md',
  'docs/AGENT-TOOLCHAIN.md',
  'docs/COMPANIONS.md',
  'docs/ECOSYSTEM-ONBOARDING.md',
  'docs/AUTOMATIC-OUTCOMES.md',
  'docs/AUTONOMY-SETUP.md',
  'docs/SUBAGENTS.md',
  // The first-pull-request guide README.md and AGENTS.md send contributors to.
  'docs/CONTRIBUTE-WITH-AN-AGENT.md',
  // The community feedback doc the contributor plan's today paths and the
  // contributor guide both name: its `phm fleet supply` marks (triageHold,
  // notWorkable, locked, in flight, mergedRefs) churned as the supply report
  // grew, so its commands stay provable like every other contributor surface.
  'docs/COMMUNITY.md',
  // Community and policy pages the contributor path links to: where to get
  // help and report bugs, how to report vulnerabilities, and the authority
  // agents work under, plus the FAQ and glossary newcomers read first.
  'SUPPORT.md',
  'SECURITY.md',
  'docs/FAQ.md',
  'docs/GLOSSARY.md',
  'CONSTITUTION.md',
  'docs/STANDING-AUTHORITY.md',
  'docs/AGENTS-MD-AUDIT.md',
  // Pages CONTRIBUTING.md, the contributor guide, AGENT-OPERATIONS.md and
  // AGENT-TOOLCHAIN.md link a contributor to next. Linked pages still missing:
  // CLI-REFERENCE is generated from src/cli/help.ts, so a branch can carry a
  // stale copy; RESIDENT-RUNTIME names deleted commands on purpose.
  // desktop/README.md and DESKTOP.md are in DESKTOP_DOCS below.
  'ARCHITECTURE.md',
  'docs/ARCHITECTURE.md',
  'docs/BETS-LANE.md',
  'docs/BUN-SHARDS.md',
  'docs/CLOUD.md',
  'docs/CLOUD-AGENT-ROUTES.md',
  'docs/COORDINATION.md',
  'docs/DELETION-SWEEP.md',
  'docs/DEPENDENCY-SECURITY.md',
  'docs/DEVIN.md',
  'docs/DOCS-DRIFT.md',
  'docs/FLEET-MCP-TOOLS.md',
  'docs/FLEET-VERBS.md',
  'docs/FOUNDRY-CONFIG.md',
  'docs/GRAPH-CONTEXT-CHOICES.md',
  'docs/HARNESS-DIGEST-FORMAT.md',
  'docs/LEADER-NETWORK.md',
  'docs/LOCAL-FLEET.md',
  'docs/MCP-TOOLS.md',
  'docs/OBSERVE.md',
  'docs/OWNER-ASSIST.md',
  'docs/RELIABILITY.md',
  'docs/RESET-AWARE-SCHEDULING.md',
  'docs/RESOURCE-POOLS.md',
  'docs/POOLS-BALANCE.md',
  'docs/SECURITY-REPIN-QUEUE.md',
  'docs/WORK-ORDERS.md',
  'docs/architecture/metrics.md',
  'docs/ci/FRICTIONLESS-PATH.md',
  'docs/contracts/CONTRACT-SELECTOR.md',
  'docs/verify-changed.md',
  // Operating guides AGENTS.md and README.md link to. A linked guide stays
  // out until every verb it documents is one completions SUBCOMMANDS offers;
  // AGENT-BUS joined once `agents mesh` became completable.
  'docs/AGENT-APPS.md',
  'docs/AGENT-NETWORK-CHANNELS.md',
  'docs/AGENT-PROFILES.md',
  'docs/APP-DRIVE.md',
  'docs/APP-RESTART.md',
  'docs/BOT-SEATS.md',
  'docs/CI-BASELINE.md',
  'docs/COMMS-AGENT.md',
  'docs/CONNECTORS.md',
  'docs/DESKTOP-OPERATOR.md',
  'docs/DESKTOPCTL.md',
  'docs/DRAFTS.md',
  'docs/EVAL-PASSK.md',
  'docs/FLEET-LANE-FRESHNESS.md',
  'docs/LANE-HEALTH.md',
  'docs/MEMORY.md',
  'docs/NODES.md',
  'docs/NODE-ROUTER.md',
  // The shared work market guide: its queue verbs joined completions so every
  // documented `phm queue <verb>` is now provable.
  'docs/QUEUE.md',
  'docs/PAGES.md',
  'docs/RADAR.md',
  'docs/REPO-RANK.md',
  'docs/RESEARCH-LOOP.md',
  'docs/ROUTE-HYSTERESIS.md',
  'docs/ROUTER-CATALOG.md',
  'docs/ROUTER-GATEWAY.md',
  'docs/SKILLS.md',
  'docs/TEAM.md',
  'docs/lanes.md',
  'docs/strategy/spawn-fleet-model.md',
  // Operating guides and runbooks the docs index (docs/README.md) and
  // docs/llms.txt route agents to. Dated audits, specs, roadmaps, versioned
  // contracts and the generated CLI pages (cli.md, CODEMAP.md) stay out: they
  // record a point in time or are rebuilt by docs-sync from src/cli/help.ts.
  'docs/AGENT-BUS.md',
  'docs/AGENT-NATIVE-QUICKSTART.md',
  'docs/AMPLIFY.md',
  'docs/APP-STEER.md',
  'docs/ASHLR-UNIVERSE.md',
  'docs/AUTOFIX.md',
  'docs/BOTS.md',
  'docs/BRIDGE-WORKTREES.md',
  'docs/BUS-THREADS.md',
  'docs/CAPABILITY-REGISTRY.md',
  'docs/CLOUD-LANES.md',
  'docs/COMPANY-CONTEXT.md',
  'docs/COS.md',
  'docs/CROSS-REVIEW.md',
  'docs/DONE-CONTRACT.md',
  'docs/DRIVE.md',
  'docs/DRIVER.md',
  'docs/FLEET-API.md',
  'docs/FLEET-MERGE-BATCH.md',
  'docs/FLEET-USAGE-PACING.md',
  'docs/GROUP-CHAT.md',
  'docs/GROWTH.md',
  'docs/IDEATION.md',
  'docs/IMESSAGE.md',
  'docs/IMPACT-METRICS.md',
  'docs/JEV-INTEGRATION.md',
  'docs/JOB-COST.md',
  'docs/LOCAL-CONTEXT-STRATEGY.md',
  'docs/LOCUS-FIRM-FLEET.md',
  'docs/METRICS-ROUTER-FEED.md',
  'docs/MILESTONE-CONTRACT.md',
  'docs/OMLX-SMALL-MACS.md',
  'docs/OPENAI-AGENTS-INTEGRATION.md',
  'docs/PERSONAL-METER-PROVENANCE.md',
  'docs/PHANTOM-BRAND.md',
  'docs/PLUGINS.md',
  'docs/PR-CONFLICT-RESOLVER.md',
  'docs/PROVIDER-CARDS.md',
  'docs/PULSE-BRIDGE.md',
  'docs/REMOTE-PHONE.md',
  'docs/ROUTINES.md',
  'docs/SEAMS.md',
  'docs/SECRETS-FOR-ENROLLED-REPOS.md',
  'docs/SELF-SWAP.md',
  'docs/STIGMERGY.md',
  // The bring-your-own-subscription capacity table the contributor plan's
  // today paths name: `phm route seats`/`phm route decide` stay provable.
  'docs/SUBSCRIPTION-CAPACITY.md',
  'docs/USAGE-SIGNALS.md',
  'docs/VERSE-CONTEXT.md',
  'docs/WORKER.md',
  'docs/WORKTREE-PRUNE.md',
  'docs/WORLD.md',
  // Fleet operating guides whose fleet verbs completions SUBCOMMANDS offers.
  'docs/BRIEF-SEND.md',
  'docs/DISK-MAINT.md',
  'docs/FLEET-EMPTIES.md',
  'docs/FLEET-PROFILE.md',
  'docs/FLEET-MERGE-LATENCY.md',
  'docs/MACHINERY-MIGRATION.md',
  'docs/REBASE-ORDERING.md',
  'docs/RESOURCE-EVIDENCE.md',
  'docs/VERSE.md',
  'docs/fleet-health.md',
  'docs/fleet/conflict-risk.md',
  'docs/fleet/lane-hold.md',
  'docs/fleet/main-health.md',
  'docs/fleet/pr-hygiene.md',
  'docs/fleet/superseded-route.md',
  'docs/nodes/MUSE.md',
  // Guides held out until completion offered the job, leader, node, notify,
  // release, inbox, apps, mcp, daemon and authority verbs they document.
  'docs/APPS-CONTROL.md',
  'docs/AUTHORITY.md',
  'docs/CHANNELS.md',
  'docs/CONSOLE-LAYOUT.md',
  'docs/FLEET-COORDINATION.md',
  'docs/FLEET-LOOP.md',
  'docs/FLEET-MCP-ONRAMP.md',
  'docs/LEADER.md',
  'docs/OWNER-THREAD.md',
  'docs/RELEASE-AUTONOMY.md',
  'docs/RELEASING.md',
  'docs/ROUTING.md',
  'docs/RUN-THE-FLEET.md',
  'docs/SESSIONS.md',
  'docs/daemon-tick-phases.md',
  'docs/CODE-MODE.md',
  'docs/CROSS-PLATFORM.md',
  // The hand-written source of docs/llms.txt, the root llms.txt index, and
  // the copy-paste agent guide docs/llms-full.txt. The generated docs/llms.txt
  // adds every doc's first line, so the source is checked instead.
  'llms.txt',
  'docs/llms-source.txt',
  'docs/llms-full.txt',
  // Additional active operator and contributor guides linked from docs/README.md.
  'docs/AGENT-CHAT.md',
  'docs/AGENT-CHECKPOINT.md',
  'docs/AGENT-CLI-CONTRACTS.md',
  'docs/AGENT-ROSTER.md',
  'docs/APPEARANCE.md',
  'docs/CHAIN-VERIFY.md',
  'docs/DEMO.md',
  'docs/DESKTOP-UPDATE-CHANNEL.md',
  'docs/EMPTY-JOBS.md',
  'docs/FLEET-CONFIG.md',
  'docs/HOST-HEADROOM.md',
  'docs/IDLE-ALLOWANCE.md',
  'docs/INSTALL-TOOLS.md',
  'docs/INTENT.md',
  'docs/LANE-FIT.md',
  'docs/LANE-HOLDS.md',
  'docs/MACHINE-TELEMETRY.md',
  'docs/MERGE-IDENTITY.md',
  'docs/MODEL-INVENTORY.md',
  'docs/NEEDS-YOU.md',
  'docs/OPERATOR-GLANCE.md',
  'docs/OUTPUT-EVAL.md',
  'docs/PARITY.md',
  'docs/PRODUCTION-METRICS.md',
  'docs/PROMPT-TO-PR.md',
  'docs/QUARANTINE-LEDGER.md',
  'docs/QUEUE-STATS.md',
  'docs/RESOURCE-LEDGER.md',
  'docs/SESSION-HANDOFF.md',
  'docs/SHIPPED.md',
  'docs/SIGNALS.md',
  'docs/SYSTEM-MAP.md',
  'docs/TEST-CHANGED.md',
  'docs/TEST-SUPPLY.md',
  'docs/TUNE.md',
  'docs/VERIFY-CHANGE.md',
  'docs/ZERO-WASTE.md',
  'docs/main-guardian.md',
  'docs/router/calibration.md',
  'docs/router/eval.md',
  'docs/router/prompt-ab.md',
  'docs/router/tune.md',
  // The website's maintainer notes (regeneration commands for its pages).
  'site/README.md',
  // The examples/ quickstart is the only examples page that walks a reader
  // through real CLI invocations (install, doctor, enroll, loop, goal, run,
  // swarm, inbox, verify-safety) — the rest carry incidental single mentions
  // or their own suites — so its `ashlr`/`phm` commands stay provable like
  // every other agent-facing doc. Paths outside docs/ stay out of the
  // contributor-today-paths check below; this entry is the examples-side
  // equivalent for the page examples/README.md routes readers to.
  'examples/quickstart.md',
];

/**
 * Hand-written website pages, held to the same rules: each `<code>` element is
 * an inline span and each `<pre>` block a fence. site/shipped.html is left
 * out because `phm shipped --site` renders it from merged pull request titles.
 */
const SITE_PAGES = [
  'site/index.html',
  'site/connect.html',
  'site/ecosystem.html',
  'site/compare/agent-clis.html',
  'site/use-cases/local-models.html',
  'site/use-cases/own-accounts.html',
  'site/use-cases/review-agent-work.html',
  'site/use-cases/signed-autonomy.html',
];

/**
 * The desktop app guides. Their `npm run` and `node scripts/…` lines run from
 * desktop/ against desktop/package.json, so they skip the root npm-script and
 * node-path checks; their `phm`/`ashlr` commands, verbs and flags are held to
 * the CLI like every other doc. desktop/README.md named a removed
 * `ashlr resource-console` command until it joined this list.
 */
const DESKTOP_DOCS = ['DESKTOP.md', 'desktop/README.md'];

const PRE_LINE = '\u0001';

/** Every spelling a doc uses to hand argv to this CLI: the installed
 * `phm`/`ashlr` names, the source runners (`npm run dev --`,
 * `npx tsx src/cli/index.ts`) and the built entry points (`node bin/ashlr`,
 * `node dist/cli/index.js`). All dispatch TOP_LEVEL_COMMANDS, so a span's
 * arguments face the same checks whichever launcher spelled them. The prefix
 * must open the span — `npm run dev -- <command>` placeholders, flag-only
 * forms (`npm run dev -- --help`) and mid-sentence mentions stay unchecked,
 * the same skip a `phm --help` span already gets. */
const CLI_ARGS = /^(?:phm|ashlr|npm run dev --|npx tsx src\/cli\/index\.ts|node bin\/ashlr|node dist\/cli\/index\.js)\s+([a-z][\w-]*)(.*)$/;

/** A doc's text; HTML is reduced to markdown-style code spans and marked <pre> lines. */
function docText(file: string): string {
  const raw = readFileSync(join(ROOT, file), 'utf8');
  if (!file.endsWith('.html')) return raw;
  return raw
    // Blank out scripts and styles but keep their newlines, so reported line
    // numbers match the page; the same holds for every replacement below.
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, (block) => block.replace(/[^\n]/g, ''))
    // Each <pre> line gets a PRE_LINE mark (line numbers stay true) and loses
    // its inline tags so it reads as plain shell.
    .replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_m, body: string) =>
      body.split('\n').map((l) => PRE_LINE + l.replace(/<[^>]+>/g, '')).join('\n'))
    .replace(/<\/?code\b[^>]*>/gi, '`')
    .replace(/<[^>]+>/g, (tag) => (tag.includes('\n') ? tag.replace(/[^\n]/g, '') : ' '))
    .replace(/&hellip;/g, '…')
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** `node <path>` references that name a file in a companion repo's checkout,
 * not this one — the doc says so (the Ashlr.AI Plugin's router "started as
 * its manifest does"). Keyed file:path so a moved line still exempts the
 * same reference. */
const CROSS_REPO_NODE_SCRIPTS = new Set([
  'docs/COMPANIONS.md:scripts/bootstrap.mjs',
]);

/** Every `--flag` spelled anywhere in src/ (code, help text, comments). */
function sourceFlags(): Set<string> {
  const flags = new Set<string>();
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(ts|tsx|mjs|js)$/.test(name)) {
        for (const m of readFileSync(path, 'utf8').matchAll(/--[a-z][a-z0-9-]*/g)) flags.add(m[0]);
      }
    }
  };
  walk(join(ROOT, 'src'));
  return flags;
}

/** Second-word verbs bash completion offers per command. */
async function completionVerbs(): Promise<Map<string, Set<string>>> {
  const chunks: string[] = [];
  const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    chunks.push(String(chunk));
    return true;
  });
  try {
    expect(await cmdCompletions(['bash'])).toBe(0);
  } finally {
    write.mockRestore();
  }
  const verbs = new Map<string, Set<string>>();
  for (const m of chunks.join('').matchAll(/^\s+([\w-]+)\) COMPREPLY=\( \$\(compgen -W "([^"]*)"/gm)) {
    verbs.set(m[1]!, new Set(m[2]!.split(' ').filter((v) => !v.startsWith('-'))));
  }
  return verbs;
}

interface Invocation {
  file: string;
  line: number;
  span: string;
  command: string;
  verbs: string[];
  flags: string[];
}

/** CLI invocations in a doc's inline code spans, under any launcher spelling (CLI_ARGS). */
function invocations(file: string): Invocation[] {
  const out: Invocation[] = [];
  const lines = docText(file).split('\n');
  let fenced = false;
  lines.forEach((text, i) => {
    if (/^\s*(```|~~~)/.test(text)) {
      fenced = !fenced;
      return;
    }
    // Inside a fence or an HTML <pre>, a line that starts with the CLI is one
    // invocation (a trailing `# comment` dropped); outside, every inline code
    // span is.
    const pre = text.lastIndexOf(PRE_LINE);
    const spans = fenced || pre >= 0
      ? [text.slice(pre + 1).replace(/\s+#.*$/, '').trim()]
      : // Table cells escape `|` as `\|`; inside code it still means "or".
        [...text.replace(/\\\|/g, '|').matchAll(/`([^`]+)`/g)].map((m) => m[1]!.trim());
    for (const span of spans) {
      const head = CLI_ARGS.exec(span);
      if (!head) continue;
      const [, command, tail] = head as unknown as [string, string, string];
      // A literal second word (or an a|b / a/b list of them) right after the
      // command; placeholders, quotes and flags stop it.
      const second = /^\s+([a-z][\w-]*(?:[|/][a-z][\w-]*)*)(?=\s|$|\])/.exec(tail);
      out.push({
        file,
        line: i + 1,
        span,
        command,
        verbs: second ? second[1]!.split(/[|/]/) : [],
        flags: [...tail.matchAll(/--[a-z][a-z0-9-]*/g)].map((f) => f[0]),
      });
    }
  });
  return out;
}

interface NodeScriptRef {
  file: string;
  line: number;
  span: string;
  path: string;
}

/** A token that can only name a file inside this checkout: repo-relative,
 * never a URL, absolute or home path, shell expansion, placeholder or
 * parent-relative spelling. */
function isRepoPath(token: string): boolean {
  return token.includes('/')
    && !token.startsWith('.')
    && !token.startsWith('/')
    && !token.startsWith('~')
    && !token.includes('..')
    && !/[<>"'`$*{}[\]|;&\\:]/.test(token)
    && !token.endsWith('/');
}

/** Repo files a doc hands to `node` as the script to run
 * (`node scripts/verify-changed.mjs`). The same spans invocations() walks are
 * scanned; after each `node` the first non-flag token is the script slot, so
 * later arguments — which may name files the script is expected to write —
 * are never checked. `dist/` is build output the docs run only after
 * `npm run build`, so a fresh checkout legitimately lacks it. */
function nodeScriptRefs(file: string): NodeScriptRef[] {
  const out: NodeScriptRef[] = [];
  const lines = docText(file).split('\n');
  let fenced = false;
  lines.forEach((text, i) => {
    if (/^\s*(```|~~~)/.test(text)) {
      fenced = !fenced;
      return;
    }
    const pre = text.lastIndexOf(PRE_LINE);
    const spans = fenced || pre >= 0
      ? [text.slice(pre + 1).replace(/\s+#.*$/, '').trim()]
      : [...text.replace(/\\\|/g, '|').matchAll(/`([^`]+)`/g)].map((m) => m[1]!.trim());
    for (const span of spans) {
      for (const m of span.matchAll(/\bnode\s+/g)) {
        const script = span
          .slice(m.index + m[0].length)
          .split(/\s+/)
          .map((t) => t.replace(/^["'`]+|["'`.,;:!?)\]}>]+$/g, ''))
          .find((t) => t !== '' && !t.startsWith('-'));
        if (script !== undefined && isRepoPath(script) && !script.startsWith('dist/')) {
          out.push({ file, line: i + 1, span, path: script });
        }
      }
    }
  });
  return out;
}

/** Every hand-written `site/` `.html` page as a repo-relative path. The site
 * tree is walked rather than listed so a page added later cannot slip past
 * SITE_PAGES and escape command verification; `site/shipped.html` is the one
 * generated page (`phm shipped --site` renders it from merged pull request
 * titles), so it stays out of the hand-maintained list. */
function siteHtmlPages(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name.endsWith('.html')) out.push(`site/${path.slice(join(ROOT, 'site').length + 1).split('\\').join('/')}`);
    }
  };
  walk(join(ROOT, 'site'));
  return out.filter((page) => page !== 'site/shipped.html').sort();
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('agent docs name only real CLI commands, verbs and flags', () => {
  const all = [...DOCS, ...SITE_PAGES, ...DESKTOP_DOCS].flatMap(invocations);
  const scriptRefs = [...DOCS, ...SITE_PAGES].flatMap(nodeScriptRefs);

  it('keeps companion server lists aligned with repo configuration', () => {
    // Read names only: never include server environment or credential values in diagnostics.
    const config = JSON.parse(readFileSync(join(ROOT, '.mcp.json'), 'utf8')) as { mcpServers: Record<string, unknown> };
    const expected = Object.keys(config.mcpServers).sort();
    for (const file of ['README.md', 'AGENTS.md', 'CLAUDE.md', 'docs/ECOSYSTEM-MAP.md']) {
      const text = readFileSync(join(ROOT, file), 'utf8');
      const paragraph = text.split(/\n\s*\n/).find((p) => p.includes('`.mcp.json`') && p.includes('`phantom-secrets`'));
      expect(paragraph, `${file}: missing companion server list`).toBeDefined();
      const names = [...(paragraph ?? '').matchAll(/`([a-z][a-z0-9-]*)`/g)]
        .map((m) => m[1]!).sort();
      expect(names, `${file}: companion server list differs from .mcp.json`).toEqual(expected);
    }
  });

  it('keeps documented npm scripts aligned with package.json', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    const bad: string[] = [];
    for (const file of DOCS) {
      const lines = readFileSync(join(ROOT, file), 'utf8').split('\n');
      lines.forEach((line, i) => {
        for (const match of line.matchAll(/\bnpm run ([a-z][a-zA-Z0-9:-]*)/g)) {
          if (!Object.hasOwn(pkg.scripts, match[1]!)) bad.push(`${file}:${i + 1}: npm run ${match[1]}`);
        }
      });
    }
    expect(bad, 'unknown npm script; fix the documented command').toEqual([]);
  });

  it('keeps install steps on the npm package, not retired release tarballs', () => {
    // The repo was renamed ashlr-hub -> phantom and the CLI ships as
    // @ashlr/phantom (docs/QUICKSTART.md). An `npm i -g` aimed at a GitHub
    // release tarball of the old repo name still resolves but installs a
    // stale build; agent-facing install lines must name the npm package.
    const bad: string[] = [];
    for (const file of [...DOCS, ...SITE_PAGES]) {
      readFileSync(join(ROOT, file), 'utf8').split('\n').forEach((line, i) => {
        if (line.includes('ashlr-hub/releases/download')) bad.push(`${file}:${i + 1}: ${line.trim()}`);
      });
    }
    expect(bad, 'retired ashlr-hub release URL; install with `npm install -g @ashlr/phantom`').toEqual([]);
  });

  it('finds invocations to check', () => {
    expect(all.length).toBeGreaterThan(50);
  });

  it('every contributor today path under docs/ is held to the CLI facts', () => {
    // contributorPlan().today names the "works today" paths a first-time
    // contributor lands on; a docs/ page among them that doc-facts does not
    // scan can drift its `phm` commands silently — docs/COMMUNITY.md did
    // exactly that until it joined DOCS. Paths outside docs/ stay out: the
    // first-verified-change sample carries its own suite
    // (test/first-verified-change-sample.test.ts).
    const uncovered = contributorPlan().today
      .map(entry => entry.path)
      .filter(path => path.startsWith('docs/') && !DOCS.includes(path));
    expect(uncovered, 'contributor today paths missing from DOCS; add them or exempt them here').toEqual([]);
  });

  it('every hand-written site page is held to the CLI facts', () => {
    // SITE_PAGES is a hand-maintained list, so a page added under site/ and
    // left off it escapes command, verb and flag verification the same way
    // docs/COMMUNITY.md drifted until it joined DOCS — the public site is the
    // front door the contributor launch sends people to. Walk the tree so the
    // check cannot go stale; the only page kept out is the generated
    // site/shipped.html, which siteHtmlPages already drops.
    const uncovered = siteHtmlPages().filter((page) => !SITE_PAGES.includes(page));
    expect(uncovered, 'site pages missing from SITE_PAGES; add them so their commands stay verified').toEqual([]);
  });

  it('finds node script references to check', () => {
    // If the node-path pattern stops matching, documented `node <path>`
    // commands go back to unchecked silently.
    expect(scriptRefs.length).toBeGreaterThan(50);
  });

  it('every documented node script path exists', () => {
    const bad = scriptRefs
      .filter((ref) => !CROSS_REPO_NODE_SCRIPTS.has(`${ref.file}:${ref.path}`))
      .filter((ref) => !existsSync(join(ROOT, ref.path)))
      .map((ref) => `${ref.file}:${ref.line}: \`${ref.span}\` (${ref.path})`);
    expect(bad, 'script path not found in the checkout; fix the doc line or the file').toEqual([]);
  });

  it('covers the source and built launchers contributor docs use', () => {
    // The contributor path runs the CLI as `npm run dev -- …` from a checkout
    // or `node bin/ashlr …` from a build, not only `phm …`; if a launcher
    // spelling stops matching, those docs go back to unchecked silently.
    const spans = all.map((inv) => inv.span);
    expect(spans.some((s) => s.startsWith('npm run dev --'))).toBe(true);
    expect(spans.some((s) => s.startsWith('node bin/ashlr'))).toBe(true);
  });

  it('every documented command is dispatched', () => {
    const known = new Set(TOP_LEVEL_COMMANDS);
    const bad = all.filter((inv) => !known.has(inv.command)).map((inv) => `${inv.file}:${inv.line}: \`${inv.span}\``);
    expect(bad, 'unknown top-level command; fix the doc line or the CLI').toEqual([]);
  });

  it('every documented verb is one the command offers', async () => {
    const verbs = await completionVerbs();
    const bad: string[] = [];
    for (const inv of all) {
      const offered = verbs.get(inv.command);
      if (!offered || offered.size === 0) continue;
      for (const v of inv.verbs) {
        if (!offered.has(v)) bad.push(`${inv.file}:${inv.line}: \`${inv.span}\` (${inv.command} has no "${v}")`);
      }
    }
    expect(bad, 'unknown verb; fix the doc line, or add the verb to completions SUBCOMMANDS').toEqual([]);
  });

  it('every documented flag exists in src/', () => {
    const flags = sourceFlags();
    const bad = all.flatMap((inv) =>
      inv.flags.filter((f) => !flags.has(f)).map((f) => `${inv.file}:${inv.line}: \`${inv.span}\` (${f})`),
    );
    expect(bad, 'flag not found anywhere in src/; fix the doc line').toEqual([]);
    // Scans every source file synchronously; under a loaded shard the default 5s budget is too tight.
  }, 60_000);
});
