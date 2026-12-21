/**
 * Per-node local model lanes for the unified pool (RQ-OMLX-DISTILL-1 on
 * RQ-MULTINODE-1). `~/.ashlr/local-lanes.json` opts a Mac in; the planner in
 * local-runtime/omlx/models.ts turns RAM plus live headroom into the caps the
 * node advertises at `phm node join` / `phm node worker` time. Swap and memory
 * pressure back the lane off: advertised caps always reflect the last probe.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir, totalmem } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { ashlrHome, ashlrHomePath } from '../../cloud/store.js';
import { endpointPermitted } from '../../policy/local-only.js';
import { readMacHostHeadroom, type HostHeadroom } from '../../run/host-headroom.js';
import { binaryCandidates, executableFile, type ProviderBinaryDeps } from './provider-binary.js';
import { restrictedModelMac } from './pool-config.js';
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

interface LocalLaneInitResult {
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

interface LocalLaneConfigResult { config: OmlxLaneConfig | null; error: string | null }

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
  /** CPU architecture override for tests; the planner defaults to process.arch. */
  arch?: string;
  /** Test seam for the endpoint check `phm node lanes` runs when the plan
   * advertises caps; defaults to a real loopback GET of the oMLX /v1/models. */
  endpoint?: OmlxEndpointDeps;
  /** Test seam for the oMLX CLI check a proven-down endpoint's fix reads;
   * consulted only when the endpoint probe returns 'down' — the one verdict
   * whose remedy it refines — never by the plan or the caps probe. */
  cli?: OmlxCliDeps;
}

/** The node's lane plan as it stands right now: config, RAM class and live headroom. */
export function localLanePlan(deps: LocalLaneProbeDeps = {}): LocalLaneProbe {
  const { config, error } = readLocalLaneConfig(deps.configPath ?? localLaneConfigPath());
  const heldByPool = config?.enabled === true && restrictedModelMac();
  const plan = planOmlxLocalLanes({
    totalBytes: (deps.totalBytes ?? totalmem)(),
    headroom: config?.enabled === true && !heldByPool ? (deps.headroom ?? readMacHostHeadroom)() : null,
    config: heldByPool ? { enabled: false } : config,
    // The disabled backoff names the file the probe reads: an $ASHLR_HOME
    // install gets its real path, not the default ~/.ashlr spelling. A file
    // that exists but failed the strict read rides configError so the reason
    // names the defect to repair, not the absent-file enable instruction.
    configPath: deps.configPath ?? ashlrHomePath('local-lanes.json'),
    configError: error,
    platform: deps.platform,
    arch: deps.arch,
  });
  if (heldByPool) return { config, configError: error, plan: { ...plan, enabled: true, backoff: 'pool-model-policy',
    backoffReason: 'oMLX inference is held on this pool Mac' } };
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

/** The `localLanes` object a `phm node join` or `phm node contributor
 * status` reply carries — the join report's two states plus the 'invalid'
 * config diagnostic, with the endpoint verdict attached to 'advertised'.
 * One shape for both surfaces so the readiness read and the mutating join
 * can never describe the same lane state in two vocabularies. */
type LocalLaneReplyReport =
  | { state: 'invalid'; error: string; fix: string }
  | { state: 'advertised'; model: string | null; slots: number; caps: string[]; endpoint: OmlxEndpointState; cli?: OmlxCliState }
  | { state: 'held'; reason: string };

/** Project a lane probe's diagnostics into the reply's `localLanes` object:
 * a malformed local-lanes.json is 'invalid' with its parse error and the
 * `phm node lanes` fix; otherwise the join report — 'advertised' carrying
 * the endpoint verdict the caller probed (default 'unknown' when none was
 * paid or the probe could not complete), 'held' carrying the plan's reason.
 * Undefined when there is nothing to say: no config on a supported machine
 * is localLaneInit's hint instead, and an absent or disabled config on an
 * unsupported one stays silent. */
export function localLaneReportObject(
  configError: string | null,
  report: LocalLaneJoinReport | null,
  endpoint: OmlxEndpointState = 'unknown',
  cli?: OmlxCliState,
): LocalLaneReplyReport | undefined {
  if (configError !== null) return { state: 'invalid', error: configError, fix: 'Run: phm node lanes' };
  if (report === null) return undefined;
  return report.state === 'advertised' ? { ...report, endpoint, ...(cli === undefined ? {} : { cli }) } : report;
}

/** The `localLanes`/`localLaneInit` pair a reply reports about this
 * machine's local-model lanes. `localLaneInit` names the `phm node lanes
 * --init` command when the plan is held only by an absent local-lanes.json
 * on a supported machine — the sign-in-free compute path neither the
 * sign-in probes nor --caps can reach; `localLanes` accounts for a
 * configured file. The two never coexist: --init applies only when no
 * file exists, and a file's states are 'invalid', 'advertised' or 'held'. */
export interface LocalLaneReply {
  localLanes?: LocalLaneReplyReport;
  localLaneInit?: string;
}

/** Build the reply pair from a lane probe, paying the oMLX endpoint check
 * only when the plan actually advertises caps — the same loopback GET
 * `phm node lanes` and the join reply run (2 s ceiling, 'unknown' on any
 * failure, never a reply failure). A null probe — the plan read itself
 * failed — reports nothing, the same never-throw contract
 * probeLocalLanePlan keeps. */
export async function localLaneReply(probe: LocalLaneProbe | null, endpointDeps: OmlxEndpointDeps = {}, cliDeps: OmlxCliDeps = {}): Promise<LocalLaneReply> {
  if (probe === null) return {};
  const reply: LocalLaneReply = {};
  const init = localLaneInitCommand(probe);
  if (init !== null) reply.localLaneInit = init;
  const report = localLaneJoinReport(probe);
  let endpoint: OmlxEndpointState | undefined;
  let cli: OmlxCliState | undefined;
  if (report?.state === 'advertised') {
    try { endpoint = await probeOmlxEndpoint(endpointDeps); } catch { /* annotation only */ }
    // The CLI verdict refines only the proven-down remedy — 'up' serves and
    // 'unknown' is never a verdict — so the spawn is paid only there.
    if (endpoint === 'down') { try { cli = probeOmlxCli(cliDeps); } catch { /* annotation only */ } }
  }
  const lanes = localLaneReportObject(probe.configError, report, endpoint, cli);
  if (lanes !== undefined) reply.localLanes = lanes;
  return reply;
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
type LocalLaneNodeState = 'current' | 'differs' | 'stale' | 'transient' | 'none';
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

/** What the oMLX CLI check could prove on this machine — the binary `omlx
 * serve` runs from. 'installed' a candidate answered `--version` 0, the same
 * proof the node doctor's local-model lane requires; 'missing' the completed
 * search found no executable at the shared install paths or the
 * commissioning venv; 'unknown' an executable exists but none answered
 * `--version` — installed yet unverifiable, never a verdict either way. */
export type OmlxCliState = 'installed' | 'missing' | 'unknown';
export interface OmlxCliDeps extends ProviderBinaryDeps {
  /** Test seam for the `--version` probe; defaults to spawnSync. */
  run?: typeof spawnSync;
}

/** Whether the `omlx` CLI resolves on this machine — the same presence rule
 * the node doctor's local-model lane pays: binaryCandidates' allowlist plus
 * the commissioning venv docs/OMLX-SMALL-MACS.md installs into
 * (~/.local/share/ashlr/omlx-venv/bin, outside the shared allowlist), file
 * presence first, then `--version` on each candidate in order. 'missing' is
 * the completed search with no executable — the state that changes an
 * endpoint-'down' fix from "run `omlx serve`" to "install oMLX first",
 * since the serve step cannot run without the CLI. Consulted only by
 * surfaces already reporting a proven-down endpoint; the plan, the caps
 * probe and every 'up'/'unknown' read never pay it. */
export function probeOmlxCli(deps: OmlxCliDeps = {}): OmlxCliState {
  const home = deps.home ?? homedir();
  const executable = deps.executable ?? executableFile;
  const venv = isAbsolute(home) ? [join(home, '.local', 'share', 'ashlr', 'omlx-venv', 'bin', 'omlx')] : [];
  const present = [...binaryCandidates('omlx', deps), ...venv].filter(executable);
  if (present.length === 0) return 'missing';
  const run = deps.run ?? spawnSync;
  for (const bin of present) {
    try {
      const r = run(bin, ['--version'], { timeout: 5_000, stdio: 'ignore', shell: false,
        env: { PATH: process.env['PATH'], HOME: home } });
      if (r.error === undefined && r.status === 0) return 'installed';
    } catch { /* a candidate that cannot spawn proves nothing — try the next */ }
  }
  return 'unknown';
}

/** The gate a proven-down oMLX endpoint names: 'missing' upgrades the fix to
 * install-then-serve — `omlx serve` cannot run without the CLI the
 * commissioning doc installs — while 'installed', 'unknown' or an unprobed
 * read keeps the serve remedy (a check that could not complete never
 * invents an install demand). One wording for every surface so the lanes
 * command, the join reply, contributor status, node status and the doctor
 * never disagree. */
export function omlxEndpointFix(cli: OmlxCliState | undefined): string {
  return cli === 'missing' ? 'until the `omlx` CLI is installed and `omlx serve` runs' : 'until `omlx serve` runs';
}
