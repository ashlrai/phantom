import { parseCoordinationClaimsFilters, readCoordinationClaims } from '../core/fleet/coordination-claims-view.js';

export const COORDINATION_CLAIM_FLAGS = ['--id', '--claim', '--repo', '--agent', '--since', '--before', '--contains'];
export const COORDINATION_CLAIMS_HELP = '  claims [--id <claim-id> | --claim <claim-id>] [--repo owner/name] [--agent name] [--since <15m|2h|1d|ISO|epoch>] [--before <when>] [--contains text] [--json] — filter live advisory claims before the newest-50 page. Time bounds form a [since, before) window on claimedAt. Text matches repo, displayed task and agent label case-insensitively.';

export function readFleetCoordinationClaimsCommand(values: Record<string, string>, now: number) {
  const parsed = parseCoordinationClaimsFilters({
    id: values['--id'], claim: values['--claim'], repo: values['--repo'], agent: values['--agent'],
    since: values['--since'], before: values['--before'], contains: values['--contains'],
  }, now);
  return parsed.ok ? readCoordinationClaims(parsed.filters, now) : null;
}
