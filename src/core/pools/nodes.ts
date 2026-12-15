import { join } from 'node:path';
import { z } from 'zod';
import { isCanonicalIsoTimestamp } from '../usage/resource-usage-types.js';
import { scrubSecrets } from '../util/scrub.js';
import { assertPoolDirectory, poolsDirectory, readPoolFile } from './files.js';

export const metadataName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,99}$/)
  .refine(name => scrubSecrets(name) === name);
const safeNameList = z.array(metadataName).max(256);
const isoTime = z.string().refine(isCanonicalIsoTimestamp);
const loginSchema = z.object({ site: z.string().regex(/^[a-z0-9][a-z0-9.-]{0,252}$/), verifiedAt: isoTime }).strict();
export const poolNodeSchema = z.object({
  node: metadataName,
  kind: z.enum(['mac', 'box', 'agent-env', 'remote']),
  reach: z.enum(['local', 'ssh', 'tailscale', 'agent-bus']),
  logins: z.array(loginSchema).max(128),
  clis: safeNameList,
  secrets: safeNameList,
  load: z.object({ load1: z.number().nonnegative().nullable(), loadMax: z.number().positive() }).strict(),
  health: z.unknown().optional(),
}).strict();

export type PoolNode = z.infer<typeof poolNodeSchema>;
const inventorySchema = z.object({ schema: z.literal('pool-nodes.v1'), nodes: z.array(poolNodeSchema).max(128) }).strict();
export type PoolNodeInventory = z.infer<typeof inventorySchema>;
export function readPoolNodes(home: string): PoolNodeInventory {
  const directory = poolsDirectory(home);
  assertPoolDirectory(directory);
  const raw = readPoolFile(join(directory, 'nodes.json'));
  return raw === undefined ? { schema: 'pool-nodes.v1', nodes: [] } : inventorySchema.parse(JSON.parse(raw));
}
