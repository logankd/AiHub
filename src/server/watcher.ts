import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { listRecords } from './agents.ts';
import * as config from './config.ts';
import { readCost } from './cost.ts';
import * as diagnostics from './diagnostics.ts';
import { blockerEscalationKind, gateEscalationKind } from './foremanLog.ts';
import { dropIdleEntries, idleCacheMilliseconds, registerIdleCachePruner } from './idleCaches.ts';
import * as mcp from './mcp.ts';
import * as notifier from './notifier.ts';
import { agentResumeSlackMilliseconds, findLastAgentEvents, isResumedAfterFinish, logEvidence, logRunEvent, readRun, readRunEvents, readRunId } from './runLog.ts';
import type { RunEvent } from './runLog.ts';
import { findAgentTranscriptPath, findTranscriptPath, listSessionsShared, readSubagentEndStatus } from './sources/claudeSource.ts';
import type { SubagentEnd } from './sources/claudeSource.ts';
import * as stories from './stories.ts';
import { buildSessionLost, markSilenceAlert, noGateValues } from './storyAlerts.ts';

const tickMilliseconds = 5000;
const runEndedKind = 'run_ended';
const runResumedKind = 'run_resumed';
const sessionGoneReason = 'session gone';
const agentStartedKind = 'agent_started';
const agentResumedKind = 'agent_resumed';
const agentFinishedKind = 'agent_finished';
const agentSilentKind = 'agent_silent';
const sessionLostKind = 'session_lost';
const sessionGoneTickLimit = 3;
const endCheckSilenceMilliseconds = 30_000;
const stoppedEndStatuses = new Set(['killed', 'stopped', 'failed']);
const missingSessionTicksByStory = new Map<string, { ticks: number; lastMissingAt: number }>();
const endCheckParentMtimeByAgentId = new Map<string, number>();
const silenceStartByAgentId = new Map<string, number>();
const seenGateByStory = new Map<string, string>();
let isInitialGateSnapshotDone = false;

// After run_ended the story is skipped, so its count is never cleared; one not counted for an hour is dropped.
registerIdleCachePruner('watcher.missingSessionTicksByStory', nowMilliseconds => dropIdleEntries(
  missingSessionTicksByStory,
  missing => nowMilliseconds - missing.lastMissingAt > idleCacheMilliseconds,
  'session not counted missing in the last hour',
));
// The value is the parent transcript mtime of the last end check: a parent unwritten for an hour belongs to a gone or
// idle session. A dropped agent is checked once more on its next tick, which only reads the indexed end status.
registerIdleCachePruner('watcher.endCheckParentMtimeByAgentId', nowMilliseconds => dropIdleEntries(
  endCheckParentMtimeByAgentId,
  parentMtimeMilliseconds => nowMilliseconds - parentMtimeMilliseconds > idleCacheMilliseconds,
  'parent transcript not written in the last hour',
));
let summaryWindowStartedAt = Date.now();
let summaryTickCount = 0;
let summaryTotalMilliseconds = 0;
let summaryMaxMilliseconds = 0;
let summaryLoggedEventCount = 0;
let summaryFailedCount = 0;
const slowTickMilliseconds = 1000;
const foremanReconcileFailedEvent = 'watcher_foreman_reconcile_failed';
const tickPhases = ['stories', 'sessions', 'config', 'runEvents', 'endChecks', 'costReads', 'notifier'] as const;

type TickPhase = typeof tickPhases[number];

// Time spent and calls made per phase of one tick, logged as watcher_tick_slow when the tick runs over a second.
interface TickPhaseTimings {
  milliseconds: Record<TickPhase, number>;
  calls: Record<TickPhase, number>;
}

function createTickPhaseTimings(): TickPhaseTimings {
  const milliseconds = {} as Record<TickPhase, number>;
  const calls = {} as Record<TickPhase, number>;
  for (const phase of tickPhases) {
    milliseconds[phase] = 0;
    calls[phase] = 0;
  }

  return { milliseconds, calls };
}

async function timePhase<T>(phaseTimings: TickPhaseTimings, phase: TickPhase, work: () => Promise<T>): Promise<T> {
  const startedAt = performance.now();
  try {
    return await work();
  } finally {
    phaseTimings.milliseconds[phase] += performance.now() - startedAt;
    phaseTimings.calls[phase] += 1;
  }
}

function logSlowTick(phaseTimings: TickPhaseTimings, elapsedMilliseconds: number, isFailed: boolean, loggedEventCount: number): void {
  const phaseMilliseconds: Record<string, number> = {};
  let timedMilliseconds = 0;
  for (const phase of tickPhases) {
    phaseMilliseconds[phase] = Math.round(phaseTimings.milliseconds[phase]);
    timedMilliseconds += phaseTimings.milliseconds[phase];
  }

  // stories and sessions run side by side, so the timed phases can add up to more than the tick.
  const slowestPhase = tickPhases.reduce((slowest, phase) => phaseTimings.milliseconds[phase] > phaseTimings.milliseconds[slowest] ? phase : slowest);
  diagnostics.warn('watcher_tick_slow', {
    milliseconds: Math.round(elapsedMilliseconds),
    slowTickMilliseconds,
    slowestPhase,
    phaseMilliseconds,
    phaseCalls: { ...phaseTimings.calls },
    untimedMilliseconds: Math.max(0, Math.round(elapsedMilliseconds - timedMilliseconds)),
    isFailed,
    loggedEventCount,
    reason: 'the watcher tick ran over a second; the phase times name what held the event loop (untimedMilliseconds is the rest: transcript stats, run log writes, evidence writes)',
  });
}

async function tick(phaseTimings: TickPhaseTimings): Promise<number> {
  const [storyList, sessions] = await Promise.all([
    timePhase(phaseTimings, 'stories', () => stories.listStories()),
    timePhase(phaseTimings, 'sessions', () => listSessionsShared()),
  ]);
  const sessionsById = new Map(sessions.map(session => [session.sessionId, session]));
  const { config: currentConfig } = await timePhase(phaseTimings, 'config', () => config.readConfig());
  let linkedChildSessions = new Set<string>();
  let linkedChildStories = new Set<string>();
  try {
    await mcp.reconcileForemanLease(sessions);
    const foremanSnapshot = await mcp.foremanLogStore.readSnapshot();
    linkedChildSessions = new Set(foremanSnapshot.childLinks.map(link => link.childSessionId));
    linkedChildStories = new Set(foremanSnapshot.childLinks.map(link => link.story).filter((storyId): storyId is string => storyId !== undefined));
    diagnostics.clearRepeating(foremanReconcileFailedEvent);
  } catch (error) {
    diagnostics.warnRepeating(foremanReconcileFailedEvent, foremanReconcileFailedEvent, { reason: String(error) });
  }
  const loggedKinds: string[] = [];
  const runningAgentIds = new Set<string>();
  const sessionLostInputs: notifier.SessionLostInput[] = [];
  // A story that is skipped, fails or has no session this tick adds none of its agents, so the prune below must not run.
  let isPruneSkipped = false;

  for (const story of storyList) {
    if (story.isDone) {
      seenGateByStory.delete(story.id);
      continue;
    }

    if (noGateValues.has(story.gate)) {
      seenGateByStory.delete(story.id);
    } else if (seenGateByStory.get(story.id) !== story.gate) {
      seenGateByStory.set(story.id, story.gate);
      if (isInitialGateSnapshotDone && (linkedChildSessions.has(story.session) || linkedChildStories.has(story.id))) {
        try {
          await mcp.foremanLogStore.postEscalation({
            kind: gateEscalationKind,
            story: story.id,
            fromAgentId: story.session,
            reason: `Gate opened in story ${story.id}: ${story.gate}`,
            untrustedPeerExcerpt: '',
          });
          diagnostics.clearRepeating(`watcher_gate_escalation_failed:${story.id}`);
        } catch (error) {
          diagnostics.warnRepeating(`watcher_gate_escalation_failed:${story.id}`, 'watcher_gate_escalation_failed', { story: story.id, reason: String(error) });
        }
      }
    }

    const storyFolder = join(story.root, story.id);
    try {
      await mcp.reconcileStoryWaitEdges({ story: story.id, folder: storyFolder });
      diagnostics.clearRepeating(`watcher_wait_reconcile_failed:${story.id}`);
    } catch (error) {
      diagnostics.warnRepeating(`watcher_wait_reconcile_failed:${story.id}`, 'watcher_wait_reconcile_failed', { story: story.id, storyFolder, reason: String(error) });
    }

    let runId: string;
    try {
      runId = await timePhase(phaseTimings, 'runEvents', () => readRunId(storyFolder));
    } catch (error) {
      diagnostics.warnRepeating(`watcher_story_skipped:${story.id}`, 'watcher_story_skipped', { story: story.id, storyFolder, reason: String(error) });
      isPruneSkipped = true;
      continue;
    }

    diagnostics.clearRepeating(`watcher_story_skipped:${story.id}`);
    let isStoryFailed = false;
    try {
      const run = await timePhase(phaseTimings, 'runEvents', () => readRun(storyFolder, runId));
      if (run === undefined) {
        continue;
      }

      const session = sessionsById.get(story.session);
      const lastRunEndedIndex = run.events.findLastIndex(event => event.kind === runEndedKind);
      const lastRunResumedIndex = run.events.findLastIndex(event => event.kind === runResumedKind);
      if (lastRunEndedIndex > lastRunResumedIndex) {
        const runEnded = run.events[lastRunEndedIndex];
        const isSessionBack = runEnded.reason === sessionGoneReason && runEnded.sessionId === story.session && session !== undefined;
        if (!isSessionBack) {
          continue;
        }

        const eventsAfterEndCount = run.events.length - lastRunEndedIndex - 1;
        const orchestratorEventsAfterEndCount = run.events.slice(lastRunEndedIndex + 1).filter(event => event.source === 'orchestrator').length;
        diagnostics.log('watcher_run_reopened', { story: story.id, runId, sessionId: story.session, previousEndedAt: runEnded.ts, previousEndReason: runEnded.reason, eventsAfterEndCount, orchestratorEventsAfterEndCount, liveSessionCount: sessions.length, agentCountInSession: session.agents.length, reason: 'the last run_ended was the watcher\'s own "session gone", and the same session is in the live list again (the chat was resumed), so the run is watched again: subagents started or finished since then get agent_started and agent_finished with their transcript cost, instead of going unlogged and reading $0 in a log-only retro' });
        await logRunEvent(storyFolder, story.id, 'aihub', runResumedKind, {
          reason: 'session back',
          previousEndedAt: runEnded.ts,
          text: `Session ${story.session} is running again after "${sessionGoneReason}"; AiHub watches its agents again`,
          details: { liveSessionCount: sessions.length, eventsAfterEndCount, orchestratorEventsAfterEndCount, agentCountInSession: session.agents.length },
        });
        loggedKinds.push(runResumedKind);
      }

      const startedAgentIds = new Set(run.events.filter(event => event.kind === agentStartedKind).map(event => event.agentId));
      const finishedAgentIds = new Set(run.events.filter(event => event.kind === agentFinishedKind).map(event => event.agentId));

      if (session === undefined) {
        const missingTicks = (missingSessionTicksByStory.get(story.id)?.ticks ?? 0) + 1;
        missingSessionTicksByStory.set(story.id, { ticks: missingTicks, lastMissingAt: Date.now() });
        if (missingTicks < sessionGoneTickLimit) {
          isPruneSkipped = true;
          diagnostics.detail('watcher_session_missing', { story: story.id, sessionId: story.session, missingTicks, sessionGoneTickLimit, liveSessionCount: sessions.length, action: 'run_ended is only logged after the session is missing for the whole limit, so a brief gap in the session list does not end the run' });
          continue;
        }

        const sessionLost = buildSessionLost(story, listRecords());
        if (sessionLost !== undefined) {
          const sessionLostDetails = { gate: sessionLost.gate, runningAgentIds: sessionLost.runningAgentIds, roles: sessionLost.roles };
          await logEvidence(storyFolder, story.id, sessionLostKind, sessionLostDetails, { ...sessionLostDetails, story: story.id, sessionId: story.session, reason: 'the session is gone while a gate is open or a registered agent is still running; logged once because run_ended makes the next ticks skip the story' });
          await mcp.foremanLogStore.postEscalation({
            kind: blockerEscalationKind,
            story: story.id,
            fromAgentId: story.session,
            reason: `Session lost in story ${story.id} (gate: ${sessionLost.gate || '-'})`,
            untrustedPeerExcerpt: '',
          });
          loggedKinds.push(sessionLostKind);
          sessionLostInputs.push({ story: story.id, sessionId: story.session });
        }

        await logRunEvent(storyFolder, story.id, 'aihub', runEndedKind, {
          reason: sessionGoneReason,
          text: `Session ${story.session} is no longer running`,
          details: { liveSessionCount: sessions.length, eventCountInRun: run.events.length, startedAgentIds: [...startedAgentIds], finishedAgentIds: [...finishedAgentIds] },
        });
        loggedKinds.push(runEndedKind);
        continue;
      }

      missingSessionTicksByStory.delete(story.id);
      for (const record of listRecords().filter(candidate => candidate.story === story.id && candidate.state === 'running')) {
        runningAgentIds.add(record.agentId);
        const lastRecordActivityMilliseconds = Date.parse(record.lastActivityAt);
        if (markSilenceAlert(silenceStartByAgentId, record.agentId, lastRecordActivityMilliseconds, Date.now())) {
          const silentForSeconds = Math.round((Date.now() - lastRecordActivityMilliseconds) / 1000);
          const silentDetails = { agentId: record.agentId, role: record.role, label: record.summary, silentForSeconds };
          await logEvidence(storyFolder, story.id, agentSilentKind, silentDetails, { ...silentDetails, story: story.id, reason: 'a running registered agent has had no activity for 10 minutes; logged once until its activity moves' });
          loggedKinds.push(agentSilentKind);
        }
      }

      const lastEventByAgentId = findLastAgentEvents(run.events);
      let earlierRunEventByAgentId: Map<string, RunEvent> | undefined;
      for (const agent of session.agents) {
        let lastEvent = lastEventByAgentId.get(agent.agentId);
        if (lastEvent === undefined) {
          earlierRunEventByAgentId ??= findLastAgentEvents((await timePhase(phaseTimings, 'runEvents', () => readRunEvents(storyFolder))).filter(earlierRun => earlierRun.runId !== runId).flatMap(earlierRun => earlierRun.events));
          const earlierRunEvent = earlierRunEventByAgentId.get(agent.agentId);
          if (earlierRunEvent !== undefined) {
            diagnostics.detail('watcher_agent_known_from_earlier_run', { story: story.id, runId, sessionId: session.sessionId, agentId: agent.agentId, earlierEventKind: earlierRunEvent.kind, earlierEventAt: earlierRunEvent.ts, isMetadataFinished: agent.isFinished, reason: 'the current run log has no event for this agent but an earlier run of the story does, so the earlier event is its last event and no agent_started or agent_finished is replayed (a replay after an AiHub restart or a new run miscounts run cost)' });
            lastEvent = earlierRunEvent;
          }
        }

        const isLoggedFinished = lastEvent?.kind === agentFinishedKind;
        if (isLoggedFinished && agent.isFinished) {
          continue;
        }

        const transcriptPath = await findAgentTranscriptPath(session.sessionId, agent.agentId);
        if (transcriptPath === undefined) {
          diagnostics.warnRepeating(`watcher_agent_skipped:${agent.agentId}`, 'watcher_agent_skipped', { story: story.id, sessionId: session.sessionId, agentId: agent.agentId, agentType: agent.agentType, isFinished: agent.isFinished, reason: 'no transcript path: the transcript is not written yet or the session or agent id failed its check; the next tick retries' });
          continue;
        }

        diagnostics.clearRepeating(`watcher_agent_skipped:${agent.agentId}`);
        let lastActivityMilliseconds = agent.startedAt;
        try {
          lastActivityMilliseconds = (await stat(transcriptPath)).mtimeMs;
        } catch {
          // No transcript file yet (or it cannot be read): the agent's start time stands in, as before.
        }

        if (!agent.isFinished && (!isLoggedFinished || isResumedAfterFinish(lastEvent, agent.isFinished, lastActivityMilliseconds))) {
          runningAgentIds.add(agent.agentId);
          if (markSilenceAlert(silenceStartByAgentId, agent.agentId, lastActivityMilliseconds, Date.now())) {
            const silentForSeconds = Math.round((Date.now() - lastActivityMilliseconds) / 1000);
            const silentDetails = { agentId: agent.agentId, role: agent.roleName ?? agent.agentType, label: agent.description, silentForSeconds };
            await logEvidence(storyFolder, story.id, agentSilentKind, silentDetails, { ...silentDetails, story: story.id, transcriptPath, reason: 'an unfinished subagent transcript has not been written for 10 minutes; logged once until its activity moves' });
            loggedKinds.push(agentSilentKind);
          }
        }

        if (isLoggedFinished) {
          if (!isResumedAfterFinish(lastEvent, agent.isFinished, lastActivityMilliseconds)) {
            continue;
          }

          const resumedActivityAt = new Date(lastActivityMilliseconds).toISOString();
          diagnostics.log('watcher_subagent_resumed', { story: story.id, sessionId: session.sessionId, agentId: agent.agentId, previousFinishedAt: lastEvent?.ts, previousEndStatus: lastEvent?.endStatus, resumedActivityAt, agentResumeSlackMilliseconds, transcriptPath, reason: 'agent_finished is already logged, but the metadata says not finished and the transcript was written after that event, so SendMessage resumed it; the agent counts as running again until a new agent_finished' });
          await logRunEvent(storyFolder, story.id, 'aihub', agentResumedKind, {
            agentId: agent.agentId,
            role: agent.roleName ?? agent.agentType,
            description: agent.description,
            previousFinishedAt: lastEvent?.ts,
            previousEndStatus: lastEvent?.endStatus,
            resumedActivityAt,
            transcriptPath,
            parentSessionId: session.sessionId,
            text: `${agent.roleName ?? agent.agentType} resumed: ${agent.description}`,
          });
          loggedKinds.push(agentResumedKind);
          continue;
        }

        let notifiedEnd: SubagentEnd | undefined;
        if (lastEvent !== undefined && !agent.isFinished) {
          const silentMilliseconds = Date.now() - lastActivityMilliseconds;
          if (silentMilliseconds < endCheckSilenceMilliseconds) {
            continue;
          }

          const parentTranscriptPath = await findTranscriptPath(session.sessionId);
          if (parentTranscriptPath === undefined) {
            diagnostics.warnRepeating(`watcher_subagent_end_check_skipped:${agent.agentId}`, 'watcher_subagent_end_check_skipped', { story: story.id, sessionId: session.sessionId, agentId: agent.agentId, reason: 'the parent transcript path was not found; the next tick retries' });
            continue;
          }

          diagnostics.clearRepeating(`watcher_subagent_end_check_skipped:${agent.agentId}`);
          const parentMtimeMilliseconds = (await stat(parentTranscriptPath)).mtimeMs;
          if (endCheckParentMtimeByAgentId.get(agent.agentId) === parentMtimeMilliseconds) {
            continue;
          }

          endCheckParentMtimeByAgentId.set(agent.agentId, parentMtimeMilliseconds);
          const end = await timePhase(phaseTimings, 'endChecks', () => readSubagentEndStatus(session.sessionId, agent.agentId, agent.toolUseId));
          const runStartedAt = String(lastEvent.kind === agentResumedKind ? lastEvent.previousFinishedAt : (lastEvent.startedAt ?? lastEvent.ts));
          const isEndOfThisRun = end.endStatus !== 'unknown' && end.endedAt !== undefined && Date.parse(end.endedAt) > Date.parse(runStartedAt);
          diagnostics.detail('watcher_subagent_end_checked', { story: story.id, sessionId: session.sessionId, agentId: agent.agentId, toolUseId: agent.toolUseId, lastEventKind: lastEvent.kind, runStartedAt, endStatus: end.endStatus, endedAt: end.endedAt, matchedLineCount: end.matchedLineCount, silentSeconds: Math.round(silentMilliseconds / 1000), endCheckSilenceSeconds: endCheckSilenceMilliseconds / 1000, isEndOfThisRun, reason: isEndOfThisRun ? 'the parent transcript has an end notification for this agent after this run started, so agent_finished is logged although the metadata still says not finished (Claude Code does not set it back after TaskStop on a resumed agent)' : 'no end notification for this run yet; checked again when the parent transcript changes' });
          if (!isEndOfThisRun) {
            continue;
          }

          notifiedEnd = end;
        }

        const cost = await timePhase(phaseTimings, 'costReads', () => readCost(transcriptPath, 'claude', currentConfig.prices));
        const transcriptModel = cost.models[0]?.model;
        if (lastEvent === undefined) {
          await logRunEvent(storyFolder, story.id, 'aihub', agentStartedKind, {
            agentId: agent.agentId,
            role: agent.roleName ?? agent.agentType,
            model: transcriptModel,
            description: agent.description,
            startedAt: new Date(agent.startedAt).toISOString(),
            transcriptPath,
            parentSessionId: session.sessionId,
            text: `${agent.roleName ?? agent.agentType} started: ${agent.description}`,
          });
          loggedKinds.push(agentStartedKind);
        }

        if (agent.isFinished || notifiedEnd !== undefined) {
          const end = notifiedEnd ?? await timePhase(phaseTimings, 'endChecks', () => readSubagentEndStatus(session.sessionId, agent.agentId, agent.toolUseId));
          const endSource = notifiedEnd === undefined ? 'metadata finished flag' : 'parent transcript notification';
          const state = stoppedEndStatuses.has(end.endStatus) ? 'failed' : 'finished';
          endCheckParentMtimeByAgentId.delete(agent.agentId);
          const endStatusDetails = { agentId: agent.agentId, toolUseId: agent.toolUseId, endStatus: end.endStatus, endedAt: end.endedAt, matchedLineCount: end.matchedLineCount, isMetadataFinished: agent.isFinished, endSource, state, costUsd: cost.costUsd, costTokens: cost.tokens, unpricedModels: cost.unpricedModels };
          await logEvidence(storyFolder, story.id, 'watcher_subagent_end_status', endStatusDetails, {
            ...endStatusDetails,
            story: story.id,
            costSource: 'the subagent transcript, read by readCost',
            transcriptPath,
            costModels: cost.models.map(modelCost => ({ model: modelCost.model, costUsd: modelCost.costUsd })),
            source: 'the parent transcript: the <task-notification> naming this agent id or tool-use id, or the Agent tool_result with is_error; unknown counts as finished',
          });
          await logRunEvent(storyFolder, story.id, 'aihub', agentFinishedKind, {
            agentId: agent.agentId,
            role: agent.roleName ?? agent.agentType,
            model: transcriptModel,
            description: agent.description,
            state,
            endStatus: end.endStatus,
            endedAt: end.endedAt,
            isMetadataFinished: agent.isFinished,
            endSource,
            transcriptPath,
            tokens: cost.tokens,
            costUsd: cost.costUsd,
            isEstimated: cost.isEstimated,
            unpricedModels: cost.unpricedModels,
            models: cost.models,
            text: `${agent.roleName ?? agent.agentType} ${state}${end.endStatus === 'completed' || end.endStatus === 'unknown' ? '' : ` (${end.endStatus})`}: ${agent.description}`,
          });
          loggedKinds.push(agentFinishedKind);
        }
      }
    } catch (error) {
      diagnostics.warnRepeating(`watcher_story_failed:${story.id}`, 'watcher_story_failed', { story: story.id, storyFolder, runId, reason: String(error), stack: error instanceof Error ? error.stack : undefined, action: 'this story is skipped for this tick; the other stories and the next tick are unaffected' });
      isStoryFailed = true;
      isPruneSkipped = true;
    } finally {
      if (!isStoryFailed) {
        diagnostics.clearRepeating(`watcher_story_failed:${story.id}`);
      }
    }
  }

  if (!isPruneSkipped) {
    for (const silentAgentId of [...silenceStartByAgentId.keys()]) {
      if (!runningAgentIds.has(silentAgentId)) {
        silenceStartByAgentId.delete(silentAgentId);
      }
    }
  }

  try {
    await timePhase(phaseTimings, 'notifier', () => notifier.runPass(mcp.agentCommsStore, sessionLostInputs));
    diagnostics.clearRepeating('notifier_pass_failed');
  } catch (error) {
    diagnostics.warnRepeating('notifier_pass_failed', 'notifier_pass_failed', { error: String(error), stack: error instanceof Error ? error.stack : undefined, action: 'no notification this tick; the next tick runs the pass again' });
  }

  isInitialGateSnapshotDone = true;
  diagnostics.clearRepeating('watcher_tick_failed');
  return loggedKinds.length;
}

async function runTick(): Promise<void> {
  const startedAt = performance.now();
  let isFailed = false;
  let loggedEventCount = 0;
  const phaseTimings = createTickPhaseTimings();
  try {
    loggedEventCount = await tick(phaseTimings);
  } catch (error) {
    isFailed = true;
    diagnostics.warnRepeating('watcher_tick_failed', 'watcher_tick_failed', { error: String(error), stack: error instanceof Error ? error.stack : undefined });
  }

  const elapsedMilliseconds = performance.now() - startedAt;
  if (elapsedMilliseconds > slowTickMilliseconds) {
    logSlowTick(phaseTimings, elapsedMilliseconds, isFailed, loggedEventCount);
  }

  summaryTickCount += 1;
  summaryTotalMilliseconds += elapsedMilliseconds;
  summaryMaxMilliseconds = Math.max(summaryMaxMilliseconds, elapsedMilliseconds);
  summaryLoggedEventCount += loggedEventCount;
  if (isFailed) {
    summaryFailedCount += 1;
  }

  if (Date.now() - summaryWindowStartedAt >= diagnostics.summaryWindowMilliseconds()) {
    diagnostics.detail('watcher_tick_summary', {
      windowSeconds: Math.round((Date.now() - summaryWindowStartedAt) / 1000),
      configuredWindowMilliseconds: diagnostics.summaryWindowMilliseconds(),
      tickCount: summaryTickCount,
      maxMilliseconds: Math.round(summaryMaxMilliseconds),
      averageMilliseconds: Math.round(summaryTotalMilliseconds / summaryTickCount),
      loggedEventCount: summaryLoggedEventCount,
      failedCount: summaryFailedCount,
    });
    summaryWindowStartedAt = Date.now();
    summaryTickCount = 0;
    summaryTotalMilliseconds = 0;
    summaryMaxMilliseconds = 0;
    summaryLoggedEventCount = 0;
    summaryFailedCount = 0;
  }

  setTimeout(() => void runTick(), tickMilliseconds).unref();
}

export function start(): void {
  diagnostics.log('watcher_start', { tickMilliseconds });
  void runTick();
}
