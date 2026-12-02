/**
 * Display-only projection of explicit observations from an already signed-in
 * provider surface. These receipts never become resource-live sensor rows.
 */
import { join } from 'node:path';
import { z } from 'zod';
import { readStableRegularFile } from '../../util/stable-file-read.js';
import { isCanonicalIsoTimestamp } from '../resource-usage-types.js';
import { resourceLiveStateDir } from './store.js';
import { RESOURCE_LIVE_STALE_MS } from './types.js';

const MAX_BYTES = 16 * 1024;
const providerSchema = z.enum(['openai-api', 'claude-api', 'devin', 'antigravity']);
type BalanceProvider = z.infer<typeof providerSchema>;
const scopeHash = z.string().length(64).regex(/^[a-f0-9]{64}$/);
const instant = z.string().refine(isCanonicalIsoTimestamp);
const calendarDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(day => isCanonicalIsoTimestamp(`${day}T00:00:00.000Z`));
// The displayed date has no time zone. Stop counting it at the earliest
// possible start of that day (UTC+14), never report this as the actual expiry.
const EARLIEST_DAY_START_OFFSET_MS = 14 * 60 * 60_000;
const micros = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const bps = z.number().int().min(0).max(10_000);
const usd = z.object({ remaining_usd_micros: micros }).strict();
const extraUsage = z.object({ remaining_usd_micros: z.number().int()
  .min(Number.MIN_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER) }).strict();
const promotion = z.union([
  usd.extend({ expires_at: instant }).strict(),
  usd.extend({ expires_on: calendarDate }).strict(),
]);
const quota = z.object({ remaining_bps: bps, reset_at: instant.optional() }).strict();
const receiptBase = z.object({ scope_sha256: scopeHash, observed_at: instant });
const apiReceipt = receiptBase.extend({
  scope: z.literal('api-organization'),
  promotional: promotion.optional(),
  purchased: usd.optional(),
}).strict();
const receiptSchema = z.discriminatedUnion('provider', [
  apiReceipt.extend({
    provider: z.literal('openai-api'), origin: z.literal('https://platform.openai.com'),
    section: z.literal('credit-grants'),
  }).strict(),
  apiReceipt.extend({
    provider: z.literal('claude-api'), origin: z.literal('https://platform.claude.com'),
    section: z.literal('promotional-credits'),
  }).strict(),
  receiptBase.extend({
    provider: z.literal('devin'), origin: z.literal('https://app.devin.ai'),
    scope: z.literal('personal-account'), section: z.literal('usage-limits'),
    included_daily: quota.optional(), included_weekly: quota.optional(), on_demand: extraUsage.optional(),
  }).strict(),
  receiptBase.extend({
    provider: z.literal('antigravity'), origin: z.literal('https://antigravity.google'),
    scope: z.literal('personal-account'), plan: z.literal('google-ai-ultra'), section: z.literal('usage-limits'),
    included_5h: quota.optional(), included_weekly: quota.optional(),
  }).strict(),
]);

// An array lets us refuse ambiguous duplicate receipts rather than silently
// select one. Unrelated entries never supply another provider's balance.
const fileSchema = z.object({
  schema: z.literal('resource-provider-balances.v1'),
  receipts: z.array(z.unknown()).max(12),
}).strict();

export interface ProviderBalanceScope { provider: BalanceProvider; scope_sha256: string }

export function parseProviderBalanceScope(arg: string): ProviderBalanceScope | null {
  const [id, digest, extra] = arg.split('=');
  const provider = providerSchema.safeParse(id);
  const scope = scopeHash.safeParse(digest);
  return provider.success && scope.success && extra === undefined
    ? { provider: provider.data, scope_sha256: scope.data } : null;
}

type BalanceKind = 'promotional' | 'purchased' | 'included_daily' | 'included_5h' | 'included_weekly' | 'on_demand';
type BalanceReason = 'missing' | 'invalid' | 'duplicate' | 'scope-mismatch' | 'future'
  | 'not-observed' | 'stale-observation' | 'window-ended' | 'expiry-date-boundary';
interface BalanceBucket {
  kind: BalanceKind;
  unit: 'usd-micros' | 'basis-points';
  state: 'current' | 'stale' | 'unknown';
  remaining: number | null;
  ends_at: string | null;
  ends_on: string | null;
  reason: BalanceReason | null;
}
export interface ProviderBalanceView {
  provider: BalanceProvider;
  source: 'operator-supplied-readback' | null;
  observed_at: string | null;
  balances: BalanceBucket[];
}

function providerBuckets(provider: BalanceProvider): BalanceKind[] {
  if (provider === 'antigravity') return ['included_5h', 'included_weekly'];
  return provider === 'devin'
    ? ['included_daily', 'included_weekly', 'on_demand'] : ['promotional', 'purchased'];
}

type Deadline = { ends_at: string; ends_on?: never } | { ends_at?: never; ends_on: string };

function bucket(kind: BalanceKind, reason: BalanceReason | null, remaining: number | null = null, deadline?: Deadline): BalanceBucket {
  const stale = reason === 'stale-observation' || reason === 'window-ended' || reason === 'expiry-date-boundary';
  return {
    kind, unit: kind === 'included_daily' || kind === 'included_5h' || kind === 'included_weekly' ? 'basis-points' : 'usd-micros',
    state: reason === null ? 'current' : stale ? 'stale' : 'unknown',
    remaining: reason === null ? remaining : null,
    ends_at: deadline?.ends_at ?? null, ends_on: deadline?.ends_on ?? null, reason,
  };
}

function exactDeadline(instant: string | undefined): Deadline | undefined {
  return instant === undefined ? undefined : { ends_at: instant };
}

function grantDeadline(grant: z.infer<typeof promotion> | undefined): Deadline | undefined {
  if (!grant) return undefined;
  return 'expires_at' in grant ? { ends_at: grant.expires_at } : { ends_on: grant.expires_on };
}

export function projectProviderBalances(raw: unknown, scopes: readonly ProviderBalanceScope[], nowMs: number): ProviderBalanceView[] {
  const file = fileSchema.safeParse(raw);
  return scopes.map(({ provider, scope_sha256 }) => {
    const kinds = providerBuckets(provider);
    const unknown = (reason: BalanceReason): ProviderBalanceView => ({
      provider, source: null, observed_at: null, balances: kinds.map(kind => bucket(kind, reason)),
    });
    if (raw === null) return unknown('missing');
    if (!file.success) return unknown('invalid');
    const candidates = file.data.receipts.filter(row =>
      typeof row === 'object' && row !== null && 'provider' in row && row.provider === provider);
    if (candidates.length > 1) return unknown('duplicate');
    if (candidates.length === 0) return unknown('missing');
    const parsed = receiptSchema.safeParse(candidates[0]);
    if (!parsed.success) return unknown('invalid');
    const receipt = parsed.data;
    if (receipt.scope_sha256 !== scope_sha256) return unknown('scope-mismatch');
    const observed = Date.parse(receipt.observed_at);
    if (!Number.isFinite(nowMs) || observed > nowMs) return unknown('future');
    const toBucket = (kind: BalanceKind, remaining: number | undefined, deadline?: Deadline): BalanceBucket => {
      if (remaining === undefined) return bucket(kind, 'not-observed');
      if (deadline?.ends_at) {
        const endsAt = Date.parse(deadline.ends_at);
        if (endsAt <= observed) return bucket(kind, 'invalid');
        if (endsAt <= nowMs) return bucket(kind, 'window-ended', null, deadline);
      }
      if (deadline?.ends_on
        && Date.parse(`${deadline.ends_on}T00:00:00.000Z`) - EARLIEST_DAY_START_OFFSET_MS <= nowMs) {
        return bucket(kind, 'expiry-date-boundary', null, deadline);
      }
      if (nowMs - observed >= RESOURCE_LIVE_STALE_MS) return bucket(kind, 'stale-observation', null, deadline);
      return bucket(kind, null, remaining, deadline);
    };
    const balances = receipt.provider === 'antigravity' ? [
      toBucket('included_5h', receipt.included_5h?.remaining_bps, exactDeadline(receipt.included_5h?.reset_at)),
      toBucket('included_weekly', receipt.included_weekly?.remaining_bps, exactDeadline(receipt.included_weekly?.reset_at)),
    ] : receipt.provider === 'devin' ? [
      toBucket('included_daily', receipt.included_daily?.remaining_bps, exactDeadline(receipt.included_daily?.reset_at)),
      toBucket('included_weekly', receipt.included_weekly?.remaining_bps, exactDeadline(receipt.included_weekly?.reset_at)),
      toBucket('on_demand', receipt.on_demand?.remaining_usd_micros),
    ] : [
      toBucket('promotional', receipt.promotional?.remaining_usd_micros, grantDeadline(receipt.promotional)),
      toBucket('purchased', receipt.purchased?.remaining_usd_micros),
    ];
    return { provider, source: 'operator-supplied-readback', observed_at: receipt.observed_at, balances };
  });
}

export function readProviderBalances(runsDir: string, scopes: readonly ProviderBalanceScope[], nowMs: number): ProviderBalanceView[] {
  const path = join(resourceLiveStateDir(runsDir), 'resource-provider-balances.json');
  const result = readStableRegularFile(path, { anchorPath: runsDir, maxFileBytes: MAX_BYTES, remainingBytes: MAX_BYTES });
  let raw: unknown = null;
  if (result.ok) {
    try { raw = (JSON.parse(result.text) as unknown) ?? undefined; } catch { raw = undefined; }
  }
  return projectProviderBalances(raw, scopes, nowMs);
}
