import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, afterEach, before, test } from 'node:test';
import express from 'express';
import { isClientPresent, readClientLastSeenAt, registerEventRoutes, startLiveEvents } from '../src/server/events.ts';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';

const waitLimitMilliseconds = 2000;
const defaultStartedAt = '2026-12-21T00:00:00.000Z';
const jsonContentType = 'application/json';

let tempLogFolder: TempLogFolder;
let server: Server;
let baseUrl: string;
let live: { stop(): void } | undefined;
const openStreams: AbortController[] = [];

before(async () => {
  tempLogFolder = await useTempLogFolder('aihub-live-events-test-');
  const app = express();
  app.use(express.json());
  registerEventRoutes(app);
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(() => {
  for (const controller of openStreams.splice(0)) {
    controller.abort();
  }

  live?.stop();
  live = undefined;
});

after(async () => {
  server.close();
  await tempLogFolder.restore();
});

function startFast(readTopics: Record<string, () => Promise<unknown>>, maximumDesktopClients = 3): void {
  live = startLiveEvents({ readTopics, startedAt: defaultStartedAt, tickMilliseconds: 20, hiddenTickMilliseconds: 20, heartbeatMilliseconds: 50, maximumDesktopClients });
}

function postPresence(clientId: string, isVisible: boolean, hasFocus: boolean): Promise<Response> {
  return fetch(`${baseUrl}/api/events/presence`, {
    method: 'POST',
    headers: { 'content-type': jsonContentType },
    body: JSON.stringify({ clientId, isVisible, hasFocus, kind: 'desktop' }),
  });
}

async function openStream(clientId: string, visible = '1'): Promise<{ text: () => string; status: number }> {
  const controller = new AbortController();
  openStreams.push(controller);
  const response = await fetch(`${baseUrl}/api/events?client=${clientId}&visible=${visible}&kind=desktop`, { signal: controller.signal });
  let received = '';
  if (response.body !== null) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    void (async () => {
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) {
            return;
          }

          received += decoder.decode(chunk.value);
        }
      } catch {
        return;
      }
    })();
  }

  return { text: () => received, status: response.status };
}

async function waitFor(condition: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + waitLimitMilliseconds;
  while (!(await condition())) {
    if (Date.now() > deadline) {
      assert.fail('The condition did not hold within the wait limit.');
    }

    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test('getEvents_NewClient_SendsSnapshotWithAllTopics', async () => {
  startFast({ stories: async () => [{ id: 'one' }], counts: async () => ({ openGates: 1, newAsks: [] }) });

  const stream = await openStream('client-snapshot-1');
  await waitFor(() => stream.text().includes('event: snapshot'));

  assert.equal(stream.status, 200);
  assert.match(stream.text(), /retry: 3000/);
  assert.match(stream.text(), /"startedAt":"2026-12-21T00:00:00.000Z"/);
  assert.match(stream.text(), /"stories":\[\{"id":"one"\}\]/);
  assert.match(stream.text(), /"counts":\{"openGates":1,"newAsks":\[\]\}/);
});

test('getEvents_TopicChanges_SendsOnlyChangedTopic', async () => {
  let storyName = 'first';
  startFast({ stories: async () => [{ id: storyName }], counts: async () => ({ openGates: 0 }) });

  const stream = await openStream('client-delta-001');
  await waitFor(() => stream.text().includes('event: snapshot'));
  storyName = 'second';
  await waitFor(() => stream.text().includes('event: stories'));
  const afterSnapshot = stream.text().slice(stream.text().indexOf('event: snapshot') + 1);

  assert.match(afterSnapshot, /event: stories\ndata: \[\{"id":"second"\}\]/);
  assert.doesNotMatch(afterSnapshot, /event: counts/);
});

test('getEvents_Idle_SendsHeartbeat', async () => {
  startFast({ stories: async () => [] });

  const stream = await openStream('client-beat-0001');
  await waitFor(() => stream.text().includes(': hb'));

  assert.match(stream.text(), /: hb\n\n/);
});

test('getEvents_OverMaximumClients_Returns429', async () => {
  startFast({ stories: async () => [] }, 1);

  await openStream('client-first-001');
  const refused = await fetch(`${baseUrl}/api/events?client=client-second-01&visible=1&kind=desktop`);

  assert.equal(refused.status, 429);
});

test('getEvents_PhoneStreamsOverPhoneLimit_Returns429WhileDeskStillAccepted', async () => {
  live = startLiveEvents({ readTopics: { stories: async () => [] }, startedAt: defaultStartedAt, tickMilliseconds: 20, hiddenTickMilliseconds: 20, heartbeatMilliseconds: 50, maximumDesktopClients: 1, maximumPhoneClients: 1 });

  const phoneController = new AbortController();
  openStreams.push(phoneController);
  await fetch(`${baseUrl}/api/events?client=phone-first-001&visible=1&kind=phone`, { signal: phoneController.signal });
  const secondPhone = await fetch(`${baseUrl}/api/events?client=phone-second-01&visible=1&kind=phone`);
  const deskController = new AbortController();
  openStreams.push(deskController);
  const desk = await fetch(`${baseUrl}/api/events?client=desk-first-0001&visible=1&kind=desktop`, { signal: deskController.signal });

  assert.equal(secondPhone.status, 429);
  assert.equal(desk.status, 200);
});

test('getEvents_ChatsRowsWithPidAndSessionId_KeepsBothFields', async () => {
  startFast({ chats: async () => ({ chats: [{ pid: 4242, sessionId: 'session-abc', state: 'live' }] }) });

  const stream = await openStream('client-chats-001');
  await waitFor(() => stream.text().includes('event: snapshot'));

  assert.match(stream.text(), /"pid":4242/);
  assert.match(stream.text(), /"sessionId":"session-abc"/);
});

test('postPresence_LaterPostWithOtherKind_KeepsEntryKind', async () => {
  startFast({ stories: async () => [] });

  const post = (kind: string): Promise<Response> => fetch(`${baseUrl}/api/events/presence`, {
    method: 'POST',
    headers: { 'content-type': jsonContentType },
    body: JSON.stringify({ clientId: 'client-kind-0001', isVisible: true, hasFocus: false, kind }),
  });
  await post('phone');
  await post('desktop');
  const presence = (await (await fetch(`${baseUrl}/api/events/presence`)).json()) as { clients: { clientId: string; kind: string }[] };

  assert.equal(presence.clients.find(client => client.clientId === 'client-kind-0001')?.kind, 'phone');
});

test('postPresence_FocusedClient_IsClientPresentTrue', async () => {
  startFast({ stories: async () => [] });

  const response = await fetch(`${baseUrl}/api/events/presence`, {
    method: 'POST',
    headers: { 'content-type': jsonContentType },
    body: JSON.stringify({ clientId: 'client-focus-001', isVisible: true, hasFocus: true, kind: 'desktop' }),
  });
  const presence = (await (await fetch(`${baseUrl}/api/events/presence`)).json()) as { isPresent: boolean; clients: { clientId: string; hasFocus: boolean }[] };

  assert.equal(response.status, 200);
  assert.equal(isClientPresent(60000), true);
  assert.notEqual(readClientLastSeenAt(), undefined);
  assert.equal(presence.isPresent, true);
  assert.equal(presence.clients[0].clientId, 'client-focus-001');
});

test('postPresence_HiddenStreamBecomesVisible_SendsChangedTopicAtOnce', async () => {
  let storyName = 'first';
  live = startLiveEvents({ readTopics: { stories: async () => [{ id: storyName }] }, startedAt: defaultStartedAt, tickMilliseconds: 20, hiddenTickMilliseconds: 10000, heartbeatMilliseconds: 50 });

  const stream = await openStream('client-hidden-001', '0');
  await waitFor(() => stream.text().includes('event: snapshot'));
  storyName = 'second';
  await postPresence('client-hidden-001', true, false);
  await waitFor(() => stream.text().includes('event: stories'));

  assert.match(stream.text(), /event: stories\ndata: \[\{"id":"second"\}\]/);
});

test('getEvents_SlowClient_StreamIsDestroyedAndRemoved', async () => {
  let storyName = 'first';
  live = startLiveEvents({ readTopics: { stories: async () => [{ id: storyName }] }, startedAt: defaultStartedAt, tickMilliseconds: 20, hiddenTickMilliseconds: 20, heartbeatMilliseconds: 50, slowClientBytes: -1 });

  const stream = await openStream('client-slow-0001');
  await waitFor(() => stream.text().includes('event: snapshot'));
  storyName = 'second';
  await waitFor(async () => {
    const presence = (await (await fetch(`${baseUrl}/api/events/presence`)).json()) as { clients: { isConnected: boolean }[] };
    return presence.clients.every(client => !client.isConnected);
  });

  assert.doesNotMatch(stream.text(), /event: stories/);
});

test('postPresence_FocusedThenBlurred_LastFocusedAtMovesToBlur', async () => {
  startFast({ stories: async () => [] });

  await postPresence('client-blur-00001', true, true);
  await new Promise(resolve => setTimeout(resolve, 50));
  const blurredAt = Date.now();
  await postPresence('client-blur-00001', true, false);
  const presence = (await (await fetch(`${baseUrl}/api/events/presence`)).json()) as { clients: { lastFocusedAt: string | null }[] };

  assert.ok(Date.parse(presence.clients[0].lastFocusedAt as string) >= blurredAt);
});

test('getEvents_ReaderThrows_OtherTopicsStillSent', async () => {
  startFast({
    stories: async () => {
      throw new Error('stories reader failed');
    },
    counts: async () => ({ openGates: 2 }),
  });

  const stream = await openStream('client-throw-001');
  await waitFor(() => stream.text().includes('event: snapshot'));

  assert.match(stream.text(), /"counts":\{"openGates":2\}/);
  assert.doesNotMatch(stream.text(), /"stories"/);
});
