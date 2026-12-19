export interface FleetVerbEntry {
  verb: string;
  usage: string | null;
  summary: string | null;
  effect: FleetVerbEffect;
}

export type FleetVerbEffect = 'read' | 'apply-gated' | 'writes' | 'unknown';

// Effect inference — the fact the agent-native order needs: an agent reading
// `fleet verbs --json` must know which verbs only read and which change the
// fleet. Classification scans the verb's own source text; helpers in src/core
// stay invisible, so the CLI file's own signals decide. Fail safe: doubt
// resolves to 'writes', never 'read'.
//
//   'unknown'     source could not be read.
//   'apply-gated' source parses an opt-in mutating flag ('--apply', '--write',
//                 '--flush') or a trust gate ('--trust-worktree'), or declares
//                 the same gate as a node:util parseArgs boolean option — the
//                 default stays a dry run or refuses.
//   'writes'      no gate, but a write path appears in the source.
//   'read'        none of those signals.
//
// Write-path patterns, deliberately small:
//   GATE_FLAG_RE      a quoted opt-in mutating or trust flag literal as parsed
//                     by argv handling; usage text "[--apply]" does not match.
//   PARSEARGS_GATE_RE the same opt-in flags spelled as parseArgs option keys —
//                     `apply: { type: 'boolean' }` — which never appear as
//                     quoted '--flag' literals.
//   FS_WRITE_RE       node:fs mutation calls: writeFile/appendFile/writeSync/
//                     rename/unlink/rm/mkdir, bare or Sync forms.
//   TOOL_CALL_RE      a runner call whose process is gh or git —
//                     execFile('git', …), run('gh', …), the gh([…])/git([…]) seam.
//   GH_MUT_ARGV_RE    an argv array literal naming a mutating gh subcommand —
//                     ['pr', 'close' …], or gh api carrying POST/PUT/PATCH/DELETE.
//   GIT_MUT_ARGV_RE   an argv array literal naming a mutating git subcommand —
//                     ['push' …], ['commit' …], ['checkout' …].
//   SEND_HELPER_RE    a camelCase helper named for a mutating act: a leading
//                     mutating word (sendEmailOutbox, postBusReply,
//                     resolveNeedsMasonWithInbox, runContextReply), or an inner
//                     Claim/Continue/Retry word (waitClaimBusWork). Matched at
//                     word boundary so dep defaults and (a ?? helper)( calls
//                     count, not only direct invocations. Read-ish leading
//                     words stay out: read, list, get, fetch, check, plan,
//                     queue, merge, pull, exec, spawn, sync.
//   READ_ONLY_HELPERS names SEND_HELPER_RE must not flag: listeners, timers,
//                     fs fd calls shared by readers (closeSync/openSync/
//                     readSync), crypto and stream factories, and observed
//                     pure names (measure helpers, predicates, result
//                     builders, parameter variables, report fields and local
//                     read helpers whose names only look mutating).
//
// Some verbs write entirely inside src/core — the CLI file shows only the
// delegation, so the per-file scan reports a clean 'read'. VERB_EFFECT_
// OVERRIDES pins those verdicts the way COORDINATION_SUB_EFFECTS pins the
// shims', and like them it only ever upgrades a 'read': a source that shows
// its own gate or write signal keeps the more precise classification.
//
// Coordination aliases are thin shims: the file only forwards a literal
// subcommand to cmdFleetCoordination, so the per-file scan sees no write
// signal even when the subcommand appends to the ledger (claim, release,
// return, handoff, post and assign write; board, returns, claims and inbox
// only read). The subcommand's effect is fixed by the dispatcher in
// fleet-coordination.ts — resolve it here instead of inheriting the shim's
// misleading 'read'. A subcommand missing from the table reports 'unknown',
// never a guessed verdict.
const COORDINATION_DELEGATION_RE = /\bcmdFleetCoordination\(\[\s*'([a-z]+)'/;
const COORDINATION_SUB_EFFECTS: Readonly<Record<string, FleetVerbEffect>> = {
  assign: 'writes', claim: 'writes', handoff: 'writes', post: 'writes', release: 'writes', return: 'writes',
  board: 'read', claims: 'read', inbox: 'read', returns: 'read',
};
// Verbs whose write path lives wholly in src/core: the CLI file shows only the
// call into it, so the scan reports a clean 'read' that would lie to an agent.
//   owner-pull  pullOwnerChannel appends inbound owner-channel messages to the
//               shared thread (core/comms/owner-thread.ts appendMessage/
//               writeState) plus the bus mirror.
//   proof       `proof capture` writes the proof bundle file
//               (core/fleet/proof-capture.ts writeFileSync); verify and
//               outcomes only read, but the verb can write.
//   open-prs    refreshOpenPrs rewrites the open-PR snapshot cache
//               (<runs>/fleet/open-prs.json) on every run — a local file
//               write, even though GitHub itself is never changed.
//   bus-peers   `--to <recipient>` delivers the untrusted peers snapshot to
//               the bus — createBusPeerRelay appends the envelope through
//               appendBusInbox (adapters/bus-peer-relay.ts). The plain
//               session read writes nothing, but the verb can.
//   context-pack `build` appends a CTXPACK pack_tokens audit line to the
//               dispatch event log and refuses when it cannot
//               (core/fleet/context-pack.ts).
//   cos         `ask` enqueues an intake record through the channel
//               receiver (cli/cos.ts createChannelReceiver); `status` only
//               reads, but the verb can write.
//   cos-decline declineCosDraft writes the 'declined' delivery state and
//               closes the needs-you card (core/cos/decline.ts).
//   install     every successful run writes the Security review bundle
//               docs/proposals/fleet-install-<date>.md into the checkout
//               (core/fleet/install.ts) — the required --dry-run still
//               writes it; only live files and pins stay untouched.
//   intent-import importIntentFiles transacts the private intent ledger
//               (core/intent/import.ts → store.ts transactIntentLedger).
//   lane-auth   raiseLaneAuthAsks records Asks cards for blocked lanes with
//               unused plan on every report (core/fleet/lane-auth.ts).
//   pulse       `--alerts` sends one notice per new alert through the email
//               outbox and Telegram unless --no-notify is passed
//               (core/fleet/pulse-alerts.ts); the other views only read.
//   report-ledger-build writes the due <runs>/export/report-0730.md and
//               report-2000.md files (core/fleet/report-ledger-files.ts).
//   review-take takeReview claims the picked PR on the coordination ledger
//               through claimFleetWork (core/fleet/review-take.ts); the
//               claim is advisory but it is a ledger write.
// teammate-tasks is a pure alias of imessage-tasks (it delegates to
// cmdFleetImessageTasks), so its own file carries no write signal; it takes
// the delegate's effect: enqueue/cancel/dispatch apply only behind --apply.
const VERB_EFFECT_OVERRIDES: Readonly<Record<string, FleetVerbEffect>> = {
  'teammate-tasks': 'apply-gated',
  'owner-pull': 'writes',
  'proof': 'writes',
  'open-prs': 'writes',
  'bus-peers': 'writes',
  'context-pack': 'writes',
  'cos': 'writes',
  'cos-decline': 'writes',
  'install': 'writes',
  'intent-import': 'writes',
  'lane-auth': 'writes',
  'pulse': 'writes',
  'report-ledger-build': 'writes',
  'review-take': 'writes',
};
const GATE_FLAG_RE = /['"`](?:--apply|--write|--flush|--trust-worktree)['"`]/;
// node:util parseArgs spells the opt-in flags as option keys, never as quoted
// '--flag' literals: `apply: { type: 'boolean' }`. The key must sit inside an
// options object — a leading '{', ',' or whitespace — so a longer key like
// 'my-apply' or a '--apply' literal cannot match.
const PARSEARGS_GATE_RE = /[{,\s]'?(?:apply|write|flush)'?\s*:\s*\{\s*type:\s*['"]boolean['"]/;
const FS_WRITE_RE = /\b(?:writeFileSync|appendFileSync|writeFile|appendFile|writeSync|renameSync|rename|unlinkSync|unlink|rmSync|rm|mkdirSync|mkdir)\s*\(/;
const TOOL_CALL_RE = /\b(?:execFileSync|execFile|execSync|exec|execFileAsync|spawnSync|spawn|spawnAsync|run|runner|runGh|runGit|ghRunner|gitRunner|defaultGitRunner)\s*\(\s*['"`](?:gh|git)['"`]|\b(?:gh|git)\s*\(\s*\[/;
const GH_MUT_ARGV_RE = /\[\s*['"](?:pr|issue|release|workflow|repo|secret|variable|cache|project|ruleset|label|auth|gist|extension|alias|codespace|org|search|run)['"]\s*,\s*['"](?:close|merge|create|edit|comment|reopen|ready|review|rerun|cancel|delete|enable|disable|set|sync|archive|fork|checkout|transfer|apply|add|remove|login|logout|resolve|mark|install|uninstall|pin|unpin|lock|unlock|copy|move|rename)['"]|\[\s*['"]api['"][^\][]*['"](?:POST|PUT|PATCH|DELETE)['"]/;
const GIT_MUT_ARGV_RE = /\[\s*['"](?:push|commit|merge|rebase|reset|checkout|switch|restore|clean|mv|tag|branch|fetch|pull|clone|init|add|apply|cherry-pick|revert|stash|gc|prune|worktree|update-ref|commit-tree|write-tree|am|bisect|filter-branch)['"]/;
const HELPER_LEAD = '(?:send|post|deliver|mutate|reply|request|claim|resolve|record|submit|publish|enqueue|notify|schedule|retry|sweep|drain|mark|store|save|persist|register|install|uninstall|apply|write|append|insert|update|delete|remove|close|land|signal|stop|set|create|add|complete|terminate|kill|dispatch|grant|revoke|run|rotate|archive|prune|transfer|cancel|assign|acquire|lock|broadcast|announce|invite|emit|reserve|reassign|hold|place|compact|prepare|ensure|launch|start|reap|flush|purge|reconcile|cleanup|repair|remediate|restart|enable|disable|open|receive)';
const HELPER_INNER = '(?:Claim|Continue|Retry)';
const SEND_HELPER_RE = new RegExp(`\\b${HELPER_LEAD}[A-Z][A-Za-z0-9]*\\b|\\b[a-z][a-zA-Z0-9]*${HELPER_INNER}[A-Za-z0-9]*\\b`, 'g');
const READ_ONLY_HELPERS = new Set([
  'addEventListener', 'removeEventListener', 'removeListener', 'removeSignalListeners', 'removeAllListeners',
  'setImmediate', 'setInterval', 'setTimeout', 'scheduleTimeout', 'cancelTimeout', 'queueMicrotask', 'closeSync', 'openSync', 'readSync',
  'createHash', 'createHmac', 'createReadStream', 'createInterface', 'createRequire', 'createGunzip',
  'createBrotliDecompress', 'createInflate', 'createUnzip', 'createDecipheriv', 'createDecipher', 'createSign',
  'createVerify', 'createSecretKey', 'createPrivateKey', 'createPublicKey', 'createDiffieHellman', 'createECDH',
  'dispatchEventsCandidates', 'dispatchSummaryReason',
  'resolveFleetSubcommand', 'resolveDropJobRoot', 'resolveText',
  'completeAttempts', 'recordOf', 'replyResult', 'replyReceipt', 'replyId', 'replyStdin',
  'requestFile', 'requestId', 'requestPath',
  'stopFile', 'stopReasons', 'stopExists', 'stopSleep', 'stopDeps', 'stopText', 'stopFileExists',
  'runId', 'runUrl', 'runText', 'runStatus', 'runCandidates', 'runFleetDoctor', 'runStandbyReadiness',
  'launchCount', 'launchRepo', 'launchDedupe', 'launchMs', 'launchLane', 'launchProofCheck',
  'startLine', 'startColumn', 'openPrs', 'openOver30m', 'sendArgs', 'scheduleDirectory',
  'retryOutputDir', 'retrySkipped', 'execPath', 'holdMinutes', 'holdArg', 'drainDeps', 'drainPaths',
  'observedClaims', 'unmatchedClaims',
  // Bus claim-key / repo grammar: pure parsers and matchers every bus read shares
  // (bus-v2-schema, bus-work-feed-read) — they compute a verdict, never mutate.
  'parseClaimKey', 'claimKeysOverlap', 'busBodyClaimKeyMatch', 'claimKeyRepoMatch',
  'busBodyClaimKeys',
  // The work-claim journal read and its renderers (bus-work-claims-list,
  // bus-cli-adapters): listBusWorkClaims only scans the claims table and its
  // live-envelope join, formatBusWorkClaims/frameBusWorkClaims only project —
  // the 'Claim' inner word is the journal's name, never a mutation.
  'cmdFleetWorkClaims', 'listBusWorkClaims', 'formatBusWorkClaims', 'frameBusWorkClaims',
  // The live coordination-claims read and its renderers (bus-claims,
  // bus-cli-adapters): listBusClaims scans the one coordination store's live
  // leases, formatBusClaimsList/busClaimJobLabel only project rows and the
  // blocked-job labels — reads and renderers, never claim mutations.
  'cmdFleetBusClaims', 'listBusClaims', 'formatBusClaimsList', 'busClaimJobLabel',
  // Stigmergy trail read + renderers (trail-claims-list, bus-cli-adapters):
  // the filtered marker scan and its text/frame projections only read.
  'listTrailClaimsFiltered', 'formatTrailClaimsListText', 'formatTrailClaimRow',
  'frameTrailClaims',
  // Read-prefixed store/ledger readers: the read* prefix is the read contract.
  'readClaims', 'readClaimsState', 'readSlackTraceClaims', 'readSlackTraceClaimsState',
  'readClaimedTsv', 'readQueuedClaims', 'readQueuedPathClaims', 'readReadyRetryBlocks',
  'readClaimStoreDrift',
  // readRosterClaims joins the live coordination leases (claim-store) with
  // the read-only bus-work fallback for the agent roster's claim column —
  // the inner 'Claims' is the journal's name, never a mutation.
  'readRosterClaims',
  // Pure resolvers and projections: read-only git rev-parse probes, path/owner
  // resolution, report-row builders and the read-only update-feed diagnosis.
  'resolveJobPrecheckRef', 'resolveRef', 'resolveRegistryPath', 'resolveCosRunsDir',
  'resolveDotBridgeOwner', 'resolveOwner', 'resolveOwnerWithDeadline', 'reserveRows', 'archivePlan', 'updateWhy',
  'runPrecheckBatch', 'runCodingEvidenceCli', 'runBranches', 'runHead', 'runEventLogPath',
  // runCommsRequestsCli is the shared comms-requests parse-and-render both
  // `phm comms requests` and `ashlr fleet comms-requests` dispatch through —
  // a read-only ledger view, never a write.
  'runCommsRequestsCli',
  // runCommsLeaderNetworkCli is the shared comms leader-network
  // parse-and-render both `phm comms leader-network` and
  // `ashlr fleet leader-network` dispatch through — a read-only ledger
  // view, never a write.
  'runCommsLeaderNetworkCli',
  // runReplyStateCli is the shared reply-state parse-and-render `phm
  // channels reply-state`/`phm work state` and `ashlr fleet reply-state`
  // dispatch through — the read-only phantom.channels.reply-state.v1
  // projection, never a write.
  'runReplyStateCli',
  // Claim-key, open/launch/run/retry and archive report fields — identifiers and
  // parsed data, never calls, so they carry no write of their own.
  'claimKey', 'claimKeys', 'claimReceipt', 'claimId', 'claimAt', 'claimTime', 'nClaims',
  'claimKeyEvidence', 'claimSources', 'claimNoticeDir', 'claimNoticePaths',
  'claimNoticeFileDeps', 'claimNoticePassDeps',
  'openReady', 'openRepos', 'openRows', 'openReal', 'openFiller', 'openSupply',
  'launchGuard', 'launchTarget', 'launchHolds', 'launchCost', 'launchId',
  'launchRateHours', 'launchRateText', 'runMs', 'runDir', 'runLine', 'runLines',
  'runEntries', 'retryAt', 'retryBlocks', 'startTime', 'activeClaims', 'liveClaims',
  'expiredClaims', 'requestCoverage', 'replyTs', 'replyDeliveries',
  'archiveCandidateCount', 'archiveCandidates', 'archiveCount', 'archivePlans',
  'archiveStore', 'archiveExecution', 'cleanupEligibility', 'holdAllSeg',
  // Names that only look mutating: sendGate is bus-status's send-gate verdict
  // section (a read, not a send), sendReplies is the email diagnosis's
  // send-replies config verdict field (enabled/disabled/unknown — a read,
  // never a send), retryJobs a CI cohort report field, writeAudit
  // an injected no-op audit sink (voidAudit), runEvalReport the eval-report
  // runner, openError an error-string formatter, and holdFile/holdPath/
  // holdSource rebase-plan's hold-list path variables — all pure reads.
  'sendGate', 'sendReplies', 'retryJobs', 'writeAudit', 'runEvalReport', 'openError',
  'holdFile', 'holdPath', 'holdSource',
  // write-budget's plan renderer and status.json folder: the 'write' lead
  // only looks mutating — fleet-write-budget.ts is read-only end to end.
  'writeBudgetBriefLines', 'writeBudgetLanesFromStatus',
]);

export function inferVerbEffect(source: string | null): FleetVerbEffect {
  if (source === null) return 'unknown';
  if (GATE_FLAG_RE.test(source) || PARSEARGS_GATE_RE.test(source)) return 'apply-gated';
  if (FS_WRITE_RE.test(source)) return 'writes';
  if (TOOL_CALL_RE.test(source) && (GH_MUT_ARGV_RE.test(source) || GIT_MUT_ARGV_RE.test(source))) return 'writes';
  for (const match of source.matchAll(SEND_HELPER_RE)) {
    if (!READ_ONLY_HELPERS.has(match[0])) return 'writes';
  }
  return 'read';
}

export function extractVerbSummary(source: string, verb: string): { usage: string | null; summary: string | null } {
  let usage: string | null = null;
  let usageHelp: string | null = null;
  // Some older commands spell this constant `usage` and use a multiline template.
  const constants = /\bconst\s+usage\s*=\s*(['"`])((?:\\.|(?!\1)[\s\S])*?)\1/gi;
  for (const match of source.matchAll(constants)) {
    const firstLine = match[2].split(/\r?\n/)[0].trim();
    if (firstLine.includes(`fleet ${verb}`)) {
      usage = firstLine.replace(/^Usage:\s*/i, '');
      // No doc comment? The line under the usage line, when it is a plain sentence, is the help.
      const next = match[2].split(/\r?\n|\\n/).slice(1).map((line: string) => line.trim()).find(Boolean);
      if (next && /^[A-Z][a-z-]+ [A-Za-z]/.test(next) && !/^(?:Usage|Exit)|\$\{/i.test(next)) usageHelp = next.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? next;
      break;
    }
  }
  const comment = source.match(/^\s*\/\*\*([\s\S]*?)\*\//);
  // Path stripping removes only a path's leading segments (src/cli/x.ts -> x.ts).
  // A candidate segment right after '/' is a middle segment, not the head, so
  // '<runs>/coordination/leader-board.json' keeps its real directory instead of
  // collapsing to '<runs>/leader-board.json'.
  const cleaned = comment?.[1].replace(/^\s*\*\s?/gm, '').replace(/`/g, '')
    .replace(/(?<!\/)\b(?:\.\.\/|\.\/|[\w.-]+\/)+(?=[\w.-])/g, '').replace(/\s+/g, ' ').trim();
  const sentence = cleaned?.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? cleaned;
  return { usage, summary: sentence ? sentence.slice(0, 160) : usageHelp?.slice(0, 160) ?? null };
}

export function buildFleetVerbCatalog(verbs: string[], readSource: (verb: string) => string | null): FleetVerbEntry[] {
  return [...verbs].sort().map(verb => {
    const source = readSource(verb);
    let effect = inferVerbEffect(source);
    // Only a clean 'read' verdict is upgraded: 'writes', 'apply-gated' and
    // 'unknown' already err conservative, and a shim's own signals — were it
    // ever to gain any — would still dominate the delegated subcommand's.
    if (effect === 'read' && source !== null) {
      const delegated = COORDINATION_DELEGATION_RE.exec(source)?.[1];
      if (delegated !== undefined) effect = COORDINATION_SUB_EFFECTS[delegated] ?? 'unknown';
      else effect = VERB_EFFECT_OVERRIDES[verb] ?? effect;
    }
    return { verb, ...(source === null ? { usage: null, summary: null } : extractVerbSummary(source, verb)), effect };
  });
}
