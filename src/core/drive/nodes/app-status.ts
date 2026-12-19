const appIds = new Set([
  'phantom', 'claude', 'codex', 'chatgpt', 'cursor', 'grok', 'devin', 'safari',
  'claude-duet', 'slack', 'chrome', 'lm-studio', 'ollama', 'docker',
]);

export interface NodeAppStatus { id: string; launchedByPhantom: boolean; idleSeconds: number | null }

export function isNodeAppList(value: unknown): value is NodeAppStatus[] {
  return Array.isArray(value) && value.length <= appIds.size && new Set(value.map(row => row?.id)).size === value.length &&
    value.every(row => row && Object.keys(row).sort().join() === 'id,idleSeconds,launchedByPhantom' && appIds.has(row.id) &&
      typeof row.launchedByPhantom === 'boolean' && (row.idleSeconds === null || Number.isSafeInteger(row.idleSeconds) && row.idleSeconds >= 0));
}

export function nodeAppsText(apps: NodeAppStatus[]): string {
  return apps.map(app => {
    const owner = app.launchedByPhantom ? ' (Phantom-launched)' : '';
    const idle = app.idleSeconds === null ? '' : ` idle ${app.idleSeconds}s`;
    return `${app.id}${owner}${idle}`;
  }).join(', ') || 'none';
}
