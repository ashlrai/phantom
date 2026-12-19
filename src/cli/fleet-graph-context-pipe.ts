import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { Readable } from 'node:stream';
import { graphContextRun } from '../core/fleet/graph-context-run.js';
import type { ContextWorkerIO } from '../core/fleet/context-worker-run.js';
import { sanitizePublicJson } from '../core/util/public-json.js';
import { readPipeInput } from './fleet-graph-pipe.js';

const usage = 'Usage: ashlr fleet graph-context-pipe --stdin [--apply] [--concurrency <1..8>] [--input-timeout-ms <1..60000>] [--json]';
const help = `${usage}\n` +
  'Read one UTF-8 JSON context-worker graph (maximum 256 KiB) from a pipe through EOF.\n' +
  'Each task names an absolute snapshot and prompt file plus a literal argv; cited context is untrusted data.\n' +
  'Preview is the default; --apply executes the validated graph through the context worker.\n' +
  '--input-timeout-ms bounds only the stdin read (default 60000 ms); it never bounds total graph execution.\n' +
  'Worker output stays on stderr. Results are sanitized JSON on stdout.\n' +
  'Exit codes: 0 preview/complete, 2 invalid input, 1 failure.';

type Input = Readable & { isTTY?: boolean };
interface PipeIO extends ContextWorkerIO { stdin?: Input; output?: (text: string) => void; tempRoot?: string }
export async function cmdFleetGraphContextPipe(args: string[], io: PipeIO = {}): Promise<number> {
  const output = io.output ?? ((text: string) => console.log(text));
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { output(help); return 0; }
  const report = (status: 'invalid' | 'failed', error: string): number => {
    output(JSON.stringify(sanitizePublicJson({ status, nodes: [], error })));
    return status === 'invalid' ? 2 : 1;
  };
  let stdin = false, apply = false, inputTimeout = 60000, concurrency = 1;
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (seen.has(arg)) return report('invalid', 'duplicate flag');
    seen.add(arg);
    if (arg === '--stdin') stdin = true;
    else if (arg === '--apply') apply = true;
    else if (arg === '--json') continue;
    else if (arg === '--concurrency' && /^[1-8]$/.test(args[i + 1] ?? '')) concurrency = Number(args[++i]);
    else if (arg === '--input-timeout-ms' && /^\d+$/.test(args[i + 1] ?? '')) inputTimeout = Number(args[++i]);
    else return report('invalid', 'invalid arguments');
  }
  if (!stdin || !Number.isSafeInteger(inputTimeout) || inputTimeout < 1 || inputTimeout > 60000) return report('invalid', 'invalid arguments');
  const input = io.stdin ?? process.stdin;
  if (input.isTTY) return report('invalid', 'stdin must be a pipe');
  const read = await readPipeInput(input, performance.now() + inputTimeout);
  if ('status' in read) return report(read.status, read.error);
  let dir: string | undefined;
  let result: Awaited<ReturnType<typeof graphContextRun>> | undefined;
  let failure = '';
  try {
    dir = mkdtempSync(join(io.tempRoot ?? tmpdir(), 'phantom-graph-context-pipe-'));
    const file = join(dir, 'manifest.json');
    writeFileSync(file, read.bytes, { mode: 0o600, flag: 'wx' });
    result = await graphContextRun(file, apply, io, concurrency);
  } catch {
    failure = 'could not stage or run graph';
  } finally {
    try { if (dir) rmSync(dir, { recursive: true, force: true }); }
    catch { failure = 'could not clean staging directory'; }
  }
  if (failure || !result) return report('failed', failure || 'could not run graph');
  output(JSON.stringify(sanitizePublicJson(result)));
  return result.status === 'invalid' ? 2 : ['preview', 'complete'].includes(result.status) ? 0 : 1;
}
