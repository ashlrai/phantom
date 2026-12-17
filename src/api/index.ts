/**
 * api/index.ts — the root entry of @ashlr/phantom (M33).
 *
 * `import { loadConfig, recall, … } from '@ashlr/phantom'` — the curated core
 * surface plus the public types. Plugin authors import from
 * '@ashlr/phantom/plugin' instead (see ./plugin.ts).
 */

export * from './core.js';
export type * from './types.js';
export { createGithubWebhookHandler } from './github-webhook.js';
