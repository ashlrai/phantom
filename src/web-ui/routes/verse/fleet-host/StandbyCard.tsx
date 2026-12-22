import { useQuery, useRefetch } from '../../../data/hooks.js';
import { useDocumentVisible, usePollWhileVisible, useSectionVisible } from '../shell/section-visibility.js';
import { standbySentence } from './standby-card-model.js';
import { standbyCardQuery } from './standby-card-query.js';
import styles from './fleet-host.module.css';

export function StandbyCard({ visible }: { visible: boolean }) {
  const sectionVisible = useSectionVisible();
  const documentVisible = useDocumentVisible();
  const read = useQuery(standbyCardQuery, { enabled: visible && sectionVisible && documentVisible, freshMs: 30_000 });
  const refetch = useRefetch(standbyCardQuery);
  usePollWhileVisible(refetch, 30_000, { enabled: visible, refreshOnShow: false });
  if (read.data === null) return null;
  const failed = read.status === 'error';
  // Keep the last good reading on a failed refresh; only say "could not read" when there never was one.
  const line = read.data ? standbySentence(read.data)
    : failed ? { text: 'Second computer: could not read standby state.', tone: 'muted' }
    : { text: 'Second computer: no reading.', tone: 'muted' };
  return <section className={styles.section} aria-label="Second computer">
    <p className={line.tone === 'muted' ? styles.muted : styles.line} data-tone={line.tone} role="status">{line.text}</p>
    {failed && read.data ? <p className={styles.muted} role="status">Could not refresh. Showing the last reading.</p> : null}
  </section>;
}
