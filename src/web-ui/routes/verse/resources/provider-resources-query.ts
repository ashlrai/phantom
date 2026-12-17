/** Shared query for GET /api/verse/resources/providers (no component code). */
import { optionalQuery } from '../command/surface-data.js';
import {
  narrowProviderResourcesView, PROVIDER_RESOURCES_PATH,
} from '../../../../core/resources/provider-resources-types.js';

/** The pool files refresh every 3–10 min; polling at 30 s keeps the dots honest without load. */
export const PROVIDER_RESOURCES_POLL_MS = 30_000;

export const providerResourcesQuery = optionalQuery(
  'verse-provider-resources', PROVIDER_RESOURCES_PATH, 'Provider resources', narrowProviderResourcesView,
);
