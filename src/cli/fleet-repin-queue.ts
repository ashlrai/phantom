import { securityRepinQueue } from './security-repin-queue.js';

const usage = 'Usage: phm fleet repin-queue --json\nRead the repository Security re-pin queue without inspecting or modifying the host.';

export async function cmdFleetRepinQueue(args: string[]): Promise<number> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    console.log(usage);
    return 0;
  }
  // This verb speaks only --json, so every caller is a --json consumer: the
  // refusal answers the same typed read-only envelope the report schema
  // carries, while stderr keeps the prose usage and the exit stays 2.
  if (args.length !== 1 || args[0] !== '--json') {
    console.log(JSON.stringify({ schema: 'fleet.repin-queue.v1', readOnly: true, error: usage.split('\n')[0] }));
    console.error(usage);
    return 2;
  }
  console.log(JSON.stringify(securityRepinQueue));
  return 0;
}
