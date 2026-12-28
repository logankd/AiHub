import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, rm, symlink, unlink, utimes, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import express from 'express';
import { createFileStore } from '../src/server/agentCommsFile.ts';
import { createDeviceStore } from '../src/server/deviceStore.ts';
import { registerEventRoutes, startLiveEvents } from '../src/server/events.ts';
import { readQualityGateSummary, registerFactoryRoutes } from '../src/server/factoryRoutes.ts';
import { createForemanLogStore } from '../src/server/foremanLog.ts';
import { createPairing } from '../src/server/pairing.ts';
import { createPhoneApi } from '../src/server/phoneApi.ts';
import type { StoryState } from '../src/server/stories.ts';
import { applyFactoryOverview, computeFactorySignature, getFactoryOverview, isFactoryAvailable, onFactoryChange } from '../src/web/shared/factoryState.ts';

const foremanSessionId = '11111111-1111-4111-8111-111111111111';
const childSessionId = '22222222-2222-4222-8222-222222222222';
const storyId = 'sample-story';
const secondStoryId = 'corrupt-story';
const thirdStoryId = 'symlink-story';
const fourthStoryId = 'hardlink-story';
const fifthStoryId = 'oversized-story';

let rootFolder: string;
let dataFolder: string;
let storyRootFolder: string;
let repoFolder: string;

function makeStory(id: string): StoryState {
  return {
    id,
    root: storyRootFolder,
    session: foremanSessionId,
    phase: 'build',
    slice: '7',
    gate: 'none',
    done: '',
    skipped: '',
    next: '',
    openQuestions: [],
    unparsedLines: [],
    isDone: false,
    hasFindings: false,
  };
}

function makeNineGateReport(targetStoryId: string) {
  return {
    story: targetStoryId,
    scope: 'review',
    generatedAt: '2026-12-27T12:00:00.000Z',
    gates: [
      { gate: 'lint-format', status: 'pass', summary: '0 hits', durationMs: 120, metrics: { rules: 0 }, findings: [] },
      { gate: 'architecture', status: 'pass', summary: 'clean', durationMs: 90, metrics: {}, findings: [] },
      { gate: 'unit', status: 'pass', summary: '10/10 pass', durationMs: 400, metrics: { pass: 10 }, findings: [] },
      {
        gate: 'crap',
        status: 'fail',
        summary: 'max CRAP 34.2',
        durationMs: 55,
        metrics: { maxCrap: 34.2, changedFunctions: 2 },
        findings: [
          { gate: 'crap', severity: 'error', file: 'src/sample.ts', line: 42, rule: 'crap-threshold-error', metric: 'crap=34.2', message: 'Function exceeded threshold' },
        ],
      },
      { gate: 'sonar', status: 'skipped', summary: 'not configured', durationMs: 0, metrics: {}, findings: [] },
      {
        gate: 'stryker',
        status: 'warn',
        summary: '82.5% killed',
        durationMs: 200,
        metrics: { score: 82.5, killed: 33, survived: 7 },
        findings: [
          { gate: 'stryker', severity: 'warning', file: 'src/sample.ts', line: 18, rule: 'stryker-js', metric: 'Survived', message: 'Mutant survived' },
        ],
      },
      { gate: 'ac-trace', status: 'pass', summary: '15/16 mapped', durationMs: 15, metrics: { ratio: '15/16', totalAcs: 16, mappedAcs: 15 }, findings: [] },
      { gate: 'property-test', status: 'skipped', summary: 'untagged', durationMs: 0, metrics: {}, findings: [] },
      { gate: 'perf-bench', status: 'skipped', summary: 'untagged', durationMs: 0, metrics: {}, findings: [], solo: true },
    ],
  };
}

async function writeQualityGates(targetStoryId: string, content: string): Promise<string> {
  const checksFolder = join(storyRootFolder, targetStoryId, 'checks');
  await mkdir(checksFolder, { recursive: true });
  const filePath = join(checksFolder, 'quality-gates.json');
  await writeFile(filePath, content, 'utf8');
  return filePath;
}

async function listenExpress(app: express.Express): Promise<{ port: number; close(): Promise<void> }> {
  const server = createServer(app);
  await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address() as AddressInfo;
  return {
    port: address.port,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>(resolveClose => server.close(() => resolveClose()));
    },
  };
}

function sendHttpRequest(port: number, method: string, path: string, headers: Record<string, string> = {}, body?: object): Promise<{ status: number; text: string }> {
  const encodedBody = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolveResponse, rejectResponse) => {
    const request = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path,
        headers: {
          ...(encodedBody === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(encodedBody)) }),
          ...headers,
        },
      },
      response => {
        const chunks: Buffer[] = [];
        response.on('data', chunk => chunks.push(chunk as Buffer));
        response.on('end', () => resolveResponse({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    request.on('error', rejectResponse);
    if (encodedBody !== undefined) {
      request.write(encodedBody);
    }

    request.end();
  });
}

function parseSseFrames(raw: string): { event: string; data: string }[] {
  const frames: { event: string; data: string }[] = [];
  for (const block of raw.split('\n\n')) {
    let eventName = '';
    const dataLines: string[] = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('event: ')) {
        eventName = line.slice(7);
      } else if (line.startsWith('data: ')) {
        dataLines.push(line.slice(6));
      }
    }

    if (eventName !== '' && dataLines.length > 0) {
      frames.push({ event: eventName, data: dataLines.join('\n') });
    }
  }

  return frames;
}

beforeEach(async () => {
  rootFolder = await mkdtemp(join(tmpdir(), 'aihub-factory-'));
  dataFolder = join(rootFolder, 'data');
  storyRootFolder = join(rootFolder, 'stories');
  repoFolder = join(rootFolder, 'repo');
  await mkdir(dataFolder, { recursive: true });
  await mkdir(join(storyRootFolder, storyId), { recursive: true });
  await mkdir(repoFolder, { recursive: true });
});

afterEach(async () => {
  await rm(rootFolder, { recursive: true, force: true });
});

test('factoryOverview_WithGatesEdgesAndForeman_ReturnsSummaryWithoutFindingRows', async () => {
  await writeQualityGates(storyId, JSON.stringify(makeNineGateReport(storyId)));
  const foremanLog = createForemanLogStore({ dataFolder, port: 4910 });
  const claim = await foremanLog.claimForeman({ sessionId: foremanSessionId, pid: 1234 });
  await foremanLog.linkChild(
    { childSessionId, parentSessionId: foremanSessionId, pid: 5678, tool: 'claude', cwd: repoFolder, story: storyId },
    { foremanToken: claim.foremanToken, leaseEpoch: claim.leaseEpoch },
  );
  await foremanLog.postEscalation({ kind: 'deadlock', story: storyId, reason: 'cycle detected', untrustedPeerExcerpt: 'agent-a -> agent-b' });

  const agentComms = createFileStore({ dataFolder, port: 4910 });
  const storyRef = { story: storyId, folder: join(storyRootFolder, storyId) };
  await agentComms.registerWait(storyRef, { from: 'agent-a', to: 'agent-b', topic: 'api-contract', timeoutMs: 60000, isTargetLive: async () => true });
  await agentComms.registerWait(storyRef, { from: 'agent-b', to: 'agent-a', topic: 'schema', timeoutMs: 60000, isTargetLive: async () => true });
  await agentComms.registerWait(storyRef, { from: 'agent-c', to: 'agent-d', topic: 'types', timeoutMs: 60000, isTargetLive: async () => true });

  const app = express();
  app.use(express.json());
  registerFactoryRoutes(app, {
    foremanLog,
    agentComms,
    listStories: async () => [makeStory(storyId)],
    isLocalRequest: () => true,
    launchForeman: async input => ({ pid: 9999, tool: input.tool, cwd: input.cwd }),
  });

  const server = await listenExpress(app);
  try {
    const response = await sendHttpRequest(server.port, 'GET', '/api/factory/overview');
    assert.equal(response.status, 200);
    assert.equal(response.text.includes('"findings"'), false);
    assert.equal(response.text.includes('tokenHash'), false);
    assert.equal(response.text.includes(claim.foremanToken), false);

    const overview = JSON.parse(response.text);
    assert.equal(overview.activeForeman.sessionId, foremanSessionId);
    assert.equal(overview.leaseEpoch, 1);
    assert.equal(overview.childLinks.length, 1);
    assert.equal(overview.childLinks[0].childSessionId, childSessionId);
    assert.equal(overview.escalationCount, 1);
    assert.equal(overview.isReadFileDelegated, false);
    assert.equal(overview.waitEdgesByStory[storyId].length, 1);
    assert.equal(overview.waitEdgesByStory[storyId][0].from, 'agent-c');
    assert.equal(overview.alertsByStory[storyId].length, 2);
    assert.equal(overview.alertsByStory[storyId][0].outcome, 'deadlock');

    const gateSummary = overview.qualityGatesByStory[storyId];
    assert.equal(gateSummary.gates.length, 9);
    assert.equal(gateSummary.crapMax, 34.2);
    assert.equal(gateSummary.strykerPercent, 82.5);
    assert.equal(gateSummary.acTraceRatio, '15/16');
    assert.equal(gateSummary.findingCount, 2);
    assert.equal(gateSummary.errorCount, 1);
    assert.equal(gateSummary.warningCount, 1);

    const peerResponse = await sendHttpRequest(server.port, 'GET', `/api/factory/stories/${storyId}/peer-state`);
    assert.equal(peerResponse.status, 200);
    const peerBody = JSON.parse(peerResponse.text);
    assert.equal(peerBody.story, storyId);
    assert.equal(peerBody.activeWaits.length, 1);
  } finally {
    await agentComms.flushSidecar('test end');
    await server.close();
  }
});

test('factoryStoryQualityGates_ValidReport_ReturnsExpandableFindingRows', async () => {
  await writeQualityGates(storyId, JSON.stringify(makeNineGateReport(storyId)));
  const foremanLog = createForemanLogStore({ dataFolder, port: 4911 });
  const agentComms = createFileStore({ dataFolder, port: 4911 });
  const app = express();
  app.use(express.json());
  registerFactoryRoutes(app, {
    foremanLog,
    agentComms,
    listStories: async () => [makeStory(storyId)],
    isLocalRequest: () => true,
    launchForeman: async input => ({ pid: 9999, tool: input.tool, cwd: input.cwd }),
  });

  const server = await listenExpress(app);
  try {
    const detailResponse = await sendHttpRequest(server.port, 'GET', `/api/factory/stories/${storyId}/quality-gates`);
    assert.equal(detailResponse.status, 200);
    const detail = JSON.parse(detailResponse.text);
    const crapGate = detail.gates.find((gate: { gate: string }) => gate.gate === 'crap');
    assert.equal(crapGate.findings.length, 1);
    assert.equal(crapGate.findings[0].file, 'src/sample.ts');
    assert.equal(crapGate.findings[0].line, 42);

    const badStoryResponse = await sendHttpRequest(server.port, 'GET', '/api/factory/stories/BAD_ID/quality-gates');
    assert.equal(badStoryResponse.status, 400);

    const missingStoryResponse = await sendHttpRequest(server.port, 'GET', '/api/factory/stories/unknown-story/quality-gates');
    assert.equal(missingStoryResponse.status, 404);
  } finally {
    await agentComms.flushSidecar('test end');
    await server.close();
  }
});

test('factoryQualityGates_SymlinkHardlinkOversizedOrCorrupt_ReturnsNullSafely', async () => {
  await mkdir(join(storyRootFolder, secondStoryId), { recursive: true });
  await writeQualityGates(secondStoryId, '{ corrupt json');

  const outsideTarget = join(rootFolder, 'outside-report.json');
  await writeFile(outsideTarget, JSON.stringify(makeNineGateReport(thirdStoryId)), 'utf8');
  await mkdir(join(storyRootFolder, thirdStoryId, 'checks'), { recursive: true });
  const symlinkReportPath = join(storyRootFolder, thirdStoryId, 'checks', 'quality-gates.json');
  let hasSymlink = false;
  try {
    await symlink(outsideTarget, symlinkReportPath, 'file');
    hasSymlink = true;
  } catch {
    await symlink(join(rootFolder, 'outside-dir'), join(storyRootFolder, thirdStoryId, 'checks', 'link-dir'), 'junction').catch(() => undefined);
  }

  await mkdir(join(storyRootFolder, fourthStoryId, 'checks'), { recursive: true });
  const hardlinkReportPath = join(storyRootFolder, fourthStoryId, 'checks', 'quality-gates.json');
  await link(outsideTarget, hardlinkReportPath);

  await mkdir(join(storyRootFolder, fifthStoryId), { recursive: true });
  const oversizedText = ' '.repeat(2 * 1024 * 1024 + 16);
  await writeQualityGates(fifthStoryId, oversizedText);

  const corruptSummary = await readQualityGateSummary(join(storyRootFolder, secondStoryId));
  assert.equal(corruptSummary, null);

  if (hasSymlink) {
    assert.equal(await readQualityGateSummary(join(storyRootFolder, thirdStoryId)), null);
  }

  assert.equal(await readQualityGateSummary(join(storyRootFolder, fourthStoryId)), null);
  assert.equal(await readQualityGateSummary(join(storyRootFolder, fifthStoryId)), null);
  assert.equal(await readQualityGateSummary(join(rootFolder, 'INVALID_STORY')), null);

  const refreshedPath = await writeQualityGates(secondStoryId, JSON.stringify(makeNineGateReport(secondStoryId)));
  const futureTime = new Date(Date.now() + 5000);
  await utimes(refreshedPath, futureTime, futureTime);
  const refreshedSummary = await readQualityGateSummary(join(storyRootFolder, secondStoryId));
  assert.ok(refreshedSummary !== null);
  assert.equal(refreshedSummary.story, secondStoryId);

  if (hasSymlink) {
    await unlink(refreshedPath);
    await symlink(outsideTarget, refreshedPath, 'file');
    assert.equal(await readQualityGateSummary(join(storyRootFolder, secondStoryId)), null);
  }
});

test('phoneSnapshot_WithFactorySummary_IncludesCompactSummaryWithoutMcp', async () => {
  await writeQualityGates(storyId, JSON.stringify(makeNineGateReport(storyId)));
  const foremanLog = createForemanLogStore({ dataFolder, port: 4912 });
  const agentComms = createFileStore({ dataFolder, port: 4912 });
  const deskApp = express();
  deskApp.use(express.json());
  const factoryController = registerFactoryRoutes(deskApp, {
    foremanLog,
    agentComms,
    listStories: async () => [makeStory(storyId)],
    isLocalRequest: () => true,
    launchForeman: async input => ({ pid: 9999, tool: input.tool, cwd: input.cwd }),
  });

  const deviceStore = createDeviceStore(join(dataFolder, 'devices.json'));
  const pairing = createPairing({ deviceStore });
  const phoneApp = express();
  phoneApp.use(express.json());
  phoneApp.use(createPhoneApi({
    readNow: () => Date.parse('2026-12-27T12:00:00.000Z'),
    pairing,
    deviceStore,
    data: {
      buildNeedsResponse: async () => ({ capabilities: {} }),
      answerHandler: async (_request, response) => {
        response.json({ ok: true });
      },
      needsHandlers: {
        handleSeen: async (_request, response) => {
          response.json({ ok: true });
        },
        handleReply: async (_request, response) => {
          response.json({ ok: true });
        },
      },
      listStories: async () => [makeStory(storyId)],
      listChats: async () => [],
      searchHandler: async (_request, response) => {
        response.json({ results: [] });
      },
      registerEventRoutes: () => undefined,
      isUnlocked: () => false,
      readFactorySummary: () => factoryController.readFactoryOverview(),
    },
  }));

  const legacyPhoneApp = express();
  legacyPhoneApp.use(createPhoneApi({
    readNow: () => Date.parse('2026-12-27T12:00:00.000Z'),
    pairing,
    deviceStore,
    data: {
      buildNeedsResponse: async () => ({ capabilities: {} }),
      answerHandler: async (_request, response) => {
        response.json({ ok: true });
      },
      needsHandlers: {
        handleSeen: async (_request, response) => {
          response.json({ ok: true });
        },
        handleReply: async (_request, response) => {
          response.json({ ok: true });
        },
      },
      listStories: async () => [],
      listChats: async () => [],
      searchHandler: async (_request, response) => {
        response.json({ results: [] });
      },
      registerEventRoutes: () => undefined,
      isUnlocked: () => false,
    },
  }));

  const phoneServer = await listenExpress(phoneApp);
  const legacyServer = await listenExpress(legacyPhoneApp);
  try {
    const snapshotResponse = await sendHttpRequest(phoneServer.port, 'GET', '/api/events/snapshot');
    assert.equal(snapshotResponse.status, 200);
    assert.equal(snapshotResponse.text.includes('"findings"'), false);
    const snapshot = JSON.parse(snapshotResponse.text);
    assert.equal(snapshot.factory.qualityGatesByStory[storyId].crapMax, 34.2);

    const mcpResponse = await sendHttpRequest(phoneServer.port, 'POST', '/mcp', {}, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    assert.equal(mcpResponse.status, 404);

    const legacyResponse = await sendHttpRequest(legacyServer.port, 'GET', '/api/events/snapshot');
    assert.equal(legacyResponse.status, 200);
    assert.equal(Object.hasOwn(JSON.parse(legacyResponse.text), 'factory'), false);
  } finally {
    await agentComms.flushSidecar('test end');
    await phoneServer.close();
    await legacyServer.close();
  }
});

test('events_FactoryTopic_EmitsChangesWithoutAlteringLegacyTopics', async () => {
  let factoryStateValue = { leaseEpoch: 1, escalationCount: 0 };
  const liveEvents = startLiveEvents({
    startedAt: '2026-12-27T12:00:00.000Z',
    tickMilliseconds: 60,
    hiddenTickMilliseconds: 60,
    heartbeatMilliseconds: 10000,
    readTopics: {
      stories: async () => [{ id: storyId }],
      factory: async () => factoryStateValue,
    },
  });
  const app = express();
  registerEventRoutes(app);
  const server = await listenExpress(app);
  let rawReceived = '';
  let closeStream: (() => void) | undefined;
  try {
    await new Promise<void>((resolveReady, rejectReady) => {
      const request = httpRequest(
        { hostname: '127.0.0.1', port: server.port, path: '/api/events?client=factory-test-01&visible=1&kind=desktop', method: 'GET' },
        response => {
          closeStream = () => response.destroy();
          let hasUpdated = false;
          response.on('data', chunk => {
            rawReceived += chunk.toString('utf8');
            const frames = parseSseFrames(rawReceived);
            if (!hasUpdated && frames.some(frame => frame.event === 'snapshot')) {
              hasUpdated = true;
              factoryStateValue = { leaseEpoch: 2, escalationCount: 1 };
            }

            if (frames.some(frame => frame.event === 'factory')) {
              resolveReady();
            }
          });
        },
      );
      request.on('error', rejectReady);
      request.end();
      setTimeout(() => rejectReady(new Error('Timed out waiting for factory SSE event')), 2500).unref();
    });

    const frames = parseSseFrames(rawReceived);
    const snapshotFrame = frames.find(frame => frame.event === 'snapshot');
    assert.ok(snapshotFrame !== undefined);
    const snapshotPayload = JSON.parse(snapshotFrame.data);
    assert.deepEqual(snapshotPayload.topics.stories, [{ id: storyId }]);
    assert.deepEqual(snapshotPayload.topics.factory, { leaseEpoch: 1, escalationCount: 0 });

    const factoryFrames = frames.filter(frame => frame.event === 'factory');
    assert.equal(factoryFrames.length, 1);
    assert.deepEqual(JSON.parse(factoryFrames[0].data), { leaseEpoch: 2, escalationCount: 1 });
    assert.equal(frames.filter(frame => frame.event === 'stories').length, 0);
  } finally {
    closeStream?.();
    liveEvents.stop();
    await server.close();
  }
});

test('factoryForemanLaunch_AlreadyActiveWithoutForce_Returns409AndRefusesRemote', async () => {
  const foremanLog = createForemanLogStore({ dataFolder, port: 4913 });
  await foremanLog.claimForeman({ sessionId: foremanSessionId, pid: 100 });
  const agentComms = createFileStore({ dataFolder, port: 4913 });
  const launchedInputs: { tool: string; cwd: string; prompt: string; force: boolean }[] = [];

  const app = express();
  app.use(express.json());
  registerFactoryRoutes(app, {
    foremanLog,
    agentComms,
    listStories: async () => [makeStory(storyId)],
    isLocalRequest: request => request.headers['x-test-remote'] !== '1',
    launchForeman: async input => {
      launchedInputs.push(input);
      return { pid: 4321, sessionId: childSessionId, tool: input.tool, cwd: input.cwd };
    },
  });

  const server = await listenExpress(app);
  try {
    const conflictResponse = await sendHttpRequest(server.port, 'POST', '/api/factory/foreman/launch', {}, { tool: 'claude', cwd: repoFolder });
    assert.equal(conflictResponse.status, 409);
    assert.equal(launchedInputs.length, 0);

    const badToolResponse = await sendHttpRequest(server.port, 'POST', '/api/factory/foreman/launch', {}, { tool: 'pwsh', cwd: repoFolder });
    assert.equal(badToolResponse.status, 400);

    const badCwdResponse = await sendHttpRequest(server.port, 'POST', '/api/factory/foreman/launch', {}, { tool: 'claude', cwd: join(rootFolder, 'missing-dir') });
    assert.equal(badCwdResponse.status, 400);

    const badForceResponse = await sendHttpRequest(server.port, 'POST', '/api/factory/foreman/launch', {}, { tool: 'claude', cwd: repoFolder, force: 'yes' });
    assert.equal(badForceResponse.status, 400);

    const forwardedResponse = await sendHttpRequest(server.port, 'POST', '/api/factory/foreman/launch', { 'x-forwarded-for': '10.0.0.5' }, { tool: 'claude', cwd: repoFolder, force: true });
    assert.equal(forwardedResponse.status, 403);

    const nonLocalResponse = await sendHttpRequest(server.port, 'POST', '/api/factory/foreman/launch', { 'x-test-remote': '1' }, { tool: 'claude', cwd: repoFolder, force: true });
    assert.equal(nonLocalResponse.status, 403);
    assert.equal(launchedInputs.length, 0);

    const forceResponse = await sendHttpRequest(server.port, 'POST', '/api/factory/foreman/launch', {}, { tool: 'claude', cwd: repoFolder, force: true });
    assert.equal(forceResponse.status, 200);
    const body = JSON.parse(forceResponse.text);
    assert.equal(body.pid, 4321);
    assert.equal(body.isForeman, true);
    assert.equal(Object.hasOwn(body, 'foremanToken'), false);
    assert.equal(launchedInputs.length, 1);
    assert.ok(launchedInputs[0].prompt.includes('claim_foreman'));
    assert.ok(launchedInputs[0].prompt.includes('force: true'));
  } finally {
    await agentComms.flushSidecar('test end');
    await server.close();
  }
});

test('factoryDelegation_FromDeskOrCrossSite_SetsFlagOrRefuses', async () => {
  const foremanLog = createForemanLogStore({ dataFolder, port: 4914 });
  const agentComms = createFileStore({ dataFolder, port: 4914 });
  const app = express();
  app.use(express.json());
  registerFactoryRoutes(app, {
    foremanLog,
    agentComms,
    listStories: async () => [],
    isLocalRequest: () => true,
    launchForeman: async input => ({ pid: 1111, tool: input.tool, cwd: input.cwd }),
  });

  const server = await listenExpress(app);
  try {
    const refusedResponse = await sendHttpRequest(server.port, 'POST', '/api/factory/foreman/delegation', { 'sec-fetch-site': 'cross-site' }, { isReadFileDelegated: true });
    assert.equal(refusedResponse.status, 403);
    assert.equal(await foremanLog.isReadFileDelegated(), false);

    const badBodyResponse = await sendHttpRequest(server.port, 'POST', '/api/factory/foreman/delegation', {}, { isReadFileDelegated: 'true' });
    assert.equal(badBodyResponse.status, 400);

    const enableResponse = await sendHttpRequest(server.port, 'POST', '/api/factory/foreman/delegation', {}, { isReadFileDelegated: true });
    assert.equal(enableResponse.status, 200);
    assert.deepEqual(JSON.parse(enableResponse.text), { isReadFileDelegated: true });
    assert.equal(await foremanLog.isReadFileDelegated(), true);

    const disableResponse = await sendHttpRequest(server.port, 'POST', '/api/factory/foreman/delegation', {}, { isReadFileDelegated: false });
    assert.equal(disableResponse.status, 200);
    assert.deepEqual(JSON.parse(disableResponse.text), { isReadFileDelegated: false });
    assert.equal(await foremanLog.isReadFileDelegated(), false);
  } finally {
    await agentComms.flushSidecar('test end');
    await server.close();
  }
});

test('factoryState_InvalidOrValidOverview_IgnoresOldServerAndNotifiesOnChange', () => {
  let notifications = 0;
  const unsubscribe = onFactoryChange(() => {
    notifications += 1;
  });
  try {
    applyFactoryOverview(undefined);
    applyFactoryOverview(null);
    assert.equal(isFactoryAvailable(), false);
    assert.equal(getFactoryOverview(), undefined);
    assert.equal(notifications, 0);

    const sampleOverview = {
      activeForeman: null,
      leaseEpoch: 1,
      childLinks: [],
      isReadFileDelegated: false,
      escalationCount: 0,
      waitEdgesByStory: {},
      alertsByStory: {},
      qualityGatesByStory: {},
    };
    applyFactoryOverview(sampleOverview);
    assert.equal(isFactoryAvailable(), true);
    assert.equal(notifications, 1);
    const firstSignature = computeFactorySignature(sampleOverview);

    applyFactoryOverview({ ...sampleOverview });
    assert.equal(notifications, 1);

    const changedOverview = {
      ...sampleOverview,
      escalationCount: 2,
    };
    applyFactoryOverview(changedOverview);
    assert.equal(notifications, 2);
    assert.notEqual(computeFactorySignature(changedOverview), firstSignature);
  } finally {
    unsubscribe();
  }
});
