import { fetchJsonIfAvailable } from '../shared/api.ts';
import { appState } from '../shared/appState.ts';
import type { SessionsResponse, View } from '../shared/types.ts';
import { createPollLoop } from '../shell/poller.ts';
import { agentsListKeys } from './agents/listKeys.ts';
import { expireAgentTranscripts, refresh } from './agents/refresh.ts';
import { setUpShell } from './agents/shell.ts';
import { agentsState } from './agents/state.ts';

const pollIntervalMilliseconds = 3000;
const refreshLoop = createPollLoop(refresh, pollIntervalMilliseconds);
let applyLayout: (() => void) | undefined;
let isLayoutApplied = false;

async function selectLinkedSession(sessionId: string): Promise<void> {
  const sessionsSummary = appState.sessionsSummary ?? await fetchJsonIfAvailable<SessionsResponse>('/api/sessions');
  const linkedSession = sessionsSummary?.sessions.find(session => session.sessionId === sessionId);
  if (linkedSession !== undefined) {
    agentsState.selectedPid = linkedSession.pid;
  }
}

export const agentsView: View = {
  route: 'agents',
  listKeys: agentsListKeys,
  mount() {
    applyLayout = setUpShell();
  },
  show(params) {
    if (params.session !== undefined) {
      void selectLinkedSession(params.session);
    }

    if (!isLayoutApplied) {
      isLayoutApplied = true;
      applyLayout?.();
    }

    agentsState.isActive = true;
    expireAgentTranscripts();
    refreshLoop.start();
  },
  hide() {
    agentsState.isActive = false;
    refreshLoop.stop();
  },
};
