/**
 * tools/list input schema for the agent-mesh read — pure JSON-schema data.
 * Kept off mesh.ts so the MCP catalog can advertise it without loading the
 * zod + bus-store graph; mesh.ts imports the same constants for its runtime
 * validators so the wire contract and the advertised schema cannot drift.
 */
import { BUS_READ_CONTAINS_MAX, PROVIDERS } from './bus-constants.js';

export const MESH_STATUSES = ['active', 'idle', 'offline', 'unknown'] as const;
/** Same shape as v2 routing labels: printable ASCII, 1-128 chars. */
export const MESH_LANE_PATTERN = /^[\x21-\x7e]{1,128}(?![\s\S])/;

export const AGENT_MESH_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    provider: { type: 'string', enum: [...PROVIDERS] },
    lane: { type: 'string', pattern: MESH_LANE_PATTERN.source },
    status: { type: 'string', enum: [...MESH_STATUSES] },
    contains: { type: 'string', minLength: 1, maxLength: BUS_READ_CONTAINS_MAX,
      description: 'Case-insensitive substring of the display name, lane or current task.' },
  },
  additionalProperties: false,
};
