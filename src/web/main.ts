import { createMessagesThreadElement, createProgressElement, createRequestCardElements, describeCommsSignature, fetchComms, listPanelRequests } from './comms.ts';
import type { CommsData } from './comms.ts';
import { fetchNotifications, renderToasts, setUpEnableButton } from './notifications.ts';
import { openTerminal } from './terminal.ts';

type SessionStatus = 'busy' | 'idle';

interface AgentSummary {
  agentId: string;
  agentType: string;
  description: string;
  isFinished: boolean;
  startedAt: number;
  roleName?: string;
  model?: string;
}

interface SessionSummary {
  tool: 'claude' | 'agy';
  pid: number;
  sessionId: string;
  name: string;
  cwd: string;
  startedAt: number;
  status: SessionStatus;
  agents: AgentSummary[];
}

type SessionView = SessionSummary & { isHosted: boolean };

interface RunCard {
  agentId: string;
  kind: 'subagent' | 'headless' | 'visible';
  story: string;
  sessionId: string;
  role: string;
  state: string;
  summary: string;
  tool?: 'claude' | 'agy';
  model?: string;
  terminalPid?: number;
  tokens?: TokenTotals;
  costUsd?: number;
}

interface SessionsResponse {
  sessions: SessionView[];
  runs: RunCard[];
  headless: SessionSummary[];
}

interface RunDetail {
  transcript: TranscriptView;
  tokens?: TokenTotals;
  costUsd?: number;
}

interface TranscriptEntry {
  role: 'user' | 'assistant';
  kind: 'text' | 'tool_use' | 'tool_result';
  text: string;
}

interface TranscriptView {
  version: number;
  entries: TranscriptEntry[];
  isTailTooLarge: boolean;
}

interface StoryState {
  id: string;
  root: string;
  session: string;
  phase: string;
  slice: string;
  gate: string;
  done: string;
  skipped: string;
  next: string;
  openQuestions: string[];
  unparsedLines: string[];
  isDone: boolean;
  hasFindings: boolean;
}

interface ConfigView {
  storyRoots: string[];
  prices: Record<string, object>;
  slack: { isEnabled: boolean; target: string; delaySeconds: number };
  isInvalid: boolean;
}

interface RunEvent {
  ts: string;
  runId: string;
  source: string;
  kind: string;
  text?: string;
  details?: unknown;
}

interface RunView {
  runId: string;
  events: RunEvent[];
}

interface TokenTotals {
  input: number;
  output: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  cacheRead: number;
}

interface StoryCostPart {
  kind: 'session' | 'agent';
  id: string;
  label: string;
  tokens: TokenTotals;
  costUsd?: number;
}

interface CostSummary {
  tokens: TokenTotals;
  costUsd?: number;
  isEstimated: boolean;
  unpricedModels: string[];
  parts: StoryCostPart[];
  missingSessionIds: string[];
}

interface StoryRuns {
  runs: RunView[];
  cost?: CostSummary;
}

interface StoryStatus {
  text: string;
  isAttention: boolean;
  badge?: 'done' | 'waiting';
}

interface HostedChatRow {
  sessionId?: string;
  pid: number;
  cwd: string;
  state: string;
  lostReason?: string;
  lastLine?: 'done' | 'waiting';
  story?: { id: string; phase: string; gate: string };
}

const pollIntervalMilliseconds = 3000;
const agentHueSteps = 12;
const activityByTool: Record<string, string> = {
  Read: 'Reading files',
  Edit: 'Editing files',
  Write: 'Writing files',
  NotebookEdit: 'Editing a notebook',
  Bash: 'Running a command',
  PowerShell: 'Running a command',
  Grep: 'Searching the code',
  Glob: 'Looking for files',
  WebFetch: 'Reading a web page',
  WebSearch: 'Searching the web',
  Agent: 'Handing work to another agent',
  Skill: 'Following a skill',
  ToolSearch: 'Loading tools',
};
interface FocusRequest {
  sequence: number;
  pid: number;
  creator?: { sessionId: string; pids: number[] };
}

const hiddenSessionsKey = 'aihub.hiddenSessions';
const dismissedAgentsKey = 'aihub.dismissedAgents';
const lastFolderKey = 'aihub.lastFolder';
const selectedPidKey = 'aihub.selectedPid';
const agentsWidthKey = 'aihub.agentsWidth';
const shellWidthKey = 'aihub.shellWidth';
const isShellOpenKey = 'aihub.isShellOpen';
const minimumSideWidth = 200;
const minimumCentreWidth = 320;
const keyboardResizeStep = 20;
const waitingSuffix = ' (waiting for the original to close)';
const closeSymbol = '✕';
const placeholderClass = 'placeholder';
const storyNameClass = 'story-name';
const storyFieldClass = 'story-field';
const emptyTranscript: TranscriptView = { version: 0, entries: [], isTailTooLarge: false };
const headlessCardPrefix = 'headless:';
const generalPurposeAgentType = 'general-purpose';

const tabsElement = document.querySelector<HTMLElement>('#tabs')!;
const agentsElement = document.querySelector<HTMLElement>('#agents')!;
const centreElement = document.querySelector<HTMLElement>('#centre')!;
const agentsResizerElement = document.querySelector<HTMLElement>('#agents-resizer')!;
const shellElement = document.querySelector<HTMLElement>('#shell')!;
const shellResizerElement = document.querySelector<HTMLElement>('#shell-resizer')!;
const shellToggleElement = document.querySelector<HTMLButtonElement>('#shell-toggle')!;
const storiesToggleElement = document.querySelector<HTMLButtonElement>('#stories-toggle')!;
const workspaceElement = document.querySelector<HTMLElement>('#workspace')!;
const storyStripElement = document.querySelector<HTMLElement>('#story-strip')!;
const lostChatsElement = document.querySelector<HTMLElement>('#lost-chats')!;
const storiesViewElement = document.querySelector<HTMLElement>('#stories-view')!;
const configBannerElement = document.querySelector<HTMLElement>('#config-banner')!;
const hideDoneInputElement = document.querySelector<HTMLInputElement>('#hide-done')!;
const storiesListElement = document.querySelector<HTMLElement>('#stories-list')!;
const configEditorElement = document.querySelector<HTMLFormElement>('#config-editor')!;
const storyRootsInputElement = document.querySelector<HTMLTextAreaElement>('#story-roots')!;
const pricesInputElement = document.querySelector<HTMLTextAreaElement>('#prices')!;
const slackEnabledInputElement = document.querySelector<HTMLInputElement>('#slack-enabled')!;
const slackTargetInputElement = document.querySelector<HTMLInputElement>('#slack-target')!;
const slackDelayInputElement = document.querySelector<HTMLInputElement>('#slack-delay')!;
const configStatusElement = document.querySelector<HTMLElement>('#config-status')!;

let selectedPid = Number(localStorage.getItem(selectedPidKey) ?? '0');
const pendingResumes = new Map<number, SessionView>();
let isShowingDismissed = false;
let tabsSignature = '';
let agentsSignature = '';
let centreSignature = '';
let storyStripSignature = '';
let storiesListSignature = '';
let lostChatsSignature = '';
let isShowingStories = false;
let stories: StoryState[] = [];
let lostChats: HostedChatRow[] = [];
let hostedChatRows: HostedChatRow[] = [];
let runs: RunCard[] = [];
let commsByStory = new Map<string, CommsData>();
let headlessSessions: SessionSummary[] = [];
let latestSessions: SessionSummary[] = [];
let selectedCardId: string | undefined;
let timelineStoryId: string | undefined;
let timelineRuns: StoryRuns | undefined;
let disposeTerminal: (() => void) | undefined;
// Undefined until the first poll, so a page reload does not jump to an old shell launch.
let focusSequence: number | undefined;

function readStringSet(storageKey: string): Set<string> {
  return new Set<string>(JSON.parse(localStorage.getItem(storageKey) ?? '[]'));
}

function writeStringSet(storageKey: string, values: Set<string>): void {
  localStorage.setItem(storageKey, JSON.stringify([...values]));
}

async function fetchJson<TResult>(url: string): Promise<TResult> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`${url} returned ${response.status}`);
  }

  return await response.json() as TResult;
}

function createElement(tagName: string, className: string, text = ''): HTMLElement {
  const element = document.createElement(tagName);
  element.className = className;
  element.textContent = text;
  return element;
}

async function postJson(url: string, body: object): Promise<Response> {
  return await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

async function readErrorMessage(response: Response): Promise<string> {
  try {
    return (await response.json()).error;
  } catch {
    return response.statusText;
  }
}

function createEntryElements(transcript: TranscriptView, entryCount: number): HTMLElement[] {
  if (transcript.entries.length === 0 && transcript.isTailTooLarge) {
    return [createElement('div', placeholderClass, 'latest entry too large to show')];
  }

  return transcript.entries
    .slice(-entryCount)
    .map(entry => createElement('div', `entry is-${entry.role} is-${entry.kind}`, entry.text));
}

function describeChatStatus(session: SessionView | undefined, story: StoryState | undefined, chat: HostedChatRow | undefined): StoryStatus | undefined {
  if (session !== undefined) {
    const waitingRequestCount = story === undefined ? 0 : listPanelRequests(commsByStory.get(story.id)).length;
    if (waitingRequestCount > 0) {
      return { text: `${waitingRequestCount} access ${waitingRequestCount === 1 ? 'request' : 'requests'} waiting for you`, isAttention: true };
    }

    const runningRunCount = story === undefined ? 0 : runs.filter(run => run.story === story.id && run.state === 'running').length;
    const runningAgentCount = session.agents.filter(agent => !agent.isFinished).length + runningRunCount;
    if (runningAgentCount > 0) {
      return { text: `busy: ${runningAgentCount} agents`, isAttention: false };
    }
  }

  if (story !== undefined && lostChats.some(lostChat => lostChat.story?.id === story.id)) {
    return { text: `chat lost: ${story.gate}`, isAttention: true };
  }

  if (session === undefined || session.status !== 'idle') {
    return undefined;
  }

  if (story?.isDone) {
    return { text: 'done', isAttention: false, badge: 'done' };
  }

  if (story !== undefined && story.gate !== '' && story.gate !== '-') {
    return { text: story.gate, isAttention: true };
  }

  if (chat?.lastLine === 'done') {
    return { text: 'done', isAttention: false, badge: 'done' };
  }

  if (chat?.lastLine === 'waiting') {
    return { text: 'waiting for you', isAttention: true, badge: 'waiting' };
  }

  return story === undefined ? undefined : { text: 'waiting for you', isAttention: false };
}

function renderTabs(visibleSessions: SessionView[]): void {
  const tabStatuses = visibleSessions.map(session => {
    const story = stories.find(candidate => candidate.session === session.sessionId);
    const chat = hostedChatRows.find(candidate => candidate.sessionId === session.sessionId);
    return describeChatStatus(session, story, chat);
  });
  const attentionFlags = tabStatuses.map(status => status?.isAttention === true);
  const badges = tabStatuses.map(status => status?.badge);
  let unnamedCount = 0;
  const tabLabels = visibleSessions.map(session => {
    let label = session.name;
    if (!label) {
      unnamedCount++;
      label = `Unnamed session ${unnamedCount}`;
    }

    return pendingResumes.has(session.pid) ? `${label}${waitingSuffix}` : label;
  });
  const signature = JSON.stringify([
    selectedPid,
    tabLabels,
    visibleSessions.map(session => [session.pid, session.cwd, session.status, session.isHosted]),
    attentionFlags,
    badges,
  ]);
  if (signature === tabsSignature) {
    return;
  }

  tabsSignature = signature;
  const scrollLeft = tabsElement.scrollLeft;
  tabsElement.replaceChildren();

  const newChatButton = createElement('button', 'new-chat-button', '+ New chat');
  newChatButton.addEventListener('click', () => void startNewChat());
  tabsElement.append(newChatButton);

  for (const [sessionIndex, session] of visibleSessions.entries()) {
    const tabElement = createElement('div', session.pid === selectedPid ? 'tab is-selected' : 'tab');
    if (attentionFlags[sessionIndex]) {
      tabElement.classList.add('is-attention');
    }

    tabElement.title = session.cwd;
    tabElement.append(
      createElement('span', `dot is-${session.status}`),
      createElement('span', 'tab-label', tabLabels[sessionIndex]),
    );
    const badge = badges[sessionIndex];
    if (badge !== undefined) {
      tabElement.append(createElement('span', `tab-badge is-${badge}`, badge));
    }

    tabElement.addEventListener('click', () => {
      selectedPid = session.pid;
      selectedCardId = undefined;
      void refresh();
    });

    const closeButton = createElement('button', 'tab-close', closeSymbol);
    closeButton.addEventListener('click', clickEvent => {
      clickEvent.stopPropagation();
      if (pendingResumes.has(session.pid)) {
        pendingResumes.delete(session.pid);
        void refresh();
        return;
      }

      if (session.isHosted) {
        if (confirm(`Close "${tabLabels[sessionIndex]}"? This ends the chat process.`)) {
          void fetch(`/api/terminals/${session.pid}`, { method: 'DELETE' }).then(() => refresh());
        }

        return;
      }

      const hiddenSessions = readStringSet(hiddenSessionsKey);
      hiddenSessions.add(session.sessionId);
      writeStringSet(hiddenSessionsKey, hiddenSessions);
      void refresh();
    });
    tabElement.append(closeButton);

    tabsElement.append(tabElement);
  }

  tabsElement.scrollLeft = scrollLeft;
}

// Card title: the run-story role when the prompt names a role file, else a custom agent type, else the task.
// Second line: the task (or the agent type, when the task is the title) and the model.
function describeAgentCard(agent: AgentSummary): { title: string; subtitle: string } {
  const typeLabel = humanizeAgentType(agent.agentType);
  let title = typeLabel;
  let detail = agent.description;
  if (agent.roleName !== undefined) {
    title = humanizeAgentType(agent.roleName);
  } else if (agent.agentType === generalPurposeAgentType && agent.description) {
    title = agent.description;
    detail = typeLabel;
  }

  const subtitle = [detail, agent.model].filter(part => part !== undefined && part.length > 0).join(' · ');
  return { title, subtitle };
}

function humanizeAgentType(agentType: string): string {
  const words = agentType.replace(/[-_]/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

// Each agent keeps the same accent colour across refreshes, so cards stay recognisable.
function hueFor(agentId: string): number {
  let hash = 0;
  for (const character of agentId) {
    hash = (hash * 31 + character.charCodeAt(0)) % agentHueSteps;
  }

  return hash * (360 / agentHueSteps);
}

function describeActivity(transcript: TranscriptView): string {
  const latestToolCall = transcript.entries.findLast(entry => entry.kind === 'tool_use');
  if (latestToolCall === undefined) {
    return 'Getting started';
  }

  const toolName = latestToolCall.text.split(' ')[0];
  return activityByTool[toolName] ?? `Using ${toolName}`;
}

function headlessCardId(headlessSession: SessionSummary): string {
  return `${headlessCardPrefix}${headlessSession.sessionId}`;
}

function describeUsage(tokens: TokenTotals | undefined, costUsd: number | undefined): string {
  if (tokens === undefined) {
    return 'tokens: not known yet';
  }

  const tokenText = `${tokens.input} in, ${tokens.output} out, ${tokens.cacheWrite5m + tokens.cacheWrite1h} cache write, ${tokens.cacheRead} cache read`;
  return costUsd === undefined ? `tokens: ${tokenText} (cost: unpriced)` : `tokens: ${tokenText}, $${costUsd.toFixed(2)}`;
}

async function rerunAgent(run: RunCard): Promise<void> {
  const response = await fetch(`/api/agents/${encodeURIComponent(run.agentId)}/rerun`, { method: 'POST' });
  if (!response.ok) {
    alert(await readErrorMessage(response));
    return;
  }

  selectedCardId = (await response.json()).agentId;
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
  const runProgressElement = createProgressElement(commsByStory.get(run.story), run.agentId);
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

  const panelClass = ['agent-panel', 'is-run', isRunning ? '' : 'is-finished', run.agentId === selectedCardId ? 'is-selected' : ''].filter(className => className !== '').join(' ');
  const panelElement = createElement('div', panelClass);
  panelElement.style.setProperty('--agent-hue', String(hueFor(run.agentId)));
  panelElement.append(headerElement, bodyElement);
  panelElement.addEventListener('click', () => {
    selectedCardId = run.agentId;
    void refresh();
  });
  return panelElement;
}

function createHeadlessGroupElement(runDetails: Map<string, RunDetail>): HTMLElement {
  const titleElement = createElement('div', 'agent-title');
  titleElement.append(
    createElement('div', 'agent-role', 'Headless'),
    createElement('div', 'agent-name', `${headlessSessions.length} running outside run-story`),
  );
  const headerElement = createElement('div', 'agent-header');
  headerElement.append(titleElement);

  const bodyElement = createElement('div', 'agent-body');
  for (const headlessSession of headlessSessions) {
    const detail = runDetails.get(headlessCardId(headlessSession));
    const rowElement = createElement('div', headlessCardId(headlessSession) === selectedCardId ? 'headless-row is-selected' : 'headless-row');
    rowElement.append(
      createElement('div', 'agent-name', headlessSession.name || `Unnamed headless session ${headlessSession.pid}`),
      createElement('div', 'agent-state', headlessSession.status),
      createElement('div', 'agent-activity', detail === undefined ? 'Getting started' : describeActivity(detail.transcript)),
      createElement('div', 'agent-usage', describeUsage(detail?.tokens, detail?.costUsd)),
    );
    rowElement.addEventListener('click', () => {
      selectedCardId = headlessCardId(headlessSession);
      void refresh();
    });
    bodyElement.append(rowElement);
  }

  const panelElement = createElement('div', 'agent-panel is-headless-group');
  panelElement.style.setProperty('--agent-hue', '200');
  panelElement.append(headerElement, bodyElement);
  return panelElement;
}

function renderAgents(session: SessionView, agentTranscripts: Map<string, TranscriptView>, visibleAgents: AgentSummary[], visibleRuns: RunCard[], runDetails: Map<string, RunDetail>): void {
  const sessionStory = stories.find(candidate => candidate.session === session.sessionId);
  const comms = sessionStory === undefined ? undefined : commsByStory.get(sessionStory.id);
  const signature = JSON.stringify([
    describeCommsSignature(comms),
    session.pid,
    isShowingDismissed,
    selectedCardId,
    visibleAgents.map(agent => [agent.agentId, agent.agentType, agent.description, agent.roleName, agent.model, agent.isFinished, agentTranscripts.get(agent.agentId)!.version]),
    visibleRuns.map(run => [run.agentId, run.state, run.summary, run.terminalPid, run.tokens, run.costUsd, runDetails.get(run.agentId)?.transcript.version, runDetails.get(run.agentId)?.tokens, runDetails.get(run.agentId)?.costUsd]),
    headlessSessions.map(headlessSession => [headlessSession.pid, headlessSession.sessionId, headlessSession.name, headlessSession.status, runDetails.get(headlessCardId(headlessSession))?.transcript.version, runDetails.get(headlessCardId(headlessSession))?.tokens, runDetails.get(headlessCardId(headlessSession))?.costUsd]),
  ]);
  if (signature === agentsSignature) {
    return;
  }

  agentsSignature = signature;
  const scrollTop = agentsElement.scrollTop;
  agentsElement.replaceChildren();

  const toggleInput = document.createElement('input');
  toggleInput.type = 'checkbox';
  toggleInput.checked = isShowingDismissed;
  toggleInput.addEventListener('change', () => {
    isShowingDismissed = toggleInput.checked;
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

  if (headlessSessions.length > 0) {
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

    const panelElement = createElement('div', agent.isFinished ? 'agent-panel is-finished' : 'agent-panel');
    panelElement.style.setProperty('--agent-hue', String(hueFor(agent.agentId)));
    panelElement.append(headerElement, bodyElement);
    agentsElement.append(panelElement);
  }

  agentsElement.scrollTop = scrollTop;
}

function renderCentre(session: SessionView, transcript: TranscriptView): void {
  const signature = session.isHosted
    ? JSON.stringify([session.pid, true])
    : JSON.stringify([session.pid, false, session.sessionId, transcript.version, pendingResumes.has(session.pid)]);
  if (signature === centreSignature) {
    return;
  }

  const isSameSession = centreSignature.startsWith(`[${session.pid},`);
  const isScrolledToBottom = centreElement.scrollTop + centreElement.clientHeight >= centreElement.scrollHeight - 4;
  const scrollTop = centreElement.scrollTop;
  centreSignature = signature;
  disposeTerminal?.();
  disposeTerminal = undefined;
  centreElement.replaceChildren();

  if (session.isHosted) {
    const terminalElement = createElement('div', 'terminal-host');
    centreElement.append(terminalElement);
    disposeTerminal = openTerminal(terminalElement, session.pid, session.tool === 'claude');
    return;
  }

  const toolbarElement = createElement('div', 'centre-toolbar');
  if (pendingResumes.has(session.pid)) {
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

function renderCardCentre(cardId: string, stateText: string, terminalPid: number | undefined, detail: RunDetail): void {
  const signature = JSON.stringify(['card', cardId, terminalPid, stateText, detail.transcript.version, detail.tokens, detail.costUsd]);
  if (signature === centreSignature) {
    return;
  }

  centreSignature = signature;
  disposeTerminal?.();
  disposeTerminal = undefined;
  centreElement.replaceChildren();

  if (terminalPid !== undefined) {
    const terminalElement = createElement('div', 'terminal-host');
    centreElement.append(terminalElement);
    disposeTerminal = openTerminal(terminalElement, terminalPid, false);
    return;
  }

  const toolbarElement = createElement('div', 'centre-toolbar');
  toolbarElement.append(createElement('span', placeholderClass, `${stateText}. ${describeUsage(detail.tokens, detail.costUsd)}`));
  centreElement.append(toolbarElement, ...createEntryElements(detail.transcript, detail.transcript.entries.length));
  centreElement.scrollTop = centreElement.scrollHeight;
}

function renderStoryStrip(session: SessionView | undefined): void {
  const story = session === undefined ? undefined : stories.find(candidate => candidate.session === session.sessionId);
  const chat = session === undefined ? undefined : hostedChatRows.find(candidate => candidate.sessionId === session.sessionId);
  const status = session === undefined || story === undefined ? undefined : describeChatStatus(session, story, chat);
  const signature = JSON.stringify([isShowingStories, story, status]);
  if (signature === storyStripSignature) {
    return;
  }

  storyStripSignature = signature;
  storyStripElement.hidden = isShowingStories || story === undefined;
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
    createSessionIdElement(story.session),
  );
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

function createSessionIdElement(sessionId: string): HTMLElement {
  const sessionElement = createElement('span', storyFieldClass, `session: ${sessionId.slice(0, 8)}`);
  sessionElement.classList.add('story-session');
  sessionElement.title = sessionId;
  sessionElement.addEventListener('click', () => {
    navigator.clipboard.writeText(sessionId)
      .catch(error => console.warn('AiHub story strip: clipboard write failed', error));
  });
  return sessionElement;
}

function describeTokens(tokens: TokenTotals): string {
  const { input, output, cacheWrite5m, cacheWrite1h, cacheRead } = tokens;
  return `${input} in, ${output} out, ${cacheWrite5m + cacheWrite1h} cache write, ${cacheRead} cache read`;
}

function describeCost(cost: CostSummary): string {
  const tokenText = describeTokens(cost.tokens);
  const unpricedText = cost.unpricedModels.length === 0 ? '' : ` (unpriced: ${cost.unpricedModels.join(', ')})`;
  if (cost.costUsd === undefined) {
    return `story tokens: ${tokenText}${unpricedText}`;
  }

  return `story ${cost.isEstimated ? 'est. ' : ''}$${cost.costUsd.toFixed(2)}, tokens: ${tokenText}${unpricedText}`;
}

// The total on the summary line; the per-session and per-agent parts open below it.
function createCostElement(cost: CostSummary): HTMLElement {
  const costElement = createElement('details', 'run-cost');
  costElement.append(createElement('summary', '', describeCost(cost)));
  for (const part of cost.parts) {
    const partCost = part.costUsd === undefined ? 'unpriced' : `$${part.costUsd.toFixed(2)}`;
    costElement.append(createElement('div', 'run-cost-part', `${part.label}: ${partCost}, ${describeTokens(part.tokens)}`));
  }

  if (cost.missingSessionIds.length > 0) {
    const missingText = `not counted, transcript not found: ${cost.missingSessionIds.map(sessionId => sessionId.slice(0, 8)).join(', ')}`;
    costElement.append(createElement('div', 'run-cost-part', missingText));
  }

  return costElement;
}

function createTimelineElement(storyRuns: StoryRuns): HTMLElement {
  const timelineElement = createElement('div', 'story-timeline');
  if (storyRuns.cost !== undefined) {
    timelineElement.append(createCostElement(storyRuns.cost));
  }

  if (storyRuns.runs.length === 0) {
    timelineElement.append(createElement('div', 'run-empty', 'no runs logged yet'));
  }

  for (const run of [...storyRuns.runs].reverse()) {
    const runElement = createElement('div', 'run');
    runElement.append(createElement('strong', 'run-id', `run ${run.runId}`));
    for (const event of run.events) {
      const eventElement = createElement('div', 'run-event');
      eventElement.append(
        createElement('span', 'run-time', event.ts.slice(11, 19)),
        createElement('span', 'run-kind', event.kind),
        createElement('span', 'run-source', event.source),
        createElement('span', 'run-text', event.text ?? ''),
      );
      const { ts, runId, story, sessionId, source, kind, text, ...detailFields } = event as RunEvent & Record<string, unknown>;
      if (Object.keys(detailFields).length > 0) {
        const detailsElement = createElement('details', 'run-details');
        detailsElement.append(createElement('summary', 'run-summary', 'details'), createElement('pre', 'run-json', JSON.stringify(detailFields, null, 2)));
        eventElement.append(detailsElement);
      }

      runElement.append(eventElement);
    }

    timelineElement.append(runElement);
  }

  return timelineElement;
}

async function loadTimeline(): Promise<void> {
  if (timelineStoryId === undefined) {
    timelineRuns = undefined;
    return;
  }

  const timelineUrl = `/api/stories/${timelineStoryId}/runs`;
  try {
    timelineRuns = await fetchJson<StoryRuns>(timelineUrl);
  } catch (error) {
    console.warn(`Timeline for story ${timelineStoryId} could not be loaded from ${timelineUrl}: ${String(error)}. Closing the timeline.`);
    timelineStoryId = undefined;
    timelineRuns = undefined;
  }
}

async function resumeLostChat(chat: HostedChatRow): Promise<void> {
  const response = await postJson(`/api/hosted-chats/${encodeURIComponent(chat.sessionId!)}/resume`, {});
  if (!response.ok) {
    alert(await readErrorMessage(response));
    await refresh();
    return;
  }

  selectedPid = (await response.json()).pid;
  await refresh();
}

async function dismissLostChat(chat: HostedChatRow): Promise<void> {
  const response = await fetch(`/api/hosted-chats/${encodeURIComponent(chat.sessionId!)}`, { method: 'DELETE' });
  if (!response.ok) {
    alert(await readErrorMessage(response));
  }

  await refresh();
}

function createLostChatButtons(chat: HostedChatRow): HTMLElement[] {
  if (chat.sessionId === undefined) {
    return [];
  }

  const resumeButton = createElement('button', 'resume-button', 'Resume');
  resumeButton.addEventListener('click', () => void resumeLostChat(chat));
  const dismissButton = createElement('button', 'dismiss-button', 'Dismiss');
  dismissButton.addEventListener('click', () => void dismissLostChat(chat));
  return [resumeButton, dismissButton];
}

function renderLostChats(): void {
  const signature = JSON.stringify([isShowingStories, lostChats]);
  if (signature === lostChatsSignature) {
    return;
  }

  lostChatsSignature = signature;
  lostChatsElement.hidden = lostChats.length === 0;
  lostChatsElement.replaceChildren();
  for (const chat of lostChats) {
    const rowElement = createElement('div', 'lost-chat');
    const story = chat.story === undefined ? undefined : stories.find(candidate => candidate.id === chat.story!.id);
    rowElement.append(
      createElement('strong', storyNameClass, chat.story?.id ?? chat.cwd),
      createElement('span', storyFieldClass, `gate: ${chat.story?.gate ?? '-'}`),
      createElement('span', 'story-status', story === undefined ? 'chat lost' : describeChatStatus(undefined, story, chat)!.text),
      createElement('span', storyFieldClass, chat.lostReason ?? ''),
      ...createLostChatButtons(chat),
    );
    lostChatsElement.append(rowElement);
  }
}

function renderStoriesList(): void {
  const visibleStories = stories.filter(story => !hideDoneInputElement.checked || !story.isDone);
  const signature = JSON.stringify([isShowingStories, hideDoneInputElement.checked, visibleStories, timelineStoryId, timelineRuns, lostChats]);
  if (signature === storiesListSignature) {
    return;
  }

  storiesListSignature = signature;
  storiesListElement.replaceChildren();
  for (const story of visibleStories) {
    const rowElement = createElement('div', story.isDone ? 'story-row is-done' : 'story-row');
    rowElement.append(
      createElement('strong', storyNameClass, story.id),
      createElement('span', storyFieldClass, `phase: ${story.phase}`),
      createElement('span', storyFieldClass, `slice: ${story.slice}`),
      createElement('span', storyFieldClass, `gate: ${story.gate}`),
      createElement('span', storyFieldClass, `next: ${story.next}`),
    );
    if (story.unparsedLines.length > 0) {
      rowElement.append(createElement('span', 'story-status', `unparsed state.md lines: ${story.unparsedLines.join(' | ')}`));
    }

    const lostChat = lostChats.find(chat => chat.story?.id === story.id);
    if (lostChat !== undefined) {
      rowElement.append(createElement('span', 'story-status', describeChatStatus(undefined, story, lostChat)!.text), ...createLostChatButtons(lostChat));
    }

    const timelineButton = createElement('button', 'story-timeline-toggle', story.id === timelineStoryId ? 'hide timeline' : 'timeline');
    timelineButton.addEventListener('click', async () => {
      timelineStoryId = story.id === timelineStoryId ? undefined : story.id;
      await loadTimeline();
      renderStoriesList();
    });
    rowElement.append(timelineButton);
    storiesListElement.append(rowElement);
    if (story.id === timelineStoryId && timelineRuns !== undefined) {
      storiesListElement.append(createTimelineElement(timelineRuns));
    }
  }
}

async function loadConfig(): Promise<void> {
  const currentConfig = await fetchJson<ConfigView>('/api/config');
  configBannerElement.hidden = !currentConfig.isInvalid;
  storyRootsInputElement.value = currentConfig.storyRoots.join('\n');
  pricesInputElement.value = JSON.stringify(currentConfig.prices, null, 2);
  slackEnabledInputElement.checked = currentConfig.slack.isEnabled;
  slackTargetInputElement.value = currentConfig.slack.target;
  slackDelayInputElement.value = String(currentConfig.slack.delaySeconds);
}

async function setStoriesOpen(isOpen: boolean): Promise<void> {
  isShowingStories = isOpen;
  storiesToggleElement.setAttribute('aria-pressed', String(isOpen));
  storiesViewElement.hidden = !isOpen;
  workspaceElement.hidden = isOpen;
  storyStripSignature = '';
  storiesListSignature = '';
  if (isOpen) {
    await loadConfig();
  }

  await refresh();
  window.dispatchEvent(new Event('resize'));
}

async function saveConfig(): Promise<void> {
  let prices: object;
  try {
    prices = JSON.parse(pricesInputElement.value);
  } catch (error) {
    configStatusElement.textContent = `Prices are not valid JSON: ${error}`;
    return;
  }

  const storyRoots = storyRootsInputElement.value
    .split(/\r?\n/)
    .map(storyRoot => storyRoot.trim())
    .filter(storyRoot => storyRoot !== '');
  const response = await fetch('/api/config', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ storyRoots, prices, slack: { isEnabled: slackEnabledInputElement.checked, target: slackTargetInputElement.value.trim(), delaySeconds: Number(slackDelayInputElement.value) } }) });
  if (!response.ok) {
    configStatusElement.textContent = await readErrorMessage(response);
    return;
  }

  configStatusElement.textContent = 'Saved';
  await loadConfig();
  await refresh();
}

storiesToggleElement.addEventListener('click', () => void setStoriesOpen(storiesToggleElement.getAttribute('aria-pressed') !== 'true'));
hideDoneInputElement.addEventListener('change', renderStoriesList);
configEditorElement.addEventListener('submit', submitEvent => {
  submitEvent.preventDefault();
  void saveConfig();
});

async function startNewChat(): Promise<void> {
  const shell: { pid?: number; cwd?: string } = await (await fetch('/api/shell')).json();
  const lastFolder = localStorage.getItem(lastFolderKey) ?? '';
  const defaultFolder = shell.cwd ?? lastFolder;
  console.debug('AiHub new chat: default folder chosen', { defaultFolder, shellPid: shell.pid, shellCwd: shell.cwd, lastFolder, source: shell.cwd === undefined ? 'last folder used (no AiHub shell open)' : 'current directory of the AiHub shell' });
  const enteredFolder = prompt('Folder for the new chat', defaultFolder);
  if (enteredFolder === null) {
    return;
  }

  const folder = enteredFolder.trim().replace(/^"(.*)"$/, '$1');
  console.debug('AiHub new chat: folder entered', { folder, defaultFolder, isDefaultKept: folder === defaultFolder });
  let response = await postJson('/api/terminals', { cwd: folder });
  if (response.status === 404) {
    if (!confirm(`${folder} does not exist. Create it?`)) {
      return;
    }

    response = await postJson('/api/terminals', { cwd: folder, shouldCreate: true });
  }

  if (!response.ok) {
    alert(await readErrorMessage(response));
    return;
  }

  localStorage.setItem(lastFolderKey, folder);
  selectedPid = (await response.json()).pid;
  await refresh();
}

async function resumeInAiHub(session: SessionView): Promise<void> {
  if (!confirm('Close the original chat first, then continue. Resume this chat in AiHub?')) {
    return;
  }

  const response = await postJson('/api/terminals/resume', { sessionId: session.sessionId, pid: session.pid, cwd: session.cwd });
  if (response.status === 409) {
    pendingResumes.set(session.pid, session);
    alert('Close the original chat; AiHub will resume it when it exits.');
    await refresh();
    return;
  }

  if (!response.ok) {
    alert(await readErrorMessage(response));
    return;
  }

  selectedPid = (await response.json()).pid;
  await refresh();
}

// A tab the user opened is always selected. A tab Claude opened is selected only when the user is viewing the
// tab of the session that opened it; otherwise it opens in the background and stays in the tab list.
function decideFocus(focusRequest: FocusRequest): void {
  const viewedPid = selectedPid;
  const creator = focusRequest.creator;
  let isFocused: boolean;
  let reason: string;
  if (creator === undefined) {
    isFocused = true;
    reason = 'opened by the user';
  } else if (isShowingStories) {
    isFocused = false;
    reason = 'opened by Claude while the stories view is shown, so no session is being viewed';
  } else if (creator.pids.includes(viewedPid)) {
    isFocused = true;
    reason = 'opened by Claude from the session the user is viewing';
  } else {
    isFocused = false;
    reason = creator.pids.length === 0 ? 'opened by Claude from a session with no AiHub tab' : 'opened by Claude from a session the user is not viewing';
  }

  if (isFocused) {
    selectedPid = focusRequest.pid;
  }

  const decision = {
    sequence: focusRequest.sequence,
    newPid: focusRequest.pid,
    origin: creator === undefined ? 'user' : 'claude',
    creatorSessionId: creator?.sessionId,
    creatorPids: creator?.pids,
    viewedPid,
    isShowingStories,
    isFocused,
    reason,
  };
  console.debug('AiHub session_focus_decided', decision);
  void postJson('/api/focus/decision', decision).catch(error => console.warn(`AiHub could not report session_focus_decided for pid ${focusRequest.pid}: ${String(error)}`));
}

async function refresh(): Promise<void> {
  const [sessionsResponse, focusRequest, storyList, hostedChatsResponse, notifications] = await Promise.all([
    fetchJson<SessionsResponse>('/api/sessions'),
    fetchJson<FocusRequest>('/api/focus'),
    fetchJson<StoryState[]>('/api/stories'),
    fetchJson<{ chats: HostedChatRow[] }>('/api/hosted-chats'),
    fetchNotifications(),
  ]);
  hostedChatRows = hostedChatsResponse.chats;
  lostChats = hostedChatsResponse.chats.filter(chat => chat.state === 'lost' && chat.sessionId !== undefined);
  let sessions = sessionsResponse.sessions;
  runs = sessionsResponse.runs;
  headlessSessions = sessionsResponse.headless;
  stories = storyList;
  if (isShowingStories) {
    await loadTimeline();
  }

  renderStoriesList();
  renderLostChats();
  if (focusSequence !== undefined && focusRequest.sequence !== focusSequence) {
    decideFocus(focusRequest);
  }

  focusSequence = focusRequest.sequence;

  let isResumed = false;
  for (const pendingSession of [...pendingResumes.values()]) {
    if (sessions.some(session => session.pid === pendingSession.pid)) {
      continue;
    }

    const response = await postJson('/api/terminals/resume', { sessionId: pendingSession.sessionId, pid: pendingSession.pid, cwd: pendingSession.cwd });
    if (response.status === 409) {
      continue;
    }

    pendingResumes.delete(pendingSession.pid);
    if (!response.ok) {
      alert(await readErrorMessage(response));
      continue;
    }

    selectedPid = (await response.json()).pid;
    isResumed = true;
  }

  if (isResumed) {
    const resumedResponse = await fetchJson<SessionsResponse>('/api/sessions');
    sessions = resumedResponse.sessions;
    runs = resumedResponse.runs;
    headlessSessions = resumedResponse.headless;
  }

  for (const pendingSession of pendingResumes.values()) {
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
  if (!visibleSessions.some(session => session.pid === selectedPid)) {
    selectedPid = visibleSessions.length > 0 ? visibleSessions[0].pid : 0;
  }

  localStorage.setItem(selectedPidKey, String(selectedPid));

  const commsStoryIds = stories.filter(story => visibleSessions.some(session => session.sessionId === story.session)).map(story => story.id);
  const commsList = await Promise.all(commsStoryIds.map(storyId => fetchComms(storyId)));
  commsByStory = new Map(commsStoryIds.flatMap((storyId, storyIndex) => (commsList[storyIndex] === undefined ? [] : [[storyId, commsList[storyIndex]!] as const])));

  renderTabs(visibleSessions);

  const selectedSession = visibleSessions.find(session => session.pid === selectedPid);
  latestSessions = sessions;
  if (notifications !== undefined) {
    renderToasts(notifications, { isShowingStories, selectedSessionId: selectedSession?.sessionId }, sessionId => void openStoryTab(sessionId));
  }

  renderStoryStrip(selectedSession);
  if (selectedSession === undefined) {
    disposeTerminal?.();
    disposeTerminal = undefined;
    agentsSignature = '';
    centreSignature = '';
    agentsElement.replaceChildren();
    if (headlessSessions.length > 0) {
      const headlessDetails = new Map(await Promise.all(headlessSessions.map(async headlessSession => [headlessCardId(headlessSession), await fetchJson<RunDetail>(`/api/sessions/${encodeURIComponent(headlessSession.sessionId)}/run`)] as const)));
      agentsElement.append(createHeadlessGroupElement(headlessDetails));
      const selectedHeadlessOnly = headlessSessions.find(headlessSession => headlessCardId(headlessSession) === selectedCardId);
      if (selectedHeadlessOnly !== undefined) {
        renderCardCentre(headlessCardId(selectedHeadlessOnly), selectedHeadlessOnly.status, undefined, headlessDetails.get(headlessCardId(selectedHeadlessOnly))!);
        return;
      }
    }

    centreElement.replaceChildren(createElement('div', placeholderClass, 'No running chats'));
    return;
  }

  const visibleAgents = selectedSession.agents.filter(agent =>
    isShowingDismissed || !prunedDismissedAgents.has(`${selectedSession.sessionId}/${agent.agentId}`));

  const sessionUrl = `/api/sessions/${encodeURIComponent(selectedSession.sessionId)}`;
  const [transcript, ...agentTranscriptList] = await Promise.all([
    selectedSession.sessionId === '' ? Promise.resolve(emptyTranscript) : fetchJson<TranscriptView>(`${sessionUrl}/transcript`),
    ...visibleAgents.map(agent => fetchJson<TranscriptView>(`${sessionUrl}/agents/${encodeURIComponent(agent.agentId)}/transcript`)),
  ]);
  const visibleRuns = runs.filter(run => run.sessionId === selectedSession.sessionId
    && (isShowingDismissed || !prunedDismissedAgents.has(`${selectedSession.sessionId}/${run.agentId}`)));
  if (selectedCardId !== undefined && !visibleRuns.some(run => run.agentId === selectedCardId) && !headlessSessions.some(headlessSession => headlessCardId(headlessSession) === selectedCardId)) {
    selectedCardId = undefined;
  }

  const runDetailUrls = new Map<string, string>();
  for (const run of visibleRuns.filter(candidate => candidate.state === 'running' || candidate.agentId === selectedCardId)) {
    runDetailUrls.set(run.agentId, `/api/agents/${encodeURIComponent(run.agentId)}/run`);
  }

  for (const headlessSession of headlessSessions) {
    runDetailUrls.set(headlessCardId(headlessSession), `/api/sessions/${encodeURIComponent(headlessSession.sessionId)}/run`);
  }

  const runDetails = new Map(await Promise.all([...runDetailUrls].map(async ([cardId, detailUrl]) => [cardId, await fetchJson<RunDetail>(detailUrl)] as const)));
  if (selectedSession.pid !== selectedPid) {
    return;
  }

  const agentTranscripts = new Map<string, TranscriptView>();
  visibleAgents.forEach((agent, agentIndex) => agentTranscripts.set(agent.agentId, agentTranscriptList[agentIndex]));

  renderAgents(selectedSession, agentTranscripts, visibleAgents, visibleRuns, runDetails);

  const selectedRun = visibleRuns.find(run => run.agentId === selectedCardId);
  const selectedHeadlessSession = headlessSessions.find(headlessSession => headlessCardId(headlessSession) === selectedCardId);
  if (selectedRun !== undefined) {
    renderCardCentre(selectedRun.agentId, selectedRun.state, selectedRun.terminalPid, runDetails.get(selectedRun.agentId)!);
  } else if (selectedHeadlessSession !== undefined) {
    renderCardCentre(headlessCardId(selectedHeadlessSession), selectedHeadlessSession.status, undefined, runDetails.get(headlessCardId(selectedHeadlessSession))!);
  } else {
    renderCentre(selectedSession, transcript);
  }
}

async function openStoryTab(sessionId: string): Promise<void> {
  window.focus();
  const session = latestSessions.find(candidate => candidate.sessionId === sessionId);
  if (session === undefined) {
    return;
  }

  const hiddenSessions = readStringSet(hiddenSessionsKey);
  hiddenSessions.delete(sessionId);
  writeStringSet(hiddenSessionsKey, hiddenSessions);
  selectedPid = session.pid;
  if (isShowingStories) {
    await setStoriesOpen(false);
    return;
  }

  await refresh();
}

async function poll(): Promise<void> {
  try {
    await refresh();
  } finally {
    setTimeout(() => void poll(), pollIntervalMilliseconds);
  }
}

function makeResizable(resizerElement: HTMLElement, panelElement: HTMLElement, otherPanelElement: HTMLElement, widthKey: string, isOnRight: boolean): void {
  function setWidth(width: number): void {
    // The workspace's padding and the resizer gaps between the cards take width too, so they are left out.
    const workspaceElement = panelElement.parentElement ?? document.body;
    const workspaceStyle = getComputedStyle(workspaceElement);
    const workspaceContentWidth = workspaceElement.clientWidth - parseFloat(workspaceStyle.paddingLeft) - parseFloat(workspaceStyle.paddingRight);
    const resizersWidth = [...workspaceElement.querySelectorAll<HTMLElement>(':scope > .resizer')].reduce((totalWidth, resizer) => totalWidth + resizer.offsetWidth, 0);
    const maximumWidth = workspaceContentWidth - resizersWidth - minimumCentreWidth - otherPanelElement.offsetWidth;
    const clampedWidth = Math.round(Math.max(minimumSideWidth, Math.min(width, maximumWidth)));
    panelElement.style.width = `${clampedWidth}px`;
    localStorage.setItem(widthKey, String(clampedWidth));
    window.dispatchEvent(new Event('resize'));
  }

  resizerElement.addEventListener('pointerdown', pointerDownEvent => {
    pointerDownEvent.preventDefault();
    resizerElement.setPointerCapture(pointerDownEvent.pointerId);
    document.body.classList.add('is-resizing');
  });

  resizerElement.addEventListener('pointermove', pointerMoveEvent => {
    if (!resizerElement.hasPointerCapture(pointerMoveEvent.pointerId)) {
      return;
    }

    const panelBounds = panelElement.getBoundingClientRect();
    setWidth(isOnRight ? panelBounds.right - pointerMoveEvent.clientX : pointerMoveEvent.clientX - panelBounds.left);
  });

  resizerElement.addEventListener('pointerup', pointerUpEvent => {
    resizerElement.releasePointerCapture(pointerUpEvent.pointerId);
    document.body.classList.remove('is-resizing');
  });

  resizerElement.addEventListener('keydown', keyboardEvent => {
    const growKey = isOnRight ? 'ArrowLeft' : 'ArrowRight';
    const shrinkKey = isOnRight ? 'ArrowRight' : 'ArrowLeft';
    if (keyboardEvent.key === growKey) {
      setWidth(panelElement.offsetWidth + keyboardResizeStep);
    } else if (keyboardEvent.key === shrinkKey) {
      setWidth(panelElement.offsetWidth - keyboardResizeStep);
    }
  });

  const savedWidth = localStorage.getItem(widthKey);
  if (savedWidth !== null) {
    setWidth(Number(savedWidth));
  }
}

let disposeShell: (() => void) | undefined;

async function setShellOpen(isOpen: boolean): Promise<void> {
  shellElement.hidden = !isOpen;
  shellResizerElement.hidden = !isOpen;
  shellToggleElement.setAttribute('aria-pressed', String(isOpen));
  localStorage.setItem(isShellOpenKey, String(isOpen));
  disposeShell?.();
  disposeShell = undefined;
  shellElement.replaceChildren();

  if (isOpen) {
    const selectedCwd = document.querySelector<HTMLElement>('.tab.is-selected')?.title;
    const response = await postJson('/api/shell', { cwd: selectedCwd });
    if (!response.ok) {
      alert(await readErrorMessage(response));
      return;
    }

    const terminalElement = createElement('div', 'terminal-host');
    shellElement.append(terminalElement);
    disposeShell = openTerminal(terminalElement, (await response.json()).pid, false);
  }

  window.dispatchEvent(new Event('resize'));
}

shellToggleElement.addEventListener('click', () => void setShellOpen(shellToggleElement.getAttribute('aria-pressed') !== 'true'));

makeResizable(agentsResizerElement, agentsElement, shellElement, agentsWidthKey, false);
makeResizable(shellResizerElement, shellElement, agentsElement, shellWidthKey, true);

void poll().finally(() => {
  if (localStorage.getItem(isShellOpenKey) === 'true') {
    void setShellOpen(true);
  }
});

// Chrome offers the install only in a normal browser tab. Once installed, AiHub opens in its own window with its own taskbar icon.
interface InstallPromptEvent extends Event {
  prompt(): Promise<void>;
}

const installButtonElement = document.querySelector<HTMLButtonElement>('#install-app')!;
let installPrompt: InstallPromptEvent | undefined;

window.addEventListener('beforeinstallprompt', event => {
  event.preventDefault();
  installPrompt = event as InstallPromptEvent;
  installButtonElement.hidden = false;
});

window.addEventListener('appinstalled', () => {
  installButtonElement.hidden = true;
});

installButtonElement.addEventListener('click', () => void installPrompt!.prompt());

setUpEnableButton();
