/**
 * `phm autopilot <pr> [--repo owner/name] [--checkout <dir>] [--apply] [--watch]`
 *
 * Drive one of Phantom's own pull requests to green: diagnose red CI, review
 * feedback and base conflicts; fix, recut a conflicting lane on a fresh branch
 * off the current base (requeued through the merge queue when the lane was
 * queued), merge the base or re-run infrastructure failures; re-verify; stop
 * and say why when the failure is not the PR's. A superseded PR is closed
 * only after its recut merges. Without --apply it only prints the plan.
 * See core/autopilot/act.ts.
 */
import { execFileSync } from 'node:child_process';

const USAGE = `Usage: phm autopilot <pr-number|pr-url|--all> [options]
  --all                  every open PR you authored on an autopilot branch prefix in --repo
  --repo <owner/name>    repository (default: the checkout's origin)
  --checkout <dir>       local clone to work from (default: current directory)
  --apply                act: push fixes, recut conflicting lanes, merge the base,
                         re-run infra failures (default: plan only)
  --fixer "<command>"    agent that reads the brief on stdin and edits files
                         (default: "claude -p --permission-mode acceptEdits")
  --no-fixer             never change code; only merge clean bases and re-run infra
  --verify "<command>"   run in the worktree before every push; repeatable, all must pass
                         (default: the repo's own quick verify profile, e.g. ashlr.verify.json,
                         plus \`vitest related\` over the changed files)
  --prefix <branch-prefix>  branch prefix the autopilot owns; repeatable (adds to the defaults)
  --max-pushes <n>       pushes per PR before handing it to a person (default 6)
  --watch                tick until the PR is green, merged, closed or stopped
  --interval <seconds>   seconds between watch ticks (default 90)
  --json                 one JSON object per tick`;

import { DEFAULT_FIXER } from '../core/autopilot/act.js';
import { failureMessage } from './errors.js';

export { DEFAULT_FIXER };

export function repoFromRemote(url: string): string | null {
  const m = /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? m[1]! : null;
}

const AUTOPILOT_FLAG_EXAMPLE: Record<string, string> = {
  '--repo': 'owner/name', '--checkout': '~/code/repo', '--fixer': '"claude -p"', '--verify': '"npm test"',
  '--prefix': 'codex/', '--max-pushes': '3', '--interval': '90',
};

export function parsePrRef(ref: string | undefined): { number: number; repo: string | null } | null {
  if (!ref) return null;
  const url = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)\/?$/.exec(ref);
  const n = url ? Number(url[2]) : /^#?\d+$/.test(ref) ? Number(ref.replace('#', '')) : NaN;
  if (!Number.isSafeInteger(n) || n <= 0) return null;
  return { repo: url ? url[1]! : null, number: n };
}

/** A command string → argv. Splits on whitespace; double quotes group. No shell. */
export function splitCommand(cmd: string): string[] {
  return [...cmd.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]!).filter((s) => s.length > 0);
}

export async function cmdAutopilot(argv: string[]): Promise<number> {
  const args = [...argv];
  if (!args.length || args.includes('--help') || args.includes('-h')) { console.log(USAGE); return args.length ? 0 : 2; }
  const val = (n: string) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
  const all = (n: string) => args.flatMap((a, i) => (a === n && args[i + 1] !== undefined ? [args[i + 1]!] : []));
  const sweep = args[0] === '--all';
  const ref = sweep ? { repo: null, number: 0 } : parsePrRef(args[0]);
  if (!ref) {
    console.error(`error: ${args[0] ? `\`${args[0]}\` is not a pull request` : 'no pull request given'}. Pass a PR number or URL, e.g. \`phm autopilot 123\`, or \`phm autopilot --all\` for every open autopilot PR.\n${USAGE}`);
    return 2;
  }
  // A value flag at the very end would otherwise read as absent and fall back to its default.
  for (const flag of ['--repo', '--checkout', '--fixer', '--verify', '--prefix', '--max-pushes', '--interval']) {
    if (args.some((a, i) => a === flag && args[i + 1] === undefined)) { console.error(`error: ${flag} needs a value, e.g. \`phm autopilot ${sweep ? '--all' : '123'} ${flag} ${AUTOPILOT_FLAG_EXAMPLE[flag]}\`.`); return 2; }
  }
  const checkout = val('--checkout') ?? process.cwd();
  let repo = val('--repo') ?? ref.repo;
  if (!repo) {
    try { repo = repoFromRemote(execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: checkout, encoding: 'utf8' })); } catch { repo = null; }
  }
  if (!repo) { console.error('error: could not tell which repository to use (no `origin` remote in the checkout and no PR URL given).\nFix: pass `--repo owner/name`, or run from a clone that has one (`git remote add origin <url>`).'); return 2; }

  const { tick, liveGuards, DEFAULT_OWNED_PREFIXES } = await import('../core/autopilot/act.js');
  const { listOwnedPrs, readViewer } = await import('../core/autopilot/github.js');
  const { DEFAULT_LIMITS } = await import('../core/autopilot/diagnose.js');
  const maxPushes = val('--max-pushes') ? Number(val('--max-pushes')) : DEFAULT_LIMITS.maxPushes;
  if (!Number.isSafeInteger(maxPushes) || maxPushes < 0) { console.error(`error: --max-pushes must be a whole number of pushes, 0 or more (got "${val('--max-pushes')}").\nFix: e.g. \`phm autopilot ${sweep ? '--all' : '123'} --max-pushes 3\`.`); return 2; }
  const intervalSec = Number(val('--interval') ?? 90);
  // setTimeout treats any delay above 2^31-1 ms as 1 ms, which would turn --watch into a busy poll.
  if (!Number.isFinite(intervalSec) || intervalSec * 1000 > 2_147_483_647) { console.error(`error: --interval must be a number of seconds up to 2147483 (got "${val('--interval')}").\nFix: e.g. \`phm autopilot --all --watch --interval 90\`.`); return 2; }
  const interval = Math.max(15, intervalSec) * 1000;
  const json = args.includes('--json');
  const fixer = args.includes('--no-fixer') ? null : val('--fixer') ? splitCommand(val('--fixer')!) : [...DEFAULT_FIXER];
  const opts = {
    repo,
    number: ref.number,
    checkout,
    apply: args.includes('--apply'),
    fixer,
    verify: all('--verify').map(splitCommand).filter((v) => v.length),
    ownedPrefixes: [...DEFAULT_OWNED_PREFIXES, ...all('--prefix')],
    limits: { ...DEFAULT_LIMITS, maxPushes },
    // Read fresh on every call: tick re-checks KILL and pause right before each push.
    guards: liveGuards,
  };

  let stop = false;
  let wake: (() => void) | null = null;
  process.once('SIGINT', () => { stop = true; wake?.(); });
  const finished = new Set<number>();
  let failed = false;
  for (;;) {
    let numbers = [ref.number];
    if (sweep) {
      try {
        numbers = (await listOwnedPrs(repo, await readViewer(), opts.ownedPrefixes)).filter((n) => !finished.has(n) || args.includes('--watch'));
      } catch (err) {
        console.error(`! ${failureMessage('listing open PRs', err, 'check the GitHub CLI with `gh auth status` (sign in with `gh auth login`), then retry.')}`);
        numbers = [];
      }
      if (!json && !numbers.length) console.log(`-> ${repo}: no open autopilot PRs`);
    }
    for (const number of numbers) {
      if (stop) break;
      const r = await tick({ ...opts, number });
      if (json) console.log(JSON.stringify(r));
      else {
        console.log(`${r.plan === 'green' || r.result === 'pushed' ? 'ok' : r.plan === 'stop' ? '!' : '->'} ${repo}#${r.number} ${r.headSha.slice(0, 8)}: ${r.plan}${r.result !== 'none' ? ` (${r.result})` : ''}: ${r.reason}`);
        for (const d of r.detail) console.log(`   ${d}`);
      }
      if (['done', 'green', 'stop'].includes(r.plan) || (!opts.apply && r.result === 'planned')) finished.add(number);
      if (r.plan === 'stop' || ['refused', 'error', 'verify-failed'].includes(r.result)) failed = true;
    }
    // One PR: stop when it reaches an end state. A sweep keeps watching for new PRs until interrupted.
    const done = !sweep && finished.has(ref.number);
    if (!args.includes('--watch') || done || stop) return failed ? 1 : 0;
    await new Promise<void>((res) => { const t = setTimeout(res, interval); wake = () => { clearTimeout(t); res(); }; });
    wake = null;
    if (stop) return failed ? 1 : 0;
  }
}
