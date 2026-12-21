import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findNewEvents, listOpenEvents, runPass, setPushChannel } from '../src/server/notifier.ts';
import type { OpenEvent, OpenSnapshot, PushChannelHooks, RequestInput } from '../src/server/notifier.ts';
import type { AgentCommsStore, RequestKind, RequestStatus } from '../src/server/agentComms.ts';
import { createNotificationStore } from '../src/server/notificationStore.ts';
import { planPush } from '../src/server/pushQueue.ts';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';

function snapshotWithGate(gate: string): OpenSnapshot {
  return { gates: [{ story: 'sample-story', runId: 'sample-run', gate, sessionId: 'sample-session' }], chatRows: [], requests: [] };
}

function requestInput(requestKind: RequestKind, status: RequestStatus): RequestInput {
  const request = { requestId: 'sample-request', from: 'sample-agent', requestKind, text: 'what: sample thing\nwhy: sample\nrisk: none', requestedAt: '2026-01-01T00:00:00.000Z', status, isPanelDecided: false, answers: [] };
  return { story: 'sample-story', sessionId: 'sample-session', agentLabel: 'sample-label', request };
}

test('findNewEvents_GateSetAndKeyNotStored_ReturnsGateOnce', () => {
  const openEvents = listOpenEvents(snapshotWithGate('3 plan approval'));
  const storedKeys = new Set<string>();

  const firstPass = findNewEvents(openEvents, [], { has: key => storedKeys.has(key) });
  storedKeys.add(firstPass[0].key);
  const secondPass = findNewEvents(openEvents, [], { has: key => storedKeys.has(key) });

  assert.equal(firstPass.length, 1);
  assert.equal(firstPass[0].kind, 'gate');
  assert.equal(firstPass[0].text, '3 plan approval');
  assert.equal(secondPass.length, 0);
});

test('findNewEvents_GateReopenedWithNewText_ReturnsNewEvent', () => {
  const storedKeys = new Set(listOpenEvents(snapshotWithGate('3 plan approval')).map(event => event.key));

  const newEvents = findNewEvents(listOpenEvents(snapshotWithGate('4 merge approval')), [], { has: key => storedKeys.has(key) });

  assert.equal(newEvents.length, 1);
  assert.equal(newEvents[0].text, '4 merge approval');
});

test('listOpenEvents_HostedChatLastLineWaiting_ReturnsGateEvent', () => {
  const snapshot: OpenSnapshot = {
    gates: [],
    chatRows: [{ sessionId: 'sample-chat-session', pid: 1001, cwd: 'C:/sample/repo', state: 'live', lastLine: 'waiting', waitingText: 'WAITING: which option', runningAgents: [] }],
    requests: [],
  };

  const events = listOpenEvents(snapshot);

  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'gate');
  assert.equal(events[0].sessionId, 'sample-chat-session');
  assert.equal(events[0].text, 'WAITING: which option');
});

test('listOpenEvents_PanelRequestPending_ReturnsRequestEvent', () => {
  const events = listOpenEvents({ gates: [], chatRows: [], requests: [requestInput('other', 'pending')] });

  assert.equal(events.length, 1);
  assert.equal(events[0].key, 'request:sample-request');
  assert.equal(events[0].text, 'sample-label wants other: sample thing');
});

test('listOpenEvents_ReadFileRequestPending_ReturnsNothing', () => {
  const events = listOpenEvents({ gates: [], chatRows: [], requests: [requestInput('read-file', 'pending')] });

  assert.equal(events.length, 0);
});

test('listOpenEvents_ReadFileRequestEscalated_ReturnsRequestEvent', () => {
  const events = listOpenEvents({ gates: [], chatRows: [], requests: [requestInput('read-file', 'escalated')] });

  assert.equal(events.length, 1);
});

test('findNewEvents_SessionLost_ReturnsItOnce', () => {
  const storedKeys = new Set<string>();
  const sessionLost = [{ story: 'sample-story', sessionId: 'sample-session' }];

  const firstPass = findNewEvents([], sessionLost, { has: key => storedKeys.has(key) });
  storedKeys.add(firstPass[0].key);
  const secondPass = findNewEvents([], sessionLost, { has: key => storedKeys.has(key) });

  assert.equal(firstPass.length, 1);
  assert.equal(firstPass[0].kind, 'session_lost');
  assert.equal(secondPass.length, 0);
});

const sampleGate: OpenEvent = { key: 'gate:sample-story:run:abc', kind: 'gate', story: 'sample-story', sessionId: 'sample-session', text: 'plan approval' };

async function flushSends(): Promise<void> {
  for (let turn = 0; turn < 5; turn++) {
    await new Promise(resolve => setImmediate(resolve));
  }
}

async function buildPassFixture(options: { isFresh: boolean; outcome: 'sent' | 'failed' }) {
  const dataFolder = mkdtempSync(join(tmpdir(), 'aihub-notifier-pass-'));
  const store = createNotificationStore({ dataFolder, port: 2 });
  if (!options.isFresh) {
    await store.save();
  }

  const fixture = { dataFolder, store, pushes: [] as string[], slackCalls: 0, overrides: {} as NonNullable<Parameters<typeof runPass>[2]> };
  const hooks: PushChannelHooks = {
    readChannel: () => ({ channel: 'push', subscriptions: 1, reason: 'phone_subscribed' }),
    planPush,
    sendPush: async payload => {
      fixture.pushes.push(payload.id);
      return [{ deviceId: 'sample-device', endpointHost: 'fcm.googleapis.com', outcome: options.outcome }];
    },
    readPresence: () => ({ isDeskPresent: false, anyClientLastSeenAt: undefined }),
  };
  setPushChannel(hooks);
  fixture.overrides = {
    store,
    collect: async () => ({ openEvents: [sampleGate], sessionLostEvents: [], storyById: new Map() }),
    sendSlack: async () => {
      fixture.slackCalls++;
      return { isSuccess: true, reasons: [] };
    },
  };
  return fixture;
}

function endPassFixture(fixture: { dataFolder: string }): void {
  setPushChannel(undefined);
  rmSync(fixture.dataFolder, { recursive: true, force: true });
}

test('runPass_PushChannel_SlackSenderNotCalled', async () => {
  const fixture = await buildPassFixture({ isFresh: false, outcome: 'sent' });
  const commsStore = {} as AgentCommsStore;
  try {
    await Promise.all([runPass(commsStore, [], fixture.overrides), runPass(commsStore, [], fixture.overrides)]);
    await flushSends();

    assert.deepEqual(fixture.pushes, [sampleGate.key]);
    assert.equal(fixture.slackCalls, 0);
  } finally {
    endPassFixture(fixture);
  }
});

test('runPass_FreshStore_BaselineNoPush', async () => {
  const fixture = await buildPassFixture({ isFresh: true, outcome: 'sent' });
  try {
    await runPass({} as AgentCommsStore, [], fixture.overrides);
    await flushSends();

    assert.equal(fixture.pushes.length, 0);
    assert.equal(fixture.slackCalls, 0);
    assert.equal(fixture.store.get(sampleGate.key)?.isBaseline, true);
  } finally {
    endPassFixture(fixture);
  }
});

test('runPass_PushFailureNon410_LogsPushFailedNotRetried', async () => {
  const logFolder = await useTempLogFolder('aihub-notifier-log-');
  const fixture = await buildPassFixture({ isFresh: false, outcome: 'failed' });
  try {
    await runPass({} as AgentCommsStore, [], fixture.overrides);
    await flushSends();
    await runPass({} as AgentCommsStore, [], fixture.overrides);
    await flushSends();

    assert.equal(fixture.pushes.length, 1);
    const logText = readdirSync(logFolder.path).map(fileName => readFileSync(join(logFolder.path, fileName), 'utf8')).join('\n');
    assert.match(logText, /push_failed/);
    assert.match(logText, /not retried; the need stays on the Needs list/);
  } finally {
    endPassFixture(fixture);
    await logFolder.restore();
  }
});
