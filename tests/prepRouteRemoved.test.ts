import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import express from 'express';
import { registerHubActionRoutes } from '../src/server/hubActionRoutes.ts';
import { openHubStore } from '../src/server/hubStore.ts';
import type { HubStore } from '../src/server/hubStore.ts';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';

let tempLogFolder: TempLogFolder;
let store: HubStore;
let server: Server;
let baseUrl: string;

before(async () => {
  tempLogFolder = await useTempLogFolder('aihub-prep-removed-test-');
  store = openHubStore(join(tempLogFolder.path, 'prep.sqlite'), { isPidAlive: () => true });
  const app = express();
  app.use(express.json());
  registerHubActionRoutes(app, {
    storeHolder: { store },
    chatsFolder: join(tempLogFolder.path, 'hub-chats'),
    launchers: { launchSeededChat: async () => 1, launchStoryChat: async () => 2 },
    readStoryRoot: async () => tempLogFolder.path,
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

test('postPrep_OldPrepRoute_Returns404', async () => {
  const response = await fetch(`${baseUrl}/api/hub/meetings/sample-event/prep`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });

  assert.equal(response.status, 404);
});
