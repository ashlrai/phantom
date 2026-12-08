/**
 * readReadyAdmission — the filesystem half of dispatchd's candidate gate
 * (contrib/mac/dispatchd.py launch fill): before the work market evaluates a
 * ready.tsv row the dispatcher requires the repo clone under
 * ~/Projects/ashlrai, the prompt cell's realpath under the literal
 * queue/prompts/ prefix and the prompt file itself. Rows failing any leg are
 * counted `bad` — never market-evaluated and never in `_waiting` — so the
 * derived unfed/launchable/starve/autopilot replays need the same verdicts
 * to stop scoring dead rows as live supply.
 *
 * The gate is a property of the dispatchd host's filesystem, so it is
 * evaluated only when ~/Projects/ashlrai exists as a directory — the
 * checkout root the repo leg probes. On any other host the legs are
 * unobservable and the function returns undefined, which every consumer
 * reads as "gate unmodelled": those rows keep counting as waiting exactly
 * like before. Verdicts are keyed by readyAdmissionKey(repo, prompt) and
 * only rejected pairs appear in the map — an absent key is an admitted row.
 */
import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import {
  parseReadyMarketRows, readyAdmissionKey,
  type ReadyAdmission, type ReadyAdmissionReason,
} from './unfed-market.js';

/** The filesystem seams a caller may substitute; all default to local probes. */
export interface ReadyAdmissionIo {
  /** Directory probe matching os.path.isdir — false on any error. */
  isDirectory?: (path: string) => Promise<boolean>;
  /** File probe matching os.path.isfile — false on any error. */
  isFile?: (path: string) => Promise<boolean>;
  /** Strict canonical resolution; realpathNonStrict walks ancestors for missing tails. */
  realpath?: (path: string) => Promise<string>;
}

export interface ReadyAdmissionOptions {
  /** The home dispatchd's H expands to; defaults to os.homedir(). */
  home?: string;
  io?: ReadyAdmissionIo;
}

async function probeIsDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function probeIsFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/**
 * os.path.realpath is non-strict: a missing tail resolves through its deepest
 * existing ancestor. Node's realpath rejects nonexistent paths outright, so
 * the dispatchd prompts-prefix check needs the walk for prompt cells naming
 * files not yet written — otherwise a missing custom prompt would compare
 * literal and wrongly keep the row's own path.
 */
async function realpathNonStrict(
  path: string,
  resolveReal: (p: string) => Promise<string>,
): Promise<string> {
  try {
    return await resolveReal(path);
  } catch {
    let dir = dirname(path);
    let tail = basename(path);
    for (;;) {
      try {
        return join(await resolveReal(dir), tail);
      } catch {
        const parent = dirname(dir);
        if (parent === dir) return path;
        tail = join(basename(dir), tail);
        dir = parent;
      }
    }
  }
}

/**
 * Candidate-gate verdicts for the ready rows the market replay can see:
 * undefined when the gate cannot be evaluated on this host (no ready text,
 * or no ~/Projects/ashlrai checkout root — dispatchd's `bad` count is only
 * meaningful where its filesystem is), otherwise a map holding only the
 * rejected (repo, prompt) pairs with their first failing leg.
 */
export async function readReadyAdmission(
  root: string, ready: string | null, routerQueue?: string | null,
  options: ReadyAdmissionOptions = {},
): Promise<ReadyAdmission | undefined> {
  if (ready === null) return undefined;
  const home = options.home ?? homedir();
  const io = options.io ?? {};
  const isDirectory = io.isDirectory ?? probeIsDirectory;
  const isFile = io.isFile ?? probeIsFile;
  const resolveReal = io.realpath ?? realpath;
  const projectsRoot = join(home, 'Projects', 'ashlrai');
  if (!(await isDirectory(projectsRoot))) return undefined;
  const promptsPrefix = join(root, 'queue', 'prompts') + sep;
  const { rows } = parseReadyMarketRows(ready, routerQueue);
  const pairs = new Map<string, { repo: string; prompt: string }>();
  for (const row of rows) {
    const key = readyAdmissionKey(row.repoCell, row.prompt);
    if (!pairs.has(key)) pairs.set(key, { repo: row.repoCell, prompt: row.prompt });
  }
  const admission = new Map<string, ReadyAdmissionReason>();
  if (pairs.size === 0) return admission;
  const repos = [...new Set([...pairs.values()].map(pair => pair.repo))];
  const prompts = [...new Set([...pairs.values()].map(pair => pair.prompt))];
  const [repoOk, promptBad] = await Promise.all([
    Promise.all(repos.map(async repo =>
      [repo, await isDirectory(join(projectsRoot, repo))] as const)),
    Promise.all(prompts.map(async prompt => {
      // dispatchd compares os.path.realpath(f[4]) against the LITERAL
      // Q + "/prompts/" prefix — a symlink anywhere between the runs root
      // and the prompt file fails the check exactly like the size-hint leg.
      const real = await realpathNonStrict(prompt, resolveReal);
      if (!real.startsWith(promptsPrefix)) return [prompt, 'prompt_outside_prompts'] as const;
      return [prompt, (await isFile(prompt) ? null : 'prompt_missing') as ReadyAdmissionReason | null] as const;
    })),
  ]);
  const repoVerdicts = new Map(repoOk);
  const promptVerdicts = new Map(promptBad);
  for (const [key, { repo, prompt }] of pairs) {
    // dispatchd's `and` short-circuits: a missing repo clone rejects the row
    // before the prompt legs are ever probed.
    if (repoVerdicts.get(repo) !== true) {
      admission.set(key, 'repo_missing');
      continue;
    }
    const bad = promptVerdicts.get(prompt);
    if (bad != null) admission.set(key, bad);
  }
  return admission;
}
