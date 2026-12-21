import { readHttpsUrl } from './calendarEvents.ts';
import type { TodaySummary } from './todaySummary.ts';

const maximumRowsPerSlot = 5;
const maximumRowCharacters = 160;
const maximumBriefCharacters = 3000;
const nothingWaitingLine = 'Nothing is waiting.';

function squeezeRow(rowText: string): string {
  const singleLine = rowText.replace(/\s+/g, ' ').trim();
  return singleLine.length > maximumRowCharacters ? `${singleLine.slice(0, maximumRowCharacters - 1)}…` : singleLine;
}

function joinRows(rowTexts: string[]): string {
  const shownRows = rowTexts.slice(0, maximumRowsPerSlot).map(squeezeRow);
  const hiddenCount = rowTexts.length - shownRows.length;
  return (hiddenCount > 0 ? [...shownRows, `+${hiddenCount} more`] : shownRows).join('; ');
}

export interface BriefBulletLink {
  kind: 'route' | 'external';
  href: string;
}

export interface BriefBullet {
  slot: 'meeting' | 'gate' | 'ask' | 'story' | 'spend';
  text: string;
  link: BriefBulletLink | null;
}

export function buildBriefBullets(summary: TodaySummary): BriefBullet[] {
  const bullets: BriefBullet[] = [];
  if (summary.nextMeeting.meeting !== null) {
    bullets.push({ slot: 'meeting', text: `Next meeting: ${squeezeRow(summary.nextMeeting.meeting.title)}`, link: { kind: 'route', href: '#/meetings' } });
  }

  for (const gate of summary.openGates) {
    const hasSession = gate.sessionId !== '';
    bullets.push({
      slot: 'gate',
      text: squeezeRow(`${gate.story ?? 'chat'}: ${gate.text}`),
      link: hasSession ? { kind: 'route', href: `#/agents?session=${encodeURIComponent(gate.sessionId)}` } : null,
    });
  }

  for (const askGroup of summary.newAsks) {
    for (const askItem of askGroup.items) {
      const href = readHttpsUrl(askItem.url) ?? null;
      bullets.push({
        slot: 'ask',
        text: squeezeRow(`${askItem.sender ?? 'unknown'}: ${askItem.title}`),
        link: href === null ? null : { kind: 'external', href },
      });
    }
  }

  for (const story of summary.runningStories) {
    bullets.push({
      slot: 'story',
      text: squeezeRow(`${story.id} ${story.phase} ${story.slice}${story.costUsd === null ? '' : ` $${story.costUsd.toFixed(2)}`}`),
      link: story.id === '' ? null : { kind: 'route', href: `#/stories?story=${encodeURIComponent(story.id)}` },
    });
  }

  if (summary.yesterdaySpend.agentCount > 0) {
    bullets.push({
      slot: 'spend',
      text: `Yesterday ${summary.yesterdaySpend.label}: $${summary.yesterdaySpend.costUsd.toFixed(2)} across ${summary.yesterdaySpend.agentCount} ${summary.yesterdaySpend.agentCount === 1 ? 'agent' : 'agents'}`,
      link: { kind: 'route', href: '#/spend' },
    });
  }

  return bullets;
}

export function buildBriefText(summary: TodaySummary, now: Date, timeZone: string): string {
  const dateText = new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }).format(now);
  const slotLines: string[] = [];

  if (summary.nextMeeting.meeting !== null) {
    const startText = new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(summary.nextMeeting.meeting.start));
    slotLines.push(`Next meeting: ${startText} ${squeezeRow(summary.nextMeeting.meeting.title)}`);
  }

  if (summary.openGates.length > 0) {
    slotLines.push(`Open gates (${summary.openGates.length}): ${joinRows(summary.openGates.map(gate => `${gate.story ?? 'chat'}: ${gate.text}`))}`);
  }

  const askCount = summary.newAsks.reduce((total, askGroup) => total + askGroup.count, 0);
  if (askCount > 0) {
    const askNames = [...new Set(summary.newAsks
      .flatMap(askGroup => askGroup.items)
      .sort((leftItem, rightItem) => rightItem.time.localeCompare(leftItem.time))
      .map(askItem => askItem.sender ?? 'unknown')
      .map(senderName => senderName.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')))];
    slotLines.push(`${askCount} ${askCount === 1 ? 'ask' : 'asks'} waiting: ${askNames.join(', ')}`);
  }

  if (summary.runningStories.length > 0) {
    const storyRows = summary.runningStories.map(story => `${story.id} ${story.phase} ${story.slice}${story.costUsd === null ? '' : ` $${story.costUsd.toFixed(2)}`}`);
    slotLines.push(`Running stories (${summary.runningStories.length}): ${joinRows(storyRows)}`);
  }

  if (summary.yesterdaySpend.agentCount > 0) {
    slotLines.push(`Yesterday ${summary.yesterdaySpend.label}: $${summary.yesterdaySpend.costUsd.toFixed(2)} across ${summary.yesterdaySpend.agentCount} ${summary.yesterdaySpend.agentCount === 1 ? 'agent' : 'agents'}`);
  }

  const headerLine = `AiHub brief, ${dateText}`;
  const briefText = [headerLine, ...(slotLines.length === 0 ? [nothingWaitingLine] : slotLines)].join('\n');
  return briefText.length > maximumBriefCharacters ? `${briefText.slice(0, maximumBriefCharacters - 1)}…` : briefText;
}
