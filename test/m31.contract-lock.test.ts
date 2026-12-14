/**
 * M31 — agent-contract CONFORMANCE LOCK.
 *
 * The CLI-first agent contract promises STABLE --json shapes (CONTRACT-M31
 * hard rule: "CLI JSON shapes are versioned contract"). These tests pin the
 * exact key sets of the agent-facing payloads so any drift fails a named
 * test instead of silently breaking downstream agents.
 *
 * Changing a shape is allowed — additively, deliberately, with this lock
 * updated in the same commit (that IS the versioning act).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import { makeFixture, makeCfg, type H1Fixture } from './helpers/h1-fixture.js';
import { buildOrientation } from '../src/core/orient.js';
import { estimateRun } from '../src/core/observability/estimate.js';
import { nativeToolDefs, callNativeTool } from '../src/core/mcp-native.js';
import { registerFleetNativeTools } from '../src/core/mcp-native-fleet.js';
import { AGENT_COMMANDS } from '../src/cli/help.js';

registerFleetNativeTools();

let fx: H1Fixture;

beforeEach(() => {
  expect.hasAssertions();
  fx = makeFixture();
});

afterEach(() => {
  fx.cleanup();
});

describe('OrientResult shape lock', () => {
  it('top-level keys are exactly the contracted set', async () => {
    const o = await buildOrientation(makeCfg());
    expect(Object.keys(o).sort()).toEqual([
      'attention',
      'backlogItems',
      'generatedAt',
      'genomeHits',
      'health',
      'pendingProposals',
      'repo',
    ]);
  });

  it('genomeHits/backlogItems entry keys are stable', async () => {
    const { mkdirSync, writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    mkdirSync(join(fx.ashlrDir, 'genome'), { recursive: true });
    // Text contains the portfolio-wide orientation query's keywords
    // ("project conventions decisions overview") so recall surfaces it.
    writeFileSync(
      join(fx.ashlrDir, 'genome', 'hub.jsonl'),
      JSON.stringify({ id: 'g', project: null, source: 'hub', title: 'lock test entry', text: 'project conventions decisions overview for the lock test', tags: [], ts: new Date().toISOString() }) + '\n',
    );
    const o = await buildOrientation(makeCfg());
    const hit = o.genomeHits.find((h) => h.title === 'lock test entry');
    expect(hit).toBeTruthy();
    expect(Object.keys(hit!).sort()).toEqual(['project', 'score', 'text', 'title']);
  });
});

describe('RunEstimate shape lock', () => {
  it('top-level keys are exactly the contracted set', async () => {
    const e = await estimateRun('lock test', {}, makeCfg());
    expect(Object.keys(e).sort()).toEqual([
      'budgetClamped',
      'confidence',
      'durationMs',
      'estCostUsd',
      'generatedAt',
      'goal',
      'kind',
      'sampleSize',
      'steps',
      'tokens',
      'wouldBeCloudUsd',
    ]);
    expect(Object.keys(e.tokens).sort()).toEqual(['median', 'p25', 'p75']);
  });
});

describe('native MCP tool surface lock', () => {
  it('the native tool names and their safety classes are pinned', () => {
    const surface = nativeToolDefs()
      .map((t) => `${t.name}:${t.safety}`)
      .sort();
    expect(surface).toEqual([
      'ashlr_agent_bus_board:read',
      'ashlr_agent_bus_board_read:read',
      'ashlr_agent_bus_board_write:append',
      'ashlr_agent_bus_bot:read',
      'ashlr_agent_bus_bot_seats:read',
      'ashlr_agent_bus_bots:read',
      'ashlr_agent_bus_channel:read',
      'ashlr_agent_bus_channels:read',
      'ashlr_agent_bus_chat:read',
      'ashlr_agent_bus_claim:append',
      'ashlr_agent_bus_claims:read',
      'ashlr_agent_bus_conversations:read',
      'ashlr_agent_bus_dead_letters:read',
      'ashlr_agent_bus_edges:read',
      'ashlr_agent_bus_follow:read',
      'ashlr_agent_bus_group:read',
      'ashlr_agent_bus_hops:read',
      'ashlr_agent_bus_identities:read',
      'ashlr_agent_bus_identity:read',
      'ashlr_agent_bus_inbox:read',
      'ashlr_agent_bus_join:append',
      'ashlr_agent_bus_mesh:read',
      'ashlr_agent_bus_message_graph:read',
      'ashlr_agent_bus_messages:read',
      'ashlr_agent_bus_page:read',
      'ashlr_agent_bus_peer_inbox:read',
      'ashlr_agent_bus_peer_ledger:read',
      'ashlr_agent_bus_presence:read',
      'ashlr_agent_bus_reply:append',
      'ashlr_agent_bus_seat_handoffs:read',
      'ashlr_agent_bus_seat_message:append',
      'ashlr_agent_bus_send:append',
      'ashlr_agent_bus_session_handoff:read',
      'ashlr_agent_bus_session_handoffs:read',
      'ashlr_agent_bus_show:read',
      'ashlr_agent_bus_status:read',
      'ashlr_agent_bus_stream:read',
      'ashlr_agent_bus_thread:read',
      'ashlr_agent_bus_trail:read',
      'ashlr_agent_bus_trail_write:append',
      'ashlr_agent_bus_wakes:read',
      'ashlr_agent_bus_work:read',
      'ashlr_agent_bus_work_claims:read',
      'ashlr_agent_bus_work_feed:read',
      'ashlr_agent_bus_work_statuses:read',
      'ashlr_agent_bus_work_write:append',
      'ashlr_ask:read',
      'ashlr_backlog:read',
      'ashlr_browser_task:proposal',
      'ashlr_comms:read',
      'ashlr_comms_agent_archive:read',
      'ashlr_comms_agent_drafts:read',
      'ashlr_comms_agent_inbox:read',
      'ashlr_comms_agent_intake:append',
      'ashlr_comms_agent_run:append',
      'ashlr_comms_agent_runs:read',
      'ashlr_comms_agent_sends:read',
      'ashlr_comms_agent_status:read',
      'ashlr_comms_channel_health:read',
      'ashlr_comms_channels:read',
      'ashlr_comms_channels_status:read',
      'ashlr_comms_claim_notices:read',
      'ashlr_comms_diagnose:read',
      'ashlr_comms_drafts:read',
      'ashlr_comms_email_diagnosis:read',
      'ashlr_comms_email_outbox:read',
      'ashlr_comms_email_outbox_await:read',
      'ashlr_comms_email_outbox_batch_await:read',
      'ashlr_comms_gmail_archive_plan_latest:read',
      'ashlr_comms_gmail_triage_latest:read',
      'ashlr_comms_health:read',
      'ashlr_comms_imessage_acks:read',
      'ashlr_comms_imessage_doctor:read',
      'ashlr_comms_imessage_path:read',
      'ashlr_comms_imessage_tasks:read',
      'ashlr_comms_inbox:read',
      'ashlr_comms_leader_network:read',
      'ashlr_comms_leader_replies:read',
      'ashlr_comms_leader_thread:read',
      'ashlr_comms_mason_inbox:read',
      'ashlr_comms_mason_thread:read',
      'ashlr_comms_notify_route:read',
      'ashlr_comms_notify_rules:read',
      'ashlr_comms_owner_history:read',
      'ashlr_comms_owner_pair:read',
      'ashlr_comms_readiness:read',
      'ashlr_comms_requests:read',
      'ashlr_comms_send_owner:append',
      'ashlr_comms_slack_evidence:read',
      'ashlr_comms_slack_map:read',
      'ashlr_comms_slack_replies:read',
      'ashlr_comms_slack_status:read',
      'ashlr_comms_slack_trace:read',
      'ashlr_comms_status:read',
      'ashlr_comms_teammate_latency:read',
      'ashlr_comms_thread:read',
      'ashlr_comms_work_board:read',
      'ashlr_comms_work_state:read',
      'ashlr_comms_work_trace:read',
      'ashlr_desktop_open:proposal',
      'ashlr_fleet_claim_execution:read',
      'ashlr_fleet_coordination_board:read',
      'ashlr_fleet_coordination_claims:read',
      'ashlr_fleet_coordination_inbox:read',
      'ashlr_fleet_coordination_returns:read',
      'ashlr_fleet_status:read',
      'ashlr_fleet_surface_owner:read',
      'ashlr_forum:read',
      'ashlr_forum_write:append',
      'ashlr_health:read',
      'ashlr_impact:read',
      'ashlr_inbox_list:read',
      'ashlr_inbox_propose:proposal',
      'ashlr_learn:append',
      'ashlr_north_star:read',
      'ashlr_orient:read',
      'ashlr_oversight:read',
      'ashlr_pulse:read',
      'ashlr_racing:read',
      'ashlr_recall:read',
      'ashlr_routing:read',
      'ashlr_scorecard:read',
      'ashlr_self_heal:read',
      'ashlr_status:read',
      'ashlr_subagent:read',
      'ashlr_website_publish:append',
      'ashlr_website_status:read',
      'desktop_click:append',
      'desktop_doctor:read',
      'desktop_focus:append',
      'desktop_list_apps:read',
      'desktop_read:read',
      'desktop_screenshot:read',
      'desktop_scroll:append',
      'desktop_type:append',
      'desktop_windows:read',
      'intent_add:append',
      'intent_get:read',
      'intent_import:append',
      'intent_link:append',
      'intent_list:read',
      'intent_ship:append',
      'intent_stale:append',
      'intent_update:append',
      'phantom_agent_bus_post:append',
      'phantom_agent_bus_read:read',
      'phantom_agent_bus_status:read',
      'phantom_fleet_apps_await:read',
      'phantom_fleet_apps_changes:read',
      'phantom_fleet_apps_ensure:append',
      'phantom_fleet_apps_follow:read',
      'phantom_fleet_apps_history:read',
      'phantom_fleet_apps_recovery_batch:read',
      'phantom_fleet_apps_recovery_check:read',
      'phantom_fleet_apps_recovery_wait:read',
      'phantom_fleet_apps_status:read',
      'phantom_fleet_apps_watch:append',
      'phantom_fleet_doctor:read',
      'phantom_fleet_drop_job:append',
      'phantom_fleet_graph:read',
      'phantom_fleet_job_reassign:append',
      'phantom_fleet_needs:read',
      'phantom_fleet_needs_resolve:append',
      'phantom_fleet_needs_wait:read',
      'phantom_fleet_orders:read',
      'phantom_fleet_planner_run:append',
      'phantom_fleet_session:read',
      'phantom_fleet_verbs:read',
      'phantom_leader_ask:append',
      'phantom_leader_assign:append',
      'phantom_leader_inbox:read',
      'phantom_leader_org:read',
      'phantom_leader_status:read',
      'phantom_observe:read',
      'phantom_observe_session:read',
      'phantom_spend_budget:read',
      'phm_agent_roster:read',
      'phm_claim_acquire:append',
      'phm_claim_release:append',
      'phm_context_brief:read',
      'phm_proactive_agents_create:append',
      'phm_proactive_agents_delete:append',
      'phm_proactive_agents_list:read',
      'phm_proactive_agents_update:append',
      'phm_task_context:read',
      'phm_team_access_request:append',
      'phm_team_claim:append',
      'phm_team_context_add:append',
      'phm_team_context_get:read',
      'phm_team_handoff:append',
      'phm_team_publish:append',
      'phm_team_register:append',
      'phm_team_view:read',
      'phm_wiki_brain:read',
      'phm_wiki_ecosystem:read',
      'phm_wiki_map:read',
      'self_act:append',
      'self_check:append',
      'self_navigate:append',
      'self_screenshot:read',
      'self_snapshot:read',
      'world_model:read',
    ]);
  });

  it('every tool result is the MCP text-content envelope', async () => {
    const r = await callNativeTool('ashlr_recall', { query: 'anything' });
    expect(Object.keys(r).sort()).toEqual(['content']);
    expect(r.content[0]!.type).toBe('text');
  });
});

describe('AGENT_COMMANDS registry lock', () => {
  it('entry keys are stable and the safety vocabulary is closed', () => {
    for (const cmd of AGENT_COMMANDS) {
      expect(Object.keys(cmd).sort()).toEqual(['description', 'jsonShape', 'safety', 'usage']);
    }
    const safeties = new Set(AGENT_COMMANDS.map((c) => c.safety));
    for (const s of safeties) {
      expect(['read', 'append', 'proposal', 'human-gate']).toContain(s);
    }
  });
});
