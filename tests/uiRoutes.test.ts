import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import express from 'express';
import { notesSource, openHubStore } from '../src/server/hubStore.ts';
import { createNeedsStore } from '../src/server/needsStore.ts';
import { registerUiRoutes } from '../src/server/uiRoutes.ts';
import type { UnreadCounts } from '../src/server/unreadCounts.ts';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';

let tempLogFolder: TempLogFolder;
let appCount = 0;
const openServers: Server[] = [];

before(async () => {
  tempLogFolder = await useTempLogFolder('aihub-ui-routes-test-');
});

after(async () => {
  for (const server of openServers) {
    server.close();
  }

  await tempLogFolder.restore();
});

async function startApp() {
  appCount += 1;
  const folder = join(tempLogFolder.path, `app-${appCount}`);
  const hubStore = openHubStore(join(folder, 'hub.sqlite'), { isPidAlive: () => true });
  const needsStore = createNeedsStore({ dataFolder: folder, port: appCount });
  const state = { now: new Date('2026-12-21T08:00:00.000Z'), ledgerKeys: ['done:A1', 'outstanding:B2'] };
  const app = express();
  app.use(express.json());
  registerUiRoutes(app, {
    needsStore,
    readOpenGateCount: async () => 0,
    listStories: async () => [],
    readSessions: async () => ({ sessions: [], runs: [] }),
    readLedger: async () => ({ items: state.ledgerKeys.map(key => ({ key })), files: [{ isPresent: true }, { isPresent: true }] }),
    readHubSources: async () => ({ hub: hubStore, inboxSource: 'gmail:d2d', slackSource: undefined }),
    now: () => state.now,
  });
  const server = app.listen(0, '127.0.0.1');
  openServers.push(server);
  await new Promise(resolve => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  async function readCounts(): Promise<UnreadCounts> {
    return ((await (await fetch(`${baseUrl}/api/ui/counts`)).json()) as { unread: UnreadCounts }).unread;
  }

  function postSeen(section: string): Promise<Response> {
    return fetch(`${baseUrl}/api/ui/seen`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ section }) });
  }

  return { hubStore, needsStore, state, readCounts, postSeen };
}

test('postSeen_Meetings_CountDropsToZero', async () => {
  const { hubStore, state, readCounts, postSeen } = await startApp();
  await readCounts();
  hubStore.upsertItems([{ source: notesSource, externalId: 'note-1', title: 'Sample note', kind: 'notes', fetchedAt: '2026-12-21T09:00:00.000Z' }]);
  const beforeCounts = await readCounts();
  state.now = new Date('2026-12-21T10:00:00.000Z');

  const response = await postSeen('meetings');
  const answer = await response.json() as { unread: UnreadCounts };

  assert.equal(beforeCounts.meetings, 1);
  assert.equal(response.status, 200);
  assert.equal(answer.unread.meetings, 0);
  hubStore.close();
});

test('postSeen_Ledger_CountDropsToZero', async () => {
  const { hubStore, state, readCounts, postSeen } = await startApp();
  await readCounts();
  state.ledgerKeys.push('outstanding:C3');
  const beforeCounts = await readCounts();

  const response = await postSeen('ledger');
  const answer = await response.json() as { unread: UnreadCounts };

  assert.equal(beforeCounts.ledger, 1);
  assert.equal(answer.unread.ledger, 0);
  hubStore.close();
});

test('postSeen_UnknownSection_Answers400AndStoresNothing', async () => {
  const { hubStore, needsStore, readCounts, postSeen } = await startApp();
  const beforeCounts = await readCounts();

  const response = await postSeen('spend');
  const afterCounts = await readCounts();

  assert.equal(response.status, 400);
  assert.equal(needsStore.readSectionSeenAt('spend'), undefined);
  assert.deepEqual(afterCounts, beforeCounts);
  hubStore.close();
});

test('getCounts_FirstRead_StoresBaselineAndAnswersZero', async () => {
  const { hubStore, needsStore, readCounts } = await startApp();
  hubStore.upsertItems([{ source: notesSource, externalId: 'note-old', title: 'Old note', kind: 'notes', fetchedAt: '2026-12-21T07:00:00.000Z' }]);
  hubStore.insertManualTask({ text: 'Old task', due: null, now: new Date('2026-12-21T07:00:00.000Z') });

  const counts = await readCounts();

  assert.deepEqual(counts, { today: 0, meetings: 0, agents: 0, stories: 0, inbox: 0, slack: 0, tasks: 0, ledger: 0 });
  assert.equal(needsStore.readSectionSeenAt('meetings'), '2026-12-21T08:00:00.000Z');
  assert.deepEqual(needsStore.readSeenIds('ledger'), ['done:A1', 'outstanding:B2']);
  hubStore.close();
});

async function startAppWithSources(ledgerFiles: { isPresent: boolean; isReadFailed: boolean }[]) {
  appCount += 1;
  const folder = join(tempLogFolder.path, `app-${appCount}`);
  const needsStore = createNeedsStore({ dataFolder: folder, port: appCount });
  const state = { finishedAgentIds: [] as string[] };
  const app = express();
  app.use(express.json());
  registerUiRoutes(app, {
    needsStore,
    readOpenGateCount: async () => 0,
    listStories: async () => [],
    readSessions: async () => ({ sessions: [{ agents: state.finishedAgentIds.map(agentId => ({ agentId, isFinished: true })) }], runs: [] }),
    readLedger: async () => ({ items: [{ key: 'done:A1' }], files: ledgerFiles }),
    readHubSources: async () => ({ hub: undefined, inboxSource: undefined, slackSource: undefined }),
    now: () => new Date('2026-12-21T08:00:00.000Z'),
  });
  const server = app.listen(0, '127.0.0.1');
  openServers.push(server);
  await new Promise(resolve => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  async function readCounts(): Promise<UnreadCounts> {
    return ((await (await fetch(`${baseUrl}/api/ui/counts`)).json()) as { unread: UnreadCounts }).unread;
  }

  return { needsStore, state, readCounts };
}

test('getCounts_NoFinishedAgentsThenOneFinishes_AgentsIsOne', async () => {
  const { needsStore, state, readCounts } = await startAppWithSources([{ isPresent: true, isReadFailed: false }]);
  await readCounts();
  state.finishedAgentIds = ['agent-1'];

  const counts = await readCounts();

  assert.deepEqual(needsStore.readSeenIds('agents'), []);
  assert.equal(counts.agents, 1);
});

test('getCounts_LedgerFileMissing_StoresLedgerBaseline', async () => {
  const { needsStore, readCounts } = await startAppWithSources([{ isPresent: true, isReadFailed: false }, { isPresent: false, isReadFailed: false }]);

  await readCounts();

  assert.deepEqual(needsStore.readSeenIds('ledger'), ['done:A1']);
});

test('getCounts_LedgerReadFailed_StoresNoBaseline', async () => {
  const { needsStore, readCounts } = await startAppWithSources([{ isPresent: false, isReadFailed: true }]);

  await readCounts();

  assert.equal(needsStore.readSeenIds('ledger'), undefined);
});
