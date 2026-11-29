/**
 * `phm imessage doctor|poll`: iMessage intake readiness and a counts-only poll.
 * Thin: parse argv, delegate to core. Output never contains message text or handles.
 */
import { parseArgs } from 'node:util';
import { loadConfigReadOnlyStrict } from '../core/config.js';
import { buildDoctorReport, pollInboundSince, readCursor } from '../core/integrations/imessage.js';
import { imessageInboxHealth, ingestIMessages } from '../core/comms/imessage-inbox-bridge.js';
import { ownerStatusReply } from '../core/agents/owner-status-reply.js';
import { sendLeaderReplies } from '../core/comms/imessage-leader-replies.js';
import { tickTeammateMessages } from '../core/comms/imessage-teammate-worker.js';
import type { AshlrConfig } from '../core/types.js';

const USAGE = 'phm imessage doctor [--json]; phm imessage poll [--apply] [--json]; phm imessage respond --apply [--json]; phm imessage replies [--json]';

function loadCfg(): AshlrConfig | null {
  try { return loadConfigReadOnlyStrict(); } catch { return null; }
}

export async function cmdIMessage(args: string[]): Promise<number> {
  const json = args.includes('--json');
  const out = (value: object, text: string): void => console.log(json ? JSON.stringify(value) : text);
  try {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
      json: { type: 'boolean' }, apply: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    } });
    const [command] = positionals;
    if (values.help || !command || positionals.length !== 1) {
      out({ usage: USAGE }, USAGE);
      return values.help ? 0 : 1;
    }
    const cfg = loadCfg();

    if (command === 'respond') {
      if (!values.apply || !cfg) throw new Error('respond requires --apply and readable config');
      const result = await tickTeammateMessages(cfg);
      out(result, `Teammate responder: ${result.state}`);
      return result.state === 'healthy' || result.state === 'busy' ? 0 : 1;
    }

    if (command === 'replies') {
      // Leader replies to Mason's handle. Dry run unless comms.leaderRepliesSend is true.
      if (!cfg) throw new Error('config unreadable');
      const r = await sendLeaderReplies(cfg);
      out(r, r.dryRun
        ? `Leader replies (dry run): ${r.waiting} waiting; set comms.leaderRepliesSend to true to send`
        : `Leader replies: ${r.state}; sent ${r.sent}, failed ${r.failed}, waiting ${r.waiting}`);
      return r.state === 'error' || r.state === 'unverified-handle' || r.failed > 0 ? 1 : 0;
    }

    if (command === 'doctor') {
      if (values.apply) throw new Error('--apply is only supported for poll');
      const report = await buildDoctorReport({ cfg });
      out(report, ['iMessage intake (local evidence only)', ...report.checks.map((c) =>
        `${c.id}: ${c.state} (${c.detail})${c.state === 'ok' || c.state === 'set' || c.state === 'info' ? '' : `\n  fix: ${c.fixHint}`}`)].join('\n'));
      return report.ok ? 0 : 1;
    }

    if (command === 'poll') {
      if (!cfg) throw new Error('config unreadable');
      if (values.apply) {
        const r = await ingestIMessages(cfg, { statusReply: ownerStatusReply() });
        await sendLeaderReplies(cfg); // best effort; dry run unless comms.leaderRepliesSend is true
        const f = r.findings;
        const mirror = f === null || (f.posted === 0 && f.pending === 0 && f.announced === 0) ? '' : `, findings +${f.posted}${f.announced > 0 ? `, patches +${f.announced}` : ''}${f.pending > 0 ? ` (${f.pending} pending)` : ''}`;
        const p = r.patches;
        const transfers = p === null || (p.frames === 0 && p.expired === 0) ? '' : `, patch frames ${p.frames}${p.completed > 0 ? `, artifacts +${p.completed}` : ''}${p.rejected > 0 ? `, rejected ${p.rejected}` : ''}${p.expired > 0 ? `, expired ${p.expired}` : ''}`;
        out({ dryRun: false, ...r }, `iMessage poll: ${r.state}; scanned ${r.scanned}, accepted ${r.accepted}, duplicate ${r.duplicate}, refused ${r.refused}${r.deferred ? ', deferred' : ''}${r.hasMore === true ? ', more waiting' : ''}${r.notMason > 0 ? `, not Mason ${r.notMason}` : ''}${r.teammate > 0 ? `, teammate ${r.teammate}` : ''}${mirror}${transfers}`);
        return r.ok ? 0 : 1;
      }
      // Dry run: read only, cursor untouched, counts only.
      const health = await imessageInboxHealth();
      const cursor = readCursor();
      if (cursor === null) {
        out({ ...health, dryRun: true, state: 'no-cursor', waiting: null, hasMore: null, cursor: null }, 'iMessage poll (dry run): no cursor yet; --apply baselines to the newest message without ingesting history');
        return 0;
      }
      const polled = await pollInboundSince(cursor, cfg);
      if (!polled.ok) {
        out({ ...health, dryRun: true, state: polled.state, waiting: null, hasMore: null, cursor }, `iMessage poll (dry run): ${polled.state}`);
        return 1;
      }
      out({ ...health, dryRun: true, state: 'ok', waiting: polled.messages.length, hasMore: polled.hasMore ?? null, cursor },
        `iMessage poll (dry run): ${polled.messages.length} allowlisted message(s) waiting${polled.hasMore ? ' (more beyond the batch limit)' : ''}`);
      return 0;
    }
    throw new Error('unknown command');
  } catch {
    const error = `Usage: ${USAGE}`;
    out({ error }, error);
    return 1;
  }
}
