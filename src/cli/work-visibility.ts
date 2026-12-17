/**
 * `phm context --for-agent <lane> --json` and `phm claim acquire|release`.
 * The company context verbs stay in company-context.ts.
 */
import { isAbsolute } from 'node:path';
import { listCoordination } from '../core/agents/claim-store.js';
import { acquireWorkClaim, buildContextBrief, readOpenWorkPullsFile, releaseWorkClaim, worldBriefBottlenecks, WORK_CLAIM_SCHEMA, type OpenWorkPullsRead } from '../core/agents/work-visibility.js';

const CONTEXT_USAGE = `phm context --for-agent <lane> --json [--pulls <file>]
phm context read|write ...   (company context; see phm context read --help)`;

const CLAIM_USAGE = `phm claim acquire <work-key> --lane <lane> [--repo owner/name] [--pr N] [--branch NAME] [--pulls <file>] [--root <abs>] --json
phm claim release <work-key> --lane <lane> --reason open|merge|abandon [--root <abs>] --json

Acquire refuses a live claim or an open pull on the same work key and returns the holder.
A --pulls file that cannot be read as a complete pulls export reports unavailable
rather than checking the open-pull coverage it cannot prove.`;

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  return args[index + 1];
}

function laneOf(args: string[]): string | undefined {
  return flag(args, '--lane');
}

/**
 * Resolve `--pulls` into the open-pull coverage the caller may decide on.
 * No flag is a verified-empty set — the open-pull check is simply not part of
 * the request. A named file must be absolute and read as a complete pulls
 * export: `invalid-path` is a usage error, `unavailable` means coverage is
 * unproven and callers must refuse rather than pass the pulls off as empty.
 */
async function pullsArg(args: string[]): Promise<OpenWorkPullsRead | { status: 'invalid-path' }> {
  if (!args.includes('--pulls')) return { status: 'ok', pulls: [] };
  const path = flag(args, '--pulls');
  if (path === undefined || !isAbsolute(path)) return { status: 'invalid-path' };
  return readOpenWorkPullsFile(path);
}

export async function cmdAgentContext(args: string[], deps: {
  readWorld?: () => Promise<{ generatedAt: string; blindSpots: import('../core/world/types.js').WorldModel['blindSpots']; sensors: import('../core/world/types.js').WorldModel['sensors']; views?: { observe: { bottlenecks: { top: { id: string; metric: string; value: number | null }[] } } } }>;
  claims?: () => ReturnType<typeof listCoordination>;
} = {}): Promise<number> {
  const json = args.includes('--json');
  const lane = flag(args, '--for-agent');
  if (!lane || args.includes('--help') || args.includes('-h')) {
    console.log(json ? JSON.stringify({ usage: CONTEXT_USAGE }) : CONTEXT_USAGE);
    return lane ? 0 : 2;
  }
  const pulls = await pullsArg(args);
  if (pulls.status === 'invalid-path') {
    console.log(json ? JSON.stringify({ usage: CONTEXT_USAGE }) : CONTEXT_USAGE);
    return 2;
  }
  if (pulls.status === 'unavailable') {
    console.log(JSON.stringify({ error: 'pulls-unavailable', reason: pulls.reason }));
    return 1;
  }
  // The world reader is 300 modules; `phm claim` shares this file and never needs it.
  const model = await (deps.readWorld ?? (async () =>
    (await import('../core/world/read.js')).readWorldModel({ force: args.includes('--refresh') })))();
  const claims = (deps.claims ?? listCoordination)();
  const brief = buildContextBrief({
    nowMs: Date.parse(model.generatedAt) || Date.now(),
    lane,
    world: model as import('../core/world/types.js').WorldModel,
    claims,
    pulls: pulls.pulls,
    bottlenecks: worldBriefBottlenecks(model),
  });
  console.log(JSON.stringify(brief));
  return 0;
}

export async function cmdWorkClaim(args: string[]): Promise<number> {
  const json = args.includes('--json');
  const say = (value: unknown, code: number): number => {
    console.log(json ? JSON.stringify(value) : typeof value === 'object' && value && 'status' in value ? String((value as { status: string }).status) : CLAIM_USAGE);
    return code;
  };
  if (args.includes('--help') || args.includes('-h') || args.length === 0) return say({ usage: CLAIM_USAGE }, args.length === 0 ? 2 : 0);
  const verb = args[0];
  const workKey = args[1];
  const lane = laneOf(args);
  if ((verb !== 'acquire' && verb !== 'release') || !workKey || workKey.startsWith('-') || !lane) return say({ error: 'invalid-argument', usage: CLAIM_USAGE }, 2);
  const root = flag(args, '--root');
  if (verb === 'release') {
    const reason = flag(args, '--reason');
    if (reason !== 'open' && reason !== 'merge' && reason !== 'abandon') return say({ error: 'invalid-argument', usage: CLAIM_USAGE }, 2);
    const result = releaseWorkClaim({ workKey, lane, reason, root: root && isAbsolute(root) ? root : undefined });
    return say(result, result.status === 'released' ? 0 : result.status === 'invalid' ? 2 : 1);
  }
  const prText = flag(args, '--pr');
  const pr = prText === undefined ? null : Number(prText);
  const pulls = await pullsArg(args);
  if (pulls.status === 'invalid-path') return say({ error: 'invalid-argument', usage: CLAIM_USAGE }, 2);
  if (pulls.status === 'unavailable') return say({ schema: WORK_CLAIM_SCHEMA, status: 'unavailable' }, 1);
  const result = acquireWorkClaim({
    workKey,
    lane,
    repo: flag(args, '--repo') ?? null,
    pr,
    branch: flag(args, '--branch') ?? null,
    pulls: pulls.pulls,
    root: root && isAbsolute(root) ? root : undefined,
  });
  return say(result, result.status === 'acquired' ? 0 : result.status === 'invalid' ? 2 : 1);
}
