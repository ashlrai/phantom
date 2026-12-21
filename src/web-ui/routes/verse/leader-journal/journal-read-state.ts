import { formatRelative } from '../verse-model.js';
import { boundedErrorMessage } from '../../../../core/util/errors.js';

export interface JournalReadState {
  show: 'data' | 'error-only' | 'loading' | 'not-landed';
  failureNote: string | null;
}

/** Decide what the journal pane shows; a failed refresh keeps the last reading. */
export function journalReadState(input: {
  status: string;
  hasData: boolean;
  dataIsNull: boolean;
  error: unknown;
  updatedAt: number | undefined;
  nowMs: number;
}): JournalReadState {
  if (input.dataIsNull) return { show: 'not-landed', failureNote: null };
  const failed = input.status === 'error';
  if (failed && !input.hasData) return { show: 'error-only', failureNote: boundedErrorMessage(input.error) };
  if (input.hasData) {
    if (!failed) return { show: 'data', failureNote: null };
    const at = input.updatedAt;
    const age = typeof at === 'number' && Number.isFinite(at) && Number.isFinite(new Date(at).getTime())
      ? formatRelative(new Date(at).toISOString(), input.nowMs)
      : '';
    const shown = age ? `showing data from ${age}` : 'showing older data';
    return { show: 'data', failureNote: `Last refresh failed: ${boundedErrorMessage(input.error)} · ${shown}` };
  }
  return { show: 'loading', failureNote: null };
}

/** Keep the last fleet-runs reading even when a later refresh failed. */
export function keptRuns<T>(_status: string, data: T | undefined): T | null {
  return data ?? null;
}
