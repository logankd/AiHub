import type { HubItemRow } from '../../../server/hubStore.ts';

export type SlackChip = 'all' | 'asks' | 'channels' | 'aihub';

export interface SlackThread {
  threadId: string;
  source: string;
  channelLabel: string;
  channelKind: string;
  participantNames: string[];
  latestTime: string;
  messages: HubItemRow[];
  newCount: number;
  hasNewAsk: boolean;
  hasAihub: boolean;
  url: string | null;
}

interface GroupOptions {
  now: Date;
  retentionDays: number;
  userId?: string;
}

const millisecondsPerDay = 86400000;
const mentionPattern = /<@[UW][A-Z0-9]+\|([^>]+)>/g;
const linkPattern = /<(https?:\/\/[^|>\s]+)(?:\|([^>]*))?>/g;

type SlackTextPart = { kind: 'text'; text: string } | { kind: 'link'; url: string; label: string };

function readDetailText(row: HubItemRow, key: string): string | undefined {
  const value = row.details?.[key];
  return typeof value === 'string' ? value : undefined;
}

function readStrings(row: HubItemRow, key: string): string[] {
  const value = row.details?.[key];
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

function readParticipantNames(row: HubItemRow, userId: string | undefined): string[] {
  const names = readStrings(row, 'participantNames');
  const participantIds = readStrings(row, 'participantIds');
  if (userId === undefined || participantIds.length !== names.length) {
    return names;
  }

  const otherNames = names.filter((_name, index) => participantIds[index] !== userId);
  return otherNames.length === 0 ? names : otherNames;
}

function toThread(threadId: string, rows: HubItemRow[], userId: string | undefined): SlackThread {
  const messages = [...rows].sort((leftMessage, rightMessage) => leftMessage.time.localeCompare(rightMessage.time));
  const newestMessage = messages[messages.length - 1];
  const labelledMessage = messages.find(message => readDetailText(message, 'channelLabel') !== undefined) ?? newestMessage;
  const newRows = messages.filter(message => message.state === 'new');
  return {
    threadId,
    source: newestMessage.source,
    channelLabel: readDetailText(labelledMessage, 'channelLabel') ?? labelledMessage.title,
    channelKind: readDetailText(labelledMessage, 'channelKind') ?? 'channel',
    participantNames: readParticipantNames(labelledMessage, userId),
    latestTime: newestMessage.time,
    messages,
    newCount: newRows.length,
    hasNewAsk: newRows.some(message => message.shownKind === 'ask'),
    hasAihub: newRows.some(message => message.shownKind === 'aihub'),
    url: newestMessage.url,
  };
}

export function groupThreads(rows: HubItemRow[], options: GroupOptions): SlackThread[] {
  const cutoff = new Date(options.now.getTime() - options.retentionDays * millisecondsPerDay).toISOString();
  const rowsByKey = new Map<string, HubItemRow>();
  for (const row of rows) {
    if (row.text === null && row.time < cutoff) {
      continue;
    }

    rowsByKey.set(`${row.source}\n${row.externalId}`, row);
  }

  const rowsByThread = new Map<string, HubItemRow[]>();
  for (const row of rowsByKey.values()) {
    const threadId = row.threadId ?? row.externalId;
    const threadRows = rowsByThread.get(threadId) ?? [];
    threadRows.push(row);
    rowsByThread.set(threadId, threadRows);
  }

  return [...rowsByThread.entries()]
    .map(([threadId, threadRows]) => toThread(threadId, threadRows, options.userId))
    .filter(thread => thread.newCount > 0)
    .sort((leftThread, rightThread) => rightThread.latestTime.localeCompare(leftThread.latestTime));
}

export function filterThreads(threads: SlackThread[], chip: SlackChip): SlackThread[] {
  if (chip === 'asks') {
    return threads.filter(thread => thread.hasNewAsk);
  }

  if (chip === 'channels') {
    return threads.filter(thread => thread.channelKind === 'channel');
  }

  if (chip === 'aihub') {
    return threads.filter(thread => thread.hasAihub);
  }

  return threads;
}

export function formatSlackText(text: string): string {
  return text.replace(mentionPattern, (_match, displayName: string) => `@${displayName}`);
}

function decodeSlackEntities(value: string): string {
  return value.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
}

export function splitSlackText(text: string): SlackTextPart[] {
  const parts: SlackTextPart[] = [];
  let textStart = 0;
  for (const match of text.matchAll(linkPattern)) {
    if (match.index > textStart) {
      parts.push({ kind: 'text', text: formatSlackText(text.slice(textStart, match.index)) });
    }

    const url = decodeSlackEntities(match[1]);
    const label = match[2] === undefined || match[2] === '' ? url : decodeSlackEntities(match[2]);
    parts.push({ kind: 'link', url, label });
    textStart = match.index + match[0].length;
  }

  if (textStart < text.length) {
    parts.push({ kind: 'text', text: formatSlackText(text.slice(textStart)) });
  }

  return parts;
}
