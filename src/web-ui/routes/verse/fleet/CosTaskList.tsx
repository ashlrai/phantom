import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { usePollWhileVisible } from '../shell/section-visibility.js';
import { CosTaskCard } from './CosTaskCard.js';
import { isCosRouteAbsent } from './cos-task-client.js';
import { readCosTaskList, type CosTaskListRow } from './cos-task-list-client.js';
import { channelLabel, cosTaskHeading, cosTaskRank, cosTaskTellPrefill, orderCosTasks, stateLabel } from './cos-task-attention.js';
import { openInterjectDialog } from './interject-dialog-store.js';
import styles from './cos-task-list.module.css';

export function CosTaskList() {
  const [tasks, setTasks] = useState<CosTaskListRow[]>([]);
  const [result, setResult] = useState<'ready' | 'absent' | 'error'>('ready');
  const [selected, setSelected] = useState<string | null>(null);
  const controller = useRef<AbortController | null>(null);
  const id = useId();
  const refetch = useCallback(async () => {
    if (controller.current) return;
    const request = new AbortController();
    controller.current = request;
    try {
      const rows = await readCosTaskList(request.signal);
      if (!request.signal.aborted) { setTasks(rows); setResult('ready'); }
    } catch (error) {
      if (!request.signal.aborted) setResult(isCosRouteAbsent(error) ? 'absent' : 'error');
    } finally {
      if (controller.current === request) controller.current = null;
    }
  }, []);
  useEffect(() => {
    void refetch();
    return () => { controller.current?.abort(); controller.current = null; };
  }, [refetch]);
  usePollWhileVisible(() => { void refetch(); }, 30_000);
  if (result === 'absent') return null;
  if (result === 'error') return <p className={styles.muted}>Tasks are unavailable right now</p>;
  if (!tasks.length) return null;
  const ordered = orderCosTasks(tasks);
  return <section className={styles.panel} aria-labelledby={`${id}-title`}>
    <h2 id={`${id}-title`}>{cosTaskHeading(tasks)}</h2>
    <ul className={styles.list}>{ordered.map(task => <li key={task.id}>
      <button type="button" className={styles.row} aria-expanded={selected === task.id} aria-controls={`${id}-card`}
        onClick={() => setSelected(current => current === task.id ? null : task.id)}>
        <span className={styles.preview}>{task.request || '(no preview)'}</span>
        <span className={styles.muted}>{channelLabel(task.channel)}</span>
        <span className={styles.muted}>{stateLabel(task)}</span>
      </button>
      {cosTaskRank(task) === 1 ? <button type="button" className={styles.tell}
        aria-label={`Tell the leaders about task ${task.request || task.id}`}
        onClick={() => openInterjectDialog({ prefill: cosTaskTellPrefill(task) })}>Tell the leaders</button> : null}
    </li>)}</ul>
    <div id={`${id}-card`}>{selected ? <CosTaskCard key={selected} id={selected} /> : null}</div>
  </section>;
}
