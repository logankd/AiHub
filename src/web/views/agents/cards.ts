import { type CommsData, createMessagesThreadElement, createRequestCardElements, describeCommsSignature, describeProgress } from '../../comms.ts';
import { showAlert } from '../../shared/dialog.ts';
import { createElement } from '../../shared/dom.ts';
import { readErrorMessage } from '../../shared/api.ts';
import { describeAge } from '../../shared/age.ts';
import { readStringSet, writeStringSet } from '../../shared/storage.ts';
import type { AgentSummary, RunCard, RunDetail, SessionSummary, TranscriptView } from '../../shared/types.ts';
import { getNeeds, markNeedSeen } from '../../shell/needsBadge.ts';
import { agentsElement } from './elements.ts';
import { describeActivity, describeAgentCard, headlessCardId, hueFor, humanizeAgentType } from './format.ts';
import { refresh } from './refresh.ts';
import { describeLatestProgress, describeRunRow, describeSessionRow, describeSubagentRow, findChatReviewNeedId, findRunReviewNeedId, rowGroupHeadings, rowGroupOrder } from './rowState.ts';
import type { RowDescription, RowMark } from './rowState.ts';
import { agentsState, closeSymbol, dismissedAgentsKey, hiddenSessionsKey, selectedPidKey } from './state.ts';
import { updateStoryPills } from './storyPills.ts';
import type { StoryChild } from './storyPills.ts';

const millisecondsPerMinute = 60000;
const subRowClass = 'is-sub-row';
const selectedClass = 'is-selected';
const rowLineClass = 'row-line';
const agentRoleClass = 'agent-role';
const agentNameClass = 'agent-name';

async function rerunAgent(run: RunCard): Promise<void> {
  const response = await fetch(`/api/agents/${encodeURIComponent(run.agentId)}/rerun`, { method: 'POST' });
  if (!response.ok) {
    await showAlert(await readErrorMessage(response));
    return;
  }

  agentsState.selectedCardId = (await response.json()).agentId;
  await refresh();
}

function createMarkElement(mark: RowMark): HTMLElement {
  const markElement = createElement('span', 'state');
  markElement.dataset.s = mark;
  return markElement;
}

function createRowElement(cardId: string, extraClasses: string[]): HTMLElement {
  const classNames = ['agent-panel', 'agent-row', ...extraClasses, cardId === agentsState.cursorCardId ? 'is-cursor' : ''].filter(className => className !== '');
  const rowElement = createElement('div', classNames.join(' '));
  rowElement.dataset.cardId = cardId;
  rowElement.style.setProperty('--agent-hue', String(hueFor(cardId)));
  return rowElement;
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

function createRunRowElement(sessionId: string, run: RunCard, detail: RunDetail | undefined, comms: CommsData | undefined): HTMLElement {
  const description = describeRunRow(run, getNeeds());
  const progressText = describeProgress(comms, run.agentId);
  const isRunning = run.state === 'running';
  const lineText = progressText ?? (isRunning && detail !== undefined ? describeActivity(detail.transcript) : run.summary);
  const rowElement = createRowElement(run.agentId, ['is-run', subRowClass, run.agentId === agentsState.selectedCardId ? selectedClass : '']);
  rowElement.append(
    createMarkElement(description.mark),
    createElement('span', agentRoleClass, humanizeAgentType(run.role)),
    createElement('span', agentNameClass, run.kind === 'visible' ? `hosted · ${run.tool}` : `headless · ${run.tool}`),
    createElement('span', rowLineClass, lineText),
  );
  if (run.state === 'ended (AiHub restarted)') {
    const rerunButton = createElement('button', 'rerun-button', 'Re-run');
    rerunButton.addEventListener('click', clickEvent => {
      clickEvent.stopPropagation();
      void rerunAgent(run);
    });
    rowElement.append(rerunButton);
  }

  if (!isRunning) {
    rowElement.append(createDismissButton(sessionId, run.agentId, humanizeAgentType(run.role)));
  }

  rowElement.title = `${run.state}: ${run.summary}`;
  rowElement.addEventListener('click', () => {
    agentsState.selectedCardId = run.agentId;
    const needId = findRunReviewNeedId(getNeeds(), run.agentId);
    if (needId !== undefined) {
      void markNeedSeen(needId);
    }

    void refresh();
  });
  return rowElement;
}

function createSubagentRowElement(sessionId: string, agent: AgentSummary, transcript: TranscriptView, comms: CommsData | undefined): HTMLElement {
  const description = describeSubagentRow(agent);
  const cardNames = describeAgentCard(agent);
  const latestMessage = transcript.entries.findLast(entry => entry.role === 'assistant' && entry.kind === 'text');
  const lineText = describeProgress(comms, agent.agentId) ?? (agent.isFinished ? latestMessage?.text : describeActivity(transcript)) ?? description.text;
  const rowElement = createRowElement(agent.agentId, [subRowClass, agent.isFinished ? 'is-finished' : '']);
  rowElement.append(
    createMarkElement(description.mark),
    createElement('span', agentRoleClass, cardNames.title),
    createElement('span', agentNameClass, cardNames.subtitle),
    createElement('span', rowLineClass, lineText),
  );
  rowElement.title = latestMessage?.text ?? cardNames.title;
  rowElement.append(createDismissButton(sessionId, agent.agentId, cardNames.title));
  return rowElement;
}

export function createHeadlessGroupElement(runDetails: Map<string, RunDetail>): HTMLElement {
  const titleElement = createElement('div', 'agent-title');
  titleElement.append(
    createElement('div', agentRoleClass, 'Headless'),
    createElement('div', agentNameClass, `${agentsState.headlessSessions.length} running outside run-story`),
  );
  const headerElement = createElement('div', 'agent-header');
  headerElement.append(titleElement);

  const bodyElement = createElement('div', 'agent-body');
  for (const headlessSession of agentsState.headlessSessions) {
    const detail = runDetails.get(headlessCardId(headlessSession));
    const rowElement = createElement('div', headlessCardId(headlessSession) === agentsState.selectedCardId ? `headless-row ${selectedClass}` : 'headless-row');
    rowElement.append(
      createElement('div', agentNameClass, headlessSession.name || `Unnamed headless session ${headlessSession.pid}`),
      createElement('div', 'agent-state', headlessSession.status),
      createElement('div', 'agent-activity', detail === undefined ? 'Getting started' : describeActivity(detail.transcript)),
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

function createHeadlessRowElement(headlessSession: SessionSummary, detail: RunDetail | undefined): HTMLElement {
  const cardId = headlessCardId(headlessSession);
  const mark: RowMark = headlessSession.status === 'busy' ? 'run' : 'done';
  const rowElement = createRowElement(cardId, [subRowClass, cardId === agentsState.selectedCardId ? selectedClass : '']);
  rowElement.append(
    createMarkElement(mark),
    createElement('span', agentRoleClass, 'Headless'),
    createElement('span', agentNameClass, headlessSession.name || `Unnamed headless session ${headlessSession.pid}`),
    createElement('span', rowLineClass, detail === undefined ? 'Getting started' : describeActivity(detail.transcript)),
  );
  rowElement.addEventListener('click', () => {
    agentsState.selectedCardId = cardId;
    void refresh();
  });
  return rowElement;
}

interface SessionRowModel {
  session: SessionSummary;
  name: string;
  description: RowDescription;
  progressText: string | undefined;
  ageText: string;
}

function createSessionRowElement(model: SessionRowModel): HTMLElement {
  const cardId = `session:${model.session.pid}`;
  const rowElement = createRowElement(cardId, ['session-row', model.session.pid === agentsState.selectedPid ? selectedClass : '']);
  rowElement.dataset.group = model.description.group;
  rowElement.title = model.session.cwd;
  rowElement.append(
    createMarkElement(model.description.mark),
    createElement('span', 'row-name', model.name),
    createElement('span', 'row-text', model.description.text),
  );
  if (model.progressText !== undefined) {
    rowElement.append(createElement('span', rowLineClass, model.progressText));
  }

  if (model.ageText !== '') {
    rowElement.append(createElement('span', 'row-age', model.ageText));
  }

  rowElement.addEventListener('click', () => selectSession(model.session));
  return rowElement;
}

export function selectSession(session: SessionSummary): void {
  agentsState.selectedPid = session.pid;
  localStorage.setItem(selectedPidKey, String(session.pid));
  agentsState.selectedCardId = undefined;
  const needId = findChatReviewNeedId(getNeeds(), session.sessionId);
  if (needId !== undefined) {
    void markNeedSeen(needId);
  }

  void refresh();
}

function buildSessionRowModels(nowMilliseconds: number): SessionRowModel[] {
  const hiddenSessions = readStringSet(hiddenSessionsKey);
  const needs = getNeeds();
  let unnamedCount = 0;
  return agentsState.latestSessions.filter(candidate => !hiddenSessions.has(candidate.sessionId)).map(candidate => {
    const story = agentsState.stories.find(storyCandidate => storyCandidate.session === candidate.sessionId);
    const chat = agentsState.hostedChatRows.find(chatCandidate => chatCandidate.sessionId === candidate.sessionId);
    const comms = story === undefined ? undefined : agentsState.commsByStory.get(story.id);
    const description = describeSessionRow(candidate, story, chat, comms, agentsState.lostChats, needs, agentsState.runs);
    let name = story?.id ?? candidate.name;
    if (!name) {
      unnamedCount += 1;
      name = `Unnamed session ${unnamedCount}`;
    }

    return {
      session: candidate,
      name,
      description,
      progressText: describeLatestProgress(comms),
      ageText: description.group === 'input' ? describeAge(description.sinceMilliseconds, nowMilliseconds) : '',
    };
  });
}

export function renderAgents(session: SessionSummary, agentTranscripts: Map<string, TranscriptView>, visibleAgents: AgentSummary[], visibleRuns: RunCard[], runDetails: Map<string, RunDetail>): void {
  const sessionStory = agentsState.stories.find(candidate => candidate.session === session.sessionId);
  const comms = sessionStory === undefined ? undefined : agentsState.commsByStory.get(sessionStory.id);
  const needs = getNeeds();
  const nowMilliseconds = Date.now();
  const storyRuns = sessionStory === undefined ? [] : visibleRuns.filter(run => run.story === sessionStory.id);
  const otherRuns = visibleRuns.filter(run => !storyRuns.includes(run));
  const runIds = new Set(visibleRuns.map(run => run.agentId));
  const roleAgents = sessionStory === undefined ? [] : visibleAgents.filter(agent => agent.roleName !== undefined && !runIds.has(agent.agentId));
  const plainAgents = visibleAgents.filter(agent => !roleAgents.includes(agent) && !runIds.has(agent.agentId));
  const children: StoryChild[] = [
    ...storyRuns.map(run => ({
      agentId: run.agentId,
      role: humanizeAgentType(run.role),
      mark: describeRunRow(run, needs).mark,
      progressText: describeProgress(comms, run.agentId) ?? run.summary,
      latestText: undefined,
      isRun: true,
    })),
    ...roleAgents.map(agent => ({
      agentId: agent.agentId,
      role: humanizeAgentType(agent.roleName!),
      mark: describeSubagentRow(agent).mark,
      progressText: describeProgress(comms, agent.agentId),
      latestText: agentTranscripts.get(agent.agentId)?.entries.findLast(entry => entry.role === 'assistant' && entry.kind === 'text')?.text,
      isRun: false,
    })),
  ];
  updateStoryPills(children);

  const rowModels = buildSessionRowModels(nowMilliseconds);
  const signature = JSON.stringify([
    describeCommsSignature(comms),
    session.pid,
    agentsState.isShowingDismissed,
    agentsState.selectedCardId,
    agentsState.cursorCardId,
    rowModels.map(model => [model.session.pid, model.name, model.description, model.progressText, model.ageText]),
    needs.map(need => need.id),
    Math.floor(nowMilliseconds / millisecondsPerMinute),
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

  for (const group of rowGroupOrder) {
    const groupModels = rowModels.filter(model => model.description.group === group);
    if (groupModels.length === 0) {
      continue;
    }

    const headingElement = createElement('div', 'agent-group-heading', rowGroupHeadings[group]);
    headingElement.dataset.group = group;
    agentsElement.append(headingElement);
    for (const model of groupModels) {
      agentsElement.append(createSessionRowElement(model));
      if (model.session.pid !== session.pid) {
        continue;
      }

      for (const headlessSession of agentsState.headlessSessions) {
        agentsElement.append(createHeadlessRowElement(headlessSession, runDetails.get(headlessCardId(headlessSession))));
      }

      for (const run of otherRuns) {
        agentsElement.append(createRunRowElement(session.sessionId, run, runDetails.get(run.agentId), agentsState.commsByStory.get(run.story)));
      }

      for (const agent of plainAgents) {
        agentsElement.append(createSubagentRowElement(session.sessionId, agent, agentTranscripts.get(agent.agentId)!, comms));
      }
    }
  }

  console.debug('AiHub agents: rows rendered', { sessionRows: rowModels.length, children: children.length, otherRuns: otherRuns.length, plainAgents: plainAgents.length, needs: needs.length });
  agentsElement.scrollTop = scrollTop;
}
