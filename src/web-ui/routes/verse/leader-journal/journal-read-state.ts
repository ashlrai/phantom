import { formatRelative } from '../verse-model.js';

export interface JournalReadState {
  show: 'data' | 'error-only' | 'loading' | 'not-landed';
  failureNote: string | null;
}

const MAX_MESSAGE = 200;

function errorMessage(error: unknown): string {
  let text: string;
  try {
    text = error instanceof Error ? error.message : String(error);
  } catch {
    text = 'unknown error';
  }
  return text.length > MAX_MESSAGE ? `${text.slice(0, MAX_MESSAGE - 1)}…` : text;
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
  if (failed && !input.hasData) return { show: 'error-only', failureNote: errorMessage(input.error) };
  if (input.hasData) {
    if (!failed) return { show: 'data', failureNote: null };
    const at = input.updatedAt;
    const age = typeof at === 'number' && Number.isFinite(at) && Number.isFinite(new Date(at).getTime())
      ? formatRelative(new Date(at).toISOString(), input.nowMs)
      : '';
    const shown = age ? `showing data from ${age}` : 'showing older data';
    return { show: 'data', failureNote: `Last refresh failed: ${errorMessage(input.error)} · ${shown}` };
  }
  return { show: 'loading', failureNote: null };
}

/** Keep the last fleet-runs reading even when a later refresh failed. */
export function keptRuns<T>(_status: string, data: T | undefined): T | null {
  return data ?? null;
}
