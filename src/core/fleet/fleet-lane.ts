/**
 * Pure fleet-lane mapping.
 *
 * Kept separate from dispatch-router.ts: read-only dashboards only need the
 * engine → lane answer, not the dispatch planner's model/router graph.
 */
import { DEVIN_CLI_ENGINE_ID } from '../devin/cli-engine.js';
import { engineLocality, engineMeteredness } from '../policy/local-only.js';
import type { AshlrConfig } from '../types.js';
import { DEVIN_CLI_LANE, type FleetEngine } from './fleet-types.js';

/**
 * Which fleet lane an engine id dispatches through, or null when it is not a
 * fleet engine at all (per-token APIs, agents whose spend we cannot read).
 *
 * `local` requires BOTH on-device inference AND provably free spend: an agent
 * that runs locally but reaches a vendor with credentials this hub hands it
 * (ashlrcode) is not local capacity, and one whose backend we cannot see (aw)
 * is not either — policy/local-only.ts owns both judgements.
 */
export function fleetLaneOf(engine: string | null | undefined, cfg?: AshlrConfig): FleetEngine | null {
  if (typeof engine !== 'string' || engine.length === 0) return null;
  const id = engine.trim().toLowerCase();
  if (id === 'grok-cli') return 'grok-cli';
  // 3.15: the local Devin CLI is its own lane (never a Devin cloud session).
  if (id === DEVIN_CLI_ENGINE_ID) return DEVIN_CLI_LANE;
  if (id === 'claude') return 'claude-cli';
  if (id === 'codex') return 'codex';
  // The per-token xAI API ('grok') is never a lane: the SuperGrok seat runs
  // only through grok-cli (SPEC-310B §3, "stays out of allowedBackends").
  if (id === 'grok') return null;
  try {
    if (engineLocality(engine, cfg) === 'local' && engineMeteredness(engine, cfg) === 'free') return 'local';
  } catch {
    // An engine the policy module cannot classify is not local capacity.
  }
  return null;
}
