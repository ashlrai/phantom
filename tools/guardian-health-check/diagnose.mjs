// Read-only guardian health diagnostic. `diagnose` is pure: it judges evidence
// the caller collected, and any missing evidence is reported as "unknown",
// never guessed as healthy. `collect` only reads (status file mtime, log tail,
// `launchctl list <label>`); it never starts, stops or writes anything.
import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { statSync, openSync, readSync, closeSync } from 'node:fs';

export const DEFAULT_MAX_AGE_MINUTES = 15;
const TAIL_BYTES = 64 * 1024;
const TAIL_LINES = 200;
const ERROR_RE = /\b(error|exception|traceback|fatal|failed)\b/i;

/** @param {{statusMtimeMs?: number|null, loaded?: boolean|null, logLines?: string[]|null, now?: number, maxAgeMinutes?: number}} e */
export function diagnose(e) {
  const now = e.now ?? Date.now();
  const maxAgeMs = (e.maxAgeMinutes ?? DEFAULT_MAX_AGE_MINUTES) * 60_000;
  const checks = {};

  if (typeof e.statusMtimeMs !== 'number') {
    checks.status = { state: 'unknown', detail: 'status file missing or unreadable' };
  } else {
    const ageMinutes = Math.max(0, Math.round((now - e.statusMtimeMs) / 60_000));
    checks.status = now - e.statusMtimeMs > maxAgeMs
      ? { state: 'stale', ageMinutes, detail: `status last updated ${ageMinutes}m ago (limit ${e.maxAgeMinutes ?? DEFAULT_MAX_AGE_MINUTES}m)` }
      : { state: 'ok', ageMinutes, detail: `status updated ${ageMinutes}m ago` };
  }

  checks.service = typeof e.loaded === 'boolean'
    ? { state: e.loaded ? 'ok' : 'unloaded', detail: e.loaded ? 'service is loaded' : 'service is not loaded' }
    : { state: 'unknown', detail: 'service state could not be read' };

  if (!Array.isArray(e.logLines)) {
    checks.log = { state: 'unknown', detail: 'log missing or unreadable' };
  } else {
    const errors = e.logLines.filter((l) => ERROR_RE.test(l));
    checks.log = errors.length
      ? { state: 'errors', count: errors.length, last: errors[errors.length - 1].slice(0, 200), detail: `${errors.length} error line(s) in recent log` }
      : { state: 'ok', detail: 'no errors in recent log' };
  }

  const states = Object.values(checks).map((c) => c.state);
  const overall = states.some((s) => s === 'stale' || s === 'unloaded' || s === 'errors')
    ? 'unhealthy'
    : states.includes('unknown') ? 'unknown' : 'healthy';
  return { overall, checks };
}

function tailLines(file) {
  const size = statSync(file).size;
  const len = Math.min(size, TAIL_BYTES);
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n');
    // A tail that starts mid-file starts mid-line: drop that fragment so a cut
    // word (say "...terror" read as "error") is never judged as a log line.
    if (len < size) lines.shift();
    return lines.filter(Boolean).slice(-TAIL_LINES);
  } finally {
    closeSync(fd);
  }
}

/** Gather evidence; every failure becomes missing evidence (null). */
export function collect({ statusFile, logFile, label }) {
  const evidence = { statusMtimeMs: null, loaded: null, logLines: null };
  if (statusFile) { try { evidence.statusMtimeMs = statSync(statusFile).mtimeMs; } catch { /* unknown */ } }
  if (logFile) { try { evidence.logLines = tailLines(logFile); } catch { /* unknown */ } }
  if (label) {
    try {
      execFileSync('launchctl', ['list', label], { stdio: 'ignore', timeout: 5000 });
      evidence.loaded = true;
    } catch (err) {
      // launchctl exits non-zero when the label is not loaded; a missing
      // binary or timeout is missing evidence, not proof of "unloaded".
      evidence.loaded = err && typeof err.status === 'number' ? false : null;
    }
  }
  return evidence;
}

export function check(input) {
  const maxAge = input.maxAgeMinutes === undefined ? undefined : Number(input.maxAgeMinutes);
  return diagnose({ ...collect(input), maxAgeMinutes: Number.isFinite(maxAge) && maxAge > 0 ? maxAge : undefined });
}

