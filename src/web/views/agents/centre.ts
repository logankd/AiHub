import { showStatusToast } from '../../notifications.ts';
import { createElement } from '../../shared/dom.ts';
import { getFactoryOverview, readFactorySignature } from '../../shared/factoryState.ts';
import type { RunDetail, SessionView, StoryStatus, TranscriptView } from '../../shared/types.ts';
import { openTerminal } from '../../terminal.ts';
import { createStoryStripScorecard } from '../qualityScorecard.ts';
import { resumeInAiHub } from './actions.ts';
import { centreElement, storyStripElement } from './elements.ts';
import { createEntryElements, describeChatStatus, describeUsage } from './format.ts';
import { agentsState, placeholderClass, storyFieldClass, storyNameClass } from './state.ts';
import { createStepper } from './stepper.ts';
import { getStoryCostUsd } from './storyCosts.ts';

const narrowQuery = window.matchMedia('(max-width: 900px)');
const terminalPids = new Set<number>();
let lastCentre: { session: SessionView; transcript: TranscriptView } | undefined;

narrowQuery.addEventListener('change', () => {
  console.debug('AiHub centre: width changed', { isNarrow: narrowQuery.matches });
  const agentsViewElement = document.querySelector<HTMLElement>('#agents-view');
  if (lastCentre === undefined || agentsViewElement?.hidden === true || !agentsState.centreSignature.startsWith(`[${lastCentre.session.pid},`)) {
    console.debug('AiHub centre: width change ignored', { hasLastCentre: lastCentre !== undefined, isViewHidden: agentsViewElement?.hidden === true, centreSignature: agentsState.centreSignature });
    return;
  }

  renderCentre(lastCentre.session, lastCentre.transcript);
});

function chooseHostedMode(pid: number): { mode: 'feed' | 'terminal'; reason: string } {
  if (!narrowQuery.matches) {
    return { mode: 'terminal', reason: 'wide screen' };
  }

  if (terminalPids.has(pid)) {
    return { mode: 'terminal', reason: 'user opened the terminal' };
  }

  return { mode: 'feed', reason: 'narrow screen default' };
}

function switchHostedMode(pid: number, isTerminal: boolean): void {
  if (isTerminal) {
    terminalPids.add(pid);
  } else {
    terminalPids.delete(pid);
  }

  agentsState.centreSignature = '';
  if (lastCentre !== undefined) {
    renderCentre(lastCentre.session, lastCentre.transcript);
  }
}

function createHostedToolbar(pid: number, isTerminal: boolean): HTMLElement {
  const toolbarElement = createElement('div', 'centre-toolbar');
  const button = createElement('button', 'resume-button', isTerminal ? 'Back to activity' : 'Open terminal');
  button.setAttribute('type', 'button');
  button.addEventListener('click', () => switchHostedMode(pid, !isTerminal));
  toolbarElement.append(button);
  return toolbarElement;
}

export function renderCentre(session: SessionView, transcript: TranscriptView): void {
  lastCentre = { session, transcript };
  const hostedMode = session.isHosted ? chooseHostedMode(session.pid) : undefined;
  let signature: string;
  if (hostedMode === undefined) {
    signature = JSON.stringify([session.pid, false, session.sessionId, transcript.version, agentsState.pendingResumes.has(session.pid)]);
  } else if (hostedMode.mode === 'feed') {
    signature = JSON.stringify([session.pid, true, 'feed', transcript.version]);
  } else {
    signature = JSON.stringify([session.pid, true, 'terminal', narrowQuery.matches]);
  }
  if (signature === agentsState.centreSignature) {
    return;
  }

  const isSameSession = agentsState.centreSignature.startsWith(`[${session.pid},`);
  const isScrolledToBottom = centreElement.scrollTop + centreElement.clientHeight >= centreElement.scrollHeight - 4;
  const scrollTop = centreElement.scrollTop;
  agentsState.centreSignature = signature;
  agentsState.disposeTerminal?.();
  agentsState.disposeTerminal = undefined;
  centreElement.replaceChildren();

  if (hostedMode !== undefined) {
    console.debug('AiHub centre: hosted chat mode', { pid: session.pid, mode: hostedMode.mode, reason: hostedMode.reason });
    const isTerminal = hostedMode.mode === 'terminal';
    if (!isTerminal || narrowQuery.matches) {
      centreElement.append(createHostedToolbar(session.pid, isTerminal));
    }

    if (isTerminal) {
      const terminalElement = createElement('div', 'terminal-host');
      centreElement.append(terminalElement);
      agentsState.disposeTerminal = openTerminal(terminalElement, session.pid, session.tool);
      return;
    }

    if (transcript.entries.length === 0 && !transcript.isTailTooLarge) {
      centreElement.append(createElement('div', placeholderClass, 'No activity yet'));
      return;
    }

    centreElement.append(...createEntryElements(transcript, transcript.entries.length, `session:${session.pid}`));
    centreElement.scrollTop = isSameSession && !isScrolledToBottom ? scrollTop : centreElement.scrollHeight;
    return;
  }

  const toolbarElement = createElement('div', 'centre-toolbar');
  if (agentsState.pendingResumes.has(session.pid)) {
    toolbarElement.append(createElement('span', placeholderClass, 'Waiting for the original to close'));
  } else {
    const resumeButton = createElement('button', 'resume-button', 'Resume in AiHub');
    resumeButton.addEventListener('click', () => void resumeInAiHub(session));
    toolbarElement.append(resumeButton);
  }

  centreElement.append(toolbarElement);

  centreElement.append(...createEntryElements(transcript, transcript.entries.length, `session:${session.pid}`));
  centreElement.scrollTop = isSameSession && !isScrolledToBottom ? scrollTop : centreElement.scrollHeight;
}

export function renderCardCentre(cardId: string, stateText: string, terminalPid: number | undefined, detail: RunDetail): void {
  const signature = JSON.stringify(['card', cardId, terminalPid, stateText, detail.transcript.version, detail.tokens, detail.costUsd]);
  if (signature === agentsState.centreSignature) {
    return;
  }

  lastCentre = undefined;
  agentsState.centreSignature = signature;
  agentsState.disposeTerminal?.();
  agentsState.disposeTerminal = undefined;
  centreElement.replaceChildren();

  if (terminalPid !== undefined) {
    const terminalElement = createElement('div', 'terminal-host');
    centreElement.append(terminalElement);
    agentsState.disposeTerminal = openTerminal(terminalElement, terminalPid, undefined);
    return;
  }

  const toolbarElement = createElement('div', 'centre-toolbar');
  toolbarElement.append(createElement('span', placeholderClass, `${stateText}. ${describeUsage(detail.tokens, detail.costUsd)}`));
  centreElement.append(toolbarElement, ...createEntryElements(detail.transcript, detail.transcript.entries.length, `card:${cardId}`));
  centreElement.scrollTop = centreElement.scrollHeight;
}

export function renderStoryStrip(session: SessionView | undefined): void {
  const story = session === undefined ? undefined : agentsState.stories.find(candidate => candidate.session === session.sessionId);
  const chat = session === undefined ? undefined : agentsState.hostedChatRows.find(candidate => candidate.sessionId === session.sessionId);
  const status = session === undefined ? undefined : describeChatStatus(session, story, chat, agentsState.lostChats);
  const linkCount = story === undefined ? 0 : agentsState.linkCounts.get(story.id) ?? 0;
  const costUsd = story === undefined ? undefined : getStoryCostUsd(story.id);
  const qualitySummary = story === undefined ? undefined : getFactoryOverview()?.qualityGatesByStory[story.id];
  const signature = JSON.stringify([session?.sessionId, session?.name, session?.status, session?.peerName, story, status, linkCount, costUsd, readFactorySignature()]);
  if (signature === agentsState.storyStripSignature) {
    return;
  }

  agentsState.storyStripSignature = signature;
  storyStripElement.hidden = session === undefined;
  storyStripElement.classList.toggle('is-attention', status?.isAttention === true);
  storyStripElement.replaceChildren();
  if (session === undefined) {
    return;
  }

  if (story === undefined) {
    renderSessionStrip(session, status);
    return;
  }

  const stepperElement = createStepper(story, costUsd);
  storyStripElement.append(createElement('strong', storyNameClass, story.id));
  if (stepperElement === undefined) {
    storyStripElement.append(
      createElement('span', storyFieldClass, `phase: ${story.phase}`),
      createElement('span', storyFieldClass, `slice: ${story.slice}`),
      createElement('span', storyFieldClass, `gate: ${story.gate}`),
    );
  } else {
    storyStripElement.append(stepperElement, createElement('span', storyFieldClass, `slice ${story.slice}`));
  }

  storyStripElement.append(createSessionIdElement(story.session, session?.peerName));
  if (linkCount > 0) {
    storyStripElement.append(createElement('span', storyFieldClass, `links: ${linkCount}`));
  }

  if (story.unparsedLines.length > 0) {
    storyStripElement.append(createElement('span', 'story-status', `unparsed state.md lines: ${story.unparsedLines.join(' | ')}`));
  }

  if (status !== undefined) {
    storyStripElement.append(createElement('span', 'story-status', status.text));
  }

  if (story.hasFindings && stepperElement === undefined) {
    const findingsLink = createElement('a', 'story-findings', 'findings') as HTMLAnchorElement;
    findingsLink.href = `/api/stories/${story.id}/findings`;
    findingsLink.target = '_blank';
    storyStripElement.append(findingsLink);
  }

  const scorecardElement = createStoryStripScorecard(qualitySummary);
  if (scorecardElement !== undefined) {
    storyStripElement.append(scorecardElement);
  }
}

// A session with no run-story story still gets the strip: its name, busy or idle, and the copyable session id.
function renderSessionStrip(session: SessionView, status: StoryStatus | undefined): void {
  storyStripElement.append(
    createElement('strong', storyNameClass, session.name),
    createElement('span', storyFieldClass, session.status),
    createSessionIdElement(session.sessionId, session.peerName),
  );
  if (status !== undefined) {
    storyStripElement.append(createElement('span', 'story-status', status.text));
  }
}

function createSessionIdElement(sessionId: string, peerName: string | undefined): HTMLElement {
  const label = peerName ?? sessionId.slice(0, 8);
  const sessionElement = createElement('button', storyFieldClass, `session: ${label}`);
  sessionElement.classList.add('story-session');
  sessionElement.setAttribute('type', 'button');
  sessionElement.setAttribute('aria-label', `Copy session id ${sessionId}`);
  sessionElement.title = peerName === undefined ? sessionId : `${peerName} (${sessionId})`;
  sessionElement.addEventListener('click', () => {
    navigator.clipboard.writeText(sessionId)
      .then(() => showStatusToast('Session id copied'))
      .catch(error => {
        console.warn('AiHub story strip: clipboard write failed', { sessionId, error });
        showStatusToast('Could not copy the session id');
      });
  });
  return sessionElement;
}
