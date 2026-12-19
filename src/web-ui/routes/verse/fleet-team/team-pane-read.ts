import { formatRelative } from '../verse-model.js';

export interface TeamPaneReadState {
  show: 'data' | 'error-only' | 'loading';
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

/** Decide what the Team pane shows; a failed refresh keeps the last reading. */
export function teamPaneReadState(input: {
  status: string;
  hasData: boolean;
  error: unknown;
  updatedAt: number | null | undefined;
  nowMs: number;
}): TeamPaneReadState {
  const failed = input.status === 'error';
  if (!input.hasData) return failed ? { show: 'error-only', failureNote: errorMessage(input.error) } : { show: 'loading', failureNote: null };
  if (!failed) return { show: 'data', failureNote: null };
  const at = input.updatedAt;
  const valid = typeof at === 'number' && Number.isFinite(at) && Number.isFinite(new Date(at).getTime());
  const shown = valid ? `showing data from ${formatRelative(new Date(at).toISOString(), input.nowMs)}` : 'showing older data';
  return { show: 'data', failureNote: `Last refresh failed: ${errorMessage(input.error)} · ${shown}` };
}
