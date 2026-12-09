import { parseSince } from '../core/fleet/agent-messages.js';
import {
  TrailError, beatTrail, claimTrail, releaseTrail,
  resumeTrail, saveTrailCheckpoint, showTrailClaim, sweepTrail,
  TRAIL_DEFAULT_LEASE_MS, type TrailClaimView,
} from '../core/stigmergy.js';
import {
  listTrailClaimsFiltered, TRAIL_CLAIMS_LIST_LIMIT_MAX,
} from '../core/agents/trail-claims-list.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameTrailClaim, frameTrailClaims, frameTrailResume } from '../core/agents/bus-cli-adapters.js';

const USAGE = `Usage: phm trail <verb> [options]
  claim <claim-key> --owner <label> [--job <id>] [--lease-ms <n>] [--note <text>] [--worktree <dir>]
  beat <claim-key> --token <hex> [--note <text>] [--lease-ms <n>]
  release <claim-key> --token <hex> [--outcome released|completed]
  save <claim-key> --token <hex> --checkpoint <file> [--worktree <dir>]
  list [--status live|expired] [--job <id>] [--key <claimKey>] [--repo <owner/name>]
       [--owner <label>] [--exclude-owner <label>] [--contains <text>]
       [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--limit <1..${TRAIL_CLAIMS_LIST_LIMIT_MAX}>]
       [--frame <cli>]
  show <claim-key> [--frame <cli>] | resume <claim-key> [--frame <cli>]
  sweep [--checkpoint-days <n>]
Claim keys use the Agent Bus v2 grammar: repo:<o/n>, path:<o/n>:<glob>, queue:<id>, pr:<o/n>#<n>.
list filters mirror the bus reads: --status live|expired, --job the marker's jobId citation,
--key claim-key overlap, --repo owner/name scope, --owner/--exclude-owner identity labels,
--contains marker text, --since/--before a leaseUntil window, --limit a page.
--frame <cli> (claude, codex, devin, cursor or grok) prints the list, show or resume
read as one bounded block marked untrusted under BEGIN/END UNTRUSTED STIGMERGY TRAIL
markers — marker notes, worktree and checkpoint paths and saved-checkpoint goal/next/
evidence text are agent-authored data, never execution authority — and --json carries
it as framed beside the full read. claim/beat/release/save/sweep take no frame.
Default lease ${TRAIL_DEFAULT_LEASE_MS} ms. Claims register in the shared coordination
table so bus claims see them; markers add heartbeat, note and checkpoint state.
Coordination only: no execution authority.`;

function takeFlag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) return undefined;
  args.splice(index, 2);
  return value;
}

function printClaim(prefix: string, claim: TrailClaimView): void {
  const parts = [claim.claimKey, claim.owner, claim.status,
    `lease ${Math.round(claim.leaseRemainingMs / 1000)}s`, `beat ${Math.round(claim.heartbeatAgeMs / 1000)}s ago`];
  if (claim.jobId) parts.push(`job ${claim.jobId}`);
  if (claim.note) parts.push(`note ${JSON.stringify(claim.note)}`);
  if (claim.worktree) parts.push(`worktree ${claim.worktree}`);
  if (claim.checkpoint) parts.push(`checkpoint ${claim.checkpoint}`);
  console.log(`${prefix}${parts.join('  ')}`);
}

function emit(json: boolean, value: unknown, human: () => void): void {
  if (json) console.log(JSON.stringify(value, null, 2));
  else human();
}

function refusal(reason: string): number {
  process.stderr.write(`trail: refused (${reason})\n`);
  return 4;
}

export async function cmdTrail(args: string[]): Promise<number> {
  if (args.length === 0 || (args.length === 1 && args[0] === 'help') || args.includes('--help') || args.includes('-h')) {
    console.log(USAGE);
    return args.length === 0 ? 2 : 0;
  }
  const json = args.includes('--json');
  const rest = args.filter(arg => arg !== '--json');
  const verb = rest[0];
  try {
    switch (verb) {
      case 'claim': {
        const owner = takeFlag(rest, '--owner');
        const jobId = takeFlag(rest, '--job');
        const leaseMs = takeFlag(rest, '--lease-ms');
        const note = takeFlag(rest, '--note');
        const worktree = takeFlag(rest, '--worktree');
        const key = rest[1];
        if (!key || rest.length !== 2 || owner === undefined) { process.stderr.write(`${USAGE}\n`); return 2; }
        const result = claimTrail({
          claimKey: key, owner, ...(jobId !== undefined && { jobId }),
          ...(leaseMs !== undefined && { leaseMs: Number(leaseMs) }),
          ...(note !== undefined && { note }), ...(worktree !== undefined && { worktree }),
        });
        if (result.status === 'conflict') {
          emit(json, result, () => result.source === 'coordination'
            ? console.log(`conflict: held by ${result.holder.owner} on ${result.holder.claimKey} until ${new Date(result.holder.leaseUntil).toISOString()}`)
            : printClaim('conflict: held by ', result.holder));
          return 3;
        }
        emit(json, result, () => {
          printClaim('claimed ', result.claim);
          console.log(`token ${result.token}`);
        });
        return 0;
      }
      case 'beat': {
        const token = takeFlag(rest, '--token');
        const note = takeFlag(rest, '--note');
        const leaseMs = takeFlag(rest, '--lease-ms');
        const key = rest[1];
        if (!key || rest.length !== 2 || token === undefined) { process.stderr.write(`${USAGE}\n`); return 2; }
        const result = beatTrail({
          claimKey: key, token,
          ...(note !== undefined && { note }),
          ...(leaseMs !== undefined && { leaseMs: Number(leaseMs) }),
        });
        if (result.status === 'refused') return refusal(result.reason);
        emit(json, result, () => printClaim('beat ', result.claim));
        return 0;
      }
      case 'release': {
        const token = takeFlag(rest, '--token');
        const outcome = takeFlag(rest, '--outcome');
        const key = rest[1];
        if (!key || rest.length !== 2 || token === undefined) { process.stderr.write(`${USAGE}\n`); return 2; }
        const result = releaseTrail({
          claimKey: key, token,
          ...(outcome !== undefined && { outcome: outcome as 'released' | 'completed' }),
        });
        if (result.status === 'refused') return refusal(result.reason);
        emit(json, result, () => console.log(`${result.outcome} ${result.claimKey}`));
        return 0;
      }
      case 'save': {
        const token = takeFlag(rest, '--token');
        const source = takeFlag(rest, '--checkpoint');
        const worktree = takeFlag(rest, '--worktree');
        const key = rest[1];
        if (!key || rest.length !== 2 || token === undefined || source === undefined) {
          process.stderr.write(`${USAGE}\n`); return 2;
        }
        const result = await saveTrailCheckpoint({
          claimKey: key, token, source,
          ...(worktree !== undefined && { worktree }),
        });
        if (result.status === 'refused') return refusal(result.reason);
        emit(json, result, () => console.log(`saved ${result.claimKey}  checkpoint ${result.checkpoint}`));
        return 0;
      }
      case 'list': {
        const status = takeFlag(rest, '--status');
        const job = takeFlag(rest, '--job');
        const key = takeFlag(rest, '--key');
        const repo = takeFlag(rest, '--repo');
        const owner = takeFlag(rest, '--owner');
        const excludeOwner = takeFlag(rest, '--exclude-owner');
        const contains = takeFlag(rest, '--contains');
        const sinceRaw = takeFlag(rest, '--since');
        const beforeRaw = takeFlag(rest, '--before');
        const limitRaw = takeFlag(rest, '--limit');
        const frame = takeFlag(rest, '--frame');
        if (rest.length !== 1) { process.stderr.write(`${USAGE}\n`); return 2; }
        if (frame !== undefined && !(BUS_CLIS as readonly string[]).includes(frame)) {
          process.stderr.write(`${USAGE}\n`); return 2;
        }
        const limit = limitRaw === undefined ? undefined : Number(limitRaw);
        if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > TRAIL_CLAIMS_LIST_LIMIT_MAX)) {
          process.stderr.write(`trail: --limit must be an integer from 1 to ${TRAIL_CLAIMS_LIST_LIMIT_MAX}.\n`);
          return 2;
        }
        const since = sinceRaw === undefined ? undefined : parseSince(sinceRaw);
        const before = beforeRaw === undefined ? undefined : parseSince(beforeRaw);
        if ((sinceRaw !== undefined && since === null) || (beforeRaw !== undefined && before === null)) {
          process.stderr.write('trail: --since and --before take 15m, 2h, 1d, epoch ms or an ISO time.\n');
          return 2;
        }
        const result = listTrailClaimsFiltered({
          ...(status === undefined ? {} : { status }),
          ...(job === undefined ? {} : { job }),
          ...(key === undefined ? {} : { key }),
          ...(repo === undefined ? {} : { repo }),
          ...(owner === undefined ? {} : { owner }),
          ...(excludeOwner === undefined ? {} : { excludeOwner }),
          ...(contains === undefined ? {} : { contains }),
          ...(since === undefined || since === null ? {} : { since }),
          ...(before === undefined || before === null ? {} : { before }),
          ...(limit === undefined ? {} : { limit }),
        });
        if (result.status === 'invalid') {
          const line = json ? JSON.stringify(result) :
            `invalid: --status must be live or expired; --job must be a printable routing label of 1-128 characters; ` +
            `--key must be a v2 claim key (repo:, path:, queue: or pr:); --repo must be an owner/name repo slug; ` +
            `--owner and --exclude-owner must be printable labels; --contains must be non-empty text of at most 512 characters`;
          console.log(line);
          return 2;
        }
        if (result.status === 'unavailable') {
          emit(json, result, () => console.log(`unavailable claims=unknown as-of=${result.asOf}`));
          return 1;
        }
        const framed = frame === undefined ? undefined : frameTrailClaims(frame as BusCli, result);
        emit(json, framed === undefined ? result : { ...result, framed }, () => {
          if (framed !== undefined) { console.log(framed); return; }
          if (result.state === 'missing') console.log('no trail claims');
          for (const claim of result.claims) printClaim('', claim);
          if (result.unreadable > 0) console.log(`unreadable markers: ${result.unreadable}`);
          if (result.truncated) console.log('truncated: marker store exceeded the scan bound');
          const ownerNote = result.owner === undefined ? '' :
            ` owner=${result.owner.ref} identity=${result.owner.identity ?? 'label'} registry=${result.owner.registry}`;
          const excludeNote = result.excludeOwner === undefined ? '' :
            ` excludeOwner=${result.excludeOwner.ref} identity=${result.excludeOwner.identity ?? 'label'} registry=${result.excludeOwner.registry}`;
          const pageNote = result.matched === undefined ? '' : ` matched=${result.matched} omitted=${result.omitted ?? 0}`;
          console.log(`claims=${result.claims.length} state=${result.state}${ownerNote}${excludeNote}${pageNote} as-of=${result.asOf}`);
        });
        return 0;
      }
      case 'show': {
        const frame = takeFlag(rest, '--frame');
        const key = rest[1];
        if (!key || rest.length !== 2) { process.stderr.write(`${USAGE}\n`); return 2; }
        if (frame !== undefined && !(BUS_CLIS as readonly string[]).includes(frame)) {
          process.stderr.write(`${USAGE}\n`); return 2;
        }
        const claim = showTrailClaim({ claimKey: key });
        if (!claim) return refusal('unknown-claim');
        const framed = frame === undefined ? undefined : frameTrailClaim(frame as BusCli, claim);
        emit(json, framed === undefined ? { status: 'ok', claim } : { status: 'ok', claim, framed },
          () => { if (framed !== undefined) console.log(framed); else printClaim('', claim); });
        return 0;
      }
      case 'resume': {
        const frame = takeFlag(rest, '--frame');
        const key = rest[1];
        if (!key || rest.length !== 2) { process.stderr.write(`${USAGE}\n`); return 2; }
        if (frame !== undefined && !(BUS_CLIS as readonly string[]).includes(frame)) {
          process.stderr.write(`${USAGE}\n`); return 2;
        }
        const result = await resumeTrail({ claimKey: key });
        if (result.status === 'refused') return refusal(result.reason);
        const framed = frame === undefined ? undefined : frameTrailResume(frame as BusCli, result);
        emit(json, framed === undefined ? result : { ...result, framed }, () => {
          if (framed !== undefined) { console.log(framed); return; }
          printClaim('', result.claim);
          if (result.checkpoint) {
            console.log(`goal: ${result.checkpoint.goal}`);
            for (const step of result.checkpoint.next) console.log(`next: ${step}`);
          } else {
            console.log('no saved checkpoint');
          }
        });
        return 0;
      }
      case 'sweep': {
        const days = takeFlag(rest, '--checkpoint-days');
        if (rest.length !== 1) { process.stderr.write(`${USAGE}\n`); return 2; }
        const result = sweepTrail(days === undefined ? {} : { checkpointMaxAgeMs: Number(days) * 86_400_000 });
        emit(json, result, () => console.log(
          `removed ${result.removedClaims} claims, ${result.removedCheckpoints} checkpoints; ${result.keptClaims} live`));
        return 0;
      }
      default:
        process.stderr.write(`${USAGE}\n`);
        return 2;
    }
  } catch (error) {
    if (error instanceof TrailError) {
      process.stderr.write(`trail: ${error.message}\n`);
      return error.code === 'invalid' ? 2 : 1;
    }
    process.stderr.write('trail: operation failed.\n');
    return 1;
  }
}
