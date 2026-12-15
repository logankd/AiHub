import { postJson, readErrorMessage } from '../shared/api.ts';
import { showAlert, showConfirm, showForm } from '../shared/dialog.ts';
import { showChat } from './agents/actions.ts';

const storyIdCharacters = 64;
const draftReplyLabel = 'Draft reply';
const makeStoryLabel = 'Make story';
const launchStoryLabel = 'Launch /run-story';

function createSlug(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, storyIdCharacters)
    .replace(/^-+|-+$/g, '');
}

async function showActionStatus(text: string, statusElement: HTMLElement | undefined): Promise<void> {
  if (statusElement === undefined) {
    await showAlert(text);
    return;
  }

  statusElement.textContent = text;
}

async function postAction<TResult>(actionName: string, address: string, body: object, statusElement: HTMLElement | undefined): Promise<TResult | undefined> {
  const response = await postJson(address, body);
  if (!(response.headers.get('content-type') ?? '').includes('application/json')) {
    await showActionStatus(`${actionName} needs the restarted AiHub`, statusElement);
    return undefined;
  }

  if (!response.ok) {
    await showActionStatus(`${actionName} failed: ${await readErrorMessage(response)}`, statusElement);
    return undefined;
  }

  if (statusElement !== undefined) {
    statusElement.textContent = '';
  }

  return await response.json() as TResult;
}

async function openChat(result: { pid: number } | undefined): Promise<void> {
  if (result !== undefined && result.pid !== 0) {
    await showChat(result.pid);
  }
}

async function runWithButton(button: HTMLButtonElement, action: () => Promise<void>): Promise<void> {
  button.disabled = true;
  try {
    await action();
  } finally {
    button.disabled = false;
  }
}

export async function draftReply(source: string, externalId: string, button: HTMLButtonElement, statusElement?: HTMLElement): Promise<void> {
  await runWithButton(button, async () => {
    await openChat(await postAction<{ pid: number }>(draftReplyLabel, '/api/hub/drafts', { source, externalId }, statusElement));
  });
}

export async function prepMeeting(eventId: string, button: HTMLButtonElement, statusElement?: HTMLElement): Promise<void> {
  await runWithButton(button, async () => {
    await openChat(await postAction<{ pid: number }>('Prep', `/api/hub/meetings/${encodeURIComponent(eventId)}/prep`, {}, statusElement));
  });
}

export async function makeStory(item: { source: string; externalId: string; title: string }, button: HTMLButtonElement, statusElement?: HTMLElement): Promise<void> {
  await runWithButton(button, async () => {
    const answers = await showForm<{ storyId: string }>(makeStoryLabel, [{ name: 'storyId', label: 'Story id', kind: 'text', value: createSlug(item.title), isRequired: true }], { submitLabel: 'Write issue.md' });
    if (answers === undefined) {
      return;
    }

    const written = await postAction<{ storyId: string; issuePath: string }>(makeStoryLabel, '/api/hub/stories', { source: item.source, externalId: item.externalId, storyId: answers.storyId }, statusElement);
    if (written === undefined) {
      return;
    }

    const isLaunchConfirmed = await showConfirm(`issue.md written at ${written.issuePath}. ${launchStoryLabel} ${written.storyId}?`, { confirmLabel: launchStoryLabel });
    if (!isLaunchConfirmed) {
      return;
    }

    await openChat(await postAction<{ pid: number }>(launchStoryLabel, `/api/hub/stories/${encodeURIComponent(written.storyId)}/launch`, {}, statusElement));
  });
}
