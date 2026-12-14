/**
 * Read every pool and atomically write state/pools-balance.json.
 *
 * Path: $ASHLR_POOLS_BALANCE when set, otherwise
 * $ASHLR_RUNS_DIR/state/pools-balance.json (default ~/.ashlr-runs).
 * Credentials are env var names or same-named keychain items. Values are
 * never printed, logged, or written into the snapshot.
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { anthropicVersionHeaders } from '../run/model-catalog.js';
import { readLatestClaudeRateLimitEvent, type ClaudeRateLimitEvent } from '../fabric/claude-rate-limit-event.js';
import { readCodexUsage, type CodexUsageReading } from '../fabric/readers/codex-usage.js';
import { readDevinUsage, type DevinUsageResult } from '../fabric/readers/devin-usage.js';
import { redactKnownValues, scrubSecrets } from '../util/scrub.js';
import { codexPoolHomeAllowed } from './sensor-pull.js';
import { isCodexHomePath } from './resource-usage-types.js';
import {
  ANTHROPIC_COST_SOURCE,
  CODEX_SOURCE,
  DEVIN_SOURCE,
  GROK_SOURCE,
  OPENAI_COSTS_SOURCE,
  OPENAI_SPEND_LIMIT_SOURCE,
  POOL_PAGES,
  ZAI_SOURCE,
  ATTEST_RELATIVE,
  anthropicOrgRow,
  applyAttestedPromo,
  credentialMissingReason,
  parsePoolsAttest,
  isoInstant,
  notMeasured,
  openAiOrgRow,
  parseClaudeBalance,
  parseCodexBalance,
  parseDevinBalance,
  parseUltraReading,
  parseZaiResources,
  READER_OWNS_FILE,
  poolsBalanceDocument,
  type PoolAttestation,
  type PoolBalanceRow,
  type PoolsBalanceDocument,
} from './pools-balance.js';

const OPENAI_HOST = 'api.openai.com';
const ANTHROPIC_HOST = 'api.anthropic.com';

export interface PoolsBalanceIo {
  nowMs?: number;
  env?: NodeJS.ProcessEnv;
  operatorHome?: string;
  runsDir: string;
  loadCredential?: (name: string) => Promise<string | null>;
  getJson?: (url: string, credentialName: string) => Promise<unknown>;
  readCodex?: (home: string) => Promise<Pick<CodexUsageReading, 'pctUsed' | 'resetAt'> & { payload?: unknown }>;
  readClaudeEvent?: (nowMs: number) => ClaudeRateLimitEvent | null;
  readDevin?: () => Promise<DevinUsageResult>;
  readText?: (path: string) => Promise<string | null>;
  mtimeMs?: (path: string) => Promise<number | null>;
}

export function runsDirFrom(env: NodeJS.ProcessEnv, home = homedir()): string {
  const override = env.ASHLR_RUNS_DIR?.trim();
  return override && isAbsolute(override) ? override : join(home, '.ashlr-runs');
}

/** Router default_path: env ASHLR_POOLS_BALANCE, else <runs>/state/pools-balance.json. */
export function poolsBalancePath(runsDir: string, env: NodeJS.ProcessEnv): string {
  const override = env.ASHLR_POOLS_BALANCE?.trim();
  if (override) return isAbsolute(override) ? override : resolve(override);
  return join(runsDir, 'state', 'pools-balance.json');
}

function safeReason(error: unknown, secret: string | null): string {
  const raw = error instanceof Error ? error.message : 'read failed';
  return scrubSecrets(redactKnownValues(raw, [secret])).replace(/\s+/g, ' ').slice(0, 240);
}

function credentialNameOk(name: string): boolean {
  return /^[A-Z][A-Z0-9_]{0,64}$/.test(name);
}

export async function readKeychainPassword(service: string): Promise<string | null> {
  if (process.platform !== 'darwin' || !credentialNameOk(service)) return null;
  return new Promise(resolvePassword => {
    execFile('/usr/bin/security', ['find-generic-password', '-s', service, '-w'], {
      timeout: 5_000, maxBuffer: 8 * 1024, encoding: 'utf8',
    }, (error, stdout) => {
      if (error) { resolvePassword(null); return; }
      const value = stdout.replace(/\n$/, '');
      resolvePassword(value.length > 0 ? value : null);
    });
  });
}

async function defaultLoadCredential(name: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  const fromEnv = env[name];
  if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv;
  return readKeychainPassword(name);
}

async function defaultGetJson(url: string, secret: string): Promise<unknown> {
  const host = new URL(url).host;
  if (host !== OPENAI_HOST && host !== ANTHROPIC_HOST) throw new Error('refused host');
  const headers: Record<string, string> = { Accept: 'application/json', Authorization: `Bearer ${secret}` };
  if (host === ANTHROPIC_HOST) Object.assign(headers, anthropicVersionHeaders('anthropic'));
  try {
    const response = await fetch(url, { method: 'GET', redirect: 'error', headers, signal: AbortSignal.timeout(10_000) });
    const text = await response.text();
    if (text.length > 1_048_576) throw new Error('response too large');
    if (!response.ok) throw new Error(`http ${response.status}`);
    try { return JSON.parse(text) as unknown; }
    catch { throw new Error('response was not json'); }
  } catch (error) {
    throw new Error(safeReason(error, secret));
  }
}

async function defaultReadText(path: string): Promise<string | null> {
  try { return await readFile(path, 'utf8'); }
  catch { return null; }
}

async function defaultMtime(path: string): Promise<number | null> {
  try { return (await stat(path)).mtimeMs; }
  catch { return null; }
}

function underRuns(runsDir: string, relative: string): string | null {
  const root = resolve(runsDir);
  const full = resolve(root, relative);
  if (full !== root && !full.startsWith(root + sep)) return null;
  return full;
}

function grantStartMs(attestation: PoolAttestation | null, nowMs: number): number {
  if (attestation) {
    const ms = Date.parse(attestation.attested_at);
    if (Number.isFinite(ms) && ms < nowMs) return ms;
  }
  return Date.UTC(new Date(nowMs).getUTCFullYear(), new Date(nowMs).getUTCMonth(), 1);
}

function unconfirmedPromo(pool: 'openai-org-promo' | 'anthropic-org-promo', nowMs: number, source: string, reason: string, attestation: PoolAttestation | null): PoolBalanceRow {
  return applyAttestedPromo(notMeasured({ pool, nowMs, unit: 'USD', promo: true, source, reason }), {
    attestation, spendUsd: null, apiOk: false, nowMs, providerConfirmed: false,
  });
}

async function readOpenAi(
  io: Required<Pick<PoolsBalanceIo, 'nowMs' | 'loadCredential' | 'getJson'>>,
  attestation: PoolAttestation | null,
): Promise<PoolBalanceRow> {
  const name = 'OPENAI_ADMIN_KEY';
  let secret: string | null = null;
  try { secret = await io.loadCredential(name); }
  catch { secret = null; }
  if (!secret) {
    return unconfirmedPromo('openai-org-promo', io.nowMs, OPENAI_SPEND_LIMIT_SOURCE, credentialMissingReason(name), attestation);
  }
  const start = Math.floor(grantStartMs(attestation, io.nowMs) / 1000);
  try {
    const spend = await io.getJson('https://api.openai.com/v1/organization/spend_limit', name);
    const costs = await io.getJson(`https://api.openai.com/v1/organization/costs?start_time=${start}&limit=180`, name);
    return openAiOrgRow({ spendLimit: spend, costs, nowMs: io.nowMs, attestation });
  } catch (error) {
    return unconfirmedPromo('openai-org-promo', io.nowMs, OPENAI_COSTS_SOURCE, safeReason(error, secret), attestation);
  }
}

async function readAnthropic(
  io: Required<Pick<PoolsBalanceIo, 'nowMs' | 'loadCredential' | 'getJson'>>,
  attestation: PoolAttestation | null,
): Promise<PoolBalanceRow> {
  const name = 'ANTHROPIC_ADMIN_KEY';
  let secret: string | null = null;
  try { secret = await io.loadCredential(name); }
  catch { secret = null; }
  if (!secret) {
    return unconfirmedPromo('anthropic-org-promo', io.nowMs, ANTHROPIC_COST_SOURCE, credentialMissingReason(name), attestation);
  }
  const starting = new Date(grantStartMs(attestation, io.nowMs)).toISOString();
  const ending = new Date(io.nowMs).toISOString();
  const url = 'https://api.anthropic.com/v1/organizations/analytics/cost_report'
    + `?starting_at=${encodeURIComponent(starting)}&ending_at=${encodeURIComponent(ending)}`;
  try {
    return anthropicOrgRow(await io.getJson(url, name), io.nowMs, attestation);
  } catch (error) {
    return unconfirmedPromo('anthropic-org-promo', io.nowMs, ANTHROPIC_COST_SOURCE, safeReason(error, secret), attestation);
  }
}

async function readClaude(io: PoolsBalanceIo, nowMs: number): Promise<PoolBalanceRow> {
  try {
    const event = (io.readClaudeEvent ?? readLatestClaudeRateLimitEvent)(nowMs);
    return parseClaudeBalance(event, nowMs) ?? notMeasured({
      pool: 'claude', nowMs, unit: 'percent_of_weekly_window', source: 'claude-rate-limit-event',
      reason: `no Claude rate_limit_event. Read ${POOL_PAGES.claude}`,
    });
  } catch {
    return notMeasured({
      pool: 'claude', nowMs, unit: 'percent_of_weekly_window', source: 'claude-rate-limit-event',
      reason: `no Claude rate_limit_event. Read ${POOL_PAGES.claude}`,
    });
  }
}

async function readCodex(io: PoolsBalanceIo, nowMs: number, env: NodeJS.ProcessEnv, operatorHome: string): Promise<PoolBalanceRow> {
  const name = 'PHANTOM_SENSOR_CODEX_PERSONAL_HOME';
  const home = env[name];
  const page = POOL_PAGES['codex-personal'];
  if (typeof home !== 'string' || home.length === 0) {
    return notMeasured({ pool: 'codex-personal', nowMs, unit: 'percent', source: CODEX_SOURCE, reason: credentialMissingReason(name) });
  }
  if (!isAbsolute(home) || isCodexHomePath(home) || !codexPoolHomeAllowed(home, operatorHome)) {
    return notMeasured({
      pool: 'codex-personal', nowMs, unit: 'percent', source: CODEX_SOURCE,
      reason: `credential ${name} is an operator Codex directory and is not read. Read ${page}`,
    });
  }
  try {
    const read = io.readCodex ?? (async (poolHome: string) => readCodexUsage({ personalHome: poolHome }));
    const reading = await read(home);
    const payload = 'payload' in reading && reading.payload !== undefined
      ? reading.payload
      : reading.pctUsed === null ? null : { rateLimits: { limitId: 'codex', primary: {
        usedPercent: reading.pctUsed,
        resetsAt: reading.resetAt ? Math.floor(Date.parse(reading.resetAt) / 1000) : 0,
      } } };
    return parseCodexBalance(payload, nowMs) ?? notMeasured({
      pool: 'codex-personal', nowMs, unit: 'percent', source: CODEX_SOURCE,
      reason: `codex app-server rateLimits did not return a window. Read ${page}`,
    });
  } catch {
    return notMeasured({
      pool: 'codex-personal', nowMs, unit: 'percent', source: CODEX_SOURCE,
      reason: `codex app-server rateLimits did not return a window. Read ${page}`,
    });
  }
}

async function readDevin(io: PoolsBalanceIo, nowMs: number): Promise<PoolBalanceRow> {
  try {
    // The existing worker reads DEVIN_API_KEY and DEVIN_ORG_ID inside custody.
    // A missing key comes back as a row, not a throw.
    return parseDevinBalance(await (io.readDevin ?? readDevinUsage)(), nowMs);
  } catch {
    return notMeasured({ pool: 'devin', nowMs, unit: 'ACU', source: DEVIN_SOURCE, reason: `devin usage reader-unavailable. Read ${POOL_PAGES.devin}` });
  }
}

async function readJsonFile(io: PoolsBalanceIo, runsDir: string, relative: string): Promise<{ json: unknown; mtime: number | null } | null> {
  const path = underRuns(runsDir, relative);
  if (!path) return null;
  const readText = io.readText ?? defaultReadText;
  const mtimeMs = io.mtimeMs ?? defaultMtime;
  const text = await readText(path);
  if (text === null) return null;
  try { return { json: JSON.parse(text) as unknown, mtime: await mtimeMs(path) }; }
  catch { return null; }
}

const ULTRA_MISSING = 'Grok Bot has not written queue/ultra.reading.json. No other cursor or grok reader is used.';

async function readUltra(io: PoolsBalanceIo, nowMs: number, runsDir: string): Promise<{ cursor: PoolBalanceRow; grok: PoolBalanceRow }> {
  const file = await readJsonFile(io, runsDir, 'queue/ultra.reading.json');
  const parsed = file ? parseUltraReading(file.json, nowMs) : null;
  if (parsed) return parsed;
  return {
    cursor: notMeasured({ pool: 'cursor', nowMs, unit: 'pct', source: GROK_SOURCE, reason: ULTRA_MISSING }),
    grok: notMeasured({ pool: 'grok', nowMs, unit: 'pct', source: GROK_SOURCE, reason: ULTRA_MISSING }),
  };
}

async function readZai(io: PoolsBalanceIo, nowMs: number, runsDir: string): Promise<PoolBalanceRow> {
  const file = await readJsonFile(io, runsDir, 'queue/resources.json');
  const row = file ? parseZaiResources(file.json, file.mtime, nowMs) : null;
  return row ?? notMeasured({
    pool: 'zai', nowMs, unit: 'percent', source: ZAI_SOURCE,
    reason: `no official z.ai balance endpoint is wired. Read ${POOL_PAGES.zai}`,
  });
}

function pageRow(pool: 'gemini', nowMs: number): PoolBalanceRow {
  return notMeasured({
    pool, nowMs, unit: 'percent', source: POOL_PAGES[pool],
    reason: `no official usage endpoint is wired. Read ${POOL_PAGES[pool]}`,
  });
}

export async function collectPoolBalances(io: PoolsBalanceIo): Promise<PoolBalanceRow[]> {
  const nowMs = io.nowMs ?? Date.now();
  const env = io.env ?? process.env;
  const operatorHome = io.operatorHome ?? homedir();
  const load = io.loadCredential ?? ((name: string) => defaultLoadCredential(name, env));
  const getJson = io.getJson ?? (async (url: string, name: string) => {
    const secret = await load(name);
    if (!secret) throw new Error(credentialMissingReason(name));
    return defaultGetJson(url, secret);
  });
  const attestFile = await readJsonFile(io, io.runsDir, ATTEST_RELATIVE);
  const attestations = parsePoolsAttest(attestFile?.json ?? null);
  const bound = { nowMs, loadCredential: load, getJson };
  const [openai, anthropic, claude, codex, devin, gemini, zai, ultra] = await Promise.all([
    readOpenAi(bound, attestations.get('openai-org-promo') ?? null),
    readAnthropic(bound, attestations.get('anthropic-org-promo') ?? null),
    readClaude(io, nowMs),
    readCodex(io, nowMs, env, operatorHome),
    readDevin(io, nowMs),
    Promise.resolve(pageRow('gemini', nowMs)),
    readZai(io, nowMs, io.runsDir),
    readUltra(io, nowMs, io.runsDir),
  ]);
  return [anthropic, openai, claude, codex, devin, gemini, zai, ultra.cursor, ultra.grok];
}

/** Marker Core's interim promo writer watches. Created before pools-balance.json, and left in place after that. */
export async function claimReaderOwnership(runsDir: string, nowMs: number): Promise<string> {
  const dir = join(runsDir, 'state');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const marker = join(dir, READER_OWNS_FILE);
  const claimedAt = isoInstant(nowMs) ?? new Date(0).toISOString();
  try {
    await writeFile(marker, `${JSON.stringify({ schema: 'pools-balance.reader-owns.v1', claimed_at: claimedAt })}\n`, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    if (code !== 'EEXIST') throw error;
  }
  return marker;
}

export async function writePoolsBalance(path: string, doc: PoolsBalanceDocument): Promise<void> {
  await mkdir(resolve(path, '..'), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${randomUUID()}.tmp`;
  const text = `${JSON.stringify(doc, null, 2)}\n`;
  await writeFile(tmp, text, { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, path);
}

export async function readAndWritePoolsBalance(io: PoolsBalanceIo): Promise<{ path: string; document: PoolsBalanceDocument }> {
  const nowMs = io.nowMs ?? Date.now();
  const env = io.env ?? process.env;
  const pools = await collectPoolBalances({ ...io, nowMs, env });
  const document = poolsBalanceDocument(pools, nowMs);
  await claimReaderOwnership(io.runsDir, nowMs);
  const path = poolsBalancePath(io.runsDir, env);
  await writePoolsBalance(path, document);
  return { path, document };
}

export { isoInstant };
