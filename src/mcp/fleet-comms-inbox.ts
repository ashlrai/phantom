// The unified-inbox tool read lives in core so both MCP surfaces share it:
// `fleet_comms_inbox` here on the isolated fleet server and `ashlr_comms_inbox`
// on the native gateway (`src/core/mcp-native.ts`). The fleet names stay as
// aliases so the fleet server and its tests keep their import surface.
import '../core/comms/unified-inbox-apps-recovery.js';
export {
  parseUnifiedInboxToolArgs as parseFleetCommsInboxArgs,
  readUnifiedInboxTool as readFleetCommsInbox,
} from '../core/comms/unified-inbox.js';
export type {
  UnifiedInboxToolArgs as FleetCommsInboxArgs,
  UnifiedInboxToolDeps as FleetCommsInboxDeps,
} from '../core/comms/unified-inbox.js';
