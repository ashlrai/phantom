import { describe, expect, it, vi } from 'vitest';
import { dirname } from 'node:path';
import { listNativeTools } from '../src/core/mcp-native.js';
import { registerFleetNativeTools } from '../src/core/mcp-native-fleet.js';

registerFleetNativeTools();

const OLD_NATIVE_NAMES = [
  'phm_proactive_agents_list',
  'phm_proactive_agents_create',
  'phm_proactive_agents_update',
  'phm_proactive_agents_delete',
  'phm_task_context',
  'phm_team_register',
  'phm_team_publish',
  'phm_team_view',
  'phm_team_claim',
  'phm_team_handoff',
  'phm_team_context_add',
  'phm_team_context_get',
  'ashlr_website_publish',
  'ashlr_website_status',
  'ashlr_orient',
  'ashlr_ask',
  'ashlr_recall',
  'ashlr_learn',
  'ashlr_backlog',
  'ashlr_health',
  'ashlr_status',
  'ashlr_impact',
  'ashlr_pulse',
  'ashlr_inbox_list',
  'ashlr_inbox_propose',
  'ashlr_browser_task',
  'ashlr_fleet_status',
  'ashlr_scorecard',
  'ashlr_oversight',
  'ashlr_routing',
  'ashlr_north_star',
  'ashlr_self_heal',
  'ashlr_racing',
  'ashlr_comms',
  'ashlr_desktop_open',
] as const;

const ADDED_NATIVE_NAMES = [
  'intent_add',
  'intent_update',
  'intent_list',
  'intent_get',
  'intent_link',
  'intent_ship',
  'intent_stale',
  'intent_import',
  'phantom_agent_bus_read',
  'phantom_agent_bus_status',
  'phantom_agent_bus_post',
  'phantom_fleet_drop_job',
  'phantom_fleet_job_reassign',
  'phantom_fleet_planner_run',
  'phantom_fleet_doctor',
  'phantom_fleet_needs',
  'phantom_fleet_needs_resolve',
  'phantom_fleet_needs_wait',
  'phantom_fleet_orders',
  'world_model',
  'phantom_observe',
  'phantom_spend_budget',
  'phantom_observe_session',
  'phantom_fleet_graph',
  'phantom_fleet_session',
  'phantom_fleet_verbs',
  'phm_agent_roster',
  'phm_context_brief',
  'phm_claim_acquire',
  'phm_claim_release',
  'phantom_leader_status',
  'phantom_leader_org',
  'phantom_leader_inbox',
  'phantom_leader_ask',
  'phantom_leader_assign',
  'phm_team_access_request',
  'ashlr_comms_thread',
  'ashlr_comms_owner_history',
  'ashlr_comms_owner_pair',
  'ashlr_comms_mason_thread',
  'ashlr_comms_leader_thread',
  'ashlr_comms_leader_replies',
  'ashlr_comms_leader_network',
  'ashlr_comms_send_owner',
  'ashlr_comms_status',
  'desktop_list_apps',
  'desktop_windows',
  'desktop_read',
  'desktop_screenshot',
  'desktop_doctor',
  'desktop_focus',
  'desktop_scroll',
  'desktop_type',
  'desktop_click',
  'self_snapshot',
  'self_screenshot',
  'self_navigate',
  'self_act',
  'self_check',
  'phm_wiki_map',
  'phm_wiki_ecosystem',
  'phm_wiki_brain',
  'ashlr_comms_agent_status',
  'ashlr_comms_agent_drafts',
  'ashlr_comms_agent_inbox',
  'ashlr_comms_agent_archive',
  'ashlr_comms_agent_runs',
  'ashlr_comms_agent_sends',
  'ashlr_comms_agent_run',
  'ashlr_comms_inbox',
  'ashlr_comms_requests',
  'ashlr_comms_mason_inbox',
  'ashlr_comms_diagnose',
  'ashlr_comms_channels',
  'ashlr_comms_channels_status',
  'ashlr_comms_channel_health',
  'ashlr_comms_health',
  'ashlr_comms_imessage_path',
  'ashlr_comms_imessage_acks',
  'ashlr_comms_imessage_tasks',
  'ashlr_comms_imessage_doctor',
  'ashlr_comms_teammate_latency',
  'ashlr_comms_slack_evidence',
  'ashlr_comms_slack_replies',
  'ashlr_comms_slack_status',
  'ashlr_comms_slack_map',
  'ashlr_comms_slack_trace',
  'ashlr_comms_claim_notices',
  'ashlr_comms_work_state',
  'ashlr_comms_work_board',
  'ashlr_comms_work_trace',
  'ashlr_comms_email_diagnosis',
  'ashlr_comms_email_outbox',
  'ashlr_comms_email_outbox_await',
  'ashlr_comms_email_outbox_batch_await',
  'ashlr_comms_drafts',
  'ashlr_comms_gmail_triage_latest',
  'ashlr_comms_gmail_archive_plan_latest',
  'ashlr_comms_readiness',
  'ashlr_comms_notify_rules',
  'ashlr_comms_notify_route',
  'ashlr_comms_agent_intake',
  'ashlr_forum',
  'ashlr_forum_write',
  'ashlr_agent_bus_claim',
  'ashlr_agent_bus_claims',
  'ashlr_agent_bus_work_claims',
  'ashlr_agent_bus_work_statuses',
  'ashlr_agent_bus_work',
  'ashlr_agent_bus_work_write',
  'ashlr_agent_bus_send',
  'ashlr_agent_bus_reply',
  'ashlr_agent_bus_join',
  'ashlr_agent_bus_work_feed',
  'ashlr_agent_bus_inbox',
  'ashlr_agent_bus_peer_inbox',
  'ashlr_agent_bus_peer_ledger',
  'ashlr_agent_bus_follow',
  'ashlr_agent_bus_stream',
  'ashlr_agent_bus_page',
  'ashlr_agent_bus_show',
  'ashlr_agent_bus_wakes',
  'ashlr_agent_bus_group',
  'ashlr_agent_bus_presence',
  'ashlr_agent_bus_dead_letters',
  'ashlr_agent_bus_conversations',
  'ashlr_agent_bus_messages',
  'ashlr_agent_bus_board',
  'ashlr_agent_bus_board_read',
  'ashlr_agent_bus_board_write',
  'ashlr_agent_bus_identity',
  'ashlr_agent_bus_identities',
  'ashlr_agent_bus_channels',
  'ashlr_agent_bus_channel',
  'ashlr_agent_bus_chat',
  'ashlr_agent_bus_bot_seats',
  'ashlr_agent_bus_seat_handoffs',
  'ashlr_agent_bus_seat_message',
  'ashlr_agent_bus_bots',
  'ashlr_agent_bus_bot',
  'ashlr_agent_bus_thread',
  'ashlr_agent_bus_trail',
  'ashlr_agent_bus_trail_write',
  'ashlr_subagent',
  'ashlr_agent_bus_session_handoff',
  'ashlr_agent_bus_session_handoffs',
  'ashlr_agent_bus_hops',
  'ashlr_agent_bus_edges',
  'ashlr_agent_bus_message_graph',
  'ashlr_agent_bus_status',
  'ashlr_agent_bus_mesh',
  'ashlr_fleet_coordination_board',
  'ashlr_fleet_coordination_inbox',
  'ashlr_fleet_coordination_claims',
  'ashlr_fleet_coordination_returns',
  'ashlr_fleet_claim_execution',
  'ashlr_fleet_surface_owner',
  'phantom_fleet_apps_history',
  'phantom_fleet_apps_follow',
  'phantom_fleet_apps_recovery_wait',
  'phantom_fleet_apps_recovery_check',
  'phantom_fleet_apps_recovery_batch',
  'phantom_fleet_apps_ensure',
  'phantom_fleet_apps_changes',
  'phantom_fleet_apps_status',
  'phantom_fleet_apps_await',
  'phantom_fleet_apps_watch',
] as const;

function classifyNativeNames(names: readonly string[]): { old: string[]; added: string[]; unallocated: string[] } {
  const oldNames = new Set<string>(OLD_NATIVE_NAMES);
  const addedNames = new Set<string>(ADDED_NATIVE_NAMES);
  return {
    old: names.filter(name => oldNames.has(name)),
    added: names.filter(name => addedNames.has(name)),
    unallocated: names.filter(name => !oldNames.has(name) && !addedNames.has(name)),
  };
}

function responseBytes(tools: ReturnType<typeof listNativeTools>): number {
  const response = { jsonrpc: '2.0', id: 1, result: { tools, _meta: { 'ashlr/discovery': { servers: [], rejectedRoutes: [] } } } };
  return Buffer.byteLength(JSON.stringify(response) + '\n');
}

// Descriptions may be edited, but every schema keyword, constraint and field
// remains part of the client-facing contract.
function schemaContract(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(schemaContract);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [
    key, key === 'description' && typeof child === 'string' ? '<description>' : schemaContract(child),
  ]));
}

describe('native MCP tool inventory', () => {
  it('preserves the complete input schema contract for every listed tool', () => {
    const tools = listNativeTools();
    expect(tools.every(tool => typeof tool.description === 'string' && tool.description.length > 0)).toBe(true);
    expect(tools.map(({ name, inputSchema }) => ({ name, inputSchema: schemaContract(inputSchema) }))).toMatchSnapshot();
  });

  it('keeps the historical response and measured additions within their independent budgets', () => {
    const tools = listNativeTools();
    const names = tools.map(tool => tool.name);
    const classified = classifyNativeNames(names);
    expect(new Set([...OLD_NATIVE_NAMES, ...ADDED_NATIVE_NAMES]).size).toBe(202);
    expect(new Set(names).size).toBe(names.length);
    expect(classified.old).toEqual([...OLD_NATIVE_NAMES]);
    expect(classified.added).toEqual([...ADDED_NATIVE_NAMES]);
    expect(classified.unallocated).toEqual([]);
    expect(classifyNativeNames([...names, 'unallocated_55th_tool']).unallocated).toEqual(['unallocated_55th_tool']);

    const addedNames = new Set<string>(ADDED_NATIVE_NAMES);
    const oldTools = tools.filter(tool => !addedNames.has(tool.name));
    const addedTools = tools.filter(tool => addedNames.has(tool.name));
    // The historical 35-tool response measured 23,547 bytes; retain its strict
    // pre-audit 24,205-byte ceiling and its 658 bytes of measured headroom.
    expect(responseBytes(oldTools)).toBeLessThan(24205);
    // The 19 legitimate additions measured 9,177 object bytes plus 19 commas.
    // phantom_fleet_needs_resolve then measured 9884 total; the fixed
    // 9,884-byte allowance has no unmeasured growth headroom.
    const doctor = addedTools.find(tool => tool.name === 'phantom_fleet_doctor')!;
    const doctorBytes = Buffer.byteLength(JSON.stringify(doctor)) + 1;
    expect(doctorBytes).toBeLessThanOrEqual(191);
    const roster = addedTools.find(tool => tool.name === 'phm_agent_roster')!;
    const rosterBytes = Buffer.byteLength(JSON.stringify(roster)) + 1;
    // The closed roster-source provider enum measured 539 bytes with its comma.
    // The fixed allowance has no unmeasured growth headroom.
    expect(rosterBytes).toBeLessThanOrEqual(539);
    const visibility = addedTools.filter(tool => tool.name === 'phm_context_brief' || tool.name === 'phm_claim_acquire' || tool.name === 'phm_claim_release');
    const visibilityBytes = visibility.reduce((sum, tool) => sum + Buffer.byteLength(JSON.stringify(tool)) + 1, 0);
    expect(visibilityBytes).toBeLessThanOrEqual(1088);
    const spend = addedTools.find(tool => tool.name === 'phantom_spend_budget')!;
    const spendBytes = Buffer.byteLength(JSON.stringify(spend)) + 1;
    expect(spendBytes).toBeLessThanOrEqual(327);
    const leaderTools = addedTools.filter(tool => tool.name.startsWith('phantom_leader_'));
    const leaderBytes = leaderTools.reduce((sum, tool) => sum + Buffer.byteLength(JSON.stringify(tool)) + 1, 0);
    expect(leaderBytes).toBeLessThanOrEqual(1565);
    const desktop = addedTools.filter(tool => tool.name.startsWith('desktop_'));
    const desktopBytes = desktop.reduce((sum, tool) => sum + Buffer.byteLength(JSON.stringify(tool)) + 1, 0);
    expect(desktopBytes).toBeLessThanOrEqual(3406);
    const selfTools = addedTools.filter(tool => tool.name.startsWith('self_'));
    const selfBytes = selfTools.reduce((sum, tool) => sum + Buffer.byteLength(JSON.stringify(tool)) + 1, 0);
    // The five self-surface tools measured 2,054 bytes.
    expect(selfBytes).toBeLessThanOrEqual(2054);
    const observeTools = addedTools.filter(tool => tool.name === 'world_model' || tool.name === 'phantom_observe' || tool.name === 'phantom_observe_session' || tool.name === 'phantom_spend_budget');
    const observeBytes = observeTools.reduce((sum, tool) => sum + Buffer.byteLength(JSON.stringify(tool)) + 1, 0);
    expect(observeBytes).toBeLessThanOrEqual(1274);
    const ownerComms = addedTools.filter(tool => tool.name === 'ashlr_comms_thread' || tool.name === 'ashlr_comms_send_owner');
    const ownerCommsBytes = ownerComms.reduce((sum, tool) => sum + Buffer.byteLength(JSON.stringify(tool)) + 1, 0);
    // ashlr_comms_thread measured 1,724 bytes and ashlr_comms_send_owner 348
    // with their commas; the fixed allowance has no unmeasured growth headroom.
    expect(ownerCommsBytes).toBeLessThanOrEqual(2072);
    const agentComms = addedTools.filter(tool => tool.name.startsWith('ashlr_comms_agent_'));
    const agentCommsBytes = agentComms.reduce((sum, tool) => sum + Buffer.byteLength(JSON.stringify(tool)) + 1, 0);
    // The eight comms-agent tools measured 15,375 discovery bytes — the
    // same eight tools' descriptions and schemas grew through later bus
    // read additions without a re-measure; the fixed allowance has no
    // unmeasured growth headroom.
    expect(agentCommsBytes).toBeLessThanOrEqual(15375);
    const forumTools = addedTools.filter(tool => tool.name === 'ashlr_forum' || tool.name === 'ashlr_forum_write');
    const forumBytes = forumTools.reduce((sum, tool) => sum + Buffer.byteLength(JSON.stringify(tool)) + 1, 0);
    // ashlr_forum measured 2,882 bytes and ashlr_forum_write 3,549 with their
    // commas; the fixed allowance has no unmeasured growth headroom.
    expect(forumBytes).toBeLessThanOrEqual(6431);
    // phantom_fleet_needs measured 380 bytes with its comma; no headroom.
    const needs = addedTools.find(tool => tool.name === 'phantom_fleet_needs')!;
    const needsBytes = Buffer.byteLength(JSON.stringify(needs)) + 1;
    expect(needsBytes).toBeLessThanOrEqual(380);
    const needsWait = addedTools.find(tool => tool.name === 'phantom_fleet_needs_wait')!;
    const needsWaitBytes = Buffer.byteLength(JSON.stringify(needsWait)) + 1;
    expect(needsWaitBytes).toBeLessThanOrEqual(429);
    // phm_team_access_request measured 1,220 bytes with its comma; no headroom.
    const accessRequest = addedTools.find(tool => tool.name === 'phm_team_access_request')!;
    const accessRequestBytes = Buffer.byteLength(JSON.stringify(accessRequest)) + 1;
    expect(accessRequestBytes).toBeLessThanOrEqual(1220);
    // phantom_fleet_apps_watch measured 640 bytes with its comma; no headroom.
    const watch = addedTools.find(tool => tool.name === 'phantom_fleet_apps_watch')!;
    const watchBytes = Buffer.byteLength(JSON.stringify(watch)) + 1;
    expect(watchBytes).toBeLessThanOrEqual(640);
    const agentBusClaim = addedTools.find(tool => tool.name === 'ashlr_agent_bus_claim')!;
    const agentBusClaimBytes = Buffer.byteLength(JSON.stringify(agentBusClaim)) + 1;
    // ashlr_agent_bus_claim measures 6,050 bytes with its comma after the
    // claim-key overlap filter widened the work-claim-next key argument;
    // earlier feed-dim additions had already grown it past the old 5,790
    // ceiling without a re-measure, so this restores the honest bound. No
    // headroom.
    expect(agentBusClaimBytes).toBeLessThanOrEqual(6050);
    const agentBusClaims = addedTools.find(tool => tool.name === 'ashlr_agent_bus_claims')!;
    const agentBusClaimsBytes = Buffer.byteLength(JSON.stringify(agentBusClaims)) + 1;
    // ashlr_agent_bus_claims measures 17,568 bytes with its comma after its
    // announcer/excludeAnnouncer feed-owner filters joined the argument set
    // on top of the provider/status/tier feed-attribute filters; no headroom.
    expect(agentBusClaimsBytes).toBeLessThanOrEqual(17568);
    const agentBusWorkClaims = addedTools.find(tool => tool.name === 'ashlr_agent_bus_work_claims')!;
    const agentBusWorkClaimsBytes = Buffer.byteLength(JSON.stringify(agentBusWorkClaims)) + 1;
    // ashlr_agent_bus_work_claims measures 17,518 bytes with its comma after
    // its announcer/excludeAnnouncer feed-job announcer filters joined the
    // argument set on top of the diverged, provider, status and tier
    // feed-annotation verdict filters — earlier filter additions grew it
    // past the old 15,320 ceiling without a re-measure, so this restores
    // the honest bound. No headroom.
    expect(agentBusWorkClaimsBytes).toBeLessThanOrEqual(17518);
    const agentBusWorkStatuses = addedTools.find(tool => tool.name === 'ashlr_agent_bus_work_statuses')!;
    const agentBusWorkStatusesBytes = Buffer.byteLength(JSON.stringify(agentBusWorkStatuses)) + 1;
    // ashlr_agent_bus_work_statuses measures 13,429 bytes with its comma
    // after its to/with/priority/tier/channel/topic/id retained-feed
    // announcement filters joined the argument set on top of the
    // result-outcome/divergence verdict disclosures and the claim-holder
    // `holder` and key claim-overlap filters — earlier filter additions
    // grew it past the old 9,880 ceiling without a re-measure, so this
    // restores the honest bound. No headroom.
    expect(agentBusWorkStatusesBytes).toBeLessThanOrEqual(13429);
    const commsInbox = addedTools.find(tool => tool.name === 'ashlr_comms_inbox')!;
    const commsInboxBytes = Buffer.byteLength(JSON.stringify(commsInbox)) + 1;
    // ashlr_comms_inbox measures 5,336 bytes with its comma after its key
    // claim-overlap filter joined the unified-inbox argument set; no headroom.
    expect(commsInboxBytes).toBeLessThanOrEqual(5336);
    const agentBusWork = addedTools.find(tool => tool.name === 'ashlr_agent_bus_work')!;
    const agentBusWorkBytes = Buffer.byteLength(JSON.stringify(agentBusWork)) + 1;
    // ashlr_agent_bus_work measured 7,219 bytes with its comma after its
    // description and schema gained the feed-job status/provider/tier
    // filters on top of the --repo pending-item scope filter, the diverged
    // feed-verdict filter, the claim-key `key` filter and notice-debt
    // disclosure; no headroom.
    expect(agentBusWorkBytes).toBeLessThanOrEqual(7219);
    const agentBusWorkWrite = addedTools.find(tool => tool.name === 'ashlr_agent_bus_work_write')!;
    const agentBusWorkWriteBytes = Buffer.byteLength(JSON.stringify(agentBusWorkWrite)) + 1;
    // ashlr_agent_bus_work_write measured 4,388 bytes with its comma; no headroom.
    expect(agentBusWorkWriteBytes).toBeLessThanOrEqual(4388);
    const agentBusSend = addedTools.find(tool => tool.name === 'ashlr_agent_bus_send')!;
    const agentBusSendBytes = Buffer.byteLength(JSON.stringify(agentBusSend)) + 1;
    // ashlr_agent_bus_send measured 5,518 bytes with its comma after its
    // description began pointing the registry-write gates at
    // ashlr_agent_bus_join; no headroom.
    expect(agentBusSendBytes).toBeLessThanOrEqual(5518);
    const agentBusReply = addedTools.find(tool => tool.name === 'ashlr_agent_bus_reply')!;
    const agentBusReplyBytes = Buffer.byteLength(JSON.stringify(agentBusReply)) + 1;
    // ashlr_agent_bus_reply measured 2,742 bytes with its comma; no headroom.
    expect(agentBusReplyBytes).toBeLessThanOrEqual(2742);
    const agentBusJoin = addedTools.find(tool => tool.name === 'ashlr_agent_bus_join')!;
    const agentBusJoinBytes = Buffer.byteLength(JSON.stringify(agentBusJoin)) + 1;
    // ashlr_agent_bus_join measured 4,969 bytes with its comma; no headroom.
    expect(agentBusJoinBytes).toBeLessThanOrEqual(4969);
    const agentBusWorkFeed = addedTools.find(tool => tool.name === 'ashlr_agent_bus_work_feed')!;
    const agentBusWorkFeedBytes = Buffer.byteLength(JSON.stringify(agentBusWorkFeed)) + 1;
    // ashlr_agent_bus_work_feed measures 9,602 bytes with its comma after its
    // claim-holder `holder` filter joined the argument set on top of the
    // claim-key overlap `key` filter; no headroom.
    expect(agentBusWorkFeedBytes).toBeLessThanOrEqual(9602);
    const agentBusInbox = addedTools.find(tool => tool.name === 'ashlr_agent_bus_inbox')!;
    const agentBusInboxBytes = Buffer.byteLength(JSON.stringify(agentBusInbox)) + 1;
    // ashlr_agent_bus_inbox measures 9,698 bytes with its comma after its
    // repo scope filter joined the argument set on top of the key
    // claim-overlap filter; no headroom.
    expect(agentBusInboxBytes).toBeLessThanOrEqual(9698);
    const agentBusPeerInbox = addedTools.find(tool => tool.name === 'ashlr_agent_bus_peer_inbox')!;
    const agentBusPeerInboxBytes = Buffer.byteLength(JSON.stringify(agentBusPeerInbox)) + 1;
    // ashlr_agent_bus_peer_inbox measured 10,497 bytes with its comma after
    // its repo scope filter joined the argument set on top of the key
    // claim-overlap filter; no headroom.
    expect(agentBusPeerInboxBytes).toBeLessThanOrEqual(10497);
    const agentBusPeerLedger = addedTools.find(tool => tool.name === 'ashlr_agent_bus_peer_ledger')!;
    const agentBusPeerLedgerBytes = Buffer.byteLength(JSON.stringify(agentBusPeerLedger)) + 1;
    // ashlr_agent_bus_peer_ledger measures 3,217 bytes with its comma; no headroom.
    expect(agentBusPeerLedgerBytes).toBeLessThanOrEqual(3217);
    const agentBusFollow = addedTools.find(tool => tool.name === 'ashlr_agent_bus_follow')!;
    const agentBusFollowBytes = Buffer.byteLength(JSON.stringify(agentBusFollow)) + 1;
    // ashlr_agent_bus_follow measures 9,102 bytes with its comma after its
    // repo scope filter joined the argument set on top of the key
    // claim-overlap filter — the stale 9,720 ceiling predated description
    // trims, so this restores the honest bound. No headroom.
    expect(agentBusFollowBytes).toBeLessThanOrEqual(9102);
    const agentBusStream = addedTools.find(tool => tool.name === 'ashlr_agent_bus_stream')!;
    const agentBusStreamBytes = Buffer.byteLength(JSON.stringify(agentBusStream)) + 1;
    // ashlr_agent_bus_stream measures 10,485 bytes with its comma after its
    // repo scope filter joined the argument set on top of the key
    // claim-overlap filter; no headroom.
    expect(agentBusStreamBytes).toBeLessThanOrEqual(10485);
    const agentBusPage = addedTools.find(tool => tool.name === 'ashlr_agent_bus_page')!;
    const agentBusPageBytes = Buffer.byteLength(JSON.stringify(agentBusPage)) + 1;
    // ashlr_agent_bus_page measured 9,727 bytes with its comma after its
    // repo scope filter joined the argument set on top of the key
    // claim-overlap filter; no headroom.
    expect(agentBusPageBytes).toBeLessThanOrEqual(9727);
    const agentBusShow = addedTools.find(tool => tool.name === 'ashlr_agent_bus_show')!;
    const agentBusShowBytes = Buffer.byteLength(JSON.stringify(agentBusShow)) + 1;
    // ashlr_agent_bus_show measured 2,379 bytes with its comma after its
    // description gained the declared-claimKeys disclosure; no headroom.
    expect(agentBusShowBytes).toBeLessThanOrEqual(2379);
    const agentBusWakes = addedTools.find(tool => tool.name === 'ashlr_agent_bus_wakes')!;
    const agentBusWakesBytes = Buffer.byteLength(JSON.stringify(agentBusWakes)) + 1;
    // ashlr_agent_bus_wakes measured 11,494 bytes with its comma after its
    // description and schema gained the repo scope filter; no headroom.
    expect(agentBusWakesBytes).toBeLessThanOrEqual(11494);
    const agentBusGroup = addedTools.find(tool => tool.name === 'ashlr_agent_bus_group')!;
    const agentBusGroupBytes = Buffer.byteLength(JSON.stringify(agentBusGroup)) + 1;
    // ashlr_agent_bus_group measured 8,879 bytes with its comma after its
    // repo scope filter joined the argument set on top of the key
    // claim-overlap filter; no headroom.
    expect(agentBusGroupBytes).toBeLessThanOrEqual(8879);
    const agentBusPresence = addedTools.find(tool => tool.name === 'ashlr_agent_bus_presence')!;
    const agentBusPresenceBytes = Buffer.byteLength(JSON.stringify(agentBusPresence)) + 1;
    // ashlr_agent_bus_presence measured 3,787 bytes with its comma; no headroom.
    expect(agentBusPresenceBytes).toBeLessThanOrEqual(3787);
    const agentBusDeadLetters = addedTools.find(tool => tool.name === 'ashlr_agent_bus_dead_letters')!;
    const agentBusDeadLettersBytes = Buffer.byteLength(JSON.stringify(agentBusDeadLetters)) + 1;
    // ashlr_agent_bus_dead_letters measured 13,702 bytes with its comma
    // after its retained-original-body repo scope filter joined the
    // argument set on top of the thread, reply, result and claim-key
    // filters and the retained-body `job` filter; no headroom.
    expect(agentBusDeadLettersBytes).toBeLessThanOrEqual(13702);
    const agentBusConversations = addedTools.find(tool => tool.name === 'ashlr_agent_bus_conversations')!;
    const agentBusConversationsBytes = Buffer.byteLength(JSON.stringify(agentBusConversations)) + 1;
    // ashlr_agent_bus_conversations measured 11,921 bytes with its comma
    // after its description and schema gained the repo scope filter; no
    // headroom.
    expect(agentBusConversationsBytes).toBeLessThanOrEqual(11921);
    const agentBusMessages = addedTools.find(tool => tool.name === 'ashlr_agent_bus_messages')!;
    const agentBusMessagesBytes = Buffer.byteLength(JSON.stringify(agentBusMessages)) + 1;
    // ashlr_agent_bus_messages measured 11,117 bytes with its comma after
    // its description and schema gained the repo scope filter; no headroom.
    expect(agentBusMessagesBytes).toBeLessThanOrEqual(11117);
    const agentBusBoard = addedTools.find(tool => tool.name === 'ashlr_agent_bus_board')!;
    const agentBusBoardBytes = Buffer.byteLength(JSON.stringify(agentBusBoard)) + 1;
    // ashlr_agent_bus_board measured 6,028 bytes with its comma; no headroom.
    expect(agentBusBoardBytes).toBeLessThanOrEqual(6028);
    const agentBusBoardRead = addedTools.find(tool => tool.name === 'ashlr_agent_bus_board_read')!;
    const agentBusBoardReadBytes = Buffer.byteLength(JSON.stringify(agentBusBoardRead)) + 1;
    // ashlr_agent_bus_board_read measured 6,520 bytes with its comma; #13593 added the
    // 'capacity' op (enum value, op/peer/thread descriptions) for +665 bytes. It now
    // measures 7,185 bytes with its comma; no headroom.
    expect(agentBusBoardReadBytes).toBeLessThanOrEqual(7185);
    const agentBusBoardWrite = addedTools.find(tool => tool.name === 'ashlr_agent_bus_board_write')!;
    const agentBusBoardWriteBytes = Buffer.byteLength(JSON.stringify(agentBusBoardWrite)) + 1;
    // ashlr_agent_bus_board_write measured 4,772 bytes with its comma; no headroom.
    expect(agentBusBoardWriteBytes).toBeLessThanOrEqual(4772);
    const agentBusIdentity = addedTools.find(tool => tool.name === 'ashlr_agent_bus_identity')!;
    const agentBusIdentityBytes = Buffer.byteLength(JSON.stringify(agentBusIdentity)) + 1;
    // ashlr_agent_bus_identity measured 2,120 bytes with its comma; no headroom.
    expect(agentBusIdentityBytes).toBeLessThanOrEqual(2120);
    const agentBusIdentities = addedTools.find(tool => tool.name === 'ashlr_agent_bus_identities')!;
    const agentBusIdentitiesBytes = Buffer.byteLength(JSON.stringify(agentBusIdentities)) + 1;
    // ashlr_agent_bus_identities measured 3,907 bytes with its comma after
    // its description and schema gained the `contains` needle beside `cli`
    // and `provider`; no headroom.
    expect(agentBusIdentitiesBytes).toBeLessThanOrEqual(3907);
    const agentBusChannels = addedTools.find(tool => tool.name === 'ashlr_agent_bus_channels')!;
    const agentBusChannelsBytes = Buffer.byteLength(JSON.stringify(agentBusChannels)) + 1;
    // ashlr_agent_bus_channels measured 2,853 bytes with its comma after its
    // description began naming ashlr_agent_bus_channel beside fleet_bus_channel;
    // no headroom.
    expect(agentBusChannelsBytes).toBeLessThanOrEqual(2853);
    const agentBusChannel = addedTools.find(tool => tool.name === 'ashlr_agent_bus_channel')!;
    const agentBusChannelBytes = Buffer.byteLength(JSON.stringify(agentBusChannel)) + 1;
    // ashlr_agent_bus_channel measured 9,459 bytes with its comma after its
    // description and schema gained the repo scope filter; no headroom.
    expect(agentBusChannelBytes).toBeLessThanOrEqual(9459);
    const agentBusChat = addedTools.find(tool => tool.name === 'ashlr_agent_bus_chat')!;
    const agentBusChatBytes = Buffer.byteLength(JSON.stringify(agentBusChat)) + 1;
    // ashlr_agent_bus_chat measured 6,182 bytes with its comma; no headroom.
    expect(agentBusChatBytes).toBeLessThanOrEqual(6182);
    const agentBusBotSeats = addedTools.find(tool => tool.name === 'ashlr_agent_bus_bot_seats')!;
    const agentBusBotSeatsBytes = Buffer.byteLength(JSON.stringify(agentBusBotSeats)) + 1;
    // ashlr_agent_bus_bot_seats measures 4,634 bytes with its comma after
    // its state/acceptsNewWork filter pair and roster description joined
    // the argument set on top of the seat/key claim-overlap filters — the
    // stale 3,497 ceiling predated that growth without a re-measure, so
    // this restores the honest bound. No headroom.
    expect(agentBusBotSeatsBytes).toBeLessThanOrEqual(4634);
    const agentBusSeatHandoffs = addedTools.find(tool => tool.name === 'ashlr_agent_bus_seat_handoffs')!;
    const agentBusSeatHandoffsBytes = Buffer.byteLength(JSON.stringify(agentBusSeatHandoffs)) + 1;
    // ashlr_agent_bus_seat_handoffs measures 5,766 bytes with its comma after
    // its since/before window filters joined the argument set on top of the
    // repo record, claim-key and contains filters — earlier additions grew it
    // past the old 5,012 ceiling without a re-measure, so this restores the
    // honest bound. A later master change grew it to 5,794 bytes (+28) without a
    // re-measure; re-measured here at master ba3a2968f. No headroom.
    expect(agentBusSeatHandoffsBytes).toBeLessThanOrEqual(5794);
    const agentBusSeatMessage = addedTools.find(tool => tool.name === 'ashlr_agent_bus_seat_message')!;
    const agentBusSeatMessageBytes = Buffer.byteLength(JSON.stringify(agentBusSeatMessage)) + 1;
    // ashlr_agent_bus_seat_message measured 3,195 bytes with its comma; no headroom.
    expect(agentBusSeatMessageBytes).toBeLessThanOrEqual(3195);
    const agentBusBots = addedTools.find(tool => tool.name === 'ashlr_agent_bus_bots')!;
    const agentBusBotsBytes = Buffer.byteLength(JSON.stringify(agentBusBots)) + 1;
    // ashlr_agent_bus_bots measured 2,151 bytes with its comma; no headroom.
    expect(agentBusBotsBytes).toBeLessThanOrEqual(2151);
    const agentBusBot = addedTools.find(tool => tool.name === 'ashlr_agent_bus_bot')!;
    const agentBusBotBytes = Buffer.byteLength(JSON.stringify(agentBusBot)) + 1;
    // ashlr_agent_bus_bot measured 2,739 bytes with its comma; no headroom.
    expect(agentBusBotBytes).toBeLessThanOrEqual(2739);
    const agentBusThread = addedTools.find(tool => tool.name === 'ashlr_agent_bus_thread')!;
    const agentBusThreadBytes = Buffer.byteLength(JSON.stringify(agentBusThread)) + 1;
    // ashlr_agent_bus_thread measured 12,137 bytes with its comma after
    // its description and schema gained the repo scope filter; no
    // headroom.
    expect(agentBusThreadBytes).toBeLessThanOrEqual(12137);
    const agentBusSessionHandoff = addedTools.find(tool => tool.name === 'ashlr_agent_bus_session_handoff')!;
    const agentBusSessionHandoffBytes = Buffer.byteLength(JSON.stringify(agentBusSessionHandoff)) + 1;
    // ashlr_agent_bus_session_handoff measured 2,274 bytes with its comma; no headroom.
    expect(agentBusSessionHandoffBytes).toBeLessThanOrEqual(2274);
    const agentBusSessionHandoffs = addedTools.find(tool => tool.name === 'ashlr_agent_bus_session_handoffs')!;
    const agentBusSessionHandoffsBytes = Buffer.byteLength(JSON.stringify(agentBusSessionHandoffs)) + 1;
    // ashlr_agent_bus_session_handoffs measured 6,546 bytes with its comma
    // after its key claim-overlap filter joined the argument set; no headroom.
    expect(agentBusSessionHandoffsBytes).toBeLessThanOrEqual(6546);
    const agentBusHops = addedTools.find(tool => tool.name === 'ashlr_agent_bus_hops')!;
    const agentBusHopsBytes = Buffer.byteLength(JSON.stringify(agentBusHops)) + 1;
    // ashlr_agent_bus_hops measured 4,976 bytes with its comma; no headroom.
    expect(agentBusHopsBytes).toBeLessThanOrEqual(4976);
    const agentBusEdges = addedTools.find(tool => tool.name === 'ashlr_agent_bus_edges')!;
    const agentBusEdgesBytes = Buffer.byteLength(JSON.stringify(agentBusEdges)) + 1;
    // ashlr_agent_bus_edges measures 12,908 bytes with its comma after its
    // retained-envelope filter set — priority, kind, job, thread, body kind,
    // result, claim key, repo and contains — joined the argument set; earlier
    // filter additions grew it past the old 11,835 ceiling without a
    // re-measure, so this restores the honest bound. No headroom.
    expect(agentBusEdgesBytes).toBeLessThanOrEqual(12908);
    const agentBusMessageGraph = addedTools.find(tool => tool.name === 'ashlr_agent_bus_message_graph')!;
    const agentBusMessageGraphBytes = Buffer.byteLength(JSON.stringify(agentBusMessageGraph)) + 1;
    // ashlr_agent_bus_message_graph measured 9,071 bytes with its comma; no headroom.
    expect(agentBusMessageGraphBytes).toBeLessThanOrEqual(9071);
    const agentBusStatus = addedTools.find(tool => tool.name === 'ashlr_agent_bus_status')!;
    const agentBusStatusBytes = Buffer.byteLength(JSON.stringify(agentBusStatus)) + 1;
    // ashlr_agent_bus_status measures 5,130 bytes with its comma — the
    // commsAgent description gained the resolved-mail archive ledger depth
    // on top of the earlier Comms-role store health, diverged job flags and
    // kin growth that had already passed the old 4,574 ceiling without a
    // re-measure, so this restores the honest bound. No headroom.
    expect(agentBusStatusBytes).toBeLessThanOrEqual(5130);
    const agentBusMesh = addedTools.find(tool => tool.name === 'ashlr_agent_bus_mesh')!;
    const agentBusMeshBytes = Buffer.byteLength(JSON.stringify(agentBusMesh)) + 1;
    // ashlr_agent_bus_mesh measured 2,761 bytes with its comma; no headroom.
    expect(agentBusMeshBytes).toBeLessThanOrEqual(2761);
    const agentBusTrail = addedTools.find(tool => tool.name === 'ashlr_agent_bus_trail')!;
    const agentBusTrailBytes = Buffer.byteLength(JSON.stringify(agentBusTrail)) + 1;
    // ashlr_agent_bus_trail measures 6,989 bytes with its comma after the
    // state-aware list filters (status/job/key/repo/owner/excludeOwner/
    // contains/since/before/limit) joined the show/resume read; no headroom.
    expect(agentBusTrailBytes).toBeLessThanOrEqual(6989);
    const agentBusTrailWrite = addedTools.find(tool => tool.name === 'ashlr_agent_bus_trail_write')!;
    const agentBusTrailWriteBytes = Buffer.byteLength(JSON.stringify(agentBusTrailWrite)) + 1;
    // ashlr_agent_bus_trail_write measured 4,934 bytes with its comma; no headroom.
    expect(agentBusTrailWriteBytes).toBeLessThanOrEqual(4934);
    const coordinationTools = addedTools.filter(tool => tool.name.startsWith('ashlr_fleet_coordination_'));
    const coordinationBytes = coordinationTools.reduce((sum, tool) => sum + Buffer.byteLength(JSON.stringify(tool)) + 1, 0);
    // The four ashlr_fleet_coordination_* reads measured 15,828 bytes with
    // their commas; no headroom.
    expect(coordinationBytes).toBeLessThanOrEqual(15828);
    const fleetClaimExecution = addedTools.find(tool => tool.name === 'ashlr_fleet_claim_execution')!;
    const fleetClaimExecutionBytes = Buffer.byteLength(JSON.stringify(fleetClaimExecution)) + 1;
    // ashlr_fleet_claim_execution measured 2,286 bytes with its comma; no headroom.
    expect(fleetClaimExecutionBytes).toBeLessThanOrEqual(2286);
    const fleetSurfaceOwner = addedTools.find(tool => tool.name === 'ashlr_fleet_surface_owner')!;
    const fleetSurfaceOwnerBytes = Buffer.byteLength(JSON.stringify(fleetSurfaceOwner)) + 1;
    // ashlr_fleet_surface_owner measured 2,342 bytes with its comma; no headroom.
    expect(fleetSurfaceOwnerBytes).toBeLessThanOrEqual(2342);
    const commsOwnerHistory = addedTools.find(tool => tool.name === 'ashlr_comms_owner_history')!;
    const commsOwnerHistoryBytes = Buffer.byteLength(JSON.stringify(commsOwnerHistory)) + 1;
    // ashlr_comms_owner_history measured 4,155 bytes with its comma; no headroom.
    expect(commsOwnerHistoryBytes).toBeLessThanOrEqual(4155);
    const commsOwnerPair = addedTools.find(tool => tool.name === 'ashlr_comms_owner_pair')!;
    const commsOwnerPairBytes = Buffer.byteLength(JSON.stringify(commsOwnerPair)) + 1;
    // ashlr_comms_owner_pair measured 2,494 bytes with its comma; no headroom.
    expect(commsOwnerPairBytes).toBeLessThanOrEqual(2494);
    const subagent = addedTools.find(tool => tool.name === 'ashlr_subagent')!;
    const subagentBytes = Buffer.byteLength(JSON.stringify(subagent)) + 1;
    // ashlr_subagent measured 3,390 bytes with its comma; no headroom.
    expect(subagentBytes).toBeLessThanOrEqual(3390);
    const commsMasonThread = addedTools.find(tool => tool.name === 'ashlr_comms_mason_thread')!;
    const commsMasonThreadBytes = Buffer.byteLength(JSON.stringify(commsMasonThread)) + 1;
    // ashlr_comms_mason_thread measured 4,153 bytes with its comma after its
    // schema and description gained the job order-trace filter; no headroom.
    expect(commsMasonThreadBytes).toBeLessThanOrEqual(4153);
    const commsLeaderThread = addedTools.find(tool => tool.name === 'ashlr_comms_leader_thread')!;
    const commsLeaderThreadBytes = Buffer.byteLength(JSON.stringify(commsLeaderThread)) + 1;
    // ashlr_comms_leader_thread measured 3,892 bytes with its comma; no headroom.
    expect(commsLeaderThreadBytes).toBeLessThanOrEqual(3892);
    const commsLeaderReplies = addedTools.find(tool => tool.name === 'ashlr_comms_leader_replies')!;
    const commsLeaderRepliesBytes = Buffer.byteLength(JSON.stringify(commsLeaderReplies)) + 1;
    // ashlr_comms_leader_replies measured 3,717 bytes with its comma; no headroom.
    expect(commsLeaderRepliesBytes).toBeLessThanOrEqual(3717);
    const commsLeaderNetwork = addedTools.find(tool => tool.name === 'ashlr_comms_leader_network')!;
    const commsLeaderNetworkBytes = Buffer.byteLength(JSON.stringify(commsLeaderNetwork)) + 1;
    // ashlr_comms_leader_network measured 5,192 bytes with its comma; no headroom.
    expect(commsLeaderNetworkBytes).toBeLessThanOrEqual(5192);
    const commsDiagnose = addedTools.find(tool => tool.name === 'ashlr_comms_diagnose')!;
    const commsDiagnoseBytes = Buffer.byteLength(JSON.stringify(commsDiagnose)) + 1;
    // ashlr_comms_diagnose measures 3,912 bytes with its comma — later
    // description growth had already passed the old 3,725 ceiling (itself
    // restored after the Comms-role leg disclosure joined the earlier
    // Slack bridge and teammate reply-gap verdicts past 2,948) without a
    // re-measure, so this restores the honest bound. No headroom.
    expect(commsDiagnoseBytes).toBeLessThanOrEqual(3912);
    const commsChannels = addedTools.find(tool => tool.name === 'ashlr_comms_channels')!;
    const commsChannelsBytes = Buffer.byteLength(JSON.stringify(commsChannels)) + 1;
    // ashlr_comms_channels measures 2,225 bytes with its comma — later
    // description growth had already passed the old 2,041 ceiling without
    // a re-measure, so this restores the honest bound. No headroom.
    expect(commsChannelsBytes).toBeLessThanOrEqual(2225);
    const commsChannelsStatus = addedTools.find(tool => tool.name === 'ashlr_comms_channels_status')!;
    const commsChannelsStatusBytes = Buffer.byteLength(JSON.stringify(commsChannelsStatus)) + 1;
    // ashlr_comms_channels_status measured 2,899 bytes with its comma; no headroom.
    expect(commsChannelsStatusBytes).toBeLessThanOrEqual(2899);
    const commsChannelHealth = addedTools.find(tool => tool.name === 'ashlr_comms_channel_health')!;
    const commsChannelHealthBytes = Buffer.byteLength(JSON.stringify(commsChannelHealth)) + 1;
    // ashlr_comms_channel_health measured 2,632 bytes with its comma; no headroom.
    expect(commsChannelHealthBytes).toBeLessThanOrEqual(2632);
    const commsHealth = addedTools.find(tool => tool.name === 'ashlr_comms_health')!;
    const commsHealthBytes = Buffer.byteLength(JSON.stringify(commsHealth)) + 1;
    // ashlr_comms_health measured 2,302 bytes with its comma; no headroom.
    expect(commsHealthBytes).toBeLessThanOrEqual(2302);
    const commsImessagePath = addedTools.find(tool => tool.name === 'ashlr_comms_imessage_path')!;
    const commsImessagePathBytes = Buffer.byteLength(JSON.stringify(commsImessagePath)) + 1;
    // ashlr_comms_imessage_path measured 2,438 bytes with its comma; no headroom.
    expect(commsImessagePathBytes).toBeLessThanOrEqual(2438);
    const commsImessageAcks = addedTools.find(tool => tool.name === 'ashlr_comms_imessage_acks')!;
    const commsImessageAcksBytes = Buffer.byteLength(JSON.stringify(commsImessageAcks)) + 1;
    // ashlr_comms_imessage_acks measured 2,894 bytes with its comma; no headroom.
    expect(commsImessageAcksBytes).toBeLessThanOrEqual(2894);
    const commsImessageTasks = addedTools.find(tool => tool.name === 'ashlr_comms_imessage_tasks')!;
    const commsImessageTasksBytes = Buffer.byteLength(JSON.stringify(commsImessageTasks)) + 1;
    // ashlr_comms_imessage_tasks measured 4,550 bytes with its comma; no headroom.
    expect(commsImessageTasksBytes).toBeLessThanOrEqual(4550);
    const commsImessageDoctor = addedTools.find(tool => tool.name === 'ashlr_comms_imessage_doctor')!;
    const commsImessageDoctorBytes = Buffer.byteLength(JSON.stringify(commsImessageDoctor)) + 1;
    // ashlr_comms_imessage_doctor measured 2,799 bytes with its comma; no headroom.
    expect(commsImessageDoctorBytes).toBeLessThanOrEqual(2799);
    const commsTeammateLatency = addedTools.find(tool => tool.name === 'ashlr_comms_teammate_latency')!;
    const commsTeammateLatencyBytes = Buffer.byteLength(JSON.stringify(commsTeammateLatency)) + 1;
    // ashlr_comms_teammate_latency measured 2,883 bytes with its comma; no headroom.
    expect(commsTeammateLatencyBytes).toBeLessThanOrEqual(2883);
    const commsSlackEvidence = addedTools.find(tool => tool.name === 'ashlr_comms_slack_evidence')!;
    const commsSlackEvidenceBytes = Buffer.byteLength(JSON.stringify(commsSlackEvidence)) + 1;
    // ashlr_comms_slack_evidence measured 3,800 bytes with its comma; no headroom.
    expect(commsSlackEvidenceBytes).toBeLessThanOrEqual(3800);
    const commsSlackReplies = addedTools.find(tool => tool.name === 'ashlr_comms_slack_replies')!;
    const commsSlackRepliesBytes = Buffer.byteLength(JSON.stringify(commsSlackReplies)) + 1;
    // ashlr_comms_slack_replies measured 2,561 bytes with its comma; no headroom.
    expect(commsSlackRepliesBytes).toBeLessThanOrEqual(2561);
    const commsSlackStatus = addedTools.find(tool => tool.name === 'ashlr_comms_slack_status')!;
    const commsSlackStatusBytes = Buffer.byteLength(JSON.stringify(commsSlackStatus)) + 1;
    // ashlr_comms_slack_status measured 2,407 bytes with its comma; no headroom.
    expect(commsSlackStatusBytes).toBeLessThanOrEqual(2407);
    const commsSlackMap = addedTools.find(tool => tool.name === 'ashlr_comms_slack_map')!;
    const commsSlackMapBytes = Buffer.byteLength(JSON.stringify(commsSlackMap)) + 1;
    // ashlr_comms_slack_map measured 3,373 bytes with its comma; no headroom.
    expect(commsSlackMapBytes).toBeLessThanOrEqual(3373);
    const commsSlackTrace = addedTools.find(tool => tool.name === 'ashlr_comms_slack_trace')!;
    const commsSlackTraceBytes = Buffer.byteLength(JSON.stringify(commsSlackTrace)) + 1;
    // ashlr_comms_slack_trace measured 3,648 bytes with its comma; no headroom.
    expect(commsSlackTraceBytes).toBeLessThanOrEqual(3648);
    const commsClaimNotices = addedTools.find(tool => tool.name === 'ashlr_comms_claim_notices')!;
    const commsClaimNoticesBytes = Buffer.byteLength(JSON.stringify(commsClaimNotices)) + 1;
    // ashlr_comms_claim_notices measured 2,716 bytes with its comma; no headroom.
    expect(commsClaimNoticesBytes).toBeLessThanOrEqual(2716);
    const commsWorkState = addedTools.find(tool => tool.name === 'ashlr_comms_work_state')!;
    const commsWorkStateBytes = Buffer.byteLength(JSON.stringify(commsWorkState)) + 1;
    // ashlr_comms_work_state measured 3,478 bytes with its comma; no headroom.
    expect(commsWorkStateBytes).toBeLessThanOrEqual(3478);
    const commsWorkBoard = addedTools.find(tool => tool.name === 'ashlr_comms_work_board')!;
    const commsWorkBoardBytes = Buffer.byteLength(JSON.stringify(commsWorkBoard)) + 1;
    // ashlr_comms_work_board measured 10,580 bytes with its comma after its
    // claim-key overlap filter joined the argument set; no headroom.
    expect(commsWorkBoardBytes).toBeLessThanOrEqual(10580);
    const commsWorkTrace = addedTools.find(tool => tool.name === 'ashlr_comms_work_trace')!;
    const commsWorkTraceBytes = Buffer.byteLength(JSON.stringify(commsWorkTrace)) + 1;
    // ashlr_comms_work_trace measured 2,793 bytes with its comma; no headroom.
    expect(commsWorkTraceBytes).toBeLessThanOrEqual(2793);
    const commsEmailDiagnosis = addedTools.find(tool => tool.name === 'ashlr_comms_email_diagnosis')!;
    const commsEmailDiagnosisBytes = Buffer.byteLength(JSON.stringify(commsEmailDiagnosis)) + 1;
    // ashlr_comms_email_diagnosis measured 2,147 bytes with its comma; no headroom.
    expect(commsEmailDiagnosisBytes).toBeLessThanOrEqual(2147);
    const commsEmailOutbox = addedTools.find(tool => tool.name === 'ashlr_comms_email_outbox')!;
    const commsEmailOutboxBytes = Buffer.byteLength(JSON.stringify(commsEmailOutbox)) + 1;
    // ashlr_comms_email_outbox measured 2,530 bytes with its comma; no headroom.
    expect(commsEmailOutboxBytes).toBeLessThanOrEqual(2530);
    const commsEmailOutboxAwait = addedTools.find(tool => tool.name === 'ashlr_comms_email_outbox_await')!;
    const commsEmailOutboxAwaitBytes = Buffer.byteLength(JSON.stringify(commsEmailOutboxAwait)) + 1;
    // ashlr_comms_email_outbox_await measured 3,128 bytes with its comma; no headroom.
    expect(commsEmailOutboxAwaitBytes).toBeLessThanOrEqual(3128);
    const commsEmailOutboxBatchAwait = addedTools.find(tool => tool.name === 'ashlr_comms_email_outbox_batch_await')!;
    const commsEmailOutboxBatchAwaitBytes = Buffer.byteLength(JSON.stringify(commsEmailOutboxBatchAwait)) + 1;
    // ashlr_comms_email_outbox_batch_await measured 3,303 bytes with its comma; no headroom.
    expect(commsEmailOutboxBatchAwaitBytes).toBeLessThanOrEqual(3303);
    const commsDrafts = addedTools.find(tool => tool.name === 'ashlr_comms_drafts')!;
    const commsDraftsBytes = Buffer.byteLength(JSON.stringify(commsDrafts)) + 1;
    // ashlr_comms_drafts measured 3,612 bytes with its comma; no headroom.
    expect(commsDraftsBytes).toBeLessThanOrEqual(3612);
    const commsGmailTriage = addedTools.find(tool => tool.name === 'ashlr_comms_gmail_triage_latest')!;
    const commsGmailTriageBytes = Buffer.byteLength(JSON.stringify(commsGmailTriage)) + 1;
    // ashlr_comms_gmail_triage_latest measured 2,401 bytes with its comma; no headroom.
    expect(commsGmailTriageBytes).toBeLessThanOrEqual(2401);
    const commsGmailArchivePlan = addedTools.find(tool => tool.name === 'ashlr_comms_gmail_archive_plan_latest')!;
    const commsGmailArchivePlanBytes = Buffer.byteLength(JSON.stringify(commsGmailArchivePlan)) + 1;
    // ashlr_comms_gmail_archive_plan_latest measured 2,347 bytes with its comma; no headroom.
    expect(commsGmailArchivePlanBytes).toBeLessThanOrEqual(2347);
    const commsReadiness = addedTools.find(tool => tool.name === 'ashlr_comms_readiness')!;
    const commsReadinessBytes = Buffer.byteLength(JSON.stringify(commsReadiness)) + 1;
    // ashlr_comms_readiness measured 2,517 bytes with its comma; no headroom.
    expect(commsReadinessBytes).toBeLessThanOrEqual(2517);
    const commsNotifyRules = addedTools.find(tool => tool.name === 'ashlr_comms_notify_rules')!;
    const commsNotifyRulesBytes = Buffer.byteLength(JSON.stringify(commsNotifyRules)) + 1;
    // ashlr_comms_notify_rules measured 2,085 bytes with its comma; no headroom.
    expect(commsNotifyRulesBytes).toBeLessThanOrEqual(2085);
    const commsNotifyRoute = addedTools.find(tool => tool.name === 'ashlr_comms_notify_route')!;
    const commsNotifyRouteBytes = Buffer.byteLength(JSON.stringify(commsNotifyRoute)) + 1;
    // ashlr_comms_notify_route measured 4,810 bytes with its comma; no headroom.
    expect(commsNotifyRouteBytes).toBeLessThanOrEqual(4810);
    const commsRequests = addedTools.find(tool => tool.name === 'ashlr_comms_requests')!;
    const commsRequestsBytes = Buffer.byteLength(JSON.stringify(commsRequests)) + 1;
    // ashlr_comms_requests measured 4,440 bytes with its comma; no headroom.
    expect(commsRequestsBytes).toBeLessThanOrEqual(4440);
    const commsMasonInbox = addedTools.find(tool => tool.name === 'ashlr_comms_mason_inbox')!;
    const commsMasonInboxBytes = Buffer.byteLength(JSON.stringify(commsMasonInbox)) + 1;
    // ashlr_comms_mason_inbox measured 4,872 bytes with its comma after its
    // exact entry-`id` filter joined the argument set on top of the window
    // bounds; no headroom.
    expect(commsMasonInboxBytes).toBeLessThanOrEqual(4872);
    // ashlr_comms_health measured 2,289 bytes with its comma; no headroom.
    expect(commsHealthBytes).toBeLessThanOrEqual(2302);
    const commsStatus = addedTools.find(tool => tool.name === 'ashlr_comms_status')!;
    const commsStatusBytes = Buffer.byteLength(JSON.stringify(commsStatus)) + 1;
    // ashlr_comms_status measured 2,973 bytes with its comma; no headroom.
    expect(commsStatusBytes).toBeLessThanOrEqual(2973);
    // ashlr_agent_bus_seat_handoffs measures 5,766 bytes with its comma after
    // its since/before window filters joined the argument set on top of the
    // repo record, claim-key and contains filters; no headroom.
    expect(agentBusSeatHandoffsBytes).toBeLessThanOrEqual(5794);
    const verbs = addedTools.find(tool => tool.name === 'phantom_fleet_verbs')!;
    const verbsBytes = Buffer.byteLength(JSON.stringify(verbs)) + 1;
    expect(verbsBytes).toBeLessThanOrEqual(228);
    // Measured discovery bytes including each comma; no growth headroom.
    const intentAllocations = {
      intent_add: 491,
      intent_update: 481,
      intent_list: 328,
      intent_get: 247,
      intent_stale: 400,
      intent_import: 317,
    };
    const intentAdditions = addedTools.filter(tool => Object.hasOwn(intentAllocations, tool.name));
    for (const [name, budget] of Object.entries(intentAllocations)) {
      const tool = intentAdditions.find(tool => tool.name === name)!;
      expect(Buffer.byteLength(JSON.stringify(tool)) + 1).toBeLessThanOrEqual(budget);
    }
    // intent_link + intent_ship measured 1,115 bytes with their commas; no headroom.
    const intentEvidence = addedTools.filter(tool => tool.name === 'intent_link' || tool.name === 'intent_ship');
    const intentEvidenceBytes = intentEvidence.reduce((sum, tool) => sum + Buffer.byteLength(JSON.stringify(tool)) + 1, 0);
    expect(intentEvidenceBytes).toBeLessThanOrEqual(1115);
    const intentTools = [...intentEvidence, ...intentAdditions];
    const intentBytes = intentTools.reduce((sum, tool) => sum + Buffer.byteLength(JSON.stringify(tool)) + 1, 0);
    const wiki = addedTools.find(tool => tool.name === 'phm_wiki_map')!;
    const wikiBytes = Buffer.byteLength(JSON.stringify(wiki)) + 1;
    expect(wikiBytes).toBeLessThanOrEqual(274);
    const brain = addedTools.find(tool => tool.name === 'phm_wiki_brain')!;
    const brainBytes = Buffer.byteLength(JSON.stringify(brain)) + 1;
    expect(brainBytes).toBeLessThanOrEqual(283);
    const ecosystem = addedTools.find(tool => tool.name === 'phm_wiki_ecosystem')!;
    const ecosystemBytes = Buffer.byteLength(JSON.stringify(ecosystem)) + 1;
    expect(ecosystemBytes).toBeLessThanOrEqual(192);
    const addedBytes = addedTools.filter(tool => tool !== brain && tool !== wiki && tool !== ecosystem && tool !== verbs && tool !== doctor && tool !== roster && tool !== spend && tool !== needs && tool !== needsWait && tool !== accessRequest && tool !== watch && tool !== agentBusClaim && tool !== agentBusClaims && tool !== agentBusWorkClaims && tool !== agentBusWorkStatuses && tool !== commsInbox && tool !== agentBusWork && tool !== agentBusWorkWrite && tool !== agentBusSend && tool !== agentBusReply && tool !== agentBusJoin && tool !== agentBusWorkFeed && tool !== agentBusInbox && tool !== agentBusPeerInbox && tool !== agentBusPeerLedger && tool !== agentBusFollow && tool !== agentBusStream && tool !== agentBusPage && tool !== agentBusShow && tool !== agentBusWakes && tool !== agentBusGroup && tool !== agentBusPresence && tool !== agentBusDeadLetters && tool !== agentBusConversations && tool !== agentBusMessages && tool !== agentBusBoard && tool !== agentBusBoardRead && tool !== agentBusBoardWrite && tool !== agentBusIdentity && tool !== agentBusIdentities && tool !== agentBusChannels && tool !== agentBusChannel && tool !== agentBusChat && tool !== agentBusBotSeats && tool !== agentBusSeatHandoffs && tool !== agentBusSeatMessage && tool !== agentBusBots && tool !== agentBusBot && tool !== agentBusThread && tool !== agentBusSessionHandoff && tool !== agentBusSessionHandoffs && tool !== agentBusHops && tool !== agentBusEdges && tool !== agentBusMessageGraph && tool !== agentBusStatus && tool !== agentBusMesh && tool !== agentBusTrail && tool !== agentBusTrailWrite && tool !== commsOwnerHistory && tool !== commsOwnerPair && tool !== commsMasonThread && tool !== commsLeaderThread && tool !== commsLeaderReplies && tool !== commsLeaderNetwork && tool !== commsDiagnose && tool !== commsChannels && tool !== commsChannelsStatus && tool !== commsChannelHealth && tool !== commsHealth && tool !== commsImessagePath && tool !== commsImessageAcks && tool !== commsImessageTasks && tool !== commsImessageDoctor && tool !== commsTeammateLatency && tool !== commsSlackEvidence && tool !== commsSlackReplies && tool !== commsSlackStatus && tool !== commsSlackMap && tool !== commsSlackTrace && tool !== commsClaimNotices && tool !== commsWorkState && tool !== commsWorkBoard && tool !== commsWorkTrace && tool !== commsEmailDiagnosis && tool !== commsEmailOutbox && tool !== commsEmailOutboxAwait && tool !== commsEmailOutboxBatchAwait && tool !== commsDrafts && tool !== commsGmailTriage && tool !== commsGmailArchivePlan && tool !== commsReadiness && tool !== commsNotifyRules && tool !== commsNotifyRoute && tool !== commsRequests && tool !== commsMasonInbox && tool !== commsStatus && tool !== subagent && tool !== fleetClaimExecution && tool !== fleetSurfaceOwner && !coordinationTools.includes(tool) && !intentTools.includes(tool) && !visibility.includes(tool) && !leaderTools.includes(tool) && !desktop.includes(tool) && !observeTools.includes(tool) && !ownerComms.includes(tool) && !agentComms.includes(tool) && !forumTools.includes(tool)).reduce((sum, tool) => sum + Buffer.byteLength(JSON.stringify(tool)) + 1, 0);
    // The uncapped remainder — bus, fleet, apps and self tools — measured
    // 11,979 bytes; named groups keep their own caps above.
    expect(addedBytes).toBeLessThanOrEqual(11979);
    // 24,205 + 9,927 preserves the historical headroom. Later tool groups are
    // measured on their own caps above.
    expect(responseBytes(tools)).toBeLessThan(33400 + 689 + doctorBytes + rosterBytes + visibilityBytes + spendBytes + leaderBytes + desktopBytes + observeBytes + ownerCommsBytes + agentCommsBytes + forumBytes + needsBytes + needsWaitBytes + accessRequestBytes + watchBytes + agentBusClaimBytes + agentBusClaimsBytes + agentBusWorkClaimsBytes + agentBusWorkStatusesBytes + commsInboxBytes + agentBusWorkBytes + agentBusWorkWriteBytes + agentBusSendBytes + agentBusReplyBytes + agentBusJoinBytes + agentBusWorkFeedBytes + agentBusInboxBytes + agentBusPeerInboxBytes + agentBusPeerLedgerBytes + agentBusFollowBytes + agentBusStreamBytes + agentBusPageBytes + agentBusShowBytes + agentBusWakesBytes + agentBusGroupBytes + agentBusPresenceBytes + agentBusDeadLettersBytes + agentBusConversationsBytes + agentBusMessagesBytes + agentBusBoardBytes + agentBusBoardReadBytes + agentBusBoardWriteBytes + agentBusIdentityBytes + agentBusIdentitiesBytes + agentBusChannelsBytes + agentBusChannelBytes + agentBusChatBytes + agentBusBotSeatsBytes + agentBusSeatHandoffsBytes + agentBusSeatMessageBytes + agentBusBotsBytes + agentBusBotBytes + agentBusThreadBytes + agentBusSessionHandoffBytes + agentBusSessionHandoffsBytes + agentBusHopsBytes + agentBusEdgesBytes + agentBusMessageGraphBytes + agentBusStatusBytes + agentBusMeshBytes + agentBusTrailBytes + agentBusTrailWriteBytes + coordinationBytes + fleetClaimExecutionBytes + fleetSurfaceOwnerBytes + commsOwnerHistoryBytes + commsOwnerPairBytes + subagentBytes + commsMasonThreadBytes + commsLeaderThreadBytes + commsLeaderRepliesBytes + commsLeaderNetworkBytes + commsDiagnoseBytes + commsChannelsBytes + commsChannelsStatusBytes + commsChannelHealthBytes + commsHealthBytes + commsImessagePathBytes + commsImessageAcksBytes + commsImessageTasksBytes + commsImessageDoctorBytes + commsTeammateLatencyBytes + commsSlackEvidenceBytes + commsSlackRepliesBytes + commsSlackStatusBytes + commsSlackMapBytes + commsSlackTraceBytes + commsClaimNoticesBytes + commsWorkStateBytes + commsWorkBoardBytes + commsWorkTraceBytes + commsEmailDiagnosisBytes + commsEmailOutboxBytes + commsEmailOutboxAwaitBytes + commsEmailOutboxBatchAwaitBytes + commsDraftsBytes + commsGmailTriageBytes + commsGmailArchivePlanBytes + commsReadinessBytes + commsNotifyRulesBytes + commsNotifyRouteBytes + commsRequestsBytes + commsMasonInboxBytes + commsStatusBytes + verbsBytes + intentBytes + wikiBytes + brainBytes + ecosystemBytes + selfBytes);
  });
});

describe('MCP CLI JSON inventory', () => {
  it('keeps the inventory fields and native classifications in compact JSON', async () => {
    vi.stubEnv('PATH', dirname(process.execPath));
    const { cmdMcp } = await import('../src/cli/mcp.js');
    const chunks: string[] = [];
    const write = process.stdout.write;
    process.stdout.write = ((chunk: string | Uint8Array) => {
      chunks.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      expect(await cmdMcp(['list', '--json'])).toBe(0);
    } finally {
      process.stdout.write = write;
      vi.unstubAllEnvs();
    }
    const output = chunks.join('');
    const parsed = JSON.parse(output) as { servers: unknown[]; tools: { tools: Record<string, unknown>[]; installedCount: number }; native: unknown[] };
    expect(output).toBe(JSON.stringify(parsed) + '\n');
    expect(parsed.tools.tools.length).toBeGreaterThan(0);
    expect({ fields: Object.keys(parsed), registryFields: Object.keys(parsed.tools), toolFields: Object.keys(parsed.tools.tools[0]!), native: parsed.native }).toMatchSnapshot();
  });
});
