/** Node-side reader for GET /api/verse/resources/models (see model-pools-types.ts). Never throws. */
import { join } from 'node:path';
import { readStateJson } from './provider-resources.js';
import { buildModelPools, type ModelPoolsView } from './model-pools-types.js';

export function modelPoolsPaths(runsDir: string): { catalog: string; routing: string } {
  return { catalog: join(runsDir, 'state', 'model-catalog.json'), routing: join(runsDir, 'state', 'model-routing.json') };
}

export async function readModelPools(runsDir: string, nowMs = Date.now()): Promise<ModelPoolsView> {
  const paths = modelPoolsPaths(runsDir);
  const [catalog, routing] = await Promise.all([readStateJson(paths.catalog).catch(() => null), readStateJson(paths.routing).catch(() => null)]);
  return buildModelPools(catalog, routing, nowMs);
}
