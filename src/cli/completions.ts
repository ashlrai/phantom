/**
 * cli/completions.ts — `ashlr completions zsh|bash` (M31).
 *
 * Emits a STATIC shell-completion script generated from the top-level command
 * table. Install:
 *   zsh:  ashlr completions zsh  > ~/.zsh/completions/_ashlr   (fpath dir)
 *   bash: ashlr completions bash > ~/.local/share/bash-completion/completions/ashlr
 *
 * Read-only: prints to stdout, writes nothing. Exit codes: 0 / 2 bad usage.
 */

import { makeColors, isTty } from './ui.js';

/**
 * Top-level commands (kept in sync by test/m31.cli-agent.test.ts AND, since
 * M-cli-audit, by a structural drift test — test/cli-registry-drift.test.ts —
 * that parses the real dispatch switch in src/cli/index.ts and fails if this
 * list (or HELP_ENTRIES) ever falls out of sync with it again).
 */
export const TOP_LEVEL_COMMANDS: string[] = [
  'graph',
  'index', 'go', 'status', 'ls', 'open', 'tidy', 'config', 'doctor', 'companions', 'team', 'approvals', 'decisions', 'org', 'lanes', 'steward', 'improve', 'autopilot', 'metrics', 'jobs', 'recut', 'self', 'empties', 'shipped', 'mobile', 'throughput', 'merges', 'home', 'today', 'asks', 'needs-you', 'subagent', 'init',
  'setup', 'install', 'mcp', 'run', 'runs', 'eval', 'pulse', 'pulse-export', 'pulse-test', 'land',
  'new', 'ship', 'recall', 'learn', 'genome',
  'self-swap', 'self-update', 'update', 'upgrade', 'desktop', 'desktop-update', 'desktopctl', 'apps', 'browser', 'app', 'spec', 'swarm', 'swarms', 'tui', 'dash', 'dashboard', 'serve', 'models',
  'gh', 'vercel', 'website', 'wire', 'notify', 'telemetry', 'router', 'router-calibration', 'node', 'sandbox', 'audit',
  'enroll', 'backlog', 'inbox', 'ideas', 'claim', 'daemon', 'worker', 'ask', 'knowledge', 'reflect',
  'health', 'goals', 'pr', 'prs', 'fleet', 'recovery', 'manager', 'vision', 'goal', 'loop',
  'roadmap', 'stack', 'ecosystem', 'digest', 'sweep', 'seams', 'verify', 'engineering-receipt', 'verify-safety', 'verify-pr', 'release-articles', 'release', 'releases', 'local', 'preflight',
  'conductor-permit', 'signals', 'friction',
  'onboard', 'demo', 'orient', 'docs', 'completions', 'plugins', 'x', 'comms', 'comms-agent', 'mason', 'outbox',
  'agentnet', 'amplify', 'channels', 'context', 'connectors', 'imessage', 'memory', 'route', 'role', 'radar', 'observe', 'growth', 'world', 'settings', 'drafts', 'forum',
  'director', 'best-of-n', 'invent', 'resource', 'resources', 'repos', 'usage', 'version', 'help',
  'skills', 'universe', 'runtime', 'tune', 'tools', 'inventory', 'pools', 'quota', 'messages', 'map',
  // Dispatched by index.ts but previously missing here, so completion and
  // "did you mean" were blind to them (caught by cli-registry-drift).
  'verse', 'console', 'local-runtime',
  // V3.10 Track B: standing authority, the Leader, fleet mirrors.
  'authority', 'leader', 'mirror', 'owner-live', 'owner',
  // 3.11 cloud lane.
  'cloud',
  // 3.15 Devin lane.
  'devin',
  'bots', 'bundle',
  'openai-agents',
  'agents',
  'benchmark', 'queue', 'issues', 'incident', 'chain', 'select', 'job', 'pool', 'admission',
  // 3.15 automations.
  'automations', 'routines',
  // 3.15 Jev decision layer.
  'jev',
  // 3.15 private repo wiki.
  'wiki',
  // 3.15 versioned playbooks.
  'playbook',
  // Code mode: compiled, replayable job scripts.
  'codemode',
  // receipt.v1: `receipt` is the same as `fleet receipt`.
  'receipt',
  // Shared task board: `bus` is the same as `fleet bus`.
  'bus',
  // Dispatched by index.ts but missing here (caught by cli-registry-drift).
  'worktrees', 'drive', 'bets', 'plan', 'budget', 'capacity', 'top', 'sessions', 'checkpoint',
  // Stigmergic coordination markers (RQ-SWE5-STIGMERGY).
  'trail',
  // Estate cards and daily CI metrics (RQ-ESTATES, RQ-CIMETRICS).
  'estates', 'ci', 'ci-metrics', 'daily-fix', 'main',
  // Recurring failure library (RQ-PHX-FAILURE-LIBRARY).
  'failures',
  // Read-only disk report for agent worktrees (RQ-DISKFLOW).
  'disk',
  // What is loading this computer, by group (RQ-HOSTLOADN18PQ8).
  'host',
  // Standing disk maintenance: plan/apply reclaim classes (RQ-DISKMAINT).
  'disk-maint',
  // Read-only view of every pooled computer (RQ-NODESN17RQ8). `autonomy` was
  // dispatched but missing here, which kept cli-registry-drift red on master.
  'nodes', 'autonomy',
  // Eng Ops incident auto-fix (RQ-SELF-AWARE-AUTOFIX-1).
  'autofix',
  // Changed-file tests and the fleet event feed.
  'test', 'check', 'feed',
  'work', 'worklog', 'log', 'library', 'decide', 'spend',
  // Dispatched by index.ts but missing here (caught by cli-registry-drift).
  'constitution', 'wb', 'caps',
  // COS report pages for the loopback dashboard (RQ-COS-PAGES-1).
  'pages',
  'publish',
  // The typed command catalog the desktop palette also lists (RQ-CMDPALN17TQ8).
  'commands',
];

/** Subcommands per top-level command (first-position completion only). */
const SUBCOMMANDS: Record<string, string[]> = {
  resources: ['plan', 'evidence', 'stale', 'sample', 'ledger', 'personal', 'claude-promotion', 'profile', 'launcher', 'autopilot', 'pool',
    '--json', '--watch', '--write-advice', '--runs-dir', '--resource', '--resets', '--expires', '--source', '--kind', '--observed-at', '--help'],
  outbox: ['from-log', '--help'],
  docs: ['cli', '--agent', '--check', '--json', '--help'],
  approvals: ['ask', 'answer', '--team', '--question', '--options', '--expires', '--by', '--json', '--help'],
  subagent: ['spawn', 'list', 'result'],
  graph: ['nodes', 'node', 'edges', 'status', 'neighbors', 'export', 'cycles', 'path', '--fleet', '--seats', '--json', '--help'],
  sweep: ['report'],
  check: ['--base', '--json', '--help'],
  companions: ['--json', '--root', '--bin-dir', '--secrets-bin', '--locus-bin', '--lexicon-bin', '--help'],
  disk: ['--wt-dir', '--runs-dir', '--tmp-dir', '--json', '--help'],
  nodes: ['plan', 'doctor', 'pool', 'offload', 'dispatch', '--json', '--can-take', '--node', '--discover', '--dry-run', '--help'],
  // Mirror the verb switch in src/cli/org.ts (cmdOrg) and src/cli/team.ts (cmdTeam);
  // onboard is flag-driven (src/cli/onboard.ts + onboard-ecosystem.ts), no verbs.
  org: ['show', 'join', 'plan', 'init', 'leave', '--file', '--json', '--text', '--minutes', '--member', '--machine', '--name', '--lane', '--agent', '--queue', '--help'],
  team: ['list', 'add', 'show', 'view', 'join', 'invite', 'remove', 'role', 'link', 'approve', 'deny', 'claim', 'release', 'say', 'export', 'import',
    '--team', '--as', '--json', '--pools', '--lanes', '--seats', '--share', '--repos', '--slack', '--email', '--phone', '--verified', '--role', '--branch', '--path', '--reason', '--ttl-min', '--dry-run', '--apply', '--out', '--file', '--help'],
  // Mirror the verb switch in src/cli/improve.ts (cmdImprove).
  improve: ['propose', 'register', 'measure', 'outcomes', 'sync-backlog', 'discover', 'observe', 'promote', 'lessons', 'knowledge', 'nightly', 'learning', 'experiment', 'proposal-prs',
    '--team', '--open-pr', '--repo', '--repeat', '--dry-run', '--queue-merge', '--limit', '--json', '--help'],
  onboard: ['--yes', '--json', '--rollback', '--kill', '--locus-firm', '--ecosystem', '--grant', '--plan', '--select', '--help'],
  map: ['edges', 'replay', '--json', '--help'],
  role: ['status', 'decide', 'claim', 'heartbeat', 'release', 'leader', 'planner', 'reviewer',
    '--agent', '--seat', '--epoch', '--ttl-ms', '--context-tokens', '--exclude', '--json', '--help'],
  'disk-maint': ['schedule', '--apply', '--inventory', '--json', '--only', '--allow', '--compress-days', '--prune-days', '--worktree-failed-hours', '--help'],
  autofix: ['--apply', '--dry-run', '--json', '--only', '--older-than', '--stuck-minutes', 'release-stuck-draft', 'launchd-crashloop', 'stuck-lane', 'outside-load', '--help'],
  desktop: ['install', 'update', 'status', 'list-apps', 'windows', 'focus', 'read', 'scroll', 'type', 'click', 'screenshot', 'doctor', 'self', 'snapshot', 'navigate', 'act', 'check', '--section', '--anchor', '--test-id', '--action', '--include-image', '--update-baseline', '--upgrade', '--rollback', '--require-app', '--owner-confirm', '--to', '--apply', '--json', '--app', '--window', '--text', '--x', '--y', '--dx', '--dy', '--ref', '--help'],
  'desktop-update': ['inspect', 'prepare', 'apply', '--help'],
  desktopctl: ['capabilities', 'doctor', 'status', 'run', '--task', '--timeout', '--poll', '--json', '--help'],
  app: ['update', 'status', 'steer', '--text', 'restart', '--json', '--help'],
  radar: ['list', 'run', 'diff', '--json', '--help'],
  mason: ['thread', 'digest', '--since', '--post', '--json', '--help'],
  'comms-agent': ['status', 'run', 'drafts', 'inbox', 'archive', 'runs', 'sends', 'intake', '--json', '--dir', '--lanes', '--file', '--class', '--help'],
  claim: ['acquire', 'release', '--lane', '--reason', '--json', '--help'],
  pools: ['spenddown', 'waste', 'discover', 'nodes', 'add', 'test', 'remove', '--text', '--json', '--watch', '--interval', '--sync', '--help'],
  usage: ['sensors', 'pools', 'spend', 'pace', 'limits', 'producers', 'live', 'resource-live', 'resource-evidence', 'history', 'validate', '--lane', '--json', '--refresh', '--file', '--watch', '--force', '--show', '--browser', '--headed', '--interval', '--queue-dir', '--bus-dir', '--runs-dir', '--targets', '--help'],
  observe: ['session', '--json', '--human-steps', '--bottlenecks', '--prs', '--days', '--claim-minutes', '--help'],
  budget: ['show', 'add', 'get', 'set', '--json', '--provider', '--period', '--usd', '--bucket', '--remaining', '--reset-at', '--at', '--source', '--input', '--help'],
  world: ['get', '--json', '--refresh', '--help'],
  chain: ['verify', '--json', '--help'],
  incident: ['report', 'receipts', '--json', '--help'],
  browser: ['doctor', 'open', 'tabs', 'shot', 'close', '--browser', '--json', '--help'],
  apps: ['list', 'log', 'open', 'quit', 'restart', 'focus', 'status', 'suggest', 'request', '--pressure', '--need-mb', '--limit', '--json', '--help'],
  // Mirrors the verb check in src/cli/repos-rank.ts (cmdReposRank).
  repos: ['list', 'add', 'remove', 'stage', 'priority', 'rank', 'proposals', '--json', '--recompute', '--help'],
  'release-articles': ['status', 'metadata', 'enable', 'disable', 'import', 'sync', '--help'],
  release: ['status', 'notes', 'autonomy', 'cadence', '--since', '--write', '--json', '--file', '--help'],
  releases: ['--json', '--help'],
  agents: ['apps', 'bus', 'chat', 'conversations', 'edges', 'help', 'list', 'mesh', 'messages', 'roster', 'show', 'validate', 'versions'],
  // Mirror the verb switch in src/cli/wb.ts (cmdWb).
  wb: ['secrets', 'steer', 'reprioritize', 'stop', '--text', '--priority', '--apply', '--json', '--help'],
  'openai-agents': ['sessions', 'inspect', 'turns', 'help'],
  queue: ['stats', 'report', 'add', 'claim', 'done', 'block', 'replay', 'list', 'import', 'export', 'spawn', 'promote', 'serve', 'stuck', 'top', 'lane', 'drop', 'supply', 'autofill', 'yield', 'wait', 'batches', 'coalesce', 'supersede', 'dupcheck', 'dedupe', 'visits-sync', '--help'],
  land: ['auto', '--repo', '--apply', '--json', '--help'],
  job: ['cost', 'tail', 'show', 'pause', 'resume', 'stop', 'move', 'say', 'notes', '--help'],
  admission: ['explain', '--json', '--help'],
  benchmark: ['run', '--compare-reports', 'help'],
  metrics: ['summary', 'dashboard', 'record', 'recommend', 'rate', 'merges', 'ingest', 'levers', 'leverage', 'leverage-mix', 'idle', 'impact', 'templates', 'prod', 'loop', 'help'],
  plan: ['check', 'dup', 'help'],
  bets: ['check', 'propose', 'suggest', 'explain', 'list', 'launch', 'score', 'kill', 'help'],
  config: ['get', 'set', 'path', 'effective'],
  mcp: ['list', 'doctor', 'install', 'ecosystem', 'run', 'fleet', 'context', 'docs'],
  run: ['show'],
  bundle: ['export', 'inspect', 'import'],
  router: ['rank', 'serve', 'models', 'pick', 'config', 'catalog', 'outcomes', 'tune'],
  spec: ['new', 'list', 'show', 'refine'],
  swarm: ['show', 'verify', 'approve', 'rollback', 'pilot', 'pilot-report'],
  verify: ['change', 'done', '--worktree', '--checks', '--contract', '--plan', '--help'],
  models: ['list', 'check', 'radar', 'pull', 'start', 'inventory', 'routing', 'verify'],
  gh: ['pr', 'issue', 'ci'],
  vercel: ['ls', 'logs'],
  website: ['status', 'auto', 'pause', 'off', 'request', 'run', 'prepare', 'commission'],
  wire: ['claude', 'codex', 'cursor', 'gemini', 'all', 'status'],
  notify: ['test', 'session', 'route', 'rules'],
  telemetry: ['status', 'test', 'routing', 'merge-throughput'],
  tune: ['prepare', 'evaluate', 'drills', 'grade'],
  node: ['bootstrap', 'join', 'beat', 'enqueue', 'plan', 'pull', 'renew', 'complete', 'release', 'withdraw', 'result', 'bridge', 'list', 'status', 'leave', 'pool', 'watch', 'worker', 'run-once', 'rpc', 'lanes', 'capacity', 'route', 'measure', 'readiness', 'task-digest', 'self-update', 'light', 'replica', '--leader', 'contributor'],
  pool: ['runway', 'admission', 'gate', 'why', 'help', '--json', '--runs-dir', '--help'],
  worktrees: ['report', 'prune', '--json', '--reap', '--dry-run', '--apply', '--plan', '--status', '--stale-hours', '--dir', '--help'],
  route: ['explain', 'seats', 'decide', 'failover', 'fit', 'shadow', '--json', '--input', '--root', '--failed-lane', '--failure', '--attempted', '--record', '--worktree', '--help'],
  sandbox: ['list', 'diff', 'cleanup', 'gc'],
  enroll: ['add', 'remove', 'list', 'kill'],
  backlog: ['refresh', 'plan', 'lint'],
  inbox: ['list', 'show', 'approve', 'submit', 'reject', 'automerge'],
  daemon: [
    'start', 'stop', 'status', 'activation-preflight', 'activate',
    'recover-state', 'resolve-state', 'install', 'uninstall', 'service-status',
    'pause', 'resume', 'doctor', 'health',
  ],
  lanes: ['pool', 'held', 'yield', 'caps', 'pressure', 'fit', 'health', 'route', '--json', '--help'],
  worker: ['setup', 'status'],
  prs: ['triage'],
  pr: ['recut-check', 'resolve-conflicts', '--repo', '--pr', '--limit', '--root', '--out', '--allowlist', '--apply', '--json'],
  fleet: [
    'status', 'session', 'watch', 'events', 'lanes', 'lane-slots', 'direction', 'init', 'pause', 'resume', 'doctor',
    'automerge-canary', 'receipt', 'evidence', 'scorecard', 'oversight', 'loop',
    'judge-traces', 'judge-health', 'optimize-prompt', 'xreview', 'queue', 'outcomes', 'backlog',
    'empties', 'shed-plan', 'deploy-plan', 'job-latency', 'supply', 'eval-prs-export', 'eval-report', 'feedback', 'repo-rate', 'runs', 'journal', 'parked', 'slow-prs', 'pr-hygiene', 'merge-batch', 'merge-batch-run', 'rebase-plan', 'merge-plan', 'merge-throughput', 'bus', 'usage', 'research-digest', 'research-restock', 'test-supply', 'ideation', 'drive', 'wt-census', 'unfed', 'autopilot', 'launches', 'lane-auth', 'reverts', 'vitals',
    // Registered verbs the docs show (see FLEET_SUBCOMMAND_LOADERS). Each one
    // passes test/cli-help-no-side-effects; a registry verb whose --help still
    // misbehaves stays out until it is fixed.
    'activity', 'admission', 'agent-conversations', 'agent-follow', 'agent-inbox', 'agent-roster', 'api-pools', 'apps-follow', 'apps-recovery-state', 'apps-status', 'apps-watch', 'asks',
    'bin-diff', 'board', 'bot-seats', 'bots', 'brains', 'bridge-check', 'brief-send', 'bus-adapters', 'bus-claim', 'bus-claim-key', 'bus-claims', 'bus-dead-letters', 'bus-follow', 'bus-group', 'bus-hops', 'bus-mailbox', 'bus-read', 'bus-reply', 'bus-reply-stdin', 'bus-send', 'bus-show', 'bus-status', 'bus-thread', 'bus-transport', 'caps-route', 'channel-health', 'channel-list', 'channel-presence', 'channel-read', 'channels-overview', 'channels-status', 'chat', 'chief-of-staff', 'ci-nightly', 'ci-plan', 'ci-receipt-await', 'ci-receipt-await-batch', 'ci-resume-inputs',
    'claim-bind', 'claim-drift', 'claim-execution', 'claim-notices', 'comms-agent', 'comms-diagnose', 'comms-health', 'comms-inbox', 'comms-readiness', 'comms-requests', 'comms-status', 'config', 'conflict-risk', 'context-drain', 'coordination',
    'cos', 'cos-decline', 'cos-loop', 'cos-reconcile', 'cos-work', 'dead-heads', 'dep-gate', 'dirty-landed', 'disk',
    'disk-forecast', 'disk-sweep', 'dispatch-events', 'done-evaluate', 'done-plan', 'dot-handoff', 'drafts', 'drift', 'edges',
    'email-diagnosis', 'email-outbox', 'email-outbox-await', 'email-outbox-batch-await', 'empty-causes', 'empty-merges', 'forum', 'glance', 'grok-usage', 'guardian-compact', 'guardian-retry', 'guardian-stuck', 'guardian-verify', 'guidance',
    'handoff-receive', 'handoff-reply', 'health', 'health-age', 'heartbeat', 'held', 'hostload',
    'ideation-status', 'identities', 'idle-lanes', 'imessage-acks', 'imessage-doctor', 'imessage-path', 'imessage-tasks', 'inbox-acks', 'intent', 'intent-evidence', 'intent-sweep',
    'intent-import', 'intent-read', 'intent-summary', 'kept-worktrees', 'lane-hold', 'lane-idle', 'lane-reward', 'lane-share',
    'lane-stall', 'lane-starve', 'lane-supply', 'lane-target', 'lane-truth', 'launch-stall-why', 'launchable', 'leader-facts', 'leader-health', 'leader-network', 'leader-replies', 'leader-thread', 'load',
    'login-health', 'machine', 'main-health', 'main-red-age', 'main-repair-time', 'map', 'mason-digest', 'mason-inbox', 'mason-thread', 'memory',
    'mesh',
    'job', 'job-current', 'job-current-batch', 'job-current-snapshot', 'job-history-batch', 'job-patch', 'merge-identity', 'merge-latency', 'merge-queue-age', 'merge-recover', 'merge-retry', 'message-graph', 'messages', 'metrics',
    'mission', 'needs', 'needs-answer', 'needs-resolve', 'needs-you', 'notify-route', 'notify-rules', 'open-prs', 'orchestrate', 'orchestration-read', 'order-notices', 'order-state', 'orders', 'org', 'org-board', 'org-sync',
    'output-eval', 'outside-outcomes', 'owner-history', 'owner-live', 'owner-pair', 'owner-pull', 'owner-thread', 'pace', 'path-cochanges', 'path-history', 'peer-inbox', 'peer-ledger', 'pool-reach', 'pools', 'processes', 'profile', 'proof',
    'publication-evidence', 'pulse', 'queue-age', 'queue-counts', 'queue-latency', 'queue-lint', 'queue-parked', 'queue-repeats',
    'queue-shape', 'ready-bad', 'ready-supply', 'rebase-status', 'recheck', 'recheck-record', 'recut-check', 'red-merges', 'release-candidate', 'release-chain', 'repin-queue', 'replay',
    'reply-state', 'republish', 'resources', 'restock', 'returns-check', 'review-pick', 'roster', 'router-weights',
    'running', 'runtime', 'runtime-identity', 'seat-handoffs', 'seat-message', 'self-tick', 'send-owner', 'session-handoffs', 'slack', 'slack-evidence', 'slack-trace', 'starved', 'status-api',
    'stranded', 'stray-slots', 'stray-stop', 'stuck',
    'stuck-fixes', 'stuck-prs', 'subagent', 'superseded', 'superseded-close', 'surface-owner', 'sync',
    'tailnet-peers', 'teammate-latency', 'teammate-texts', 'teammates', 'trail', 'trail-write', 'trim', 'usage-history', 'wakes', 'waste', 'waste-risk',
    'work-board', 'work-claim', 'work-claim-next', 'work-claims', 'work-feed', 'work-mine', 'work-result', 'work-state', 'work-status', 'work-statuses', 'work-trace', 'work-write', 'workers', 'worklog', 'worktree-stale', 'wt-audit',
    'yield', 'graph', 'release-backlog', 'verbs',
  ],
  bus: ['thread', 'task', 'board', 'send', 'inbox', 'ack', 'recent', '--since', '--before', '--from', '--to', '--body', '--id', '--priority', '--ttl', '--limit', '--peer', '--root', '--queue-root', '--json', '--help'],
  estates: ['--repo', '--json', '--help'],
  'ci': ['baseline', 'reruns', 'risk-tier', '--repo', '--json', '--queue', '--queue-file', '--apply', '--help'],
  'ci-metrics': ['--json', '--help'],
  failures: ['scan', 'library', 'verify', 'propose', '--runs-dir', '--ci-dir', '--ci-runs', '--repo', '--days', '--min-traces', '--write', '--json', '--help'],
  main: ['blame', '--repo', '--good', '--bad', '--check', '--timeout-ms', '--json', '--help'],
  'daily-fix': ['validate', 'filter', 'dispatch', 'parse-fixup', '--json', '--help'],
  recovery: ['list', 'inspect', 'attest', 'abandon'],
  knowledge: ['build', 'impact', 'graph', 'context-pack', 'edit-preflight'],
  ask: ['status', '--help', '--json', '--repo', '--allow-cloud', '--jobs'],
  wiki: ['build', 'status', 'show', 'ask', 'map', 'brain', 'ecosystem'],
  reflect: ['playbooks', 'propose', 'harness-digest'],
  health: ['propose'],
  goals: [
    'add', 'list', 'show', 'plan', 'advance', 'status', 'recover-stale',
    'repair-timestamps', 'pause', 'resume', 'skip', 'reorder', 'delete',
  ],
  'conductor-permit': ['request', 'mint', 'inspect', 'stage'],
  vision: ['show', 'review', 'preview', 'shadow', 'approve', 'reconcile', 'set'],
  eval: ['attention', 'swe-bench', 'router', 'dataset', 'prompts', 'passk', 'checkpoints'],
  learn: ['propose'],
  genome: ['recall', 'learn', 'teach', 'consolidate', 'export', 'playbook'],
  comms: ['status', 'thread', 'send-owner', 'send-test', 'cycle', 'ask', 'digest', 'ask-vision', 'ask-merges', 'setup-telegram', 'telegram-brand', 'inbox', 'bus', 'requests', 'leader-network', 'email-drop', 'email-cycle', 'setup-email', 'pair-telegram', 'diagnose', 'health'],
  memory: ['add', 'list', 'search', 'forget', '--kind', '--source', '--json', '--help'],
  library: ['show', 'list', '--kind', '--since', '--q', '--json', '--text', '--help'],
  friction: ['note', '--status', '--owner', '--runs-dir', '--no-record', '--json', '--help'],
  tools: ['parity', 'requires', '--needs', '--text', '--help'],
  messages: ['--since', '--before', '--agent', '--limit', '--text', '--help'],
  connectors: ['add', 'list', 'remove', 'show', 'import', 'run', 'exec', 'config', 'mesh', 'tool', '--json', '--help'],
  agentnet: ['peers', 'channels', 'identity', '--json', '--help'],
  amplify: ['status', 'tick', 'goal', '--json', '--help'],
  channels: ['add', 'status', 'slack', 'map', 'probe', 'reply-state', 'run', '--seconds', '--json', '--help'],
  forum: ['channels', 'read', 'commitments', 'post', 'reply', 'invite', 'bridge', 'sweep', 'standup', 'tick',
    '--channel', '--thread', '--limit', '--done', '--id', '--author', '--kind', '--body', '--parent', '--title',
    '--payload', '--client-id', '--signature', '--member', '--adapter', '--disabled', '--metrics', '--json', '--help'],
  stack: ['status', 'list', 'providers', 'recommend', 'scan', 'doctor', 'add', 'apply'],
  ecosystem: ['doctor', 'changelog'],
  roadmap: ['run', 'resume', 'status'],
  seams: ['status'],
  completions: ['zsh', 'bash'],
  commands: ['--json', '--help'],
  plugins: ['init', 'list', 'info', 'enable', 'disable'],
  skills: ['list', 'audit', 'deprecate', 'revoke'],
  pages: ['publish', 'list', '--json', '--help'],
  publish: ['resume', 'orphans', 'sweep', '--branch', '--repo', '--runs-dir', '--apply', '--limit', '--json', '--help'],
  runtime: ['install', 'status', 'rollback', 'run'],
  // Mirrors the verb switch in src/cli/local-runtime.ts (cmdLocalRuntime).
  'local-runtime': ['status', 'start', 'stop', 'restart', 'reshape', 'install', 'uninstall', 'logs', 'resolve-model', 'missing-model-guard'],
  // Mirrors the verb switch in src/cli/authority.ts (runAuthorityCli).
  authority: ['status', 'switch', 'stop', 'clear-stop', 'revoke', 'draft', 'grant', 're-approve', 'ledger', 'surface', 'protect', 'github-app', 'rotate-provenance', 'setup', 'resident', 'claude-signin', 'help'],
  // Mirror the verb switches in src/cli/leader.ts (runLeaderCli) and src/cli/mirror.ts (runMirrorCli).
  // oversight-plist only PRINTS the nightly LaunchAgent (install is by hand) —
  // listed so the verb is discoverable, not hidden behind `leader help`.
  leader: ['show', 'brief', 'run', 'tick', 'veto', 'status', 'ask', 'org', 'assign', 'oversight-plist', 'say', 'thread', 'answer', 'approve', 'directives', 'inbox', 'replies', 'seat', 'help'],
  mirror: ['list', 'add', 'sync', 'path', 'remove', 'reconcile', 'release', 'help'],
  // Mirror the verb switch in src/cli/cloud.ts (runCloudCli).
  capacity: ['publish'],
  // Mirror the verb switch in src/cli/checkpoint.ts (cmdCheckpoint): resume
  // and save read/write agent checkpoints; handoff delegates to
  // src/cli/session-handoff.ts (cmdSessionHandoff).
  checkpoint: ['resume', 'save', 'handoff', '--json', '--help'],
  // Mirror the verb switch in src/cli/caps.ts (cmdCaps).
  caps: ['list', 'validate', 'generate', '--registry', '--out', '--check', '--pin-stage', '--json', '--help'],
  // Mirror the verb switch in src/cli/trail.ts (cmdTrail).
  trail: ['claim', 'beat', 'release', 'save', 'list', 'show', 'resume', 'sweep', '--json', '--help'],
  // Mirror the verb switch in src/cli/sessions.ts (cmdSessions).
  sessions: ['tail', 'thread', 'threads', 'find', 'list', 'revoke', 'create', 'show', 'resume', 'terminate', 'reconcile', 'help', '--lane', '--repo', '--json'],
  cloud: ['launch', 'list', 'refresh', 'improve', 'budget', 'backlog', 'stats', 'help'],
  // Mirror the verb switch in src/cli/jev.ts (runJevCli).
  jev: ['status', 'test', 'help'],
  // Mirror the verb switch in src/cli/devin.ts (runDevinCli).
  bots: ['list', 'show', 'create', 'explain', 'seats', 'handoff', 'handoffs', 'message', 'help'],
  devin: ['connect', 'disconnect', 'seat', 'enable', 'disable', 'fleet', 'status', 'launch', 'list', 'refresh', 'message', 'budget', 'bus', 'land', 'autoland', 'review', 'signals', 'help'],
  // Mirror the verb switch in src/cli/playbook.ts (runPlaybookCli).
  playbook: ['list', 'show', 'new', 'edit', 'run', 'help'],
  // Mirror the verb switch in src/cli/codemode.ts (runCodemodeCli).
  codemode: ['status', 'compile', 'replay', 'savings', 'candidates', 'help'],
  // Mirror the verb switch in src/cli/automations.ts (runAutomationsCli).
  automations: ['list', 'templates', 'add', 'import', 'enable', 'disable', 'remove', 'fire', 'help'],
  // Mirror the verb switch in src/cli/routines.ts (runRoutinesCli).
  routines: ['list', 'status', 'tick', 'migrate', 'launchd', 'run', 'explain', 'export', 'import', 'rebalance', 'help'],
  // Mirrors the dispatch in src/cli/universe.ts (cmdUniverse).
  universe: ['demo', 'init', 'run', 'status', 'archive', 'campaign', 'portfolio', 'integration', 'deliver', 'deliveries', 'graph', 'compare',
    'controller', 'console', 'resources', 'firm', 'preparation-measurement', 'preparation-measurement-capture',
    'preparation-measurement-compare', 'preparation-measurement-calibrate', 'help'],
};

const FLEET_AUTOMERGE_CANARY_SUBCOMMANDS = [
  'status', 'prepare-shadow', 'activate-shadow', 'halt', 'reconcile',
];

function zshScript(): string {
  const subcases = Object.entries(SUBCOMMANDS)
    .map(([cmd, subs]) => `      ${cmd}) _values 'subcommand' ${subs.map((s) => `'${s}'`).join(' ')} ;;`)
    .join('\n');
  return `#compdef ashlr phm
# Phantom zsh completions — generated by \`phm completions zsh\`; also supports ashlr.
_ashlr() {
  local -a _ashlr_cmds
  _ashlr_cmds=(${TOP_LEVEL_COMMANDS.map((c) => `'${c}'`).join(' ')})
  if (( CURRENT == 2 )); then
    _values 'ashlr command' "\${_ashlr_cmds[@]}"
  elif (( CURRENT == 3 )); then
    case "\${words[2]}" in
${subcases}
      *) _files ;;
    esac
  elif (( CURRENT == 4 )) && [[ "\${words[2]}" == fleet && "\${words[3]}" == automerge-canary ]]; then
    _values 'auto-merge canary command' ${FLEET_AUTOMERGE_CANARY_SUBCOMMANDS.map((s) => `'${s}'`).join(' ')}
  else
    _files
  fi
}
_ashlr "$@"
`;
}

function bashScript(): string {
  const subcases = Object.entries(SUBCOMMANDS)
    .map(([cmd, subs]) => `      ${cmd}) COMPREPLY=( $(compgen -W "${subs.join(' ')}" -- "$cur") ) ;;`)
    .join('\n');
  return `# Phantom bash completions — generated by \`phm completions bash\`; also supports ashlr.
_ashlr_completions() {
  local cur prev
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"
  if [ "$COMP_CWORD" -eq 1 ]; then
    COMPREPLY=( $(compgen -W "${TOP_LEVEL_COMMANDS.join(' ')}" -- "$cur") )
    return 0
  fi
  if [ "$COMP_CWORD" -eq 2 ]; then
    case "\${COMP_WORDS[1]}" in
${subcases}
      *) COMPREPLY=() ;;
    esac
    return 0
  fi
  if [ "$COMP_CWORD" -eq 3 ] && [ "\${COMP_WORDS[1]}" = "fleet" ] && [ "\${COMP_WORDS[2]}" = "automerge-canary" ]; then
    COMPREPLY=( $(compgen -W "${FLEET_AUTOMERGE_CANARY_SUBCOMMANDS.join(' ')}" -- "$cur") )
    return 0
  fi
  COMPREPLY=()
}
complete -F _ashlr_completions ashlr phm
`;
}

function printCompletionsHelp(): void {
  const c = makeColors(isTty());
  console.log('');
  console.log(c.bold('  phm completions') + c.dim(' — shell completion scripts'));
  console.log('');
  console.log('  ' + c.bold('Usage:'));
  console.log('');
  console.log(`    ${c.cyan('phm completions zsh')}    ${c.dim('print zsh completion (_ashlr) to stdout')}`);
  console.log(`    ${c.cyan('phm completions bash')}   ${c.dim('print bash completion to stdout')}`);
  console.log('');
}

export async function cmdCompletions(args: string[]): Promise<number> {
  const shell = args[0];
  // `--help` / `-h` prints usage and never emits a script - even after a shell
  // word (`completions zsh --help` used to dump the zsh script).
  const help = args.includes('--help') || args.includes('-h') || shell === 'help' || shell === undefined;
  if (shell === 'zsh' && !help) {
    process.stdout.write(zshScript());
    return 0;
  }
  if (shell === 'bash' && !help) {
    process.stdout.write(bashScript());
    return 0;
  }
  printCompletionsHelp();
  return help ? 0 : 2;
}

// ---------------------------------------------------------------------------
// "did you mean" (used by the dispatcher's unknown-command path)
// ---------------------------------------------------------------------------

/** Bounded Levenshtein distance (small strings only; zero-dep). */
function editDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_v, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i, ...new Array<number>(n).fill(0)];
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min((cur[j - 1] ?? 0) + 1, (prev[j] ?? 0) + 1, (prev[j - 1] ?? 0) + cost);
    }
    prev = cur;
  }
  return prev[n] ?? 0;
}

/**
 * The subcommands and flags completion offers after `phm <command>` (empty
 * when the verb takes none). Refusals use it to suggest the closest
 * subcommand, so a verb's suggestion list and its completions cannot drift.
 */
export function subcommandsOf(command: string): readonly string[] {
  return Object.hasOwn(SUBCOMMANDS, command) ? SUBCOMMANDS[command]! : [];
}

/**
 * Closest known command for a typo, or null when nothing is plausibly close
 * (distance must be ≤ 2 and less than half the input length).
 */
export function didYouMean(input: string, candidates: readonly string[] = TOP_LEVEL_COMMANDS): string | null {
  let best: string | null = null;
  let bestDist = Infinity;
  for (const cmd of candidates) {
    const d = editDistance(input.toLowerCase(), cmd);
    if (d < bestDist) {
      bestDist = d;
      best = cmd;
    }
  }
  if (best !== null && bestDist <= 2 && bestDist < Math.max(2, input.length / 2) + 1) {
    return best;
  }
  return null;
}
