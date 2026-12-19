import { useQuery, useRefetch } from '../../../data/hooks.js';
import { usePollWhileVisible } from '../shell/section-visibility.js';
import { slackBridgeLine } from './slack-bridge-model.js';
import { slackJournalLine } from './slack-bridge-journal.js';
import { slackBridgeReadNote } from './slack-bridge-read.js';
import { slackBridgeQuery } from './slack-bridge-queries.js';
import { notInBuild } from './workers-card-queries.js';
import styles from './fleet.module.css';

/** One status line for the Slack bridge; renders nothing when the build lacks the route. */
export function SlackBridgeLine() {
  const read = useQuery(slackBridgeQuery, { freshMs: 30_000 });
  const refresh = useRefetch(slackBridgeQuery);
  usePollWhileVisible(refresh, 30_000);
  if (read.status === 'error' && notInBuild(read.error)) return null;
  const now = Date.now();
  const note = slackBridgeReadNote({ status: read.status, error: read.error, hasData: read.data !== undefined, updatedAt: read.updatedAt }, now);
  const noteLine = note ? <p className={styles.muted} role="status" data-tone={note.tone} data-testid="slack-read-note">{note.text}</p> : null;
  if (!read.data) return noteLine;
  const line = slackBridgeLine(read.data, now);
  const journal = slackJournalLine(read.data);
  return <>
    <p className={styles.muted} role="status" data-tone={line.tone}>{line.text}</p>
    {noteLine}
    {journal ? <p className={styles.muted} data-tone={journal.tone} data-testid="slack-journal-line">{journal.text}</p> : null}
    {line.next ? <details className={styles.muted}><summary>Next step</summary>{line.next}</details> : null}
  </>;
}
