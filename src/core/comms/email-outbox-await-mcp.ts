/**
 * fleet_email_outbox_await / ashlr_comms_email_outbox_await — the one bounded
 * wait for a named reply artifact to leave `queued`, shared so the isolated
 * fleet server, the `ashlr fleet email-outbox-await` CLI twin's MCP sibling
 * and the native `phm mcp` gateway can never disagree on what the wait
 * means. A Comms agent blocks on its own reply instead of spending tool
 * calls on `fleet_email_outbox`/`ashlr_comms_email_outbox` snapshots.
 * Results carry name, state, fixed reason, timedOut/cancelled and source
 * availability only — evidence only, never permission to send.
 *
 * The saved email-drop config is resolved at the server-owned runs dir
 * (never a caller-supplied directory, root or cwd) exactly like the CLI
 * (`outboxDir`, else the sibling of `inboxDir`); missing/invalid config and
 * a missing/unreadable outbox each report their own sourceState with a
 * source-failure reason and never invent a healthy observation. The wait
 * is bounded by `timeoutMs` (1–300000) and `pollMs` (100–10000, default
 * 1000); request cancellation stops the wait where the transport carries a
 * signal — the native gateway invokes the read without one, so its wait
 * always runs to its own deadline or terminal state. The tool never
 * creates directories, sends, drafts, archives, retries or alters comms
 * configuration; recipients, subjects, bodies, absolute paths and
 * transport errors never leave the report.
 */
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readEmailDropConfig } from './email-drop-config.js';
import { awaitEmailOutbox, type AwaitResult } from './email-outbox-await.js';
import type { EmailOutboxStuckReason } from './email-outbox.js';

export const MAX_FLEET_EMAIL_OUTBOX_AWAIT_MS = 300_000;
export const MIN_FLEET_EMAIL_OUTBOX_AWAIT_POLL_MS = 100;
export const MAX_FLEET_EMAIL_OUTBOX_AWAIT_POLL_MS = 10_000;
export const DEFAULT_FLEET_EMAIL_OUTBOX_AWAIT_POLL_MS = 1_000;

export interface FleetEmailOutboxAwaitArgs {
  /** Exact artifact file name ending in .reply.eml; never a path. */
  name: string;
  timeoutMs: number;
  pollMs?: number;
}

export type FleetEmailOutboxAwaitSourceState = 'ok' | 'missing-config' | 'invalid-config' | 'missing-outbox' | 'unreadable-outbox' | 'unobserved';

export interface FleetEmailOutboxAwaitReport {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
  /** 'ok' once the saved config resolved to a stat-able outbox directory. */
  sourceState: FleetEmailOutboxAwaitSourceState;
  name: string;
  state: 'queued' | 'drafted' | 'sent' | 'stuck' | null;
  reason: EmailOutboxStuckReason | 'source-failure' | null;
  timedOut: boolean;
  cancelled: boolean;
}

export interface FleetEmailOutboxAwaitDeps {
  /** Email-drop config root; default ~/.ashlr-runs (test seam). */
  runsDir?: string;
  readConfig?: typeof readEmailDropConfig;
  await?: typeof awaitEmailOutbox;
}

/** Parse and validate email outbox await arguments; rejects unknown keys
 * and out-of-range numeric bounds. */
export function parseFleetEmailOutboxAwaitArgs(args: Record<string, unknown>): FleetEmailOutboxAwaitArgs | null {
  const { name, timeoutMs, pollMs } = args;
  if (Object.keys(args).some(key => !['name', 'timeoutMs', 'pollMs'].includes(key)) ||
    typeof name !== 'string' || !name.toLowerCase().endsWith('.reply.eml') ||
    name.includes('..') || /[/\\\0]/.test(name) ||
    typeof timeoutMs !== 'number' || !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 || timeoutMs > MAX_FLEET_EMAIL_OUTBOX_AWAIT_MS ||
    (pollMs !== undefined && (typeof pollMs !== 'number' || !Number.isSafeInteger(pollMs) ||
      pollMs < MIN_FLEET_EMAIL_OUTBOX_AWAIT_POLL_MS || pollMs > MAX_FLEET_EMAIL_OUTBOX_AWAIT_POLL_MS))) return null;
  return { name, timeoutMs, ...(pollMs === undefined ? {} : { pollMs: pollMs as number }) };
}

/** Missing/invalid config and missing/unreadable outbox each report their own
 * sourceState with a source-failure reason — never an invented observation.
 * The outbox resolves like the CLI: `outboxDir`, else `inboxDir`'s sibling. */
export async function readFleetEmailOutboxAwait(
  input: FleetEmailOutboxAwaitArgs,
  signal?: AbortSignal,
  deps: FleetEmailOutboxAwaitDeps = {},
): Promise<FleetEmailOutboxAwaitReport> {
  const readConfig = deps.readConfig ?? readEmailDropConfig;
  const awaitPoll = deps.await ?? awaitEmailOutbox;
  const base = {
    schemaVersion: 1 as const,
    snapshotKind: 'local-persisted' as const,
    authority: 'none' as const,
    generatedAt: new Date().toISOString(),
    name: input.name,
  };
  const report = (sourceState: FleetEmailOutboxAwaitSourceState, extra: Partial<FleetEmailOutboxAwaitReport>): FleetEmailOutboxAwaitReport =>
    ({ ...base, sourceState, state: null, reason: null, timedOut: false, cancelled: false, ...extra });

  if (signal?.aborted) return report('unobserved', { cancelled: true });
  let config: Awaited<ReturnType<typeof readEmailDropConfig>>;
  try {
    config = await readConfig(deps.runsDir ?? join(homedir(), '.ashlr-runs'));
  } catch {
    return report('invalid-config', { reason: 'source-failure' });
  }
  if (signal?.aborted) return report('unobserved', { cancelled: true });
  if (config.state !== 'ok' || !config.config) {
    return report(config.state === 'missing' ? 'missing-config' : 'invalid-config', { reason: 'source-failure' });
  }
  const outboxDir = config.config.outboxDir ?? join(config.config.inboxDir, '..', 'outbox');
  let sourceState: FleetEmailOutboxAwaitSourceState;
  try {
    sourceState = statSync(outboxDir).isDirectory() ? 'ok' : 'unreadable-outbox';
  } catch (error) {
    sourceState = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing-outbox' : 'unreadable-outbox';
  }
  if (sourceState !== 'ok') return report(sourceState, { reason: 'source-failure' });

  const result: AwaitResult = await awaitPoll({
    dir: outboxDir,
    name: input.name,
    timeoutMs: input.timeoutMs,
    pollMs: input.pollMs ?? DEFAULT_FLEET_EMAIL_OUTBOX_AWAIT_POLL_MS,
    signal: signal ?? new AbortController().signal,
  });
  if (result.reason === 'source-failure') return report(sourceState, { reason: 'source-failure' });
  return report('ok', {
    state: result.state ?? null,
    reason: result.reason ?? null,
    timedOut: result.timedOut,
    cancelled: result.cancelled,
  });
}

/**
 * Execute one `ashlr_comms_email_outbox_await` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * await report verbatim — its own sourceState honesty and bounded wait,
 * never an invented observation. The gateway invokes the read without a
 * cancellation signal, so the wait always runs to its own deadline or a
 * terminal artifact state.
 */
export async function handleCommsEmailOutboxAwaitTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseFleetEmailOutboxAwaitArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readFleetEmailOutboxAwait(parsed);
}
