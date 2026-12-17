/**
 * components/primitives/Toast.tsx — app-wide notifications. A single
 * aria-live region so screen readers announce toasts once, not per-toast
 * duplicate regions.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import styles from './Toast.module.css';

export type ToastTone = 'neutral' | 'success' | 'danger';

export interface ToastAction { label: string; onClick: () => void }

interface ToastItem {
  id: number;
  message: string;
  tone: ToastTone;
  actions?: readonly ToastAction[];
}

interface ToastContextValue {
  show: (message: string, tone?: ToastTone, actions?: readonly ToastAction[], durationMs?: number) => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

export function useToast(): ToastContextValue {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error('useToast() called outside <ToastProvider>');
  return ctx;
}

const AUTO_DISMISS_MS = 5000;

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const nextId = useRef(0);
  const timers = useRef<Map<number, ReturnType<typeof setTimeout>>>(new Map());

  const dismiss = useCallback((id: number) => {
    const timer = timers.current.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      timers.current.delete(id);
    }
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  useEffect(() => {
    const active = timers.current;
    return () => {
      for (const timer of active.values()) clearTimeout(timer);
      active.clear();
    };
  }, []);

  const show = useCallback(
    (message: string, tone: ToastTone = 'neutral', actions?: readonly ToastAction[], durationMs = AUTO_DISMISS_MS) => {
      const id = nextId.current++;
      setToasts((prev) => [...prev, { id, message, tone, actions }]);
      if (!actions?.length) {
        const timer = setTimeout(() => {
          timers.current.delete(id);
          dismiss(id);
        }, durationMs);
        timers.current.set(id, timer);
      }
    },
    [dismiss],
  );

  const value = useMemo(() => ({ show }), [show]);

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div className={styles.region} role="status" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`${styles.toast} ${styles[t.tone]}`}>
            <span>{t.message}</span>
            {t.actions?.map(action => (
              <button key={action.label} type="button" className={styles.action} onClick={() => { action.onClick(); dismiss(t.id); }}>
                {action.label}
              </button>
            ))}
            <button type="button" className={styles.dismiss} onClick={() => dismiss(t.id)} aria-label="Dismiss">
              ×
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}
