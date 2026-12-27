import { fetchJson, postJson, readErrorMessage } from '../../shared/api.ts';
import { appState } from '../../shared/appState.ts';
import { showAlert, showConfirm } from '../../shared/dialog.ts';
import { readStringSet, writeStringSet } from '../../shared/storage.ts';
import type { SessionSummary, SessionView, SessionsResponse } from '../../shared/types.ts';
import { navigate } from '../../shell/router.ts';
import { refresh } from './refresh.ts';
import { agentsState, hiddenSessionsKey } from './state.ts';

let resumesInFlight: Promise<boolean> | undefined;

export async function showChat(pid: number): Promise<void> {
  agentsState.selectedPid = pid;
  agentsState.selectedCardId = undefined;
  navigate('agents');
  if (agentsState.isActive) {
    await refresh();
  }
}

export async function resumeInAiHub(session: SessionView): Promise<void> {
  const isConfirmed = await showConfirm('Close the original chat first, then continue. Resume this chat in AiHub?', { confirmLabel: 'Resume' });
  if (!isConfirmed) {
    return;
  }

  const response = await postJson('/api/terminals/resume', { sessionId: session.sessionId, pid: session.pid, cwd: session.cwd, tool: session.tool });
  if (response.status === 409) {
    agentsState.pendingResumes.set(session.pid, session);
    await showAlert('Close the original chat; AiHub will resume it when it exits.');
    await refresh();
    return;
  }

  if (!response.ok) {
    await showAlert(await readErrorMessage(response));
    return;
  }

  agentsState.selectedPid = (await response.json()).pid;
  await refresh();
}

async function resumePendingChats(): Promise<boolean> {
  if (agentsState.pendingResumes.size === 0) {
    return false;
  }

  const { sessions } = await fetchJson<SessionsResponse>('/api/sessions');
  let isResumed = false;
  for (const pendingSession of [...agentsState.pendingResumes.values()]) {
    if (sessions.some(session => session.pid === pendingSession.pid)) {
      continue;
    }

    agentsState.pendingResumes.delete(pendingSession.pid);
    try {
      const response = await postJson('/api/terminals/resume', { sessionId: pendingSession.sessionId, pid: pendingSession.pid, cwd: pendingSession.cwd, tool: pendingSession.tool });
      if (response.status === 409) {
        agentsState.pendingResumes.set(pendingSession.pid, pendingSession);
        continue;
      }

      if (!response.ok) {
        void showAlert(await readErrorMessage(response));
        continue;
      }

      agentsState.selectedPid = (await response.json()).pid;
      isResumed = true;
    } catch (error) {
      agentsState.pendingResumes.set(pendingSession.pid, pendingSession);
      console.warn(`AiHub could not resume pid ${pendingSession.pid}: ${String(error)}. It stays waiting and is tried again.`);
    }
  }

  return isResumed;
}

export function processPendingResumes(): Promise<boolean> {
  if (resumesInFlight !== undefined) {
    return resumesInFlight;
  }

  resumesInFlight = resumePendingChats().finally(() => {
    resumesInFlight = undefined;
  });
  return resumesInFlight;
}

export async function openStoryTab(sessionId: string): Promise<void> {
  window.focus();
  const knownSessions: SessionSummary[] = [...agentsState.latestSessions, ...(appState.sessionsSummary?.sessions ?? [])];
  const session = knownSessions.find(candidate => candidate.sessionId === sessionId);
  if (session === undefined) {
    return;
  }

  const hiddenSessions = readStringSet(hiddenSessionsKey);
  hiddenSessions.delete(sessionId);
  writeStringSet(hiddenSessionsKey, hiddenSessions);
  agentsState.selectedPid = session.pid;
  if (agentsState.isActive) {
    await refresh();
  }
}
