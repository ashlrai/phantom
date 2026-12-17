export type PoolKind = 'subscription-cli' | 'api-key' | 'promo-credit' | 'sdk' | 'mcp'
  | 'local-runtime' | 'agent-channel' | 'plugin';
export type ReaderKind = 'api' | 'cli' | 'app-local' | 'session' | 'own-call' | 'ingest' | 'operator';
export type PoolState = 'live' | 'stale' | 'capped' | 'needs_signin' | 'needs_secret' | 'unknown' | 'local';
export type PoolUnit = 'percent' | 'usd' | 'acu' | 'tokens' | 'requests' | 'models';

/** A secret by NAME only. Values never enter connector code, readings, logs or the UI. */
export interface SecretRef { name: string; backend?: SecretBackendId }
export type SecretBackendId = 'keychain' | 'phantom-secrets' | '1password' | 'env' | 'grok-vault';

export interface PoolCapabilities {
  models: string[];            // e.g. ['claude-opus-5-5']; [] = unknown
  contextTokens: number | null;
  tools: Array<'gh' | 'network' | 'browser' | 'shell' | 'mcp'>;
  strengths: Array<'plan' | 'code' | 'review' | 'docs' | 'bulk' | 'long-context'>;
  unattended: boolean;         // can run a job without a person present
}

export interface PoolLimits {
  windows: Array<{ id: string; unit: PoolUnit; limit: number | null; resetRule: string }>; // 'weekly:fri18:00America/New_York', 'monthly:utc', 'expires:2026-12-23T19:00-05:00', 'rolling:5h'
  hardCapUsd: number | null;   // provider-side hard limit, if any
  spendFree: 'proven' | 'unproven'; // proven = no card on file or auto-reload off and capped
}

export interface PoolCostModel {
  basis: 'included' | 'metered-included' | 'metered' | 'free';
  usdPerMTokIn?: number; usdPerMTokOut?: number;
  /** Value of leaving it unused at reset: included/expiring allowances are use-it-or-lose-it. */
  expiresUnused: boolean;
}

export interface PoolReading {
  poolId: string; windowId: string;
  used: number | null; limit: number | null; unit: PoolUnit;
  resetAt: string | null; observedAt: string;
  reader: ReaderKind; node: string;          // which node produced it
  confidence: 'verified' | 'estimated';
  reason?: string; needs?: string;           // fixed text, never provider error bodies
}

export interface UsageReader {
  kind: ReaderKind;
  /** Lower is cheaper. Defaults: api 1, cli 2, app-local 3, session 4, own-call 2, ingest 5, operator 9. */
  cost?: number;
  secrets?: SecretRef[];
  /** Logins this reader needs on the node that runs it (see §5). */
  requiresLogin?: string;                    // e.g. 'devin.ai', 'console.anthropic.com'
  minIntervalS: number;
  read(ctx: ReaderContext): Promise<PoolReading[] | { state: PoolState; needs: string }>;
}

export interface DispatchAdapter {
  lane: string | null;                       // dispatchd lane, null when not fleet-dispatchable
  mode: 'cli' | 'api' | 'mcp' | 'message' | 'none';
  launch?(job: PoolJob, ctx: DispatchContext): Promise<PoolJobHandle>;
}

export interface PoolConnector {
  id: string;                                // 'claude-max', 'openai-org', 'custom:my-vllm'
  label: string; kind: PoolKind; provider: string;
  auth: SecretRef[];                         // names only
  capabilities: PoolCapabilities;
  limits: PoolLimits;
  cost: PoolCostModel;
  readers: UsageReader[];                    // any order; the registry ranks them
  health?(ctx: ReaderContext): Promise<{ ok: boolean; reason?: string }>;
  dispatch: DispatchAdapter;
  /** Pools that draw on this pool's allowance (Claude Duet -> claude-max). */
  drawsOn?: string;
}

// ---------------------------------------------------------------------------
// Supporting types. The block above is verbatim from
// docs/architecture/pool-connectors.md §3; these name the shapes it refers to.
// ---------------------------------------------------------------------------

/** A handle to an injected secret. It never carries the value. */
export interface SecretHandle { name: string; into: 'env' | 'header'; target: string }

/**
 * Secret access for readers. Values flow only into a child env or a request
 * header built inside the broker; nothing here returns a secret string.
 * Until the broker lands (RQ-PHX-POOLCONN-SECRETS) the default refuses all.
 */
export interface ReaderSecrets {
  has(ref: SecretRef): Promise<boolean>;
  inject(ref: SecretRef, into: 'env' | 'header', target: string): Promise<SecretHandle | null>;
}

/** Visible-text access to a signed-in page on the node that holds the login. */
export interface SessionDriver {
  visibleText(url: string): Promise<{ status: 'ok' | 'needs-signin' | 'error'; text?: string }>;
}

export interface ReaderContext {
  /** The pass clock in ms. Every reader in one pass sees the same instant. */
  now(): number;
  /** Node the reader runs on. 'local' until remote nodes join (SESSIONS row). */
  node: string;
  /** HTTP client; the registry applies the reader deadline around the whole read. */
  fetch: typeof fetch;
  secrets: ReaderSecrets;
  /** Present only when this node holds a usage-browser session. */
  session?: SessionDriver;
}

export interface PoolJob { id: string; prompt: string; repo?: string; model?: string }
export interface DispatchContext { node: string; now(): number }
export interface PoolJobHandle { id: string; poolId: string; node: string; startedAt: string }
