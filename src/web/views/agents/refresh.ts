import { fetchComms } from '../../comms.ts';
import { fetchJson } from '../../shared/api.ts';
import { createElement } from '../../shared/dom.ts';
import { readStringSet, writeStringSet } from '../../shared/storage.ts';
import type { HostedChatRow, RunDetail, SessionsResponse, StoryState, TranscriptView } from '../../shared/types.ts';
import { processPendingResumes } from './actions.ts';
import { createHeadlessGroupElement, renderAgents } from './cards.ts';
import { renderCardCentre, renderCentre, renderStoryStrip } from './centre.ts';
import { agentsElement, centreElement } from './elements.ts';
import { headlessCardId } from './format.ts';
import { renderLostChats } from './lostChats.ts';
import { startNewChat } from './newChat.ts';
import { renderTabs } from './tabs.ts';
import { agentsState, dismissedAgentsKey, emptyTranscript, hiddenSessionsKey, placeholderClass, selectedPidKey } from './state.ts';

const noChatsButtonClass = 'no-chats-button';

export async function refresh(): Promise<void> {
  const [sessionsResponse, storyList, hostedChatsResponse] = await Promise.all([
    fetchJson<SessionsResponse>('/api/sessions'),
    fetchJson<StoryState[]>('/api/stories'),
    fetchJson<{ chats: HostedChatRow[] }>('/api/hosted-chats'),
  ]);
  agentsState.hostedChatRows = hostedChatsResponse.chats;
  agentsState.lostChats = hostedChatsResponse.chats.filter(chat => chat.state === 'lost' && chat.sessionId !== undefined);
  let sessions = sessionsResponse.sessions;
  agentsState.runs = sessionsResponse.runs;
  agentsState.headlessSessions = sessionsResponse.headless;
  agentsState.stories = storyList;

  renderLostChats();

  const isResumed = await processPendingResumes();
  if (isResumed) {
    const resumedResponse = await fetchJson<SessionsResponse>('/api/sessions');
    sessions = resumedResponse.sessions;
    agentsState.runs = resumedResponse.runs;
    agentsState.headlessSessions = resumedResponse.headless;
  }

  for (const pendingSession of agentsState.pendingResumes.values()) {
    if (!sessions.some(session => session.pid === pendingSession.pid)) {
      sessions.push(pendingSession);
    }
  }

  const liveSessionIds = new Set(sessions.map(session => session.sessionId));
  const hiddenSessions = readStringSet(hiddenSessionsKey);
  const prunedHiddenSessions = new Set([...hiddenSessions].filter(sessionId => liveSessionIds.has(sessionId)));
  if (prunedHiddenSessions.size !== hiddenSessions.size) {
    writeStringSet(hiddenSessionsKey, prunedHiddenSessions);
  }

  const dismissedAgents = readStringSet(dismissedAgentsKey);
  const prunedDismissedAgents = new Set([...dismissedAgents].filter(dismissedKey => liveSessionIds.has(dismissedKey.split('/')[0])));
  if (prunedDismissedAgents.size !== dismissedAgents.size) {
    writeStringSet(dismissedAgentsKey, prunedDismissedAgents);
  }

  const visibleSessions = sessions.filter(session => !prunedHiddenSessions.has(session.sessionId));
  if (!visibleSessions.some(session => session.pid === agentsState.selectedPid)) {
    agentsState.selectedPid = visibleSessions.length > 0 ? visibleSessions[0].pid : 0;
  }

  localStorage.setItem(selectedPidKey, String(agentsState.selectedPid));

  const commsStoryIds = agentsState.stories.filter(story => visibleSessions.some(session => session.sessionId === story.session)).map(story => story.id);
  const commsList = await Promise.all(commsStoryIds.map(storyId => fetchComms(storyId)));
  agentsState.commsByStory = new Map(commsStoryIds.flatMap((storyId, storyIndex) => (commsList[storyIndex] === undefined ? [] : [[storyId, commsList[storyIndex]!] as const])));

  renderTabs(visibleSessions);

  const selectedSession = visibleSessions.find(session => session.pid === agentsState.selectedPid);
  agentsState.latestSessions = sessions;

  renderStoryStrip(selectedSession);
  if (selectedSession === undefined) {
    agentsState.disposeTerminal?.();
    agentsState.disposeTerminal = undefined;
    agentsState.agentsSignature = '';
    agentsState.centreSignature = '';
    agentsElement.replaceChildren();
    if (agentsState.headlessSessions.length > 0) {
      const headlessDetails = new Map(await Promise.all(agentsState.headlessSessions.map(async headlessSession => [headlessCardId(headlessSession), await fetchJson<RunDetail>(`/api/sessions/${encodeURIComponent(headlessSession.sessionId)}/run`)] as const)));
      agentsElement.append(createHeadlessGroupElement(headlessDetails));
      const selectedHeadlessOnly = agentsState.headlessSessions.find(headlessSession => headlessCardId(headlessSession) === agentsState.selectedCardId);
      if (selectedHeadlessOnly !== undefined) {
        renderCardCentre(headlessCardId(selectedHeadlessOnly), selectedHeadlessOnly.status, undefined, headlessDetails.get(headlessCardId(selectedHeadlessOnly))!);
        return;
      }
    }

    if (centreElement.querySelector(`.${noChatsButtonClass}`) === null) {
      const newChatButton = createElement('button', `empty-state-fix ${noChatsButtonClass}`, 'New chat');
      newChatButton.addEventListener('click', () => void startNewChat());
      centreElement.replaceChildren(createElement('div', placeholderClass, 'No running chats'), newChatButton);
    }

    return;
  }

  const visibleAgents = selectedSession.agents.filter(agent =>
    agentsState.isShowingDismissed || !prunedDismissedAgents.has(`${selectedSession.sessionId}/${agent.agentId}`));

  const sessionUrl = `/api/sessions/${encodeURIComponent(selectedSession.sessionId)}`;
  const [transcript, ...agentTranscriptList] = await Promise.all([
    selectedSession.sessionId === '' ? Promise.resolve(emptyTranscript) : fetchJson<TranscriptView>(`${sessionUrl}/transcript`),
    ...visibleAgents.map(agent => fetchJson<TranscriptView>(`${sessionUrl}/agents/${encodeURIComponent(agent.agentId)}/transcript`)),
  ]);
  const visibleRuns = agentsState.runs.filter(run => run.sessionId === selectedSession.sessionId
    && (agentsState.isShowingDismissed || !prunedDismissedAgents.has(`${selectedSession.sessionId}/${run.agentId}`)));
  if (agentsState.selectedCardId !== undefined && !visibleRuns.some(run => run.agentId === agentsState.selectedCardId) && !agentsState.headlessSessions.some(headlessSession => headlessCardId(headlessSession) === agentsState.selectedCardId)) {
    agentsState.selectedCardId = undefined;
  }

  const runDetailUrls = new Map<string, string>();
  for (const run of visibleRuns.filter(candidate => candidate.state === 'running' || candidate.agentId === agentsState.selectedCardId)) {
    runDetailUrls.set(run.agentId, `/api/agents/${encodeURIComponent(run.agentId)}/run`);
  }

  for (const headlessSession of agentsState.headlessSessions) {
    runDetailUrls.set(headlessCardId(headlessSession), `/api/sessions/${encodeURIComponent(headlessSession.sessionId)}/run`);
  }

  const runDetails = new Map(await Promise.all([...runDetailUrls].map(async ([cardId, detailUrl]) => [cardId, await fetchJson<RunDetail>(detailUrl)] as const)));
  if (selectedSession.pid !== agentsState.selectedPid) {
    return;
  }

  const agentTranscripts = new Map<string, TranscriptView>();
  visibleAgents.forEach((agent, agentIndex) => agentTranscripts.set(agent.agentId, agentTranscriptList[agentIndex]));

  renderAgents(selectedSession, agentTranscripts, visibleAgents, visibleRuns, runDetails);

  const selectedRun = visibleRuns.find(run => run.agentId === agentsState.selectedCardId);
  const selectedHeadlessSession = agentsState.headlessSessions.find(headlessSession => headlessCardId(headlessSession) === agentsState.selectedCardId);
  if (selectedRun !== undefined) {
    renderCardCentre(selectedRun.agentId, selectedRun.state, selectedRun.terminalPid, runDetails.get(selectedRun.agentId)!);
  } else if (selectedHeadlessSession !== undefined) {
    renderCardCentre(headlessCardId(selectedHeadlessSession), selectedHeadlessSession.status, undefined, runDetails.get(headlessCardId(selectedHeadlessSession))!);
  } else {
    renderCentre(selectedSession, transcript);
  }
}
