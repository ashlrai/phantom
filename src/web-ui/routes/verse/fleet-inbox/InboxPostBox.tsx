import { useId, useRef, useState } from 'react';
import { Button } from '../../../components/primitives/index.js';
import { ApiError } from '../../../data/client.js';
import { loadDraft, saveDraft } from '../fleet/interject-ack-model.js';
import { postInterjectionDetailed } from '../fleet/interject-queries.js';
import { mintInterjectRequestId } from '../fleet/interject-request.js';
import { LeaderChatList, leaderChatFrom } from '../leader-thread/LeaderChat.js';
import { retryable } from './inbox-post-result.js';
import { postAckLine } from './inbox-post-ack-model.js';
import styles from './fleet-inbox.module.css';
import { keyHint } from '../shell/command-keys.js';

export function InboxPostBox({ onPosted, snapshot }: { onPosted: (text: string) => void; snapshot?: unknown }) {
  const id = useId();
  const [draft, setDraft] = useState(() => {
    try { return loadDraft(window.sessionStorage); } catch { return ''; }
  });
  const [sending, setSending] = useState(false);
  const [message, setMessage] = useState('');
  const [result, setResult] = useState<Awaited<ReturnType<typeof postInterjectionDetailed>> | null>(null);
  const [retryText, setRetryText] = useState<string | null>(null);
  const busy = useRef(false);
  // One request id per composed message; the Retry button reposts the same id.
  const requestKey = useRef<{ text: string; id: string } | null>(null);
  const canSend = !sending && draft.trim().length > 0 && draft.length <= 6_000;
  function updateDraft(value: string) {
    setDraft(value);
    if (!value.trim()) requestKey.current = null;
    try { saveDraft(window.sessionStorage, value); } catch { /* Storage can be unavailable. */ }
  }
  async function send(text = draft.trim()) {
    if (!canSend || busy.current) return;
    busy.current = true;
    setSending(true);
    setMessage('');
    setResult(null);
    setRetryText(null);
    try {
      if (requestKey.current?.text !== text) requestKey.current = { text, id: mintInterjectRequestId() };
      const result = await postInterjectionDetailed(text, requestKey.current.id);
      setResult(result);
      updateDraft('');
      if (!result.duplicate) onPosted(text);
    } catch (error) {
      setMessage(error instanceof ApiError ? error.detail ?? error.message
        : error instanceof Error ? error.message : 'The message could not be sent.');
      if (retryable(error)) setRetryText(text);
    } finally {
      busy.current = false;
      setSending(false);
    }
  }
  const ack = postAckLine(result, snapshot, Date.now());
  const chat = leaderChatFrom(snapshot);
  return <form className={styles.composer} onSubmit={event => { event.preventDefault(); void send(); }}>
    {chat && <LeaderChatList chat={chat} />}
    <label htmlFor={id}>Prompt, thought or interjection</label>
    <textarea id={id} rows={3} maxLength={6_000} value={draft} disabled={sending}
      placeholder="Tell the leaders. Lands in MASON-INBOX.md."
      onChange={event => { setRetryText(null); updateDraft(event.target.value); }}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === 'Escape' || (event.key === 'Enter' && (event.metaKey || event.ctrlKey))) {
          event.preventDefault();
          event.stopPropagation();
          if (event.key === 'Escape') { setRetryText(null); updateDraft(''); }
          else void send();
        }
      }} />
    <div className={styles.composerActions}>
      <span>{keyHint('⌘↵')} send · Esc clear</span>
      <span aria-live="polite">{draft.length > 5_000 ? `${draft.length.toLocaleString('en-US')} / 6,000` : ''}</span>
      <Button type="submit" variant="primary" size="sm" disabled={!canSend}>{sending ? 'Sending…' : 'Send'}</Button>
    </div>
    {message && <p role="status">{message}</p>}
    <p aria-live="polite" data-tone={ack?.tone}>{ack?.text}</p>
    {retryText !== null && <Button type="button" size="sm" disabled={sending} onClick={() => void send(retryText)}>Retry</Button>}
  </form>;
}
