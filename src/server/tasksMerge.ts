import type { HubTaskWithItemRow } from './hubStore.ts';
import type { OpenEvent } from './notifier.ts';
import { slackSourcePrefix } from './slackAdapter.ts';

export type TaskOrigin = 'model' | 'notes' | 'manual' | 'gate' | 'request';
export type TaskSourceLabel = 'mail' | 'slack' | 'meeting' | 'manual' | 'agents';

export interface MergedTask {
  id: string;
  text: string;
  due: string | null;
  state: string;
  origin: TaskOrigin;
  sourceLabel: TaskSourceLabel;
  link: { url: string; label: string } | null;
  snoozeUntil: string | null;
  createdAt: string | null;
  isReadOnly: boolean;
}

const meetingsUrl = '#/meetings';

export function mergeTasks(taskRows: HubTaskWithItemRow[], openEvents: OpenEvent[], state: string | undefined): MergedTask[] {
  const merged: MergedTask[] = [];
  if (state === undefined || state === 'open') {
    for (const event of openEvents.filter(openEvent => openEvent.kind === 'gate' || openEvent.kind === 'request')) {
      merged.push({
        id: event.key,
        text: event.text,
        due: null,
        state: 'open',
        origin: event.kind as 'gate' | 'request',
        sourceLabel: 'agents',
        link: { url: `#/agents?session=${encodeURIComponent(event.sessionId)}`, label: event.story ?? 'chat' },
        snoozeUntil: null,
        createdAt: null,
        isReadOnly: true,
      });
    }
  }

  for (const taskRow of taskRows) {
    let sourceLabel: TaskSourceLabel = 'manual';
    let link: MergedTask['link'] = null;
    if (taskRow.origin === 'notes') {
      sourceLabel = 'meeting';
      link = taskRow.itemUrl === null ? { url: meetingsUrl, label: 'Meetings' } : { url: taskRow.itemUrl, label: taskRow.itemTitle ?? 'Meeting notes' };
    } else if (taskRow.origin === 'model') {
      sourceLabel = taskRow.source?.startsWith(slackSourcePrefix) ? 'slack' : 'mail';
      link = taskRow.itemUrl === null ? null : { url: taskRow.itemUrl, label: taskRow.itemTitle ?? taskRow.itemUrl };
    }

    merged.push({
      id: taskRow.id,
      text: taskRow.text,
      due: taskRow.due,
      state: taskRow.state,
      origin: taskRow.origin as TaskOrigin,
      sourceLabel,
      link,
      snoozeUntil: taskRow.snoozeUntil,
      createdAt: taskRow.createdAt,
      isReadOnly: false,
    });
  }

  return merged;
}
