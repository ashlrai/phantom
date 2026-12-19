/**
 * The named surface catalog — pure data shared by the ownership-evidence join
 * (surface-owner.ts) and the MCP tool input schema (mcp-native.ts), so a
 * tools/list enum can name the surfaces without importing the coordination and
 * job-history readers.
 *
 * Every entry is a repo-relative literal path that must exist on the default
 * branch — test/fleet-surface-owner-379.test.ts fails if one rots. At most 13
 * each (slack-bridge owns 13: audience authority and reply identity are both
 * owner-sensitive).
 */
export const SURFACES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'slack-bridge': Object.freeze([
    'src/core/agents/slack-audience.ts',
    'src/core/agents/slack-inbound.ts',
    'src/core/agents/slack-journal.ts',
    'src/core/agents/slack-leader.ts',
    'src/core/agents/slack-network.ts',
    'src/core/agents/slack-reply-binding.ts',
    'src/core/agents/slack-reply-identity.ts',
    'src/core/agents/slack-request-trace.ts',
    'src/core/agents/slack-send-receipts.ts',
    'src/core/agents/slack-status.ts',
    'src/core/agents/slack-transport.ts',
    'src/core/comms/slack-bus-ingress.ts',
    'src/cli/channels-slack.ts',
  ]),
  'imessage-bridge': Object.freeze([
    'src/core/comms/imessage-ack-evidence.ts',
    'src/core/comms/imessage-findings-bridge.ts',
    'src/core/comms/imessage-inbox-bridge.ts',
    'src/core/comms/imessage-leader-replies.ts',
    'src/core/comms/imessage-outbox.ts',
    'src/core/comms/imessage-patch-transfer.ts',
    'src/core/comms/imessage-path-check.ts',
    'src/core/comms/imessage-teammate-inbox.ts',
    'src/core/comms/imessage-teammate-transport.ts',
    'src/core/comms/imessage-teammate-worker.ts',
    'src/cli/imessage.ts',
    'src/core/integrations/imessage.ts',
  ]),
  'dot-handoff': Object.freeze([
    'src/cli/fleet-dot-handoff.ts',
    'docs/DOT-HANDOFF.md',
    'docs/DOTS-COMPANION.md',
  ]),
  'coordination': Object.freeze([
    'src/core/fleet/coordination.ts',
    'src/core/fleet/coordination-return.ts',
    'src/core/fleet/coordination-returns-view.ts',
    'src/core/fleet/coordination-claims-view.ts',
    'src/core/fleet/review-take.ts',
    'src/cli/fleet-coordination.ts',
    'src/core/fleet/claim-lease-reap.ts',
    'src/core/fleet/local-store-lock.ts',
  ]),
});
