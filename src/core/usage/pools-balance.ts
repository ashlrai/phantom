/**
 * Reader side of pools-balance.v1.
 *
 * The router contract is contrib/mac/POOLS-BALANCE.md on
 * https://github.com/ashlrai/phantom/pull/12542 (POOL-GATE-1). This module
 * only parses fixtures and builds the document. It does not open credentials,
 * homes, or the network.
 *
 * `source`, `confidence` and `reason` are extra keys. pool_balance.py ignores
 * unknown keys. The router gates on pool, remaining, reset_at,
 * hard_limit_confirmed, read_at and generated_at.
 */
import { parseCodexUsage } from '../fabric/readers/codex-usage.js';
import { parseClaudeUsage } from '../fabric/status-readings.js';

export const POOLS_BALANCE_SCHEMA = 'pools-balance.v1' as const;
export const POOLS_BALANCE_FILE = 'pools-balance.json' as const;
/** Created before the first pools-balance.json write. Core's interim writer exits within 5 minutes of seeing it. */
export const READER_OWNS_FILE = 'pools-balance.reader-owns' as const;
/** Router MAX_AGE_S. A reading older than this is stale. */
export const POOLS_BALANCE_MAX_AGE_S = 900;
export const POOLS_BALANCE_MAX_AGE_MS = POOLS_BALANCE_MAX_AGE_S * 1000;

export type PoolConfidence = 'verified' | 'stale' | 'user_stated' | 'not_measurable';

/**
 * Router lane names. Promo pool names differ from the lane they gate.
 * Non-promo `pool` equals the lane. Bindings match dispatchd
 * `configured_floors` and router.py (claude, codex-personal, devin, gemini,
 * zai, cursor, grok, claude-api, codex-api).
 */
export const ROUTER_LANES = {
  'anthropic-org-promo': 'claude-api',
  'openai-org-promo': 'codex-api',
  claude: 'claude',
  'codex-personal': 'codex-personal',
  devin: 'devin',
  gemini: 'gemini',
  zai: 'zai',
  cursor: 'cursor',
  grok: 'grok',
} as const;

export type BalancePool = keyof typeof ROUTER_LANES;

export const BALANCE_POOLS = [
  'anthropic-org-promo',
  'openai-org-promo',
  'claude',
  'codex-personal',
  'devin',
  'gemini',
  'zai',
  'cursor',
  'grok',
] as const satisfies readonly BalancePool[];

export const POOL_PAGES = {
  'anthropic-org-promo': 'https://console.anthropic.com/settings/billing',
  'openai-org-promo': 'https://platform.openai.com/settings/organization/billing/overview',
  claude: 'https://claude.ai/settings/usage',
  'codex-personal': 'https://chatgpt.com/codex/settings/usage',
  devin: 'https://app.devin.ai/settings/billing',
  gemini: 'https://one.google.com/ai',
  zai: 'https://z.ai/manage-apikey/subscription',
  cursor: 'https://cursor.com/dashboard?tab=usage',
  grok: 'https://grok.com/settings/usage',
} as const satisfies Record<BalancePool, string>;

export const OPENAI_SPEND_LIMIT_SOURCE = 'GET https://api.openai.com/v1/organization/spend_limit';
export const OPENAI_COSTS_SOURCE = 'GET https://api.openai.com/v1/organization/costs';
export const ANTHROPIC_COST_SOURCE = 'GET https://api.anthropic.com/v1/organizations/analytics/cost_report';
export const CLAUDE_SOURCE = 'claude-rate-limit-event';
export const CODEX_SOURCE = 'codex-app-server account/rateLimits/read';
export const DEVIN_SOURCE = 'GET https://api.devin.ai/v3/organizations/consumption/daily';
export const ZAI_SOURCE = 'queue/resources.json';
export const GROK_SOURCE = 'queue/ultra.reading.json';

/**
 * Owner-stated promo terms (Core, Dec 7 2026). They fill expires_at and the
 * grant amount. They never set hard_limit_confirmed.
 * OpenAI named a calendar day. The stop is the end of that day, US Eastern.
 */
export const OPENAI_PROMO_EXPIRES_AT = '2026-12-31T23:59:59-05:00';
export const ANTHROPIC_PROMO_EXPIRES_AT = '2026-12-23T19:00:00-05:00';
export const PROMO_GRANT_USD = 200;
export const ANTHROPIC_STATED_MONTHLY_LIMIT_USD = 500;
/** Spend must stay below the grant by this share before an attestation can confirm. */
export const PROMO_SPEND_MARGIN = 0.05;
export const ATTEST_FILE = 'pools-attest.json';
export const ATTEST_RELATIVE = `state/${ATTEST_FILE}`;

export type HardLimitBasis = 'provider_api' | 'attested_no_payment_method' | 'none';

export interface PoolAttestation {
  pool: string;
  basis: string;
  attested_by: string;
  attested_at: string;
  expires_at: string;
  valid_until: string;
  promo_usd: number;
}

export const PAYMENT_METHOD_SURFACES = {
  'openai-org-promo': 'https://platform.openai.com/settings/organization/billing/overview',
  'anthropic-org-promo': 'https://console.anthropic.com/settings/billing',
} as const;

export interface PoolBalanceRow {
  pool: string;
  remaining: number | null;
  unit: string;
  reset_at: string | null;
  hard_limit_confirmed: boolean;
  hard_limit_basis?: HardLimitBasis;
  /** Core's basis sentence, when an attestation was read. */
  basis?: string;
  attested_by?: string | null;
  attested_at?: string | null;
  valid_until?: string | null;
  /** When the router must stop the pool. Null when this pool has no known end. ISO-8601 with a numeric offset when set. */
  expires_at: string | null;
  read_at: string;
  hard_limit?: number;
  lane?: string;
  kind?: 'promo';
  source: string;
  confidence: PoolConfidence;
  reason?: string;
}

export interface PoolsBalanceDocument {
  schema: typeof POOLS_BALANCE_SCHEMA;
  generated_at: string;
  pools: PoolBalanceRow[];
}

export function credentialMissingReason(name: string): string {
  return `credential ${name} not configured`;
}

/** ISO-8601 UTC instant. The router accepts this form and epoch seconds. */
export function isoInstant(ms: number): string | null {
  if (!Number.isFinite(ms)) return null;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function futureInstant(ms: number, nowMs: number): string | null {
  if (!Number.isFinite(ms) || ms <= nowMs) return null;
  return isoInstant(ms);
}

/**
 * True only from this read's provider response: either that response says no
 * payment method is on file, or it returns an enforced hard spend limit at or
 * below the balance it also returned. Cached and owner-stated figures never confirm.
 */
export function hardLimitConfirmed(input: {
  remaining: number | null;
  hardLimit: number | null;
  stopsUsage: boolean;
  fromThisRead: boolean;
  noPaymentMethod?: boolean;
  userStated: boolean;
  cached?: boolean;
}): boolean {
  if (!input.fromThisRead || input.userStated || input.cached === true) return false;
  if (input.noPaymentMethod === true) return true;
  if (!input.stopsUsage) return false;
  if (input.remaining === null || input.hardLimit === null) return false;
  if (!Number.isFinite(input.remaining) || !Number.isFinite(input.hardLimit)) return false;
  if (input.remaining < 0 || input.hardLimit < 0) return false;
  return input.hardLimit <= input.remaining;
}

export function notMeasured(input: {
  pool: BalancePool;
  nowMs: number;
  source: string;
  reason: string;
  unit: string;
  promo?: boolean;
}): PoolBalanceRow {
  const readAt = isoInstant(input.nowMs) ?? new Date(0).toISOString();
  const row: PoolBalanceRow = {
    pool: input.pool,
    remaining: null,
    unit: input.unit,
    reset_at: null,
    hard_limit_confirmed: false,
    expires_at: null,
    read_at: readAt,
    source: input.source,
    confidence: 'not_measurable',
    reason: input.reason,
  };
  if (input.promo) {
    row.kind = 'promo';
    row.lane = ROUTER_LANES[input.pool];
    return withPromoTerms(row);
  }
  return row;
}

function percentLeft(usedPercent: number): number {
  return Math.round((100 - usedPercent) * 10) / 10;
}

function omitReason(row: PoolBalanceRow): PoolBalanceRow {
  const copy: PoolBalanceRow = { ...row };
  delete copy.reason;
  return copy;
}

/** Lane and a configured expiry. Remaining and confirmation come from this read. */
function withPromoTerms(row: PoolBalanceRow): PoolBalanceRow {
  if (row.pool !== 'openai-org-promo' && row.pool !== 'anthropic-org-promo') return row;
  const expiresAt = row.pool === 'openai-org-promo' ? OPENAI_PROMO_EXPIRES_AT : ANTHROPIC_PROMO_EXPIRES_AT;
  return { ...row, expires_at: row.expires_at ?? expiresAt, kind: 'promo', lane: ROUTER_LANES[row.pool], hard_limit_basis: row.hard_limit_basis ?? 'none' };
}

const ISO_STAMP = /(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))/;

function offsetStamp(value: string): string | null {
  if (!ISO_STAMP.test(value) && !/^\d{4}-\d{2}-\d{2}T/.test(value)) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  if (/[+-]\d{2}:\d{2}$/.test(value)) return value;
  return isoOffset(ms);
}

export function spendCeiling(promoUsd: number): number {
  return promoUsd * (1 - PROMO_SPEND_MARGIN);
}

function oneAttestation(row: unknown, poolName?: string): PoolAttestation | null {
  if (!isRecord(row)) return null;
  const pool = typeof row['pool'] === 'string' ? row['pool'] : poolName;
  const basis = row['basis'];
  const by = row['attested_by'];
  const expires = row['expires_at'];
  if (typeof pool !== 'string' || pool.length === 0 || pool.length > 64) return null;
  if (row['hard_limit_confirmed'] !== true) return null;
  if (typeof basis !== 'string' || basis.length === 0 || basis.length > 240 || /[\r\n]/.test(basis)) return null;
  if (typeof by !== 'string' || !/^[A-Za-z0-9_.:-]{1,64}$/.test(by)) return null;
  if (typeof expires !== 'string') return null;
  const expiresAt = offsetStamp(expires);
  if (expiresAt === null) return null;
  const untilRaw = typeof row['valid_until'] === 'string' ? row['valid_until'] : expires;
  const validUntil = offsetStamp(untilRaw);
  if (validUntil === null) return null;
  const stamped = typeof row['attested_at'] === 'string' ? offsetStamp(row['attested_at']) : offsetStamp(basis.match(ISO_STAMP)?.[1] ?? '');
  if (stamped === null) return null;
  const promo = row['promo_usd'];
  const promoUsd = promo === undefined ? PROMO_GRANT_USD : typeof promo === 'number' && Number.isFinite(promo) && promo > 0 ? promo : null;
  if (promoUsd === null) return null;
  return { pool, basis, attested_by: by, attested_at: stamped, expires_at: expiresAt, valid_until: validUntil, promo_usd: promoUsd };
}

/** Core's `state/pools-attest.json`. A bad file or row is dropped, which fails closed. */
export function parsePoolsAttest(payload: unknown): Map<string, PoolAttestation> {
  const out = new Map<string, PoolAttestation>();
  let rows: unknown[] | null = null;
  if (Array.isArray(payload)) rows = payload;
  else if (isRecord(payload) && Array.isArray(payload['pools'])) rows = payload['pools'];
  else if (isRecord(payload)) {
    rows = Object.entries(payload).filter(([, value]) => isRecord(value)).map(([key, value]) => ({ ...(value as Record<string, unknown>), pool: key }));
  }
  if (!rows) return out;
  for (const row of rows) {
    const parsed = oneAttestation(row);
    if (parsed) out.set(parsed.pool, parsed);
  }
  return out;
}

/**
 * Attestation confirms only with a fresh successful cost read whose spend is
 * below the grant minus the margin, and only before valid_until and expires_at.
 * A provider_api confirmation from this same read wins.
 */
export function applyAttestedPromo(row: PoolBalanceRow, input: {
  attestation: PoolAttestation | null;
  spendUsd: number | null;
  apiOk: boolean;
  nowMs: number;
  providerConfirmed: boolean;
}): PoolBalanceRow {
  const att = input.attestation;
  const next: PoolBalanceRow = { ...row, hard_limit_basis: 'none' };
  if (att) {
    next.basis = att.basis;
    next.attested_by = att.attested_by;
    next.attested_at = att.attested_at;
    next.valid_until = att.valid_until;
    next.expires_at = att.expires_at;
  }
  if (input.providerConfirmed) {
    next.hard_limit_confirmed = true;
    next.hard_limit_basis = 'provider_api';
    next.confidence = 'verified';
    delete next.reason;
    return next;
  }
  next.hard_limit_confirmed = false;
  if (!att || !input.apiOk || input.spendUsd === null || !Number.isFinite(input.spendUsd) || input.spendUsd < 0) {
    next.remaining = null;
    return next;
  }
  next.remaining = Math.round((att.promo_usd - input.spendUsd) * 100) / 100;
  const expiresMs = Date.parse(att.expires_at);
  const untilMs = Date.parse(att.valid_until);
  const open = Number.isFinite(expiresMs) && Number.isFinite(untilMs) && input.nowMs < expiresMs && input.nowMs < untilMs;
  const noCard = /no payment method/i.test(att.basis);
  const under = input.spendUsd < spendCeiling(att.promo_usd);
  if (open && noCard && under) {
    next.hard_limit_confirmed = true;
    next.hard_limit_basis = 'attested_no_payment_method';
    next.confidence = 'verified';
    delete next.reason;
    return next;
  }
  const why = !open ? 'attestation is expired'
    : !noCard ? 'attestation does not say that no payment method is on file'
      : 'measured spend is not below the promo minus the 5 percent margin';
  next.confidence = 'not_measurable';
  next.reason = next.reason ? `${next.reason} ${why}` : why;
  return next;
}

function withConfidence(row: PoolBalanceRow, observedMs: number, nowMs: number): PoolBalanceRow {
  if (row.confidence !== 'verified') return row;
  if (!Number.isFinite(observedMs) || observedMs > nowMs) {
    return { ...row, confidence: 'not_measurable', reason: 'reading timestamp is in the future', remaining: null, hard_limit_confirmed: false };
  }
  if (nowMs - observedMs >= POOLS_BALANCE_MAX_AGE_MS) {
    return { ...row, confidence: 'stale', reason: 'reading older than 900 seconds' };
  }
  return omitReason(row);
}

/** OpenAI spend limit. `threshold_amount` is integer cents. */
export function parseOpenAiSpendLimit(payload: unknown): { usd: number; stopsUsage: boolean } | null {
  if (!isRecord(payload) || payload['object'] !== 'organization.spend_limit') return null;
  const amount = payload['threshold_amount'];
  if (typeof amount !== 'number' || !Number.isInteger(amount) || amount < 0 || amount > 1_000_000_000_000) return null;
  if (payload['currency'] !== 'USD') return null;
  const enforcement = payload['enforcement'];
  if (!isRecord(enforcement)) return null;
  if (enforcement['status'] !== 'enforcing' && enforcement['status'] !== 'inactive') return null;
  return { usd: amount / 100, stopsUsage: enforcement['status'] === 'enforcing' };
}

/** Organization costs. `amount.value` is USD spent, never remaining promo credit. */
export function parseOpenAiCosts(payload: unknown): { spendUsd: number } | null {
  if (!isRecord(payload) || payload['object'] !== 'page' || payload['has_more'] === true || !Array.isArray(payload['data'])) return null;
  let spend = 0;
  for (const bucket of payload['data']) {
    if (!isRecord(bucket) || bucket['object'] !== 'bucket' || !Array.isArray(bucket['results'])) return null;
    for (const result of bucket['results']) {
      if (!isRecord(result) || result['object'] !== 'organization.costs.result') return null;
      const amount = result['amount'];
      if (!isRecord(amount) || amount['currency'] !== 'usd') return null;
      const value = amount['value'];
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
      spend += value;
    }
  }
  return Number.isFinite(spend) ? { spendUsd: spend } : null;
}

/**
 * Promo row. `remainingUsd` is set only from a provider balance field.
 * The Costs API does not supply one, so the live reader passes null.
 */
export function openAiOrgRow(input: {
  spendLimit: unknown;
  costs: unknown;
  nowMs: number;
  remainingUsd?: number | null;
  userStated?: boolean;
  attestation?: PoolAttestation | null;
  apiFailed?: boolean;
}): PoolBalanceRow {
  const limit = parseOpenAiSpendLimit(input.spendLimit);
  const spent = input.apiFailed ? null : parseOpenAiCosts(input.costs);
  const page = POOL_PAGES['openai-org-promo'];
  const remaining = typeof input.remainingUsd === 'number' && Number.isFinite(input.remainingUsd) ? input.remainingUsd : null;
  const userStated = input.userStated === true;
  const providerConfirmed = hardLimitConfirmed({
    remaining, hardLimit: limit?.usd ?? null, stopsUsage: limit?.stopsUsage === true,
    fromThisRead: !userStated && limit !== null && remaining !== null, userStated,
  });
  const base = !limit && !spent && remaining === null
    ? notMeasured({
      pool: 'openai-org-promo', nowMs: input.nowMs, unit: 'USD', promo: true,
      source: OPENAI_COSTS_SOURCE,
      reason: `OpenAI organization costs response was not usable. Read ${page}`,
    })
    : (() => {
      const row: PoolBalanceRow = {
        pool: 'openai-org-promo',
        remaining,
        unit: 'USD',
        reset_at: null,
        hard_limit_confirmed: providerConfirmed,
        expires_at: OPENAI_PROMO_EXPIRES_AT,
        read_at: isoInstant(input.nowMs) ?? new Date(0).toISOString(),
        lane: 'codex-api',
        kind: 'promo',
        source: OPENAI_COSTS_SOURCE,
        confidence: providerConfirmed ? 'verified' : 'not_measurable',
        reason: providerConfirmed ? undefined : `OpenAI organization costs do not by themselves confirm a promo hard limit. Read ${page}`,
      };
      if (limit) row.hard_limit = limit.usd;
      if (userStated) row.reason = 'user-stated balance does not confirm a hard spend limit';
      return row.reason === undefined ? omitReason(row) : row;
    })();
  return applyAttestedPromo(withPromoTerms(base), {
    attestation: input.attestation ?? null,
    spendUsd: spent?.spendUsd ?? null,
    apiOk: spent !== null,
    nowMs: input.nowMs,
    providerConfirmed,
  });
}

/** Anthropic cost report. `amount` is spend in fractional cents, not remaining credit. */
export function parseAnthropicCostReport(payload: unknown): { spendUsd: number } | null {
  if (!isRecord(payload) || payload['has_more'] === true || !Array.isArray(payload['data'])) return null;
  let cents = 0;
  for (const bucket of payload['data']) {
    if (!isRecord(bucket) || !Array.isArray(bucket['results'])) return null;
    for (const result of bucket['results']) {
      if (!isRecord(result) || result['currency'] !== 'USD' || typeof result['amount'] !== 'string') return null;
      if (!/^\d+(\.\d+)?$/.test(result['amount'])) return null;
      const value = Number(result['amount']);
      if (!Number.isFinite(value) || value < 0) return null;
      cents += value;
    }
  }
  return Number.isFinite(cents) ? { spendUsd: cents / 100 } : null;
}

export function anthropicOrgRow(payload: unknown, nowMs: number, attestation: PoolAttestation | null = null, apiFailed = false): PoolBalanceRow {
  const page = POOL_PAGES['anthropic-org-promo'];
  const spent = apiFailed ? null : parseAnthropicCostReport(payload);
  const base = notMeasured({
    pool: 'anthropic-org-promo', nowMs, unit: 'USD', promo: true, source: ANTHROPIC_COST_SOURCE,
    reason: spent
      ? `Anthropic analytics cost report does not include a payment method. Read ${page}`
      : `Anthropic analytics cost report was not usable. Read ${page}`,
  });
  return applyAttestedPromo(withPromoTerms(base), {
    attestation, spendUsd: spent?.spendUsd ?? null, apiOk: spent !== null, nowMs, providerConfirmed: false,
  });
}

function windowUnit(kind: string | undefined): string {
  if (kind === 'seven_day' || kind === 'weekly') return 'percent_of_weekly_window';
  if (kind === 'five_hour') return 'percent_of_five_hour_window';
  return 'percent';
}

export function parseClaudeBalance(event: unknown, nowMs: number): PoolBalanceRow | null {
  const parsed = parseClaudeUsage(event, nowMs);
  if (parsed.pctUsed === null || !isRecord(event)) return null;
  const resetMs = parsed.resetAt === null ? NaN : Date.parse(parsed.resetAt);
  const captured = typeof event['capturedAt'] === 'string' ? Date.parse(event['capturedAt']) : nowMs;
  const observed = Number.isFinite(captured) ? captured : nowMs;
  const kind = typeof event['rateLimitType'] === 'string' ? event['rateLimitType'] : undefined;
  const row = withConfidence({
    pool: 'claude',
    remaining: percentLeft(parsed.pctUsed),
    unit: windowUnit(kind),
    reset_at: futureInstant(resetMs, nowMs),
    hard_limit_confirmed: false,
    expires_at: null,
    read_at: isoInstant(observed) ?? new Date(0).toISOString(),
    source: CLAUDE_SOURCE,
    confidence: 'verified',
  }, observed, nowMs);
  return row;
}

function codexUnit(payload: unknown, usedPercent: number): string {
  if (!isRecord(payload)) return 'percent';
  const map = isRecord(payload['rateLimitsByLimitId']) ? payload['rateLimitsByLimitId']['codex'] : undefined;
  const bucket = isRecord(map) ? map : payload['rateLimits'];
  if (!isRecord(bucket)) return 'percent';
  for (const key of ['primary', 'secondary'] as const) {
    const window = bucket[key];
    if (!isRecord(window) || window['usedPercent'] !== usedPercent) continue;
    const minutes = window['windowDurationMins'];
    if (minutes === 10_080) return 'percent_of_weekly_window';
    if (minutes === 300) return 'percent_of_five_hour_window';
  }
  return 'percent';
}

export function parseCodexBalance(payload: unknown, nowMs: number): PoolBalanceRow | null {
  const parsed = parseCodexUsage(payload, nowMs);
  if (parsed.pctUsed === null) return null;
  const resetMs = parsed.resetAt === null ? NaN : Date.parse(parsed.resetAt);
  return withConfidence({
    pool: 'codex-personal',
    remaining: percentLeft(parsed.pctUsed),
    unit: codexUnit(payload, parsed.pctUsed),
    reset_at: futureInstant(resetMs, nowMs),
    hard_limit_confirmed: false,
    expires_at: null,
    read_at: isoInstant(nowMs) ?? new Date(0).toISOString(),
    source: CODEX_SOURCE,
    confidence: 'verified',
  }, nowMs, nowMs);
}

const DEVIN_UNKNOWN = new Set([
  'missing-key', 'missing-organization', 'rate-limited', 'unauthorized', 'forbidden',
  'api-unavailable', 'malformed-body', 'pagination-limit', 'unknown-cycle', 'unknown-limit',
  'api-unreachable', 'custody-unavailable', 'reader-unavailable', 'inconsistent-percentage',
  'future-fetched-at', 'expired-cycle',
]);

export function parseDevinBalance(result: unknown, nowMs: number): PoolBalanceRow {
  if (!isRecord(result)) {
    return notMeasured({ pool: 'devin', nowMs, unit: 'ACU', source: DEVIN_SOURCE, reason: 'devin usage response was not usable' });
  }
  if (result['status'] === 'unknown') {
    const reason = result['reason'];
    if (reason === 'missing-key') {
      return notMeasured({ pool: 'devin', nowMs, unit: 'ACU', source: DEVIN_SOURCE, reason: credentialMissingReason('DEVIN_API_KEY') });
    }
    if (reason === 'missing-organization') {
      return notMeasured({ pool: 'devin', nowMs, unit: 'ACU', source: DEVIN_SOURCE, reason: credentialMissingReason('DEVIN_ORG_ID') });
    }
    const label = typeof reason === 'string' && DEVIN_UNKNOWN.has(reason) ? reason : 'malformed-body';
    return notMeasured({ pool: 'devin', nowMs, unit: 'ACU', source: DEVIN_SOURCE, reason: `devin usage ${label}. Read ${POOL_PAGES.devin}` });
  }
  const used = result['acuUsed'];
  const limit = result['acuLimit'];
  const resetAt = result['resetAt'];
  const fetchedAt = result['fetchedAt'];
  if (result['pool'] !== 'devin' || typeof used !== 'number' || typeof limit !== 'number'
    || !Number.isFinite(used) || !Number.isFinite(limit) || used < 0 || limit < 0
    || typeof resetAt !== 'string' || typeof fetchedAt !== 'string') {
    return notMeasured({ pool: 'devin', nowMs, unit: 'ACU', source: DEVIN_SOURCE, reason: 'devin usage response was not usable' });
  }
  const fetchedMs = Date.parse(fetchedAt);
  const resetMs = Date.parse(resetAt);
  if (!Number.isFinite(fetchedMs) || !Number.isFinite(resetMs)) {
    return notMeasured({ pool: 'devin', nowMs, unit: 'ACU', source: DEVIN_SOURCE, reason: 'devin usage response was not usable' });
  }
  return withConfidence({
    pool: 'devin',
    remaining: Math.max(0, limit - used),
    unit: 'ACU',
    reset_at: futureInstant(resetMs, nowMs),
    hard_limit_confirmed: false,
    expires_at: null,
    hard_limit: limit,
    read_at: isoInstant(fetchedMs) ?? new Date(0).toISOString(),
    source: DEVIN_SOURCE,
    confidence: 'verified',
  }, fetchedMs, nowMs);
}

/** Strict CLI-shaped percent object. The live gemini and cursor paths do not spawn a CLI. */
export function parseSubscriptionPercent(
  pool: 'gemini' | 'cursor',
  payload: unknown,
  nowMs: number,
  source: string,
): PoolBalanceRow | null {
  if (!isRecord(payload)) return null;
  const used = payload['usedPercent'];
  const resetAt = payload['resetAt'];
  if (typeof used !== 'number' || !Number.isFinite(used) || used < 0 || used > 100) return null;
  if (typeof resetAt !== 'string') return null;
  const resetMs = Date.parse(resetAt);
  if (!Number.isFinite(resetMs) || resetMs <= nowMs) return null;
  const observed = typeof payload['observedAt'] === 'string' ? Date.parse(payload['observedAt']) : nowMs;
  const observedMs = Number.isFinite(observed) ? observed : nowMs;
  return withConfidence({
    pool,
    remaining: percentLeft(used),
    unit: 'percent',
    reset_at: isoInstant(resetMs),
    hard_limit_confirmed: false,
    expires_at: null,
    read_at: isoInstant(observedMs) ?? new Date(0).toISOString(),
    source,
    confidence: 'verified',
  }, observedMs, nowMs);
}

/** Local dispatcher `zai` row. Not an official balance, so the hard limit stays unconfirmed. */
export function parseZaiResources(payload: unknown, observedMs: number | null, nowMs: number): PoolBalanceRow | null {
  if (!isRecord(payload) || observedMs === null || !Number.isFinite(observedMs)) return null;
  const rows = isRecord(payload['lanes']) ? payload['lanes'] : payload;
  const row = rows['zai'];
  if (!isRecord(row) || typeof row['used_frac'] !== 'number' || !Number.isFinite(row['used_frac']) || row['used_frac'] < 0) return null;
  const used = Math.min(row['used_frac'], 1) * 100;
  const resetRaw = row['reset_at'];
  const resetMs = typeof resetRaw === 'number' ? (resetRaw > 1e12 ? resetRaw : resetRaw * 1000) : typeof resetRaw === 'string' ? Date.parse(resetRaw) : NaN;
  const readAt = isoInstant(observedMs);
  if (readAt === null) return null;
  return {
    pool: 'zai',
    remaining: percentLeft(used),
    unit: 'percent',
    reset_at: futureInstant(resetMs, nowMs),
    hard_limit_confirmed: false,
    expires_at: null,
    read_at: readAt,
    source: ZAI_SOURCE,
    confidence: nowMs - observedMs >= POOLS_BALANCE_MAX_AGE_MS ? 'stale' : 'not_measurable',
    reason: `queue/resources.json zai row is a local dispatcher publication, not an official z.ai balance. Read ${POOL_PAGES.zai}`,
  };
}

/** Epoch seconds, or epoch milliseconds when the value is already past year 2004 in ms. */
function epochMs(value: number): number {
  return value > 1e12 ? value : value * 1000;
}

/** ISO-8601 with a numeric UTC offset. `Z` is rewritten to `+00:00`. */
export function isoOffset(ms: number): string | null {
  const instant = isoInstant(ms);
  return instant === null ? null : instant.replace(/Z$/, '+00:00');
}

/**
 * Grok Bot subscription check at queue/ultra.reading.json.
 * cursor and grok share this one pool. Shape: { pct, ts, reset_at, src }, epochs in seconds.
 */
export function parseUltraReading(payload: unknown, nowMs: number): { cursor: PoolBalanceRow; grok: PoolBalanceRow } | null {
  if (!isRecord(payload)) return null;
  const pct = payload['pct'];
  const ts = payload['ts'];
  const reset = payload['reset_at'];
  const src = payload['src'];
  if (typeof pct !== 'number' || !Number.isFinite(pct) || pct < 0 || pct > 100) return null;
  if (typeof ts !== 'number' || !Number.isFinite(ts) || typeof reset !== 'number' || !Number.isFinite(reset)) return null;
  if (typeof src !== 'string' || !/^[A-Za-z0-9_.:-]{1,64}$/.test(src)) return null;
  const observedMs = epochMs(ts);
  const resetMs = epochMs(reset);
  const readAt = isoOffset(observedMs);
  const resetAt = isoOffset(resetMs);
  if (readAt === null || resetAt === null) return null;
  const stale = !Number.isFinite(observedMs) || observedMs > nowMs || nowMs - observedMs >= POOLS_BALANCE_MAX_AGE_MS;
  const shared = {
    remaining: percentLeft(pct),
    unit: 'pct',
    reset_at: resetAt,
    hard_limit_confirmed: false as const,
    expires_at: null,
    read_at: readAt,
    source: `${GROK_SOURCE}:${src}`,
    confidence: stale ? 'stale' as const : 'verified' as const,
    ...(stale ? { reason: 'ultra reading older than 900 seconds' } : {}),
  };
  return {
    cursor: { pool: 'cursor', ...shared },
    grok: { pool: 'grok', ...shared },
  };
}

export function poolsBalanceDocument(pools: readonly PoolBalanceRow[], nowMs: number): PoolsBalanceDocument {
  const byPool = new Map(pools.map(pool => [pool.pool, pool]));
  const generated = isoInstant(nowMs);
  if (generated === null) throw new Error('pools balance clock is not finite');
  return {
    schema: POOLS_BALANCE_SCHEMA,
    generated_at: generated,
    pools: BALANCE_POOLS.map(pool => {
      const row = byPool.get(pool);
      if (!row) throw new Error(`missing pool ${pool}`);
      return row;
    }),
  };
}
