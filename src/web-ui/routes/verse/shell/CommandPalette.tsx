/**
 * routes/verse/shell/CommandPalette.tsx — ⌘K (unit C1; SPEC-310C §1).
 *
 * Lives in the SHELL chunk (PhantomApp imports it statically), so opening it
 * costs one render — no chunk to fetch, no surface to mount — which is how
 * it opens inside the 50 ms budget. It NEVER switches surface on its own:
 * opening it on Fleet leaves Fleet on screen (the pre-3.10 switcher jumped to
 * Chat first). Only running an item navigates, and only when that is what
 * the item is.
 *
 * Keys (the palette owns every key while open):
 *   ↑ ↓ move · ↩ run · ⇥ fill the argument ("New chat on…" → a seat) ·
 *   ⌫ on an empty argument query steps back · Esc closes (or leaves the
 *   argument step) · ⌘K closes.
 *
 * Commands group: every `phm` command from the CLI's own catalog. ↩ shows its
 * CLI line (⌘C copies). A read-only command that needs nothing runs right
 * there; one that changes state asks first, then goes to the Terminal.
 *
 * Accessibility: a combobox driving a listbox through aria-activedescendant
 * (focus never leaves the input); group headings are presentational labels
 * the options reference, and the result count is announced politely.
 */
import { lazy, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { copyText } from '../../../components/primitives/clipboard.js';
import { useFocusTrap } from '../../../components/primitives/focus-trap.js';
import { useQuery } from '../../../data/hooks.js';
import { verseBootstrapQuery, verseSessionsQuery } from '../verse-queries.js';
import { useVerseUi } from '../useVerseUi.js';
import { ReturnKeyIcon } from '../verse-icons.js';
import { closeVerseOverlay, recordVerseAction, openVerseNeedsYou, openVerseSession, requestVerseCommand, setVerseSection } from '../verse-ui-store.js';
import { PALETTE_QUERY_EVENT, takePaletteQuery } from '../voice/palette-handoff.js';
import { insertDictation } from '../voice/insert-text.js';
import { detectKeyPlatform, findCommand, type WorkbenchCommand } from './command-catalog.js';
import { argumentItems, buildPaletteItems, paletteView, type PaletteItem } from './palette-model.js';
import { executeCatalogCommand, shellNotify } from './run-command.js';
import { useActivity } from './useActivity.js';
import { deriveCiNeedsYou } from './ci-needs-you.js';
import { FLEET_CI_RUNS_POLL_MS, fleetCiRunsQuery } from './fleet-ci-runs-query.js';
import styles from './CommandPalette.module.css';
import { BrandMark } from '../../../components/primitives/BrandMark.js';
import { opsRunsQuery } from '../ops/ops-runs-queries.js';
import { requestWorkerLogJob } from '../fleet-job-log/worker-log-selection.js';
import { revealDockPane } from '../dock/reveal-pane.js';
import { usePanes } from '../panes/pane-registry.js';
import { paletteBacklogQuery } from './palette-backlog-queries.js';
import { cliStep, paletteCommandsQuery, runCliCommand } from './palette-commands.js';
import { commandLine, type CatalogCommand } from '../../../../core/commands/catalog.js';
import { requestTerminal } from '../dock/dock-store.js';
import { palettePhoneQuery } from './palette-phone-query.js';
import { paletteWorkers } from './palette-workers.js';

import { paletteLanes, type PaletteLane } from './palette-lanes.js';
import { LANE_PAUSE_KEY, parsePauseRecord, pauseTransition, resumeTransition } from '../fleet-lanes/lane-pause-model.js';
import { laneTargetsQuery, postLaneTarget } from '../ops/lane-targets-queries.js';
import { laneWriting, setLaneWriting } from '../fleet-lanes/LaneTargetStepper.js';
import { refetchQuery } from '../../../data/cache.js';
import { readFailureReason } from '../../../data/client.js';
import { VerseControlLockedError } from '../autonomy/control-queries.js';
import { postReleaseHold } from '../fleet-lanes/lane-hold-release.js';
import { isLaneTargets } from '../ops/lane-targets-model.js';
import { keyHint } from './command-keys.js';

// Dictation (voice/): lazy, so the palette opens as fast as before.
const VoiceInput = lazy(() => import('../voice/VoiceInput.js'));

export interface CommandPaletteProps {
  onClose?: () => void;
}

export function CommandPalette({ onClose = closeVerseOverlay }: CommandPaletteProps) {
  const ui = useVerseUi();
  const open = ui.overlay === 'palette';
  const phone = useQuery(palettePhoneQuery, { enabled: open, freshMs: 0 });
  const runs = useQuery(opsRunsQuery, { enabled: open, freshMs: 0 });
  const backlog = useQuery(paletteBacklogQuery, { enabled: open, freshMs: 0 });
  const cli = useQuery(paletteCommandsQuery, { enabled: open });
  // The CLI command on show (its line, then its output or the confirm step).
  const [shown, setShown] = useState<{ command: CatalogCommand; output: string | null } | null>(null);
  const panes = usePanes();
  useEffect(() => { void import('../panes/index.js'); }, []);
  const activity = useActivity();
  const ciRead = useQuery(fleetCiRunsQuery, { freshMs: FLEET_CI_RUNS_POLL_MS });
  const sessions = useQuery(verseSessionsQuery);
  const bootstrap = useQuery(verseBootstrapQuery);
  const platform = useMemo(() => detectKeyPlatform(), []);
  // ⌃⌥⇧V (voice command mode) opens the palette with the spoken words as the query.
  const [query, setQuery] = useState(() => takePaletteQuery() ?? '');
  const [active, setActive] = useState(0);
  const [argFor, setArgFor] = useState<WorkbenchCommand | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const labelId = useId();

  // The trap owns Escape (it listens in the capture phase, before the input
  // sees the key), so "Esc leaves the argument step first" lives here.
  const argRef = useRef<WorkbenchCommand | null>(null);
  argRef.current = argFor;
  const shownRef = useRef(false);
  shownRef.current = shown !== null;
  const trapClose = useCallback(() => {
    if (shownRef.current) setShown(null);
    else if (argRef.current) setArgFor(null);
    else onClose();
  }, [onClose]);
  useFocusTrap({ open: true, containerRef: panelRef, onClose: trapClose, initialFocusRef: inputRef });

  const input = useMemo(
    () => ({
      panes: [...panes].sort((a, b) => a.title.localeCompare(b.title)),
      workers: paletteWorkers(runs.data),
      backlog: backlog.data ?? [],
      cli: cli.data ?? [],
      phone: phone.data && !('kind' in phone.data) ? phone.data : null,
      lanes: paletteLanes(runs.data, parsePauseRecord(localStorage.getItem(LANE_PAUSE_KEY))),
      needsYou: activity.data?.needsYou ?? [],
      fleetNeedsYou: deriveCiNeedsYou(ciRead.status === 'error' ? undefined : ciRead.data, Date.now()),
      running: activity.data?.running ?? [],
      sessions: sessions.data ?? bootstrap.data?.sessions ?? [],
      seats: bootstrap.data?.seats ?? [],
      projects: bootstrap.data?.projects ?? [],
      recentActions: ui.recentActions,
      platform,
    }),
    [panes, runs.data, backlog.data, cli.data, phone.data, activity.data, ciRead.data, ciRead.status, sessions.data, bootstrap.data, ui.recentActions, platform],
  );

  const view = useMemo(() => {
    if (argFor?.argument) {
      const candidates = argumentItems(argFor.argument.kind, input);
      const shown = paletteView(candidates, `>${query}`, [], platform);
      return { ...shown, prefix: null };
    }
    return paletteView(buildPaletteItems(input), query, ui.recentActions, platform);
  }, [argFor, input, query, ui.recentActions, platform]);

  // A new query highlights its best match (see PaletteView.best); a data
  // refresh under an unchanged query only keeps the highlight on a real row,
  // so it never yanks a highlight the operator arrowed to.
  const highlightBestRef = useRef(query !== '');
  const manuallySelectedRef = useRef(false);
  const hadBacklogDataRef = useRef(backlog.data !== undefined);
  const hadPhoneDataRef = useRef(phone.data !== undefined);
  useEffect(() => {
    if (((!hadBacklogDataRef.current && backlog.data !== undefined)
      || (!hadPhoneDataRef.current && phone.data !== undefined)) && !manuallySelectedRef.current && query.trim()) {
      highlightBestRef.current = true;
    }
    if (backlog.data !== undefined) hadBacklogDataRef.current = true;
    if (phone.data !== undefined) hadPhoneDataRef.current = true;
  }, [backlog.data, phone.data, query]);
  // A spoken command while the palette is already open replaces the query.
  useEffect(() => {
    function onSpoken(event: Event) {
      const spoken = (event as CustomEvent<unknown>).detail;
      takePaletteQuery();
      if (typeof spoken !== 'string' || !spoken) return;
      setArgFor(null);
      setQuery(spoken);
      highlightBestRef.current = true;
      manuallySelectedRef.current = false;
      inputRef.current?.focus();
    }
    window.addEventListener(PALETTE_QUERY_EVENT, onSpoken);
    return () => window.removeEventListener(PALETTE_QUERY_EVENT, onSpoken);
  }, []);
  // Dictating INTO the query (the mic in the field): appended at the caret.
  const insertDictated = useCallback((chunk: string) => {
    const node = inputRef.current;
    setQuery((current) => insertDictation(current, chunk.replace(/[.!?]+$/, ''), node?.selectionStart ?? null, node?.selectionEnd ?? null).value);
    highlightBestRef.current = true;
    manuallySelectedRef.current = false;
  }, []);
  useEffect(() => {
    if (highlightBestRef.current) {
      highlightBestRef.current = false;
      setActive(view.best);
      return;
    }
    setActive((i) => (view.flat.length === 0 ? 0 : Math.min(i, view.flat.length - 1)));
  }, [view]);

  useEffect(() => {
    const row = listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`);
    row?.scrollIntoView?.({ block: 'nearest' });
  }, [active]);

  function enterArgument(command: WorkbenchCommand) {
    setArgFor(command);
    setQuery('');
    setActive(0);
  }

  async function changeLane(lane: PaletteLane) {
    if (laneWriting()) return;
    setLaneWriting(true);
    try {
      const record = parsePauseRecord(localStorage.getItem(LANE_PAUSE_KEY));
      const next = lane.paused ? resumeTransition(lane.lane, record) : pauseTransition(lane.lane, lane.target, record);
      await postLaneTarget(lane.lane, next.target);
      localStorage.setItem(LANE_PAUSE_KEY, JSON.stringify(next.record));
      shellNotify(`Lane ${lane.lane}: target ${next.target} saved${lane.held ? ' · held, resume target only' : ''}`, 'success');
      await Promise.all([
        refetchQuery(laneTargetsQuery.key, () => laneTargetsQuery.fetch(), true),
        refetchQuery(opsRunsQuery.key, () => opsRunsQuery.fetch(), true),
      ]);
    } catch (reason) {
      shellNotify(readFailureReason(reason), 'danger');
    } finally { setLaneWriting(false); }
  }

  async function releaseLane(lane: PaletteLane) {
    if (laneWriting()) return;
    setLaneWriting(true);
    try {
      const result = await postReleaseHold(lane.lane, 'Phantom palette');
      if (!isLaneTargets(result)) {
        shellNotify('The server returned an invalid lane response.', 'danger');
        return;
      }
      const row = result.lanes.find((item) => item.lane === lane.lane);
      if (!row || row.held) {
        shellNotify('The server did not confirm the lane release.', 'danger');
        return;
      }
      shellNotify(`Released ${lane.lane}.`, 'success');
      await Promise.all([
        refetchQuery(laneTargetsQuery.key, () => laneTargetsQuery.fetch(), true),
        refetchQuery(opsRunsQuery.key, () => opsRunsQuery.fetch(), true),
      ]);
    } catch (error) {
      shellNotify(error instanceof VerseControlLockedError ? error.message : readFailureReason(error), 'danger');
    } finally { setLaneWriting(false); }
  }

  function showCli(command: CatalogCommand) {
    setShown({ command, output: null });
    if (cliStep(command) !== 'run') return;
    void runCliCommand(command.name).catch(readFailureReason)
      .then((output) => setShown((now) => (now?.command === command ? { command, output } : now)));
  }

  /** Confirmed (or needs input): the line goes to the Terminal, where Return runs it. */
  function sendCliToTerminal(command: CatalogCommand) {
    onClose();
    setVerseSection('chat');
    requestTerminal({ paste: commandLine(command) });
  }

  function copyCli(command: CatalogCommand) {
    void copyText(commandLine(command)).then((copied) => shellNotify(copied ? 'Command copied' : 'Could not copy the command', copied ? 'success' : 'danger'));
  }

  function run(item: PaletteItem | undefined) {
    if (!item) return;
    const payload = item.payload;
    if (payload.kind === 'cli') {
      showCli(payload.command);
      return;
    }
    if (payload.kind === 'copy-text') {
      onClose();
      void copyText(payload.text).then((copied) => shellNotify(copied ? 'Phone URL copied' : 'Could not copy phone URL', copied ? 'success' : 'danger'));
      return;
    }
    if (payload.kind === 'lane') {
      void changeLane(payload.lane);
      onClose();
      return;
    }
    if (payload.kind === 'lane-release') {
      void releaseLane(payload.lane);
      onClose();
      return;
    }
    if (payload.kind === 'command') {
      const command = findCommand(payload.commandId);
      // Enter on an argument command asks for the argument, like Tab.
      if (command?.argument) {
        enterArgument(command);
        return;
      }
      onClose();
      executeCatalogCommand(payload.commandId, { via: 'palette' });
      return;
    }
    if (payload.kind === 'pane') {
      revealDockPane(payload.paneId);
      recordVerseAction(`pane.${payload.paneId}`);
      onClose();
      return;
    }
    if (payload.kind === 'backlog' || payload.kind === 'open-phone') {
      window.open(payload.url, '_blank', 'noopener,noreferrer');
      onClose();
      return;
    }
    if (payload.kind === 'worker') {
      if (payload.url) window.open(payload.url, '_blank', 'noopener,noreferrer');
      if (!payload.url || payload.selectLog) {
        requestWorkerLogJob(payload.job);
        revealDockPane('worker-log');
      }
      recordVerseAction(payload.url ? 'worker.pr' : 'worker.log');
      onClose();
      return;
    }
    onClose();
    switch (payload.kind) {
      case 'needs-you':
        openVerseNeedsYou({ split: 'all', focusId: payload.itemId });
        break;
      case 'chat':
        openVerseSession(payload.sessionId);
        break;
      case 'seat':
        executeCatalogCommand('chat.new-on', { via: 'palette', argument: { kind: 'seat', id: payload.seatId, label: payload.label } });
        break;
      case 'project':
        requestVerseCommand('new-chat', { projectPath: payload.path });
        break;
      case 'argument':
        if (argFor) executeCatalogCommand(argFor.id, { via: 'palette', argument: payload.argument });
        break;
      default:
        break;
    }
  }

  function onKeyDown(event: ReactKeyboardEvent<HTMLInputElement>) {
    const count = view.flat.length;
    const key = event.key;
    if ((event.metaKey || event.ctrlKey) && key.toLowerCase() === 'k') {
      event.preventDefault();
      onClose();
      return;
    }
    if (shown) {
      if (key === 'Enter') {
        event.preventDefault();
        if (cliStep(shown.command) !== 'run') sendCliToTerminal(shown.command);
      } else if ((event.metaKey || event.ctrlKey) && key.toLowerCase() === 'c') {
        event.preventDefault();
        copyCli(shown.command);
      } else if (key === 'Backspace' || key === 'Escape' || key === 'Tab' || key.startsWith('Arrow')) {
        event.preventDefault();
        if (key === 'Backspace' || key === 'Escape') setShown(null);
      }
      return;
    }
    switch (key) {
      case 'ArrowDown':
        manuallySelectedRef.current = true;
        event.preventDefault();
        if (count > 0) setActive((i) => (i + 1) % count);
        return;
      case 'ArrowUp':
        manuallySelectedRef.current = true;
        event.preventDefault();
        if (count > 0) setActive((i) => (i - 1 + count) % count);
        return;
      case 'Home':
        manuallySelectedRef.current = true;
        if (count > 0) { event.preventDefault(); setActive(0); }
        return;
      case 'End':
        manuallySelectedRef.current = true;
        if (count > 0) { event.preventDefault(); setActive(count - 1); }
        return;
      case 'Enter':
        event.preventDefault();
        run(view.flat[active]);
        return;
      case 'Tab': {
        // Tab never moves focus out of the palette: it fills an argument or does nothing.
        event.preventDefault();
        const item = view.flat[active];
        const command = item?.payload.kind === 'command' ? findCommand(item.payload.commandId) : null;
        if (command?.argument) enterArgument(command);
        return;
      }
      case 'Backspace':
        if (argFor && query === '') {
          event.preventDefault();
          setArgFor(null);
        }
        return;
      case 'Escape':
        event.preventDefault();
        event.stopPropagation();
        if (argFor) setArgFor(null);
        else onClose();
        return;
      default:
        return;
    }
  }

  const activeItem = view.flat[active];
  const placeholder = argFor?.argument
    ? `${argFor.argument.prompt}…`
    : 'Search chats, actions and places';
  let index = -1;

  return createPortal(
    <div className={styles.backdrop} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={panelRef} className={styles.panel} role="dialog" aria-modal="true" aria-labelledby={labelId} data-verse-overlay="palette">
        <h2 id={labelId} className="visually-hidden">Command palette</h2>
        <div className={styles.field}>
          {argFor ? (
            <span className={styles.crumb}>
              {argFor.title.replace(/…$/, '')}
              <span aria-hidden="true"> ›</span>
            </span>
          ) : null}
          <input
            ref={inputRef}
            className={styles.input}
            value={query}
            placeholder={placeholder}
            aria-label={argFor?.argument ? argFor.argument.prompt : 'Search commands'}
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={activeItem && !shown ? `${listId}-${active}` : undefined}
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            onChange={(e) => {
              setShown(null);
              setQuery(e.target.value);
              highlightBestRef.current = true;
              manuallySelectedRef.current = false;
            }}
            onKeyDown={onKeyDown}
          />
          <Suspense fallback={null}>
            <VoiceInput surface="palette" targetRef={inputRef} onInsert={insertDictated} />
          </Suspense>
        </div>
        {shown ? (
          <div id={listId} className={styles.cli} role="group" aria-label="Command">
            <div className={styles.cliLine}>
              <code>{commandLine(shown.command)}</code>
              <button type="button" className={styles.key} onMouseDown={(e) => e.preventDefault()} onClick={() => copyCli(shown.command)}>Copy</button>
            </div>
            <p className={styles.cliAbout}>{shown.command.description}</p>
            {cliStep(shown.command) === 'run' ? (
              <pre className={styles.cliOutput} aria-live="polite">{shown.output ?? 'Running…'}</pre>
            ) : (
              <p className={styles.cliAsk} role="alert">
                {cliStep(shown.command) === 'confirm' ? 'This changes state.' : 'This needs input.'} Press Return to put it in the Terminal. It runs when you press Return there.
              </p>
            )}
          </div>
        ) : (
        <div ref={listRef} id={listId} className={styles.list} role="listbox" aria-label="Results">
          {view.flat.length === 0 ? (
            <p className={styles.empty}>
              {argFor ? `No ${argFor.argument?.prompt.toLowerCase() ?? 'match'} matches “${query}”.` : `Nothing matches “${query.trim()}”.`}
            </p>
          ) : (
            view.groups.map((group) => (
              <div key={group.id} role="group" aria-label={argFor ? (argFor.argument?.prompt ?? group.label) : group.label} className={styles.group}>
                <div className={styles.groupLabel} aria-hidden="true">
                  {argFor ? argFor.argument?.prompt : group.label}
                </div>
                {group.items.map((item) => {
                  index += 1;
                  const i = index;
                  return (
                    <div
                      key={item.key}
                      id={`${listId}-${i}`}
                      data-index={i}
                      role="option"
                      aria-selected={i === active}
                      className={styles.item}
                      data-tone={item.tone}
                      onMouseMove={() => { if (i !== active) { manuallySelectedRef.current = true; setActive(i); } }}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => run(item)}
                    >
                      <span className={styles.lead} aria-hidden="true">
                        {item.monogram ? (
                          <span className={styles.monogram} data-engine={item.engine ?? undefined}>{item.engine ? <BrandMark brand={item.engine} size={13} /> : item.monogram}</span>
                        ) : (
                          <span className={styles.bullet} data-kind={item.kind} />
                        )}
                      </span>
                      <span className={styles.text}>
                        <span className={styles.title}>{item.title}</span>
                        {item.subtitle ? <span className={styles.subtitle}>{item.subtitle}</span> : null}
                      </span>
                      <span className={styles.trail}>
                        {item.argument ? <kbd className={styles.key}>⇥</kbd> : null}
                        {item.shortcut ? <kbd className={styles.key}>{item.shortcut}</kbd> : null}
                      </span>
                    </div>
                  );
                })}
              </div>
            ))
          )}
        </div>
        )}
        <div className={styles.foot} aria-hidden="true">
          {shown ? <span><kbd className={styles.key}>{keyHint('⌘C')}</kbd> copy</span> : <span><kbd className={styles.key}>↑↓</kbd> move</span>}
          <span><kbd className={styles.key}><ReturnKeyIcon /></kbd> {shown && cliStep(shown.command) !== 'run' ? 'open in Terminal' : 'run'}</span>
          {activeItem?.argument ? <span><kbd className={styles.key}>⇥</kbd> {activeItem.argument.prompt.toLowerCase()}</span> : null}
          <span><kbd className={styles.key}>esc</kbd> {argFor || shown ? 'back' : 'close'}</span>
          {argFor || shown ? null : <span><kbd className={styles.key}>&gt;</kbd> actions only · <kbd className={styles.key}>#</kbd> chats only · <kbd className={styles.key}>@</kbd> workers only</span>}
        </div>
        <p className="visually-hidden" role="status" aria-live="polite">
          {view.flat.length === 1 ? '1 result' : `${view.flat.length} results`}
        </p>
      </div>
    </div>,
    document.body,
  );
}
