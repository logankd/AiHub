import { join } from 'node:path';
import type { Express, Request, Response } from 'express';
import { CommsRefusedError, orchestratorName, panelName } from './agentComms.ts';
import type { AppendResult, CommsItem, NewItem, StoryRef } from './agentComms.ts';
import * as diagnostics from './diagnostics.ts';
import { buildNeeds } from './needs.ts';
import type { HubState, Need, NeedKind, NeedsBuild, NeedsDeps } from './needs.ts';
import { readKind } from './needsStore.ts';
import { missingStoryError, storyIdError } from './requestAnswer.ts';
import { parseOptions } from './requestText.ts';
import { isStoryId } from './stories.ts';

export interface QuestionReplyDeps {
  readItems: (storyRef: StoryRef) => Promise<CommsItem[]>;
  appendMessage: (storyRef: StoryRef, newItem: NewItem) => Promise<AppendResult>;
  resolveAsker: (story: string, agentId: string) => Promise<string>;
  logRunEvent: (storyRef: StoryRef, kind: string, fields: Record<string, unknown>) => Promise<void>;
}

interface NeedsCapabilities {
  answerScope: boolean;
  answerOption: boolean;
  questionReply: boolean;
}

interface NeedsResponse {
  needs: Need[];
  total: number;
  countsByKind: Record<NeedKind, number>;
  hub: HubState;
  capabilities: NeedsCapabilities;
  generatedAt: string;
}

type SharedBuild = NeedsBuild & { generatedAt: string };

const sharedBuildMilliseconds = 2000;
const capabilities: NeedsCapabilities = { answerScope: true, answerOption: true, questionReply: true };
let registeredDeps: NeedsDeps | undefined;
let sharedBuild: { takenAt: number; promise: Promise<SharedBuild> } | undefined;
let lastNeedIds: Set<string> | undefined;

function readSharedBuild(): Promise<SharedBuild> {
  if (registeredDeps === undefined) {
    throw new Error('needs routes are not registered: call registerNeedsRoutes(app, deps) in main.ts before buildNeedsResponse()');
  }

  const deps = registeredDeps;
  if (sharedBuild !== undefined && Date.now() - sharedBuild.takenAt < sharedBuildMilliseconds) {
    return sharedBuild.promise;
  }

  const takenAt = Date.now();
  const promise = (async () => {
    const now = new Date();
    const build = await buildNeeds(deps, now);
    const needIds = new Set(build.needs.map(need => need.id));
    if (lastNeedIds === undefined || needIds.size !== lastNeedIds.size || [...needIds].some(id => !lastNeedIds?.has(id))) {
      diagnostics.log('needs_changed', {
        addedIds: [...needIds].filter(id => !lastNeedIds?.has(id)),
        removedIds: [...(lastNeedIds ?? [])].filter(id => !needIds.has(id)),
        total: build.needs.length,
        countsByKind: build.countsByKind,
      });
      lastNeedIds = needIds;
    }

    return { ...build, generatedAt: now.toISOString() };
  })();
  sharedBuild = { takenAt, promise };
  promise.catch(() => {
    if (sharedBuild?.promise === promise) {
      sharedBuild = undefined;
    }
  });
  return promise;
}

export function invalidateNeedsBuild(): void {
  sharedBuild = undefined;
}

export async function buildNeedsResponse(): Promise<NeedsResponse> {
  const build = await readSharedBuild();
  return { needs: build.needs, total: build.needs.length, countsByKind: build.countsByKind, hub: build.hub, capabilities, generatedAt: build.generatedAt };
}

export function createQuestionReplyHandler(deps: NeedsDeps & QuestionReplyDeps) {
  return async function handleReply(request: Request, response: Response): Promise<void> {
    const storyId = String(request.params.story);
    const itemId = String(request.params.id);
    if (!isStoryId(storyId)) {
      response.status(400).json({ error: storyIdError });
      return;
    }

    const story = (await deps.listStories()).find(candidate => candidate.id === storyId);
    if (story === undefined) {
      response.status(404).json({ error: missingStoryError });
      return;
    }

    const { option, text } = (request.body ?? {}) as { option?: unknown; text?: unknown };
    diagnostics.log('question_reply_received', { story: story.id, itemId, option, textLength: typeof text === 'string' ? text.length : undefined });
    if (option === undefined && text === undefined) {
      response.status(400).json({ error: 'The body must be { option?: number, text?: string } with at least one of them' });
      return;
    }

    if (text !== undefined && (typeof text !== 'string' || text.trim() === '')) {
      response.status(400).json({ error: 'text must be a non-empty string' });
      return;
    }

    const storyRef = { story: story.id, folder: join(story.root, story.id) };
    const item = (await deps.readItems(storyRef)).find(candidate => candidate.id === itemId);
    if (item === undefined) {
      response.status(404).json({ error: `Story "${story.id}" has no item "${itemId}"` });
      return;
    }

    if (item.kind !== 'message' || item.to !== orchestratorName) {
      response.status(409).json({ error: 'The item is not a message to the orchestrator' });
      return;
    }

    const options = parseOptions(item.text, 'question');
    if (option !== undefined && (typeof option !== 'number' || !Number.isInteger(option) || option < 1 || option > options.length)) {
      response.status(400).json({ error: options.length === 0 ? 'option is only valid for a question with numbered options' : `option must be an integer from 1 to ${options.length}` });
      return;
    }

    try {
      await deps.resolveAsker(story.id, item.from);
    } catch (error) {
      if (error instanceof CommsRefusedError) {
        const reason = error.message.includes('has ended') ? 'The agent that asked has ended' : error.message;
        diagnostics.warn('question_reply_refused', { story: story.id, questionId: itemId, askerId: item.from, reason: error.message, action: 'nothing was appended' });
        response.status(409).json({ error: reason });
        return;
      }

      throw error;
    }

    const shortId = itemId.slice(0, 8);
    const optionLine = typeof option === 'number' ? `option ${option}: ${options[option - 1]}` : undefined;
    const answer = [optionLine, typeof text === 'string' ? text.trim() : undefined].filter(part => part !== undefined).join('\n');
    const askerLabel = (await deps.listAgents(story.id)).find(agent => agent.agentId === item.from)?.label ?? item.from;
    try {
      const toAsker = await deps.appendMessage(storyRef, { kind: 'message', from: panelName, to: item.from, text: `Answer from the user to your question ${shortId}: ${answer}` });
      const toOrchestrator = await deps.appendMessage(storyRef, { kind: 'message', from: panelName, to: orchestratorName, text: `The user answered question ${shortId} from ${askerLabel}: ${answer}. Do not answer it again.` });
      await deps.needsStore.markSeen(`question:${itemId}`, new Date().toISOString());
      sharedBuild = undefined;
      diagnostics.log('question_replied', { story: story.id, questionId: itemId, askerId: item.from, askerLabel, agentItemId: toAsker.item.id, orchestratorItemId: toOrchestrator.item.id, option, textLength: typeof text === 'string' ? text.length : 0, meaning: 'the user answered the question from the Needs view: one message went to the asking agent and one to the orchestrator, and the question need is marked seen' });
      for (const sent of [toAsker.item, toOrchestrator.item]) {
        try {
          await deps.logRunEvent(storyRef, 'agent_message', { itemId: sent.id, from: sent.from, to: sent.to, text: sent.text });
        } catch (error) {
          diagnostics.warn('question_reply_log_failed', { story: story.id, itemId: sent.id, reason: String(error), action: 'the message is stored; the run log has no agent_message event for it' });
        }
      }

      response.json({ agentItemId: toAsker.item.id, orchestratorItemId: toOrchestrator.item.id });
    } catch (error) {
      if (error instanceof CommsRefusedError) {
        diagnostics.warn('question_reply_refused', { story: story.id, questionId: itemId, askerId: item.from, reason: error.message, action: 'the reply was not completed; see which messages were appended in the journal' });
        response.status(409).json({ error: error.message });
        return;
      }

      throw error;
    }
  };
}

export interface NeedsHandlers {
  handleReply: (request: Request, response: Response) => Promise<void>;
  handleSeen: (request: Request, response: Response) => Promise<void>;
}

export function registerNeedsRoutes(app: Express, deps: NeedsDeps, replyDeps: QuestionReplyDeps): NeedsHandlers {
  registeredDeps = deps;
  const handleReply = createQuestionReplyHandler({ ...deps, ...replyDeps });
  async function handleSeen(request: Request, response: Response): Promise<void> {
    const body = request.body as { id?: unknown; inboxOpened?: unknown };
    if (body.inboxOpened === true) {
      const nowIso = new Date().toISOString();
      await deps.needsStore.markInboxOpened(nowIso);
      sharedBuild = undefined;
      diagnostics.log('needs_inbox_opened', { inboxOpenedAt: nowIso, reason: 'the web opened the Inbox route, so mail newer than this time becomes a mail need' });
      response.json({ inboxOpenedAt: nowIso });
      return;
    }

    if (typeof body.id !== 'string' || body.id.length === 0) {
      response.status(400).json({ error: 'The body must be { id: string } or { inboxOpened: true }.' });
      return;
    }

    const build = await readSharedBuild();
    const kind = readKind(body.id);
    const isKnown = build.candidateIds.has(body.id);
    if (isKnown) {
      await deps.needsStore.markSeen(body.id, new Date().toISOString());
      sharedBuild = undefined;
    }

    diagnostics.log('needs_seen', { id: body.id, kind, isKnown, reason: isKnown ? 'the need is hidden until it stops being a candidate' : 'the id is not a current candidate, so nothing was stored' });
    response.json({ isKnown });
  }

  app.post('/api/stories/:story/messages/:id/reply', handleReply);
  app.get('/api/needs', async (_request, response) => {
    response.json(await buildNeedsResponse());
  });
  app.post('/api/needs/seen', handleSeen);
  return { handleReply, handleSeen };
}
