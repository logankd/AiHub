import type { WaitEdge } from '../../../server/peerProtocol.ts';
import { type CommsData, createMessagesThreadElement, createProgressElement, createRequestCardElements, describeCommsSignature } from '../../comms.ts';
import { showAlert } from '../../shared/dialog.ts';
import { createElement } from '../../shared/dom.ts';
import { readErrorMessage } from '../../shared/api.ts';
import { getFactoryOverview, readFactorySignature } from '../../shared/factoryState.ts';
import { readStringSet, writeStringSet } from '../../shared/storage.ts';
import type { AgentSummary, RunCard, RunDetail, SessionSummary, TranscriptView } from '../../shared/types.ts';
import { getNeeds, markNeedSeen } from '../../shell/needsBadge.ts';
import { agentsElement } from './elements.ts';
import { createFactoryAlertsElement, createSessionHierarchyBadges, createWaitEdgesElement, groupSessionsByForeman, listStoryAlerts, listStoryWaitEdges } from './factoryBadges.ts';
import { describeActivity, describeAgentCard, describeUsage, headlessCardId, hueFor, humanizeAgentType } from './format.ts';
import { refresh } from './refresh.ts';
import { describeRunRow, describeSubagentRow, findChatReviewNeedId, findRunReviewNeedId, rowGroupHeadings, rowGroupOrder } from './rowState.ts';
import type { RowGroup } from './rowState.ts';
import { agentsState, closeSymbol, dismissedAgentsKey } from './state.ts';

const selectedClass = 'is-selected';
const agentRoleClass = 'agent-role';
const agentNameClass = 'agent-name';
const agentActivityClass = 'agent-activity';
const agentUsageClass = 'agent-usage';
const summaryLabelClass = 'agent-summary-label';
const summaryClass = 'agent-summary';
const hierarchyDetailClass = 'factory-hierarchy-detail';

async function rerunAgent(run: RunCard): Promise<void> {
  const response = await fetch(`/api/agents/${encodeURIComponent(run.agentId)}/rerun`, { method: 'POST' });
  if (!response.ok) {
    await showAlert(await readErrorMessage(response));
    return;
  }

  agentsState.selectedCardId = (await response.json()).agentId;
  await refresh();
}

function createNameElement(fullText: string): HTMLElement {
  const nameElement = createElement('div', agentNameClass, fullText);
  nameElement.title = fullText;
  return nameElement;
}

function createDismissButton(sessionId: string, agentId: string, agentTitle: string): HTMLElement {
  const dismissButton = createElement('button', 'agent-dismiss', closeSymbol);
  dismissButton.setAttribute('type', 'button');
  dismissButton.setAttribute('aria-label', `Dismiss ${agentTitle}`);
  dismissButton.addEventListener('click', clickEvent => {
    clickEvent.stopPropagation();
    const dismissedAgents = readStringSet(dismissedAgentsKey);
    dismissedAgents.add(`${sessionId}/${agentId}`);
    writeStringSet(dismissedAgentsKey, dismissedAgents);
    void refresh();
  });
  return dismissButton;
}

function createPanelElement(cardId: string, classNames: string[]): HTMLElement {
  const panelElement = createElement('div', ['agent-panel', ...classNames, cardId === agentsState.cursorCardId ? 'is-cursor' : ''].filter(className => className !== '').join(' '));
  panelElement.dataset.cardId = cardId;
  panelElement.style.setProperty('--agent-hue', String(hueFor(cardId)));
  return panelElement;
}

function createRunCardElement(sessionId: string, run: RunCard, detail: RunDetail | undefined, waitEdges: WaitEdge[]): HTMLElement {
  const isRunning = run.state === 'running';
  const titleElement = createElement('div', 'agent-title');
  titleElement.append(
    createElement('div', agentRoleClass, humanizeAgentType(run.role)),
    createNameElement(run.kind === 'visible' ? `hosted · ${run.tool}` : `headless · ${run.tool}`),
  );
  const headerElement = createElement('div', 'agent-header');
  headerElement.append(titleElement, createElement('span', 'agent-state', run.state));
  if (!isRunning) {
    headerElement.append(createDismissButton(sessionId, run.agentId, humanizeAgentType(run.role)));
  }

  const bodyElement = createElement('div', 'agent-body');
  if (isRunning && detail !== undefined) {
    bodyElement.append(createElement('div', agentActivityClass, describeActivity(detail.transcript)));
  }

  bodyElement.append(createElement('div', agentUsageClass, describeUsage(detail?.tokens ?? run.tokens, detail?.costUsd ?? run.costUsd)));
  const runWaitElement = createWaitEdgesElement(waitEdges);
  if (runWaitElement !== undefined) {
    bodyElement.append(runWaitElement);
  }

  const runProgressElement = createProgressElement(agentsState.commsByStory.get(run.story), run.agentId);
  if (!isRunning || runProgressElement === undefined) {
    bodyElement.append(createElement('div', summaryLabelClass, 'Summary'), createElement('div', summaryClass, run.summary));
  }

  if (runProgressElement !== undefined) {
    bodyElement.append(runProgressElement);
  }

  if (run.state === 'ended (AiHub restarted)') {
    const rerunButton = createElement('button', 'rerun-button', 'Re-run');
    rerunButton.addEventListener('click', clickEvent => {
      clickEvent.stopPropagation();
      void rerunAgent(run);
    });
    bodyElement.append(rerunButton);
  }

  const stateClass = run.state === 'failed' || run.state.startsWith('ended') ? 'is-failed' : run.state === 'waiting' ? 'is-waiting' : run.state === 'finished' ? 'is-ok' : '';
  const panelElement = createPanelElement(run.agentId, ['is-run', isRunning ? '' : 'is-finished', stateClass, run.agentId === agentsState.selectedCardId ? selectedClass : '']);
  panelElement.append(headerElement, bodyElement);
  panelElement.addEventListener('click', () => {
    agentsState.selectedCardId = run.agentId;
    const needId = findRunReviewNeedId(getNeeds(), run.agentId);
    if (needId !== undefined) {
      void markNeedSeen(needId);
    }

    void refresh();
  });
  return panelElement;
}

function createSubagentCardElement(sessionId: string, agent: AgentSummary, transcript: TranscriptView, comms: CommsData | undefined, waitEdges: WaitEdge[]): HTMLElement {
  const cardNames = describeAgentCard(agent);
  const titleElement = createElement('div', 'agent-title');
  const roleElement = createElement('div', agentRoleClass, cardNames.title);
  roleElement.title = cardNames.title;
  titleElement.append(roleElement, createNameElement(cardNames.subtitle));
  const headerElement = createElement('div', 'agent-header');
  headerElement.append(
    titleElement,
    createElement('span', 'agent-state', agent.isFinished ? 'finished' : 'running'),
    createDismissButton(sessionId, agent.agentId, cardNames.title),
  );

  const bodyElement = createElement('div', 'agent-body');
  if (!agent.isFinished) {
    bodyElement.append(createElement('div', agentActivityClass, describeActivity(transcript)));
  }

  const agentWaitElement = createWaitEdgesElement(waitEdges);
  if (agentWaitElement !== undefined) {
    bodyElement.append(agentWaitElement);
  }

  const latestMessage = transcript.entries.findLast(entry => entry.role === 'assistant' && entry.kind === 'text');
  if (latestMessage !== undefined) {
    bodyElement.append(
      createElement('div', summaryLabelClass, agent.isFinished ? 'Result' : 'Latest update'),
      createElement('div', summaryClass, latestMessage.text),
    );
  }

  const agentProgressElement = createProgressElement(comms, agent.agentId);
  if (agentProgressElement !== undefined) {
    bodyElement.append(agentProgressElement);
  }

  const panelElement = createPanelElement(agent.agentId, [agent.isFinished ? 'is-finished' : '']);
  panelElement.append(headerElement, bodyElement);
  return panelElement;
}

export function createHeadlessGroupElement(runDetails: Map<string, RunDetail>): HTMLElement {
  const titleElement = createElement('div', 'agent-title');
  titleElement.append(
    createElement('div', agentRoleClass, 'Headless'),
    createNameElement(`${agentsState.headlessSessions.length} running outside run-story`),
  );
  const headerElement = createElement('div', 'agent-header');
  headerElement.append(titleElement);

  const bodyElement = createElement('div', 'agent-body');
  for (const headlessSession of agentsState.headlessSessions) {
    const detail = runDetails.get(headlessCardId(headlessSession));
    const rowElement = createElement('div', headlessCardId(headlessSession) === agentsState.selectedCardId ? `headless-row ${selectedClass}` : 'headless-row');
    rowElement.append(
      createNameElement(headlessSession.name || `Unnamed headless session ${headlessSession.pid}`),
      createElement('div', 'agent-state', headlessSession.status),
      createElement('div', agentActivityClass, detail === undefined ? 'Getting started' : describeActivity(detail.transcript)),
      createElement('div', agentUsageClass, describeUsage(detail?.tokens, detail?.costUsd)),
    );
    rowElement.addEventListener('click', () => {
      agentsState.selectedCardId = headlessCardId(headlessSession);
      void refresh();
    });
    bodyElement.append(rowElement);
  }

  const panelElement = createElement('div', 'agent-panel is-headless-group');
  panelElement.style.setProperty('--agent-hue', '200');
  panelElement.append(headerElement, bodyElement);
  return panelElement;
}

interface AgentCardModel {
  group: RowGroup;
  element: HTMLElement;
}

const seenChatReviewNeedIds = new Set<string>();

function markSelectedChatSeen(session: SessionSummary): void {
  const needId = findChatReviewNeedId(getNeeds(), session.sessionId);
  if (needId === undefined || seenChatReviewNeedIds.has(needId)) {
    return;
  }

  seenChatReviewNeedIds.add(needId);
  void markNeedSeen(needId);
}

export function renderAgents(session: SessionSummary, agentTranscripts: Map<string, TranscriptView>, visibleAgents: AgentSummary[], visibleRuns: RunCard[], runDetails: Map<string, RunDetail>): void {
  markSelectedChatSeen(session);
  const sessionStory = agentsState.stories.find(candidate => candidate.session === session.sessionId);
  const comms = sessionStory === undefined ? undefined : agentsState.commsByStory.get(sessionStory.id);
  const factoryOverview = getFactoryOverview();
  const storyWaitEdges = listStoryWaitEdges(factoryOverview, sessionStory?.id);
  const storyAlerts = listStoryAlerts(factoryOverview, sessionStory?.id);
  const hierarchyEntry = groupSessionsByForeman([session], factoryOverview)[0];
  const needs = getNeeds();
  const runIds = new Set(visibleRuns.map(run => run.agentId));
  const plainAgents = visibleAgents.filter(agent => !runIds.has(agent.agentId));
  const signature = JSON.stringify([
    describeCommsSignature(comms),
    readFactorySignature(),
    session.pid,
    agentsState.isShowingDismissed,
    agentsState.selectedCardId,
    agentsState.cursorCardId,
    needs.map(need => need.id),
    visibleAgents.map(agent => [agent.agentId, agent.agentType, agent.description, agent.roleName, agent.model, agent.isFinished, agentTranscripts.get(agent.agentId)!.version]),
    visibleRuns.map(run => [run.agentId, run.state, run.summary, run.terminalPid, run.tokens, run.costUsd, runDetails.get(run.agentId)?.transcript.version, runDetails.get(run.agentId)?.tokens, runDetails.get(run.agentId)?.costUsd]),
    agentsState.headlessSessions.map(headlessSession => [headlessSession.pid, headlessSession.sessionId, headlessSession.name, headlessSession.status, runDetails.get(headlessCardId(headlessSession))?.transcript.version, runDetails.get(headlessCardId(headlessSession))?.tokens, runDetails.get(headlessCardId(headlessSession))?.costUsd]),
  ]);
  if (signature === agentsState.agentsSignature) {
    return;
  }

  agentsState.agentsSignature = signature;
  const scrollTop = agentsElement.scrollTop;
  agentsElement.replaceChildren();

  const toggleInput = document.createElement('input');
  toggleInput.type = 'checkbox';
  toggleInput.checked = agentsState.isShowingDismissed;
  toggleInput.addEventListener('change', () => {
    agentsState.isShowingDismissed = toggleInput.checked;
    void refresh();
  });
  const toggleLabel = createElement('label', '', ' show dismissed');
  toggleLabel.prepend(toggleInput);
  const toolbarElement = createElement('div', 'agents-toolbar');
  toolbarElement.append(toggleLabel);
  agentsElement.append(toolbarElement);

  if (hierarchyEntry.isForeman || hierarchyEntry.isChild) {
    const hierarchyRow = createElement('div', 'factory-hierarchy-bar');
    hierarchyRow.append(...createSessionHierarchyBadges(hierarchyEntry));
    if (hierarchyEntry.isForeman && factoryOverview !== undefined) {
      const childCount = factoryOverview.childLinks.filter(link => link.parentSessionId === session.sessionId).length;
      hierarchyRow.append(createElement('span', hierarchyDetailClass, `${childCount} child ${childCount === 1 ? 'session' : 'sessions'}`));
    } else if (hierarchyEntry.parentSessionId !== undefined) {
      hierarchyRow.append(createElement('span', hierarchyDetailClass, `parent ${hierarchyEntry.parentSessionId.slice(0, 8)}`));
    }

    agentsElement.append(hierarchyRow);
  }

  if (sessionStory !== undefined) {
    const alertsElement = createFactoryAlertsElement(storyAlerts);
    if (alertsElement !== undefined) {
      agentsElement.append(alertsElement);
    }

    agentsElement.append(...createRequestCardElements(sessionStory.id, comms, () => void refresh()));
    const threadElement = createMessagesThreadElement(comms, {
      storyId: sessionStory.id,
      waitEdges: storyWaitEdges,
      alerts: storyAlerts,
    });
    if (threadElement !== undefined) {
      agentsElement.append(threadElement);
    }
  }

  if (agentsState.headlessSessions.length > 0) {
    agentsElement.append(createHeadlessGroupElement(runDetails));
  }

  const cardModels: AgentCardModel[] = [
    ...visibleRuns.map(run => ({
      group: describeRunRow(run, needs).group,
      element: createRunCardElement(session.sessionId, run, runDetails.get(run.agentId), storyWaitEdges.filter(edge => edge.from === run.agentId)),
    })),
    ...plainAgents.map(agent => ({
      group: describeSubagentRow(agent).group,
      element: createSubagentCardElement(session.sessionId, agent, agentTranscripts.get(agent.agentId)!, comms, storyWaitEdges.filter(edge => edge.from === agent.agentId)),
    })),
  ];
  for (const group of rowGroupOrder) {
    const groupModels = cardModels.filter(model => model.group === group);
    if (groupModels.length === 0) {
      continue;
    }

    const headingElement = createElement('div', 'agent-group-heading', rowGroupHeadings[group]);
    headingElement.dataset.group = group;
    agentsElement.append(headingElement, ...groupModels.map(model => model.element));
  }

  console.debug('AiHub agents: cards rendered', { session: session.pid, cards: cardModels.length, runs: visibleRuns.length, subagents: plainAgents.length, headless: agentsState.headlessSessions.length, needs: needs.length });
  agentsElement.scrollTop = scrollTop;
}
