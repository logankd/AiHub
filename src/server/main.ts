import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import express from 'express';
import { homedir } from 'node:os';
import { mkdirSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { Session as InspectorSession } from 'node:inspector/promises';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { WebSocketServer } from 'ws';
import { answerRun, answerRunWithAgy } from './answerRun.ts';
import { directConnectorRun, hasDirectConnectorCredentials } from './directConnectors.ts';
import { readRequestedTool } from './chatTool.ts';
import type { CreateTerminalInput, CreateTerminalResult, TerminalDefaults } from './phoneApi.ts';
import { agyDirectCommand, agySource, agyTranscriptPath, findAgyTerminalPid, isAgyConversation, isConversationId, lookUpAgyExecutable, readConversationTranscript } from './sources/agySource.ts';
import { claudeExecutablePath, claudeSource, findTranscriptPath, isPidAlive, listSessionsShared, resolveClaudeExecutable, sessionIdPattern } from './sources/claudeSource.ts';
import { mapProgressByRowId, orchestratorName } from './agentComms.ts';
import type { CommsItem, StoryRef } from './agentComms.ts';
import { checkLiveness, registerAgent } from './agentIdentity.ts';
import { assertRealPathUnder } from './agentProfiles.ts';
import { getAgentStatus, getRecord, isAgentId, killAgent, killRunningHeadless, LaunchRefusedError, listAgentStatuses, listRecords, listRunningHeadless, recordToStatus, rerunAgent, setRunnerRegistrar, startReconciler } from './agents.ts';
import type { AgentRecord, AgentStatus } from './agents.ts';
import { calendarAdapter } from './calendarAdapter.ts';
import * as config from './config.ts';
import { connectorMaximumAttempts, connectorRun, connectorTimeoutMilliseconds, sweepStaleConnectorFolders } from './connectorRun.ts';
import { isClientPresent, readClientLastSeenAt, registerEventRoutes, startLiveEvents } from './events.ts';
import { registerFactoryRoutes, unknownToolError } from './factoryRoutes.ts';
import { buildClaudeStartArgs } from './foremanTools.ts';
import { createGmailAdapter } from './gmailAdapter.ts';
import { createHubRefresh, defaultManualFloorMinutes } from './hubRefresh.ts';
import { meetingHistoryAdapter } from './meetingHistoryAdapter.ts';
import { baseSlackCallCount, createSlackAdapter, pickSlackWindow } from './slackAdapter.ts';
import { connectorStartDelayMilliseconds, killLiveHeadlessChildren } from './headlessRun.ts';
import { registerDayPlanRoutes } from './dayPlanRoutes.ts';
import { registerHubActionRoutes } from './hubActionRoutes.ts';
import { createHubLaunchers } from './hubLaunch.ts';
import { registerHubRoutes } from './hubRoutes.ts';
import { startHubScheduler } from './hubScheduler.ts';
import { registerLedgerRoutes } from './ledgerRoutes.ts';
import { createLedgerReader, resolveLedgerFolder } from './ledger.ts';
import { createSharedMemo } from './sharedMemo.ts';
import { registerUiRoutes } from './uiRoutes.ts';
import { createNeedsStore } from './needsStore.ts';
import { buildNeedsResponse, registerNeedsRoutes } from './needsRoutes.ts';
import { createRequestAnswerHandler } from './requestAnswer.ts';
import { createSearchHandler } from './searchRoutes.ts';
import { calendarSource, openHubStore } from './hubStore.ts';
import type { HubStore } from './hubStore.ts';
import * as hostedChats from './hostedChats.ts';
import { capInsertionOrder, registerIdleCachePruner } from './idleCaches.ts';
import { isInsideChatsFolder } from './seededChat.ts';
import { runInboxSummary } from './inboxSummary.ts';
import { openCostCacheAtBoot, readCost } from './cost.ts';
import { buildBriefText } from './brief.ts';
import { startBriefScheduler } from './briefScheduler.ts';
import * as slackSender from './slackSender.ts';
import { fetchRunReadLimit } from './spendReport.ts';
import { registerSpendRoutes } from './spendRoutes.ts';
import { registerSessionCostRoutes } from './sessionCostRoutes.ts';
import { readSessionCost } from './sessionTranscript.ts';
import { readAgentCost, readStoryCost } from './storyCost.ts';
import { buildTodaySummary } from './todaySummary.ts';
import type { TodaySummaryDeps } from './todaySummary.ts';
import { createDeviceStore } from './deviceStore.ts';
import { createPairing } from './pairing.ts';
import { planPush, readChannel } from './pushQueue.ts';
import { announcePushSenderMode, readEndpointHost, sendPush } from './pushSender.ts';
import { createPushStore } from './pushStore.ts';
import { startRemoteListener } from './remoteApp.ts';
import { registerRemoteDeskRoutes } from './remoteDeskRoutes.ts';
import type { RemoteListenerState } from './remoteDeskRoutes.ts';
import { readWebMode, registerWebClient } from './webClient.ts';
import type { TokenTotals } from './cost.ts';
import * as diagnostics from './diagnostics.ts';
import { isDirectoryPath, pathExists } from './asyncFs.ts';
import { findDeskRefusal } from './deskGate.ts';
import * as mcp from './mcp.ts';
import { parseInboxWaitQuery } from './mcpAgent.ts';
import * as notifier from './notifier.ts';
import type { PushDelivery } from './notifier.ts';
import { logRunEvent, readRunEvents } from './runLog.ts';
import * as stories from './stories.ts';
import { maxNameQueryLength, resolveSessions } from './sessionResolve.ts';
import type { ResolveQuery } from './sessionResolve.ts';
import * as terminals from './terminals.ts';
import * as watcher from './watcher.ts';
import type { SessionSource, SessionSummary, ToolName, TranscriptView } from './sources/sessionSource.ts';

type SessionView = SessionSummary & { isHosted: boolean; parentSessionId?: string };
type RunCard = AgentStatus & { terminalPid?: number; tokens?: TokenTotals; costUsd?: number };

interface RunDetail {
  transcript: TranscriptView;
  tokens?: TokenTotals;
  costUsd?: number;
}

const port = Number(process.env.AIHUB_PORT ?? 4317);
const repoFolder = join(import.meta.dirname, '..', '..');
const webMode = readWebMode(process.env.AIHUB_WEB);
const notDirectoryError = 'cwd is not a directory';
const missingFolderError = 'folder does not exist';
const agentIdError = 'Agent id must match ^[A-Za-z0-9-]{1,64}$';
const missingAgentError = 'No agent with that id in the registry';
const missingStoryError = 'No story with a Session: line under a configured root';
const storyIdError = 'Story id must match ^[a-z0-9][a-z0-9-]{0,63}$';
const emptyTranscript: TranscriptView = { version: 0, entries: [], isTailTooLarge: false };
const loggedKeys = new Set<string>();
const loggedKeysMaximumCount = 5000;
const allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`];
const allowedOrigins = [`http://127.0.0.1:${port}`, `http://localhost:${port}`];
const execFileAsync = promisify(execFile);
const shellToolName = 'pwsh';
const progressSummaryWindowMilliseconds = 60 * 60 * 1000;
const runnerChildPidsByRunKey = new Map<string, number>();
let shellPath: string | undefined;

const sources: SessionSource[] = [claudeSource, agySource];

// The keys name agent and session ids with no time attached; a dropped key only lets its line log once more.
registerIdleCachePruner('main.loggedKeys', () => capInsertionOrder(loggedKeys, loggedKeysMaximumCount, `newest ${loggedKeysMaximumCount} keys in insertion order`));

// Each tool name becomes a PowerShell function in the AiHub shell. Running it opens the chat as an AiHub tab instead of inside the shell.
const shellShim = sources
  .map(source => `function ${source.tool} {
  $body = ConvertTo-Json -Compress @{ tool = '${source.tool}'; cwd = $PWD.ProviderPath; args = @($args) }
  Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:${port}/api/launch' -ContentType 'application/json' -Body $body | Out-Null
  Write-Host 'Opened ${source.tool} in the AiHub centre panel.'
}`)
  .join('\n');

const cwdReportShim = `$AiHubOriginalPrompt = $function:prompt
function prompt {
  $location = $executionContext.SessionState.Path.CurrentLocation
  $cwdReport = ''
  if ($location.Provider.Name -eq 'FileSystem') {
    $cwdReport = "$([char]27)]7;$(([System.Uri]$location.ProviderPath).AbsoluteUri)$([char]7)"
  }
  $cwdReport + (& $AiHubOriginalPrompt)
}`;

const app = express();
const httpServer = createServer(app);
const ptyServer = new WebSocketServer({ noServer: true });

function isLocalRequest(request: IncomingMessage): boolean {
  const origin = request.headers.origin;
  return allowedHosts.includes(request.headers.host ?? '') && (origin === undefined || allowedOrigins.includes(origin));
}

// The desk gate: true when the request came through a proxy or tunnel, or a browser sent it from another site. Logs
// the header name (never its value, which may be a token) or the Sec-Fetch-Site value, with the path.
function isRefusedAtDesk(request: IncomingMessage, transport: 'http' | 'websocket'): boolean {
  const refusal = findDeskRefusal(request);
  if (refusal === undefined) {
    return false;
  }

  const path = (request.url ?? '').split('?')[0];
  diagnostics.warn('desk_request_refused', {
    ...refusal,
    transport,
    method: request.method ?? null,
    path,
    action: refusal.reason === 'forwarding_header'
      ? 'answered 403: a proxy or tunnel forwarded this request, and the desk listener serves only this machine'
      : 'answered 403: a browser sent this request from another site (cross-site request forgery guard)',
  });
  return true;
}

function logOnce(key: string, event: string, details: Record<string, unknown>, isDetail = true): void {
  if (loggedKeys.has(key)) {
    return;
  }

  loggedKeys.add(key);
  if (isDetail) {
    diagnostics.detail(event, details);
  } else {
    diagnostics.log(event, details);
  }
}

function warnOnce(key: string, event: string, details: Record<string, unknown>): void {
  if (loggedKeys.has(key)) {
    return;
  }

  loggedKeys.add(key);
  diagnostics.warn(event, details);
}

async function findAgentFolder(record: AgentRecord, storyList: stories.StoryState[]): Promise<string | undefined> {
  const story = storyList.find(candidate => candidate.id === record.story);
  if (story === undefined) {
    warnOnce(`no-story:${record.agentId}`, 'agent_record_story_missing', { agentId: record.agentId, story: record.story, state: record.state, kind: record.kind, tool: record.tool, reason: 'no story with this id has a Session: line in state.md under a configured story root (state.md may be mid-rewrite, or the story folder is gone)', action: 'this record is skipped; the rest of the response is unaffected' });
    return undefined;
  }

  const agentFolder = join(story.root, story.id, 'agents', record.agentId);
  if (!(await pathExists(agentFolder))) {
    return agentFolder;
  }

  try {
    await assertRealPathUnder(agentFolder, story.root, 'The agent folder');
  } catch (error) {
    warnOnce(`folder-outside:${record.agentId}`, 'agent_folder_outside_story', { agentId: record.agentId, story: record.story, agentFolder, storyRoot: story.root, reason: String(error), action: 'this record is skipped for pid.json and stdout.txt reads; the rest of the response is unaffected' });
    return undefined;
  }

  return agentFolder;
}

async function readRunnerChildPid(record: AgentRecord, agentFolder: string): Promise<number | undefined> {
  const pidPath = join(agentFolder, 'pid.json');
  if (!(await pathExists(pidPath))) {
    return undefined;
  }

  const pidText = await readFile(pidPath, 'utf8');
  try {
    return JSON.parse(pidText).childPid;
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }

    warnOnce(`bad-pid-json:${record.agentId}`, 'agent_pid_file_unreadable', { agentId: record.agentId, pidPath, bytes: pidText.length, reason: String(error), action: 'this record is skipped for the child pid; the rest of the response is unaffected' });
    return undefined;
  }
}

async function readClaudeRunDetail(sessionId: string): Promise<RunDetail> {
  const transcript = await claudeSource.readTranscript(sessionId);
  const transcriptPath = await findTranscriptPath(sessionId);
  const cost = transcriptPath === undefined ? undefined : await readCost(transcriptPath, 'claude', (await config.readConfig()).config.prices);
  return { transcript, tokens: cost?.tokens, costUsd: cost?.costUsd };
}

async function findClaudeRunSessionId(record: AgentRecord): Promise<string | undefined> {
  const agentFolder = await findAgentFolder(record, await stories.listStories());
  if (agentFolder === undefined) {
    return undefined;
  }

  if (record.state === 'running') {
    const childPid = await readRunnerChildPid(record, agentFolder);
    const session = (await listSessionsShared()).find(candidate => candidate.pid === childPid);
    return session?.sessionId;
  }

  const stdoutPath = join(agentFolder, 'stdout.txt');
  if (!(await pathExists(stdoutPath))) {
    return undefined;
  }

  const stdoutText = await readFile(stdoutPath, 'utf8');
  try {
    return JSON.parse(stdoutText).session_id;
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }

    warnOnce(`bad-stdout-json:${record.agentId}`, 'agent_stdout_unreadable', { agentId: record.agentId, story: record.story, stdoutPath, bytes: stdoutText.length, reason: String(error), action: 'this record shows no session detail; the rest of the response is unaffected' });
    return undefined;
  }
}

function isChatTerminal(terminal: terminals.HostedTerminal): terminal is terminals.HostedTerminal & { kind: ToolName } {
  return terminal.kind !== 'shell';
}

const stopWatchdogMilliseconds = 30_000;
let isStopping = false;

async function stopAll(reason: string, isStoppingHeadless = false): Promise<void> {
  if (isStopping) {
    diagnostics.log('server_stop_already_running', { reason, meaning: 'a second stop request while one is running is ignored' });
    return;
  }

  isStopping = true;
  // A backstop for an await that never settles. It cannot fire if a native call blocks the event loop; the
  // launcher's port wait covers that case.
  setTimeout(() => {
    diagnostics.warn('server_stop_watchdog', { reason, waitedMilliseconds: stopWatchdogMilliseconds, action: 'exiting with code 1 without waiting further' });
    process.exit(1);
  }, stopWatchdogMilliseconds).unref();
  diagnostics.log('server_stopping', { reason, isStoppingHeadless, runningHeadlessCount: listRunningHeadless().length, hostedTerminalPids: terminals.list().map(terminal => terminal.pid) });
  killLiveHeadlessChildren(`AiHub stopping (${reason})`);
  if (isStoppingHeadless) {
    try {
      await killRunningHeadless(`AiHub stopping (${reason})`);
    } catch (error) {
      diagnostics.warn('server_stop_kill_failed', { reason, failure: String(error), stack: error instanceof Error ? error.stack : undefined, action: 'the hosted terminals are still killed and the server still exits' });
    }
  }

  try {
    await hostedChats.bindNow();
    await hostedChats.markAtShutdown(reason);
  } catch (error) {
    diagnostics.warn('server_stop_mark_failed', { reason, failure: String(error), stack: error instanceof Error ? error.stack : undefined, action: 'the hosted terminals are still killed and the server still exits; the remembered chats keep their live state, which re-adopt still resumes' });
  }

  await terminals.killAll(`AiHub stopping (${reason})`);
  await hostedChats.flush(3000);
  await mcp.agentCommsStore.flushSidecar(`AiHub stopping (${reason})`);
  process.exit(0);
}

const slowRouteMilliseconds = 1000;
const profileRoutePath = '/api/diagnostics/profile';

// A long-poll handler sets longPollHeldSince when it starts holding the request and longPollHeldMilliseconds when it
// stops. A client that leaves mid-hold closes the response before the second is set, so the first one counts then.
function readLongPollHeldMilliseconds(locals: Record<string, unknown>): number {
  if (typeof locals.longPollHeldMilliseconds === 'number') {
    return locals.longPollHeldMilliseconds;
  }

  return typeof locals.longPollHeldSince === 'number' ? performance.now() - locals.longPollHeldSince : 0;
}

// Names the HTTP handler that ran long: route path (the pattern, not the URL with ids), method, status and time.
app.use((request, response, next) => {
  const startedAt = performance.now();
  response.on('close', () => {
    // A long-poll route records how long it held the request on purpose; only the rest counts as slow.
    const milliseconds = performance.now() - startedAt - readLongPollHeldMilliseconds(response.locals);
    if (milliseconds <= slowRouteMilliseconds || request.path === profileRoutePath) {
      return;
    }

    const routePath = request.route?.path === undefined ? undefined : `${request.baseUrl}${String(request.route.path)}`;
    diagnostics.warn('route_slow', {
      method: request.method,
      routePath: routePath ?? null,
      path: request.path,
      status: response.statusCode,
      milliseconds: Math.round(milliseconds),
      slowRouteMilliseconds,
      isFinished: response.writableFinished,
      reason: routePath === undefined ? 'an HTTP request ran over a second and matched no route (static files, a 403 or a 404)' : 'an HTTP handler ran over a second; isFinished false means the client closed the connection before the answer was sent',
    });
  });

  next();
});

app.use((request, response, next) => {
  if (!isLocalRequest(request) || isRefusedAtDesk(request, 'http')) {
    response.status(403).json({ error: 'Forbidden' });
    return;
  }

  next();
});

app.use(express.json());

setRunnerRegistrar(async record => {
  const registered = await registerAgent(mcp.agentCommsStore, { story: record.story, sessionId: record.sessionId, kind: record.kind, role: record.role, label: `${record.role}-${record.agentId.slice(0, 8)}`, agentId: record.agentId }, storyId => listAgentStatuses(storyId));
  return registered.token;
});

app.post('/mcp', mcp.handlePost);
app.get('/mcp', mcp.rejectMethod);
app.delete('/mcp', mcp.rejectMethod);
app.post('/mcp/agent', mcp.handleAgentPost);
app.get('/mcp/agent', mcp.rejectMethod);
app.delete('/mcp/agent', mcp.rejectMethod);

const defaultProfileSeconds = 30;
const maximumProfileSeconds = 120;
let runningProfile: { startedAt: string; seconds: number } | undefined;

// Records a CPU profile of the AiHub process for the given seconds and writes it as a .cpuprofile file (open it in
// Chrome DevTools, Performance tab) into the logs folder.
async function recordCpuProfile(seconds: number): Promise<{ profilePath: string; bytes: number; nodeCount: number }> {
  const session = new InspectorSession();
  session.connect();
  try {
    await session.post('Profiler.enable');
    await session.post('Profiler.start');
    await delay(seconds * 1000);
    const { profile } = await session.post('Profiler.stop');
    const logFolder = diagnostics.logFolder();
    mkdirSync(logFolder, { recursive: true });
    const profilePath = join(logFolder, `aihub-${new Date().toISOString().replace(/[:.]/g, '-')}.cpuprofile`);
    const profileText = JSON.stringify(profile);
    await writeFile(profilePath, profileText, 'utf8');
    return { profilePath, bytes: Buffer.byteLength(profileText), nodeCount: profile.nodes.length };
  } finally {
    session.disconnect();
  }
}

// POST, not GET: starting a profile has side effects, and a cross-site page can fire a GET with an image tag.
app.post(profileRoutePath, async (request, response) => {
  const requestedSeconds = request.query.seconds === undefined ? defaultProfileSeconds : Number(request.query.seconds);
  if (!Number.isFinite(requestedSeconds) || requestedSeconds <= 0) {
    diagnostics.warn('cpu_profile_refused', { requestedSeconds: String(request.query.seconds), reason: 'seconds is not a positive number' });
    response.status(400).json({ error: 'seconds must be a positive number' });
    return;
  }

  if (runningProfile !== undefined) {
    diagnostics.warn('cpu_profile_refused', { requestedSeconds, runningStartedAt: runningProfile.startedAt, runningSeconds: runningProfile.seconds, reason: 'a CPU profile is already running; only one runs at a time' });
    response.status(409).json({ error: 'A CPU profile is already running', startedAt: runningProfile.startedAt, seconds: runningProfile.seconds });
    return;
  }

  const seconds = Math.min(requestedSeconds, maximumProfileSeconds);
  runningProfile = { startedAt: new Date().toISOString(), seconds };
  diagnostics.log('cpu_profile_started', { seconds, requestedSeconds, maximumProfileSeconds, logFolder: diagnostics.logFolder() });
  const startedAt = performance.now();
  try {
    const { profilePath, bytes, nodeCount } = await recordCpuProfile(seconds);
    diagnostics.log('cpu_profile_written', { profilePath, seconds, bytes, nodeCount, milliseconds: Math.round(performance.now() - startedAt), meaning: 'open the file in Chrome DevTools (Performance tab, load profile) to see what held the event loop' });
    response.json({ profilePath, seconds, requestedSeconds });
  } catch (error) {
    diagnostics.warn('cpu_profile_failed', { seconds, failure: String(error), stack: error instanceof Error ? error.stack : undefined, milliseconds: Math.round(performance.now() - startedAt), action: 'no profile file is written; a new profile can be asked for at once' });
    response.status(500).json({ error: `CPU profile failed: ${String(error)}` });
  } finally {
    runningProfile = undefined;
  }
});

async function readHubSettingsNow() {
  return config.readHubSettings((await config.readConfig()).config);
}

const sharedReadMilliseconds = 1000;
const listStoriesShared = createSharedMemo('stories', () => stories.listStories(), sharedReadMilliseconds);

const hubLeaseMarginMilliseconds = 30000;
const hubSummaryLeaseMilliseconds = 75000;
const millisecondsPerMinute = 60 * 1000;
const slackWatermarkLookbackMilliseconds = 7 * 24 * 60 * millisecondsPerMinute;
const hubStageLeaseMilliseconds = connectorMaximumAttempts * (connectorTimeoutMilliseconds + connectorStartDelayMilliseconds) + hubLeaseMarginMilliseconds;
const hubLeaseMilliseconds = 2 * hubStageLeaseMilliseconds + hubSummaryLeaseMilliseconds;
const hubStoreHolder: { store: HubStore | undefined } = { store: undefined };
let hubRefresh: ReturnType<typeof createHubRefresh> | undefined;
try {
  hubStoreHolder.store = openHubStore(join(repoFolder, 'data', 'hub.sqlite'), { isPidAlive });
} catch (error) {
  diagnostics.warn('hub_store_failed', { failure: 'store_failed', errorName: error instanceof Error ? error.name : 'unknown', action: 'every /api/hub route answers 503 until AiHub restarts with a working data/hub.sqlite' });
}

if (hubStoreHolder.store !== undefined) {
  const hubStore = hubStoreHolder.store;
  const closedRunCount = hubStore.closeStaleRuns(new Date());
  const sweptFolderCount = sweepStaleConnectorFolders(new Date(), hubLeaseMilliseconds + hubLeaseMarginMilliseconds);
  diagnostics.log('hub_store_ready', { closedRunCount, sweptFolderCount });
  const fakeClaudePath = process.env.AIHUB_HUB_FAKE_CLAUDE;
  if (fakeClaudePath !== undefined) {
    diagnostics.warn('hub_runner_stubbed', { fakeClaudePath, action: 'hub refreshes run this script instead of the real claude executable, so no connector is called' });
  }

  const hubSettings = await readHubSettingsNow();
  const hubIntervalMinutes = hubSettings.intervalMinutes;
  if (hubIntervalMinutes * millisecondsPerMinute <= hubLeaseMilliseconds) {
    diagnostics.warn('hub_interval_not_longer_than_lease', { intervalMinutes: hubIntervalMinutes, leaseMilliseconds: hubLeaseMilliseconds, action: 'a timer tick can join the previous refresh instead of starting a new one' });
  }

  const hubInboxSettings = config.readHubInboxSettings(hubSettings);
  const gmailAdapter = createGmailAdapter(hubInboxSettings.accountAlias, hubInboxSettings.addresses);
  const hubSlackSettings = config.readHubSlackSettings(hubSettings);
  const slackAdapter = createSlackAdapter(hubSlackSettings, {
    readSlackWindow: () => pickSlackWindow(hubStore.listRunsWithSourceSince(slackAdapter.source, new Date(Date.now() - slackWatermarkLookbackMilliseconds).toISOString()), slackAdapter.source),
    retentionDays: hubSettings.retentionDays,
  });
  diagnostics.log('hub_slack_adapter', { source: slackAdapter.source, channelCount: hubSlackSettings.channels.length, callCount: baseSlackCallCount + hubSlackSettings.channels.length });
  const isHubSummaryOff = process.env.AIHUB_HUB_SUMMARY === 'off';
  const fakeSummaryFixturePath = process.env.AIHUB_HUB_FAKE_SUMMARY_FIXTURE;
  diagnostics.log('hub_summary_mode', { isHubSummaryOff, isStubbed: fakeClaudePath !== undefined, fakeSummaryFixturePath: fakeSummaryFixturePath ?? null, source: gmailAdapter.source });
  const listStoryIds = async () => (await stories.listStories()).map(story => story.id);
  hubRefresh = createHubRefresh({
    manualFloorMinutes: defaultManualFloorMinutes,
    listStoryIds,
    store: hubStoreHolder.store,
    adapters: [calendarAdapter, meetingHistoryAdapter, gmailAdapter, slackAdapter],
    runConnector: async ({ calls, runId, stage, cuts }) => {
      if (fakeClaudePath !== undefined) {
        return connectorRun({ calls, runId, stage, cuts, executable: process.execPath, executableArgs: [fakeClaudePath] });
      }

      const defaultTool = config.readDefaultChatTool((await config.readConfig()).config);
      if (hasDirectConnectorCredentials() || defaultTool === 'agy') {
        return directConnectorRun({ calls, runId, stage });
      }

      let executable: string;
      try {
        executable = claudeExecutablePath();
      } catch {
        throw new Error('claude_not_resolved');
      }

      return connectorRun({ calls, runId, stage, cuts, executable });
    },
    readSettings: readHubSettingsNow,
    port,
    pid: process.pid,
    now: () => new Date(),
    leaseMilliseconds: hubLeaseMilliseconds,
    summarize: async ({ runId, startedAt, retentionDays }) => {
      if (isHubSummaryOff) {
        diagnostics.log('hub_summary_skipped', { runId, reason: 'AIHUB_HUB_SUMMARY is off' });
        return { costUsd: 0 };
      }

      if (fakeClaudePath !== undefined && fakeSummaryFixturePath === undefined) {
        diagnostics.log('hub_summary_skipped', { runId, reason: 'AIHUB_HUB_FAKE_CLAUDE is set without AIHUB_HUB_FAKE_SUMMARY_FIXTURE, so no real summary run may start' });
        return { costUsd: 0 };
      }

      const storyIdPatternText = config.readHubLinksSettings(await readHubSettingsNow()).storyIdPattern;
      return runInboxSummary({
        store: hubStore,
        sources: [gmailAdapter.source, slackAdapter.source],
        runId,
        seenAt: startedAt,
        retentionDays,
        runSummary: async prompt => {
          if (fakeClaudePath !== undefined && fakeSummaryFixturePath !== undefined) {
            return answerRun({ prompt, runId, executable: process.execPath, executableArgs: [fakeClaudePath], extraEnv: { AIHUB_FAKE_CLAUDE_FIXTURE: fakeSummaryFixturePath } });
          }

          const defaultTool = config.readDefaultChatTool((await config.readConfig()).config);
          if (defaultTool === 'agy') {
            return answerRunWithAgy({ prompt, runId, executable: agyDirectCommand([]).file });
          }

          return answerRun({ prompt, runId, executable: claudeExecutablePath() });
        },
        listOpenStoryIds: async () => (await stories.listStories()).filter(story => !story.isDone).map(story => story.id),
        listStoryIds,
        storyIdPattern: storyIdPatternText === undefined ? undefined : new RegExp(storyIdPatternText, 'gi'),
      });
    },
  });
}

const hubRoutesOptions = {
  storeHolder: hubStoreHolder,
  hubRefresh,
  readSettings: readHubSettingsNow,
  readOpenEvents: async () => {
    await notifier.runPassIfStale(mcp.agentCommsStore);
    return notifier.listOpenEventsNow();
  },
};
registerHubRoutes(app, hubRoutesOptions);
const hubChatsFolder = join(repoFolder, 'data', 'hub-chats');
const hubLaunchers = createHubLaunchers({ fakeLaunchPath: process.env.AIHUB_HUB_FAKE_LAUNCH, readDefaultChatTool: async () => config.readDefaultChatTool((await config.readConfig()).config) });
registerHubActionRoutes(app, { storeHolder: hubStoreHolder, chatsFolder: hubChatsFolder, launchers: hubLaunchers, readStoryRoot: async () => (await config.readConfig()).config.storyRoots[0] });
registerLedgerRoutes(app, { readConfig: async () => (await config.readConfig()).config });
const needsStore = createNeedsStore({ dataFolder: join(repoFolder, 'data'), port });
const needsHandlers = registerNeedsRoutes(app, {
  listStories: () => stories.listStories(),
  listRequests: storyRef => mcp.agentCommsStore.listRequests(storyRef),
  listAgents: story => mcp.agentCommsStore.listAgents(story),
  peekOrchestratorUnread: storyRef => mcp.agentCommsStore.peekUnread(storyRef, orchestratorName),
  readOpenEvents: async () => {
    await notifier.runPassIfStale(mcp.agentCommsStore);
    return notifier.listOpenEventsNow();
  },
  listNotifications: () => notifier.listNotifications(),
  listChats: () => hostedChats.listChats(),
  listRecords,
  listLiveSessionIds: async () => new Set((await listSessionsShared()).map(session => session.sessionId)),
  readSettings: readHubSettingsNow,
  hubStore: () => hubStoreHolder.store,
  needsStore,
}, {
  readItems: storyRef => mcp.agentCommsStore.readItems(storyRef),
  appendMessage: (storyRef, newItem) => mcp.agentCommsStore.appendItem(storyRef, newItem),
  resolveAsker: (story, agentId) => mcp.resolveLiveAgent(story, agentId),
  logRunEvent: async (storyRef, kind, fields) => {
    await logRunEvent(storyRef.folder, storyRef.story, 'aihub', kind, fields);
  },
});

const ledgerCountReader = createLedgerReader();
const uiHandlers = registerUiRoutes(app, {
  needsStore,
  readOpenGateCount: async () => {
    await notifier.runPassIfStale(mcp.agentCommsStore);
    return notifier.listOpenEventsNow().filter(event => event.kind === 'gate' || event.kind === 'request').length;
  },
  listStories: () => listStoriesShared(),
  readSessions: () => buildSessionsResponse(),
  readLedger: async () => ledgerCountReader.read(resolveLedgerFolder((await config.readConfig()).config)),
  readHubSources: async () => {
    const rawConfig = (await config.readConfig()).config;
    const hubSettings = config.readHubSettings(rawConfig);
    const store = hubStoreHolder.store;
    if (store === undefined || !hubSettings.isEnabled) {
      return { hub: undefined, inboxSource: undefined, slackSource: undefined };
    }

    return {
      hub: store,
      inboxSource: `gmail:${config.readHubInboxSettings(hubSettings).accountAlias}`,
      slackSource: rawConfig.hub?.slack === undefined ? undefined : `slack:${config.readHubSlackSettings(hubSettings).workspaceAlias}`,
    };
  },
  now: () => new Date(),
});

app.get('/api/agents', async (request, response) => {
  const storyId = request.query.story;
  if (typeof storyId !== 'string' || !stories.isStoryId(storyId)) {
    response.status(400).json({ error: 'Query story must match ^[a-z0-9][a-z0-9-]{0,63}$' });
    return;
  }

  if (!(await stories.listStories()).some(candidate => candidate.id === storyId)) {
    response.status(404).json({ error: missingStoryError });
    return;
  }

  response.json({ agents: await mcp.withProgressSummaries(await listAgentStatuses(storyId)) });
});

app.get('/api/agents/:id', async (request, response) => {
  if (!isAgentId(request.params.id)) {
    response.status(400).json({ error: agentIdError });
    return;
  }

  const status = await getAgentStatus(request.params.id);
  if (status === undefined) {
    response.status(404).json({ error: missingAgentError });
    return;
  }

  response.json({ ...status, isFinal: status.state !== 'running' });
});

app.get('/api/config', async (_request, response) => {
  const { config: currentConfig, isInvalid } = await config.readConfig();
  response.json({ ...currentConfig, slack: config.readSlackSettings(currentConfig), hub: config.readHubSettings(currentConfig), defaultChatTool: config.readDefaultChatTool(currentConfig), isInvalid });
});

app.put('/api/config', async (request, response) => {
  if (!config.isConfig(request.body)) {
    response.status(400).json({ error: 'Config must be { storyRoots: string[], prices: { <modelId>: { input, output, cacheWrite5m, cacheWrite1h, cacheRead } }, slack?: { isEnabled: boolean, target: Slack id like U0123ABC or empty when off, delaySeconds: 0 to 3600 }, hub?: { isEnabled: boolean, intervalMinutes: 5 to 720, retentionDays: 1 to 365, workHours: { days: non-empty list of Mon to Sun, start: HH:MM before end, end: HH:MM, timeZone: IANA zone like UTC }, inbox?: { accountAlias?: 1 to 16 lowercase letters and digits, addresses?: string[], trackerSenders?: string[], people?: string[], each list at most 200 entries of 3 to 254 characters containing @ }, slack?: { workspaceAlias?: 1 to 16 lowercase letters and digits, userId?: Slack user id like U0123ABC or empty, channels?: at most 10 unique channel names without #, each 1 to 80 lowercase letters, digits, dots, underscores or hyphens }, brief?: { isEnabled: boolean, time: HH:MM, days: non-empty list of Mon to Sun }, ledgerFolder?: absolute Windows folder path or empty, at most 1000 characters } with non-negative numbers' });
    return;
  }

  const diskRead = await config.readConfig();
  if (diskRead.isInvalid) {
    response.status(409).json({ error: 'The config file on disk is invalid; fix or delete it by hand before saving' });
    return;
  }

  await config.writeConfig(config.mergeConfigForSave(request.body, diskRead.config));
  const { config: currentConfig, isInvalid } = await config.readConfig();
  response.json({ ...currentConfig, slack: config.readSlackSettings(currentConfig), hub: config.readHubSettings(currentConfig), defaultChatTool: config.readDefaultChatTool(currentConfig), isInvalid });
});

app.get('/api/stories', async (_request, response) => {
  response.json(await listStoriesShared());
});

app.get('/api/stories/:story/findings', async (request, response) => {
  if (!stories.isStoryId(request.params.story)) {
    response.status(400).json({ error: storyIdError });
    return;
  }

  const findings = await stories.readFindings(request.params.story);
  if (findings === undefined) {
    response.status(404).json({ error: 'No findings.md for that story under a configured root' });
    return;
  }

  response.set('X-Content-Type-Options', 'nosniff').type('text/plain').send(findings);
});

interface InboxSelection {
  items: CommsItem[];
  droppedByAfterCount: number;
}

interface StoryLiveness {
  isAnyLive: boolean;
  runningRowCount: number;
  liveAgentId: string | null;
  liveReason: string | null;
  endedIdentities: { agentId: string; label: string; reason: string }[];
}

// The unread orchestrator items (from the read_inbox cursor), keeping only those after afterItemId in the journal.
async function selectInboxItems(storyRef: StoryRef, afterItemId: string | undefined): Promise<InboxSelection> {
  const unreadItems = await mcp.agentCommsStore.peekUnread(storyRef, orchestratorName);
  if (afterItemId === undefined || unreadItems.length === 0) {
    return { items: unreadItems, droppedByAfterCount: 0 };
  }

  const journalItems = await mcp.agentCommsStore.readItems(storyRef);
  const afterIndex = journalItems.findIndex(item => item.id === afterItemId);
  if (afterIndex === -1) {
    return { items: unreadItems, droppedByAfterCount: 0 };
  }

  const laterItemIds = new Set(journalItems.slice(afterIndex + 1).map(item => item.id));
  const items = unreadItems.filter(item => laterItemIds.has(item.id));
  return { items, droppedByAfterCount: unreadItems.length - items.length };
}

async function holdUntilInboxItems(storyRef: StoryRef, afterItemId: string | undefined, deadline: number, signal: AbortSignal): Promise<{ selection: InboxSelection; wakeCount: number }> {
  const subscription = mcp.agentCommsStore.subscribeRecipient(storyRef.story, orchestratorName);
  try {
    let selection = await selectInboxItems(storyRef, afterItemId);
    let wakeCount = 0;
    while (selection.items.length === 0 && !signal.aborted) {
      const remainingMilliseconds = deadline - performance.now();
      if (remainingMilliseconds <= 0) {
        break;
      }

      const outcome = await subscription.wait(remainingMilliseconds, signal);
      if (outcome === 'woken') {
        wakeCount += 1;
        selection = await selectInboxItems(storyRef, afterItemId);
      }
    }

    return { selection, wakeCount };
  } finally {
    subscription.close();
  }
}

// Whether any agent of the story is live, by the /live-agents rule: a running agent_status row, or an identity that
// passes checkLiveness. It stops at the first live answer, so a waiter's call does not check every identity.
async function readStoryLiveness(storyId: string): Promise<StoryLiveness> {
  const statuses = await listAgentStatuses(storyId);
  const runningRowCount = statuses.filter(status => status.state === 'running').length;
  if (runningRowCount > 0) {
    return { isAnyLive: true, runningRowCount, liveAgentId: null, liveReason: 'agent_status has a running row', endedIdentities: [] };
  }

  let uncachedRead: ReturnType<typeof listAgentStatuses> | undefined;
  const readStatuses = async (statusStoryId: string, isUncached?: boolean) => {
    if (isUncached !== true) {
      return statuses;
    }

    uncachedRead ??= listAgentStatuses(statusStoryId);
    return await uncachedRead;
  };
  const nowMilliseconds = Date.now();
  const endedIdentities: StoryLiveness['endedIdentities'] = [];
  for (const agent of await mcp.agentCommsStore.listAgents(storyId)) {
    const liveness = await checkLiveness(mcp.agentCommsStore, agent, readStatuses, nowMilliseconds);
    if (liveness.isLive) {
      return { isAnyLive: true, runningRowCount, liveAgentId: agent.agentId, liveReason: 'the identity passes checkLiveness (registry run running, linked subagent running, or registered and not linked for under 10 minutes)', endedIdentities: [] };
    }

    endedIdentities.push({ agentId: agent.agentId, label: agent.label, reason: liveness.reason });
  }

  return { isAnyLive: false, runningRowCount, liveAgentId: null, liveReason: null, endedIdentities };
}

app.get('/api/stories/:story/inbox', async (request, response) => {
  if (!stories.isStoryId(request.params.story)) {
    response.status(400).json({ error: storyIdError });
    return;
  }

  const story = (await stories.listStories()).find(candidate => candidate.id === request.params.story);
  if (story === undefined) {
    response.status(404).json({ error: missingStoryError });
    return;
  }

  const waitQuery = parseInboxWaitQuery(request.query);
  if ('error' in waitQuery) {
    response.status(400).json({ error: waitQuery.error });
    return;
  }

  const storyRef = { story: story.id, folder: join(story.root, story.id) };
  const serverCursorItemId = mcp.agentCommsStore.readLastReturnedItemId(story.id, orchestratorName);
  const afterItemId = waitQuery.afterItemId ?? serverCursorItemId;
  const afterSource = waitQuery.afterItemId !== undefined ? 'query' : serverCursorItemId !== undefined ? 'server cursor (the last item read_inbox returned)' : 'none';
  const abortController = new AbortController();
  response.on('close', () => {
    if (!response.writableFinished) {
      abortController.abort();
    }
  });

  const heldSince = performance.now();
  response.locals.longPollHeldSince = heldSince;
  const { selection, wakeCount } = await holdUntilInboxItems(storyRef, afterItemId, heldSince + waitQuery.waitSeconds * 1000, abortController.signal);
  const heldMilliseconds = Math.round(performance.now() - heldSince);
  response.locals.longPollHeldMilliseconds = heldMilliseconds;
  const waitFields = { story: story.id, waitSeconds: waitQuery.waitSeconds, afterItemId: afterItemId ?? null, afterSource, heldMilliseconds, wakeCount, droppedByAfterCount: selection.droppedByAfterCount };
  if (abortController.signal.aborted) {
    diagnostics.detail('story_inbox_wait_abandoned', { ...waitFields, meaning: 'the client closed the connection while the request was held; its waiter was removed and nothing was sent' });
    return;
  }

  const liveness = await readStoryLiveness(story.id);
  diagnostics.detail('story_inbox_answered', {
    ...waitFields,
    itemCount: selection.items.length,
    itemIds: selection.items.map(item => item.id),
    outcome: selection.items.length > 0 ? 'items' : 'timeout',
    ...liveness,
    meaning: 'the inbox route answered with the unread orchestrator items after afterItemId (held up to waitSeconds for a new item) and isAnyLive, by the same rule as /live-agents but stopping at the first live agent',
  });
  response.json({ items: selection.items, ...liveness, afterItemId: afterItemId ?? null, afterSource, heldMilliseconds, waitSeconds: waitQuery.waitSeconds });
});

app.get('/api/stories/:story/agent-inbox', mcp.handleAgentInbox);

app.get('/api/stories/:story/live-agents', async (request, response) => {
  if (!stories.isStoryId(request.params.story)) {
    response.status(400).json({ error: storyIdError });
    return;
  }

  const story = (await stories.listStories()).find(candidate => candidate.id === request.params.story);
  if (story === undefined) {
    response.status(404).json({ error: missingStoryError });
    return;
  }

  const statuses = await listAgentStatuses(story.id);
  const uncachedReadByStory = new Map<string, ReturnType<typeof listAgentStatuses>>();
  let uncachedReadRequestCount = 0;
  const readStatuses = async (storyId: string, isUncached?: boolean) => {
    if (isUncached !== true) {
      return statuses;
    }

    uncachedReadRequestCount += 1;
    let uncachedRead = uncachedReadByStory.get(storyId);
    if (uncachedRead === undefined) {
      uncachedRead = listAgentStatuses(storyId);
      uncachedReadByStory.set(storyId, uncachedRead);
    }

    return await uncachedRead;
  };
  const nowMilliseconds = Date.now();
  const identities = [];
  let rememberedEndedCount = 0;
  for (const agent of await mcp.agentCommsStore.listAgents(story.id)) {
    const liveness = await checkLiveness(mcp.agentCommsStore, agent, readStatuses, nowMilliseconds);
    let subagentId = agent.subagentId;
    let reason: string;
    if (!liveness.isLive) {
      reason = liveness.reason;
      rememberedEndedCount += liveness.isEndedRemembered === true ? 1 : 0;
    } else if (agent.kind !== 'subagent') {
      reason = 'the registry run is running';
    } else if (agent.subagentId === undefined && liveness.linkedSubagentId === undefined) {
      reason = 'registered, not linked yet, within 10 minutes of register_agent';
    } else {
      subagentId = liveness.linkedSubagentId ?? agent.subagentId;
      reason = 'the linked subagent is running';
    }

    identities.push({ agentId: agent.agentId, kind: agent.kind, role: agent.role, label: agent.label, registeredAt: agent.registeredAt, subagentId, isLive: liveness.isLive, reason });
  }

  const runningRows = statuses
    .filter(status => status.state === 'running')
    .map(status => ({ agentId: status.agentId, kind: status.kind, role: status.role, sessionId: status.sessionId, startedAt: status.startedAt, silentForSeconds: status.silentForSeconds }));
  const liveIdentityCount = identities.filter(identity => identity.isLive).length;
  const isAnyLive = liveIdentityCount > 0 || runningRows.length > 0;
  const checkedAt = new Date(nowMilliseconds).toISOString();
  diagnostics.detail('live_agents_checked', {
    story: story.id,
    isAnyLive,
    liveIdentityCount,
    identityCount: identities.length,
    endedIdentityCount: identities.length - liveIdentityCount,
    rememberedEndedCount,
    uncachedReadRequestCount,
    uncachedReadCount: uncachedReadByStory.size,
    runningRowCount: runningRows.length,
    liveIdentities: identities.filter(identity => identity.isLive),
    runningRows,
    meaning: 'an agent of the story is live when its identity passes the same liveness check as the agent tools (registry run running, linked subagent running, or registered and not linked for under 10 minutes), or when agent_status has a running row; ended identities are only counted here (the response lists them all), rememberedEndedCount of them were known ended from an earlier check, and the uncached status reads asked for in this request ran at most once per story',
  });
  response.json({ story: story.id, checkedAt, isAnyLive, liveIdentityCount, runningRowCount: runningRows.length, identities, runningRows });
});

app.get('/api/stories/:story/messages', async (request, response) => {
  if (!stories.isStoryId(request.params.story)) {
    response.status(400).json({ error: storyIdError });
    return;
  }

  const story = (await stories.listStories()).find(candidate => candidate.id === request.params.story);
  if (story === undefined) {
    response.status(404).json({ error: missingStoryError });
    return;
  }

  const storyRef = { story: story.id, folder: join(story.root, story.id) };
  const progressByAgentId = Object.fromEntries(mapProgressByRowId(await mcp.agentCommsStore.listAgents(story.id), await mcp.agentCommsStore.readProgress(story.id)));
  response.json({ items: await mcp.agentCommsStore.readItems(storyRef), requests: await mcp.agentCommsStore.listRequests(storyRef), progressByAgentId });
});

const answerHandler = createRequestAnswerHandler({
  listStories: () => stories.listStories(),
  store: mcp.agentCommsStore,
  rules: mcp.storyRuleStore,
  logRunEvent: async (storyRef, kind, fields) => {
    await logRunEvent(storyRef.folder, storyRef.story, 'aihub', kind, fields);
  },
});
app.post('/api/stories/:story/requests/:id/answer', answerHandler);

app.get('/api/stories/:story/runs', async (request, response) => {
  if (!stories.isStoryId(request.params.story)) {
    response.status(400).json({ error: storyIdError });
    return;
  }

  const story = (await stories.listStories()).find(candidate => candidate.id === request.params.story);
  if (story === undefined) {
    response.status(404).json({ error: missingStoryError });
    return;
  }

  const storyFolder = join(story.root, story.id);
  const runs = await readRunEvents(storyFolder);
  const cost = await readStoryCost({ id: story.id, folder: storyFolder }, runs.flatMap(run => run.events), story.session, (await config.readConfig()).config.prices);
  response.json({ runs, cost });
});

registerSpendRoutes(app, {
  listStories: () => stories.listStories(),
  readRunViews: storyFolder => readRunEvents(storyFolder),
  readTimeZone: async () => (await readHubSettingsNow()).workHours.timeZone,
  readAgentCost: async (agentId, event) => await readAgentCost(agentId, event, (await config.readConfig()).config.prices),
  readSessionCost: async sessionId => await readSessionCost(sessionId, (await config.readConfig()).config.prices),
  listFetchRuns: () => hubStoreHolder.store?.listRuns(fetchRunReadLimit) ?? [],
  now: () => new Date(),
});

registerSessionCostRoutes(app, { readPrices: async () => (await config.readConfig()).config.prices });

const buildSessionsResponse = createSharedMemo('sessions', () => buildSessionsResponseFresh(), sharedReadMilliseconds);

app.get('/api/sessions', async (_request, response) => {
  response.json(await buildSessionsResponse());
});

async function buildSessionsResponseFresh() {
  const sessionLists = await Promise.all(sources.map(source => (source === claudeSource ? listSessionsShared() : source.listSessions())));
  const allSessions = sessionLists.flat();
  const storyList = await listStoriesShared();
  const registryRecords = listRecords();

  const runnerChildPids = new Map<number, string>();
  const runningRunKeys = new Set<string>();
  for (const record of registryRecords.filter(candidate => candidate.state === 'running' && candidate.kind === 'headless' && candidate.tool === 'claude')) {
    const runKey = `${record.agentId}|${record.runnerSpawnedAt ?? record.startedAt}|${record.restartCount}`;
    runningRunKeys.add(runKey);
    const cachedChildPid = runnerChildPidsByRunKey.get(runKey);
    if (cachedChildPid !== undefined) {
      runnerChildPids.set(cachedChildPid, record.agentId);
      continue;
    }

    const agentFolder = await findAgentFolder(record, storyList);
    if (agentFolder === undefined) {
      continue;
    }

    const childPid = await readRunnerChildPid(record, agentFolder);
    if (typeof childPid === 'number') {
      runnerChildPidsByRunKey.set(runKey, childPid);
      diagnostics.detail('runner_child_pid_cached', { agentId: record.agentId, runKey, childPid, agentFolder, meaning: 'pid.json is not read again for this run; the cache entry is dropped once the record stops running' });
      runnerChildPids.set(childPid, record.agentId);
    }
  }

  for (const runKey of runnerChildPidsByRunKey.keys()) {
    if (!runningRunKeys.has(runKey)) {
      runnerChildPidsByRunKey.delete(runKey);
    }
  }

  const sessions: SessionSummary[] = [];
  const headlessSessions: SessionSummary[] = [];
  for (const session of allSessions) {
    if (session.entrypoint !== 'sdk-cli') {
      sessions.push(session);
      continue;
    }

    const launchingAgentId = runnerChildPids.get(session.pid);
    if (launchingAgentId === undefined) {
      headlessSessions.push(session);
      logOnce(`headless-group:${session.sessionId}`, 'session_placed_in_headless_group', { sessionPid: session.pid, sessionId: session.sessionId, entrypoint: session.entrypoint, cwd: session.cwd, reason: 'no running registry record has this pid as its tool pid' });
    } else {
      logOnce(`headless-run:${session.sessionId}`, 'session_matched_registry_run', { sessionPid: session.pid, sessionId: session.sessionId, entrypoint: session.entrypoint, matchedAgentId: launchingAgentId, reason: 'the pid is the tool pid of a running registry record, so it shows as that run card' }, false);
    }
  }

  const terminalList = terminals.list();
  const hostedTerminals = new Map(
    terminalList
      .filter(isChatTerminal)
      .map(terminal => [terminal.pid, terminal]),
  );
  const hostedChatsByPid = new Map(hostedChats.listEntries().map(entry => [entry.pid, entry]));
  const sessionViews: SessionView[] = sessions.map(session => {
    const hostedChat = hostedChatsByPid.get(session.pid);
    return {
      ...session,
      isHosted: hostedTerminals.has(session.pid),
      ...(hostedChat?.parentSessionId === undefined ? {} : { parentSessionId: hostedChat.parentSessionId }),
    };
  });
  const sessionPids = new Set(sessions.map(session => session.pid));
  for (const terminal of hostedTerminals.values()) {
    const hostedChat = hostedChatsByPid.get(terminal.pid);
    if (!sessionPids.has(terminal.pid) && hostedChats.isHostedTerminalVisibleInSessions(terminal, hostedChat)) {
      sessionViews.push({
        tool: terminal.kind,
        pid: terminal.pid,
        sessionId: hostedChat?.sessionId ?? '',
        name: `${terminal.kind} · ${basename(terminal.cwd)}`,
        cwd: terminal.cwd,
        startedAt: terminal.startedAt,
        status: 'idle',
        agents: [],
        isHosted: true,
        ...(hostedChat?.parentSessionId === undefined ? {} : { parentSessionId: hostedChat.parentSessionId }),
      });
    }
  }

  const terminalPidsByAgentId = new Map(
    terminalList
      .filter(terminal => terminal.agentId !== undefined)
      .map(terminal => [terminal.agentId, terminal.pid]),
  );
  const progressWindowStartMilliseconds = Date.now() - progressSummaryWindowMilliseconds;
  const recentRuns: RunCard[] = [];
  const olderRuns: RunCard[] = [];
  for (const record of registryRecords) {
    const runCard: RunCard = {
      ...recordToStatus(record),
      terminalPid: record.state === 'running' ? terminalPidsByAgentId.get(record.agentId) : undefined,
      tokens: record.tokens,
      costUsd: record.costUsd,
    };
    if (record.state === 'running' || Date.parse(record.finishedAt ?? record.lastActivityAt) >= progressWindowStartMilliseconds) {
      recentRuns.push(runCard);
    } else {
      olderRuns.push(runCard);
    }
  }

  const runs: RunCard[] = [...(await mcp.withProgressSummaries(recentRuns)), ...olderRuns]
    .sort((leftRun, rightRun) => Date.parse(rightRun.startedAt) - Date.parse(leftRun.startedAt));

  return { sessions: sessionViews, runs, headless: headlessSessions };
}

function readResolveQuery(query: express.Request['query']): ResolveQuery | string {
  const given = (['story', 'name', 'id'] as const).filter(kind => typeof query[kind] === 'string' && query[kind] !== '');
  if (given.length !== 1) {
    return 'Give exactly one of ?story=, ?name= or ?id=.';
  }

  const kind = given[0];
  const value = String(query[kind]);
  if (kind === 'story' && !stories.isStoryId(value)) {
    return storyIdError;
  }

  if (kind === 'id' && !sessionIdPattern.test(value)) {
    return 'The session id is not a UUID.';
  }

  if (kind === 'name' && value.trim() === '') {
    // A48: a blank name would trim to '' and contain-match every live session.
    return `The name is blank (only whitespace, ${value.length} characters); give some text to look for.`;
  }

  if (kind === 'name' && value.length > maxNameQueryLength) {
    return `The name must be at most ${maxNameQueryLength} characters.`;
  }

  return { kind, value };
}

// A48: a session asks for another session's id (by story, name or id) so its notice names the exact session.
app.get('/api/sessions/resolve', async (request, response) => {
  const query = readResolveQuery(request.query);
  if (typeof query === 'string') {
    diagnostics.log('session_resolve_refused', { query: request.query, reason: query });
    response.status(400).json({ error: query });
    return;
  }

  const matches = resolveSessions(query, await listSessionsShared(), await stories.listStories(), hostedChats.listEntries());
  diagnostics.log('session_resolved', {
    kind: query.kind,
    value: query.value,
    matchCount: matches.length,
    matches: matches.map(match => ({ sessionId: match.sessionId, matchedBy: match.matchedBy, story: match.story, peerName: match.peerName, isLive: match.isLive, hostedState: match.hostedState })),
    meaning: 'story = state.md Session: line, then hosted chats launched for the story; name = live sessions whose title or peer name equals the text, else contains it; id = a known session',
  });
  response.json({ query, matches });
});

app.get('/api/sessions/:sessionId/inbox', mcp.handleSessionInbox);

app.get('/api/sessions/:sessionId/run', async (request, response) => {
  if (!isAgentId(request.params.sessionId)) {
    response.status(400).json({ error: 'Session id must match ^[A-Za-z0-9-]{1,64}$' });
    return;
  }

  response.json(await readClaudeRunDetail(request.params.sessionId));
});

app.get('/api/agents/:id/run', async (request, response) => {
  if (!isAgentId(request.params.id)) {
    response.status(400).json({ error: agentIdError });
    return;
  }

  const record = getRecord(request.params.id);
  if (record === undefined) {
    response.status(404).json({ error: missingAgentError });
    return;
  }

  let detail: RunDetail = { transcript: emptyTranscript, tokens: record.tokens, costUsd: record.costUsd };
  if (record.tool === 'agy' && record.conversationId !== undefined && !isConversationId(record.conversationId)) {
    warnOnce(`bad-conversation-id:${record.agentId}`, 'agent_conversation_id_invalid', { agentId: record.agentId, conversationId: String(record.conversationId), reason: 'the registry record has a conversationId that is not a UUID', action: 'the run detail for this card is empty; the rest of the response is unaffected' });
  } else if (record.tool === 'agy' && record.conversationId !== undefined) {
    detail = { transcript: await readConversationTranscript(record.conversationId), tokens: record.tokens, costUsd: record.costUsd };
    logOnce(`run-detail:${record.agentId}:${record.conversationId}`, 'run_detail_resolved', { agentId: record.agentId, tool: record.tool, state: record.state, conversationId: record.conversationId, transcriptPath: agyTranscriptPath(record.conversationId), entryCount: detail.transcript.entries.length });
  } else if (record.tool === 'claude' && record.kind === 'headless') {
    const sessionId = await findClaudeRunSessionId(record);
    if (sessionId !== undefined) {
      const claudeDetail = await readClaudeRunDetail(sessionId);
      detail = { transcript: claudeDetail.transcript, tokens: record.tokens ?? claudeDetail.tokens, costUsd: record.costUsd ?? claudeDetail.costUsd };
      logOnce(`run-detail:${record.agentId}:${sessionId}`, 'run_detail_resolved', { agentId: record.agentId, tool: record.tool, state: record.state, claudeSessionId: sessionId, entryCount: detail.transcript.entries.length });
    }
  }

  response.json(detail);
});

async function readTerminalDefaults(): Promise<TerminalDefaults> {
  const runningTerminals = terminals.list();
  const runningShell = runningTerminals.find(terminal => terminal.kind === 'shell');
  const { config: currentConfig } = await config.readConfig();
  const defaultFolder = runningShell?.cwd ?? '';
  const liveChatFolders = runningTerminals.filter(terminal => terminal.kind === 'claude' || terminal.kind === 'agy').map(terminal => terminal.cwd);
  const folders = [...new Set([defaultFolder, ...liveChatFolders].filter(folder => folder !== ''))].slice(0, 8);
  return { defaultFolder, defaultChatTool: config.readDefaultChatTool(currentConfig), folders };
}

async function launchChatTerminal(input: CreateTerminalInput): Promise<CreateTerminalResult> {
  const cwd = input.cwd;
  if (typeof cwd !== 'string') {
    return { status: 400, error: notDirectoryError };
  }

  const requestedTool = input.tool ?? claudeSource.tool;
  const source = typeof requestedTool === 'string' ? sources.find(candidate => candidate.tool === requestedTool) : undefined;
  if (source === undefined) {
    return { status: 400, error: 'unknown tool' };
  }

  if (!(await pathExists(cwd))) {
    if (!input.shouldCreate) {
      return { status: 404, error: missingFolderError };
    }

    if (input.canProceed !== undefined && !input.canProceed()) {
      return { status: 403, error: 'remote_terminal_needs_unlock' };
    }

    await mkdir(cwd, { recursive: true });
  }

  if (!(await isDirectoryPath(cwd))) {
    return { status: 400, error: notDirectoryError };
  }

  if (input.canProceed !== undefined && !input.canProceed()) {
    return { status: 403, error: 'remote_terminal_needs_unlock' };
  }

  diagnostics.detail('new_chat_tool_chosen', { tool: source.tool, cwd, isHostedChat: true, meaning: 'claude and agy chats are both tracked as hosted chats' });
  const terminal = await terminals.launch(source.newChatCommand([]), cwd, source.tool, hostedChats.launchOptions());
  await hostedChats.track(terminal, {});
  return { pid: terminal.pid, tool: source.tool, cwd };
}

app.get('/api/terminals/defaults', async (_request, response) => {
  response.json(await readTerminalDefaults());
});

app.post('/api/terminals', async (request, response) => {
  const body = typeof request.body === 'object' && request.body !== null && !Array.isArray(request.body) ? request.body as Record<string, unknown> : {};
  if (typeof body.cwd !== 'string') {
    response.status(400).json({ error: notDirectoryError });
    return;
  }

  const result = await launchChatTerminal({ cwd: body.cwd, tool: body.tool, shouldCreate: body.shouldCreate === true });
  if ('error' in result) {
    response.status(result.status).json({ error: result.error });
    return;
  }

  response.json({ pid: result.pid });
});

app.get('/api/shell', (_request, response) => {
  const runningShell = terminals
    .list()
    .find(terminal => terminal.kind === 'shell');
  if (runningShell === undefined) {
    diagnostics.detail('shell_cwd_read', { isShellRunning: false, meaning: 'no AiHub shell is open, so New chat falls back to the last folder used' });
    response.json({});
    return;
  }

  diagnostics.detail('shell_cwd_read', { isShellRunning: true, ptyPid: runningShell.pid, cwd: runningShell.cwd, cwdSource: 'the last OSC 7 report from the shell prompt, or the launch folder before the first prompt' });
  response.json({ pid: runningShell.pid, cwd: runningShell.cwd });
});

app.post('/api/shell', async (request, response) => {
  const runningShell = terminals
    .list()
    .find(terminal => terminal.kind === 'shell');
  if (runningShell !== undefined) {
    response.json({ pid: runningShell.pid });
    return;
  }

  const requestedCwd = request.body.cwd;
  const cwd = typeof requestedCwd === 'string' && await pathExists(requestedCwd) ? requestedCwd : homedir();
  if (shellPath === undefined || !(await pathExists(shellPath))) {
    const startedAt = performance.now();
    const previousPath = shellPath;
    const { stdout } = await execFileAsync('where.exe', [shellToolName], { encoding: 'utf8' });
    shellPath = stdout.split(/\r?\n/)[0];
    diagnostics.log('executable_resolved', { tool: shellToolName, path: shellPath, previousPath: previousPath ?? null, reason: previousPath === undefined ? 'first AiHub shell of this process' : `the cached path ${previousPath} no longer exists`, lookupMilliseconds: Math.round(performance.now() - startedAt) });
  }

  const encodedShim = Buffer.from(`${shellShim}\n${cwdReportShim}`, 'utf16le').toString('base64');
  const terminal = await terminals.launch({ file: shellPath, args: ['-NoLogo', '-NoExit', '-EncodedCommand', encodedShim] }, cwd, 'shell');
  response.json({ pid: terminal.pid });
});

app.post('/api/launch', async (request, response) => {
  const source = sources.find(candidate => candidate.tool === request.body.tool);
  if (source === undefined) {
    response.status(400).json({ error: 'unknown tool' });
    return;
  }

  const cwd = request.body.cwd;
  if (typeof cwd !== 'string' || !(await isDirectoryPath(cwd))) {
    response.status(400).json({ error: notDirectoryError });
    return;
  }

  const args = Array.isArray(request.body.args) ? request.body.args.map(String) : [];
  const terminal = await terminals.launch(source.newChatCommand(args), cwd, source.tool, hostedChats.launchOptions());
  await hostedChats.track(terminal, {});
  terminals.requestFocus(terminal.pid);
  response.json({ pid: terminal.pid });
});

app.get('/api/focus', (_request, response) => {
  response.json(terminals.readFocusRequest());
});

// The UI reports its focus decision here so it lands in the server log next to session_focus_requested.
app.post('/api/focus/decision', (request, response) => {
  const { sequence, newPid, origin, creatorSessionId, creatorPids, viewedPid, isShowingStories, isFocused, reason } = request.body;
  diagnostics.detail('session_focus_decided', { sequence, newPid, origin, creatorSessionId, creatorPids, viewedPid, isShowingStories, isFocused, reason });
  response.json({ ok: true });
});

app.post('/api/terminals/resume', async (request, response) => {
  if (isPidAlive(request.body.pid)) {
    response.status(409).json({ error: 'The original chat is still running. Close it first.' });
    return;
  }

  const cwd = request.body.cwd;
  if (typeof cwd !== 'string' || !(await isDirectoryPath(cwd))) {
    response.status(400).json({ error: notDirectoryError });
    return;
  }

  const requestedTool = readRequestedTool(request.body.tool);
  if (requestedTool === 'invalid') {
    diagnostics.log('terminal_resume_rejected', { reason: 'unknown_tool', tool: request.body.tool, pid: request.body.pid, cwd });
    response.status(400).json({ error: 'unknown tool' });
    return;
  }

  const source = requestedTool === 'agy' ? agySource : claudeSource;
  const sessionId = request.body.sessionId;
  const isIdValid = typeof sessionId === 'string' && (source.tool === 'agy' ? isConversationId(sessionId) : sessionIdPattern.test(sessionId));
  if (!isIdValid) {
    diagnostics.log('terminal_resume_rejected', { reason: 'bad_session_id', tool: source.tool, sessionId: typeof sessionId === 'string' ? sessionId : null, pid: request.body.pid, cwd });
    response.status(400).json({ error: source.tool === 'agy' ? 'The conversation id is not valid.' : 'The session id is not a UUID.' });
    return;
  }

  if (isInsideChatsFolder(hubChatsFolder, request.body.cwd)) {
    response.status(409).json({ error: 'A Draft reply chat cannot be resumed without its hook; open a new one from the item.' });
    return;
  }

  const command = source.resumeCommand(sessionId);
  const terminal = await terminals.launch(command, request.body.cwd, source.tool, hostedChats.launchOptions());
  diagnostics.log('terminal_resume_launched', { tool: source.tool, toolSource: requestedTool === undefined ? 'default_claude' : 'request', sessionId, previousPid: request.body.pid, pid: terminal.pid, cwd, argv: [command.file, ...command.args] });
  await hostedChats.track(terminal, { sessionId });
  response.json({ pid: terminal.pid });
});

app.delete('/api/terminals/:pid', (request, response) => {
  const pid = Number(request.params.pid);
  if (!terminals.list().some(terminal => terminal.pid === pid)) {
    response.status(404).json({ error: 'No hosted terminal with that pid' });
    return;
  }

  void terminals.kill(pid, 'DELETE /api/terminals', 'user_close');
  response.json({ isClosing: true });
});

app.get('/api/notifications', async (_request, response) => {
  await notifier.runPassIfStale(mcp.agentCommsStore);
  response.json({ notifications: notifier.listNotifications() });
});

const todaySummaryDeps: TodaySummaryDeps = {
  readSettings: readHubSettingsNow,
  readNextMeeting: afterIso => hubStoreHolder.store?.readNextItem(calendarSource, afterIso),
  countNewAsks: () => hubStoreHolder.store?.countNewAsks() ?? [],
  listNewAsks: (source, limit) => hubStoreHolder.store?.listItems({ source, state: 'new', kind: 'ask', limit }) ?? [],
  readOpenEvents: async () => {
    await notifier.runPassIfStale(mcp.agentCommsStore);
    return notifier.listOpenEventsNow();
  },
  listStories: () => stories.listStories(),
  listLiveSessionIds: async () => new Set((await listSessionsShared()).map(session => session.sessionId)),
  listRunningAgentStoryIds: () => new Set(listRecords().filter(record => record.state === 'running').map(record => record.story)),
  readRunViews: storyFolder => readRunEvents(storyFolder),
  readPrices: async () => (await config.readConfig()).config.prices,
  readStoryCostUsd: async (story, runEvents, prices) => (await readStoryCost({ id: story.id, folder: join(story.root, story.id) }, runEvents, story.session, prices)).costUsd,
  readAgentCost: async (agentId, event, prices) => await readAgentCost(agentId, event, prices),
};

registerDayPlanRoutes(app, { storeHolder: hubStoreHolder, readSettings: readHubSettingsNow, readTodaySummary: () => buildTodaySummary(todaySummaryDeps, new Date()) });

app.get('/api/today', async (_request, response) => {
  response.json(await buildTodaySummary(todaySummaryDeps, new Date()));
});

app.get('/api/today/counts', async (_request, response) => {
  await notifier.runPassIfStale(mcp.agentCommsStore);
  response.json({ openGates: notifier.listOpenEventsNow().filter(event => event.kind === 'gate' || event.kind === 'request').length });
});

app.get('/api/hosted-chats', async (_request, response) => {
  response.json({ chats: await hostedChats.listChats() });
});

const factoryController = registerFactoryRoutes(app, {
  foremanLog: mcp.foremanLogStore,
  agentComms: mcp.agentCommsStore,
  listStories: () => listStoriesShared(),
  isLocalRequest,
  launchForeman: async ({ tool, cwd, prompt }) => {
    const source = sources.find(candidate => candidate.tool === tool);
    if (source === undefined) {
      throw new Error(unknownToolError);
    }

    if (tool === 'claude') {
      const sessionId = randomUUID();
      const terminal = await terminals.launch(source.newChatCommand(buildClaudeStartArgs(sessionId, prompt)), cwd, 'claude', hostedChats.launchOptions());
      await hostedChats.track(terminal, { sessionId, isForeman: true });
      terminals.requestFocus(terminal.pid);
      return { pid: terminal.pid, sessionId, tool: 'claude', cwd };
    }

    const terminal = await terminals.launch(source.newChatCommand(['-i', prompt]), cwd, 'agy', hostedChats.launchOptions());
    await hostedChats.track(terminal, { isForeman: true });
    terminals.requestFocus(terminal.pid);
    return { pid: terminal.pid, tool: 'agy', cwd };
  },
});

let lastUnreadFailure: string | undefined;
startLiveEvents({
  startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
  readTopics: {
    stories: () => listStoriesShared(),
    notifications: async () => {
      await notifier.runPassIfStale(mcp.agentCommsStore);
      return { notifications: notifier.listNotifications() };
    },
    sessions: () => buildSessionsResponse(),
    chats: async () => ({ chats: await hostedChats.listChats() }),
    focus: async () => terminals.readFocusRequest(),
    counts: async () => {
      await notifier.runPassIfStale(mcp.agentCommsStore);
      const openGates = notifier.listOpenEventsNow().filter(event => event.kind === 'gate' || event.kind === 'request').length;
      const store = hubStoreHolder.store;
      const newAsks = store === undefined || !(await readHubSettingsNow()).isEnabled ? [] : store.countNewAsks();
      try {
        const unread = await uiHandlers.readUnreadCounts();
        lastUnreadFailure = undefined;
        return { openGates, newAsks, unread };
      } catch (error) {
        if (lastUnreadFailure !== String(error)) {
          lastUnreadFailure = String(error);
          diagnostics.warn('unread_counts_failed', { failure: String(error), stack: error instanceof Error ? error.stack : undefined, action: 'the counts topic goes out without unread, so the rail keeps its last unread counts until a read succeeds' });
        }

        return { openGates, newAsks };
      }
    },
    hub: async () => hubStoreHolder.store?.readChangeStamp() ?? null,
    needs: async () => {
      const { generatedAt: _generatedAt, ...stableNeeds } = await buildNeedsResponse();
      return stableNeeds;
    },
    factory: () => factoryController.readFactoryOverview(),
  },
});
registerEventRoutes(app);

const remoteStartConfig = (await config.readConfig()).config;
const remoteSettings = config.readRemoteSettings(remoteStartConfig, port);
const remoteDeviceStore = createDeviceStore(join(repoFolder, 'data', `remote-devices-${port}.json`), { removePush: (deviceId, reason) => remotePush?.remove(deviceId, reason) ?? Promise.resolve(false) });
const remotePairing = createPairing({ deviceStore: remoteDeviceStore });
const remotePush = remoteSettings === undefined ? undefined : createPushStore({ keysPath: join(repoFolder, 'data', `push-keys-${port}.json`), subscriptionsPath: join(repoFolder, 'data', `push-subscriptions-${port}.json`), host: remoteSettings.host });
const remoteListenerState: RemoteListenerState = { isListening: false, reason: remoteSettings === undefined ? 'no_config' : webMode === 'dist' ? 'starting' : 'web_mode_dev' };
if (remotePush !== undefined) {
  announcePushSenderMode();
  notifier.setPushChannel({
    readChannel: () => {
      const reading = readChannel({ remote: remoteSettings, subscriptionCount: remotePush.list().length });
      if (reading.channel === 'push' && !remoteListenerState.isListening) {
        return { channel: 'slack', subscriptions: reading.subscriptions, reason: 'remote_listener_not_listening' };
      }

      return reading;
    },
    planPush,
    sendPush: async payload => {
      let needsCount = payload.count;
      try {
        needsCount = (await buildNeedsResponse()).needs.length;
      } catch (error) {
        console.warn(`AiHub push: the Needs count could not be read (${String(error)}), so the push carries the open event count ${payload.count}`);
      }

      const deliveries: PushDelivery[] = [];
      for (const subscription of remotePush.list()) {
        deliveries.push({ deviceId: subscription.deviceId, endpointHost: readEndpointHost(subscription.endpoint), outcome: await sendPush(remotePush, subscription, { ...payload, count: needsCount }) });
      }

      return deliveries;
    },
    readPresence: () => ({ isDeskPresent: isClientPresent(60000), anyClientLastSeenAt: readClientLastSeenAt()?.toISOString() }),
  });
}

registerRemoteDeskRoutes(app, { settings: remoteSettings, readListenerState: () => remoteListenerState, deviceStore: remoteDeviceStore, pairing: remotePairing, push: remotePush, readChannel: () => readChannel({ remote: remoteSettings, subscriptionCount: remotePush?.list().length ?? 0 }) });

app.post('/api/hosted-chats/:sessionId/resume', async (request, response) => {
  const sessionId = request.params.sessionId;
  if (!sessionIdPattern.test(sessionId)) {
    response.status(400).json({ error: 'The session id is not a UUID.' });
    return;
  }

  const entry = hostedChats.findChat(sessionId);
  if (entry === undefined) {
    response.status(404).json({ error: 'No remembered hosted chat with that session id' });
    return;
  }

  const isLive = await hostedChats.isEntrySessionLive(entry);
  if (entry.state !== 'lost' || isLive) {
    response.status(409).json({ error: 'The chat is not lost, so there is nothing to resume.' });
    return;
  }

  if (!(await isDirectoryPath(entry.cwd))) {
    response.status(400).json({ error: notDirectoryError });
    return;
  }

  if (!(await hostedChats.hasEntryTranscript(entry))) {
    response.status(409).json({ error: `No transcript was found for session ${sessionId}, so it cannot be resumed. Dismiss the row.` });
    return;
  }

  if (hostedChats.findChat(sessionId) !== entry || entry.state !== 'lost') {
    response.status(409).json({ error: 'The chat is not lost, so there is nothing to resume.' });
    return;
  }

  try {
    response.json({ pid: await hostedChats.resumeLost(entry) });
  } catch (error) {
    response.status(500).json({ error: String(error) });
  }
});

app.delete('/api/hosted-chats/:sessionId', async (request, response) => {
  const entry = hostedChats.findChat(request.params.sessionId);
  if (entry === undefined || entry.state !== 'lost') {
    response.status(409).json({ error: 'Only a lost chat can be dismissed.' });
    return;
  }

  await hostedChats.dismissLost(entry);
  response.json({ ok: true });
});

type TranscriptRouteKind = 'session' | 'agent';
type TranscriptAnswerKind = 'full' | 'changed' | 'unchanged';

const emptyTranscriptAnswerCounts = (): Record<TranscriptAnswerKind, number> => ({ full: 0, changed: 0, unchanged: 0 });
let transcriptSummaryWindowStartedAt = Date.now();
let transcriptAnswerCounts: Record<TranscriptRouteKind, Record<TranscriptAnswerKind, number>> = { session: emptyTranscriptAnswerCounts(), agent: emptyTranscriptAnswerCounts() };
let transcriptFullBytes = 0;

function readSinceVersion(sinceValue: unknown): number | undefined {
  if (typeof sinceValue !== 'string' || sinceValue === '') {
    return undefined;
  }

  const sinceVersion = Number(sinceValue);
  return Number.isFinite(sinceVersion) ? sinceVersion : undefined;
}

function flushTranscriptSummary(): void {
  if (Date.now() - transcriptSummaryWindowStartedAt < diagnostics.summaryWindowMilliseconds()) {
    return;
  }

  diagnostics.detail('transcript_poll_summary', {
    windowSeconds: Math.round((Date.now() - transcriptSummaryWindowStartedAt) / 1000),
    configuredWindowMilliseconds: diagnostics.summaryWindowMilliseconds(),
    session: transcriptAnswerCounts.session,
    agent: transcriptAnswerCounts.agent,
    fullBytes: transcriptFullBytes,
    meaning: 'full = no ?since was sent; changed = ?since was sent but the version moved, so the whole view was sent; unchanged = ?since matched, so only {unchanged: true} was sent; fullBytes = JSON size of the full and changed answers',
  });
  transcriptSummaryWindowStartedAt = Date.now();
  transcriptAnswerCounts = { session: emptyTranscriptAnswerCounts(), agent: emptyTranscriptAnswerCounts() };
  transcriptFullBytes = 0;
}

function sendTranscript(response: express.Response, routeKind: TranscriptRouteKind, sinceValue: unknown, view: TranscriptView): void {
  const sinceVersion = readSinceVersion(sinceValue);
  if (sinceVersion !== undefined && sinceVersion === view.version) {
    transcriptAnswerCounts[routeKind].unchanged += 1;
    response.json({ unchanged: true, version: view.version });
  } else {
    const viewText = JSON.stringify(view);
    transcriptAnswerCounts[routeKind][sinceVersion === undefined ? 'full' : 'changed'] += 1;
    transcriptFullBytes += viewText.length;
    response.type('application/json').send(viewText);
  }

  flushTranscriptSummary();
}

app.get('/api/sessions/:sessionId/transcript', async (request, response) => {
  const sessionId = request.params.sessionId;
  const isAgy = isAgyConversation(sessionId);
  const source = isAgy ? agySource : claudeSource;
  logOnce(`transcript-source:${sessionId}:${source.tool}`, 'transcript_source_chosen', {
    sessionId,
    tool: source.tool,
    terminalPid: findAgyTerminalPid(sessionId) ?? null,
    reason: isAgy ? 'current or earlier conversation of a live agy terminal' : 'not an agy conversation, so claude',
  });
  sendTranscript(response, 'session', request.query.since, await source.readTranscript(sessionId));
});

app.get('/api/sessions/:sessionId/agents/:agentId/transcript', async (request, response) => {
  sendTranscript(response, 'agent', request.query.since, await claudeSource.readAgentTranscript(request.params.sessionId, request.params.agentId));
});

app.get('/api/status', (_request, response) => {
  response.json(mcp.readAiHubStatus());
});

app.get('/api/headless/running', (_request, response) => {
  const agents = listRunningHeadless().map(recordToStatus);
  response.json({ count: agents.length, agents });
});

app.delete('/api/agents/:id', async (request, response) => {
  if (!isAgentId(request.params.id)) {
    response.status(400).json({ error: agentIdError });
    return;
  }

  const record = getRecord(request.params.id);
  if (record === undefined) {
    response.status(404).json({ error: missingAgentError });
    return;
  }

  if (record.state !== 'running') {
    response.status(409).json({ error: `Agent is ${record.state}, not running` });
    return;
  }

  response.json(await killAgent(record.agentId, 'killed from the AiHub UI'));
});

app.post('/api/agents/:id/rerun', async (request, response) => {
  if (!isAgentId(request.params.id)) {
    response.status(400).json({ error: agentIdError });
    return;
  }

  const record = getRecord(request.params.id);
  if (record === undefined) {
    response.status(404).json({ error: missingAgentError });
    return;
  }

  if (record.state === 'running') {
    response.status(409).json({ error: 'Agent is still running' });
    return;
  }

  try {
    response.json(await rerunAgent(record.agentId));
  } catch (error) {
    const isRefused = error instanceof LaunchRefusedError;
    const message = error instanceof Error ? error.message : String(error);
    diagnostics.warn('agent_rerun_failed', { agentId: record.agentId, story: record.story, outputPath: record.outputPath, isRefused, reason: message, stack: error instanceof Error ? error.stack : undefined, action: 'the web page gets a JSON error instead of a 500 page' });
    response.status(isRefused ? 409 : 500).json({ error: message });
  }
});

app.post('/api/shutdown', (request, response) => {
  const isStoppingHeadless = request.query.stopHeadless === 'true';
  response.json({ isStopping: true, isStoppingHeadless });
  response.on('finish', () => void stopAll('POST /api/shutdown', isStoppingHeadless));
});

httpServer.on('upgrade', (request, socket, head) => {
  // Gates every upgrade, the Vite HMR socket in dev mode included: this listener is registered before Vite's, and a
  // destroyed socket leaves Vite nothing to accept.
  if (isRefusedAtDesk(request, 'websocket')) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
    return;
  }

  const url = new URL(request.url ?? '', `http://${request.headers.host}`);
  if (url.pathname !== '/pty') {
    if (webMode === 'dist') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
    }

    return;
  }

  const pid = Number(url.searchParams.get('pid'));
  if (!isLocalRequest(request) || !terminals.list().some(terminal => terminal.pid === pid)) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
    return;
  }

  ptyServer.handleUpgrade(request, socket, head, webSocket => terminals.attach(pid, webSocket));
});

process.on('SIGINT', () => void stopAll('SIGINT'));
process.on('SIGTERM', () => void stopAll('SIGTERM'));
process.on('SIGHUP', () => void stopAll('SIGHUP'));
process.on('exit', exitCode => {
  terminals.killAllSync(`process exit ${exitCode}`);
  mcp.agentCommsStore.flushSidecarSync(`process exit ${exitCode}`);
  diagnostics.stop(exitCode);
});

diagnostics.start(port, config.configPath);
diagnostics.log('web_mode', { webMode, isFromEnvironment: process.env.AIHUB_WEB !== undefined });
const webClientReady = registerWebClient(app, { mode: webMode, webRoot: join(import.meta.dirname, '..', 'web'), distFolder: join(repoFolder, 'dist', 'web'), port, httpServer, repoFolder });
terminals.onTerminalExit(exit => {
  void mcp.foremanLogStore.handleTerminalExit(exit.pid, exit.cause);
});
hostedChats.onSessionBound(bound => {
  mcp.foremanLogStore.reconcileChildLink(bound.pid, bound.sessionId).catch(error => {
    diagnostics.warn('foreman_child_reconcile_failed', { pid: bound.pid, sessionId: bound.sessionId, reason: String(error), action: 'the pending-pid link was left unchanged' });
  });
});
await Promise.all([hostedChats.loadChats(), mcp.foremanLogStore.load(), resolveClaudeExecutable('startup'), lookUpAgyExecutable('startup')]);
if (hubStoreHolder.store !== undefined && hubRefresh !== undefined) {
  startHubScheduler({ port, store: hubStoreHolder.store, hubRefresh, readSettings: readHubSettingsNow, readClientLastSeenAt });
}

httpServer.listen(port, '127.0.0.1', () => {
  diagnostics.log('server_listening', { port, millisecondsSinceProcessStart: Math.round(performance.now()), meaning: 'the port accepts connections; the web client may still be starting' });
  // Re-adopt runs before the periodic binding starts: after a hard kill the remembered pids are dead, and binding
  // first could match a reused pid to an unrelated live session and overwrite the remembered session id.
  hostedChats.readoptAtBoot()
    .catch(error => {
      diagnostics.warn('hosted_chat_readopt_failed', { reason: String(error), stack: error instanceof Error ? error.stack : undefined, action: 'the remembered chats keep their states; no further chats are re-adopted this boot' });
    })
    .finally(() => hostedChats.startBinding());
});

const remoteListener = startRemoteListener({ config: remoteStartConfig, webMode, distFolder: join(repoFolder, 'dist', 'web'), deskPort: port, deviceStore: remoteDeviceStore, pairing: remotePairing, push: remotePush, data: {
  buildNeedsResponse,
  answerHandler,
  needsHandlers,
  listStories: () => stories.listStories(),
  listChats: () => hostedChats.listChats(),
  searchHandler: createSearchHandler(hubRoutesOptions),
  registerEventRoutes,
  readTheme: () => needsStore.readTheme(),
  readTerminalDefaults,
  createTerminal: launchChatTerminal,
  readFactorySummary: () => factoryController.readFactoryOverview(),
}, pty: { attach: terminals.attach, isChatTerminal: terminals.isChatTerminal, readTerminalKind: terminals.readTerminalKind } });
if (remoteListener === undefined && remoteSettings !== undefined && webMode === 'dist') {
  remoteListenerState.reason = 'not_started';
}

if (remoteListener !== undefined) {
  notifier.startPushTimer(mcp.agentCommsStore);
}

void remoteListener?.ready.then(isListening => {
  remoteListenerState.isListening = isListening;
  remoteListenerState.reason = isListening ? undefined : 'listen_failed';
});

const webClient = await webClientReady;
mcp.setWebStatus({ mode: webMode, indexEtag: webClient.indexEtag ?? null });

// Before the watcher's first cost read, so no request pays the cache open; it also checkpoints the cache's log.
await openCostCacheAtBoot();
watcher.start();

startBriefScheduler({
  port,
  dataFolder: join(repoFolder, 'data'),
  isSlackStubbed: process.env.AIHUB_SLACK_FAKE_SEND !== undefined,
  readHubSettings: readHubSettingsNow,
  readSlackSettings: async () => config.readSlackSettings((await config.readConfig()).config),
  buildText: async (now, timeZone) => buildBriefText(await buildTodaySummary(todaySummaryDeps, now), now, timeZone),
  send: request => slackSender.send(request),
});
await startReconciler();
