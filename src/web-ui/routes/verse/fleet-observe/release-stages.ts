import type { ReleaseStage } from '../../../../core/observe/types.js';

export interface ReleaseSummary {
  text: string;
  tone: 'ok' | 'blocked' | 'unknown';
  blockedId: string | null;
}

/** One line saying where the release stands, so the stage list need not be read. */
export function summarizeReleaseStages(stages: readonly ReleaseStage[], graphReason: string | null): ReleaseSummary {
  if (stages.length === 0) {
    return { text: graphReason ?? 'Release stages could not be read.', tone: 'unknown', blockedId: null };
  }
  const blocked = stages.filter((stage) => stage.state === 'blocked');
  const first = blocked[0];
  if (first) {
    const detail = first.detail ? `: ${first.detail}` : '';
    const more = blocked.length > 1 ? ` (+${blocked.length - 1} more blocked)` : '';
    return { text: `Blocked at ${first.label}${detail}${more}`, tone: 'blocked', blockedId: first.id };
  }
  const ok = stages.filter((stage) => stage.state === 'ok').length;
  if (ok === stages.length) return { text: `All ${ok} stages ok`, tone: 'ok', blockedId: null };
  return { text: `${ok} of ${stages.length} stages ok · ${stages.length - ok} unknown`, tone: 'unknown', blockedId: null };
}
