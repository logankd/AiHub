import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { assertRealPathUnder, isUnder } from './agentProfiles.ts';
import { listAgentStatuses } from './agents.ts';
import { chooseChatTool, claudeOnlyReasons, logChatToolChoice } from './chatTool.ts';
import { readConfig, readDefaultChatTool } from './config.ts';
import * as diagnostics from './diagnostics.ts';
import * as hostedChats from './hostedChats.ts';
import { logEvidence, logRunEvent } from './runLog.ts';
import { claudeSource, findTranscriptPath, forgetMissingTranscriptScan, listSessionsShared } from './sources/claudeSource.ts';
import { isStoryId, listStories } from './stories.ts';
import type { StoryState } from './stories.ts';
import * as terminals from './terminals.ts';

export const handoffPurposes = ['resume', 'wrap-up'] as const;

export type HandoffPurpose = (typeof handoffPurposes)[number];

export interface HandoffRequest {
  story: string;
  sessionId: string;
  cwd: string;
  purpose: string;
}

export interface BlockingAgent {
  agentId: string;
  kind: string;
  role: string;
  state: string;
  summary: string;
  silentForSeconds: number;
}

export type HandoffResult =
  | { isRefused: true; reason: string; blockingAgents: BlockingAgent[] }
  | { isRefused: false; handoffId: string; newPid: number; newSessionId: string; purpose: HandoffPurpose; isOldTabHosted: boolean; oldPid?: number; message: string };

const sessionIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const newSessionWaitMilliseconds = 120_000;
const newSessionPollMilliseconds = 1000;
const oldTabGraceMilliseconds = 5000;
const quietPollMilliseconds = 500;
const quietPollsNeeded = 3;
const quietGiveUpMilliseconds = 30_000;
const submitDelayMilliseconds = 500;
const earlyExitWindowMilliseconds = 60_000;
const earlyExitPollMilliseconds = 2000;
const sessionMissingPollsNeeded = 3;
const maxHandoffRetries = 1;

// One handoff per story at a time. A second call while one is opening its tab or waiting for the new session
// is refused, so two concurrent calls cannot open two tabs. The entry is removed when finishHandoff ends.
const handoffsInFlightByStory = new Map<string, { handoffId: string; startedAt: string; newPid: number | undefined }>();

export function isHandoffInFlight(story: string | undefined, pid?: number): boolean {
  if (story !== undefined && handoffsInFlightByStory.has(story)) {
    return true;
  }

  if (pid !== undefined) {
    for (const entry of handoffsInFlightByStory.values()) {
      if (entry.newPid === pid) {
        return true;
      }
    }
  }

  return false;
}

export async function handoff(request: HandoffRequest): Promise<HandoffResult> {
  if (!isStoryId(request.story)) {
    throw new Error(`Story id "${request.story}" must match ^[a-z0-9][a-z0-9-]{0,63}$`);
  }

  if (!sessionIdPattern.test(request.sessionId)) {
    throw new Error(`sessionId "${request.sessionId}" must be a lowercase UUID`);
  }

  const purpose = handoffPurposes.find(candidate => candidate === request.purpose);
  if (purpose === undefined) {
    throw new Error(`purpose "${request.purpose}" must be one of ${handoffPurposes.join(', ')}`);
  }

  const story = (await listStories()).find(candidate => candidate.id === request.story);
  if (story === undefined) {
    throw new Error(`No story "${request.story}" with a Session: line in state.md under a configured story root`);
  }

  const storyFolder = join(story.root, story.id);
  const realCwd = await assertRealPathUnder(request.cwd, dirname(story.root), 'cwd');
  const realStoryRoot = await realpath(story.root);
  if (isUnder(realCwd, realStoryRoot)) {
    throw new Error(`cwd "${request.cwd}" resolves to ${realCwd}, inside the story root ${realStoryRoot}. A chat started there would load the story files as project instructions. Use a repo folder beside the story root.`);
  }

  const inFlight = handoffsInFlightByStory.get(story.id);
  if (inFlight !== undefined) {
    const reason = `Refused: handoff ${inFlight.handoffId} for story ${story.id} started at ${inFlight.startedAt} and is still running (new tab pid ${inFlight.newPid ?? 'not open yet'}). Use that chat instead of handing off again.`;
    diagnostics.warn('handoff_refused_in_flight', { story: story.id, sessionId: request.sessionId, purpose, inFlightHandoffId: inFlight.handoffId, inFlightStartedAt: inFlight.startedAt, inFlightNewPid: inFlight.newPid });
    return { isRefused: true, reason, blockingAgents: [] };
  }

  const handoffId = randomUUID();
  const lock = { handoffId, startedAt: new Date().toISOString(), newPid: undefined as number | undefined };
  handoffsInFlightByStory.set(story.id, lock);
  diagnostics.log('handoff_lock_taken', { story: story.id, handoffId, startedAt: lock.startedAt });
  const isFinishStarted = { value: false };
  try {
    return await openHandoff({ request, purpose, story, storyFolder, realCwd, handoffId, lock, isFinishStarted });
  } finally {
    if (!isFinishStarted.value) {
      releaseLock(story.id, handoffId, 'handoff refused or failed before the new tab was handed to finishHandoff');
    }
  }
}

interface OpenHandoff {
  request: HandoffRequest;
  purpose: HandoffPurpose;
  story: StoryState;
  storyFolder: string;
  realCwd: string;
  handoffId: string;
  lock: { newPid: number | undefined };
  isFinishStarted: { value: boolean };
}

async function openHandoff({ request, purpose, story, storyFolder, realCwd, handoffId, lock, isFinishStarted }: OpenHandoff): Promise<HandoffResult> {
  if (request.sessionId !== story.session) {
    diagnostics.warn('handoff_session_mismatch', { story: story.id, requestedSessionId: request.sessionId, storySessionId: story.session, action: 'the running-subagent check uses the Session: line of state.md, not the requested id' });
  }

  const statuses = await listAgentStatuses(story.id, story.session);
  const blockingAgents = statuses
    .filter(status => status.state === 'running' && (status.kind === 'subagent' || status.kind === 'visible'))
    .map(status => ({ agentId: status.agentId, kind: status.kind, role: status.role, state: status.state, summary: status.summary, silentForSeconds: status.silentForSeconds }));
  if (blockingAgents.length > 0) {
    const reason = `Refused: ${blockingAgents.length} subagent or visible run of session ${story.session} is still running. Wait for them, or stop the ones silent for too long, then call handoff again.`;
    diagnostics.warn('handoff_refused', { story: story.id, sessionId: request.sessionId, purpose, blockingAgents, checkedStatusCount: statuses.length });
    return { isRefused: true, reason, blockingAgents };
  }

  const oldSession = (await listSessionsShared()).find(candidate => candidate.sessionId === request.sessionId);
  const oldTerminal = oldSession === undefined ? undefined : terminals.list().find(candidate => candidate.pid === oldSession.pid);
  const newSessionId = randomUUID();
  const toolChoice = chooseChatTool({ defaultTool: readDefaultChatTool((await readConfig()).config), claudeOnlyReason: purpose === 'resume' ? claudeOnlyReasons.handoffResume : claudeOnlyReasons.handoffWrapUp });
  logChatToolChoice(`handoff_${purpose}`, toolChoice, { handoffId, story: story.id, retryCount: 0 });
  const claudeArgs = purpose === 'resume' ? ['--session-id', newSessionId, `/run-story ${story.id}`] : ['--session-id', newSessionId];
  const command = claudeSource.newChatCommand(claudeArgs);
  const newTerminal = await terminals.launch(command, realCwd, 'claude', hostedChats.launchOptions());
  await hostedChats.track(newTerminal, { sessionId: newSessionId, story: story.id });
  lock.newPid = newTerminal.pid;
  terminals.requestFocus(newTerminal.pid, { sessionId: request.sessionId, pids: oldTerminal === undefined ? [] : [oldTerminal.pid] });

  diagnostics.log('handoff_started', {
    handoffId,
    story: story.id,
    storyFolder,
    purpose,
    oldSessionId: request.sessionId,
    oldPid: oldTerminal?.pid,
    isOldTabHosted: oldTerminal !== undefined,
    isOldSessionListed: oldSession !== undefined,
    newSessionId,
    newPid: newTerminal.pid,
    cwd: realCwd,
    requestedCwd: request.cwd,
    argv: [command.file, ...command.args],
    checkedStatusCount: statuses.length,
    ignoredHeadlessAgentIds: statuses.filter(status => status.kind === 'headless' && status.state === 'running').map(status => status.agentId),
  });

  void finishHandoff({ handoffId, story: story.id, storyFolder, cwd: realCwd, purpose, oldSessionId: request.sessionId, oldTerminal, newSessionId, newTerminal }).finally(() => releaseLock(story.id, handoffId, 'finishHandoff ended'));
  isFinishStarted.value = true;

  const message =
    oldTerminal === undefined
      ? 'Handed off, safe to close this chat. The new chat is open in AiHub.'
      : 'Handed off. The new chat is open in AiHub; this tab closes about 5 seconds after the new session starts.';
  return { isRefused: false, handoffId, newPid: newTerminal.pid, newSessionId, purpose, isOldTabHosted: oldTerminal !== undefined, oldPid: oldTerminal?.pid, message };
}

function releaseLock(story: string, handoffId: string, reason: string): void {
  if (handoffsInFlightByStory.get(story)?.handoffId === handoffId) {
    handoffsInFlightByStory.delete(story);
    diagnostics.log('handoff_lock_released', { story, handoffId, reason });
  }
}

interface FinishHandoff {
  handoffId: string;
  story: string;
  storyFolder: string;
  cwd: string;
  purpose: HandoffPurpose;
  oldSessionId: string;
  oldTerminal: terminals.HostedTerminal | undefined;
  newSessionId: string;
  newTerminal: terminals.HostedTerminal;
}

async function finishHandoff(work: FinishHandoff): Promise<void> {
  const startedMilliseconds = performance.now();
  let sessionId = work.newSessionId;
  let terminal = work.newTerminal;
  let isHandoffLogged = false;
  try {
    for (let retryCount = 0; retryCount <= maxHandoffRetries; retryCount += 1) {
      let seedPrompt: string | undefined;
      if (work.purpose === 'wrap-up') {
        seedPrompt = `Read ${join(work.storyFolder, 'state.md')} and ${join(work.storyFolder, 'findings.md')} and summarise what was done and what's open.`;
        const quietPolls = await waitUntilQuiet(terminal);
        if (terminals.list().some(candidate => candidate.pid === terminal.pid)) {
          terminal.pty.write(seedPrompt);
          await sleep(submitDelayMilliseconds);
          terminal.pty.write('\r');
          const seededDetails = { handoffId: work.handoffId, retryCount, sessionId, newPid: terminal.pid, seedCharacters: seedPrompt.length, quietPolls };
          await logEvidence(work.storyFolder, work.story, 'handoff_seeded', seededDetails, { ...seededDetails, receivedCharacters: terminal.receivedCharacters, replayCharacters: terminal.replay.length });
        } else {
          diagnostics.warn('handoff_seed_skipped', { handoffId: work.handoffId, retryCount, sessionId, newPid: terminal.pid, quietPolls, reason: 'the new terminal exited before the seed was typed; the early-exit check below decides on a retry' });
        }
      }

      const deadlineMilliseconds = Date.now() + newSessionWaitMilliseconds;
      forgetMissingTranscriptScan(sessionId);
      let newTranscriptPath = await findTranscriptPath(sessionId);
      let isTerminalListed = terminals.list().some(candidate => candidate.pid === terminal.pid);
      while (newTranscriptPath === undefined && isTerminalListed && Date.now() < deadlineMilliseconds) {
        await sleep(newSessionPollMilliseconds);
        forgetMissingTranscriptScan(sessionId);
        newTranscriptPath = await findTranscriptPath(sessionId);
        isTerminalListed = terminals.list().some(candidate => candidate.pid === terminal.pid);
      }

      if (newTranscriptPath === undefined && isTerminalListed && retryCount === 0) {
        diagnostics.warn('handoff_new_session_missing', { handoffId: work.handoffId, newSessionId: sessionId, newPid: terminal.pid, waitedMilliseconds: newSessionWaitMilliseconds });
        await logRunEvent(work.storyFolder, work.story, 'aihub', 'handoff', {
          sessionId: work.oldSessionId,
          handoffId: work.handoffId,
          purpose: work.purpose,
          newSessionId: sessionId,
          newPid: terminal.pid,
          isOldTabClosed: false,
          text: `handoff ${work.handoffId}: the new session ${sessionId} never wrote a session file within ${newSessionWaitMilliseconds / 1000} s, so the old tab was left open`,
        });
        return;
      }

      if (newTranscriptPath === undefined && isTerminalListed) {
        const reason = `the retried session never wrote a session file within ${newSessionWaitMilliseconds / 1000} s`;
        diagnostics.warn('handoff_retry_session_missing', { handoffId: work.handoffId, retryCount, sessionId, newPid: terminal.pid, waitedMilliseconds: newSessionWaitMilliseconds, action: 'no further retry; left to the user' });
        await logRunEvent(work.storyFolder, work.story, 'aihub', 'handoff_retry_failed', {
          sessionId: work.oldSessionId,
          handoffId: work.handoffId,
          purpose: work.purpose,
          failedSessionId: sessionId,
          failedPid: terminal.pid,
          retryCount,
          reason,
          isHandoffLogged,
          text: `handoff ${work.handoffId}: retry session ${sessionId} (pid ${terminal.pid}) failed: ${reason}. No further retry; hand off again by hand`,
        });
        return;
      }

      if (newTranscriptPath !== undefined && !isHandoffLogged) {
        await sleep(oldTabGraceMilliseconds);
        const isNewTerminalListed = terminals.list().some(candidate => candidate.pid === terminal.pid);
        let isOldTabClosed = false;
        if (isNewTerminalListed && work.oldTerminal !== undefined && terminals.list().some(candidate => candidate.pid === work.oldTerminal?.pid)) {
          await terminals.kill(work.oldTerminal.pid, `handoff ${work.handoffId} closing the old tab`, 'handoff_close');
          isOldTabClosed = true;
        }

        if (!isNewTerminalListed) {
          diagnostics.warn('handoff_old_tab_kept', { handoffId: work.handoffId, retryCount, sessionId, newPid: terminal.pid, oldPid: work.oldTerminal?.pid, reason: 'the new terminal exited during the grace period, so the old tab is not closed' });
        }

        await logRunEvent(work.storyFolder, work.story, 'aihub', 'handoff', {
          sessionId: work.oldSessionId,
          handoffId: work.handoffId,
          purpose: work.purpose,
          newSessionId: sessionId,
          newPid: terminal.pid,
          newTranscriptPath,
          oldPid: work.oldTerminal?.pid,
          isOldTabHosted: work.oldTerminal !== undefined,
          isOldTabClosed,
          retryCount,
          seedPrompt,
          text: `handoff ${work.handoffId}: ${work.purpose} chat ${sessionId} started in pid ${terminal.pid}; ${isOldTabClosed ? `closed hosted tab pid ${work.oldTerminal?.pid}` : 'old chat is external, already closed or kept because the new chat exited, safe to close'}`,
        });
        isHandoffLogged = true;
        diagnostics.log('handoff_finished', { handoffId: work.handoffId, retryCount, newSessionId: sessionId, newTranscriptPath, isOldTabClosed, totalMilliseconds: Math.round(performance.now() - startedMilliseconds) });
      }

      let goneReason: string | undefined;
      let missingPolls = 0;
      let pollCount = 0;
      if (newTranscriptPath === undefined) {
        goneReason = `its terminal (pid ${terminal.pid}) exited before the session wrote its file`;
      }

      while (goneReason === undefined && Date.now() - terminal.startedAt < earlyExitWindowMilliseconds) {
        await sleep(earlyExitPollMilliseconds);
        pollCount += 1;
        if (!terminals.list().some(candidate => candidate.pid === terminal.pid)) {
          goneReason = `its terminal (pid ${terminal.pid}) exited`;
          break;
        }

        const isSessionListed = (await listSessionsShared()).some(candidate => candidate.sessionId === sessionId);
        missingPolls = isSessionListed ? 0 : missingPolls + 1;
        if (missingPolls >= sessionMissingPollsNeeded) {
          goneReason = `session ${sessionId} was missing from the session list for ${missingPolls} polls in a row (${(missingPolls * earlyExitPollMilliseconds) / 1000} s)`;
        }
      }

      const elapsedSeconds = Math.round((Date.now() - terminal.startedAt) / 1000);
      if (goneReason === undefined) {
        diagnostics.log('handoff_new_session_survived', { handoffId: work.handoffId, retryCount, sessionId, newPid: terminal.pid, elapsedSeconds, pollCount, earlyExitWindowSeconds: earlyExitWindowMilliseconds / 1000, meaning: 'the new session outlived the early-exit window, so no retry is needed' });
        return;
      }

      diagnostics.warn('handoff_new_session_gone', { handoffId: work.handoffId, retryCount, maxHandoffRetries, sessionId, newPid: terminal.pid, reason: goneReason, elapsedSeconds, pollCount, missingPolls, earlyExitWindowSeconds: earlyExitWindowMilliseconds / 1000, action: retryCount < maxHandoffRetries ? 'retrying the handoff once with a new session id' : 'no further retry; left to the user' });
      if (retryCount === maxHandoffRetries) {
        await logRunEvent(work.storyFolder, work.story, 'aihub', 'handoff_retry_failed', {
          sessionId: work.oldSessionId,
          handoffId: work.handoffId,
          purpose: work.purpose,
          failedSessionId: sessionId,
          failedPid: terminal.pid,
          retryCount,
          reason: goneReason,
          elapsedSeconds,
          isHandoffLogged,
          text: `handoff ${work.handoffId}: retry session ${sessionId} (pid ${terminal.pid}) died after ${elapsedSeconds} s: ${goneReason}. No further retry; hand off again by hand`,
        });
        return;
      }

      const retrySessionId = randomUUID();
      const retryToolChoice = chooseChatTool({ defaultTool: readDefaultChatTool((await readConfig()).config), claudeOnlyReason: work.purpose === 'resume' ? claudeOnlyReasons.handoffResume : claudeOnlyReasons.handoffWrapUp });
      logChatToolChoice(`handoff_${work.purpose}`, retryToolChoice, { handoffId: work.handoffId, story: work.story, retryCount: retryCount + 1 });
      const retryArgs = work.purpose === 'resume' ? ['--session-id', retrySessionId, `/run-story ${work.story}`] : ['--session-id', retrySessionId];
      const retryCommand = claudeSource.newChatCommand(retryArgs);
      const retryTerminal = await terminals.launch(retryCommand, work.cwd, 'claude', hostedChats.launchOptions());
      await hostedChats.track(retryTerminal, { sessionId: retrySessionId, story: work.story });
      // The retry replaces the dead tab, so a user viewing either the old tab or the dead one gets it selected.
      const retryCreatorPids = work.oldTerminal === undefined ? [terminal.pid] : [work.oldTerminal.pid, terminal.pid];
      terminals.requestFocus(retryTerminal.pid, { sessionId: work.oldSessionId, pids: retryCreatorPids });
      const lock = handoffsInFlightByStory.get(work.story);
      if (lock?.handoffId === work.handoffId) {
        lock.newPid = retryTerminal.pid;
      }

      diagnostics.log('handoff_retry_started', { handoffId: work.handoffId, story: work.story, retryCount: retryCount + 1, deadSessionId: sessionId, deadPid: terminal.pid, retrySessionId, retryPid: retryTerminal.pid, reason: goneReason, elapsedSeconds, cwd: work.cwd, argv: [retryCommand.file, ...retryCommand.args] });
      await logRunEvent(work.storyFolder, work.story, 'aihub', 'handoff_retried', {
        sessionId: work.oldSessionId,
        handoffId: work.handoffId,
        purpose: work.purpose,
        oldSessionId: sessionId,
        oldPid: terminal.pid,
        newSessionId: retrySessionId,
        newPid: retryTerminal.pid,
        reason: goneReason,
        elapsedSeconds,
        earlyExitWindowSeconds: earlyExitWindowMilliseconds / 1000,
        retryCount: retryCount + 1,
        maxHandoffRetries,
        isHandoffLogged,
        text: `handoff ${work.handoffId}: new session ${sessionId} (pid ${terminal.pid}) died after ${elapsedSeconds} s (${goneReason}); retried once as ${retrySessionId} in pid ${retryTerminal.pid}`,
      });
      await hostedChats.forget(sessionId, 'handoff retried');
      sessionId = retrySessionId;
      terminal = retryTerminal;
    }
  } catch (error) {
    diagnostics.warn('handoff_failed', { handoffId: work.handoffId, story: work.story, error: String(error), stack: error instanceof Error ? error.stack : undefined, totalMilliseconds: Math.round(performance.now() - startedMilliseconds) });
  }
}

async function waitUntilQuiet(terminal: terminals.HostedTerminal): Promise<number> {
  const deadlineMilliseconds = Date.now() + quietGiveUpMilliseconds;
  let lastReceived = -1;
  let quietPolls = 0;
  while (quietPolls < quietPollsNeeded && Date.now() < deadlineMilliseconds) {
    await sleep(quietPollMilliseconds);
    const received = terminal.receivedCharacters;
    quietPolls = received > 0 && received === lastReceived ? quietPolls + 1 : 0;
    lastReceived = received;
  }

  if (quietPolls < quietPollsNeeded) {
    diagnostics.warn('handoff_quiet_gave_up', { pid: terminal.pid, quietPolls, quietPollsNeeded, receivedCharacters: terminal.receivedCharacters, quietGiveUpMilliseconds, action: 'the seed is typed anyway, because the terminal never went quiet within the limit' });
  }

  return quietPolls;
}
