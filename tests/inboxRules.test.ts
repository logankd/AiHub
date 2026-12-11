import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HubInboxSettings } from '../src/server/config.ts';
import { classifyThread } from '../src/server/inboxRules.ts';
import type { InboxMessage } from '../src/server/inboxRules.ts';

const userAddress = 'sample.user@example.com';
const sampleInbox: HubInboxSettings = {
  accountAlias: 'sample',
  addresses: [userAddress],
  trackerSenders: ['tracker@example.org', '@tracker.example.net'],
  people: ['notifications@example.com', 'colleague@example.com'],
};

function buildMessage(overrides: Partial<InboxMessage>): InboxMessage {
  return { sender: 'someone@example.com', subject: 'Sample subject', toRecipients: [userAddress], ccRecipients: [], ...overrides };
}

test('classifyThread_InvitationSubject_ReturnsMeeting', () => {
  const kind = classifyThread(buildMessage({ subject: 'Invitation: Sample sync' }), { inbox: sampleInbox, meetingTitles: [] });

  assert.equal(kind, 'meeting');
});

test('classifyThread_SubjectContainsMeetingTitle_ReturnsMeeting', () => {
  const kind = classifyThread(buildMessage({ subject: 'Agenda for the Sample Planning Review' }), { inbox: sampleInbox, meetingTitles: ['sample planning review'] });

  assert.equal(kind, 'meeting');
});

test('classifyThread_SenderDomainInTrackerSenders_ReturnsTracker', () => {
  const kind = classifyThread(buildMessage({ sender: 'builds@tracker.example.net' }), { inbox: sampleInbox, meetingTitles: [] });

  assert.equal(kind, 'tracker');
});

test('classifyThread_NoReplySender_ReturnsNoise', () => {
  const kind = classifyThread(buildMessage({ sender: 'no-reply@example.org' }), { inbox: sampleInbox, meetingTitles: [] });

  assert.equal(kind, 'noise');
});

test('classifyThread_UserOnToNotCc_ReturnsAsk', () => {
  const kind = classifyThread(buildMessage({}), { inbox: sampleInbox, meetingTitles: [] });

  assert.equal(kind, 'ask');
});

test('classifyThread_UserNotRecipient_ReturnsFyi', () => {
  const kind = classifyThread(buildMessage({ toRecipients: ['sample-list@example.com'] }), { inbox: sampleInbox, meetingTitles: [] });

  assert.equal(kind, 'fyi');
});

test('classifyThread_PeopleSenderWithUserOnCcOnly_ReturnsFyi', () => {
  const kind = classifyThread(buildMessage({ sender: 'notifications@example.com', toRecipients: ['other@example.com'], ccRecipients: [userAddress] }), { inbox: sampleInbox, meetingTitles: [] });

  assert.equal(kind, 'fyi');
});
