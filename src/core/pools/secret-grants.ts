/**
 * Who may use which secret, and the record of every use.
 *
 * Two private files under ~/.phantom/secrets:
 *   grants.json   secret NAME -> grantees (lane:<id>, connector:<id>, reader:<pool>.<kind>)
 *   audit.jsonl   one {name, grantee, ts, into, backend} row per injection
 *
 * This module never sees a secret value: it handles names and grantees only,
 * so nothing it writes or returns can carry one.
 */
import { appendFile, lstat, mkdir, open, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { SecretBackendId } from './types.js';

/** Secret names are environment-variable shaped, which also keeps them safe in argv and logs. */
const SECRET_NAME = /^[A-Z][A-Z0-9_]{1,63}$/;
const READER_KINDS = 'api|cli|app-local|session|own-call|ingest|operator';
const GRANTEE = new RegExp(
  `^(?:(?:lane|connector):[a-z0-9][a-z0-9._-]{0,63}|reader:[a-z0-9][a-z0-9:_-]{0,63}\\.(?:${READER_KINDS}))$`,
);
const GRANTS_MAX_BYTES = 256 * 1024;
const AUDIT_TAIL_BYTES = 1024 * 1024;

export const isSecretName = (value: unknown): value is string => typeof value === 'string' && SECRET_NAME.test(value);
export const isGrantee = (value: unknown): value is string => typeof value === 'string' && GRANTEE.test(value);

export interface SecretAuditRow {
  name: string;
  grantee: string;
  ts: string;
  into: 'env' | 'header';
  backend: SecretBackendId;
}

export type SecretGrants = Record<string, string[]>;

export const secretsDir = (home: string = homedir()): string => join(home, '.phantom', 'secrets');
export const grantsPath = (home?: string): string => join(secretsDir(home), 'grants.json');
export const auditPath = (home?: string): string => join(secretsDir(home), 'audit.jsonl');

async function ensureDir(home?: string): Promise<void> {
  await mkdir(secretsDir(home), { recursive: true, mode: 0o700 });
}

/**
 * Grants decide who receives a credential, so a file another account could
 * have written is not trusted: it must be a regular, singly linked file owned
 * by this user with no group or other write bit. Anything else reads as "no
 * grants" (fail closed) with a fixed reason.
 */
export async function readGrants(home?: string): Promise<{ grants: SecretGrants; problem?: string }> {
  const path = grantsPath(home);
  let raw: string;
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.nlink !== 1 || info.size > GRANTS_MAX_BYTES) return { grants: {}, problem: 'grants.json is not a plain file' };
    if (process.platform !== 'win32') {
      const uid = process.getuid?.();
      if ((info.mode & 0o022) !== 0 || (uid !== undefined && info.uid !== uid)) {
        return { grants: {}, problem: 'grants.json is writable by another account; fix with chmod 600' };
      }
    }
    raw = await readFile(path, 'utf8');
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { grants: {} } : { grants: {}, problem: 'grants.json could not be read' };
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return { grants: {}, problem: 'grants.json is not valid JSON' }; }
  const body = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as { grants?: unknown }).grants
    : undefined;
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return { grants: {}, problem: 'grants.json has no grants map' };
  const grants: SecretGrants = {};
  for (const [name, list] of Object.entries(body)) {
    if (!isSecretName(name) || !Array.isArray(list)) continue;
    const grantees = [...new Set(list.filter(isGrantee))].sort();
    if (grantees.length > 0) grants[name] = grantees;
  }
  return { grants };
}

async function writeGrants(grants: SecretGrants, home?: string): Promise<void> {
  await ensureDir(home);
  const sorted = Object.fromEntries(Object.keys(grants).sort().map(name => [name, grants[name]!]));
  const path = grantsPath(home);
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify({ version: 1, grants: sorted }, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, path);
}

function checked(name: string, grantee: string): void {
  if (!isSecretName(name)) throw new Error('Secret names look like OPENAI_API_KEY: capitals, digits and underscores.');
  if (!isGrantee(grantee)) throw new Error('A grantee is lane:<id>, connector:<id> or reader:<pool>.<kind>.');
}

/** Grant `grantee` the use of `name`. Returns false when it already had it. */
export async function grantSecret(name: string, grantee: string, home?: string): Promise<boolean> {
  checked(name, grantee);
  const { grants, problem } = await readGrants(home);
  if (problem !== undefined) throw new Error(problem);
  if (grants[name]?.includes(grantee)) return false;
  grants[name] = [...(grants[name] ?? []), grantee].sort();
  await writeGrants(grants, home);
  return true;
}

/** Remove a grant. Returns false when there was none. */
export async function revokeSecret(name: string, grantee: string, home?: string): Promise<boolean> {
  checked(name, grantee);
  const { grants, problem } = await readGrants(home);
  if (problem !== undefined) throw new Error(problem);
  if (!grants[name]?.includes(grantee)) return false;
  const rest = grants[name].filter(entry => entry !== grantee);
  if (rest.length > 0) grants[name] = rest; else delete grants[name];
  await writeGrants(grants, home);
  return true;
}

/** Append one injection record. A failed append throws: an injection that cannot be recorded does not happen. */
export async function appendSecretAudit(row: SecretAuditRow, home?: string): Promise<void> {
  await ensureDir(home);
  const line: SecretAuditRow = { name: row.name, grantee: row.grantee, ts: row.ts, into: row.into, backend: row.backend };
  await appendFile(auditPath(home), `${JSON.stringify(line)}\n`, { mode: 0o600 });
}

/** The newest injection time per secret name, from the tail of the audit log. */
export async function lastUsed(home?: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  let text: string;
  try {
    const handle = await open(auditPath(home), 'r');
    try {
      const { size } = await handle.stat();
      const length = Math.min(size, AUDIT_TAIL_BYTES);
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, size - length);
      text = buffer.toString('utf8');
    } finally {
      await handle.close();
    }
  } catch {
    return out;
  }
  for (const line of text.split('\n')) {
    try {
      const row = JSON.parse(line) as Partial<SecretAuditRow>;
      if (isSecretName(row.name) && typeof row.ts === 'string' && (out[row.name] === undefined || row.ts > out[row.name]!)) out[row.name] = row.ts;
    } catch {
      /* a partial first line of the tail, or a blank line */
    }
  }
  return out;
}
