import type { HubInboxSettings } from './config.ts';

type InboxKind = 'meeting' | 'tracker' | 'ask' | 'fyi' | 'noise';

export interface InboxMessage {
  sender: string;
  subject: string;
  toRecipients: string[];
  ccRecipients: string[];
}

interface InboxRuleContext {
  inbox: HubInboxSettings;
  meetingTitles: string[];
}

const meetingSenders = ['calendar-notification@google.com', 'gemini-notes@google.com'];
const meetingSubjectPrefixes = ['invitation:', 'updated invitation:', 'accepted:', 'declined:', 'tentatively accepted:', 'canceled event:', 'cancelled event:', 'notes:'];
const minimumMeetingTitleLength = 8;
const automatedLocalPartPattern = /(^|[._+-])(no-?reply|do-?not-?reply|notifications?|mailer-daemon|bounces?)([._+-]|$)/;

export function isAddressListed(address: string, entries: string[]): boolean {
  const lowerAddress = address.toLowerCase();
  return entries.some(entry => {
    const lowerEntry = entry.toLowerCase();
    if (lowerEntry.startsWith('@')) {
      return lowerAddress.endsWith(lowerEntry);
    }

    return lowerAddress === lowerEntry;
  });
}

function hasAnyAddress(recipients: string[], addresses: string[]): boolean {
  return recipients.some(recipient => isAddressListed(recipient, addresses));
}

export function classifyThread(message: InboxMessage, context: InboxRuleContext): InboxKind {
  const lowerSender = message.sender.toLowerCase();
  const lowerSubject = message.subject.toLowerCase();
  const isMeetingTitleMatch = context.meetingTitles.some(meetingTitle => meetingTitle.length >= minimumMeetingTitleLength && lowerSubject.includes(meetingTitle.toLowerCase()));
  if (meetingSenders.includes(lowerSender) || meetingSubjectPrefixes.some(prefix => lowerSubject.startsWith(prefix)) || isMeetingTitleMatch) {
    return 'meeting';
  }

  if (isAddressListed(message.sender, context.inbox.trackerSenders)) {
    return 'tracker';
  }

  const localPart = lowerSender.split('@')[0];
  if (automatedLocalPartPattern.test(localPart) && !isAddressListed(message.sender, context.inbox.people)) {
    return 'noise';
  }

  if (context.inbox.addresses.length === 0) {
    return message.ccRecipients.length === 0 && message.toRecipients.length === 1 ? 'ask' : 'fyi';
  }

  if (hasAnyAddress(message.toRecipients, context.inbox.addresses) && !hasAnyAddress(message.ccRecipients, context.inbox.addresses)) {
    return 'ask';
  }

  return 'fyi';
}
