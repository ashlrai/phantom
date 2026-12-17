/** Journal line under the Slack bridge status: did messages reach the fleet? Offline counts only; transport stays unverified. */
import type { SlackBridgeView } from './slack-bridge-model.js';

export function slackJournalLine(view: SlackBridgeView): { tone: 'warn' | 'muted'; text: string } | null {
  if (view.configState === 'unreadable' || view.configState === 'missing' || view.slackSection === 'absent') return null;
  const { state, ingested, ignored, skipped, projectionOmitted } = view.journal;
  if (state === 'degraded' || state === 'unreadable') return { tone: 'warn', text: 'Slack message log is damaged · counts may be incomplete' };
  if (ingested === 0 && ignored === 0) return null;
  const tail = `${skipped !== undefined && skipped > 0 ? ` · ${skipped} damaged ${skipped === 1 ? 'row' : 'rows'} skipped` : ''}${projectionOmitted === true ? ' · counts partial' : ''}`;
  if (ingested === 0) return { tone: 'warn', text: `All ${ignored} Slack ${ignored === 1 ? 'message was' : 'messages were'} ignored · none reached the fleet${tail}` };
  return { tone: 'muted', text: `${ingested} taken in${ignored > 0 ? ` · ${ignored} ignored` : ''}${tail}` };
}
