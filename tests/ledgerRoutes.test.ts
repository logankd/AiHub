import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import express from 'express';
import type { AiHubConfig } from '../src/server/config.ts';
import { registerLedgerRoutes } from '../src/server/ledgerRoutes.ts';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';

let tempLogFolder: TempLogFolder;
let ledgerFolder: string;
let server: Server;
let baseUrl: string;
let currentConfig: AiHubConfig;

before(async () => {
  tempLogFolder = await useTempLogFolder('aihub-ledger-routes-test-');
  ledgerFolder = await mkdtemp(join(tmpdir(), 'aihub-ledger-routes-'));
  await writeFile(join(ledgerFolder, 'outstanding_features.md'), ['# Outstanding', '## Section', '| A1 | First sample | tag | S | src |', '| A2 | Second sample | tag | S | src |'].join('\n'));
  await writeFile(join(ledgerFolder, 'features.md'), ['# Done', '## Shipped 2026-12-01', '| D1 | Done sample | tag | S | src |'].join('\n'));
  const app = express();
  registerLedgerRoutes(app, { readConfig: async () => currentConfig });
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise(resolve => server.close(resolve));
  await rm(ledgerFolder, { recursive: true, force: true });
  await tempLogFolder.restore();
});

test('getLedger_SyntheticFolder_Returns200WithCounts', async () => {
  currentConfig = { storyRoots: [ledgerFolder], prices: {} };

  const response = await fetch(`${baseUrl}/api/ledger`);

  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.items.filter((item: { list: string }) => item.list === 'outstanding').length, 2);
  assert.equal(body.items.filter((item: { list: string }) => item.list === 'done').length, 1);
  assert.equal(body.folder, ledgerFolder);
});

test('getLedger_NoFolder_Returns200WithBothAbsent', async () => {
  currentConfig = { storyRoots: [], prices: {} };

  const response = await fetch(`${baseUrl}/api/ledger`);

  const body = await response.json();
  assert.equal(response.status, 200);
  assert.deepEqual(
    body.files.map((file: { isPresent: boolean; path: string }) => [file.isPresent, file.path]),
    [[false, ''], [false, '']],
  );
});
