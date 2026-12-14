import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';

const scriptPath = join(import.meta.dirname, '..', 'scripts', 'run-story-launch.ts');

let tempLogFolder: TempLogFolder;
let storyRoot: string;
let configPath: string;

before(async () => {
  tempLogFolder = await useTempLogFolder('aihub-run-story-launch-test-');
  storyRoot = join(tempLogFolder.path, 'stories');
  await mkdir(storyRoot);
  configPath = join(tempLogFolder.path, 'aihub.config.json');
  await writeFile(configPath, JSON.stringify({ storyRoots: [storyRoot], prices: {} }));
});

after(async () => {
  await tempLogFolder.restore();
});

interface ScriptResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function runScript(port: number, storyId: string): Promise<ScriptResult> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [scriptPath, storyId], {
      env: { ...process.env, AIHUB_CONFIG: configPath, AIHUB_LOG_DIR: tempLogFolder.path, AIHUB_PORT: String(port) },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

test('runStoryLaunch_ValidId_PostsLaunchWithSessionId', async () => {
  const receivedBodies: { tool: string; cwd: string; args: string[] }[] = [];
  const stubServer = createServer((request, response) => {
    let text = '';
    request.on('data', (chunk) => {
      text += chunk;
    });
    request.on('end', () => {
      receivedBodies.push(JSON.parse(text));
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ pid: 4321 }));
    });
  });
  await new Promise<void>((resolve) => stubServer.listen(0, '127.0.0.1', resolve));
  const port = (stubServer.address() as AddressInfo).port;

  const spawnResult = await runScript(port, 'sample-launch');
  stubServer.close();

  assert.equal(spawnResult.status, 0, spawnResult.stderr);
  const printed = JSON.parse(spawnResult.stdout);
  assert.equal(printed.pid, 4321);
  assert.equal(receivedBodies.length, 1);
  assert.equal(receivedBodies[0].tool, 'claude');
  assert.deepEqual(receivedBodies[0].args, ['--session-id', printed.sessionId, '/run-story sample-launch']);
  assert.match(await readFile(join(storyRoot, 'sample-launch', 'state.md'), 'utf8'), new RegExp(`^Session: ${printed.sessionId}$`, 'm'));
});

test('runStoryLaunch_AiHubDown_ExitsNonZeroAndKeepsFolder', async () => {
  const closedServer = createServer();
  await new Promise<void>((resolve) => closedServer.listen(0, '127.0.0.1', resolve));
  const port = (closedServer.address() as AddressInfo).port;
  await new Promise<void>((resolve) => closedServer.close(() => resolve()));

  const spawnResult = await runScript(port, 'sample-down');

  assert.equal(spawnResult.status, 7);
  assert.match(spawnResult.stderr, /AiHub is not reachable on port/);
  assert.ok(existsSync(join(storyRoot, 'sample-down', 'state.md')));
});

test('runStoryLaunch_AiHubRefuses_PrintsRefusalAndKeepsFolder', async () => {
  const stubServer = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      response.statusCode = 400;
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ error: 'sample refusal reason' }));
    });
  });
  await new Promise<void>((resolve) => stubServer.listen(0, '127.0.0.1', resolve));
  const port = (stubServer.address() as AddressInfo).port;

  const spawnResult = await runScript(port, 'sample-refused');
  stubServer.close();

  assert.equal(spawnResult.status, 7);
  assert.match(spawnResult.stderr, /AiHub refused the launch: sample refusal reason/);
  assert.doesNotMatch(spawnResult.stderr, /not reachable/);
  assert.ok(existsSync(join(storyRoot, 'sample-refused', 'state.md')));
});

test('runStoryLaunch_NonJsonAnswer_ExitsSevenAndKeepsFolder', async () => {
  const stubServer = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      response.statusCode = 404;
      response.setHeader('content-type', 'text/html');
      response.end('<html>sample not found page</html>');
    });
  });
  await new Promise<void>((resolve) => stubServer.listen(0, '127.0.0.1', resolve));
  const port = (stubServer.address() as AddressInfo).port;

  const spawnResult = await runScript(port, 'sample-non-json');
  stubServer.close();

  assert.equal(spawnResult.status, 7);
  assert.match(spawnResult.stderr, /AiHub refused the launch: HTTP 404 with a non-JSON body/);
  assert.ok(existsSync(join(storyRoot, 'sample-non-json', 'state.md')));
});
