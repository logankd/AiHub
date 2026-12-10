import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findNewEvents, listOpenEvents } from '../src/server/notifier.ts';
import type { OpenSnapshot, RequestInput } from '../src/server/notifier.ts';
import type { RequestKind, RequestStatus } from '../src/server/agentComms.ts';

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
