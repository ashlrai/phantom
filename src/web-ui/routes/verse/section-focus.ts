/**
 * routes/verse/section-focus.ts — ephemeral hand-off stores from anywhere
 * (⌘K, Command cards, Needs-you drawer, onboarding) to lazily mounted Verse
 * sections (agents, automations, mind/leader, playbooks, wiki).
 *
 * Each section is its own lazy chunk, so a request waits here (up to
 * REQUEST_TTL_MS) until the section mounts and takes it. Taking it clears it,
 * so a later visit never re-focuses on a stale ask.
 */
import { setVerseSection, type VerseSectionId } from './verse-ui-store.js';

export const REQUEST_TTL_MS = 20_000;

export type SectionFocusRequest<Target extends object> = Target & { seq: number; at: number };

export interface SectionFocusStore<Target extends object> {
  request(target: Target): void;
  get(): SectionFocusRequest<Target> | null;
  isLive(request: SectionFocusRequest<Target>, now?: number): boolean;
  take(requestSeq: number): void;
  subscribe(listener: () => void): () => void;
  reset(): void;
}

export function createSectionFocus<Target extends object>(
  section: VerseSectionId,
): SectionFocusStore<Target> {
  let current: SectionFocusRequest<Target> | null = null;
  let seq = 0;
  const listeners = new Set<() => void>();

  const emit = (): void => {
    for (const listener of [...listeners]) listener();
  };

  return {
    request(target: Target): void {
      seq += 1;
      current = { ...target, seq, at: Date.now() };
      setVerseSection(section);
      emit();
    },
    get(): SectionFocusRequest<Target> | null {
      return current;
    },
    isLive(request: SectionFocusRequest<Target>, now: number = Date.now()): boolean {
      return now - request.at <= REQUEST_TTL_MS;
    },
    take(requestSeq: number): void {
      if (current?.seq !== requestSeq) return;
      current = null;
      emit();
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    reset(): void {
      current = null;
      emit();
    },
  };
}

// --- Agents board ---

export type AgentsFocusKind = 'new' | 'new-multi' | 'board';
export type AgentsFocusTarget = { kind: AgentsFocusKind; cardId?: string };
export type AgentsFocusRequest = SectionFocusRequest<AgentsFocusTarget>;

const agentsFocus = createSectionFocus<AgentsFocusTarget>('agents');
export function requestAgentsFocus(kind: AgentsFocusKind, cardId?: string): void {
  agentsFocus.request(cardId ? { kind, cardId } : { kind });
}
export const getAgentsFocus = agentsFocus.get;
export const isAgentsFocusLive = agentsFocus.isLive;
export const takeAgentsFocus = agentsFocus.take;
export const subscribeAgentsFocus = agentsFocus.subscribe;
export const resetAgentsFocus = agentsFocus.reset;

// --- Automations ---

export type AutomationsFocusKind = 'list' | 'new';
export type AutomationsFocusRequest = SectionFocusRequest<{ kind: AutomationsFocusKind }>;

const automationsFocus = createSectionFocus<{ kind: AutomationsFocusKind }>('automations');
export function requestAutomationsFocus(kind: AutomationsFocusKind): void {
  automationsFocus.request({ kind });
}
export const getAutomationsFocus = automationsFocus.get;
export const isAutomationsFocusLive = automationsFocus.isLive;
export const takeAutomationsFocus = automationsFocus.take;
export const subscribeAutomationsFocus = automationsFocus.subscribe;
export const resetAutomationsFocus = automationsFocus.reset;

// --- Leader (Mind) ---

export type LeaderFocusTarget =
  | { kind: 'composer' }
  | { kind: 'directive' }
  | {
      kind: 'question';
      /** The thread's questionId, `<memoId>:<index>`. */
      questionId: string | null;
      /** The question's words (a fallback when the thread has no question message for it). */
      text: string | null;
    };
export type LeaderFocusRequest = SectionFocusRequest<LeaderFocusTarget>;

const leaderFocus = createSectionFocus<LeaderFocusTarget>('mind');
export const requestLeaderFocus = leaderFocus.request;
export const getLeaderFocus = leaderFocus.get;
export const isLeaderFocusLive = leaderFocus.isLive;
export const takeLeaderFocus = leaderFocus.take;
export const subscribeLeaderFocus = leaderFocus.subscribe;
export const resetLeaderFocus = leaderFocus.reset;

// --- Playbooks ---

export type PlaybookFocusTarget = { kind: 'run' } | { kind: 'workflows' };
export type PlaybookFocusRequest = SectionFocusRequest<PlaybookFocusTarget>;

const playbookFocus = createSectionFocus<PlaybookFocusTarget>('playbooks');
export const requestPlaybookFocus = playbookFocus.request;
export const getPlaybookFocus = playbookFocus.get;
export const isPlaybookFocusLive = playbookFocus.isLive;
export const takePlaybookFocus = playbookFocus.take;
export const subscribePlaybookFocus = playbookFocus.subscribe;
export const resetPlaybookFocus = playbookFocus.reset;

// --- Wiki ---

export type WikiFocusTarget = { kind: 'repo' | 'ask'; projectPath: string | null };
export type WikiFocusRequest = SectionFocusRequest<WikiFocusTarget>;

const wikiFocus = createSectionFocus<WikiFocusTarget>('wiki');
export const requestWikiFocus = wikiFocus.request;
export const getWikiFocus = wikiFocus.get;
export const isWikiFocusLive = wikiFocus.isLive;
export const takeWikiFocus = wikiFocus.take;
export const subscribeWikiFocus = wikiFocus.subscribe;
export const resetWikiFocus = wikiFocus.reset;
