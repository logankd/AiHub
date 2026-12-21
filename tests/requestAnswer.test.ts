import assert from 'node:assert/strict';
import { dirname } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Request, Response } from 'express';
import { createFileStore } from '../src/server/agentCommsFile.ts';
import { registerAgent } from '../src/server/agentIdentity.ts';
import type { LiveStatus } from '../src/server/agentIdentity.ts';
import { setCallerKind } from '../src/server/callerKind.ts';
import { createAgentMcpServer, resolveRecipient } from '../src/server/mcpAgent.ts';
import type { AgentMcpDeps } from '../src/server/mcpAgent.ts';
import type { NeedsDeps } from '../src/server/needs.ts';
import { createQuestionReplyHandler } from '../src/server/needsRoutes.ts';
import type { QuestionReplyDeps } from '../src/server/needsRoutes.ts';
import { createRequestAnswerHandler, parseAnswerBody } from '../src/server/requestAnswer.ts';
import type { StoryState } from '../src/server/stories.ts';
import { applyStoryRules, createRuleStore } from '../src/server/storyRules.ts';
import type { RuleDeps } from '../src/server/storyRules.ts';
import { createTempStory } from './helpers/tempStory.ts';
import type { TempStory } from './helpers/tempStory.ts';

const sampleStatus: LiveStatus = { agentId: 'run-1', kind: 'headless', sessionId: 'sample-session', role: 'implementer', state: 'running', summary: 'sample summary', startedAt: '2026-01-01T12:00:00Z' };

interface FakeResponse {
  locals: Record<string, unknown>;
  statusCode: number;
  body: unknown;
  status(code: number): FakeResponse;
  json(value: unknown): FakeResponse;
}

let tempStory: TempStory;
let client: Client;
let token: string;
let store: ReturnType<typeof createFileStore>;
let rules: ReturnType<typeof createRuleStore>;
let runEventKinds: string[];
let statuses: LiveStatus[];
let mcpDeps: AgentMcpDeps;

function buildStoryState(): StoryState {
  return { id: 'sample-story', root: dirname(tempStory.storyRef.folder), isDone: false, hasFindings: false, session: 'sample-session', phase: 'build', slice: '4', gate: 'none', done: '', skipped: '', next: '', openQuestions: [], unparsedLines: [] };
}

beforeEach(async () => {
  tempStory = await createTempStory();
  runEventKinds = [];
  statuses = [sampleStatus];
  store = createFileStore({ dataFolder: tempStory.dataFolder, port: 1 });
  rules = createRuleStore({ dataFolder: tempStory.dataFolder, port: 1 });
  const readStatuses = async () => statuses;
  const registered = await registerAgent(store, { story: 'sample-story', sessionId: 'sample-session', kind: 'headless', role: 'implementer', label: 'Sample implementer', agentId: 'run-1' }, readStatuses);
  token = registered.token;
  const ruleDeps: RuleDeps = { store, rules, logRunEvent: async (_storyRef, kind) => { runEventKinds.push(kind); } };
  mcpDeps = {
    store,
    readStatuses,
    readStoryFolder: async () => tempStory.storyRef.folder,
    logStoryEvent: async (_story, kind) => { runEventKinds.push(kind); },
    applyStoryRules: (storyRef, item) => applyStoryRules(ruleDeps, storyRef, item.id, 'intake'),
  };
  const server = createAgentMcpServer(mcpDeps);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  client = new Client({ name: 'sample-client', version: '0.0.0' });
  await client.connect(clientTransport);
});

afterEach(async () => {
  await client.close();
  await tempStory.cleanup();
});

async function requestAccess(what: string, kind: 'read-file' | 'other' = 'other'): Promise<{ requestId: string; autoDecision?: { ruleId: string; outcome: string } }> {
  const result = await client.callTool({ name: 'request_access', arguments: { token, kind, what, why: 'needed', risk: 'none' } }) as { content: { text: string }[] };
  return JSON.parse(result.content[0].text);
}

function createAnswerHandler() {
  return createRequestAnswerHandler({
    listStories: async () => [buildStoryState()],
    store,
    rules,
    logRunEvent: async (_storyRef, kind) => { runEventKinds.push(kind); },
  });
}

function createFakeResponse(): FakeResponse {
  const response: FakeResponse = {
    locals: {},
    statusCode: 200,
    body: undefined,
    status(code) {
      response.statusCode = code;
      return response;
    },
    json(value) {
      response.body = value;
      return response;
    },
  };
  return response;
}

async function postAnswer(requestId: string, body: unknown, callerKind: 'desk' | 'phone' = 'desk') {
  const response = createFakeResponse();
  setCallerKind(response, callerKind);
  await createAnswerHandler()({ params: { story: 'sample-story', id: requestId }, body } as unknown as Request, response as unknown as Response);
  return response;
}

async function readStatus(requestId: string): Promise<string | undefined> {
  return (await store.listRequests(tempStory.storyRef)).find(request => request.requestId === requestId)?.status;
}

test('parseAnswerBody_OldBodies_Accepted', () => {
  assert.deepEqual(parseAnswerBody({ decision: 'approve' }, []), { decision: 'approve', scope: 'once', option: undefined, reason: undefined });
  assert.deepEqual(parseAnswerBody({ decision: 'refuse', reason: 'no' }, []), { decision: 'refuse', scope: 'once', option: undefined, reason: 'no' });
});

test('parseAnswerBody_FullBody_Accepted', () => {
  const parsed = parseAnswerBody({ decision: 'approve', scope: 'story', option: 2, reason: 'ok' }, ['one', 'two']);

  assert.deepEqual(parsed, { decision: 'approve', scope: 'story', option: 2, reason: 'ok' });
});

test('parseAnswerBody_ScopeForever_ReturnsError', () => {
  assert.equal(typeof parseAnswerBody({ decision: 'approve', scope: 'forever' }, []), 'string');
});

test('parseAnswerBody_OptionOutOfRangeOrNotInteger_ReturnsError', () => {
  assert.match(parseAnswerBody({ decision: 'approve', option: 3 }, ['one', 'two']) as string, /1 to 2/);
  assert.match(parseAnswerBody({ decision: 'approve', option: 1.5 }, ['one', 'two']) as string, /integer/);
  assert.match(parseAnswerBody({ decision: 'approve', option: 1 }, []) as string, /numbered options/);
});

test('parseAnswerBody_ReasonOf2001Characters_ReturnsError', () => {
  assert.match(parseAnswerBody({ decision: 'approve', reason: 'a'.repeat(2001) }, []) as string, /2001 characters/);
});

test('handler_PhoneWithStoryScope_Answers400AndStoresNothing', async () => {
  const { requestId } = await requestAccess('run the migration');

  const response = await postAnswer(requestId, { decision: 'approve', scope: 'story' }, 'phone');

  assert.equal(response.statusCode, 400);
  assert.equal(await readStatus(requestId), 'pending');
  assert.deepEqual(await rules.list('sample-story'), []);
});

test('handler_PhoneWithOnceScope_Succeeds', async () => {
  const { requestId } = await requestAccess('run the migration');

  const response = await postAnswer(requestId, { decision: 'approve', scope: 'once' }, 'phone');

  assert.equal(response.statusCode, 200);
  assert.equal(await readStatus(requestId), 'approved');
});

test('handler_OldRefuseBody_AnswersWithIdOnlyAndStoresNoRule', async () => {
  const { requestId } = await requestAccess('run the migration');

  const response = await postAnswer(requestId, { decision: 'refuse', reason: 'no' });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(Object.keys(response.body as object), ['id']);
  assert.deepEqual(await rules.list('sample-story'), []);
});

test('handler_DeskApproveStory_GrantsLaterRequestWithSameTargetOnly', async () => {
  const first = await requestAccess('run the migration');
  const second = await requestAccess('run the migration');
  const other = await requestAccess('drop the table');

  const response = await postAnswer(first.requestId, { decision: 'approve', scope: 'story' });

  const body = response.body as { id: string; ruleId: string; autoDecided: string[] };
  assert.equal(response.statusCode, 200);
  assert.deepEqual(body.autoDecided, [second.requestId]);
  assert.equal(await readStatus(second.requestId), 'granted');
  assert.equal(await readStatus(other.requestId), 'pending');
  const [secondRequest] = (await store.listRequests(tempStory.storyRef)).filter(request => request.requestId === second.requestId);
  assert.match(secondRequest.answers[1].text, new RegExp(body.ruleId));
});

test('handler_RuleSavedThroughHandler_MatchesNextIntakeWithoutReload', async () => {
  const first = await requestAccess('run the migration');
  await postAnswer(first.requestId, { decision: 'approve', scope: 'story' });

  const next = await requestAccess('run the migration');

  assert.equal(next.autoDecision?.outcome, 'granted');
  assert.equal(await readStatus(next.requestId), 'granted');
});

test('handler_RefuseStoryRule_RefusesLaterRequest', async () => {
  const first = await requestAccess('run the migration');
  await postAnswer(first.requestId, { decision: 'refuse', scope: 'story' });

  const next = await requestAccess('run the migration');

  assert.equal(next.autoDecision?.outcome, 'refused');
  assert.equal(await readStatus(next.requestId), 'refused');
});

test('handler_SecondAnswer_Answers409AndKeepsOneRule', async () => {
  const first = await requestAccess('run the migration');
  await postAnswer(first.requestId, { decision: 'approve', scope: 'story' });

  const response = await postAnswer(first.requestId, { decision: 'approve', scope: 'story' });

  assert.equal(response.statusCode, 409);
  assert.equal((await rules.list('sample-story')).length, 1);
});

test('handler_OptionOnRequestWithoutNumberedLines_Answers400', async () => {
  const { requestId } = await requestAccess('run the migration');

  const response = await postAnswer(requestId, { decision: 'approve', option: 3 });

  assert.equal(response.statusCode, 400);
  assert.equal(await readStatus(requestId), 'pending');
});

test('handler_StoryScopeWithoutTarget_Answers400', async () => {
  const { item } = await store.appendItem(tempStory.storyRef, { kind: 'access_request', from: 'run-1', requestKind: 'other', text: 'what: old request\nwhy: w\nrisk: r' });

  const response = await postAnswer(item.id, { decision: 'approve', scope: 'story' });

  assert.equal(response.statusCode, 400);
  assert.equal(await readStatus(item.id), 'pending');
});

function createReplyHandler() {
  const replyDeps: QuestionReplyDeps = {
    readItems: storyRef => store.readItems(storyRef),
    appendMessage: (storyRef, newItem) => store.appendItem(storyRef, newItem),
    resolveAsker: (story, agentId) => resolveRecipient(mcpDeps, story, agentId),
    logRunEvent: async (_storyRef, kind) => { runEventKinds.push(kind); },
  };
  const needsDeps = {
    listStories: async () => [buildStoryState()],
    listAgents: (story: string) => store.listAgents(story),
    needsStore: { markSeen: async () => undefined },
  } as unknown as NeedsDeps;
  return createQuestionReplyHandler({ ...needsDeps, ...replyDeps });
}

async function postReply(itemId: string, body: unknown) {
  const response = createFakeResponse();
  await createReplyHandler()({ params: { story: 'sample-story', id: itemId }, body } as unknown as Request, response as unknown as Response);
  return response;
}

test('replyHandler_OptionAnswer_AppendsOneMessageToAskerAndOneToOrchestrator', async () => {
  const { item } = await store.appendItem(tempStory.storyRef, { kind: 'message', from: 'run-1', to: 'orchestrator', text: 'Which base?\n1. develop\n2. main' });

  const response = await postReply(item.id, { option: 2 });

  assert.equal(response.statusCode, 200);
  const items = await store.readItems(tempStory.storyRef);
  const panelItems = items.filter(candidate => candidate.from === 'panel');
  assert.equal(panelItems.length, 2);
  assert.match(panelItems.find(candidate => candidate.to === 'run-1')?.text ?? '', /option 2: main/);
  assert.match(panelItems.find(candidate => candidate.to === 'orchestrator')?.text ?? '', /Do not answer it again/);
});

test('replyHandler_EndedAsker_Answers409AndAppendsNothing', async () => {
  const { item } = await store.appendItem(tempStory.storyRef, { kind: 'message', from: 'run-1', to: 'orchestrator', text: 'Which base?\n1. develop\n2. main' });
  statuses = [];

  const response = await postReply(item.id, { option: 1 });

  assert.equal(response.statusCode, 409);
  assert.deepEqual(response.body, { error: 'The agent that asked has ended' });
  assert.equal((await store.readItems(tempStory.storyRef)).length, 1);
});
