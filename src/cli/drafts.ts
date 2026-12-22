/**
 * `phm drafts list|show|approve|reject [--json]`: outbound drafts waiting for the owner.
 * Thin handler; the store and rules live in src/core/cos/drafts.ts. Approve records
 * the decision only and never sends. See docs/DRAFTS.md.
 */
import { approveDraft, DraftError, getDraft, isDraftStatus, listDrafts, NO_SUCH_DRAFT, rejectDraft, type Draft } from '../core/cos/drafts.js';
import { unknownChoiceMessage } from './errors.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameOutboundDraft, frameOutboundDraftList } from '../core/agents/bus-cli-adapters.js';

const USAGE = `phm drafts list [--status pending|approved|rejected] [--frame <cli>] [--json]
phm drafts show <id> [--frame <cli>] [--json]
phm drafts approve <id> [--digest <prefix>] [--json]
phm drafts reject <id> [--json]
Drafts: ~/.ashlr-runs/drafts/drafts.jsonl. Approve records your decision and does not send.
--frame <cli> (${BUS_CLIS.join(', ')}) prints the list or show read as one bounded block
marked untrusted — BEGIN/END UNTRUSTED OUTBOUND DRAFT — with --json carrying it as framed
beside the full result; it applies to the list and show reads only. See docs/DRAFTS.md.`;

/** Metadata only: list output never carries the body. */
const summary = ({ body: _body, ...rest }: Draft) => rest;

export async function cmdDrafts(args: string[], deps: { runsDir?: string } = {}): Promise<number> {
  const json = args.includes('--json');
  const emit = (value: unknown): void => console.log(JSON.stringify(value, null, 2));
  const flagValue = (name: string): string | undefined => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const valueIdx = new Set(['--status', '--digest', '--frame'].map((f) => args.indexOf(f) + 1).filter((i) => i > 0));
  const rest = args.filter((a, i) => !['--json', '--status', '--digest', '--frame'].includes(a) && !valueIdx.has(i));
  const [verb, id, ...extra] = rest;
  const usage = (reason = 'Use phm drafts list|show|approve|reject.'): number => {
    if (json) emit({ ok: false, error: reason }); else console.error(`error: ${reason}\n${USAGE}`);
    return 2;
  };
  if (!verb || ['help', '--help', '-h'].includes(verb)) {
    if (json) emit({ usage: USAGE }); else console.log(USAGE);
    return 0;
  }
  const status = flagValue('--status');
  const digest = flagValue('--digest');
  const frame = flagValue('--frame');
  const known = ['list', 'show', 'approve', 'reject'].includes(verb);
  const needsId = verb !== 'list';
  const badShape = extra.length > 0 || (needsId ? !id : id !== undefined)
    || (status !== undefined && (verb !== 'list' || !isDraftStatus(status)))
    || (digest !== undefined && verb !== 'approve')
    // --frame is a read flag: it names one of the session CLIs and applies to
    // the list and show reads only — the same rule every bus read's --frame
    // enforces, so a write verb or an unknown CLI is an argument error.
    || (args.includes('--frame') && (!(BUS_CLIS as readonly string[]).includes(frame ?? '') || (verb !== 'list' && verb !== 'show')))
    || rest.some((a, i) => i > 0 && a.startsWith('-'));
  if (!known) return usage(unknownChoiceMessage('drafts subcommand', verb, ['list', 'show', 'approve', 'reject'], 'phm drafts --help'));
  if (needsId && !id) return usage(`\`phm drafts ${verb}\` needs a draft id. List ids with \`phm drafts list\`, then run \`phm drafts ${verb} <id>\`.`);
  if (badShape) return usage(`Those arguments do not fit \`phm drafts ${verb}\`. Run \`phm drafts --help\` for the accepted flags (--status and --digest apply to list and approve only).`);
  const frameCli = frame as BusCli | undefined;

  try {
    if (verb === 'list') {
      const drafts = await listDrafts({ runsDir: deps.runsDir, status: status !== undefined && isDraftStatus(status) ? status : undefined });
      if (frameCli !== undefined) {
        const framed = frameOutboundDraftList(frameCli, drafts);
        if (json) emit({ ok: true, drafts: drafts.map(summary), framed });
        else console.log(framed);
        return 0;
      }
      if (json) emit({ ok: true, drafts: drafts.map(summary) });
      else for (const d of drafts) console.log(`${d.id}  ${d.status}  ${d.to}  ${d.subject}`);
      return 0;
    }
    if (verb === 'show') {
      const draft = await getDraft(id!, deps.runsDir);
      if (!draft) throw new DraftError(NO_SUCH_DRAFT);
      if (frameCli !== undefined) {
        const framed = frameOutboundDraft(frameCli, draft);
        if (json) emit({ ok: true, draft, framed });
        else console.log(framed);
        return 0;
      }
      if (json) emit({ ok: true, draft });
      else console.log(`${draft.id}  ${draft.status}\nTo: ${draft.to}\nSubject: ${draft.subject}\nDigest: ${draft.digest}\n\n${draft.body}`);
      return 0;
    }
    const draft = verb === 'approve'
      ? await approveDraft(id!, { runsDir: deps.runsDir, digest })
      : await rejectDraft(id!, { runsDir: deps.runsDir });
    if (json) emit({ ok: true, sent: false, draft: summary(draft) });
    else console.log(`${draft.id}  ${draft.status}${verb === 'approve' ? '  (recorded, not sent)' : ''}`);
    return 0;
  } catch (e) {
    const message = e instanceof DraftError ? e.message : 'Draft store unavailable. See docs/DRAFTS.md.';
    if (json) emit({ ok: false, error: message }); else console.error(message);
    return 1;
  }
}
