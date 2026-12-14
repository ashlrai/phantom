/**
 * Verse operator preferences — `<verse root>/preferences.json` (default
 * `~/.ashlr/verse/preferences.json`, 0600 inside a 0700 directory).
 *
 * What lives here is deliberately SMALL and STANDING: choices the operator made
 * once and expects every future session to honour.
 *
 *   seats.<seatId>.contextMode   default context mode for NEW sessions on a seat
 *   memory.enabled               shared project memory, globally (default ON)
 *   memory.disabledProjects      canonical project paths that opted out
 *
 * Nothing here is consulted by a RUNNING session. A session pins its mode and
 * whether it was offered memory at creation (session.contextMode,
 * session.memoryEnabled, launch.memory), so flipping a preference can never
 * silently change what an in-flight conversation can reach or what it costs.
 *
 * HONESTY / SAFETY RULES
 *  - Absent means default. A seat set back to `standard` is REMOVED rather than
 *    stored, so the file only ever records a deviation from the default.
 *  - Load is TOTAL: a missing, unreadable, oversized or hand-mangled file yields
 *    the defaults (field by field — one bad seat entry does not discard the
 *    memory opt-outs). The server must boot on any file.
 *  - Update is STRICT: exactly one of the three `VersePreferencesUpdate` forms,
 *    no unknown keys, every value validated. A body can never change more than
 *    the operator clicked (types.ts `VersePreferencesUpdate`).
 *  - Writes are atomic (O_EXCL|O_NOFOLLOW temp, fchmod 0600, fsync, rename) and
 *    refuse to write through a symlinked directory.
 *
 * Spends nothing, reads no secrets, starts no process.
 */

import {
  type BigIntStats,
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve as resolvePath } from 'node:path';

import { assurePrivateStoragePath, trustAnchorFor } from '../util/private-storage.js';
import { physicalPath } from './path-guard.js';
import {
  VERSE_CONTEXT_MODES,
  type VerseContextMode,
  type VersePreferences,
  type VersePreferencesUpdate,
} from './types.js';

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * The error every V3.9 service module (preferences, project memory, handoff,
 * search, context fit) throws for a bad request.
 *
 * Shaped like session-engine's `VerseError` — same `code` vocabulary, same
 * status mapping — because verse-api maps errors by DUCK TYPE on `.code`, so a
 * throw from here becomes the contract's 400/413 with no extra wiring. It is a
 * separate class, not an import of `VerseError`, on purpose: these modules are
 * pure services and must not link against the session engine (and, through
 * it, every adapter) just to report a validation failure.
 */
export type VerseServiceErrorCode = 'VERSE_INVALID' | 'VERSE_TOO_LARGE';

export class VerseServiceError extends Error {
  readonly code: VerseServiceErrorCode;
  readonly status: 400 | 413;

  constructor(code: VerseServiceErrorCode, message: string) {
    super(message);
    this.name = 'VerseServiceError';
    this.code = code;
    this.status = code === 'VERSE_TOO_LARGE' ? 413 : 400;
  }
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const VERSE_PREFERENCES_FILE = 'preferences.json';

/** A preferences file larger than this is not ours; treat it as absent. */
const MAX_PREFERENCES_BYTES = 256 * 1024;
/** Registry bounds — a blast radius for a runaway client, not a UI limit. */
export const VERSE_PREFERENCES_MAX_SEATS = 500;
export const VERSE_PREFERENCES_MAX_DISABLED_PROJECTS = 1000;
/** Same spelling rule the seat catalog uses for ids (`local:qwen3:ctx64k`, `codex-personal`). */
const SEAT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/+-]{0,199}$/;
const MAX_PATH_CHARS = 4096;

/** The Verse store root every service module defaults to (same as the session engine). */
export function defaultVerseRoot(): string {
  // Re-resolved per call so a relocated HOME (tests) is honoured.
  return join(homedir(), '.ashlr', 'verse');
}

export function defaultVersePreferences(): VersePreferences {
  return { version: 1, seats: {}, memory: { enabled: true, disabledProjects: [] } };
}

// ---------------------------------------------------------------------------
// Private-file primitives (shared with project-memory.ts)
// ---------------------------------------------------------------------------

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * mkdir -p with 0700 on every directory we CREATE, then refuse to proceed if
 * the final directory is a symlink or is not ours. Pre-existing ancestors are
 * left alone (they may legitimately be the operator's).
 */
export function ensurePrivateDirectory(path: string): void {
  const created = mkdirSync(path, { recursive: true, mode: 0o700 }) !== undefined;
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`refusing to use ${path}: not a real directory`);
  }
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new Error(`refusing to use ${path}: owned by another user`);
  }
  if (process.platform === 'win32') securePrivateDirectoryOnWindows(path, created);
}

/**
 * Access-list shapes that only mean "not yet made private" — inherited from the
 * parent, or carrying extra entries. Everything else (another owner, a link or
 * reparse point, an untrusted ancestor, an explicit deny) is never rewritten.
 */
const REPAIRABLE_WINDOWS_DACL = new Set([
  'dacl-not-protected', 'inherited-ace', 'unexpected-ace-count',
  'missing-or-duplicate-principal', 'wrong-rights', 'wrong-flags',
]);
const securedWindowsDirectories = new Set<string>();

/**
 * Windows has no mode bits: `mkdir(…, 0o700)` leaves a directory inheriting its
 * parent's ACL, which every strict private-path check (`inspect-existing`)
 * then refuses with `dacl-not-protected` — so the fleet bus, and asks answered
 * through it, could never write. Give the directory the same private ACL
 * `chmod 700` gives on macOS (this user + SYSTEM, full control, protected).
 * The inspection verifies ownership first, so a directory owned by anyone
 * else is never touched. Best effort: on failure the strict checks downstream
 * still refuse, exactly as before. Once per directory per process.
 *
 * A directory this call just created is secured against its parent with the
 * private-storage helper. icacls is only the fallback: on a temp directory it
 * can sit until its own timeout. A pre-existing directory still uses the
 * profile-anchored inspection.
 */
function securePrivateDirectoryOnWindows(path: string, created: boolean): void {
  if (securedWindowsDirectories.has(path)) return;
  // Secure a directory this process just created against its parent before
  // icacls or a profile-anchored walk. icacls on a temp directory can sit
  // until its own timeout, and the profile walk crosses Temp and fails.
  if (created) {
    const parent = dirname(path);
    if (parent !== path && assurePrivateStoragePath(path, 'directory', 'secure-created', { anchorPath: parent }).ok) {
      securedWindowsDirectories.add(path);
      return;
    }
    if (lockDownFreshWindowsDirectory(path)) {
      securedWindowsDirectories.add(path);
      return;
    }
  }
  const options = { anchorPath: trustAnchorFor(path) };
  const seen = assurePrivateStoragePath(path, 'directory', 'inspect-existing', options);
  const secured = seen.ok || (REPAIRABLE_WINDOWS_DACL.has(seen.reason)
    && assurePrivateStoragePath(path, 'directory', 'secure-created', options).ok);
  if (secured) securedWindowsDirectories.add(path);
}

/** System tools by absolute path, never through PATH. */
function windowsSystemTool(name: string): string | null {
  const root = process.env.SystemRoot;
  return root && isAbsolute(root) ? join(root, 'System32', name) : null;
}

let windowsUserSid: string | null | undefined;
/** This user's SID ("S-1-5-21-…"), read once from `whoami /user`. */
function currentWindowsUserSid(): string | null {
  if (windowsUserSid !== undefined) return windowsUserSid;
  const whoami = windowsSystemTool('whoami.exe');
  const out = whoami ? spawnSync(whoami, ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true, timeout: 10_000 }) : null;
  windowsUserSid = out?.status === 0 ? parseWhoamiUserSid(out.stdout) : null;
  return windowsUserSid;
}

/** PURE: the SID from `whoami /user /fo csv /nh` (`"host\user","S-1-5-21-…"`). */
export function parseWhoamiUserSid(output: string): string | null {
  const sid = /"(S-1-5-[0-9-]+)"\s*$/m.exec(output.trim())?.[1];
  return sid ?? null;
}

/** Identity of one directory, from lstat. A symlink or a missing path is not one. */
export interface DirectoryIdentity {
  dev: bigint;
  ino: bigint;
}

export function readDirectoryIdentity(path: string): DirectoryIdentity | null {
  try {
    const stat = lstatSync(path, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    return { dev: stat.dev, ino: stat.ino };
  } catch {
    return null;
  }
}

/** True when both stats name the same directory and neither side was replaced. */
export function sameDirectoryIdentity(before: DirectoryIdentity | null, after: DirectoryIdentity | null): boolean {
  return before !== null && after !== null && before.dev === after.dev && before.ino === after.ino;
}

/**
 * icacls arguments for a freshly created directory. `/L` makes icacls act on
 * the path itself, so a symlink swapped in after the lstat is not followed.
 */
export function freshWindowsDirectoryIcaclsArgs(path: string, userSid: string): string[] {
  return [path, '/L', '/inheritance:r', '/grant:r', `*${userSid}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '/q'];
}

/** icacls `/save` of the same path. `/L` again, so the readback cannot follow a swapped link. */
export function saveWindowsDirectoryIcaclsArgs(path: string, saved: string): string[] {
  return [path, '/L', '/save', saved, '/q'];
}

/**
 * The private ACL `secure-created` writes, applied with icacls: inheritance
 * removed, then full control (inherited by children) for this user and SYSTEM.
 * `/grant:r` only replaces the entries it names, so an explicit entry already
 * on the new directory (an elevated token's default DACL adds Administrators,
 * for one) would survive. The result is read back and accepted only when it is
 * exactly the private DACL; anything else falls through to the PowerShell
 * repair, which rebuilds the list from nothing.
 *
 * Each icacls call is preceded by a fresh lstat. If the directory was replaced
 * by a symlink, the call is skipped. `/L` closes the remaining window: icacls
 * would otherwise follow that link into whatever it points at.
 */
function lockDownFreshWindowsDirectory(path: string): boolean {
  const sid = currentWindowsUserSid();
  const icacls = windowsSystemTool('icacls.exe');
  const identity = readDirectoryIdentity(path);
  if (!sid || !icacls || !sameDirectoryIdentity(identity, readDirectoryIdentity(path))) return false;
  const run = spawnSync(icacls, freshWindowsDirectoryIcaclsArgs(path, sid),
    { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
  if (run.status !== 0 || !sameDirectoryIdentity(identity, readDirectoryIdentity(path))) return false;
  const scratch = mkdtempSync(join(tmpdir(), 'ashlr-acl-'));
  try {
    const saved = join(scratch, 'acl');
    if (!sameDirectoryIdentity(identity, readDirectoryIdentity(path))) return false;
    const save = spawnSync(icacls, saveWindowsDirectoryIcaclsArgs(path, saved), { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
    return save.status === 0 && isExactPrivateDirectorySddl(readFileSync(saved, 'utf16le'), sid);
  } catch {
    return false;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * PURE: whether `icacls /save` output holds exactly the private directory DACL:
 * protected, with full control inherited by children for this user and SYSTEM
 * and no other entry.
 */
export function isExactPrivateDirectorySddl(saved: string, userSid: string): boolean {
  const dacl = /^D:([A-Z]*)((?:\([^)]*\))*)\s*$/m.exec(saved);
  if (!dacl || !dacl[1]!.includes('P')) return false;
  const aces = dacl[2]!.match(/\([^)]*\)/g) ?? [];
  const expected = new Set([`(A;OICI;FA;;;${userSid})`, '(A;OICI;FA;;;SY)']);
  return aces.length === expected.size && aces.every((ace) => expected.delete(ace));
}

/**
 * Create-exclusive temp file beside the target (O_NOFOLLOW), write, fchmod
 * 0600, fsync, rename over the target. The temp name starts with `.` and ends
 * with `.tmp` so directory listings can skip an orphan from a crash.
 */
export function writePrivateFileAtomic(target: string, content: string): void {
  const temp = join(dirname(target), `.${basename(target)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  const noFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
  const fd = openSync(temp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow, 0o600);
  let published = false;
  try {
    const bytes = Buffer.from(content, 'utf8');
    let offset = 0;
    while (offset < bytes.length) {
      const written = writeSync(fd, bytes, offset, bytes.length - offset, offset);
      if (written <= 0) throw new Error('verse private write made no progress');
      offset += written;
    }
    fchmodSync(fd, 0o600);
    fsyncSync(fd);
    // rename() replaces a symlink at the target NAME (the file it pointed at
    // is never written), so a planted link cannot redirect this write. A
    // directory there is refused up front so the error names the real problem.
    let existing: ReturnType<typeof lstatSync> | null = null;
    try { existing = lstatSync(target); } catch { existing = null; }
    if (existing && !existing.isFile() && !existing.isSymbolicLink()) {
      throw new Error(`refusing to replace ${target}: not a regular file`);
    }
    renameSync(temp, target);
    published = true;
  } finally {
    closeSync(fd);
    if (!published) {
      try { rmSync(temp, { force: true }); } catch { /* best effort */ }
    }
  }
}

/**
 * Open `path` read-only without following a symlink at its name; null when it
 * cannot be opened that way. Where the platform has no O_NOFOLLOW (Windows),
 * the name is checked with lstat first, and the descriptor is kept only if it
 * is that same file (device and file id, compared as bigint because Windows
 * file ids exceed 2^53). A name that changed between the check and the open
 * therefore reads as absent, never as some other file's content.
 */
function openPrivateFileNoFollow(path: string): number | null {
  const noFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
  const nonBlock = typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0;
  let named: BigIntStats | null = null;
  if (noFollow === 0) {
    try {
      named = lstatSync(path, { bigint: true });
    } catch {
      return null;
    }
    // lstat reports a link as a link, so isFile() alone refuses symlinks too.
    if (!named.isFile()) return null;
  }
  let fd: number;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | noFollow | nonBlock);
  } catch {
    return null;
  }
  if (named === null) return fd;
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (opened.isFile() && opened.dev === named.dev && opened.ino === named.ino) return fd;
  } catch { /* an unidentifiable descriptor is refused below */ }
  closeSync(fd);
  return null;
}

/**
 * Read a regular file without following a symlink at its name, up to
 * `maxBytes`. Null when absent, not a regular file, or unreadable. `truncated`
 * says whether the file was longer than the cap. O_NONBLOCK: a FIFO planted at
 * the name opens at once (and is refused by the fstat check) instead of
 * blocking this synchronous open forever; regular files ignore the flag.
 */
export function readPrivateFileCapped(
  path: string,
  maxBytes: number,
): { text: string; bytes: number; mtimeMs: number; truncated: boolean } | null {
  const fd = openPrivateFileNoFollow(path);
  if (fd === null) return null;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return null;
    const want = Math.min(stat.size, maxBytes);
    const buffer = Buffer.alloc(want);
    let offset = 0;
    while (offset < want) {
      const read = readSync(fd, buffer, offset, want - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    const slice = buffer.subarray(0, offset);
    return {
      text: utf8Prefix(slice),
      bytes: stat.size,
      mtimeMs: stat.mtimeMs,
      truncated: stat.size > maxBytes,
    };
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/**
 * Same contract as readPrivateFileCapped but reads the LAST `maxBytes` of the
 * file — for append-only JSONL stores, where the newest records (the live
 * ones) are at the tail. `truncated` means older records were skipped; callers
 * parsing lines should discard the first line, which may be torn. One proof
 * byte before the window is read too: when it is '\n' the window opens on a
 * line boundary, the first line is complete, and the caller's discard keeps
 * it; any other proof byte still drops the partial prefix.
 */
export function readPrivateFileTailCapped(
  path: string,
  maxBytes: number,
): { text: string; bytes: number; mtimeMs: number; truncated: boolean } | null {
  const fd = openPrivateFileNoFollow(path);
  if (fd === null) return null;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return null;
    const want = Math.min(stat.size, maxBytes + 1);
    const start = stat.size - want;
    const buffer = Buffer.alloc(want);
    let offset = 0;
    while (offset < want) {
      const read = readSync(fd, buffer, offset, want - offset, start + offset);
      if (read <= 0) break;
      offset += read;
    }
    const slice = buffer.subarray(0, offset);
    return {
      text: utf8Prefix(slice),
      bytes: stat.size,
      mtimeMs: stat.mtimeMs,
      truncated: start > 0,
    };
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** Decode bytes, dropping a trailing partial UTF-8 sequence rather than emitting U+FFFD. */
export function utf8Prefix(bytes: Buffer): string {
  let end = bytes.length;
  // Walk back over at most 3 continuation bytes to the lead byte of the last char.
  let i = end - 1;
  let continuation = 0;
  while (i >= 0 && continuation < 4 && (bytes[i] & 0xc0) === 0x80) {
    i -= 1;
    continuation += 1;
  }
  if (i >= 0) {
    const lead = bytes[i];
    const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
    if (need > 1 && continuation + 1 < need) end = i;
  }
  return bytes.subarray(0, end).toString('utf8');
}

// ---------------------------------------------------------------------------
// Canonical project paths
// ---------------------------------------------------------------------------

/**
 * The spelling a project path is stored and compared under: absolute, symlinks
 * resolved when the directory exists (so `/tmp/x` and `/private/tmp/x` are one
 * project on macOS). Throws VERSE_INVALID for anything that is not an absolute
 * path — callers validate reachability with path-guard before they get here.
 */
export function canonicalProjectPath(projectPath: string): string {
  if (typeof projectPath !== 'string' || projectPath.length === 0) {
    throw new VerseServiceError('VERSE_INVALID', 'projectPath is required');
  }
  if (projectPath.length > MAX_PATH_CHARS) {
    throw new VerseServiceError('VERSE_INVALID', `projectPath must be at most ${MAX_PATH_CHARS} characters`);
  }
  if (projectPath.includes('\0')) {
    throw new VerseServiceError('VERSE_INVALID', 'projectPath must not contain NUL bytes');
  }
  const expanded = projectPath === '~' ? homedir() : projectPath.startsWith('~/') ? join(homedir(), projectPath.slice(2)) : projectPath;
  if (!isAbsolute(expanded)) {
    throw new VerseServiceError('VERSE_INVALID', 'projectPath must be an absolute path');
  }
  const lexical = resolvePath(expanded);
  return physicalPath(lexical) ?? lexical;
}

// ---------------------------------------------------------------------------
// Load
// ---------------------------------------------------------------------------

function isContextMode(value: unknown): value is VerseContextMode {
  return typeof value === 'string' && (VERSE_CONTEXT_MODES as readonly string[]).includes(value);
}

/** Field-by-field salvage of whatever is on disk. Never throws. */
function sanitizePreferences(raw: unknown): VersePreferences {
  const out = defaultVersePreferences();
  if (!isObject(raw)) return out;

  const seats = raw['seats'];
  if (isObject(seats)) {
    let kept = 0;
    for (const [seatId, entry] of Object.entries(seats)) {
      if (kept >= VERSE_PREFERENCES_MAX_SEATS) break;
      if (!SEAT_ID_RE.test(seatId) || !isObject(entry)) continue;
      const mode = entry['contextMode'];
      // Only a deviation from the default is worth keeping.
      if (isContextMode(mode) && mode !== 'standard') {
        out.seats[seatId] = { contextMode: mode };
        kept += 1;
      }
    }
  }

  const memory = raw['memory'];
  if (isObject(memory)) {
    if (typeof memory['enabled'] === 'boolean') out.memory.enabled = memory['enabled'];
    const disabled = memory['disabledProjects'];
    if (Array.isArray(disabled)) {
      const seen = new Set<string>();
      for (const item of disabled) {
        if (seen.size >= VERSE_PREFERENCES_MAX_DISABLED_PROJECTS) break;
        if (typeof item !== 'string' || item.length === 0 || item.length > MAX_PATH_CHARS) continue;
        if (item.includes('\0') || !isAbsolute(item)) continue;
        seen.add(item);
      }
      out.memory.disabledProjects = [...seen].sort();
    }
  }
  return out;
}

export function versePreferencesPath(root: string = defaultVerseRoot()): string {
  return join(root, VERSE_PREFERENCES_FILE);
}

/** The operator's preferences, or the defaults. Total: never throws. */
export function loadVersePreferences(root: string = defaultVerseRoot()): VersePreferences {
  const file = readPrivateFileCapped(versePreferencesPath(root), MAX_PREFERENCES_BYTES);
  if (!file || file.truncated) return defaultVersePreferences();
  try {
    return sanitizePreferences(JSON.parse(file.text) as unknown);
  } catch {
    return defaultVersePreferences();
  }
}

// ---------------------------------------------------------------------------
// Update
// ---------------------------------------------------------------------------

type ParsedUpdate =
  | { kind: 'seat'; seatId: string; contextMode: VerseContextMode }
  | { kind: 'memory'; memoryEnabled: boolean }
  | { kind: 'project'; projectPath: string; memoryEnabled: boolean };

function sameKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

/**
 * Validate an update body against EXACTLY one of the three forms. Exported so
 * the API can reject a malformed body before touching disk, with the same
 * wording this module would use.
 */
export function parseVersePreferencesUpdate(value: unknown): ParsedUpdate {
  if (!isObject(value)) {
    throw new VerseServiceError('VERSE_INVALID', 'preferences update must be a JSON object');
  }
  if (sameKeys(value, ['seatId', 'contextMode'])) {
    const seatId = value['seatId'];
    const mode = value['contextMode'];
    if (typeof seatId !== 'string' || !SEAT_ID_RE.test(seatId)) {
      throw new VerseServiceError('VERSE_INVALID', 'seatId must be a seat id');
    }
    if (!isContextMode(mode)) {
      throw new VerseServiceError('VERSE_INVALID', `contextMode must be one of: ${VERSE_CONTEXT_MODES.join(', ')}`);
    }
    return { kind: 'seat', seatId, contextMode: mode };
  }
  if (sameKeys(value, ['memoryEnabled'])) {
    if (typeof value['memoryEnabled'] !== 'boolean') {
      throw new VerseServiceError('VERSE_INVALID', 'memoryEnabled must be a boolean');
    }
    return { kind: 'memory', memoryEnabled: value['memoryEnabled'] };
  }
  if (sameKeys(value, ['projectPath', 'memoryEnabled'])) {
    const projectPath = value['projectPath'];
    if (typeof projectPath !== 'string') {
      throw new VerseServiceError('VERSE_INVALID', 'projectPath must be a string');
    }
    if (typeof value['memoryEnabled'] !== 'boolean') {
      throw new VerseServiceError('VERSE_INVALID', 'memoryEnabled must be a boolean');
    }
    return { kind: 'project', projectPath: canonicalProjectPath(projectPath), memoryEnabled: value['memoryEnabled'] };
  }
  throw new VerseServiceError(
    'VERSE_INVALID',
    'preferences update must be exactly one of {seatId, contextMode}, {memoryEnabled}, or {projectPath, memoryEnabled}',
  );
}

/**
 * Apply ONE validated change and persist atomically. Returns the full
 * preferences as stored. Throws VERSE_INVALID for a malformed update (nothing
 * is written) and VERSE_TOO_LARGE when a registry bound would be exceeded.
 */
export function updateVersePreferences(
  update: VersePreferencesUpdate,
  root: string = defaultVerseRoot(),
): VersePreferences {
  const parsed = parseVersePreferencesUpdate(update);
  const prefs = loadVersePreferences(root);

  switch (parsed.kind) {
    case 'seat': {
      if (parsed.contextMode === 'standard') {
        delete prefs.seats[parsed.seatId];
      } else {
        if (!(parsed.seatId in prefs.seats) && Object.keys(prefs.seats).length >= VERSE_PREFERENCES_MAX_SEATS) {
          throw new VerseServiceError('VERSE_TOO_LARGE', `at most ${VERSE_PREFERENCES_MAX_SEATS} seats can carry a preference`);
        }
        prefs.seats[parsed.seatId] = { contextMode: parsed.contextMode };
      }
      break;
    }
    case 'memory':
      prefs.memory.enabled = parsed.memoryEnabled;
      break;
    case 'project': {
      const set = new Set(prefs.memory.disabledProjects);
      if (parsed.memoryEnabled) {
        set.delete(parsed.projectPath);
      } else {
        if (!set.has(parsed.projectPath) && set.size >= VERSE_PREFERENCES_MAX_DISABLED_PROJECTS) {
          throw new VerseServiceError('VERSE_TOO_LARGE', `at most ${VERSE_PREFERENCES_MAX_DISABLED_PROJECTS} projects can opt out of memory`);
        }
        set.add(parsed.projectPath);
      }
      prefs.memory.disabledProjects = [...set].sort();
      break;
    }
  }

  ensurePrivateDirectory(root);
  // Stable key order so the file diffs cleanly and two equal states are byte-identical.
  const seats: VersePreferences['seats'] = {};
  for (const seatId of Object.keys(prefs.seats).sort()) seats[seatId] = prefs.seats[seatId];
  const stored: VersePreferences = {
    version: 1,
    seats,
    memory: { enabled: prefs.memory.enabled, disabledProjects: prefs.memory.disabledProjects },
  };
  writePrivateFileAtomic(versePreferencesPath(root), `${JSON.stringify(stored, null, 2)}\n`);
  return stored;
}

// ---------------------------------------------------------------------------
// Helpers the API resolves creation defaults through
// ---------------------------------------------------------------------------

/**
 * Should a NEW session on this project be offered shared memory? Global switch
 * AND not opted out. A path that cannot be canonicalised is treated as
 * disabled — never "enabled because we could not check".
 */
export function memoryEnabledFor(prefs: VersePreferences, projectPath: string): boolean {
  if (!prefs.memory.enabled) return false;
  let canonical: string;
  try {
    canonical = canonicalProjectPath(projectPath);
  } catch {
    return false;
  }
  return !prefs.memory.disabledProjects.includes(canonical);
}

/** The context mode a new session on this seat starts in. */
export function seatDefaultMode(prefs: VersePreferences, seatId: string): VerseContextMode {
  const mode = prefs.seats[seatId]?.contextMode;
  return isContextMode(mode) ? mode : 'standard';
}
