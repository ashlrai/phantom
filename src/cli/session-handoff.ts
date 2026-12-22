import { constants } from 'node:fs';
import { z } from 'zod';
import { checkpointSession, listSessionHandoffs, parseSessionHandoffListArgs, planSessionResume, planSessionFailover, readSessionHandoff } from '../core/agents/session-handoff.js';
import { HANDOFF_RECORD_BYTES, handoffId, handoffModel, handoffTier, handoffSignalSchema } from '../core/agents/session-handoff-schema.js';
import { BUS_CLIS } from '../core/agents/bus-identity.js';
import { frameSessionHandoff, getBusCliAdapter } from '../core/agents/bus-cli-adapters.js';
import { rejectUnknownOptions } from './args.js';

const USAGE = `phm checkpoint handoff save <request.json> <runs-dir> <worktree>
       phm checkpoint handoff plan|failover <request.json>
       phm checkpoint handoff show <runs-dir> <job>
       phm checkpoint handoff list <runs-dir> [--state open|completed] [--job <id>] [--lane <id>] [--repo <owner/name>] [--signal <kind>] [--pressure] [--capabilities <id>]... [--model <id>] [--tier <fast|mid|work|frontier>] [--needs <id>]... [--since <15m|2h|1d|ISO|epoch-ms>] [--before <15m|2h|1d|ISO|epoch-ms>] [--key <claimKey>] [--json]
  --frame <cli> (${BUS_CLIS.join(', ')}) on show, plan or failover prints the
  read as one bounded block marked untrusted under BEGIN/END UNTRUSTED
  SESSION HANDOFF markers — data only, never execution authority — with
  --json carrying it as framed beside the full result; save is a write and
  list projects no authored text, so neither takes a frame.`;
const LIST_VALUE_FLAGS = ['--state', '--job', '--lane', '--repo', '--signal', '--capabilities', '--model', '--tier', '--needs', '--since', '--before', '--key'] as const;
const saveSchema = z.object({ draft: z.unknown(), signal: handoffSignalSchema, expectedRevision: z.number().int().nonnegative() }).strict();
const planSchema = z.object({ runs: z.string(), worktree: z.string(), job: handoffId, attempt: handoffId,
  repo: z.string(), lane: handoffId, model: handoffModel, tier: handoffTier, owner: handoffId, capabilities: z.array(handoffId).max(32) }).strict();
const failoverSchema = z.object({ options: planSchema, candidates: z.array(z.object({ lane: handoffId,
  model: handoffModel, tier: handoffTier, capabilities: z.array(handoffId).max(32), available: z.boolean(),
  remainingFraction: z.number().min(0).max(1).nullable() }).strict()).max(32) }).strict();

/**
 * The `list` verb's own argv slice: exactly one runs dir plus the shared
 * filter flags. `rejectUnknownOptions` proves every dash token is an accepted
 * flag before this walk mirrors its consumption — a value flag takes the next
 * token whatever it looks like — so positionals are exactly the non-flag
 * tokens. A repeated scalar flag keeps its first occurrence, the same rule
 * the other filter parsers apply; `--capabilities` and `--needs` are the
 * repeatable value flags and accumulate every occurrence into the candidate's
 * or the checkpoint's declared set.
 */
function parseListArgs(more: string[]): { runs?: string; args?: Record<string, unknown>; error?: string } {
  const bad = rejectUnknownOptions(more, { flags: ['--pressure'], values: LIST_VALUE_FLAGS });
  if (bad) return { error: bad.message };
  const positionals: string[] = [];
  const args: Record<string, unknown> = {};
  for (let i = 0; i < more.length; i++) {
    const token = more[i]!;
    if (token === '--') { positionals.push(...more.slice(i + 1)); break; }
    if (token === '--pressure') { args.pressure ??= true; continue; }
    if (token === '--capabilities' || token === '--needs') {
      const key = token.slice(2);
      const prior = args[key];
      args[key] = [...(Array.isArray(prior) ? prior : []), more[i + 1]];
      i++;
      continue;
    }
    if ((LIST_VALUE_FLAGS as readonly string[]).includes(token)) {
      const key = token.slice(2);
      args[key] ??= more[i + 1];
      i++;
      continue;
    }
    positionals.push(token);
  }
  if (positionals.length !== 1) return {};
  return { runs: positionals[0], args };
}

/**
 * The `--frame <cli>` slice on the record reads (`show`, `plan`,
 * `failover`): one flag, either `--frame <cli>` or `--frame=<cli>`, its
 * value a known bus CLI. `save` is a write and `list` projects no authored
 * text, so neither reaches this walk — `save`'s dash check and `list`'s
 * `rejectUnknownOptions` refuse the flag on their own. A repeat, a missing
 * value or a value that is not a bus CLI is a usage error decided before
 * any store read, the same rule every other `--frame` read applies.
 */
function splitFrameArg(more: string[]): { rest: string[]; frame?: string; error?: string } {
  const rest: string[] = [];
  let frame: string | undefined;
  for (let i = 0; i < more.length; i++) {
    const token = more[i]!;
    if (token === '--frame' || token.startsWith('--frame=')) {
      const value = token === '--frame' ? more[i + 1] : token.slice('--frame='.length);
      if (frame !== undefined || value === undefined || value === '' || value.startsWith('-')) {
        return { rest, error: 'frame takes one bus CLI.' };
      }
      if (token === '--frame') i++;
      frame = value;
      continue;
    }
    rest.push(token);
  }
  return { rest, ...(frame === undefined ? {} : { frame }) };
}

export async function cmdSessionHandoff(args: string[]): Promise<number> {
  if (args.includes('--help') || args.includes('-h') || args[0] === 'help') { console.log(USAGE); return 0; }
  const rest = args.filter(arg => arg !== '--json');
  const [verb, ...more] = rest;
  const refuse = (error?: string) => {
    process.stderr.write(`${error === undefined ? '' : `${error}\n`}${USAGE}\n`);
    return 2;
  };
  if (args.length - rest.length > 1) return refuse();
  const json = args.length !== rest.length;
  if (verb === 'list') {
    const parsed = parseListArgs(more);
    if (parsed.error !== undefined) return refuse(parsed.error);
    if (parsed.runs === undefined) return refuse();
    const filter = parseSessionHandoffListArgs(parsed.args ?? {});
    if (!filter.ok) return refuse(filter.error);
    try {
      console.log(JSON.stringify(listSessionHandoffs(parsed.runs, filter.filter)));
      return 0;
    } catch { process.stderr.write('Session handoff refused; check request, journal, capabilities and repository state.\n'); return 2; }
  }
  const slice: { rest: string[]; frame?: string; error?: string } =
    verb === 'show' || verb === 'plan' || verb === 'failover' ? splitFrameArg(more) : { rest: more };
  if (slice.error !== undefined) return refuse(slice.error);
  const frame = slice.frame !== undefined ? getBusCliAdapter(slice.frame) : undefined;
  if (slice.frame !== undefined && frame === undefined) return refuse();
  const positional = slice.rest;
  if (positional.some(arg => arg.startsWith('-')) ||
    !((verb === 'save' && positional.length === 3) || (['plan', 'failover'].includes(verb) && positional.length === 1) ||
      (verb === 'show' && positional.length === 2))) {
    return refuse();
  }
  try {
    let result: unknown;
    if (verb === 'show') result = readSessionHandoff(positional[0], positional[1]);
    else {
      // Read at most one bounded request; no raw input or parser errors enter diagnostics.
      const { open } = await import('node:fs/promises');
      const file = await open(positional[0], constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      let raw: Buffer;
      try {
        if (!(await file.stat()).isFile()) throw new Error('Invalid request');
        raw = Buffer.alloc(HANDOFF_RECORD_BYTES + 1);
        const read = await file.read(raw, 0, raw.length, 0);
        if (read.bytesRead > HANDOFF_RECORD_BYTES) throw new Error('Oversized request');
        raw = raw.subarray(0, read.bytesRead);
      } finally { await file.close(); }
      const request: unknown = JSON.parse(raw.toString('utf8'));
      if (verb === 'failover') {
        const parsed = failoverSchema.parse(request);
        result = await planSessionFailover(parsed.options, parsed.candidates);
      } else result = verb === 'save'
          ? await checkpointSession({ ...saveSchema.parse(request), runs: positional[1], worktree: positional[2] })
          : await planSessionResume(planSchema.parse(request));
    }
    if (frame !== undefined) {
      const framed = frameSessionHandoff(frame.cli, JSON.stringify(result, null, 2).split('\n'));
      console.log(json ? JSON.stringify({ ...(result as Record<string, unknown>), framed }, null, 2) : framed);
    } else {
      console.log(JSON.stringify(result));
    }
    return 0;
  } catch { process.stderr.write('Session handoff refused; check request, journal, capabilities and repository state.\n'); return 2; }
}
