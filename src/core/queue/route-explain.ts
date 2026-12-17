import { constants } from 'node:fs';
import { planFallbackChain, readFallbackUsed } from '../router/fallback.js';
import { open, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultRunsDir } from '../fleet/landed-closes-read.js';
import { decidePairing, type PairingLane } from '../routing/pairing.js';
import { readTypedDecisions } from '../router/typed-decisions.js';
import { readLaneAutoDecisions } from '../router/lane-auto-decisions.js';
import { buildShadowPolicyReport, DEFAULT_SHADOW_POLICY } from '../router/shadow-policy.js';
import { buildShadowPolicyOverview } from '../router/shadow-policy-overview.js';
import { validResetCalendarPool } from '../routing/reset-pressure.js';
import { loadRouteSources } from '../routing/decision-candidates.js';
import { withRunwayYield } from './route-yield.js';
import { isNonNegativeFinite, isPlainRecord, parseEpochOrIsoMs } from './schema.js';
import { isNonEmptyString } from '../util/is-non-empty-string.js';
import { decideRoute } from '../routing/decision.js';
import { modelModeTierSchema, routeRequestSchema, routeModelSchema } from '../routing/decision-schema.js';

export async function postureEvidence(root: string) {
  const projection = (v: unknown) => v === null || isNonNegativeFinite(v);
  try {
    const fd = await open(join(root, 'metrics/work-market.jsonl'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let tail: string;
    try {
      const stat = await fd.stat();
      if (!stat.isFile()) return null;
      // Read one byte before the window: a '\n' proof byte means the window
      // opens on a line boundary and the first retained line is complete.
      const start = Math.max(0, stat.size - 256 * 1024 - 1);
      const bytes = Buffer.alloc(stat.size - start);
      const { bytesRead } = await fd.read(bytes, 0, bytes.length, start);
      tail = bytes.subarray(0, bytesRead).toString('utf8');
      if (start > 0) tail = tail.slice(tail.indexOf('\n') < 0 ? tail.length : tail.indexOf('\n') + 1);
    } finally { await fd.close(); }
    const rows: Record<string, unknown>[] = [];
    for (const line of tail.split('\n').reverse()) {
      try { const row: unknown = JSON.parse(line); if (isPlainRecord(row) && row.schema === 'work-market.v1') rows.push(row); } catch { /* Partial journal rows are not evidence. */ }
    }
    const row = rows.find(r => r.event === 'posture') ?? rows.find(r => r.event === 'route_decision');
    const input = row?.event === 'posture' ? row.lanes : row?.ranking_inputs;
    if (!isPlainRecord(input) || !Object.keys(input).length) return null;
    const lanes: Record<string, { posture: string; postureReason: string; projectedUnusedPct: number | null; hoursToReset: number | null;
      observedAt?: string; lane?: string; accountId?: string; model?: string; windowStart?: string; resetAt?: string;
      costClass?: string; costClassReason?: string; zeroCost?: boolean; freePreview?: boolean; previewExpiresAt?: string; allowance?: Record<string, number | null> }> = {};
    for (const [lane, value] of Object.entries(input)) {
      if (!isPlainRecord(value) || !['burn', 'balanced', 'preserve'].includes(String(value.posture)) ||
          typeof value.posture_reason !== 'string' || !value.posture_reason) return null;
      const source = row?.event === 'posture' ? value : isPlainRecord(value.spend_down) ? value.spend_down : {};
      const unused = source.projected_unused_pct ?? null, hours = source.hours_to_reset ?? null;
      if (!projection(unused) || !projection(hours)) return null;
      lanes[lane] = { posture: String(value.posture), postureReason: value.posture_reason,
        projectedUnusedPct: unused as number | null, hoursToReset: hours as number | null };
      const timestamp = parseEpochOrIsoMs(row?.ts);
      if (Number.isFinite(timestamp) && Math.abs(timestamp) <= 8.64e15) lanes[lane].observedAt = new Date(timestamp).toISOString();
      for (const [wire, key] of [['lane', 'lane'], ['account_id', 'accountId'], ['model', 'model'],
        ['window_start', 'windowStart'], ['reset_at', 'resetAt']] as const) {
        if (isNonEmptyString(value[wire])) lanes[lane][key] = value[wire];
      }
      if (typeof value.cost_class === 'string' && ['local', 'included', 'metered'].includes(value.cost_class)) lanes[lane].costClass = value.cost_class;
      if (typeof value.cost_class_reason === 'string') lanes[lane].costClassReason = value.cost_class_reason;
      if (typeof value.zero_cost === 'boolean') lanes[lane].zeroCost = value.zero_cost;
      if (typeof value.free_preview === 'boolean') lanes[lane].freePreview = value.free_preview;
      if (typeof value.preview_expires_at === 'string' && Number.isFinite(Date.parse(value.preview_expires_at))) lanes[lane].previewExpiresAt = value.preview_expires_at;
      if (isPlainRecord(value.allowance)) {
        const allowance = value.allowance;
        lanes[lane].allowance = Object.fromEntries(['used', 'limit', 'in_flight', 'reserve', 'session_cap', 'headroom']
          .map(key => {
            const amount = allowance[key];
            return [key, amount === null || (typeof amount === 'number' && Number.isFinite(amount)
              && (key === 'headroom' || amount >= 0)) ? amount : null];
          }));
      }
    }
    return { lanes };
  } catch { return null; }
}

/** Counts accepted pool changes, excluding initial assignment and held proposals. */
export async function explainRoutes(root = defaultRunsDir(), now = Date.now() / 1000, journalPath?: string) {
  // Quality receipts are independent of per-job route residency and its move count.
  let laneQuality: unknown[] | null = null;
  let pairing: ReturnType<typeof decidePairing> | null = null;
  let decision: Awaited<ReturnType<typeof decideRoute>> | null = null;
  const posture = await postureEvidence(root);
  const typed_decisions = await readTypedDecisions({ runsDir: root });
  // lane_auto is the resident fleet's own lane-auto receipt stream — the
  // route.lane-auto.v1 verdicts the runtime dispatch journal carries when a
  // lane's models.json entry resolves 'auto'. Its journal lives under the
  // ASHLR home, not this runs dir, so the path override is the only test seam.
  const lane_auto = await readLaneAutoDecisions(journalPath === undefined ? {} : { journalPath });
  // shadow_comparison is the class-failure-avoidance policy's report —
  // the comparison explain has always surfaced; other registered
  // policies' records would otherwise blend into its agreed/disagreed
  // tallies. `phm route shadow report --policy <name>` is the per-policy view.
  const shadowRead = await buildShadowPolicyReport({ runsDir: root, policy: DEFAULT_SHADOW_POLICY });
  const shadow_comparison = shadowRead.state === 'read' ? shadowRead : null;
  // shadow_policies is the cross-policy companion: the same journal and
  // outcome join folded once for EVERY registered policy's headline
  // tallies, so the other policies' accrued matched evidence is visible
  // here instead of only inside each `phm route shadow report --policy`
  // call. The overview deliberately carries no off-policy IPS/SNIPS —
  // that estimate stays the per-policy report's verdict.
  const shadowOverview = await buildShadowPolicyOverview({ runsDir: root });
  const shadow_policies = shadowOverview.state === 'read' ? shadowOverview : null;
  const sources = await withRunwayYield(root, await loadRouteSources(root), now * 1000);
  const request = routeRequestSchema.safeParse(sources.request);
  if (request.success) decision = await decideRoute(request.data, sources, { backends: [], nowMs: now * 1000 });
  const fallback_chain = request.success && decision && 'lane' in decision && decision.lane
    ? planFallbackChain(request.data, sources, decision.lane, now * 1000) : null;
  const fallback_used = request.success && request.data.job ? await readFallbackUsed(root, request.data.job) : null;
  try {
    const input = JSON.parse(await readFile(join(root, 'queue', 'pairing-lanes.json'), 'utf8'));
    if (!Array.isArray(input?.lanes) || !input.lanes.every((row: PairingLane) => row &&
      isNonEmptyString(row.lane) && ['frontier', 'cheap'].includes(row.laneClass) &&
      typeof row.available === 'boolean' && validResetCalendarPool(row.pool) &&
      (row.mode_tier == null || modelModeTierSchema.safeParse(row.mode_tier).success) &&
      (row.model == null || routeModelSchema.safeParse(row.model).success)) ||
      new Set(input.lanes.map((row: PairingLane) => row.lane)).size !== input.lanes.length) throw new Error('Invalid pairing lanes');
    pairing = decidePairing(input.lanes, now * 1000);
  } catch { /* Missing evidence stays unknown. */ }
  try {
    const controller = JSON.parse(await readFile(join(root, 'queue', 'fleet-controller.json'), 'utf8'));
    if (Array.isArray(controller?.quality_receipts)) laneQuality = controller.quality_receipts;
  } catch { /* Missing evidence stays unknown. */ }
  try {
    const state: Record<string, { pool: string; decided_at: number; moves: number[]; waste_reason?: string }> = JSON.parse(
      await readFile(join(root, 'queue', 'route-state.json'), 'utf8'),
    );
    const lines = Object.entries(state).map(([job, receipt]) => {
      if (typeof receipt.pool !== 'string' || !Number.isFinite(receipt.decided_at)
        || !Array.isArray(receipt.moves) || receipt.moves.some(t => !Number.isFinite(t))) {
        throw new Error('Invalid route receipt');
      }
      return { job, pool: receipt.pool, decidedAt: receipt.decided_at, wasteReason: typeof receipt.waste_reason === 'string' ? receipt.waste_reason : null,
        'route-moves-per-hour': receipt.moves.filter(t => t > now - 3600 && t <= now).length };
    });
    return { available: true, 'route-moves-per-hour': lines.reduce((sum, line) => sum + line['route-moves-per-hour'], 0), lines, laneQuality, pairing, decision, posture, typed_decisions, lane_auto, fallback_chain, fallback_used, shadow_comparison, shadow_policies };
  } catch {
    return { available: false, 'route-moves-per-hour': null, lines: [], laneQuality, pairing, decision, posture, typed_decisions, lane_auto, fallback_chain, fallback_used, shadow_comparison, shadow_policies };
  }
}
