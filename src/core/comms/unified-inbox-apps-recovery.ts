/** Installs the apps-recovery source into the unified inbox. Imported (for its
 * side effect) only by the CLI, web and MCP entry points, never from the
 * Tier-1 authority closure, so the closure stays free of `fleet/apps-*`. */
import { readAppsRecoveryInvocations } from '../fleet/apps-recovery-invocations.js';
import { appsRecoveryVerdict } from '../fleet/apps-recovery-verdict.js';
import { installAppsRecoverySource } from './unified-inbox.js';

installAppsRecoverySource({ read: readAppsRecoveryInvocations, verdict: appsRecoveryVerdict });
