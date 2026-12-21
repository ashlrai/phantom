/**
 * Actionable messages for the everyday refusals of `phm pages publish`,
 * `phm drafts`, `phm estates`, `phm budget set`, `phm ask` and `phm notify`:
 * each says what happened, why, and the exact `phm` command that recovers,
 * and none prints a stack frame. The `phm config get|set`, `phm ls` and
 * `phm go` messages need the real CLI entry, so they are pinned in the
 * real-io suite test/config-set-help-exit.test.ts.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdAsk } from '../src/cli/ask.js';
import { cmdBudget } from '../src/cli/budget.js';
import { cmdDrafts } from '../src/cli/drafts.js';
import { cmdEstates } from '../src/cli/estates.js';
import { cmdNotify } from '../src/cli/notify.js';
import { approveDraft, createDraft, NO_SUCH_DRAFT, rejectDraft } from '../src/core/cos/drafts.js';
import { MAX_SOURCE_BYTES, publishPage } from '../src/core/cos/pages.js';

let out = '';
const dirs: string[] = [];
const scratch = (): string => { const d = mkdtempSync(join(tmpdir(), 'phm-errmsg-')); dirs.push(d); return d; };

beforeEach(() => {
  out = '';
  const sink = (chunk: unknown): boolean => { out += String(chunk); return true; };
  vi.spyOn(process.stderr, 'write').mockImplementation(sink as never);
  vi.spyOn(process.stdout, 'write').mockImplementation(sink as never);
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { out += a.join(' ') + '\n'; });
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { out += a.join(' ') + '\n'; });
});
afterEach(() => { vi.restoreAllMocks(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const noStack = (text: string): void => { expect(text).not.toMatch(/\n\s+at |src\/core/); };

describe('phm pages publish failures', () => {
  it('missing file names ls and keeps the reason code', () => {
    const file = join(scratch(), 'missing.md');
    const r = publishPage({ filePath: file });
    expect(r).toMatchObject({ ok: false, reason: 'source-not-found' });
    if (r.ok) return;
    expect(r.message).toContain(`cannot read source file: ${file} (it does not exist or is not readable)`);
    expect(r.message).toContain(`\`ls -l ${file}\``);
  });

  it('a folder is told to pick a report inside it', () => {
    const dir = scratch();
    const r = publishPage({ filePath: dir });
    expect(r).toMatchObject({ ok: false, reason: 'source-not-found' });
    if (!r.ok) expect(r.message).toContain(`\`ls ${dir}\`, then run \`phm pages publish <file.md>\``);
  });

  it('an unsupported extension shows the convert-and-publish command', () => {
    const file = join(scratch(), 'notes.txt');
    writeFileSync(file, 'hi');
    const r = publishPage({ filePath: file });
    expect(r).toMatchObject({ ok: false, reason: 'unsupported-format' });
    if (!r.ok) expect(r.message).toContain(`\`cp ${file} report.md && phm pages publish report.md\``);
  });

  it('an oversized or blank report says how to fix it', () => {
    const big = join(scratch(), 'big.md');
    writeFileSync(big, `# T\n\n${'y'.repeat(MAX_SOURCE_BYTES)}`);
    const tooBig = publishPage({ filePath: big });
    expect(tooBig).toMatchObject({ ok: false, reason: 'source-too-large' });
    if (!tooBig.ok) expect(tooBig.message).toContain('`phm pages publish <part.md>` for each');
    const blank = join(scratch(), 'blank.md');
    writeFileSync(blank, '\n\n');
    const empty = publishPage({ filePath: blank });
    expect(empty).toMatchObject({ ok: false, reason: 'empty-content' });
    if (!empty.ok) expect(empty.message).toContain('rerun `phm pages publish`');
  });
});

describe('phm drafts refusals', () => {
  const input = { to: 'client@example.test', subject: 'Quote', body: 'Hello.', source: 'a.reply.eml' };

  it('an unknown id points at phm drafts list from show, approve and reject', async () => {
    const runsDir = scratch();
    expect(NO_SUCH_DRAFT).toContain('`phm drafts list`');
    expect(await cmdDrafts(['show', 'd-0000000000000000'], { runsDir })).toBe(1);
    expect(out).toContain(NO_SUCH_DRAFT);
    out = '';
    expect(await cmdDrafts(['approve', 'd-0000000000000000'], { runsDir })).toBe(1);
    expect(out).toContain(NO_SUCH_DRAFT);
    await expect(rejectDraft('d-0000000000000000', { runsDir })).rejects.toThrow(NO_SUCH_DRAFT);
  });

  it('a stale digest names phm drafts show <id>; a decided draft names the pending list', async () => {
    const runsDir = scratch();
    const draft = await createDraft(input, runsDir);
    await expect(approveDraft(draft.id, { runsDir, digest: 'ffffffffffff' }))
      .rejects.toThrow(`Run \`phm drafts show ${draft.id}\` to read the current text and digest`);
    await approveDraft(draft.id, { runsDir });
    await expect(rejectDraft(draft.id, { runsDir }))
      .rejects.toThrow('Draft is already approved, so it cannot be decided again. See pending drafts with `phm drafts list --status pending`.');
  });
});

describe('phm estates --repo with an unknown id', () => {
  it('says the id must be enrolled and how to list ids', async () => {
    expect(await cmdEstates(['--repo', 'no-such-repo-errmsg'])).toBe(1);
    expect(out).toContain('Estate card not found for repo: no-such-repo-errmsg.');
    expect(out).toContain('Run `phm estates` to list them, then `phm estates --repo <repo-id>`.');
    noStack(out);
  });
});

describe('phm budget set usage', () => {
  it('names exactly the missing flags and shows a full example', async () => {
    expect(await cmdBudget(['set', '--provider', 'claude-api'])).toBe(2);
    expect(out).toContain('phm budget set is missing --period day|week|month, --usd <amount>.');
    expect(out).toContain('`phm budget set --provider claude-api --period month --usd 0`');
  });

  it('explains a bad period and a bad amount without echoing the input', async () => {
    expect(await cmdBudget(['set', '--provider', 'claude-api', '--period', 'year', '--usd', '1'])).toBe(2);
    expect(out).toContain('has an invalid --period (use day, week or month)');
    out = '';
    expect(await cmdBudget(['set', '--provider', 'claude-api', '--period', 'month', '--usd', 'lots'])).toBe(2);
    expect(out).toContain('--usd must be a non-negative number of dollars, e.g. `--usd 0`');
    expect(out).not.toContain('lots');
  });
});

describe('phm ask usage', () => {
  it('a missing question shows the phm form with an example', async () => {
    expect(await cmdAsk([])).toBe(2);
    expect(out).toContain('A question is required. Run `phm ask "<question>"`');
    expect(out).toContain('Run `phm ask --help` for usage.');
    expect(out).not.toContain('ashlr ask');
  });

  it('an unknown flag lists the accepted ones', async () => {
    expect(await cmdAsk(['--bogus', 'q'])).toBe(2);
    expect(out).toContain('Unknown flag: --bogus (ask accepts --repo <path>, --allow-cloud and --json');
  });
});

describe('phm notify with an unknown subcommand', () => {
  it('lists the subcommands and the test command', async () => {
    expect(await cmdNotify(['bogus'])).toBe(2);
    expect(out).toContain('(expected test, session, route or rules)');
    expect(out).toContain('`phm notify test`');
    expect(out).not.toContain('ashlr notify');
  });
});
