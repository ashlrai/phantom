import { TASK_CLASSES } from '../core/decide/registry.js';
import { listSubagents, planSubagentSpawn, type SubagentOptions, type SubagentSpawnInput } from '../core/subagent/spawn.js';
import { readSubagentResult } from '../core/subagent/result.js';
import { sanitizePublicJson } from '../core/util/public-json.js';
import { didYouMean } from './completions.js';
import { shownToken, unknownSubcommandMessage } from './errors.js';

const usage = `Usage: phm subagent spawn --parent <id> --tier fast|mid|work|frontier --task <text>
  [--tools a,b] [--write-scope p1,p2] [--max-tokens N] [--max-cost-class local|included|metered]
  [--task-class <class>] [--repo <repo>] [--dry-run|--apply] [--json]
       phm subagent list --parent <id> [--json]
       phm subagent result <id> [--json]
Default dry-run. Apply only stores a held scope record; it never dispatches.`;
const SUBAGENT_FLAG_EXAMPLES: Record<string, string> = {
  '--parent': 'RQ-123', '--tier': 'fast', '--task': '"fix the flaky test"', '--tools': 'read,grep', '--write-scope': 'src/cli',
  '--max-tokens': '20000', '--max-cost-class': 'local', '--task-class': '<class>', '--repo': 'phantom',
};
export interface SubagentCliDeps {
  options?: SubagentOptions; spawn?: typeof planSubagentSpawn;
  list?: typeof listSubagents; result?: typeof readSubagentResult;
}
export async function cmdSubagent(args: string[], deps: SubagentCliDeps = {}): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) { console.log(usage); return 0; }
  const json = args.includes('--json');
  const rest = args.filter(a => a !== '--json');
  const verb = rest.shift();
  const print = (value: unknown) => console.log(json ? JSON.stringify(sanitizePublicJson(value)) : JSON.stringify(sanitizePublicJson(value), null, 2));
  // Every refusal names what was wrong and how to fix it, then the usage.
  const invalid = (reason: string) => { console.error(`error: ${reason}\n${usage}`); return 2; };
  const options = deps.options ?? {};
  if (verb === 'result' && rest.length === 1 && !rest[0].startsWith('-')) {
    const result = await (deps.result ?? readSubagentResult)(rest[0], options);
    print(result); return result.found ? 0 : 1;
  }
  if (verb === 'result') return invalid('`phm subagent result` needs one subagent id. List ids with `phm subagent list --parent <id>`, then run `phm subagent result <id>`.');
  if (verb !== 'spawn' && verb !== 'list') {
    return invalid(verb === undefined ? 'Give `phm subagent` a subcommand: spawn, list or result. Preview one with `phm subagent spawn --parent <id> --tier fast --task "<text>"`.'
      : unknownSubcommandMessage('subagent', verb, ['spawn', 'list', 'result']));
  }
  const flags: Record<string, string> = {};
  const allowed = verb === 'list' ? ['--parent'] : ['--parent', '--tier', '--task', '--tools', '--write-scope', '--max-tokens', '--max-cost-class', '--task-class', '--repo', '--dry-run', '--apply'];
  while (rest.length) {
    const flag = rest.shift()!;
    if (!allowed.includes(flag)) {
      const near = didYouMean(flag, allowed);
      return invalid(`Unknown option for \`phm subagent ${verb}\`: ${shownToken(flag)}${near ? ` (did you mean ${near}?)` : ''}.`);
    }
    if (flag in flags) return invalid(`${flag} was given twice; pass it once.`);
    if (flag === '--dry-run' || flag === '--apply') flags[flag] = 'true';
    else {
      const value = rest.shift();
      if (!value || value.startsWith('--')) return invalid(`${flag} needs a value, e.g. ${flag} ${SUBAGENT_FLAG_EXAMPLES[flag] ?? '<value>'}.`);
      flags[flag] = value;
    }
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(flags['--parent'] ?? '')) {
    return invalid(flags['--parent'] === undefined ? `\`phm subagent ${verb}\` needs --parent <id>, the id of the run or job that owns the subagent.`
      : '--parent must be 1-128 letters, digits, dots, underscores, colons or dashes, starting with a letter or digit.');
  }
  if (verb === 'list') { print(await (deps.list ?? listSubagents)(flags['--parent'], options)); return 0; }
  const spawnProblem = !['fast', 'mid', 'work', 'frontier'].includes(flags['--tier']) ? '--tier must be fast, mid, work or frontier, e.g. --tier fast.'
    : !flags['--task']?.trim() ? '--task needs the task text, e.g. --task "fix the flaky test".'
    : flags['--apply'] && flags['--dry-run'] ? 'use --dry-run or --apply, not both (dry-run is the default).'
    : flags['--max-tokens'] !== undefined && (!/^\d+$/.test(flags['--max-tokens']) || !Number.isSafeInteger(Number(flags['--max-tokens'])) || Number(flags['--max-tokens']) <= 0)
      ? '--max-tokens must be a positive whole number, e.g. --max-tokens 20000.'
    : flags['--max-cost-class'] !== undefined && !['local', 'included', 'metered'].includes(flags['--max-cost-class']) ? '--max-cost-class must be local, included or metered.'
    : flags['--task-class'] !== undefined && !(TASK_CLASSES as readonly string[]).includes(flags['--task-class']) ? `--task-class must be one of ${TASK_CLASSES.join(', ')}.`
    : flags['--repo'] !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(flags['--repo']) ? '--repo must be a bare repository name such as phantom, not a path or URL.'
    : null;
  if (spawnProblem) return invalid(spawnProblem);
  const input: SubagentSpawnInput = {
    parent_id: flags['--parent'], tier: flags['--tier'] as SubagentSpawnInput['tier'], task: flags['--task'], apply: !!flags['--apply'],
    ...(flags['--tools'] !== undefined ? { tools_allowed: flags['--tools'].split(',') } : {}),
    ...(flags['--write-scope'] !== undefined ? { write_scope: flags['--write-scope'].split(',') } : {}),
    ...(flags['--max-tokens'] ? { max_tokens: Number(flags['--max-tokens']) } : {}),
    ...(flags['--max-cost-class'] ? { max_cost_class: flags['--max-cost-class'] as SubagentSpawnInput['max_cost_class'] } : {}),
    ...(flags['--task-class'] ? { task_class: flags['--task-class'] as SubagentSpawnInput['task_class'] } : {}),
    ...(flags['--repo'] ? { repo: flags['--repo'] } : {}),
  };
  const result = await (deps.spawn ?? planSubagentSpawn)(input, options);
  print(result); return result.ok ? 0 : 1;
}
