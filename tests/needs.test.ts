import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { CommsItem, RequestView } from '../src/server/agentComms.ts';
import type { HubSettings } from '../src/server/config.ts';
import type { HostedChatRow } from '../src/server/hostedChats.ts';
import { openHubStore } from '../src/server/hubStore.ts';
import type { HubItemInput, HubStore } from '../src/server/hubStore.ts';
import { buildNeeds, rankNeeds } from '../src/server/needs.ts';
import type { Need, NeedsDeps } from '../src/server/needs.ts';
import { createNeedsStore } from '../src/server/needsStore.ts';
import type { OpenEvent } from '../src/server/notifier.ts';
import type { StoryState } from '../src/server/stories.ts';

const now = new Date('2026-12-21T10:00:00.000Z');
const minuteMilliseconds = 60 * 1000;
let tempFolder: string;
let folderCount = 0;

before(async () => {
  tempFolder = await mkdtemp(join(tmpdir(), 'aihub-needs-test-'));
});

after(async () => {
  await rm(tempFolder, { recursive: true, force: true });
});

function buildStory(): StoryState {
  return { id: 'sample-story', root: join(tempFolder, 'stories'), isDone: false, hasFindings: false, session: 'session-1', phase: 'build', slice: '1', gate: 'none', done: '', skipped: '', next: '', openQuestions: [], unparsedLines: [] };
}

function buildRequest(overrides: Partial<RequestView>): RequestView {
  return { requestId: 'request-1', from: 'agent-1', requestKind: 'other', text: 'what: run the migration\nwhy: needed\nrisk: none', requestedAt: '2026-12-21T09:50:00.000Z', status: 'pending', isPanelDecided: false, answers: [], ...overrides };
}

function buildMessage(overrides: Partial<CommsItem>): CommsItem {
  return { id: 'item-1', ts: '2026-12-21T09:55:00.000Z', from: 'agent-1', to: 'orchestrator', kind: 'message', text: 'plan 1 ready', ...overrides };
}

function buildChatRow(overrides: Partial<HostedChatRow>): HostedChatRow {
  return { sessionId: 'chat-session-1', pid: 100, cwd: join(tempFolder, 'sample-cwd'), state: 'live', lastLine: 'done', runningAgents: [], ...overrides };
}

async function buildDeps(overrides: Partial<NeedsDeps>): Promise<NeedsDeps> {
  folderCount += 1;
  return {
    listStories: async () => [buildStory()],
    listRequests: async () => [],
    listAgents: async () => [],
    peekOrchestratorUnread: async () => [],
    readOpenEvents: async () => [],
    listNotifications: () => [],
    listChats: async () => [],
    listRecords: () => [],
    listLiveSessionIds: async () => new Set<string>(),
    readSettings: async () => ({ isEnabled: true }) as HubSettings,
    hubStore: () => undefined,
    needsStore: createNeedsStore({ dataFolder: join(tempFolder, `needs-${folderCount}`), port: 1 }),
    ...overrides,
  };
}

function openTempHubStore(): HubStore {
  folderCount += 1;
  return openHubStore(join(tempFolder, `hub-${folderCount}.sqlite`), { isPidAlive: () => true });
}

function buildHubItem(overrides: Partial<HubItemInput>): HubItemInput {
  return { source: 'slack:work', externalId: 'item-1', threadId: 'thread-1', title: 'Sample title', sender: 'Sample Sender', time: '2026-12-21T09:30:00.000Z', text: 'Sample text', kind: 'ask', fetchedAt: '2026-12-21T09:31:00.000Z', ...overrides };
}

function buildSimpleNeed(overrides: Partial<Need>): Need {
  return { id: 'request:1', kind: 'request', title: 'Sample', line: 'Sample', since: 1, actions: ['open'], ...overrides };
}

test('rankNeeds_MixedKindsAndAges_OrdersKindThenAgeWithNullLast', () => {
  const ranked = rankNeeds([
    buildSimpleNeed({ id: 'mail:a', kind: 'mail', since: 1 }),
    buildSimpleNeed({ id: 'gate:b', kind: 'gate', since: 5 }),
    buildSimpleNeed({ id: 'request:late', kind: 'request', since: 9 }),
    buildSimpleNeed({ id: 'request:none', kind: 'request', since: null }),
    buildSimpleNeed({ id: 'question:early', kind: 'question', since: 2 }),
  ]);

  assert.deepEqual(ranked.map(need => need.id), ['question:early', 'request:late', 'request:none', 'gate:b', 'mail:a']);
});

test('buildNeeds_WaitingOtherRequest_ReturnsRequestNeedWithSinceOptionsAndTarget', async () => {
  const text = 'what: pick one\n1. run the migration\n2. skip it\nwhy: needed\nrisk: none';
  const deps = await buildDeps({ listRequests: async () => [buildRequest({ text, target: 'pick one\n1. run the migration\n2. skip it' })] });

  const build = await buildNeeds(deps, now);

  assert.equal(build.needs.length, 1);
  assert.equal(build.needs[0].id, 'request:request-1');
  assert.equal(build.needs[0].kind, 'request');
  assert.equal(build.needs[0].since, Date.parse('2026-12-21T09:50:00.000Z'));
  assert.deepEqual(build.needs[0].options, ['run the migration', 'skip it']);
  assert.equal(build.needs[0].target, 'pick one\n1. run the migration\n2. skip it');
  assert.equal(build.hub, 'unavailable');
});

test('buildNeeds_NumberedListUnderRisk_ReturnsNoOptions', async () => {
  const text = 'what: run the migration\nwhy: needed\nrisk: one of\n1. data loss\n2. downtime';
  const deps = await buildDeps({ listRequests: async () => [buildRequest({ text })] });

  const build = await buildNeeds(deps, now);

  assert.equal(build.needs[0].options, undefined);
});

test('buildNeeds_PendingReadFileRequest_IsNotANeed', async () => {
  const deps = await buildDeps({ listRequests: async () => [buildRequest({ requestKind: 'read-file', status: 'pending' })] });

  const build = await buildNeeds(deps, now);

  assert.equal(build.needs.length, 0);
});

test('buildNeeds_EscalatedReadFileRequest_IsARequestNeed', async () => {
  const deps = await buildDeps({ listRequests: async () => [buildRequest({ requestKind: 'read-file', status: 'escalated' })] });

  const build = await buildNeeds(deps, now);

  assert.deepEqual(build.needs.map(need => need.kind), ['request']);
});

test('buildNeeds_QuestionMessageToOrchestrator_IsAQuestionNeed', async () => {
  const deps = await buildDeps({ peekOrchestratorUnread: async () => [buildMessage({ text: 'Should I keep the old route?' })] });

  const build = await buildNeeds(deps, now);

  assert.deepEqual(build.needs.map(need => need.id), ['question:item-1']);
  assert.equal(build.needs[0].line, 'Should I keep the old route?');
});

test('buildNeeds_PlanReadyMessageToOrchestrator_IsNotANeed', async () => {
  const deps = await buildDeps({ peekOrchestratorUnread: async () => [buildMessage({ text: 'plan 1 ready' })] });

  const build = await buildNeeds(deps, now);

  assert.equal(build.needs.length, 0);
});

test('buildNeeds_GateEventTwice_KeepsTheFirstSeenTimeAsSince', async () => {
  const gateEvent: OpenEvent = { key: 'gate:sample-story:run-1:abc', kind: 'gate', story: 'sample-story', sessionId: 'session-1', text: 'plan approval' };
  const deps = await buildDeps({ readOpenEvents: async () => [gateEvent] });

  const firstBuild = await buildNeeds(deps, now);
  const secondBuild = await buildNeeds(deps, new Date(now.getTime() + minuteMilliseconds));

  assert.equal(firstBuild.needs[0].kind, 'gate');
  assert.equal(firstBuild.needs[0].since, now.getTime());
  assert.equal(secondBuild.needs[0].since, now.getTime());
});

test('buildNeeds_DoneChatMarkedSeen_StaysHiddenOverFurtherBuilds', async () => {
  const deps = await buildDeps({ listChats: async () => [buildChatRow({})] });

  const firstBuild = await buildNeeds(deps, now);
  await deps.needsStore.markSeen('review:chat:chat-session-1', now.toISOString());
  const secondBuild = await buildNeeds(deps, new Date(now.getTime() + minuteMilliseconds));
  const thirdBuild = await buildNeeds(deps, new Date(now.getTime() + 2 * minuteMilliseconds));

  assert.deepEqual(firstBuild.needs.map(need => need.kind), ['review']);
  assert.equal(secondBuild.needs.length, 0);
  assert.equal(thirdBuild.needs.length, 0);
});

test('buildNeeds_SeenChatThatStopsBeingDone_ShowsAgainWhenDoneAgain', async () => {
  let rows: HostedChatRow[] = [buildChatRow({})];
  const deps = await buildDeps({ listChats: async () => rows });

  await buildNeeds(deps, now);
  await deps.needsStore.markSeen('review:chat:chat-session-1', now.toISOString());
  rows = [];
  await buildNeeds(deps, new Date(now.getTime() + minuteMilliseconds));
  rows = [buildChatRow({})];
  const laterBuild = await buildNeeds(deps, new Date(now.getTime() + 2 * minuteMilliseconds));

  assert.deepEqual(laterBuild.needs.map(need => need.kind), ['review']);
});

test('buildNeeds_SourceThrows_KeepsFirstSeenOfItsKind', async () => {
  let isFailing = false;
  const deps = await buildDeps({
    listChats: async () => {
      if (isFailing) {
        throw new Error('sample failure');
      }

      return [buildChatRow({})];
    },
  });

  await buildNeeds(deps, now);
  isFailing = true;
  const failedBuild = await buildNeeds(deps, new Date(now.getTime() + minuteMilliseconds));
  isFailing = false;
  const laterBuild = await buildNeeds(deps, new Date(now.getTime() + 2 * minuteMilliseconds));

  assert.deepEqual(failedBuild.failedKinds, ['review']);
  assert.equal(failedBuild.needs.length, 0);
  assert.equal(laterBuild.needs[0].since, now.getTime());
});

test('buildNeeds_SlackMentionInChannel_IsASlackNeed', async () => {
  const store = openTempHubStore();
  store.upsertItems([buildHubItem({ details: { isMention: true, channelKind: 'channel' } })]);
  const deps = await buildDeps({ hubStore: () => store });

  const build = await buildNeeds(deps, now);
  store.close();

  assert.deepEqual(build.needs.map(need => need.id), ['slack:slack:work:thread-1']);
  assert.equal(build.hub, 'ok');
});

test('buildNeeds_SlackDirectMessageWithoutMention_IsASlackNeed', async () => {
  const store = openTempHubStore();
  store.upsertItems([buildHubItem({ details: { isMention: false, channelKind: 'im' } })]);
  const deps = await buildDeps({ hubStore: () => store });

  const build = await buildNeeds(deps, now);
  store.close();

  assert.deepEqual(build.needs.map(need => need.kind), ['slack']);
});

test('buildNeeds_SlackChannelAskWithoutMention_IsNotANeed', async () => {
  const store = openTempHubStore();
  store.upsertItems([buildHubItem({ details: { isMention: false, channelKind: 'channel' } })]);
  const deps = await buildDeps({ hubStore: () => store });

  const build = await buildNeeds(deps, now);
  store.close();

  assert.equal(build.needs.length, 0);
});

test('buildNeeds_GmailAskNewerThanInboxOpened_IsAMailNeed', async () => {
  const store = openTempHubStore();
  store.upsertItems([buildHubItem({ source: 'gmail:main', externalId: 'mail-1', threadId: 'mail-thread-1', time: '2026-12-21T09:30:00.000Z' })]);
  const deps = await buildDeps({ hubStore: () => store });
  await deps.needsStore.markInboxOpened('2026-12-21T09:00:00.000Z');

  const build = await buildNeeds(deps, now);
  store.close();

  assert.deepEqual(build.needs.map(need => need.id), ['mail:gmail:main:mail-thread-1']);
});

test('buildNeeds_GmailAskOlderThanInboxOpened_IsNotANeed', async () => {
  const store = openTempHubStore();
  store.upsertItems([buildHubItem({ source: 'gmail:main', externalId: 'mail-1', threadId: 'mail-thread-1', time: '2026-12-21T08:30:00.000Z' })]);
  const deps = await buildDeps({ hubStore: () => store });
  await deps.needsStore.markInboxOpened('2026-12-21T09:00:00.000Z');

  const build = await buildNeeds(deps, now);
  store.close();

  assert.equal(build.needs.length, 0);
});

test('buildNeeds_CalendarItemTenMinutesAhead_IsAMeetingNeed', async () => {
  const store = openTempHubStore();
  store.upsertItems([buildHubItem({ source: 'calendar', externalId: 'event-1', threadId: undefined, kind: 'event', time: new Date(now.getTime() + 10 * minuteMilliseconds).toISOString() })]);
  const deps = await buildDeps({ hubStore: () => store });

  const build = await buildNeeds(deps, now);
  store.close();

  assert.deepEqual(build.needs.map(need => need.id), ['meeting:event-1']);
});

test('buildNeeds_CalendarItemTwentyMinutesAhead_IsNotANeed', async () => {
  const store = openTempHubStore();
  store.upsertItems([buildHubItem({ source: 'calendar', externalId: 'event-1', threadId: undefined, kind: 'event', time: new Date(now.getTime() + 20 * minuteMilliseconds).toISOString() })]);
  const deps = await buildDeps({ hubStore: () => store });

  const build = await buildNeeds(deps, now);
  store.close();

  assert.equal(build.needs.length, 0);
});

test('buildNeeds_HubStoreUndefined_ReportsUnavailableAndKeepsTheRequestNeed', async () => {
  const deps = await buildDeps({ listRequests: async () => [buildRequest({})], hubStore: () => undefined });

  const build = await buildNeeds(deps, now);

  assert.equal(build.hub, 'unavailable');
  assert.deepEqual(build.needs.map(need => need.kind), ['request']);
});
