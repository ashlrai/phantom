/**
 * The shared queue/status.json read for fleet report commands
 * (fleet starved, lane-share, trim, admission --details, shed-plan,
 * lane-starve and launchable — the same projection `phm fleet unfed`
 * already serves through unfed-read.ts).
 *
 * Every one of those commands answers entirely from the dispatcher's status
 * document, so a read failure is the whole report — and the failure kinds
 * mean different things to the operator: ENOENT means no dispatcher has
 * published a status on this machine (the community first-run case), any
 * other read error means the file exists but cannot be read, and a JSON or
 * shape failure means it is not a dispatchd status document. Collapsing all
 * three into one content-free error leaves a first-time user guessing; the
 * classified message names the probed path and the no-fleet fix, the same
 * wording unfed prints, so the commands can never disagree.
 *
 * Read-only: the caller's reader is the only filesystem operation, and the
 * error text never echoes file contents or the thrown error's message —
 * an unreadable status may itself carry secrets-shaped data.
 */

/** Why a queue/status.json read failed, in the order a caller should explain it. */
export type QueueStatusFailure = 'missing' | 'unreadable' | 'invalid';

export type QueueStatusRead =
  | { ok: true; status: unknown }
  | { ok: false; failure: QueueStatusFailure };

export type QueueStatusReport<T> =
  | { ok: true; report: T }
  | { ok: false; failure: QueueStatusFailure };

/**
 * Read and JSON-parse the status document through the caller's reader.
 * ENOENT — the file or a parent directory does not exist — is 'missing';
 * every other reader failure is 'unreadable'; a parse failure is 'invalid'.
 * Shape validation stays with the caller's projection: a document that
 * parses but is not a dispatchd status fails there as 'invalid' too, through
 * readQueueStatusReport's project boundary.
 */
export async function readQueueStatusDocument(
  path: string,
  read: (path: string) => Promise<string>,
): Promise<QueueStatusRead> {
  let text: string;
  try {
    text = await read(path);
  } catch (error) {
    return { ok: false, failure: (error as NodeJS.ErrnoException | null)?.code === 'ENOENT' ? 'missing' : 'unreadable' };
  }
  try {
    return { ok: true, status: JSON.parse(text) as unknown };
  } catch {
    return { ok: false, failure: 'invalid' };
  }
}

/**
 * readQueueStatusDocument plus the caller's projection in one boundary: the
 * projection sees only a parsed document, and its throw — the status-shape
 * validators every fleet report applies — classifies as 'invalid' rather
 * than escaping as an unclassified failure. Async projections are awaited,
 * so a report that needs a second read (fleet starved's lanes snapshot)
 * keeps it inside the same boundary.
 */
export async function readQueueStatusReport<T>(
  path: string,
  read: (path: string) => Promise<string>,
  project: (status: unknown) => T | Promise<T>,
): Promise<QueueStatusReport<T>> {
  const doc = await readQueueStatusDocument(path, read);
  if (!doc.ok) return doc;
  try {
    return { ok: true, report: await project(doc.status) };
  } catch {
    return { ok: false, failure: 'invalid' };
  }
}

/**
 * The status document's `lanes` map, or null when the parsed value is not a
 * dispatchd status shape. Every lane report validates the same rule — the
 * document is an object carrying a non-array `lanes` object — so the check
 * lives here once instead of being re-spelled per command. Per-lane field
 * validation stays with each projection: a lane row of any shape is the
 * caller's evidence to judge, never this helper's to reject.
 */
export function queueStatusLanes(status: unknown): Record<string, unknown> | null {
  if (typeof status !== 'object' || status === null || Array.isArray(status)) return null;
  const lanes = (status as Record<string, unknown>)['lanes'];
  return typeof lanes === 'object' && lanes !== null && !Array.isArray(lanes)
    ? lanes as Record<string, unknown> : null;
}

/**
 * The operator-facing sentence for a classified failure, naming the exact
 * path probed. `command` is the phm spelling (`phm fleet starved`) so the
 * no-fleet fix reads as a runnable next step — the same sentence
 * `phm fleet unfed` prints for its own missing status.
 */
export function queueStatusFailureMessage(command: string, path: string, failure: QueueStatusFailure): string {
  if (failure === 'missing') {
    return `No dispatcher status at ${path}: this machine has no fleet publishing queue/status.json. `
      + `${command} reads the local dispatcher's live state — run it on a node running the fleet, or set ASHLR_RUNS_DIR to a runs root that has one.`;
  }
  if (failure === 'unreadable') return `Cannot read queue status: ${path} exists but cannot be read.`;
  return `Cannot read queue status: ${path} is not a valid dispatchd status document.`;
}
