import { formatRelative } from '../verse-model.js';
import { boundedErrorMessage } from '../../../../core/util/errors.js';

export interface TeamPaneReadState {
  show: 'data' | 'error-only' | 'loading';
  failureNote: string | null;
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
  if (!input.hasData) return failed ? { show: 'error-only', failureNote: boundedErrorMessage(input.error) } : { show: 'loading', failureNote: null };
  if (!failed) return { show: 'data', failureNote: null };
  const at = input.updatedAt;
  const valid = typeof at === 'number' && Number.isFinite(at) && Number.isFinite(new Date(at).getTime());
  const shown = valid ? `showing data from ${formatRelative(new Date(at).toISOString(), input.nowMs)}` : 'showing older data';
  return { show: 'data', failureNote: `Last refresh failed: ${boundedErrorMessage(input.error)} · ${shown}` };
}
