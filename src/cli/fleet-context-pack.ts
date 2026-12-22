import { homedir } from 'node:os';
import { join } from 'node:path';
import { cliErrorMessage } from './errors.js';
import { buildContextPack, type ContextPackOptions } from '../core/fleet/context-pack.js';

const usage = 'Usage: ashlr fleet context-pack build --job <id> --lane <lane> [--max-tokens 256..2000] [--merges 0..100] [--json] (output is always JSON)';
export async function cmdFleetContextPack(args: string[], options: Partial<ContextPackOptions> = {}): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) { console.log(usage); return 0; }
  const values = new Map<string, string>();
  let json = false;
  if (args[0] !== 'build') { console.error(usage); return 2; }
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json' && !json) json = true;
    else if (['--job', '--lane', '--max-tokens', '--merges'].includes(arg) && !values.has(arg) && args[i + 1] && !args[i + 1]!.startsWith('--')) values.set(arg, args[++i]!);
    else { console.error(usage); return 2; }
  }
  if (!values.has('--job') || !values.has('--lane')) { console.error(usage); return 2; }
  try {
    const pack = await buildContextPack({ ...options, job: values.get('--job')!, lane: values.get('--lane')!,
      runsDir: options.runsDir ?? process.env.ASHLR_RUNS_DIR ?? join(homedir(), '.ashlr-runs'),
      maxTokens: values.has('--max-tokens') ? Number(values.get('--max-tokens')) : undefined,
      merges: values.has('--merges') ? Number(values.get('--merges')) : undefined });
    console.log(pack);
    return 0;
  } catch (error) { console.error('Context pack build failed: ' + cliErrorMessage(error) + '\nFix: check the job id and lane exist (`phm jobs`) and that ASHLR_RUNS_DIR is readable, then retry.'); return 1; }
}
