/**
 * Per-node local model lanes for the unified pool (RQ-OMLX-DISTILL-1 on
 * RQ-MULTINODE-1). `~/.ashlr/local-lanes.json` opts a Mac in; the planner in
 * local-runtime/omlx/models.ts turns RAM plus live headroom into the caps the
 * node advertises at `phm node join` / `phm node worker` time. Swap and memory
 * pressure back the lane off: advertised caps always reflect the last probe.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import { ashlrHome, ashlrHomePath } from '../../cloud/store.js';
import { endpointPermitted } from '../../policy/local-only.js';
import { readMacHostHeadroom, type HostHeadroom } from '../../run/host-headroom.js';
import {
  isLocalModelCap, LANE_MAX_SLOTS, OMLX_MODEL_CATALOG, planOmlxLocalLanes,
  type OmlxLaneConfig, type OmlxLanePlan,
} from '../../local-runtime/omlx/models.js';

export function localLaneConfigPath(home = ashlrHome()): string {
  return join(home, 'local-lanes.json');
}

/** The starter file `phm node lanes --init` writes: enable the lane and let the
 * planner pick the model and slot count from this machine's RAM and headroom.
 * model/maxSlots stay absent — the catalog pick is the honest default, and a
 * hand-edited file always wins because init never overwrites. */
const LOCAL_LANE_INIT_JSON = `${JSON.stringify({ schemaVersion: 1, enabled: true })}\n`;

export interface LocalLaneInitResult {
  path: string;
  /** 'written' this call created the file; 'exists' it was already there (never
   * clobbered, valid or not); 'error' the write itself failed. */
  status: 'written' | 'exists' | 'error';
  error: string | null;
}

/** Create the starter local-lanes.json when absent. Idempotent: an existing
 * file — valid config or a malformed one the user is mid-edit on — is reported
 * and left untouched, so --init is safe to re-run. */
export function initLocalLaneConfig(deps: { configPath?: string } = {}): LocalLaneInitResult {
  const path = deps.configPath ?? localLaneConfigPath();
  if (existsSync(path)) return { path, status: 'exists', error: null };
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, LOCAL_LANE_INIT_JSON, { mode: 0o600 });
    renameSync(tmp, path);
    return { path, status: 'written', error: null };
  } catch (err) {
    return { path, status: 'error', error: err instanceof Error ? err.message : String(err) };
  }
}

const CONFIG_KEYS = new Set(['schemaVersion', 'enabled', 'model', 'maxSlots']);
const CONFIG_USAGE = '{"schemaVersion":1,"enabled":true,"model":"<catalog id>","maxSlots":1-4}';

export interface LocalLaneConfigResult { config: OmlxLaneConfig | null; error: string | null }

/** Strict parse; an unreadable or malformed file means "not configured", never guessed defaults. */
export function readLocalLaneConfig(path = localLaneConfigPath()): LocalLaneConfigResult {
  if (!existsSync(path)) return { config: null, error: null };
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(path, 'utf8')); } catch {
    return { config: null, error: 'local-lanes.json is not valid JSON' };
  }
  const c = raw as Record<string, unknown>;
  if (typeof c !== 'object' || c === null || Array.isArray(c)) {
    return { config: null, error: `local-lanes.json must be a JSON object: ${CONFIG_USAGE}` };
  }
  for (const key of Object.keys(c)) {
    if (!CONFIG_KEYS.has(key)) return { config: null, error: `local-lanes.json: unknown key '${key}'` };
  }
  if (c['schemaVersion'] !== 1 || typeof c['enabled'] !== 'boolean') {
    return { config: null, error: `local-lanes.json needs ${CONFIG_USAGE}` };
  }
  const model = c['model'];
  if (model !== undefined && (typeof model !== 'string' || !OMLX_MODEL_CATALOG.candidates.some(x => x.id === model))) {
    return { config: null, error: `local-lanes.json model must be a catalog id (${OMLX_MODEL_CATALOG.candidates.map(x => x.id).join(', ')})` };
  }
  const maxSlots = c['maxSlots'];
  if (maxSlots !== undefined && (typeof maxSlots !== 'number' || !Number.isSafeInteger(maxSlots) ||
      maxSlots < 1 || maxSlots > LANE_MAX_SLOTS)) {
    return { config: null, error: `local-lanes.json maxSlots must be an integer 1-${LANE_MAX_SLOTS}` };
  }
  return {
    config: {
      enabled: c['enabled'] as boolean,
      ...(model === undefined ? {} : { model: model as string }),
      ...(maxSlots === undefined ? {} : { maxSlots: maxSlots as number }),
    },
    error: null,
  };
}

export interface LocalLaneProbe {
  config: OmlxLaneConfig | null;
  configError: string | null;
  plan: OmlxLanePlan;
}
export interface LocalLaneProbeDeps {
  configPath?: string;
  headroom?: () => HostHeadroom | null;
  totalBytes?: () => number;
  platform?: string;
  /** Test seam for the endpoint check `phm node lanes` runs when the plan
   * advertises caps; defaults to a real loopback GET of the oMLX /v1/models. */
  endpoint?: OmlxEndpointDeps;
}

/** The node's lane plan as it stands right now: config, RAM class and live headroom. */
export function localLanePlan(deps: LocalLaneProbeDeps = {}): LocalLaneProbe {
  const { config, error } = readLocalLaneConfig(deps.configPath ?? localLaneConfigPath());
  const plan = planOmlxLocalLanes({
    totalBytes: (deps.totalBytes ?? totalmem)(),
    headroom: config?.enabled === true ? (deps.headroom ?? readMacHostHeadroom)() : null,
    config,
    // The disabled backoff names the file the probe reads: an $ASHLR_HOME
    // install gets its real path, not the default ~/.ashlr spelling.
    configPath: deps.configPath ?? ashlrHomePath('local-lanes.json'),
    platform: deps.platform,
  });
  return { config, configError: error, plan };
}

/** The whole probe for callers that also surface the config diagnostic; null
 * when the probe itself fails — the same never-throw contract
 * probeLocalModelCaps keeps for caps-only callers. */
export function probeLocalLanePlan(deps: LocalLaneProbeDeps = {}): LocalLaneProbe | null {
  try { return localLanePlan(deps); } catch { return null; }
}

/** Caps to merge into `phm node join --caps` / worker advertisement; [] unless advertised. */
export function probeLocalModelCaps(deps: LocalLaneProbeDeps = {}): string[] {
  return probeLocalLanePlan(deps)?.plan.caps ?? [];
}

/** The `phm node lanes --init` command that creates the starter
 * local-lanes.json, or null when --init cannot help: a present config —
 * enabled or not — is never overwritten, a malformed one needs the hand edit
 * its parse error names, and a non-Mac plan is unsupported either way. The
 * standalone join reply names this command so a machine with no sign-in lanes
 * still hears about the sign-in-free compute path. */
export function localLaneInitCommand(probe: Pick<LocalLaneProbe, 'config' | 'configError' | 'plan'>): string | null {
  return probe.plan.backoff === 'disabled' && probe.config === null && probe.configError === null
    ? 'phm node lanes --init' : null;
}

/** Suffix `phm node lanes` appends to a held reason: an absent local-lanes.json
 * is the one disabled case `--init` fixes outright (it never overwrites), so
 * name the command; a present-but-disabled or malformed file still needs the
 * hand edit the reason already spells out. */
export function localLaneInitHint(probe: Pick<LocalLaneProbe, 'config' | 'configError' | 'plan'>): string {
  const command = localLaneInitCommand(probe);
  return command === null ? '' : ` — or run: ${command}`;
}

/** What a join reply reports about this machine's local-model lanes once
 * local-lanes.json exists: 'advertised' the plan merged caps into the join —
 * the picked model and slot count named so the caps line never reads as an
 * unexplained `omlx` entry; 'held' the file enables lanes but the plan backs
 * off, carrying the plan's own operator-facing reason. Null when there is
 * nothing to say: no config on a supported machine is localLaneInit's hint
 * instead, an absent or disabled config on an unsupported one stays silent,
 * and a malformed file's configError already rides the reply as the
 * localLanes 'invalid' state (a parse failure leaves config null, so it can
 * never reach this report). */
export type LocalLaneJoinReport =
  | { state: 'advertised'; model: string | null; slots: number; caps: string[] }
  | { state: 'held'; reason: string };

export function localLaneJoinReport(probe: LocalLaneProbe | null): LocalLaneJoinReport | null {
  if (probe === null || probe.configError !== null) return null;
  if (probe.plan.caps.length > 0) {
    return { state: 'advertised', model: probe.plan.model?.id ?? null, slots: probe.plan.slots, caps: [...probe.plan.caps] };
  }
  // 'disabled' means the config does not enable lanes (absent or enabled:
  // false) — the planner never emits it for an enabled config, so a held
  // report always carries a real backoff reason, never the enable hint.
  if (probe.config?.enabled === true && probe.plan.backoff !== null && probe.plan.backoff !== 'disabled') {
    return { state: 'held', reason: probe.plan.backoffReason ?? probe.plan.backoff };
  }
  return null;
}

/** What `phm node contributor status` reports about this machine's
 *  local-model lanes — wider than LocalLaneJoinReport, which only needs the
 *  two states a join receipt can carry. Status answers "could this machine
 *  serve local models today" for every config and platform state, so the
 *  verdict adds the states a join stays silent on: 'available' (no config on
 *  a supported machine — the init command is the fix), 'disabled' (a present
 *  local-lanes.json with enabled:false), 'unsupported' (a platform oMLX
 *  cannot run on) and 'unknown' (the plan produced no verdict — e.g.
 *  unreadable RAM with no config to consult). 'invalid' is the parse
 *  diagnostic join reports too. 'advertised' may carry `endpoint`, the
 *  loopback check the CLI annotates after projection: plan-advertised caps
 *  are unbacked capacity until `omlx serve` answers, so the field never
 *  reads a configured lane as a serving one. */
export type LocalLaneStatusVerdict =
  | { state: 'advertised'; model: string | null; slots: number; caps: string[]; endpoint?: OmlxEndpointState }
  | { state: 'held'; reason: string }
  | { state: 'available'; init: string }
  | { state: 'disabled'; reason: string }
  | { state: 'invalid'; error: string; fix: string }
  | { state: 'unsupported'; reason: string }
  | { state: 'unknown'; reason: string | null };

/** Project a lane probe to status's verdict: the join report's
 *  'advertised'/'held' pass through unchanged, then the states join omits —
 *  init-fixable absence, a disabled file, an unsupported platform, an
 *  unparseable one and the residual the plan cannot verdict. Null only when
 *  the probe itself failed: unknown stays unknown, never a guessed state. */
export function localLaneStatusVerdict(probe: LocalLaneProbe | null): LocalLaneStatusVerdict | null {
  if (probe === null) return null;
  if (probe.configError !== null) {
    return { state: 'invalid', error: probe.configError, fix: 'Run: phm node lanes' };
  }
  const report = localLaneJoinReport(probe);
  if (report !== null) return report;
  if (probe.plan.backoff === 'unsupported-platform') {
    return { state: 'unsupported', reason: probe.plan.backoffReason ?? 'oMLX lanes run on Apple Silicon macOS only' };
  }
  const init = localLaneInitCommand(probe);
  if (init !== null) return { state: 'available', init };
  if (probe.config !== null) {
    // Only an enabled:false config reaches here — an enabled one with no
    // caps is 'held' via the join report, and the planner never emits
    // 'disabled' for it. The disabled backoff's reason already names the
    // file and the enable JSON; any other backoff (unreadable RAM) leaves
    // the file fact as the verdict's reason.
    return { state: 'disabled', reason: probe.plan.backoff === 'disabled'
      ? probe.plan.backoffReason ?? 'local-lanes.json sets "enabled": false'
      : 'local-lanes.json sets "enabled": false' };
  }
  return { state: 'unknown', reason: probe.plan.backoffReason ?? probe.plan.backoff };
}

/** The local-model caps a cap list carries, sorted — the slice of an
 * advertised profile the lane plan owns. Whether a cap reached the record
 * through the join-time lane merge or an explicit --caps is not recorded;
 * the plan is the authority for all of them either way. */
export function localLaneCaps(caps: readonly string[] | undefined): string[] {
  return (caps ?? []).filter(isLocalModelCap).sort();
}

/** How a node record's advertised local caps stand against the plan's.
 * 'current' the sets agree — nothing to say; 'differs' the plan produces
 * caps the record lacks or a different set — a re-join refreshes them;
 * 'stale' the record still advertises local caps while a stable plan state
 * produces none — a re-join drops them; 'transient' the plan is held by a
 * passing condition (memory pressure, unreadable telemetry) so the record
 * keeping its caps is the designed behavior, not staleness; 'none' neither
 * side carries local caps. */
export type LocalLaneNodeState = 'current' | 'differs' | 'stale' | 'transient' | 'none';
export function localLaneNodeState(advertised: readonly string[], plan: { caps: readonly string[]; backoff: OmlxLanePlan['backoff'] }): LocalLaneNodeState {
  const have = [...advertised].sort();
  const planned = [...plan.caps].sort();
  if (planned.length === 0) {
    if (have.length === 0) return 'none';
    return plan.backoff === 'memory-pressure' || plan.backoff === 'telemetry-unavailable' ? 'transient' : 'stale';
  }
  return have.length === planned.length && have.every((cap, i) => cap === planned[i]) ? 'current' : 'differs';
}

/** The oMLX server's OpenAI-compatible catalog endpoint — the same origin and
 * path family the node runner's omlx-chat pack posts completions to
 * (drive/nodes/runner.ts OMLX_URL) and the commissioning doc verifies with
 * curl. Loopback only; nothing leaves the machine. */
export const OMLX_ENDPOINT_URL = 'http://127.0.0.1:8000/v1/models';

/** What the endpoint check could prove about the advertised omlx caps:
 * 'up' an OpenAI models list answered, 'down' the connection was refused —
 * nothing is listening — and 'unknown' everything else (a timeout, a reset,
 * a non-2xx or non-list answer), which never reads as either verdict. */
export type OmlxEndpointState = 'up' | 'down' | 'unknown';
export interface OmlxEndpointDeps {
  fetch?: typeof fetch;
  timeoutMs?: number;
  url?: string;
}

/** Read-only GET of the oMLX /v1/models catalog. The plan itself stays
 * deterministic (RAM, headroom, config — never ambient host state); this
 * probe is the operator-facing honesty check `phm node lanes` runs only when
 * the plan would advertise caps, so a local-lanes.json written before the
 * server runs — `--init` included — cannot read as verified capacity. */
export async function probeOmlxEndpoint(deps: OmlxEndpointDeps = {}): Promise<OmlxEndpointState> {
  const url = deps.url ?? OMLX_ENDPOINT_URL;
  if (!endpointPermitted(url).permitted) return 'unknown';
  let res: Response;
  try {
    res = await (deps.fetch ?? fetch)(url, {
      method: 'GET', redirect: 'error', credentials: 'omit',
      signal: AbortSignal.timeout(deps.timeoutMs ?? 2000),
    });
  } catch (err) {
    // ECONNREFUSED is the one definitive "no server listening" verdict; a
    // timeout, reset or any other failure proves nothing either way. The
    // system error rides err.cause under undici fetch, so walk the chain.
    for (let e: unknown = err, depth = 0; e !== null && typeof e === 'object' && depth < 4;
      e = (e as { cause?: unknown }).cause, depth++) {
      if ((e as { code?: unknown }).code === 'ECONNREFUSED') return 'down';
    }
    return 'unknown';
  }
  if (!res.ok) return 'unknown';
  try {
    const body: unknown = await res.json();
    return typeof body === 'object' && body !== null && Array.isArray((body as { data?: unknown }).data)
      ? 'up' : 'unknown';
  } catch { return 'unknown'; }
}
