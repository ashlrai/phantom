import { checkIMessagePath, type IMessagePathDeps } from '../core/comms/imessage-path-check.js';

const usage = 'Usage: ashlr fleet imessage-path [--json]';
export async function cmdFleetImessagePath(args: string[], deps: IMessagePathDeps = {}): Promise<number> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    console.log(`${usage}\nInspect bounded iMessage path evidence without sending or changing configuration.`);
    return 0;
  }
  if (args.length > 1 || (args.length === 1 && args[0] !== '--json')) {
    // A refused read answers --json with the same typed envelope the success
    // payload names — {schema: fleet.imessage-path.v1, readOnly, error} — so
    // a parser never reads prose on stderr for the verdict. --json is read
    // off raw argv because the failing token can precede it.
    if (args.includes('--json')) console.log(JSON.stringify({ schema: 'fleet.imessage-path.v1', readOnly: true, error: usage }));
    console.error(usage);
    return 2;
  }
  const report = checkIMessagePath(deps);
  if (args[0] === '--json') console.log(JSON.stringify(report));
  else {
    for (const [name, value] of Object.entries(report)) {
      if (typeof value !== 'string') console.log(`${name}: ${value.state} (${value.reason}) — ${value.nextStep}`);
    }
  }
  return 0;
}
