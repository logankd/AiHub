import { createElement } from '../../shared/dom.ts';
import type { RunDetail, SessionView, TranscriptView } from '../../shared/types.ts';
import { openTerminal } from '../../terminal.ts';
import { resumeInAiHub } from './actions.ts';
import { centreElement, storyStripElement } from './elements.ts';
import { createEntryElements, describeChatStatus, describeUsage } from './format.ts';
import { agentsState, placeholderClass, storyFieldClass, storyNameClass } from './state.ts';

export function renderCentre(session: SessionView, transcript: TranscriptView): void {
  const signature = session.isHosted
    ? JSON.stringify([session.pid, true])
    : JSON.stringify([session.pid, false, session.sessionId, transcript.version, agentsState.pendingResumes.has(session.pid)]);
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

  if (session.isHosted) {
    const terminalElement = createElement('div', 'terminal-host');
    centreElement.append(terminalElement);
    agentsState.disposeTerminal = openTerminal(terminalElement, session.pid, session.tool === 'claude');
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

  centreElement.append(...createEntryElements(transcript, transcript.entries.length));
  centreElement.scrollTop = isSameSession && !isScrolledToBottom ? scrollTop : centreElement.scrollHeight;
}

export function renderCardCentre(cardId: string, stateText: string, terminalPid: number | undefined, detail: RunDetail): void {
  const signature = JSON.stringify(['card', cardId, terminalPid, stateText, detail.transcript.version, detail.tokens, detail.costUsd]);
  if (signature === agentsState.centreSignature) {
    return;
  }

  agentsState.centreSignature = signature;
  agentsState.disposeTerminal?.();
  agentsState.disposeTerminal = undefined;
  centreElement.replaceChildren();

  if (terminalPid !== undefined) {
    const terminalElement = createElement('div', 'terminal-host');
    centreElement.append(terminalElement);
    agentsState.disposeTerminal = openTerminal(terminalElement, terminalPid, false);
    return;
  }

  const toolbarElement = createElement('div', 'centre-toolbar');
  toolbarElement.append(createElement('span', placeholderClass, `${stateText}. ${describeUsage(detail.tokens, detail.costUsd)}`));
  centreElement.append(toolbarElement, ...createEntryElements(detail.transcript, detail.transcript.entries.length));
  centreElement.scrollTop = centreElement.scrollHeight;
}

export function renderStoryStrip(session: SessionView | undefined): void {
  const story = session === undefined ? undefined : agentsState.stories.find(candidate => candidate.session === session.sessionId);
  const chat = session === undefined ? undefined : agentsState.hostedChatRows.find(candidate => candidate.sessionId === session.sessionId);
  const status = session === undefined || story === undefined ? undefined : describeChatStatus(session, story, chat, agentsState.lostChats);
  const linkCount = story === undefined ? 0 : agentsState.linkCounts.get(story.id) ?? 0;
  const signature = JSON.stringify([story, status, linkCount]);
  if (signature === agentsState.storyStripSignature) {
    return;
  }

  agentsState.storyStripSignature = signature;
  storyStripElement.hidden = story === undefined;
  storyStripElement.classList.toggle('is-attention', status?.isAttention === true);
  storyStripElement.replaceChildren();
  if (story === undefined) {
    return;
  }

  storyStripElement.append(
    createElement('strong', storyNameClass, story.id),
    createElement('span', storyFieldClass, `phase: ${story.phase}`),
    createElement('span', storyFieldClass, `slice: ${story.slice}`),
    createElement('span', storyFieldClass, `gate: ${story.gate}`),
    createSessionIdElement(story.session, session?.peerName),
  );
  if (linkCount > 0) {
    storyStripElement.append(createElement('span', storyFieldClass, `links: ${linkCount}`));
  }

  if (story.unparsedLines.length > 0) {
    storyStripElement.append(createElement('span', 'story-status', `unparsed state.md lines: ${story.unparsedLines.join(' | ')}`));
  }

  if (status !== undefined) {
    storyStripElement.append(createElement('span', 'story-status', status.text));
  }

  if (story.hasFindings) {
    const findingsLink = createElement('a', 'story-findings', 'findings') as HTMLAnchorElement;
    findingsLink.href = `/api/stories/${story.id}/findings`;
    findingsLink.target = '_blank';
    storyStripElement.append(findingsLink);
  }
}

function createSessionIdElement(sessionId: string, peerName: string | undefined): HTMLElement {
  const label = peerName ?? sessionId.slice(0, 8);
  const sessionElement = createElement('span', storyFieldClass, `session: ${label}`);
  sessionElement.classList.add('story-session');
  sessionElement.title = peerName === undefined ? sessionId : `${peerName} (${sessionId})`;
  sessionElement.addEventListener('click', () => {
    navigator.clipboard.writeText(sessionId)
      .catch(error => console.warn('AiHub story strip: clipboard write failed', error));
  });
  return sessionElement;
}
