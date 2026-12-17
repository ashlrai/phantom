import { createRequire } from 'node:module';
import { isAbsolute } from 'node:path';
import type * as ZodNs from 'zod';
import type { AshlrConfig } from '../../types.js';

// zod costs ~250ms and ~95 modules to import, and config.ts sits on every CLI
// command's startup path. Load it on first validation (only when a config has a
// `usage` block) instead of at import time.
const require = createRequire(import.meta.url);

function buildLiveSourcesSchema(z: typeof ZodNs) {
  const path = z.string().max(4096).refine(v => isAbsolute(v) && !/[\0\r\n]/.test(v));
  return z.object({
    codexCmpHome: path.optional(), codexPersonalHome: path.optional(), accountsRoot: path.optional(),
    codexSeatMap: z.record(z.string().min(1).max(256), z.enum(['codex-personal', 'codex-cmp'])).optional(),
    operatorPageFallback: z.boolean().optional(),
    antigravityModel: z.string().trim().min(1).max(120).regex(/^[A-Za-z0-9][A-Za-z0-9 ()_-]*$/).optional(),
    anthropicCost: z.object({
      adminKeyHandle: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/),
      creditUsd: z.number().finite().positive(),
      windowStart: z.string().datetime().refine(v => v.endsWith('T00:00:00.000Z') || v.endsWith('T00:00:00Z')),
      expiresAt: z.string().datetime().optional(),
    }).strict().optional(),
  }).strict().transform(({ codexCmpHome, codexPersonalHome, codexSeatMap, ...config }) => ({
    ...config,
    ...(codexPersonalHome && codexPersonalHome !== codexCmpHome ? { codexPersonalHome } : {}),
    ...(codexSeatMap ? { codexSeatMap: Object.fromEntries(
      Object.entries(codexSeatMap).filter((entry): entry is [string, 'codex-personal'] => entry[1] === 'codex-personal'),
    ) } : {}),
  }));
}

export type LiveSourcesConfig = ZodNs.infer<ReturnType<typeof buildLiveSourcesSchema>>;

let schema: ReturnType<typeof buildLiveSourcesSchema> | undefined;
export function parseLiveSources(value: unknown): ReturnType<ReturnType<typeof buildLiveSourcesSchema>['safeParse']> {
  schema ??= buildLiveSourcesSchema(require('zod') as typeof ZodNs);
  return schema.safeParse(value);
}
export function liveSourceOptions(cfg: AshlrConfig, env: NodeJS.ProcessEnv = process.env): LiveSourcesConfig {
  const parsed = parseLiveSources(cfg.usage?.liveSources);
  const config = parsed.success ? parsed.data : {};
  return { ...config,
    codexPersonalHome: env.PHANTOM_SENSOR_CODEX_PERSONAL_HOME ?? config.codexPersonalHome,
    accountsRoot: env.PHANTOM_RESOURCE_LIVE_ACCOUNTS_ROOT ?? config.accountsRoot };
}
