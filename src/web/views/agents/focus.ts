import { postJson } from '../../shared/api.ts';
import type { FocusRequest } from '../../shared/types.ts';
import { agentsState } from './state.ts';

function decideFocus(focusRequest: FocusRequest): void {
  const viewedPid = agentsState.selectedPid;
  const creator = focusRequest.creator;
  const isAgentsViewActive = agentsState.isActive;
  let isFocused: boolean;
  let reason: string;
  if (creator === undefined) {
    isFocused = true;
    reason = 'opened by the user';
  } else if (!isAgentsViewActive) {
    isFocused = false;
    reason = 'opened by Claude while the Agents view is not shown, so no session is being viewed';
  } else if (creator.pids.includes(viewedPid)) {
    isFocused = true;
    reason = 'opened by Claude from the session the user is viewing';
  } else {
    isFocused = false;
    reason = creator.pids.length === 0 ? 'opened by Claude from a session with no AiHub tab' : 'opened by Claude from a session the user is not viewing';
  }

  if (isFocused) {
    agentsState.selectedPid = focusRequest.pid;
  }

  const decision = {
    sequence: focusRequest.sequence,
    newPid: focusRequest.pid,
    origin: creator === undefined ? 'user' : 'claude',
    creatorSessionId: creator?.sessionId,
    creatorPids: creator?.pids,
    viewedPid,
    isShowingStories: !isAgentsViewActive,
    isFocused,
    reason,
  };
  console.debug('AiHub session_focus_decided', decision);
  void postJson('/api/focus/decision', decision).catch(error => console.warn(`AiHub could not report session_focus_decided for pid ${focusRequest.pid}: ${String(error)}`));
}

export function processFocusRequest(focusRequest: FocusRequest): void {
  if (agentsState.focusSequence !== undefined && focusRequest.sequence !== agentsState.focusSequence) {
    decideFocus(focusRequest);
  }

  agentsState.focusSequence = focusRequest.sequence;
}
