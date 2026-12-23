import type { AgyQuota } from '../../../server/agyQuota.ts';
import { createElement } from '../../shared/dom.ts';
import type { AgentSummary, HostedChatRow, SessionCostEntry, SessionSummary, SessionView, StoryState, StoryStatus, TokenTotals, TranscriptView } from '../../shared/types.ts';
import { type FoldGroup, foldTranscriptEntries, readToolName } from './fold.ts';
import { listPanelRequests } from './rowState.ts';
import { agentsState, placeholderClass } from './state.ts';

const agentHueSteps = 12;
const headlessCardPrefix = 'headless:';
const generalPurposeAgentType = 'general-purpose';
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

const openFoldKeys = new Set<string>();
const maxFoldSummaryLength = 80;

type TranscriptEntry = TranscriptView['entries'][number];

function bindOpenKey(detailsElement: HTMLDetailsElement, openKey: string): void {
  detailsElement.open = openFoldKeys.has(openKey);
  detailsElement.addEventListener('toggle', () => {
    if (detailsElement.open) {
      openFoldKeys.add(openKey);
    } else {
      openFoldKeys.delete(openKey);
    }
  });
}

function formatToolJson(rawJson: string): string {
  try {
    return JSON.stringify(JSON.parse(rawJson), null, 2);
  } catch {
    return rawJson;
  }
}

function createSingleEntryElement(entry: TranscriptEntry, openKey: string): HTMLElement {
  const className = `entry is-${entry.role} is-${entry.kind}`;
  const separatorIndex = entry.text.indexOf(' ');
  if (entry.kind !== 'tool_use' || separatorIndex < 0) {
    return createElement('div', className, entry.text);
  }

  const entryElement = createElement('div', className);
  const detailsElement = createElement('details', 'entry-details') as HTMLDetailsElement;
  detailsElement.append(
    createElement('summary', 'entry-tool-name', readToolName(entry.text)),
    createElement('pre', 'entry-json', formatToolJson(entry.text.slice(separatorIndex + 1))),
  );
  bindOpenKey(detailsElement, openKey);
  entryElement.append(detailsElement);
  return entryElement;
}

function describeFoldSummary(group: FoldGroup<TranscriptEntry>): string {
  const label = group.first.kind === 'tool_use' ? readToolName(group.first.text) : group.first.text.slice(0, maxFoldSummaryLength);
  return `${label} ×${group.count}`;
}

function createGroupElement(group: FoldGroup<TranscriptEntry>, scopeKey: string, firstIndex: number): HTMLElement {
  if (group.count === 1) {
    return createSingleEntryElement(group.first, `${scopeKey}|tool|${firstIndex}`);
  }

  const detailsElement = createElement('details', `entry entry-group is-${group.first.role} is-${group.first.kind}`) as HTMLDetailsElement;
  detailsElement.append(createElement('summary', 'entry-group-summary', describeFoldSummary(group)));
  group.items.forEach((item, itemIndex) => {
    detailsElement.append(createSingleEntryElement(item, `${scopeKey}|tool|${firstIndex + itemIndex}`));
  });

  bindOpenKey(detailsElement, `${scopeKey}|group|${firstIndex}`);
  return detailsElement;
}

export function createEntryElements(transcript: TranscriptView, entryCount: number, scopeKey: string): HTMLElement[] {
  if (transcript.entries.length === 0 && transcript.isTailTooLarge) {
    return [createElement('div', placeholderClass, 'latest entry too large to show')];
  }

  const visibleEntries = transcript.entries.slice(-entryCount);
  const groups = foldTranscriptEntries(visibleEntries);
  const largestGroup = Math.max(0, ...groups.map(group => group.count));
  if (largestGroup > 1) {
    console.debug('AiHub timeline: folded', { view: 'agents', entryCount: visibleEntries.length, groupCount: groups.length, largestGroup });
  }

  let nextIndex = 0;
  return groups.map(group => {
    const groupElement = createGroupElement(group, scopeKey, nextIndex);
    nextIndex += group.items.length;
    return groupElement;
  });
}

export function describeChatStatus(session: SessionView | undefined, story: StoryState | undefined, chat: HostedChatRow | undefined, lostChats: HostedChatRow[]): StoryStatus | undefined {
  if (session !== undefined) {
    const waitingRequestCount = story === undefined ? 0 : listPanelRequests(agentsState.commsByStory.get(story.id)).length;
    if (waitingRequestCount > 0) {
      return { text: `${waitingRequestCount} access ${waitingRequestCount === 1 ? 'request' : 'requests'} waiting for you`, isAttention: true };
    }

    const runningRunCount = story === undefined ? 0 : agentsState.runs.filter(run => run.story === story.id && run.state === 'running').length;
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

export function describeAgentCard(agent: AgentSummary): { title: string; subtitle: string } {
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

export function humanizeAgentType(agentType: string): string {
  const words = agentType.replace(/[-_]/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function hueFor(agentId: string): number {
  let hash = 0;
  for (const character of agentId) {
    hash = (hash * 31 + character.charCodeAt(0)) % agentHueSteps;
  }

  return hash * (360 / agentHueSteps);
}

export function describeActivity(transcript: TranscriptView): string {
  const latestToolCall = transcript.entries.findLast(entry => entry.kind === 'tool_use');
  if (latestToolCall === undefined) {
    return 'Getting started';
  }

  const toolName = latestToolCall.text.split(' ')[0];
  return activityByTool[toolName] ?? `Using ${toolName}`;
}

export function headlessCardId(headlessSession: SessionSummary): string {
  return `${headlessCardPrefix}${headlessSession.sessionId}`;
}

export function describeUsage(tokens: TokenTotals | undefined, costUsd: number | undefined): string {
  if (tokens === undefined) {
    return 'tokens: not known yet';
  }

  const tokenText = `${tokens.input} in, ${tokens.output} out, ${tokens.cacheWrite5m + tokens.cacheWrite1h} cache write, ${tokens.cacheRead} cache read`;
  return costUsd === undefined ? `tokens: ${tokenText} (cost: unpriced)` : `tokens: ${tokenText}, $${costUsd.toFixed(2)}`;
}

export function describeChatCost(entry: SessionCostEntry | undefined): string | undefined {
  if (entry === undefined || 'missing' in entry) {
    return undefined;
  }

  if (entry.costUsd === null) {
    return entry.outputTokens > 0 ? 'unpriced' : undefined;
  }

  return `$${entry.costUsd.toFixed(2)}`;
}

const weekdayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dateShownFromDays = 6;
const dayMilliseconds = 24 * 3600 * 1000;

function formatHourMinute(time: Date): string {
  return `${String(time.getHours()).padStart(2, '0')}:${String(time.getMinutes()).padStart(2, '0')}`;
}

function countCalendarDays(from: Date, to: Date): number {
  const fromDay = new Date(from.getFullYear(), from.getMonth(), from.getDate()).getTime();
  const toDay = new Date(to.getFullYear(), to.getMonth(), to.getDate()).getTime();
  return Math.round((toDay - fromDay) / dayMilliseconds);
}

export function describeAgyQuota(quota: AgyQuota | undefined, now: Date): string | undefined {
  if (quota === undefined || quota.state === 'ok') {
    return undefined;
  }

  if (quota.resetsAt === null) {
    return 'out of quota';
  }

  const resetsAt = new Date(quota.resetsAt);
  if (resetsAt.getTime() <= now.getTime()) {
    return undefined;
  }

  const dayCount = countCalendarDays(now, resetsAt);
  if (dayCount === 0) {
    return `out of quota until ${formatHourMinute(resetsAt)}`;
  }

  if (dayCount >= dateShownFromDays) {
    return `out of quota until ${weekdayNames[resetsAt.getDay()]} ${resetsAt.getDate()} ${monthNames[resetsAt.getMonth()]} ${formatHourMinute(resetsAt)}`;
  }

  return `out of quota until ${weekdayNames[resetsAt.getDay()]} ${formatHourMinute(resetsAt)}`;
}

export function describeToolOption(tool: string, quota: AgyQuota | undefined, now: Date): string {
  const quotaText = tool === 'agy' ? describeAgyQuota(quota, now) : undefined;
  return quotaText === undefined ? tool : `${tool}, ${quotaText}`;
}

export function describeAgyQuotaTitle(quota: AgyQuota | undefined, now: Date): string | undefined {
  if (quota === undefined || quota.state === 'ok' || describeAgyQuota(quota, now) === undefined) {
    return undefined;
  }

  const resetText = quota.resetsAt === null ? 'reset time unknown' : `resets ${new Date(quota.resetsAt).toLocaleString()}`;
  return `agy is out of quota, ${resetText}; source: ${quota.source}; seen ${new Date(quota.observedAt).toLocaleString()}`;
}
