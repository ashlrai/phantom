/**
 * The worklog feed's kinds, with no imports: the web UI loads this at runtime,
 * so it must evaluate in a browser. worklog.ts (which reads files) re-exports it.
 */

/** Feed kinds in display order. A PR opening and a plain finish are both `finished`; a failed exit is an `incident`. */
export const WORKLOG_KINDS = ['merged', 'launched', 'finished', 'empty', 'leader', 'incident'] as const;
export type WorklogKind = typeof WORKLOG_KINDS[number];
