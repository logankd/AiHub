import { createMessagesThreadElement, createProgressElement, createRequestCardElements, describeCommsSignature } from '../../comms.ts';
import { showAlert } from '../../shared/dialog.ts';
import { createElement } from '../../shared/dom.ts';
import { readErrorMessage } from '../../shared/api.ts';
import { readStringSet, writeStringSet } from '../../shared/storage.ts';
import type { AgentSummary, RunCard, RunDetail, SessionView, TranscriptView } from '../../shared/types.ts';
import { agentsElement } from './elements.ts';
import { describeActivity, describeAgentCard, describeUsage, headlessCardId, hueFor, humanizeAgentType } from './format.ts';
import { refresh } from './refresh.ts';
import { agentsState, closeSymbol, dismissedAgentsKey } from './state.ts';

async function rerunAgent(run: RunCard): Promise<void> {
  const response = await fetch(`/api/agents/${encodeURIComponent(run.agentId)}/rerun`, { method: 'POST' });
  if (!response.ok) {
    await showAlert(await readErrorMessage(response));
    return;
  }

  agentsState.selectedCardId = (await response.json()).agentId;
  await refresh();
}

function createRunCardElement(session: SessionView, run: RunCard, detail: RunDetail | undefined): HTMLElement {
  const isRunning = run.state === 'running';
  const titleElement = createElement('div', 'agent-title');
  titleElement.append(
    createElement('div', 'agent-role', humanizeAgentType(run.role)),
    createElement('div', 'agent-name', run.kind === 'visible' ? `hosted · ${run.tool}` : `headless · ${run.tool}`),
  );
  const headerElement = createElement('div', 'agent-header');
  headerElement.append(titleElement, createElement('span', 'agent-state', run.state));
  if (!isRunning) {
    const dismissButton = createElement('button', 'agent-dismiss', closeSymbol);
    dismissButton.addEventListener('click', clickEvent => {
      clickEvent.stopPropagation();
      const dismissedAgents = readStringSet(dismissedAgentsKey);
      dismissedAgents.add(`${session.sessionId}/${run.agentId}`);
      writeStringSet(dismissedAgentsKey, dismissedAgents);
      void refresh();
    });
    headerElement.append(dismissButton);
  }

  const bodyElement = createElement('div', 'agent-body');
  if (isRunning && detail !== undefined) {
    bodyElement.append(createElement('div', 'agent-activity', describeActivity(detail.transcript)));
  }

  bodyElement.append(
    createElement('div', 'agent-usage', describeUsage(detail?.tokens ?? run.tokens, detail?.costUsd ?? run.costUsd)),
  );
  const runProgressElement = createProgressElement(agentsState.commsByStory.get(run.story), run.agentId);
  if (!isRunning || runProgressElement === undefined) {
    bodyElement.append(createElement('div', 'agent-summary-label', 'Summary'), createElement('div', 'agent-summary', run.summary));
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

  const panelClass = ['agent-panel', 'is-run', isRunning ? '' : 'is-finished', run.agentId === agentsState.selectedCardId ? 'is-selected' : '', run.agentId === agentsState.cursorCardId ? 'is-cursor' : ''].filter(className => className !== '').join(' ');
  const panelElement = createElement('div', panelClass);
  panelElement.dataset.cardId = run.agentId;
  panelElement.style.setProperty('--agent-hue', String(hueFor(run.agentId)));
  panelElement.append(headerElement, bodyElement);
  panelElement.addEventListener('click', () => {
    agentsState.selectedCardId = run.agentId;
    void refresh();
  });
  return panelElement;
}

export function createHeadlessGroupElement(runDetails: Map<string, RunDetail>): HTMLElement {
  const titleElement = createElement('div', 'agent-title');
  titleElement.append(
    createElement('div', 'agent-role', 'Headless'),
    createElement('div', 'agent-name', `${agentsState.headlessSessions.length} running outside run-story`),
  );
  const headerElement = createElement('div', 'agent-header');
  headerElement.append(titleElement);

  const bodyElement = createElement('div', 'agent-body');
  for (const headlessSession of agentsState.headlessSessions) {
    const detail = runDetails.get(headlessCardId(headlessSession));
    const rowElement = createElement('div', headlessCardId(headlessSession) === agentsState.selectedCardId ? 'headless-row is-selected' : 'headless-row');
    rowElement.append(
      createElement('div', 'agent-name', headlessSession.name || `Unnamed headless session ${headlessSession.pid}`),
      createElement('div', 'agent-state', headlessSession.status),
      createElement('div', 'agent-activity', detail === undefined ? 'Getting started' : describeActivity(detail.transcript)),
      createElement('div', 'agent-usage', describeUsage(detail?.tokens, detail?.costUsd)),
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

export function renderAgents(session: SessionView, agentTranscripts: Map<string, TranscriptView>, visibleAgents: AgentSummary[], visibleRuns: RunCard[], runDetails: Map<string, RunDetail>): void {
  const sessionStory = agentsState.stories.find(candidate => candidate.session === session.sessionId);
  const comms = sessionStory === undefined ? undefined : agentsState.commsByStory.get(sessionStory.id);
  const signature = JSON.stringify([
    describeCommsSignature(comms),
    session.pid,
    agentsState.isShowingDismissed,
    agentsState.selectedCardId,
    agentsState.cursorCardId,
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

  if (sessionStory !== undefined) {
    agentsElement.append(...createRequestCardElements(sessionStory.id, comms, () => void refresh()));
    const threadElement = createMessagesThreadElement(comms);
    if (threadElement !== undefined) {
      agentsElement.append(threadElement);
    }
  }

  if (agentsState.headlessSessions.length > 0) {
    agentsElement.append(createHeadlessGroupElement(runDetails));
  }

  for (const run of visibleRuns) {
    agentsElement.append(createRunCardElement(session, run, runDetails.get(run.agentId)));
  }

  for (const agent of visibleAgents) {
    const transcript = agentTranscripts.get(agent.agentId)!;
    const cardNames = describeAgentCard(agent);
    const titleElement = createElement('div', 'agent-title');
    titleElement.append(
      createElement('div', 'agent-role', cardNames.title),
      createElement('div', 'agent-name', cardNames.subtitle),
    );
    const dismissButton = createElement('button', 'agent-dismiss', closeSymbol);
    dismissButton.addEventListener('click', () => {
      const dismissedAgents = readStringSet(dismissedAgentsKey);
      dismissedAgents.add(`${session.sessionId}/${agent.agentId}`);
      writeStringSet(dismissedAgentsKey, dismissedAgents);
      void refresh();
    });
    const headerElement = createElement('div', 'agent-header');
    headerElement.append(
      titleElement,
      createElement('span', 'agent-state', agent.isFinished ? 'finished' : 'running'),
      dismissButton,
    );

    const bodyElement = createElement('div', 'agent-body');
    if (!agent.isFinished) {
      bodyElement.append(createElement('div', 'agent-activity', describeActivity(transcript)));
    }

    const latestMessage = transcript.entries.findLast(entry => entry.role === 'assistant' && entry.kind === 'text');
    if (latestMessage !== undefined) {
      const summaryLabel = agent.isFinished ? 'Result' : 'Latest update';
      bodyElement.append(
        createElement('div', 'agent-summary-label', summaryLabel),
        createElement('div', 'agent-summary', latestMessage.text),
      );
    }

    const agentProgressElement = createProgressElement(comms, agent.agentId);
    if (agentProgressElement !== undefined) {
      bodyElement.append(agentProgressElement);
    }

    const panelClasses = [agent.isFinished ? 'agent-panel is-finished' : 'agent-panel', agent.agentId === agentsState.cursorCardId ? 'is-cursor' : ''];
    const panelElement = createElement('div', panelClasses.join(' ').trim());
    panelElement.dataset.cardId = agent.agentId;
    panelElement.style.setProperty('--agent-hue', String(hueFor(agent.agentId)));
    panelElement.append(headerElement, bodyElement);
    agentsElement.append(panelElement);
  }

  agentsElement.scrollTop = scrollTop;
}
