/**
 * Agent Bus v2 shared literal constants — pure data with no imports, so tool
 * input schemas (mesh-input-schema.ts) and other light consumers can name the
 * closed provider set and read bound without loading the zod schema graph
 * (bus-v2-schema.ts re-exports both).
 */
export const BUS_READ_CONTAINS_MAX = 512;

export const PROVIDERS = [
  'grokbot', 'openai-dot', 'codex-cmp', 'codex-personal', 'devin',
  'cursor-cloud', 'claude', 'glm', 'stacksync', 'local',
] as const;
