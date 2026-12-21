import type { Need } from '../../server/needs.ts';
import { answerRequest } from '../comms.ts';
import { patchJson, readErrorMessage } from './api.ts';
import { showAlert } from './dialog.ts';
import { patchHubItem } from './hubApi.ts';
import { askForSnoozeTime } from './snooze.ts';
import { markNeedSeen, refreshNeeds } from '../shell/needsBadge.ts';

export interface PeekAction {
  label: string;
  run(): Promise<void> | void;
}

export interface PeekSubject {
  kind: 'request' | 'question' | 'item' | 'task' | 'thread' | 'need';
  title: string;
  text: string;
  exact?: string;
  options?: string[];
  storyId?: string;
  requestId?: string;
  itemId?: string;
  canScopeStory?: boolean;
  actions?: PeekAction[];
  onDone?(): void;
}

type PeekOpener = (subject: PeekSubject) => void;

let registeredOpener: PeekOpener | undefined;

export function registerPeek(opener: PeekOpener): void {
  registeredOpener = opener;
}

export function peekSubject(subject: PeekSubject): void {
  if (registeredOpener === undefined) {
    void showAlert(`${subject.title}\n${subject.text}`);
    return;
  }

  registeredOpener(subject);
}

async function sendPatch(description: string, send: () => Promise<Response>): Promise<boolean> {
  try {
    const response = await send();
    if (response.ok) {
      return true;
    }

    await showAlert(`${description} failed: ${await readErrorMessage(response)}`);
    return false;
  } catch (error) {
    console.warn(`AiHub could not ${description}: ${String(error)}. The row stays listed.`);
    await showAlert(`${description} failed: the request did not reach AiHub.`);
    return false;
  }
}

function markItemDone(source: string, externalId: string): Promise<boolean> {
  return sendPatch('Marking the item done', () => patchHubItem(source, externalId, { state: 'done' }));
}

async function snoozeItem(source: string, externalId: string): Promise<boolean> {
  const snoozeUntil = await askForSnoozeTime();
  if (snoozeUntil === undefined) {
    return false;
  }

  return sendPatch('Snoozing the item', () => patchHubItem(source, externalId, { state: 'snoozed', snoozeUntil }));
}

function patchThread(source: string, threadId: string, body: object): Promise<Response> {
  return patchJson(`/api/hub/threads/${encodeURIComponent(source)}/${encodeURIComponent(threadId)}`, body);
}

function markThreadDone(source: string, threadId: string, untilTime: string): Promise<boolean> {
  return sendPatch('Marking the thread done', () => patchThread(source, threadId, { state: 'done', untilTime }));
}

async function snoozeThread(source: string, threadId: string, untilTime: string): Promise<boolean> {
  const snoozeUntil = await askForSnoozeTime();
  if (snoozeUntil === undefined) {
    return false;
  }

  return sendPatch('Snoozing the thread', () => patchThread(source, threadId, { state: 'snoozed', snoozeUntil, untilTime }));
}

export async function answerNeedRequest(need: Need, decision: 'approve' | 'refuse'): Promise<boolean> {
  if (need.storyId === undefined || need.requestId === undefined) {
    console.warn(`AiHub could not answer need ${need.id}: it has no story or request id.`);
    return false;
  }

  try {
    const isAnswered = await answerRequest(need.storyId, need.requestId, decision, '', decision === 'approve' ? { scope: 'once' } : {});
    if (isAnswered) {
      await refreshNeeds();
    }

    return isAnswered;
  } catch (error) {
    console.warn(`AiHub could not answer need ${need.id}: ${String(error)}. The row stays listed.`);
    await showAlert('The answer did not reach AiHub. The request stays listed.');
    return false;
  }
}

export async function markNeedDone(need: Need): Promise<void> {
  if (!need.actions.includes('done')) {
    return;
  }

  if (need.kind === 'review') {
    await markNeedSeen(need.id);
    return;
  }

  const nowTime = new Date().toISOString();
  let isDone = false;
  if (need.kind === 'mail' && need.source !== undefined && need.externalId !== undefined) {
    isDone = await markItemDone(need.source, need.externalId);
  } else if (need.kind === 'slack' && need.source !== undefined && need.threadId !== undefined) {
    isDone = await markThreadDone(need.source, need.threadId, nowTime);
  }

  if (isDone) {
    await refreshNeeds();
  }
}

export async function snoozeNeed(need: Need): Promise<void> {
  if (!need.actions.includes('snooze')) {
    return;
  }

  const nowTime = new Date().toISOString();
  let isSnoozed = false;
  if (need.kind === 'mail' && need.source !== undefined && need.externalId !== undefined) {
    isSnoozed = await snoozeItem(need.source, need.externalId);
  } else if (need.kind === 'slack' && need.source !== undefined && need.threadId !== undefined) {
    isSnoozed = await snoozeThread(need.source, need.threadId, nowTime);
  }

  if (isSnoozed) {
    await refreshNeeds();
  }
}
