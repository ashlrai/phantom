import type { ObserveSnapshot, SessionDetail } from '../../../../core/observe/types.js';
import { apiGet } from '../../../data/client.js';
import type { QueryDef } from '../../../data/queries.js';

export const observeQuery: QueryDef<ObserveSnapshot> = {
  key: 'verse-observe',
  fetch: (signal) => apiGet<ObserveSnapshot>('/api/verse/observe', signal),
};
