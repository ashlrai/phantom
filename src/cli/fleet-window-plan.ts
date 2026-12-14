/** Offline advisory only; uses the existing resource ledger, never changes holds. */
import { readResourceLedger, type ResourceLedgerV1 } from '../core/fleet/runs-resource-ledger.js';
import { ledgerWindowPlan } from '../core/fleet/reset-window-plan.js';

const usage = `ashlr fleet window-plan [--json]
Advisory only; changes no slot or hold. Missing evidence stays unknown.`;

export async function cmdFleetWindowPlan(
  args: string[],
  read: () => Promise<ResourceLedgerV1> = readResourceLedger,
  now: () => number = Date.now,
): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) {
    console.log(usage);
    return 0;
  }
  // --json still answers with the report envelope — read off raw argv since
  // the refusal can fire before a later --json token is consumed — so a
  // --json consumer never parses the stderr usage text for the verdict. The
  // refusal was previously silent in both modes; stderr now names the usage
  // line like every sibling report.
  if (args.length > 1 || (args.length === 1 && args[0] !== '--json')) {
    if (args.includes('--json')) console.log(JSON.stringify({ schema: 'fleet.window-plan.v1', readOnly: true, error: usage.split('\n')[0] }));
    console.error(usage);
    return 2;
  }
  const json = args[0] === '--json';
  try {
    const resources = ledgerWindowPlan(await read(), now());
    const result = { schema: 'fleet.window-plan.v1', advisory: true, resources };
    console.log(json ? JSON.stringify(result) : resources.map(row => `${row.resource}: ${row.verdict} — ${row.reason}`).join('\n'));
    return 0;
  } catch {
    if (json) console.log(JSON.stringify({ schema: 'fleet.window-plan.v1', readOnly: true, error: 'fleet window-plan: resource evidence unavailable' }));
    console.error('fleet window-plan: resource evidence unavailable');
    return 1;
  }
}
