/**
 * MCP adapter for the unified agent-bus reply write — the `phm fleet
 * bus-reply`, `phm fleet bus-reply-stdin` and `phm fleet work-result`
 * verbs had no MCP surface, so an MCP-connected agent could claim work
 * (`ashlr_agent_bus_claim`), read every thread (`ashlr_agent_bus_thread`,
 * `ashlr_agent_bus_inbox`, `ashlr_agent_bus_work`) and send v2 notes
 * (`ashlr_agent_bus_send`) but had to shell out to `phm` to answer a bus
 * request or post the evidence receipt that moves a work item — breaking
 * the request→reply→evidence half of the coordination loop for an agent
 * that only speaks MCP.
 *
 * The adapter is deliberately thin: it validates the wire arguments,
 * builds the same reply body the CLI builds — a caller `body` object for
 * `fleet bus-reply`/`bus-reply-stdin`, or the one evidence form
 * `workResultBody` accepts for `fleet work-result` — and delegates to the
 * same `postBusReply` core with default options, so the bus store, reply
 * dedupe on `replyId`, request lookup, TTL check and `inReplyTo`
 * citation all resolve server-side exactly as `phm` resolves them
 * (`$ASHLR_HOME/fleet`). No caller root, path, cwd or runs dir is
 * accepted — the argument allowlist refuses them outright.
 *
 * This is the transport-layer reply, not a v2 send: `postBusReply`
 * derives the reply's `from`/`to` from the request envelope itself — the
 * reply is addressed from the request's own recipient label back to its
 * sender — so no identity registry resolution or send-gate decision the
 * `ashlr_agent_bus_send` ops apply happens here, exactly as the CLI
 * verbs behave. Routing labels are data, never authenticated identity:
 * posting a reply does not mark work completed, release a claim or
 * prove the responder is who the routing label names. A reply is
 * evidence, never authority.
 *
 * Nothing here weakens a gate: `safety: 'append'` on the tool def makes
 * the native pipeline refuse under KILL before the handler runs. Every
 * result keeps its honest outcome: `posted`/`duplicate` are clean, every
 * refused or failed outcome (`request-not-found`, `invalid-input`,
 * `transport-refused`) carries an `error` field so MCP clients see the
 * failure, and like every native result it still passes the shared
 * secret scrub.
 */
import { postBusReply, type ReplyDependencies, type ReplyResult } from '../fleet/bus-reply-post.js';
import { workResultBody } from '../comms/work-result-body.js';
import type { BusInboxOptions } from '../fleet/bus-inbox.js';

/** The exact argument keys `ashlr_agent_bus_reply` accepts — `requestId`/`replyId` plus one body source. */
const REPLY_KEYS = ['requestId', 'replyId', 'body', 'pr', 'head', 'tests', 'artifact', 'blocked'] as const;
/** The evidence fields `fleet work-result` takes — mutually exclusive with `body` and with each other beyond one form. */
const EVIDENCE_KEYS = ['pr', 'head', 'tests', 'artifact', 'blocked'] as const;

function invalid(message: string): never {
  throw new Error(message);
}

function optString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') invalid(`${key} must be a string.`);
  return value;
}

function reqString(args: Record<string, unknown>, key: string): string {
  const value = optString(args, key);
  if (value === undefined || value.length === 0) invalid(`${key} is required.`);
  return value;
}

/** Reply outcomes that are honest successes rather than call failures — a posted reply, or a stable-id retry deduplicated. */
const REPLY_OK = new Set(['posted', 'duplicate']);

/**
 * Wrap the reply receipt: `{schema, requestId, replyId, ...result}` keeps
 * every honest field the `postBusReply` core reports (outcome, transport,
 * correlation), and an outcome outside the posted/duplicate set carries
 * an `error` so MCP clients flag the refused or failed reply.
 */
function replyReceipt(requestId: string, replyId: string, result: ReplyResult): Record<string, unknown> {
  const receipt: Record<string, unknown> = {
    schema: 'agent-bus.reply.v1', requestId, replyId,
    outcome: result.outcome, transport: result.transport, correlation: result.correlation,
  };
  return REPLY_OK.has(result.outcome) ? receipt : { ...receipt, error: result.outcome };
}

/**
 * Execute one `ashlr_agent_bus_reply` call. Throws on malformed arguments
 * (the native pipeline reports them as call errors); reply-level refusals
 * come back as the honest result outcome with an `error`.
 *
 * `options`/`deps` exist for tests and programmatic callers — the MCP
 * handler always invokes this with defaults so every store root stays
 * server-owned.
 */
export async function handleAgentBusReplyTool(
  args: Record<string, unknown>,
  options: BusInboxOptions = {},
  deps: ReplyDependencies = {},
): Promise<unknown> {
  const extra = Object.keys(args).filter(key => !(REPLY_KEYS as readonly string[]).includes(key));
  if (extra.length > 0) invalid(`Unexpected argument(s): ${extra.sort().join(', ')}.`);

  const requestId = reqString(args, 'requestId');
  const replyId = reqString(args, 'replyId');

  const hasBody = args['body'] !== undefined;
  const evidencePresent = EVIDENCE_KEYS.filter(key => args[key] !== undefined);

  let body: unknown;
  if (hasBody) {
    // `fleet bus-reply`/`bus-reply-stdin` — one caller-supplied JSON object
    // body; the evidence fields belong to `fleet work-result` alone, so
    // mixing the two reply forms is a call error rather than a silent pick.
    if (evidencePresent.length > 0) {
      invalid(`body cannot be combined with the evidence field(s): ${evidencePresent.sort().join(', ')}.`);
    }
    const candidate = args['body'];
    if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
      invalid('body must be a JSON object.');
    }
    body = candidate;
  } else {
    // `fleet work-result` — exactly one evidence form through the shared
    // workResultBody validator, so a receipt the work board's evidence
    // reader would silently ignore is refused before posting.
    if (evidencePresent.length === 0) {
      invalid('one reply body is required: body, or exactly one evidence form via pr+head, tests, artifact or blocked.');
    }
    const pr = args['pr'];
    if (pr !== undefined && typeof pr !== 'number' && typeof pr !== 'string') {
      invalid('pr must be a number or numeric string.');
    }
    const built = workResultBody({
      pr: pr as number | string | undefined,
      head: optString(args, 'head'),
      tests: optString(args, 'tests'),
      artifact: optString(args, 'artifact'),
      blocked: optString(args, 'blocked'),
    });
    if (built === null) {
      invalid('the evidence fields must form exactly one result: verified {pr,head}, verified {tests}, verified {artifact} or blocked {dependency}.');
    }
    body = built;
  }

  const result = postBusReply(requestId, replyId, body, options, deps);
  return replyReceipt(requestId, replyId, result);
}
