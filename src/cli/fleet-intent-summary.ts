import { intentSummary } from '../core/intent/summary.js';

const usage = 'Usage: ashlr fleet intent-summary [--json]';

export async function cmdFleetIntentSummary(args: string[]): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { console.log(usage); return 0; }
  // --json still answers with the standard command envelope — read off raw
  // argv since the failing token can precede the --json flag — so a --json
  // consumer never parses the stderr usage text for the verdict.
  if (args.length > 1 || (args.length === 1 && args[0] !== '--json')) {
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'intent-summary', readOnly: true,
      error: { code: 'usage', message: usage.split('\n')[0], fix: 'Run: phm fleet intent-summary --help' } }));
    console.error(usage); return 2;
  }
  const report = await intentSummary();
  if (args[0] === '--json') console.log(JSON.stringify(report));
  else {
    console.log(report.sourceQuality === 'unavailable'
      ? 'Intent ledger evidence is unavailable; counts are unknown.'
      : report.present
      ? `Intents: ${report.items}; tracked: ${report.tracked}; partial: ${report.partial}; stale: ${report.stale}`
      : 'Intent ledger not present.');
    for (const item of report.staleItems) console.log(`  ${item.id} [${item.status}] ${item.title}`);
  }
  return report.sourceQuality === 'unavailable' ? 1 : 0;
}
