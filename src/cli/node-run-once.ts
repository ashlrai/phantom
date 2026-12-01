import { NODE_RUNNER_PACKS, NODE_RUNNER_PROTOCOL, readNodeRunnerRequest, runNodeRunner } from '../core/drive/nodes/runner.js';

export async function cmdNodeRunOnce(args: string[]): Promise<number> {
  if (args.length === 1 && args[0] === 'packs') {
    console.log(JSON.stringify({ protocol: NODE_RUNNER_PROTOCOL, packs: NODE_RUNNER_PACKS }));
    return 0;
  }
  if (args.length > 1 || args.some(arg => arg !== '--json')) {
    console.error('Usage: phm node run-once [--json] < request.json | phm node run-once packs');
    return 2;
  }
  try {
    console.log(JSON.stringify(await runNodeRunner(await readNodeRunnerRequest(process.stdin))));
    return 0;
  } catch (error) {
    // stderr is diagnostic only — stdout stays one result object or nothing,
    // and runNodeRunner already journals the authoritative outcome (succeeded,
    // failed or fenced) to metrics/jobs.jsonl. Every verb but this endpoint
    // names its refusal; the runner's thrown reasons are fixed strings, so
    // naming one here tells a hand-run caller which boundary refused without
    // echoing request bytes.
    const reason = error instanceof Error && error.message ? error.message : 'unknown failure';
    console.error(`Node runner refused, failed or lost its lease: ${reason}. No completion was returned.`);
    return 1;
  }
}
