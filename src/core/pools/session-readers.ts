import { USAGE_SITES, needsSignin, parseVisibleWindows } from '../usage/live/sites.js';
import type { PoolReading, ReaderContext, SessionDriver, UsageReader } from './types.js';

export interface SessionSpec {
  kind: 'session';
  url: string;
  pattern: 'percent-used' | 'acu-pair' | 'usd-total';
  /** Stable window id for the visible summary. */
  windowId?: string;
}

const LEGACY_POOL_IDS: Readonly<Record<(typeof USAGE_SITES)[number]['id'], string>> = {
  claude: 'claude-max', 'chatgpt-codex': 'codex', devin: 'devin', zai: 'glm-lite', gemini: 'gemini',
};

export const BUILTIN_SESSIONS: ReadonlyArray<{ id: string; label: string; spec: SessionSpec }> = [
  ...USAGE_SITES.map(site => ({
    id: LEGACY_POOL_IDS[site.id], label: site.label,
    spec: { kind: 'session' as const, url: site.url, pattern: site.unit === 'acu' ? 'acu-pair' as const : 'percent-used' as const },
  })),
  { id: 'anthropic-org', label: 'Claude Console costs',
    spec: { kind: 'session', url: 'https://platform.claude.com/cost', pattern: 'usd-total', windowId: 'displayed-cost' } },
  { id: 'openai-org', label: 'OpenAI API usage',
    spec: { kind: 'session', url: 'https://platform.openai.com/usage', pattern: 'usd-total', windowId: 'displayed-cost' } },
];

// Only use a labeled summary. The selected filters can change its scope, so a
// displayed total never implies a monthly reset, organization-wide scope or cap.
const USD_TOTAL = /(?:^|\n)\s*total (?:costs?|spend)\s*:?\s*\$([\d,]+(?:\.\d{1,2})?)(?=\s|$)/gi;
const WINDOW_LABELS: ReadonlyArray<[RegExp, string]> = [
  [/current session|\b5[ -]hours?\b/i, 'session'],
  [/weekly|\b7[ -]days?\b/i, 'weekly'],
  [/monthly|billing cycle/i, 'monthly'],
];

export function sessionReader(poolId: string, spec: SessionSpec): UsageReader {
  const site = new URL(spec.url).hostname;
  return { kind: 'session', requiresLogin: site, minIntervalS: 300, read: ctx => readSession(poolId, spec, ctx) };
}

async function readSession(poolId: string, spec: SessionSpec, ctx: ReaderContext): ReturnType<UsageReader['read']> {
  if (!ctx.session) return { state: 'needs_signin', needs: 'No eligible node has a verified session.' };
  const now = ctx.now();
  const result = await readVisibleUsage(ctx.session, spec, now);
  if (result.status !== 'ok') return result.status === 'needs-signin'
    ? { state: 'needs_signin', needs: 'Sign in to the dedicated usage browser.' }
    : { state: 'unknown', needs: 'Usage page could not be read.' };
  const windows = result.windows;
  if (!windows.length) return { state: 'unknown', needs: 'No unambiguous usage summary in the visible text.' };
  const unit = spec.pattern === 'usd-total' ? 'usd' : spec.pattern === 'acu-pair' ? 'acu' : 'percent';
  const seen = new Set<string>();
  return windows.map((window, index): PoolReading => {
    const labelId = WINDOW_LABELS.find(([pattern]) => pattern.test(window.label))?.[1];
    const baseId = spec.windowId ?? labelId ?? (windows.length === 1 ? 'usage' : `usage-${index + 1}`);
    let windowId = baseId;
    for (let suffix = 2; seen.has(windowId); suffix++) windowId = `${baseId}.${suffix}`;
    seen.add(windowId);
    return { poolId, windowId, unit, used: window.used, limit: window.limit,
      resetAt: window.resetAt, observedAt: new Date(now).toISOString(), reader: 'session',
      node: ctx.node, confidence: unit === 'usd' ? 'estimated' : 'verified' };
  });
}

export async function readVisibleUsage(driver: SessionDriver, spec: SessionSpec, now: number) {
  const page = await driver.visibleText(spec.url);
  if (page.status !== 'ok') return { status: page.status } as const;
  const text = page.text ?? '';
  if (text.length > 200_000) return { status: 'error' } as const;
  const windows = spec.pattern === 'usd-total'
    ? [...text.matchAll(USD_TOTAL)].map(hit => ({ label: 'total', used: Number(hit[1]!.replaceAll(',', '')), limit: null, resetAt: null }))
    : parseVisibleWindows(spec.pattern === 'acu-pair' ? 'acu' : 'percent', text, now);
  if (needsSignin({ hosts: [new URL(spec.url).hostname] }, spec.url, text, windows)) {
    return { status: 'needs-signin' } as const;
  }
  if (spec.pattern === 'usd-total' && windows.length !== 1) {
    return { status: 'ok', windows: [] } as const;
  }
  return { status: 'ok', windows: windows.filter(window => Number.isFinite(window.used)) } as const;
}
