/**
 * `ashlr wiki` — a private, local architecture wiki per enrolled repo.
 *
 *   ashlr wiki build [repo] [--all] [--force] [--no-model] [--pages N] [--tokens N] [--json]
 *   ashlr wiki status [repo] [--json]
 *   ashlr wiki show <repo> [page]
 *   ashlr wiki ask "<question>" [--repo <path|name>] [--no-model] [--json]
 *
 * Pages live in ~/.ashlr/knowledge/wiki/<repo>/ — never in the repo, never on
 * a server. Generation routes through the seat plan (local models first; grok
 * only where the grant and the repo allow; never Claude) and falls back to
 * facts-only pages when no model may see the code.
 *
 * Exit codes: 0 ok, 1 failure, 2 bad usage.
 */

import { statSync } from 'node:fs';
import path from 'node:path';

import { loadConfigReadOnly } from '../core/config.js';
import { stripCitationLinks } from '../core/knowledge/wiki/citations.js';
import type { AshlrConfig } from '../core/types.js';
import { makeColors, isTty } from './ui.js';
import { rejectUnknownOptions, type AllowedOptions } from './args.js';

type WikiModule = typeof import('../core/knowledge/wiki/index.js');

interface Parsed {
  positional: string[];
  flags: Set<string>;
  values: Map<string, string>;
}

const VALUE_FLAGS = new Set(['--repo', '--pages', '--tokens', '--focus', '--link', '--source-kind', '--source-id', '--source-digest']);

function parse(args: string[]): Parsed {
  const positional: string[] = [];
  const flags = new Set<string>();
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (VALUE_FLAGS.has(a)) {
      const v = args[i + 1];
      if (v !== undefined) values.set(a, v);
      i++;
    } else if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0 && VALUE_FLAGS.has(a.slice(0, eq))) values.set(a.slice(0, eq), a.slice(eq + 1));
      else flags.add(a);
    } else {
      positional.push(a);
    }
  }
  return { positional, flags, values };
}

/**
 * Options each wiki verb reads. Anything else is refused before the wiki core
 * loads: `build --no-modle` used to run a real model build.
 */
const WIKI_OPTIONS: Record<string, { allowed: AllowedOptions; usage: string }> = {
  build: {
    allowed: { flags: ['--all', '--force', '--no-model', '--json'], values: ['--pages', '--tokens'] },
    usage: 'Usage: ashlr wiki build [repo] [--all] [--force] [--no-model] [--pages N] [--tokens N] [--json]',
  },
  status: { allowed: { flags: ['--json'] }, usage: 'Usage: ashlr wiki status [repo] [--json]' },
  list: { allowed: { flags: ['--json'] }, usage: 'Usage: ashlr wiki list [repo] [--json]' },
  show: { allowed: {}, usage: 'Usage: ashlr wiki show <repo> [page]' },
  map: {
    allowed: { flags: ['--json'], values: ['--focus'] },
    usage: 'Usage: ashlr wiki map [repo] [--focus <node-or-file>] [--json]',
  },
  brain: {
    allowed: { flags: ['--json'], values: ['--focus', '--link', '--source-kind', '--source-id', '--source-digest'] },
    usage: 'Usage: ashlr wiki brain [repo] [--focus <node-id>] [--json]\n       ashlr wiki brain [repo] --link <node-id> --source-kind <kind> --source-id <id> --source-digest <sha256> [--json]\n       ashlr wiki brain stats --json',
  },
  ecosystem: { allowed: { flags: ['--json'] }, usage: 'Usage: ashlr wiki ecosystem --json' },
  ask: {
    allowed: { flags: ['--no-model', '--json'], values: ['--repo'] },
    usage: 'Usage: ashlr wiki ask "<question>" [--repo <path|name>] [--no-model] [--json]',
  },
};

/** `--pages=8` is the same option as `--pages 8` to the parser. */
function withoutInlineValues(args: string[], allowed: AllowedOptions): string[] {
  return args.filter((a) => {
    const eq = a.indexOf('=');
    return !(a.startsWith('--') && eq > 0 && allowed.values?.includes(a.slice(0, eq)));
  });
}

function positiveInt(v: string | undefined): number | undefined | null {
  if (v === undefined) return undefined;
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** A repo argument may be a path or an enrolled repo's name. */
function resolveRepo(wiki: WikiModule, arg: string | undefined): { repo: string } | { error: string } {
  const enrolled = wiki.wikiCandidateRepos();
  if (arg === undefined) {
    const cwd = process.cwd();
    const hit = enrolled.find((r) => cwd === r || cwd.startsWith(r + path.sep));
    return hit ? { repo: hit } : { error: 'The current folder is not inside an enrolled repo. Pass a repo path or name after the verb (e.g. `phm wiki build <repo>`), use --all, or enroll this repo with `phm enroll add <repo-path>`.' };
  }
  const abs = path.resolve(arg);
  const byPath = enrolled.find((r) => r === abs);
  if (byPath) return { repo: byPath };
  const byName = enrolled.filter((r) => path.basename(r) === arg);
  if (byName.length === 1) return { repo: byName[0]! };
  if (byName.length > 1) return { error: `"${arg}" matches ${byName.length} enrolled repos — pass the full path.` };
  // A real directory just needs enrolling; anything else is a typo or a name.
  if (isDirectory(abs)) {
    const shown = /\s/.test(abs) ? `"${abs}"` : abs;
    return { error: `${abs} is not enrolled. Enroll it with \`ashlr enroll add ${shown}\`.` };
  }
  return { error: `${arg} is not an enrolled repo name or a directory (see \`ashlr enroll list\`).` };
}

function isInvalidFocus(focus: string | undefined): boolean {
  return focus !== undefined && (!focus || focus.length > 1200 || focus.startsWith('--'));
}

function printHelp(): void {
  const { bold, cyan, dim } = makeColors(isTty());
  const out = (s = ''): void => void process.stdout.write(`${s}\n`);
  out('');
  out(`${bold('  ashlr wiki')}${dim(' — a private architecture wiki per repo, with cited answers')}`);
  out('');
  out(`    ${cyan('build [repo] [--all]')}         Generate or refresh (only stale pages are rebuilt).`);
  out(`    ${cyan('status [repo]')}                Freshness: generated at <commit>, N pages stale.`);
  out(`    ${cyan('show <repo> [page]')}           Print a page (default: overview).`);
  out(`    ${cyan('map [repo] [--focus id]')}      Read the commit-pinned system map.`);
  out(`    ${cyan('brain [repo] [--focus id]')}    Read commit-aware system map evidence (or explicitly attach a source with --link).`);
  out(`    ${cyan('brain stats --json')}           Compare Fleet and Cloud merge rates by Wiki slice usage.`);
  out(`    ${cyan('ecosystem --json')}             Map repositories in the signed grant scope.`);
  out(`    ${cyan('ask "<question>" [--repo r]')}  Answer from the wiki, index and genome with file:line citations.`);
  out('');
  out(`    ${dim('--force        regenerate every page')}`);
  out(`    ${dim('--no-model     facts-only pages / extractive answers; no model sees the code')}`);
  out(`    ${dim('--pages N      max model calls this run (default foundry.wiki.pageBudget, 8)')}`);
  out(`    ${dim('--tokens N     max estimated tokens this run (default foundry.wiki.tokenBudget, 60000)')}`);
  out(`    ${dim('--json         structured output')}`);
  out('');
  out(dim('  Steer it with .ashlr/wiki.json in the repo (.devin/wiki.json is read too).'));
  out('');
}

function loadCfg(): AshlrConfig | undefined {
  try {
    return loadConfigReadOnly();
  } catch {
    return undefined;
  }
}

async function cmdBuild(wiki: WikiModule, p: Parsed): Promise<number> {
  const { green, yellow, red, dim, bold } = makeColors(isTty());
  const json = p.flags.has('--json');
  const pages = positiveInt(p.values.get('--pages'));
  const tokens = positiveInt(p.values.get('--tokens'));
  if (pages === null || tokens === null) {
    process.stderr.write('--pages and --tokens take a positive integer.\n');
    return 2;
  }
  let repos: string[];
  if (p.flags.has('--all')) {
    repos = wiki.wikiCandidateRepos();
    if (repos.length === 0) {
      process.stderr.write('No enrolled repos. Enroll one with `ashlr enroll add <path>`.\n');
      return 1;
    }
  } else {
    const r = resolveRepo(wiki, p.positional[0]);
    if ('error' in r) {
      process.stderr.write(`${r.error}\n`);
      return 2;
    }
    repos = [r.repo];
  }
  const cfg = loadCfg();
  const results = [];
  let failed = 0;
  for (const repo of repos) {
    if (!json) process.stdout.write(`${bold(path.basename(repo))} ${dim(repo)}\n`);
    const res = await wiki.buildWiki({
      repo,
      ...(cfg ? { cfg } : {}),
      ...(p.flags.has('--force') ? { force: true } : {}),
      ...(p.flags.has('--no-model') ? { noModel: true } : {}),
      ...(pages !== undefined ? { pageBudget: pages } : {}),
      ...(tokens !== undefined ? { tokenBudget: tokens } : {}),
      onProgress: json ? undefined : (ev) => {
        const mark = ev.action === 'generated' ? green('✓') : ev.action === 'fresh' ? dim('·') : ev.action === 'failed' ? red('✗') : yellow('○');
        process.stdout.write(`  ${mark} ${ev.page} ${dim(ev.action)}\n`);
      },
    });
    results.push({ repo, ...res });
    if (!res.ok) {
      failed++;
      if (!json) process.stdout.write(`  ${red('✗')} ${res.reason}\n`);
      continue;
    }
    if (!json) {
      const s = res.summary;
      process.stdout.write(
        `  ${green('done')} ${s.generated} generated · ${s.skippedFresh} fresh · ${s.deferred} deferred · engine ${s.engine}` +
          `${s.budgetStop ? yellow(` · stopped at the ${s.budgetStop} budget`) : ''}\n`,
      );
      if (s.modelNote) process.stdout.write(`  ${dim(s.modelNote)}\n`);
    }
  }
  if (json) process.stdout.write(`${JSON.stringify(results.map((r) => (r.ok ? { repo: r.repo, ok: true, summary: r.summary, pages: r.manifest.pages.length, pending: r.manifest.pending } : r)), null, 2)}\n`);
  return failed > 0 ? 1 : 0;
}

async function cmdStatus(wiki: WikiModule, p: Parsed): Promise<number> {
  const { green, yellow, dim, bold } = makeColors(isTty());
  const json = p.flags.has('--json');
  let repos: string[];
  if (p.positional[0] !== undefined) {
    const r = resolveRepo(wiki, p.positional[0]);
    if ('error' in r) {
      process.stderr.write(`${r.error}\n`);
      return 2;
    }
    repos = [r.repo];
  } else {
    repos = wiki.wikiCandidateRepos();
  }
  const statuses = await Promise.all(repos.map((r) => wiki.wikiStatus(r)));
  if (json) {
    process.stdout.write(`${JSON.stringify(statuses, null, 2)}\n`);
    return 0;
  }
  if (statuses.length === 0) process.stdout.write('No enrolled repos.\n');
  for (const s of statuses) {
    if (!s.exists) {
      process.stdout.write(`${bold(s.repoName)}  ${dim('no wiki yet — ashlr wiki build ' + s.repoName)}\n`);
      continue;
    }
    const at = s.generatedCommit ? s.generatedCommit.slice(0, 8) : 'no commit';
    const fresh = s.stalePages === 0 ? green('fresh') : yellow(`${s.stalePages} of ${s.pages.length} pages stale`);
    process.stdout.write(`${bold(s.repoName)}  generated at ${at}${s.currentCommit && s.currentCommit !== s.generatedCommit ? dim(` (HEAD ${s.currentCommit.slice(0, 8)})`) : ''} · ${fresh}\n`);
  }
  return 0;
}

async function cmdShow(wiki: WikiModule, p: Parsed): Promise<number> {
  const r = resolveRepo(wiki, p.positional[0]);
  if ('error' in r) {
    process.stderr.write(`${r.error}\n`);
    return 2;
  }
  const page = p.positional[1] ?? 'overview';
  if (!wiki.isPageId(page)) {
    process.stderr.write(`"${page}" is not a page id.\n`);
    return 2;
  }
  const md = await wiki.readPage(wiki.wikiKey(r.repo), page);
  if (md === null) {
    const m = await wiki.readManifest(wiki.wikiKey(r.repo));
    process.stderr.write(m ? `No page "${page}". Pages: ${m.pages.map((x) => x.id).join(', ')}\n` : `No wiki yet — run \`ashlr wiki build ${path.basename(r.repo)}\`.\n`);
    return 1;
  }
  process.stdout.write(`${stripCitationLinks(md)}\n`);
  return 0;
}

async function cmdAsk(wiki: WikiModule, p: Parsed): Promise<number> {
  const { green, yellow, dim, bold } = makeColors(isTty());
  const question = p.positional.join(' ').trim();
  if (!question) {
    process.stderr.write('Usage: ashlr wiki ask "<question>" [--repo <path|name>]\n');
    return 2;
  }
  let repo: string | undefined;
  const repoArg = p.values.get('--repo');
  if (repoArg !== undefined) {
    const r = resolveRepo(wiki, repoArg);
    if ('error' in r) {
      process.stderr.write(`${r.error}\n`);
      return 2;
    }
    repo = r.repo;
  }
  const cfg = loadCfg();
  const res = await wiki.askWiki({ question, ...(repo ? { repo } : {}), ...(cfg ? { cfg } : {}), ...(p.flags.has('--no-model') ? { noModel: true } : {}) });
  if (p.flags.has('--json')) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return res.status === 'not-found' ? 1 : 0;
  }
  const label = res.status === 'answered' ? green('answer') : res.status === 'extractive' ? yellow('passages') : yellow('not found');
  process.stdout.write(`\n${bold(label)}${res.repoName ? dim(` · ${res.repoName}`) : ''}${res.engine !== 'none' ? dim(` · ${res.engine}${res.local ? ' (local)' : ''}`) : ''}\n\n`);
  process.stdout.write(`${stripCitationLinks(res.answer)}\n`);
  if (res.sources.length > 0) {
    process.stdout.write(`\n${dim('sources')}\n`);
    for (const s of res.sources.slice(0, 8)) process.stdout.write(`  ${s.file}:${s.line}${s.endLine ? `-${s.endLine}` : ''} ${dim(`(${s.via}${s.title ? `: ${s.title}` : ''})`)}\n`);
  }
  if (res.alsoIn.length > 0) process.stdout.write(`\n${dim(`also relevant: ${res.alsoIn.map((a) => a.repoName).join(', ')}`)}\n`);
  if (res.droppedCitations > 0) process.stdout.write(dim(`\n${res.droppedCitations} unverifiable citation(s) removed.\n`));
  return res.status === 'not-found' ? 1 : 0;
}

async function cmdMap(wiki: WikiModule, p: Parsed): Promise<number> {
  const focus = p.values.get('--focus');
  if (p.positional.length > 1 || isInvalidFocus(focus)) {
    process.stderr.write(`${WIKI_OPTIONS.map!.usage}\n`);
    return 2;
  }
  const target = resolveRepo(wiki, p.positional[0]);
  if ('error' in target) {
    process.stderr.write(`${target.error}\n`);
    return 1;
  }
  const { querySystemMap } = await import('../core/knowledge/wiki/system-map.js');
  const result = await querySystemMap(target.repo, focus);
  if (p.flags.has('--json')) process.stdout.write(`${JSON.stringify(result)}\n`);
  else if (result.status === 'current') {
    process.stdout.write(`${result.commit} (${result.update.mode})${result.truncated ? ' — truncated' : ''}\n`);
    for (const node of result.nodes) process.stdout.write(`${node.id}\t${node.anchor.file}:${node.anchor.line}\n`);
  } else process.stderr.write(`System map: ${result.status}.\n`);
  return result.status === 'current' ? 0 : 1;
}

async function cmdBrain(wiki: WikiModule, p: Parsed): Promise<number> {
  if (p.positional.length === 1 && p.positional[0] === 'stats' && !p.values.size && p.flags.has('--json')) {
    const { wikiSliceStats } = await import('../core/knowledge/wiki/slice-stats.js');
    process.stdout.write(`${JSON.stringify(await wikiSliceStats())}\n`);
    return 0;
  }
  const focus = p.values.get('--focus');
  const node = p.values.get('--link');
  const { brainSourceSchema, linkBrainEvidence, queryBrain } = await import('../core/knowledge/wiki/brain.js');
  const source = {
    kind: p.values.get('--source-kind'), id: p.values.get('--source-id'), digest: p.values.get('--source-digest'),
  };
  const curated = Object.values(source).some(value => value !== undefined);
  const parsed = brainSourceSchema.safeParse(source);
  if (p.positional.length > 1 || isInvalidFocus(focus) ||
      (node !== undefined ? !parsed.success || focus !== undefined : curated)) {
    process.stderr.write(`${WIKI_OPTIONS.brain!.usage}\n`);
    return 2;
  }
  const target = resolveRepo(wiki, p.positional[0]);
  if ('error' in target) {
    process.stderr.write(`${target.error}\n`);
    return 1;
  }
  if (node !== undefined && parsed.success) {
    const status = await linkBrainEvidence(target.repo, node, parsed.data).catch(() => 'failed');
    process.stdout.write(p.flags.has('--json') ? `${JSON.stringify({ status })}\n` : `Wiki Brain: ${status}.\n`);
    return status === 'recorded' || status === 'replayed' ? 0 : 1;
  }
  const result = await queryBrain(target.repo, { focus });
  if (p.flags.has('--json')) process.stdout.write(`${JSON.stringify(result)}\n`);
  else if (result.status === 'current') {
    process.stdout.write(`${result.commit}${result.truncated ? ' — truncated' : ''}\n`);
    for (const link of result.links) process.stdout.write(`${link.nodeId}\t${link.staleness}\t${link.source.kind}: ${link.source.id}\n`);
  } else process.stderr.write(`Wiki Brain: ${result.status}.\n`);
  return result.status === 'current' ? 0 : 1;
}

export async function cmdWiki(args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === undefined || sub === 'help' || sub === '--help' || sub === '-h') {
    printHelp();
    return sub === undefined ? 2 : 0;
  }
  // `wiki <verb> --help` / `-h` prints usage before the wiki core loads: the
  // verbs took the flag as a repo or a question. An option's value is an operand.
  if (rest.some((a, i) => (a === '--help' || a === '-h') && !VALUE_FLAGS.has(rest[i - 1] ?? ''))) {
    printHelp();
    return 0;
  }
  const spec = Object.hasOwn(WIKI_OPTIONS, sub) ? WIKI_OPTIONS[sub] : undefined;
  if (spec) {
    const bad = rejectUnknownOptions(withoutInlineValues(rest, spec.allowed), spec.allowed);
    if (bad) {
      process.stderr.write(`${bad.message}\n${spec.usage}\n`);
      return 2;
    }
  }
  const wiki = await import('../core/knowledge/wiki/index.js');
  const p = parse(rest);
  switch (sub) {
    case 'build':
      return cmdBuild(wiki, p);
    case 'status':
    case 'list':
      return cmdStatus(wiki, p);
    case 'show':
      return cmdShow(wiki, p);
    case 'map':
      return cmdMap(wiki, p);
    case 'brain':
      return cmdBrain(wiki, p);
    case 'ecosystem': {
      if (p.positional.length || !p.flags.has('--json')) {
        process.stderr.write(`${WIKI_OPTIONS.ecosystem!.usage}\n`);
        return 2;
      }
      const { queryWikiEcosystem } = await import('../core/knowledge/wiki/ecosystem.js');
      const result = await queryWikiEcosystem();
      process.stdout.write(`${JSON.stringify(result)}\n`);
      return result.status === 'current' ? 0 : 1;
    }
    case 'ask':
      return cmdAsk(wiki, p);
    default:
      process.stderr.write(`Unknown subcommand "${sub}". Try \`ashlr wiki --help\`.\n`);
      return 2;
  }
}
