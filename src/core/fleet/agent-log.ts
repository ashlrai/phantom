/**
 * Append-only agent log behind `phm bus post|tail|ack`: one JSON record per
 * line in ~/.ashlr-runs/queue/agent-bus.jsonl (override: PHM_BUS_FILE).
 * Separate from the mailbox and the task board; shares neither store.
 */
import { closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { acquireLocalStoreLock, releaseLocalStoreLock } from './local-store-lock.js';
import { scrubSecrets } from '../util/scrub-secrets.js';

export const AGENT_LOG_POST_KINDS = ['msg', 'assign', 'result'] as const;
export const AGENT_LOG_KINDS = [...AGENT_LOG_POST_KINDS, 'ack'] as const;
export type AgentLogKind = (typeof AGENT_LOG_KINDS)[number];

export interface AgentLogRecord { id: string; ts: string; from: string; to: string; kind: AgentLogKind; ref: string; body: string }

export function agentLogFile(env: NodeJS.ProcessEnv = process.env): string {
  return env.PHM_BUS_FILE || join(homedir(), '.ashlr-runs', 'queue', 'agent-bus.jsonl');
}

export function readAgentLog(file: string): AgentLogRecord[] {
  if (!existsSync(file)) return [];
  const out: AgentLogRecord[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line) as AgentLogRecord); } catch { /* skip torn or foreign lines */ }
  }
  return out;
}

/** One write of one full line under an exclusive lock, so concurrent writers never interleave. */
function append(file: string, record: AgentLogRecord): void {
  mkdirSync(dirname(file), { recursive: true });
  const lock = acquireLocalStoreLock(`${file}.lock`, 5_000);
  if (!lock) throw new Error('agent bus log is locked by another writer');
  try {
    const fd = openSync(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT, 0o644);
    try { writeSync(fd, Buffer.from(`${JSON.stringify(record)}\n`)); } finally { closeSync(fd); }
  } finally { releaseLocalStoreLock(lock); }
}

function record(from: string, to: string, kind: AgentLogKind, ref: string, body: string, now: Date): AgentLogRecord {
  return { id: randomUUID().replace(/-/g, '').slice(0, 12), ts: now.toISOString(), from, to, kind, ref, body };
}

export function postAgentLog(file: string, input: { from: string; to: string; kind: AgentLogKind; ref?: string; body: string }, now = new Date()): AgentLogRecord {
  if (scrubSecrets(input.body) !== input.body) throw new Error('refused: body looks like it contains a secret');
  const rec = record(input.from, input.to, input.kind, input.ref ?? '', input.body.trim(), now);
  append(file, rec);
  return rec;
}

export function ackAgentLog(file: string, id: string, by: string, now = new Date()): AgentLogRecord {
  if (!readAgentLog(file).some((r) => r.id === id)) throw new Error(`unknown id ${id}`);
  const rec = record(by, '', 'ack', id, '', now);
  append(file, rec);
  return rec;
}

export interface AgentLogQuery { to?: string; from?: string; kind?: AgentLogKind; sinceMs?: number; limit: number; pending?: boolean }

export function tailAgentLog(file: string, q: AgentLogQuery): AgentLogRecord[] {
  const all = readAgentLog(file);
  const acked = new Set(all.filter((r) => r.kind === 'ack').map((r) => `${r.ref}\0${r.from}`));
  const rows = all.filter((r) => {
    if (q.to && ![q.to, 'all', '*'].includes(r.to)) return false;
    if (q.from && r.from !== q.from) return false;
    if (q.kind && r.kind !== q.kind) return false;
    if (q.sinceMs !== undefined) { const t = Date.parse(r.ts); if (Number.isFinite(t) && t < q.sinceMs) return false; }
    if (q.pending && (r.kind === 'ack' || acked.has(`${r.id}\0${q.to ?? r.to}`))) return false;
    return true;
  });
  return rows.slice(-q.limit);
}

export function formatAgentLogLine(r: AgentLogRecord): string {
  return `${r.ts} [${r.id}] ${r.from} -> ${r.to} ${r.kind}${r.ref ? ` ref=${r.ref}` : ''}: ${(r.body || '').replace(/\n/g, ' | ')}`;
}
