import { notesSource } from './hubStore.ts';

export interface LinkMatchItem {
  source: string;
  externalId: string;
  threadId?: string | null;
  title: string;
  text?: string | null;
  url?: string | null;
  time?: string | null;
}

export interface LinkMatchCalendarItem {
  externalId: string;
  title: string;
  time: string;
}

export interface LinkMatchContext {
  storyIdPattern?: RegExp;
  knownStoryIds: string[];
  calendarItems: LinkMatchCalendarItem[];
  referenceTime: Date;
  findSlackItem: (externalId: string) => { source: string; externalId: string } | undefined;
}

export interface LinkMatch {
  targetKind: string;
  targetId: string;
  rule: string;
}

const maximumTextCharacters = 20000;
const maximumStoryIdMatches = 50;
const inviteWindowMilliseconds = 7 * 24 * 60 * 60 * 1000;
const mailSourcePrefix = 'gmail:';
const inviteTitlePattern = /^(?:Updated invitation|Invitation): (.+)$/;
const inviteSeparator = ' @ ';
const prUrlPatterns = [
  /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+/g,
  /https:\/\/dev\.azure\.com\/[^\s/?#]+\/[^\s/?#]+\/_git\/[^\s/?#]+\/pullrequest\/\d+/g,
  /https:\/\/[A-Za-z0-9-]+\.visualstudio\.com\/(?:[^\s?#]+\/)?_git\/[^\s/?#]+\/pullrequest\/\d+/g,
];
const branchPattern = /(?<![A-Za-z0-9_./:%?=&#~-])(?:feature|bugfix)\/[A-Za-z0-9._-]+/g;
const slackPermalinkPattern = /https:\/\/[A-Za-z0-9-]+\.slack\.com\/archives\/([A-Za-z0-9]+)\/p(\d{10})(\d{6})/g;

function readMatchFields(item: LinkMatchItem): string[] {
  return [item.title.slice(0, maximumTextCharacters), (item.text ?? '').slice(0, maximumTextCharacters), (item.url ?? '').slice(0, maximumTextCharacters)];
}

export function findStoryIds(fields: string[], storyIdPattern: RegExp | undefined, knownStoryIds: string[]): string[] {
  if (storyIdPattern === undefined) {
    return [];
  }

  const pattern = new RegExp(storyIdPattern.source, storyIdPattern.flags.includes('g') ? storyIdPattern.flags : `${storyIdPattern.flags}g`);
  const storyIds: string[] = [];
  let matchCount = 0;
  for (const field of fields) {
    for (const match of field.matchAll(pattern)) {
      matchCount += 1;
      if (matchCount > maximumStoryIdMatches) {
        return storyIds;
      }

      const matchedText = (match[1] ?? match[0]).toLowerCase();
      for (const storyId of knownStoryIds) {
        const lowerStoryId = storyId.toLowerCase();
        if (lowerStoryId === matchedText || lowerStoryId.startsWith(`${matchedText}-`)) {
          storyIds.push(storyId);
        }
      }
    }
  }

  return storyIds;
}

export function matchStoryId(fields: string[], context: LinkMatchContext): LinkMatch[] {
  return findStoryIds(fields, context.storyIdPattern, context.knownStoryIds).map(storyId => ({ targetKind: 'story', targetId: storyId, rule: 'storyId' }));
}

export function matchPrUrl(fields: string[]): LinkMatch[] {
  const matches: LinkMatch[] = [];
  for (const field of fields) {
    for (const pattern of prUrlPatterns) {
      for (const match of field.matchAll(pattern)) {
        matches.push({ targetKind: 'pr', targetId: match[0], rule: 'prUrl' });
      }
    }
  }

  return matches;
}

export function matchBranch(fields: string[]): LinkMatch[] {
  const matches: LinkMatch[] = [];
  for (const field of fields) {
    for (const match of field.matchAll(branchPattern)) {
      matches.push({ targetKind: 'branch', targetId: match[0].replace(/\.+$/, ''), rule: 'branch' });
    }
  }

  return matches;
}

export function matchNotesEvent(item: LinkMatchItem): LinkMatch[] {
  if (item.source !== notesSource || item.threadId === undefined || item.threadId === null || item.threadId === '') {
    return [];
  }

  return [{ targetKind: 'meeting', targetId: item.threadId, rule: 'notesEvent' }];
}

function listInviteTitles(itemTitle: string): string[] {
  const inviteMatch = inviteTitlePattern.exec(itemTitle);
  if (inviteMatch === null) {
    return [];
  }

  const remainder = inviteMatch[1];
  const titles: string[] = [];
  let separatorIndex = remainder.indexOf(inviteSeparator);
  while (separatorIndex !== -1) {
    titles.push(remainder.slice(0, separatorIndex));
    separatorIndex = remainder.indexOf(inviteSeparator, separatorIndex + 1);
  }

  return titles;
}

export function matchInvite(item: LinkMatchItem, context: LinkMatchContext): LinkMatch[] {
  if (!item.source.startsWith(mailSourcePrefix)) {
    return [];
  }

  const referenceMilliseconds = item.time === undefined || item.time === null ? context.referenceTime.getTime() : new Date(item.time).getTime();
  for (const inviteTitle of listInviteTitles(item.title)) {
    const eventIds = new Set(
      context.calendarItems
        .filter(calendarItem => calendarItem.title === inviteTitle && Math.abs(new Date(calendarItem.time).getTime() - referenceMilliseconds) <= inviteWindowMilliseconds)
        .map(calendarItem => calendarItem.externalId),
    );
    if (eventIds.size === 1) {
      return [{ targetKind: 'meeting', targetId: [...eventIds][0], rule: 'invite' }];
    }
  }

  return [];
}

export function matchSlackPermalink(item: LinkMatchItem, fields: string[], context: LinkMatchContext): LinkMatch[] {
  const matches: LinkMatch[] = [];
  for (const field of fields) {
    for (const match of field.matchAll(slackPermalinkPattern)) {
      const slackItem = context.findSlackItem(`${match[1]}:${match[2]}.${match[3]}`);
      if (slackItem === undefined || (slackItem.source === item.source && slackItem.externalId === item.externalId)) {
        continue;
      }

      matches.push({ targetKind: 'item', targetId: `${slackItem.source}|${slackItem.externalId}`, rule: 'slackPermalink' });
    }
  }

  return matches;
}

export function matchLinks(item: LinkMatchItem, context: LinkMatchContext): LinkMatch[] {
  const fields = readMatchFields(item);
  const all = [
    ...matchStoryId(fields, context),
    ...matchPrUrl(fields),
    ...matchBranch(fields),
    ...matchNotesEvent(item),
    ...matchInvite(item, context),
    ...matchSlackPermalink(item, fields, context),
  ];
  const seen = new Set<string>();
  return all.filter(link => {
    const key = `${link.targetKind}\u0000${link.targetId}`;
    if (seen.has(key)) {
      return false;
    }

    seen.add(key);
    return true;
  });
}
