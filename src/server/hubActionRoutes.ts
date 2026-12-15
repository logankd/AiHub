import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Express } from 'express';
import type { HubSettings } from './config.ts';
import { gmailDraftToolName, slackDraftToolName } from './draftHook.ts';
import type { SeededChatPlan } from './draftHook.ts';
import type { HubLaunchers } from './hubLaunch.ts';
import { buildGmailDraftSeed, buildSlackDraftSeed, readSlackDraftTarget } from './hubSeeds.ts';
import { calendarSource, notesSource } from './hubStore.ts';
import type { HubItemRow, HubStore } from './hubStore.ts';
import { buildIssueText, issueFileName, writeIssue } from './issueFile.ts';
import { buildPrepSeed, pickSeriesNotes } from './prepSeed.ts';
import { createSeededChat } from './seededChat.ts';
import { slackSourcePrefix } from './slackAdapter.ts';
import { isStoryId } from './stories.ts';
import { invalidStoryIdMessage, prepareStory } from './storyLaunch.ts';

export interface HubActionRoutesOptions {
  storeHolder: { store: HubStore | undefined };
  chatsFolder: string;
  launchers: HubLaunchers;
  readStoryRoot: () => Promise<string>;
  readSettings: () => Promise<HubSettings>;
  now?: () => Date;
}

const unavailableError = 'The hub store is not open; see hub_store_failed in the AiHub log';
const slackThreadReadLimit = 1000;
const taskReadLimit = 1000;
const seriesReadLimit = 1000;
const taskSource = 'task';
const itemNotFoundError = 'Item not found';
const launchStatusByReason = { exists: 409, 'no-root': 404, 'invalid-id': 400, 'invalid-profile': 400 } as const;

function readThreadMessages(store: HubStore, item: HubItemRow): HubItemRow[] {
  const threadId = item.threadId ?? item.externalId;
  const sinceTime = new Date(Math.round(Number(threadId.split(':')[1]) * 1000));
  if (!item.source.startsWith(slackSourcePrefix) || Number.isNaN(sinceTime.getTime())) {
    return [item];
  }

  const threadRows = store
    .listItems({ source: item.source, since: sinceTime.toISOString(), limit: slackThreadReadLimit })
    .filter(row => (row.threadId ?? row.externalId) === threadId);
  return threadRows.length > 0 ? threadRows : [item];
}

function readConfirmedLinks(store: HubStore, messages: { source: string; externalId: string }[]): string[] {
  const links = messages
    .flatMap(message => store.listLinks(message.source, message.externalId))
    .filter(link => link.status === 'confirmed')
    .map(link => `${link.targetKind}: ${link.targetId}`);
  return [...new Set(links)];
}

export function registerHubActionRoutes(app: Express, options: HubActionRoutesOptions): void {
  const readNow = options.now ?? (() => new Date());

  app.post('/api/hub/drafts', async (request, response) => {
    const store = options.storeHolder.store;
    if (store === undefined) {
      response.status(503).json({ error: unavailableError });
      return;
    }

    const { source, externalId } = request.body ?? {};
    if (typeof source !== 'string' || typeof externalId !== 'string' || source === '' || externalId === '') {
      response.status(400).json({ error: 'Body must hold source and externalId as non-empty strings' });
      return;
    }

    const item = store.readItem(source, externalId);
    if (item === undefined) {
      response.status(404).json({ error: itemNotFoundError });
      return;
    }

    let plan: SeededChatPlan;
    let seedText: string;
    if (source.startsWith(slackSourcePrefix)) {
      const threadRows = readThreadMessages(store, item);
      const slackTarget = readSlackDraftTarget(threadRows);
      if (slackTarget === undefined) {
        response.status(422).json({ error: `Slack item ${externalId} has no readable channel id or thread_ts; draft it by hand` });
        return;
      }

      plan = { kind: 'draft', draftTool: slackDraftToolName, slackTarget };
      seedText = buildSlackDraftSeed(threadRows, item.url ?? 'none');
    } else if (source.startsWith('gmail:')) {
      plan = { kind: 'draft', draftTool: gmailDraftToolName, gmailThreadId: item.threadId as string };
      seedText = buildGmailDraftSeed(item);
    } else {
      response.status(422).json({ error: `Source ${source} is neither a slack: nor a gmail: source` });
      return;
    }

    try {
      const chat = await createSeededChat({ chatsFolder: options.chatsFolder, plan, seedText, launch: options.launchers.launchSeededChat, now: readNow });
      response.json({ pid: chat.pid, runId: chat.runId });
    } catch (error) {
      response.status(500).json({ error: (error as Error).message });
    }
  });

  app.post('/api/hub/meetings/:eventId/prep', async (request, response) => {
    const store = options.storeHolder.store;
    if (store === undefined) {
      response.status(503).json({ error: unavailableError });
      return;
    }

    const event = store.readItem(calendarSource, request.params.eventId);
    if (event === undefined) {
      response.status(404).json({ error: 'Calendar event not found' });
      return;
    }

    if (new Date(event.endAt ?? event.time).getTime() <= readNow().getTime()) {
      response.status(409).json({ error: 'The event is over; there is nothing to prepare' });
      return;
    }

    const timeZone = (await options.readSettings()).workHours.timeZone;
    const calendarRows = store.listItems({ source: calendarSource, until: event.time, limit: seriesReadLimit });
    const notesRows = store.listItems({ source: notesSource, limit: seriesReadLimit });
    const seriesNotes = pickSeriesNotes(event, calendarRows, notesRows);
    const confirmedLinks = readConfirmedLinks(store, [event]);
    try {
      const chat = await createSeededChat({
        chatsFolder: options.chatsFolder,
        plan: { kind: 'prep', draftTool: null },
        seedText: buildPrepSeed({ event, confirmedLinks, seriesNotes, timeZone }),
        launch: options.launchers.launchSeededChat,
        now: readNow,
      });
      response.json({ pid: chat.pid, runId: chat.runId });
    } catch (error) {
      response.status(500).json({ error: (error as Error).message });
    }
  });

  app.post('/api/hub/stories', async (request, response) => {
    const store = options.storeHolder.store;
    if (store === undefined) {
      response.status(503).json({ error: unavailableError });
      return;
    }

    const { source, externalId, storyId } = request.body ?? {};
    if (typeof source !== 'string' || typeof externalId !== 'string' || typeof storyId !== 'string' || source === '' || externalId === '') {
      response.status(400).json({ error: 'Body must hold source, externalId and storyId as non-empty strings' });
      return;
    }

    if (!isStoryId(storyId)) {
      response.status(400).json({ error: invalidStoryIdMessage(storyId) });
      return;
    }

    let title: string;
    let sourceLabel: string;
    let sourceUrl: string | null;
    let body: { sender: string | null; time: string | null; text: string }[];
    let linkSubjects: { source: string; externalId: string }[];
    if (source === taskSource) {
      const task = store.listTasks({ limit: taskReadLimit }).find(candidate => candidate.id === externalId);
      if (task === undefined) {
        response.status(404).json({ error: 'Task not found' });
        return;
      }

      title = task.text;
      sourceLabel = 'AiHub task';
      sourceUrl = null;
      body = [{ sender: null, time: task.createdAt, text: task.text }];
      linkSubjects = task.source !== null && task.externalId !== null ? [{ source: task.source, externalId: task.externalId }] : [];
    } else {
      const item = store.readItem(source, externalId);
      if (item === undefined) {
        response.status(404).json({ error: itemNotFoundError });
        return;
      }

      const messages = [...readThreadMessages(store, item)].sort((leftRow, rightRow) => leftRow.time.localeCompare(rightRow.time));
      title = item.title;
      sourceLabel = source;
      sourceUrl = item.url;
      body = messages.map(message => ({ sender: message.sender, time: message.time, text: message.text ?? message.summary ?? '(text cleared)' }));
      linkSubjects = messages;
    }

    const storyRoot = await options.readStoryRoot();
    const issueText = buildIssueText({ storyId, title, sourceLabel, sourceUrl, body, confirmedLinks: readConfirmedLinks(store, linkSubjects), now: readNow() });
    try {
      const result = writeIssue(storyRoot, storyId, issueText);
      if (!result.isWritten) {
        response.status(result.status).json({ error: result.message });
        return;
      }

      response.status(201).json({ storyId, issuePath: result.issuePath });
    } catch (error) {
      response.status(500).json({ error: (error as Error).message });
    }
  });

  app.post('/api/hub/stories/:id/launch', async (request, response) => {
    const storyId = request.params.id;
    if (!isStoryId(storyId)) {
      response.status(400).json({ error: invalidStoryIdMessage(storyId) });
      return;
    }

    const storyRoot = await options.readStoryRoot();
    if (!existsSync(join(storyRoot, storyId, issueFileName))) {
      response.status(404).json({ error: `${storyId} has no ${issueFileName} under ${storyRoot}` });
      return;
    }

    const sessionId = randomUUID();
    try {
      const result = prepareStory({ storyRoot, storyId, now: readNow(), sessionId });
      if (!result.isPrepared) {
        response.status(launchStatusByReason[result.reason]).json({ error: result.message });
        return;
      }

      const pid = await options.launchers.launchStoryChat({ cwd: result.prepared.cwd, args: result.prepared.args, sessionId, story: storyId });
      response.json({ pid, sessionId });
    } catch (error) {
      response.status(500).json({ error: (error as Error).message });
    }
  });
}
