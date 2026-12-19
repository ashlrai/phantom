/** `phm ci risk-tier`: thin argv layer over core/ci/risk-tier.ts and core/ci/diff-paths.ts. */
import { classifyCiRiskTier, type CiRiskDecision } from '../core/ci/risk-tier.js';
import { collectCiDiffPaths, readCiPathsFile } from '../core/ci/diff-paths.js';
import { cliErrorMessage, reportCliError } from './errors.js';

const USAGE = `usage: phm ci risk-tier (<path>... | --paths-file <file> | --base <ref> [--head <ref>] [--cwd <dir>]) [--json]

Print the advisory CI workload tier (ci-risk-tier.v1) for a complete
changed-path list:

  <path>...              explicit paths — include deleted paths and BOTH
                        rename endpoints, per the classifier contract
  --paths-file <file>    JSON array of strings or one path per line
  --base <ref>           git diff --name-status --find-renames <ref>...<head>
                        in --cwd (default HEAD and the current directory);
                        untracked files are not part of a committed diff

The answer is a CI workload recommendation only — never merge authority or
proof of verification (docs/ci/FRICTIONLESS-PATH.md).`;

function takeValue(args: string[], i: number): string | null {
  const value = args[i + 1];
  return value !== undefined && !value.startsWith('-') ? value : null;
}

function printDecision(decision: CiRiskDecision, json: boolean): void {
  if (json) {
    console.log(JSON.stringify(decision, null, 2));
    return;
  }
  console.log(`tier: ${decision.tier}`);
  for (const reason of decision.reasons) {
    console.log(`${reason.path ?? '(diff)'}: ${reason.rule}`);
  }
}

export async function cmdCiRiskTier(args: string[]): Promise<number> {
  if (args.some((a) => a === '--help' || a === '-h')) {
    console.log(USAGE);
    return 0;
  }

  const paths: string[] = [];
  let pathsFile: string | null = null;
  let base: string | null = null;
  let head: string | null = null;
  let cwd: string | null = null;
  let json = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json') {
      json = true;
    } else if (arg === '--paths-file' || arg === '--base' || arg === '--head' || arg === '--cwd') {
      const value = takeValue(args, i);
      if (value === null) {
        console.error(USAGE);
        return 2;
      }
      i += 1;
      if (arg === '--paths-file') pathsFile = value;
      else if (arg === '--base') base = value;
      else if (arg === '--head') head = value;
      else cwd = value;
    } else if (arg.startsWith('-')) {
      console.error(USAGE);
      return 2;
    } else {
      paths.push(arg);
    }
  }

  const sources = [paths.length > 0, pathsFile !== null, base !== null].filter(Boolean).length;
  if (sources !== 1 || (head !== null && base === null) || (cwd !== null && base === null)) {
    console.error(USAGE);
    return 2;
  }

  try {
    let list: string[];
    if (base !== null) {
      list = await collectCiDiffPaths({ base, ...(head !== null ? { head } : {}), ...(cwd !== null ? { cwd } : {}) });
    } else if (pathsFile !== null) {
      list = await readCiPathsFile(pathsFile);
    } else {
      list = paths;
    }
    printDecision(classifyCiRiskTier(list), json);
    return 0;
  } catch (error) {
    reportCliError(
      `Could not classify the CI risk tier (${cliErrorMessage(error)}). ` +
      'Pass paths explicitly (`phm ci risk-tier <file>…`), or run it inside a git checkout (`phm --debug ci risk-tier` for a stack trace).',
      error,
    );
    return 1;
  }
}
