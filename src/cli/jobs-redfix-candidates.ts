import { readRedfixCandidates } from '../core/fleet/redfix-candidates.js';
import { sanitizePublicJson } from '../core/util/public-json.js';

export async function cmdJobsRedfixCandidates(args: string[], read = readRedfixCandidates): Promise<number> {
  const usage = 'Usage: phm jobs redfix-candidates [--json]';
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { console.log(usage); return 0; }
  // --json can sit after the flag that fails, so the usage refusal reads it
  // off raw argv — the same rule the fleet read reports follow. The envelope
  // is the verb's own report schema with readOnly and an error reason, so a
  // --json consumer never parses the stderr usage text for the verdict.
  const usageFail = (): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schema: 'jobs.redfix-candidates.v1', readOnly: true, error: usage }));
    console.error(usage);
    return 2;
  };
  if (args.length > 1 || (args.length === 1 && args[0] !== '--json')) return usageFail();
  try {
    const candidates = await read();
    if (args[0] === '--json') console.log(JSON.stringify(sanitizePublicJson({ schema: 'jobs.redfix-candidates.v1', candidates })));
    else if (!candidates.length) console.log('redfix: 0 eligible red PRs, no cycle emitted');
    else for (const c of candidates) console.log(sanitizePublicJson(`#${c.pr} ${c.bucket ?? '-'} ${c.failingCheck ?? '-'}: ${c.kept ? 'kept' : 'skipped'} (${c.reason})`));
    return 0;
  } catch { console.error('redfix: candidate scan unavailable; no cycle planned'); return 1; }
}
