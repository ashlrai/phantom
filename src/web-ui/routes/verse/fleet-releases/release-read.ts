import { formatRelative } from '../verse-model.js';
import type { releaseChainQuery } from '../sections/release-chain-query.js';
import { boundedErrorMessage } from '../../../../core/util/errors.js';

type ReleaseData = Awaited<ReturnType<(typeof releaseChainQuery)['fetch']>>;
type Release = NonNullable<NonNullable<ReleaseData>['release']>;

export interface ReleaseReadState {
  release: Release | undefined;
  failureNote: string | null;
  log: string;
}

/** What the Release card shows; a failed refresh keeps the last good reading. */
export function releaseReadState(input: {
  status: string;
  data: unknown;
  error: unknown;
  updatedAt: number | undefined;
  nowMs: number;
}): ReleaseReadState {
  const data = input.data as ReleaseData | undefined;
  const release = data?.release;
  const failed = input.status === 'error';
  if (failed && !data) return { release: undefined, failureNote: null, log: 'Log unavailable: release status could not be fetched.' };
  if (!data && (input.status === 'idle' || input.status === 'loading')) return { release: undefined, failureNote: null, log: 'Loading release log…' };
  const log = release?.autorun.log || 'Log unknown: no local log was recorded.';
  if (!failed) return { release, failureNote: null, log };
  const at = input.updatedAt;
  const age = typeof at === 'number' && Number.isFinite(at) && Number.isFinite(new Date(at).getTime())
    ? formatRelative(new Date(at).toISOString(), input.nowMs)
    : '';
  const shown = age ? `showing data from ${age}` : 'showing older data';
  return { release, failureNote: `Last refresh failed: ${boundedErrorMessage(input.error)} · ${shown}`, log };
}
