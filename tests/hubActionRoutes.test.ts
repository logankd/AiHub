import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import express from 'express';
import { defaultHubSettings } from '../src/server/config.ts';
import { registerHubActionRoutes } from '../src/server/hubActionRoutes.ts';
import type { SeededLaunchRequest, StoryLaunchRequest } from '../src/server/hubLaunch.ts';
import { openHubStore } from '../src/server/hubStore.ts';
import type { HubStore } from '../src/server/hubStore.ts';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';

let tempLogFolder: TempLogFolder;
let store: HubStore;
let server: Server;
let baseUrl: string;
const seededLaunches: SeededLaunchRequest[] = [];
const storyLaunches: StoryLaunchRequest[] = [];
let storyRoot: string;

before(async () => {
  tempLogFolder = await useTempLogFolder('aihub-hub-action-routes-test-');
  store = openHubStore(join(tempLogFolder.path, 'actions.sqlite'), { isPidAlive: () => true });
  store.upsertItems([
    { source: 'slack:sample', externalId: 'C0SAMPLE01:1700000000.000100', threadId: 'C0SAMPLE01:1700000000.000100', title: 'Sample thread', sender: 'Sample Sender', time: '2023-11-14T22:13:20.000Z', text: 'sample root message', url: 'https://example.test/permalink', kind: 'ask', fetchedAt: '2023-11-14T22:20:00.000Z', details: { channelId: 'C0SAMPLE01', channelLabel: '#sample-channel', participantNames: ['Sample Sender'] } },
    { source: 'slack:sample', externalId: 'C0SAMPLE01:1700000100.000100', threadId: 'C0SAMPLE01:1700000000.000100', title: 'Sample reply', sender: 'Sample Other', time: '2023-11-14T22:15:00.000Z', text: 'sample thread reply', kind: 'fyi', fetchedAt: '2023-11-14T22:20:00.000Z', details: { channelId: 'C0SAMPLE01', channelLabel: '#sample-channel', participantNames: ['Sample Other'] } },
    { source: 'calendar', externalId: 'sample-event-future', title: 'Sample future meeting', time: '2026-12-15T10:00:00.000Z', endAt: '2026-12-15T11:00:00.000Z', text: 'sample agenda', kind: 'event', fetchedAt: '2026-12-14T08:00:00.000Z', details: { attendees: [], notesDocIds: [] } },
  ]);
  storyRoot = join(tempLogFolder.path, 'story-root');
  mkdirSync(storyRoot);
  const app = express();
  app.use(express.json());
  registerHubActionRoutes(app, {
    storeHolder: { store },
    chatsFolder: join(tempLogFolder.path, 'hub-chats'),
    launchers: {
      launchSeededChat: async request => {
        seededLaunches.push(request);
        return 4242;
      },
      launchStoryChat: async request => {
        storyLaunches.push(request);
        return 4343;
      },
    },
    readStoryRoot: async () => storyRoot,
    readSettings: async () => defaultHubSettings,
    now: () => new Date('2026-12-14T12:00:00.000Z'),
  });
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server.close();
  store.close();
  await tempLogFolder.restore();
});

function postJson(path: string, body: unknown): Promise<Response> {
  return fetch(`${baseUrl}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

test('postDraft_SlackThread_LaunchesWithPinnedTarget', async () => {
  const response = await postJson('/api/hub/drafts', { source: 'slack:sample', externalId: 'C0SAMPLE01:1700000000.000100' });
  const body = (await response.json()) as { pid: number; runId: string };

  assert.equal(response.status, 200);
  assert.equal(body.pid, 4242);
  const plan = JSON.parse(readFileSync(join(dirname(seededLaunches[0].args[1]), 'plan.json'), 'utf8'));
  assert.deepEqual(plan.slackTarget, { channel_id: 'C0SAMPLE01', thread_ts: '1700000000.000100' });
  assert.ok(seededLaunches[0].args[2].includes('sample thread reply'));
});

test('postDraft_UnknownItem_Returns404', async () => {
  const response = await postJson('/api/hub/drafts', { source: 'slack:sample', externalId: 'C0SAMPLE01:0.1' });

  assert.equal(response.status, 404);
});

test('postPrep_UpcomingEvent_LaunchesReadOnlyPlan', async () => {
  const response = await postJson('/api/hub/meetings/sample-event-future/prep', {});

  assert.equal(response.status, 200);
  const plan = JSON.parse(readFileSync(join(dirname(seededLaunches[seededLaunches.length - 1].args[1]), 'plan.json'), 'utf8'));
  assert.deepEqual(plan, { kind: 'prep', draftTool: null });
});

test('postStory_SlackItem_WritesIssueWithTitleAndLinks', async () => {
  const response = await postJson('/api/hub/stories', { source: 'slack:sample', externalId: 'C0SAMPLE01:1700000000.000100', storyId: 'sample-story' });
  const body = (await response.json()) as { storyId: string; issuePath: string };

  assert.equal(response.status, 201);
  assert.equal(body.storyId, 'sample-story');
  const issueText = readFileSync(body.issuePath, 'utf8');
  assert.ok(issueText.startsWith('# sample-story: Sample thread'));
  assert.ok(issueText.includes('Sample Other: sample thread reply'));
  assert.ok(issueText.includes('no confirmed links'));
});

test('postStory_SlackThread_ListsOldestMessageFirst', async () => {
  const response = await postJson('/api/hub/stories', { source: 'slack:sample', externalId: 'C0SAMPLE01:1700000000.000100', storyId: 'ordered-story' });
  const body = (await response.json()) as { storyId: string; issuePath: string };

  assert.equal(response.status, 201);
  const issueText = readFileSync(body.issuePath, 'utf8');
  assert.ok(issueText.includes('sample root message'));
  assert.ok(issueText.indexOf('sample root message') < issueText.indexOf('sample thread reply'));
});

test('postStory_ExistingFolder_Returns409', async () => {
  mkdirSync(join(storyRoot, 'existing-story'));

  const response = await postJson('/api/hub/stories', { source: 'slack:sample', externalId: 'C0SAMPLE01:1700000000.000100', storyId: 'existing-story' });

  assert.equal(response.status, 409);
});

test('postStory_InvalidId_Returns400', async () => {
  const response = await postJson('/api/hub/stories', { source: 'slack:sample', externalId: 'C0SAMPLE01:1700000000.000100', storyId: '../Bad Id' });

  assert.equal(response.status, 400);
  assert.equal(existsSync(join(storyRoot, '..', 'Bad Id')), false);
});

test('postStoryLaunch_IssueOnlyFolder_WritesStateAndLaunchesTracked', async () => {
  mkdirSync(join(storyRoot, 'launch-story'));
  writeFileSync(join(storyRoot, 'launch-story', 'issue.md'), '# launch-story: sample\n');

  const response = await postJson('/api/hub/stories/launch-story/launch', {});
  const body = (await response.json()) as { pid: number; sessionId: string };

  assert.equal(response.status, 200);
  assert.equal(body.pid, 4343);
  const stateText = readFileSync(join(storyRoot, 'launch-story', 'state.md'), 'utf8');
  assert.ok(stateText.includes('Session: ' + body.sessionId));
  const launch = storyLaunches[storyLaunches.length - 1];
  assert.equal(launch.story, 'launch-story');
  assert.equal(launch.args[launch.args.indexOf('--session-id') + 1], body.sessionId);
});
