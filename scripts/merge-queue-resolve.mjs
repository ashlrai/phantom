#!/usr/bin/env node
// Mechanical conflict-resolution runner for the merge-queue loop's
// `resolveConflict` hook. The hook is synchronous, so
// scripts/merge-queue-loop.mjs reaches the async core through this child
// process (src/core/fleet/merge-queue-resolve.ts). Requires `npm run build`
// (imports dist).
//
//   node scripts/merge-queue-resolve.mjs resolve --repo OWNER/NAME --pr N
//        --root DIR [--via-locus]
//
// Prints one JSON verdict line on stdout: {"verdict":"resolved"|"real",
// "reason"?}. Always exits 0 for a completed attempt — 'real' is data, not
// an error; the loop falls back to the conflict lane. Exit 2 is usage only.
// Bare caches and throwaway worktrees live under --root (the loop passes
// ~/.ashlr-runs/mergeq). --via-locus wraps the gh read in `locus exec -- gh`
// exactly like the cycle's own gh calls; git operations stay direct and rely
// on the host's git credential helper.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const USAGE = 'node scripts/merge-queue-resolve.mjs resolve --repo OWNER/NAME --pr N --root DIR [--via-locus]';
const GH_TIMEOUT_MS = 60_000;
const PR_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      state isDraft headRefOid headRefName baseRefName
      headRepository { nameWithOwner owner { login } name }
    }
  }
}`;

function parseFlags(args) {
  const out = {};
  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i];
    if (flag === '--via-locus') { out[flag] = true; continue; }
    if (!['--repo', '--pr', '--root'].includes(flag)) throw new Error('usage');
    const value = args[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error('usage');
    i += 1;
    out[flag] = value;
  }
  return out;
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === undefined || command === '--help' || command === '-h') { console.log(USAGE); return 0; }
  if (command !== 'resolve') { console.error(USAGE); return 2; }
  let flags;
  try {
    flags = parseFlags(args);
  } catch {
    console.error(USAGE);
    return 2;
  }
  const repo = String(flags['--repo'] ?? '');
  const number = Number(flags['--pr']);
  const root = String(flags['--root'] ?? '');
  const viaLocus = flags['--via-locus'] === true;
  const slash = repo.indexOf('/');
  if (!Number.isSafeInteger(number) || number < 1 || root === '' || slash < 1) {
    console.error(USAGE);
    return 2;
  }

  const { resolveMergeConflictPr } = await import('../dist/core/fleet/merge-queue-resolve.js');

  const gh = async (argv) => {
    const [cmd, full] = viaLocus ? ['locus', ['exec', '--', 'gh', ...argv]] : ['gh', argv];
    const { stdout } = await execFileAsync(cmd, full, {
      encoding: 'utf8', timeout: GH_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_PAGER: 'cat', NO_COLOR: '1' },
    });
    return JSON.parse(stdout);
  };

  const git = async (dir, gitArgs) => {
    try {
      const { stdout } = await execFileAsync('git', ['-C', dir, ...gitArgs], {
        encoding: 'utf8', timeout: 300_000, maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', NO_COLOR: '1' },
      });
      return { code: 0, stdout };
    } catch (error) {
      const code = typeof error?.code === 'number' ? error.code : 1;
      return { code, stdout: typeof error?.stdout === 'string' ? error.stdout : '' };
    }
  };

  const result = await resolveMergeConflictPr({
    git,
    root,
    ghPr: async (repoName, prNumber) => {
      const payload = await gh([
        'api', 'graphql',
        '-f', `query=${PR_QUERY}`,
        '-f', `owner=${repoName.split('/')[0]}`,
        '-f', `name=${repoName.split('/')[1]}`,
        '-F', `number=${prNumber}`,
      ]);
      if (payload?.errors) throw new Error('gh failed');
      const pr = payload?.data?.repository?.pullRequest;
      if (!pr) throw new Error('gh failed');
      return pr;
    },
  }, { repo, number });
  console.log(JSON.stringify(result));
  return 0;
}

main().then((code) => process.exit(code)).catch(() => {
  // Usage errors print the usage line; every runtime failure is already a
  // 'real' verdict inside the module, so this only covers arg parsing and
  // import failures — report 'real' so the loop keeps its old behavior.
  try { console.log(JSON.stringify({ verdict: 'real', reason: 'runner-error' })); } catch { /* stdout gone */ }
  process.exit(0);
});
