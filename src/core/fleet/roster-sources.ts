/**
 * Agent-roster probe source ids — pure data shared by the live roster collector
 * (agent-roster.ts), the MCP tool input schema (mcp-native.ts) and the fleet
 * surfaces. Kept dependency-free so a tools/list enum can name the closed set
 * without importing the probe graph (exec probes, bus stores, zod identities).
 */
export const ROSTER_SOURCES = [
  'phantom',
  'devin-cloud',
  'devin-desktop',
  'codex',
  'claude',
  'cursor',
  'grok',
  'ollama',
  'omlx',
] as const;
export type RosterSourceId = (typeof ROSTER_SOURCES)[number];
