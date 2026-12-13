import { execFile } from 'node:child_process';
import express from 'express';
import { homedir } from 'node:os';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { WebSocketServer } from 'ws';
import { answerRun } from './answerRun.ts';
import { agySource, agyTranscriptPath, isConversationId, lookUpAgyExecutable, readConversationTranscript } from './sources/agySource.ts';
import { claudeExecutablePath, claudeSource, findTranscriptPath, isPidAlive, listSessionsShared, resolveClaudeExecutable, sessionIdPattern } from './sources/claudeSource.ts';
import { CommsRefusedError, mapProgressByRowId, orchestratorName, panelName } from './agentComms.ts';
import { checkLiveness, registerAgent } from './agentIdentity.ts';
import { assertRealPathUnder } from './agentProfiles.ts';
import { getAgentStatus, getRecord, isAgentId, killAgent, killRunningHeadless, LaunchRefusedError, listAgentStatuses, listRecords, listRunningHeadless, recordToStatus, rerunAgent, setRunnerRegistrar, startReconciler } from './agents.ts';
import type { AgentRecord, AgentStatus } from './agents.ts';
import { calendarAdapter } from './calendarAdapter.ts';
import * as config from './config.ts';
import { connectorMaximumAttempts, connectorRun, connectorTimeoutMilliseconds, sweepStaleConnectorFolders } from './connectorRun.ts';
import { createGmailAdapter } from './gmailAdapter.ts';
import { createHubRefresh } from './hubRefresh.ts';
import { meetingHistoryAdapter } from './meetingHistoryAdapter.ts';
import { baseSlackCallCount, createSlackAdapter, pickSlackWindow } from './slackAdapter.ts';
import { connectorStartDelayMilliseconds, killLiveHeadlessChildren } from './headlessRun.ts';
import { registerHubRoutes } from './hubRoutes.ts';
import { startHubScheduler } from './hubScheduler.ts';
import { calendarSource, openHubStore } from './hubStore.ts';
import type { HubStore } from './hubStore.ts';
import * as hostedChats from './hostedChats.ts';
import { runInboxSummary } from './inboxSummary.ts';
import { readCost } from './cost.ts';
import { buildBriefText } from './brief.ts';
import { startBriefScheduler } from './briefScheduler.ts';
import * as slackSender from './slackSender.ts';
import { readAgentCost, readStoryCost } from './storyCost.ts';
import { buildTodaySummary } from './todaySummary.ts';
import type { TodaySummaryDeps } from './todaySummary.ts';
import { readWebMode, registerWebClient } from './webClient.ts';
import type { TokenTotals } from './cost.ts';
import * as diagnostics from './diagnostics.ts';
import * as mcp from './mcp.ts';
import * as notifier from './notifier.ts';
import { logRunEvent, readRunEvents } from './runLog.ts';
import * as stories from './stories.ts';
import * as terminals from './terminals.ts';
import * as watcher from './watcher.ts';
import type { SessionSource, SessionSummary, ToolName, TranscriptView } from './sources/sessionSource.ts';

type SessionView = SessionSummary & { isHosted: boolean };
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
const allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`];
const allowedOrigins = [`http://127.0.0.1:${port}`, `http://localhost:${port}`];
const execFileAsync = promisify(execFile);
const shellToolName = 'pwsh';
const progressSummaryWindowMilliseconds = 60 * 60 * 1000;
const runnerChildPidsByRunKey = new Map<string, number>();
let shellPath: string | undefined;

const sources: SessionSource[] = [claudeSource, agySource];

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
  if (!existsSync(agentFolder)) {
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
  if (!existsSync(pidPath)) {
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
  if (!existsSync(stdoutPath)) {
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
  process.exit(0);
}

app.use((request, response, next) => {
  if (!isLocalRequest(request)) {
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

async function readHubSettingsNow() {
  return config.readHubSettings((await config.readConfig()).config);
}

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
  hubRefresh = createHubRefresh({
    store: hubStoreHolder.store,
    adapters: [calendarAdapter, meetingHistoryAdapter, gmailAdapter, slackAdapter],
    runConnector: ({ calls, runId }) => {
      if (fakeClaudePath !== undefined) {
        return connectorRun({ calls, runId, executable: process.execPath, executableArgs: [fakeClaudePath] });
      }

      let executable: string;
      try {
        executable = claudeExecutablePath();
      } catch {
        throw new Error('claude_not_resolved');
      }

      return connectorRun({ calls, runId, executable });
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

      return runInboxSummary({
        store: hubStore,
        source: gmailAdapter.source,
        runId,
        seenAt: startedAt,
        retentionDays,
        runSummary: prompt => {
          if (fakeClaudePath !== undefined && fakeSummaryFixturePath !== undefined) {
            return answerRun({ prompt, runId, executable: process.execPath, executableArgs: [fakeClaudePath], extraEnv: { AIHUB_FAKE_CLAUDE_FIXTURE: fakeSummaryFixturePath } });
          }

          return answerRun({ prompt, runId, executable: claudeExecutablePath() });
        },
        listOpenStoryIds: async () => (await stories.listStories()).filter(story => !story.isDone).map(story => story.id),
      });
    },
  });
}

registerHubRoutes(app, { storeHolder: hubStoreHolder, hubRefresh, readSettings: readHubSettingsNow });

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
  response.json({ ...currentConfig, slack: config.readSlackSettings(currentConfig), hub: config.readHubSettings(currentConfig), isInvalid });
});

app.put('/api/config', async (request, response) => {
  if (!config.isConfig(request.body)) {
    response.status(400).json({ error: 'Config must be { storyRoots: string[], prices: { <modelId>: { input, output, cacheWrite5m, cacheWrite1h, cacheRead } }, slack?: { isEnabled: boolean, target: Slack id like U0123ABC, delaySeconds: 0 to 3600 }, hub?: { isEnabled: boolean, intervalMinutes: 5 to 720, retentionDays: 1 to 365, workHours: { days: non-empty list of Mon to Sun, start: HH:MM before end, end: HH:MM, timeZone: IANA zone like Africa/Johannesburg }, inbox?: { accountAlias?: 1 to 16 lowercase letters and digits, addresses?: string[], trackerSenders?: string[], people?: string[], each list at most 200 entries of 3 to 254 characters containing @ }, slack?: { workspaceAlias?: 1 to 16 lowercase letters and digits, userId?: Slack user id like U0123ABC, channels?: at most 10 unique channel names without #, each 1 to 80 lowercase letters, digits, dots, underscores or hyphens }, brief?: { isEnabled: boolean, time: HH:MM, days: non-empty list of Mon to Sun } } with non-negative numbers' });
    return;
  }

  const diskRead = await config.readConfig();
  if (diskRead.isInvalid) {
    response.status(409).json({ error: 'The config file on disk is invalid; fix or delete it by hand before saving' });
    return;
  }

  await config.writeConfig(config.mergeConfigForSave(request.body, diskRead.config));
  const { config: currentConfig, isInvalid } = await config.readConfig();
  response.json({ ...currentConfig, slack: config.readSlackSettings(currentConfig), hub: config.readHubSettings(currentConfig), isInvalid });
});

app.get('/api/stories', async (_request, response) => {
  response.json(await stories.listStories());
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

  const items = await mcp.agentCommsStore.peekUnread({ story: story.id, folder: join(story.root, story.id) }, orchestratorName);
  response.json({ items });
});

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
  const readStatuses = async (storyId: string, isUncached?: boolean) => (isUncached === true ? await listAgentStatuses(storyId) : statuses);
  const nowMilliseconds = Date.now();
  const identities = [];
  for (const agent of await mcp.agentCommsStore.listAgents(story.id)) {
    const liveness = await checkLiveness(mcp.agentCommsStore, agent, readStatuses, nowMilliseconds);
    let subagentId = agent.subagentId;
    let reason: string;
    if (!liveness.isLive) {
      reason = liveness.reason;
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
    runningRowCount: runningRows.length,
    identities,
    runningRows,
    meaning: 'an agent of the story is live when its identity passes the same liveness check as the agent tools (registry run running, linked subagent running, or registered and not linked for under 10 minutes), or when agent_status has a running row',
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

app.post('/api/stories/:story/requests/:id/answer', async (request, response) => {
  if (!stories.isStoryId(request.params.story)) {
    response.status(400).json({ error: storyIdError });
    return;
  }

  const story = (await stories.listStories()).find(candidate => candidate.id === request.params.story);
  if (story === undefined) {
    response.status(404).json({ error: missingStoryError });
    return;
  }

  diagnostics.log('request_answer_received', { story: story.id, requestId: request.params.id, body: request.body });
  const { decision, reason } = request.body ?? {};
  if ((decision !== 'approve' && decision !== 'refuse') || (reason !== undefined && typeof reason !== 'string')) {
    response.status(400).json({ error: "Body must be { decision: 'approve' | 'refuse', reason?: string }" });
    return;
  }

  const storyRef = { story: story.id, folder: join(story.root, story.id) };
  if (!(await mcp.agentCommsStore.listRequests(storyRef)).some(candidate => candidate.requestId === request.params.id)) {
    response.status(404).json({ error: `Story "${story.id}" has no access request "${request.params.id}"` });
    return;
  }

  try {
    const outcome = decision === 'approve' ? 'approved' : 'refused';
    const answer = await mcp.agentCommsStore.decideRequest(storyRef, { requestId: request.params.id, decider: 'panel', outcome, text: reason ?? '' });
    try {
      await logRunEvent(storyRef.folder, story.id, 'aihub', 'access_answer', { itemId: answer.id, requestId: request.params.id, from: panelName, to: answer.to, outcome, text: reason ?? '' });
    } catch (logError) {
      diagnostics.warn('access_answer_log_failed', { story: story.id, requestId: request.params.id, itemId: answer.id, reason: String(logError), action: 'the answer is stored; the run log has no access_answer event, and the log error is in the response' });
      response.json({ id: answer.id, logError: String(logError) });
      return;
    }

    response.json({ id: answer.id });
  } catch (error) {
    if (error instanceof CommsRefusedError) {
      response.status(409).json({ error: error.message });
      return;
    }

    throw error;
  }
});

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

app.get('/api/sessions', async (_request, response) => {
  const sessionLists = await Promise.all(sources.map(source => (source === claudeSource ? listSessionsShared() : source.listSessions())));
  const allSessions = sessionLists.flat();
  const storyList = await stories.listStories();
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
  const sessionViews: SessionView[] = sessions.map(session => ({ ...session, isHosted: hostedTerminals.has(session.pid) }));
  const sessionPids = new Set(sessions.map(session => session.pid));
  for (const terminal of hostedTerminals.values()) {
    if (!sessionPids.has(terminal.pid) && terminal.parentSessionId === undefined) {
      sessionViews.push({
        tool: terminal.kind,
        pid: terminal.pid,
        sessionId: '',
        name: `${terminal.kind} · ${basename(terminal.cwd)}`,
        cwd: terminal.cwd,
        startedAt: terminal.startedAt,
        status: 'idle',
        agents: [],
        isHosted: true,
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

  response.json({ sessions: sessionViews, runs, headless: headlessSessions });
});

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

app.post('/api/terminals', async (request, response) => {
  const cwd = request.body.cwd;
  if (typeof cwd !== 'string') {
    response.status(400).json({ error: notDirectoryError });
    return;
  }

  if (!existsSync(cwd)) {
    if (request.body.shouldCreate !== true) {
      response.status(404).json({ error: missingFolderError });
      return;
    }

    mkdirSync(cwd, { recursive: true });
  }

  if (!statSync(cwd).isDirectory()) {
    response.status(400).json({ error: notDirectoryError });
    return;
  }

  const terminal = await terminals.launch(claudeSource.newChatCommand([]), cwd, claudeSource.tool, hostedChats.launchOptions());
  await hostedChats.track(terminal, {});
  response.json({ pid: terminal.pid });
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
  const cwd = typeof requestedCwd === 'string' && existsSync(requestedCwd) ? requestedCwd : homedir();
  if (shellPath === undefined || !existsSync(shellPath)) {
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
  if (typeof cwd !== 'string' || !existsSync(cwd) || !statSync(cwd).isDirectory()) {
    response.status(400).json({ error: notDirectoryError });
    return;
  }

  const args = Array.isArray(request.body.args) ? request.body.args.map(String) : [];
  const terminal = await terminals.launch(source.newChatCommand(args), cwd, source.tool, source.tool === 'claude' ? hostedChats.launchOptions() : {});
  if (source.tool === 'claude') {
    await hostedChats.track(terminal, {});
  }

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
  if (typeof cwd !== 'string' || !existsSync(cwd) || !statSync(cwd).isDirectory()) {
    response.status(400).json({ error: notDirectoryError });
    return;
  }

  if (typeof request.body.sessionId !== 'string' || !sessionIdPattern.test(request.body.sessionId)) {
    response.status(400).json({ error: 'The session id is not a UUID.' });
    return;
  }

  const terminal = await terminals.launch(claudeSource.resumeCommand(request.body.sessionId), request.body.cwd, claudeSource.tool, hostedChats.launchOptions());
  await hostedChats.track(terminal, { sessionId: request.body.sessionId });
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

  const isLive = (await listSessionsShared()).some(session => session.sessionId === sessionId);
  if (entry.state !== 'lost' || isLive) {
    response.status(409).json({ error: 'The chat is not lost, so there is nothing to resume.' });
    return;
  }

  if (!existsSync(entry.cwd) || !statSync(entry.cwd).isDirectory()) {
    response.status(400).json({ error: notDirectoryError });
    return;
  }

  if ((await findTranscriptPath(sessionId)) === undefined) {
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

app.get('/api/sessions/:sessionId/transcript', async (request, response) => {
  response.json(await claudeSource.readTranscript(request.params.sessionId));
});

app.get('/api/sessions/:sessionId/agents/:agentId/transcript', async (request, response) => {
  response.json(await claudeSource.readAgentTranscript(request.params.sessionId, request.params.agentId));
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
  diagnostics.stop(exitCode);
});

diagnostics.start(port, config.configPath);
diagnostics.log('web_mode', { webMode, isFromEnvironment: process.env.AIHUB_WEB !== undefined });
const webClientReady = registerWebClient(app, { mode: webMode, webRoot: join(import.meta.dirname, '..', 'web'), distFolder: join(repoFolder, 'dist', 'web'), port, httpServer, repoFolder });
void lookUpAgyExecutable('startup');
await Promise.all([hostedChats.loadChats(), resolveClaudeExecutable('startup')]);
if (hubStoreHolder.store !== undefined && hubRefresh !== undefined) {
  startHubScheduler({ port, store: hubStoreHolder.store, hubRefresh, readSettings: readHubSettingsNow });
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

const webClient = await webClientReady;
mcp.setWebStatus({ mode: webMode, indexEtag: webClient.indexEtag ?? null });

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
