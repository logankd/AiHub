import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import express from 'express';
import { loadBuiltFiles, readWebMode, registerWebClient } from '../src/server/webClient.ts';
import type { WebClient, WebMode } from '../src/server/webClient.ts';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';

const indexHtml = '<!doctype html><title>Fake</title><script type="module" src="/assets/app-abc123.js"></script><link rel="stylesheet" href="/assets/app-abc123.css">';
let tempLogFolder: TempLogFolder;
let workFolder: string;
let distFolder: string;

before(async () => {
  tempLogFolder = await useTempLogFolder('aihub-web-client-test-');
  workFolder = mkdtempSync(join(tmpdir(), 'aihub-web-client-dist-'));
  distFolder = join(workFolder, 'dist');
  writeFakeDist(distFolder);
});

after(async () => {
  rmSync(workFolder, { recursive: true, force: true });
  await tempLogFolder.restore();
});

function writeFakeDist(folder: string): void {
  mkdirSync(join(folder, 'assets'), { recursive: true });
  mkdirSync(join(folder, 'icons'), { recursive: true });
  writeFileSync(join(folder, 'index.html'), indexHtml);
  writeFileSync(join(folder, 'assets', 'app-abc123.js'), 'console.log("fake");');
  writeFileSync(join(folder, 'assets', 'app-abc123.css'), 'body { margin: 0; }');
  writeFileSync(join(folder, 'manifest.webmanifest'), '{"name":"Fake"}');
  writeFileSync(join(folder, 'icons', 'fake-192.png'), Buffer.from([137, 80, 78, 71]));
}

interface RunningClient {
  baseUrl: string;
  webClient: WebClient;
  httpServer: Server;
}

async function startClient(mode: WebMode, folder: string, cacheDir?: string): Promise<RunningClient> {
  const app = express();
  const httpServer = createServer(app);
  const webClient = await registerWebClient(app, { mode, webRoot: join(workFolder, 'web'), distFolder: folder, port: 0, httpServer, repoFolder: workFolder, cacheDir });
  await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  return { baseUrl: `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`, webClient, httpServer };
}

async function stopClient(running: RunningClient): Promise<void> {
  await running.webClient.close();
  running.httpServer.closeAllConnections();
  await new Promise(resolve => running.httpServer.close(resolve));
}

test('readWebMode_Unset_ReturnsDist', () => {
  assert.equal(readWebMode(undefined), 'dist');
});

test('loadBuiltFiles_FolderWithIndexAndAssets_MapsEveryFile', () => {
  const files = loadBuiltFiles(distFolder);

  assert.ok(files !== undefined);
  assert.deepEqual([...files.keys()].toSorted(), ['/assets/app-abc123.css', '/assets/app-abc123.js', '/icons/fake-192.png', '/index.html', '/manifest.webmanifest']);
  assert.match(files.get('/assets/app-abc123.js')?.contentType ?? '', /^text\/javascript/);
});

test('loadBuiltFiles_NoIndexHtml_ReturnsUndefined', () => {
  const emptyFolder = join(workFolder, 'empty');
  mkdirSync(emptyFolder);

  assert.equal(loadBuiltFiles(emptyFolder), undefined);
});

test('registerWebClient_DistModeIndex_ServesHtmlWithNoCache', async () => {
  const running = await startClient('dist', distFolder);
  try {
    const indexResponse = await fetch(`${running.baseUrl}/`);

    assert.equal(indexResponse.status, 200);
    assert.match(indexResponse.headers.get('content-type') ?? '', /^text\/html/);
    assert.equal(indexResponse.headers.get('cache-control'), 'no-cache');
    assert.equal(await indexResponse.text(), indexHtml);
  } finally {
    await stopClient(running);
  }
});

test('registerWebClient_DistModeAsset_ServesScriptAsImmutable', async () => {
  const running = await startClient('dist', distFolder);
  try {
    const scriptResponse = await fetch(`${running.baseUrl}/assets/app-abc123.js`);

    assert.match(scriptResponse.headers.get('content-type') ?? '', /^text\/javascript/);
    assert.match(scriptResponse.headers.get('cache-control') ?? '', /immutable/);
  } finally {
    await stopClient(running);
  }
});

test('registerWebClient_DistModeUnknownPath_ReturnsIndexHtml', async () => {
  const running = await startClient('dist', distFolder);
  try {
    const response = await fetch(`${running.baseUrl}/some/route`);

    assert.equal(response.status, 200);
    assert.equal(await response.text(), indexHtml);
  } finally {
    await stopClient(running);
  }
});

test('registerWebClient_DistModeUnknownApiPath_ReturnsJson404', async () => {
  const running = await startClient('dist', distFolder);
  try {
    const response = await fetch(`${running.baseUrl}/api/nothing-here`);

    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { error: 'No such API route' });
  } finally {
    await stopClient(running);
  }
});

test('registerWebClient_DistModeManifest_Returns200', async () => {
  const running = await startClient('dist', distFolder);
  try {
    const manifestResponse = await fetch(`${running.baseUrl}/manifest.webmanifest`);

    assert.equal(manifestResponse.status, 200);
    assert.match(manifestResponse.headers.get('content-type') ?? '', /^application\/manifest\+json/);
  } finally {
    await stopClient(running);
  }
});

test('registerWebClient_DistModeIcon_Returns200', async () => {
  const running = await startClient('dist', distFolder);
  try {
    const iconResponse = await fetch(`${running.baseUrl}/icons/fake-192.png`);

    assert.equal(iconResponse.status, 200);
    assert.equal(iconResponse.headers.get('content-type'), 'image/png');
  } finally {
    await stopClient(running);
  }
});

test('registerWebClient_DistFileRewrittenAfterStart_ServesTheStartCopy', async () => {
  const rewrittenFolder = join(workFolder, 'rewritten');
  writeFakeDist(rewrittenFolder);
  const running = await startClient('dist', rewrittenFolder);
  try {
    writeFileSync(join(rewrittenFolder, 'assets', 'app-abc123.js'), 'console.log("rewritten");');

    const response = await fetch(`${running.baseUrl}/assets/app-abc123.js`);

    assert.equal(await response.text(), 'console.log("fake");');
  } finally {
    await stopClient(running);
  }
});

test('registerWebClient_DistFolderMissing_Returns503WithBuildHint', async () => {
  const running = await startClient('dist', join(workFolder, 'not-built'));
  try {
    const response = await fetch(`${running.baseUrl}/`);

    assert.equal(response.status, 503);
    assert.match(await response.text(), /npm run build/);
  } finally {
    await stopClient(running);
  }
});

test('registerWebClient_DevMode_ServesIndexThroughVite', async () => {
  const webFolder = join(workFolder, 'web');
  mkdirSync(webFolder, { recursive: true });
  writeFileSync(join(webFolder, 'index.html'), '<!doctype html><title>Dev Fake</title><p>dev page</p>');
  const running = await startClient('dev', distFolder, join(workFolder, 'vite-cache'));
  try {
    const response = await fetch(`${running.baseUrl}/`);

    assert.equal(response.status, 200);
    assert.match(await response.text(), /dev page/);
  } finally {
    await stopClient(running);
  }
});
