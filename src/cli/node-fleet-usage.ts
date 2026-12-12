/** Kept import-free so `phm node --help` and `bootstrap` never load the node store. */
export const NODE_FLEET_VERBS = ['join', 'beat', 'enqueue', 'plan', 'pull', 'renew', 'complete', 'release', 'withdraw', 'result', 'status', 'list', 'leave'] as const;

export const NODE_FLEET_USAGE = `Usage: phm node join [--node <id>] --owner <scope[,scope]> [--caps <cap[,cap]>] [--slots 0-64] [--watch [--every <seconds>]] [--json]
       phm node beat --node <id> --session <n> [--usage 0-1000] [--slots 0-64] [--capacity <sample-json>] [--host-stats <sample-json>] [--auth ok|missing|unknown | --probe-auth] [--watch [--every <seconds>]] [--json]
       phm node enqueue --job <id> --owner <scope> [--requires <cap[,cap]>] [--pack <id>] [--secrets <NAME[,NAME]>] [--task-part <text>] [--task-sha256 sha256:<hex>] [--task-file <path>|-] [--json]
       phm node plan [--owner <scope[,scope]>] [--json]
       phm node pull --node <id> --session <n> [--json]
       phm node renew --job <id> --node <id> --session <n> --token <n> --leader-token <n> [--watch [--every <seconds>]] [--json]
       phm node complete --job <id> --node <id> --session <n> --token <n> --leader-token <n> [--result <text>] [--json]
       phm node release --job <id> --node <id> --session <n> --token <n> --leader-token <n> [--decline] [--json]
       phm node withdraw --job <id> --owner <scope> [--json]
       phm node result --job <id> --owner <scope> [--json]
       phm node list|status --owner <scope[,scope]> [--json]
       phm node leave --node <id> --session <n> [--json]
       phm node replica status [--json]
       phm node replica sync [--leader <alias>] [--json]

Computers join Phantom as nodes; \`join\` defaults \`--node\` to this computer's
sanitized hostname (the pool join's default), so \`phm node join --owner <scope>\`
is the shortest first join — pass \`--node\` to choose another id. A re-join
replaces the whole advertised profile; the reply names any owner scopes, caps
or \`--slots\` bound it drops and prints the re-join that keeps them.
Omit \`--caps\` and the join auto-detects this machine's sign-in lanes —
the \`codex\`, \`claude\` and \`gh\` logins, checked by exit code only, no
credential read — and names installed agent CLIs as further \`--caps\`
candidates; an explicit \`--caps\` replaces that detection, while the
\`phm-<version>\` build cap and \`local-lanes.json\` model caps always merge
in. An explicit \`--caps\` that names an agent CLI (\`codex\`, \`claude\` or a
community harness such as \`aider\` or \`gemini\`) is checked for the CLI's
binary at the usual install locations — file presence only — and the reply
names any it cannot find under \`unverifiedCaps\`, since jobs requiring them
would route here and could not run. A job
carries an owner scope and only nodes in that scope
see or pull it. The router picks the least-loaded live node that advertises the job's caps
(\`gh\` also needs a local gh-auth heartbeat). A per-job lease with a fencing token means no
job runs twice: renew before it expires and pass the token to every effect. A pulled job the
node will not run is handed back with \`release\` — the job returns to pending at once instead
of holding its lease until expiry; \`--decline\` also bars this session from being offered it
again (a permanent inability such as a missing secret name or a pack the node cannot run).
\`result\`
reads one job's outcome back inside its owner scope — pending, running (with the
claiming node), or completed with the accepted result text — \`complete
--result\` is capped at 64 KiB of UTF-8 — and never changes
anything. State lives in
~/.ashlr/nodes (or $ASHLR_HOME/nodes). Each node uses only its own local login; tokens are
never copied or sent, and jobs carry secret NAMES, never values.

\`--task-part\` and \`--task-sha256\` embed the job's task text — the prompt a
runner executes, which the claiming node's \`pull\` prints. Repeat \`--task-part\`
for long text (the parts join in order; each at most 4000 characters, 16 KiB
joined). \`--task-sha256\` is \`sha256:\` plus the lowercase hex sha256 of the
exact joined text — \`phm node task-digest\` prints it for the same
\`--task-part\` values on every platform (any sha256 tool gives the same hex:
\`sha256sum\`, \`shasum -a 256\`, \`Get-FileHash\`). An embedded
task requires \`--pack codex-file\`, \`--pack codex-file\` requires the embedded
task (the pack's only input is the task text), and the two flags together or
neither — enqueue refuses the pair split either way. \`--task-file <path>\` (or
\`-\` to read stdin) is the whole-text spelling of the same pair: the file's
contents become the embedded task and the digest and part split are computed
for you. It cannot be combined with \`--task-part\`/\`--task-sha256\`.

\`beat --watch\` repeats the beat every --every seconds (default 10, at most 25 — sessions
expire 30 s after the last beat) until Ctrl-C. Every standalone beat — a paced single beat or a
watch pass — re-measures capacity and host stats on this machine unless those flags were given
explicitly, so a beater that paces itself reports the same honest samples without a separate
\`phm node measure\` per beat and can send \`--host-stats\` it had no manual form for. The same
pass self-reports \`--usage\` as this session's live claims over the measured slot budget —
the pool worker's formula — unless \`--usage\` or \`--capacity\` was given explicitly or the
claims cannot be read, so routing sees a standalone node's real load instead of usage=unknown;
an unmeasurable pass leaves the flag off rather than guessing. On the standalone registry a
lapsed session is rejoined automatically — the watch adopts the live session or re-joins
under the node's last advertised profile, refreshed like \`join\`, and keeps beating; a
node that left stays left and any other failure still stops the watch. \`renew --watch\` repeats the
renew on the same interval so a pulled job's 30-second claim lease — and this node's
session — survives real work; each renew re-arms both (and the leader lease when this
node holds it), so no parallel beat watch is needed. The watch flags never reach either
verb's parser. \`join --watch\` is the one-command
first run on the standalone registry: it joins, prints the session, then holds it live
with the same beat watch — refused on a pool-configured Mac, where join releases its
probe session and \`phm node worker\` holds the live sessions instead.`;

/**
 * Help scoped to one fleet verb: its own usage line plus the shared prose every
 * verb relies on (owner scopes, lease/fencing model, --task-part, --watch).
 * Returns null for a verb with no usage line so the caller can fall back to the
 * full command list. `list` and `status` share one usage line.
 */
export function nodeFleetVerbUsage(verb: string): string | null {
  const [usageBlock, ...prose] = NODE_FLEET_USAGE.split('\n\n');
  const needle = verb === 'list' || verb === 'status' ? 'phm node list|status' : `phm node ${verb} `;
  const line = usageBlock!.split('\n').find(candidate => candidate.includes(needle));
  if (!line) return null;
  // Only the first command carries the `Usage:` label in the full list; a
  // scoped help for any other verb needs it added back.
  const text = line.trimStart();
  return `${text.startsWith('Usage:') ? text : `Usage: ${text}`}\n\n${prose.join('\n\n')}`;
}

/**
 * `replica` rides the pool dispatch (`cmdNodePool`) but is documented beside
 * the fleet verbs, and it needs no pool enrollment — `--leader` or the saved
 * fleet leader names the source. Its scoped help is the two usage lines it
 * already carries in the fleet block, derived here so the full list and this
 * help can never drift apart.
 */
export function nodeReplicaUsage(): string {
  const [usageBlock] = NODE_FLEET_USAGE.split('\n\n');
  const lines = usageBlock!.split('\n').filter(line => line.includes('phm node replica '));
  if (lines.length === 0) return '';
  return `Usage: ${lines.map(line => line.trim()).join('\n       ')}`;
}
