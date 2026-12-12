import { NODE_RUNNER_PACKS, NODE_RUNNER_PROTOCOL, readNodeRunnerRequest, runNodeRunner } from '../core/drive/nodes/runner.js';

export async function cmdNodeRunOnce(args: string[]): Promise<number> {
  if (args.length === 1 && args[0] === 'packs') {
    console.log(JSON.stringify({ protocol: NODE_RUNNER_PROTOCOL, packs: NODE_RUNNER_PACKS }));
    return 0;
  }
  if (args.length > 1 || args.some(arg => arg !== '--json')) {
    const usage = 'Usage: phm node run-once [--json] < request.json | phm node run-once packs';
    // --json answers the usage refusal with the standard command envelope on
    // stdout — {schemaVersion, command, error:{code,message,fix}} — the same
    // shape every sibling node verb prints, so a --json consumer never parses
    // prose on stderr for the verdict. --json is read off raw argv because it
    // can sit after the flag that fails. The envelope names the problem like
    // the siblings do: packs is accepted only as the sole argument (handled
    // above), so any packs in a refused list means it took a companion; any
    // other refusal names the first non---json token. run-once executes
    // reviewed runner packs, so the envelope carries no readOnly marker; the
    // request lifecycle's "one result object or nothing" stdout rule is
    // untouched — this refusal precedes the protocol, and text mode keeps the
    // stderr usage with the same exit code.
    if (args.includes('--json')) {
      const bad = args.find(arg => arg !== '--json');
      const detail = args.includes('packs') ? 'packs takes no other arguments.'
        : bad === undefined ? '' : `Unexpected argument ${bad}.`;
      console.log(JSON.stringify({ schemaVersion: 1, command: 'run-once',
        error: { code: 'usage', message: detail === '' ? usage : `${detail}\n${usage}`,
          fix: 'Run: phm node run-once --help' } }));
    } else console.error(usage);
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
