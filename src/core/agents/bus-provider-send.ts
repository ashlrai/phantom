/**
 * `agents bus send`: the provider send bridges reachable through the one
 * gated bus surface. `src/core/agents/bridges/` holds the codex, devin,
 * grok and claude send implementations behind `sendProviderBridge` —
 * registered with the channel claim store and covered by tests, but until
 * now no production caller could reach them, so this module is the
 * dispatch. It validates the request shape, loads the host send policy
 * (`readLocalSendPolicy`, the same `~/.ashlr` agent-network/comms read
 * every outbound path consults when a caller does not supply one) and
 * hands the request to the bridge, whose own `outboundGate` applies the
 * kill switch, communications pause, secret scrub, team-identity allowlist
 * and Mason-confirmation checks before any executor runs — so a `sent`
 * verdict here is the same verdict `channels test` probes and channel
 * deliveries pass through, never a weaker path.
 *
 * `--to` is the policy recipient: the allowlisted team identity the send
 * is accountable to, matched against `team.identities` exactly like every
 * other `channel:'bus'` outbound gate. The provider flags name the
 * concrete delivery coordinate — a codex thread id, a tracked Devin task
 * id, or a Devin REST org+session pair — and are caller-asserted
 * operational detail the allowlist does not bind: an authorized sender
 * chooses which session of an allowlisted identity receives the text,
 * the same trust `codex queue` run by hand already grants, now behind the
 * shared gate instead of around it. Codex requires `--thread`; Devin
 * takes `--task` (the tracked `ashlr devin message` path) or `--org` +
 * `--session` (the sessions messages API through the stored connection);
 * grok and claude have no official send surface and refuse — the stub
 * verdict is reported, never hidden. Mixing a provider's coordinate flags
 * with another provider's, or passing coordinates to a provider that
 * cannot use them, is `invalid` before any store or network read.
 *
 * The Devin REST client defaults to the stored connection
 * (`connectedClient`, the same keychain-and-org read `ashlr devin
 * message` and the tracked path run): an unconnected Devin answers the
 * bridge's own `failed closed` refusal rather than a fabricated send.
 * Every verdict passes through untouched — `sent`, `drafted` (approval
 * not confirmed) and `refused` each keep their own reason — and this
 * function never retries, journals or writes: it reports what the gate
 * and executor decided.
 */
import type { DeliverResult, TeamIdentity } from './channel-policy.js';
import { readLocalSendPolicy } from './send-gate.js';
import { sendProviderBridge, type BridgeDeps } from './bridges/dispatch.js';
import { CODEX_MESSAGE_MAX, type CommandExec } from './bridges/codex.js';
import type { DevinMessageClient, DevinTrackedSend } from './bridges/devin.js';
import { connectedClient } from '../devin/service.js';

/** The providers `agents bus send` accepts — the same set `sendProviderBridge` dispatches. */
export const BUS_SEND_PROVIDERS = ['codex', 'devin', 'grok', 'claude'] as const;
export type BusSendProvider = (typeof BUS_SEND_PROVIDERS)[number];

/** Same printable-label bound every bus routing label keeps. */
const SEND_LABEL = /^[\x21-\x7e]{1,256}$/;

export interface BusProviderSendInput {
  /** One of `BUS_SEND_PROVIDERS`. */
  provider: string;
  /** The allowlisted team identity the send is accountable to — the `recipientId` the send policy checks. */
  to: string;
  /** Message text; bounded by the widest bridge limit, re-checked per provider. */
  text: string;
  /** Codex thread id — required for `codex`, refused for every other provider. */
  thread?: string;
  /** Devin tracked task id — the `ashlr devin message` path; exclusive with `org`/`session`. */
  task?: string;
  /** Devin REST organization id — requires `session`, exclusive with `task`. */
  org?: string;
  /** Devin REST session id — requires `org`, exclusive with `task`. */
  session?: string;
}

export type BusProviderSendResult = DeliverResult | { status: 'invalid'; reason: string };

export interface BusProviderSendDeps {
  exec?: CommandExec;
  client?: DevinMessageClient;
  sendTracked?: DevinTrackedSend;
  /** The host send policy; defaults to `readLocalSendPolicy` — tests inject a fixed verdict. */
  policy?: () => { teamIdentities: TeamIdentity[]; confirmedByMason: boolean };
}

const invalid = (reason: string): BusProviderSendResult => ({ status: 'invalid', reason });

/**
 * The default Devin REST client: resolves the stored connection at send
 * time — never at validation — so an unconnected host fails inside the
 * bridge's own try/catch as `Devin send failed closed.` The org id the
 * caller names is the delivery target; the stored connection's key is
 * what authenticates it, and the API refuses an org the key cannot reach.
 */
function defaultDevinBridgeClient(): DevinMessageClient {
  return {
    sendMessage: async (orgId, sessionId, message) => {
      const connected = await connectedClient();
      if ('error' in connected) throw new Error(connected.error);
      await connected.client.sendMessage(orgId, sessionId, message);
    },
  };
}

/**
 * Validate the request shape and run one gated provider send. Argument
 * problems are `invalid` before any policy read or executor; gate and
 * executor verdicts pass through as `sent`, `drafted` or `refused` with
 * the bridge's own reason. The policy read happens once per call and only
 * after the shape is proven — an invalid request never touches
 * `~/.ashlr`, the keychain or a provider.
 */
export async function sendBusProviderMessage(
  input: BusProviderSendInput,
  deps: BusProviderSendDeps = {},
): Promise<BusProviderSendResult> {
  if (typeof input.provider !== 'string' ||
      !(BUS_SEND_PROVIDERS as readonly string[]).includes(input.provider)) {
    return invalid(`Provider must be one of ${BUS_SEND_PROVIDERS.join(', ')}.`);
  }
  const provider = input.provider as BusSendProvider;
  if (typeof input.to !== 'string' || !SEND_LABEL.test(input.to)) {
    return invalid('Recipient must be a printable team-identity label of at most 256 characters.');
  }
  if (typeof input.text !== 'string' || input.text.trim() === '' ||
      input.text.length > CODEX_MESSAGE_MAX || input.text.includes('\0')) {
    return invalid(`Text must be 1-${CODEX_MESSAGE_MAX} characters without NUL.`);
  }
  const coords = { thread: input.thread, task: input.task, org: input.org, session: input.session };
  for (const [name, value] of Object.entries(coords)) {
    if (value !== undefined && (typeof value !== 'string' || !SEND_LABEL.test(value))) {
      return invalid(`${name} must be a printable label of at most 256 characters.`);
    }
  }
  const has = (value: string | undefined): boolean => value !== undefined;
  if (provider === 'codex') {
    if (!has(input.thread)) return invalid('Codex send requires --thread <thread id>.');
    if (has(input.task) || has(input.org) || has(input.session)) {
      return invalid('Codex send takes only --thread; --task, --org and --session do not apply.');
    }
  } else if (provider === 'devin') {
    if (has(input.thread)) return invalid('Devin send takes --task or --org with --session; --thread does not apply.');
    if (has(input.task) && (has(input.org) || has(input.session))) {
      return invalid('Devin send takes --task or --org with --session, not both.');
    }
    if (has(input.org) !== has(input.session)) {
      return invalid('Devin REST send requires both --org and --session.');
    }
    if (!has(input.task) && !has(input.org)) {
      return invalid('Devin send requires --task <task id> or --org <org id> with --session <session id>.');
    }
  } else if (has(input.thread) || has(input.task) || has(input.org) || has(input.session)) {
    return invalid(`${provider} has no send surface; provider coordinates do not apply.`);
  }

  const policy = (deps.policy ?? readLocalSendPolicy)();
  const bridgeDeps: BridgeDeps = {
    ...(deps.exec === undefined ? {} : { exec: deps.exec }),
    client: deps.client ?? defaultDevinBridgeClient(),
    ...(deps.sendTracked === undefined ? {} : { sendTracked: deps.sendTracked }),
  };
  return sendProviderBridge({
    provider,
    recipientId: input.to,
    text: input.text,
    ...(input.thread === undefined ? {} : { threadId: input.thread }),
    ...(input.task === undefined ? {} : { taskId: input.task }),
    ...(input.org === undefined ? {} : { orgId: input.org }),
    ...(input.session === undefined ? {} : { sessionId: input.session }),
    teamIdentities: policy.teamIdentities,
    confirmedByMason: policy.confirmedByMason,
  }, bridgeDeps);
}
