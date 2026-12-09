import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import * as config from './config.ts';
import { readCost } from './cost.ts';
import * as diagnostics from './diagnostics.ts';
import { agentResumeSlackMilliseconds, findLastAgentEvents, isResumedAfterFinish, logRunEvent, readRunEvents, readRunId } from './runLog.ts';
import { findAgentTranscriptPath, findTranscriptPath, listSessionsShared, readSubagentEndStatus } from './sources/claudeSource.ts';
import type { SubagentEnd } from './sources/claudeSource.ts';
import * as stories from './stories.ts';

const tickMilliseconds = 5000;
const runEndedKind = 'run_ended';
const runResumedKind = 'run_resumed';
const sessionGoneReason = 'session gone';
const agentStartedKind = 'agent_started';
const agentResumedKind = 'agent_resumed';
const agentFinishedKind = 'agent_finished';
const sessionGoneTickLimit = 3;
const endCheckSilenceMilliseconds = 30_000;
const stoppedEndStatuses = new Set(['killed', 'stopped', 'failed']);
const missingSessionTicksByStory = new Map<string, number>();
const endCheckParentMtimeByAgentId = new Map<string, number>();

async function tick(): Promise<void> {
  const startedAt = performance.now();
  const [storyList, sessions] = await Promise.all([stories.listStories(), listSessionsShared()]);
  const sessionsById = new Map(sessions.map(session => [session.sessionId, session]));
  const { config: currentConfig } = await config.readConfig();
  const loggedKinds: string[] = [];
  let skippedStoryCount = 0;

  for (const story of storyList) {
    if (story.isDone) {
      skippedStoryCount += 1;
      continue;
    }

    const storyFolder = join(story.root, story.id);
    let runId: string;
    try {
      runId = await readRunId(storyFolder);
    } catch (error) {
      diagnostics.warn('watcher_story_skipped', { story: story.id, storyFolder, reason: String(error) });
      skippedStoryCount += 1;
      continue;
    }

    try {
      const run = (await readRunEvents(storyFolder)).find(candidate => candidate.runId === runId);
      if (run === undefined) {
        skippedStoryCount += 1;
        continue;
      }

      const session = sessionsById.get(story.session);
      const lastRunEndedIndex = run.events.findLastIndex(event => event.kind === runEndedKind);
      const lastRunResumedIndex = run.events.findLastIndex(event => event.kind === runResumedKind);
      if (lastRunEndedIndex > lastRunResumedIndex) {
        const runEnded = run.events[lastRunEndedIndex];
        const isSessionBack = runEnded.reason === sessionGoneReason && runEnded.sessionId === story.session && session !== undefined;
        if (!isSessionBack) {
          skippedStoryCount += 1;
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
        const missingTicks = (missingSessionTicksByStory.get(story.id) ?? 0) + 1;
        missingSessionTicksByStory.set(story.id, missingTicks);
        if (missingTicks < sessionGoneTickLimit) {
          diagnostics.log('watcher_session_missing', { story: story.id, sessionId: story.session, missingTicks, sessionGoneTickLimit, liveSessionCount: sessions.length, action: 'run_ended is only logged after the session is missing for the whole limit, so a brief gap in the session list does not end the run' });
          continue;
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
      const lastEventByAgentId = findLastAgentEvents(run.events);
      for (const agent of session.agents) {
        const lastEvent = lastEventByAgentId.get(agent.agentId);
        const isLoggedFinished = lastEvent?.kind === agentFinishedKind;
        if (isLoggedFinished && agent.isFinished) {
          continue;
        }

        const transcriptPath = await findAgentTranscriptPath(session.sessionId, agent.agentId);
        if (transcriptPath === undefined) {
          diagnostics.warn('watcher_agent_skipped', { story: story.id, sessionId: session.sessionId, agentId: agent.agentId, agentType: agent.agentType, isFinished: agent.isFinished, reason: 'no transcript path: the transcript is not written yet or the session or agent id failed its check; the next tick retries' });
          continue;
        }

        const lastActivityMilliseconds = existsSync(transcriptPath) ? (await stat(transcriptPath)).mtimeMs : agent.startedAt;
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
            diagnostics.warn('watcher_subagent_end_check_skipped', { story: story.id, sessionId: session.sessionId, agentId: agent.agentId, reason: 'the parent transcript path was not found; the next tick retries' });
            continue;
          }

          const parentMtimeMilliseconds = (await stat(parentTranscriptPath)).mtimeMs;
          if (endCheckParentMtimeByAgentId.get(agent.agentId) === parentMtimeMilliseconds) {
            continue;
          }

          endCheckParentMtimeByAgentId.set(agent.agentId, parentMtimeMilliseconds);
          const end = await readSubagentEndStatus(session.sessionId, agent.agentId, agent.toolUseId);
          const runStartedAt = String(lastEvent.kind === agentResumedKind ? lastEvent.previousFinishedAt : (lastEvent.startedAt ?? lastEvent.ts));
          const isEndOfThisRun = end.endStatus !== 'unknown' && end.endedAt !== undefined && Date.parse(end.endedAt) > Date.parse(runStartedAt);
          diagnostics.log('watcher_subagent_end_checked', { story: story.id, sessionId: session.sessionId, agentId: agent.agentId, toolUseId: agent.toolUseId, lastEventKind: lastEvent.kind, runStartedAt, endStatus: end.endStatus, endedAt: end.endedAt, matchedLineCount: end.matchedLineCount, silentSeconds: Math.round(silentMilliseconds / 1000), endCheckSilenceSeconds: endCheckSilenceMilliseconds / 1000, isEndOfThisRun, reason: isEndOfThisRun ? 'the parent transcript has an end notification for this agent after this run started, so agent_finished is logged although the metadata still says not finished (Claude Code does not set it back after TaskStop on a resumed agent)' : 'no end notification for this run yet; checked again when the parent transcript changes' });
          if (!isEndOfThisRun) {
            continue;
          }

          notifiedEnd = end;
        }

        const cost = await readCost(transcriptPath, 'claude', currentConfig.prices);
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
          const end = notifiedEnd ?? await readSubagentEndStatus(session.sessionId, agent.agentId, agent.toolUseId);
          const endSource = notifiedEnd === undefined ? 'metadata finished flag' : 'parent transcript notification';
          const state = stoppedEndStatuses.has(end.endStatus) ? 'failed' : 'finished';
          endCheckParentMtimeByAgentId.delete(agent.agentId);
          diagnostics.log('watcher_subagent_end_status', { story: story.id, agentId: agent.agentId, toolUseId: agent.toolUseId, endStatus: end.endStatus, endedAt: end.endedAt, matchedLineCount: end.matchedLineCount, isMetadataFinished: agent.isFinished, endSource, state, costSource: 'the subagent transcript, read by readCost', transcriptPath, costUsd: cost.costUsd, costTokens: cost.tokens, costModels: cost.models.map(modelCost => ({ model: modelCost.model, costUsd: modelCost.costUsd })), unpricedModels: cost.unpricedModels, source: 'the parent transcript: the <task-notification> naming this agent id or tool-use id, or the Agent tool_result with is_error; unknown counts as finished' });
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
      diagnostics.warn('watcher_story_failed', { story: story.id, storyFolder, runId, reason: String(error), stack: error instanceof Error ? error.stack : undefined, action: 'this story is skipped for this tick; the other stories and the next tick are unaffected' });
      skippedStoryCount += 1;
    }
  }

  diagnostics.log('watcher_tick', {
    storyCount: storyList.length,
    skippedStoryCount,
    liveSessionCount: sessions.length,
    loggedEventCount: loggedKinds.length,
    loggedKinds,
    milliseconds: Math.round(performance.now() - startedAt),
  });
}

async function runTick(): Promise<void> {
  try {
    await tick();
  } catch (error) {
    diagnostics.warn('watcher_tick_failed', { error: String(error), stack: error instanceof Error ? error.stack : undefined });
  }

  setTimeout(() => void runTick(), tickMilliseconds).unref();
}

export function start(): void {
  diagnostics.log('watcher_start', { tickMilliseconds });
  void runTick();
}
