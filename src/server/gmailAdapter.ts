import { defaultHubSettings, readHubInboxSettings } from './config.ts';
import * as diagnostics from './diagnostics.ts';
import { classifyThread, isAddressListed } from './inboxRules.ts';
import type { InboxMessage } from './inboxRules.ts';
import { createConnectorAdapter } from './sourceAdapter.ts';
import type { ConnectorSourceAdapter, HubItem } from './sourceAdapter.ts';

const searchThreadsTool = 'mcp__claude_ai_Gmail__search_threads';
const inboxQuery = 'in:inbox newer_than:14d -category:promotions -category:social';
const pageSize = 50;
const sinceOverlapMilliseconds = 5 * 60 * 1000;
const badShapeFailure = 'bad_shape';
const hexIdPattern = /^[0-9a-f]+$/i;

function isStringList(value: unknown): boolean {
  return value === undefined || (Array.isArray(value) && value.every(entry => typeof entry === 'string'));
}

function isMessageShape(message: Record<string, any>): boolean {
  return (
    typeof message === 'object' &&
    message !== null &&
    typeof message.id === 'string' &&
    hexIdPattern.test(message.id) &&
    typeof message.sender === 'string' &&
    (message.subject === undefined || typeof message.subject === 'string') &&
    isStringList(message.toRecipients) &&
    isStringList(message.ccRecipients)
  );
}

function isThreadShape(thread: Record<string, any>): boolean {
  return (
    typeof thread === 'object' &&
    thread !== null &&
    typeof thread.id === 'string' &&
    hexIdPattern.test(thread.id) &&
    Array.isArray(thread.messages) &&
    thread.messages.length > 0 &&
    thread.messages.every(isMessageShape)
  );
}

function pickNewestMessage(messages: Record<string, any>[]): Record<string, any> {
  let newestMessage = messages[0];
  for (const message of messages) {
    if (BigInt(`0x${message.id}`) > BigInt(`0x${newestMessage.id}`)) {
      newestMessage = message;
    }
  }

  return newestMessage;
}

function toInboxMessage(message: Record<string, any>): InboxMessage {
  return {
    sender: message.sender,
    subject: message.subject ?? '',
    toRecipients: message.toRecipients ?? [],
    ccRecipients: message.ccRecipients ?? [],
  };
}

export function createGmailAdapter(accountAlias: string, addresses: string[]): ConnectorSourceAdapter {
  const source = `gmail:${accountAlias}`;
  const urlPrefix = addresses.length === 0 ? 'https://mail.google.com/mail/u/0/#all/' : `https://mail.google.com/mail/?authuser=${encodeURIComponent(addresses[0])}#all/`;

  return createConnectorAdapter({
    source,

    planCalls(since) {
      const query = since === undefined ? inboxQuery : `${inboxQuery} after:${Math.floor((since.getTime() - sinceOverlapMilliseconds) / 1000)}`;
      return [{ callId: 'gmail-1', source, tool: searchThreadsTool, pinnedInput: { query, pageSize, view: 'THREAD_VIEW_SUMMARY' } }];
    },

    toItems(rawResult, _timeZone, context) {
      let parsed: Record<string, any>;
      try {
        parsed = JSON.parse(rawResult);
      } catch {
        throw new SyntaxError('not_json');
      }

      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error(badShapeFailure);
      }

      if (parsed.threads === undefined) {
        return { items: [], hasNextPage: false };
      }

      const threads = parsed.threads as Record<string, any>[];
      if (!Array.isArray(threads) || !threads.every(isThreadShape)) {
        throw new Error(badShapeFailure);
      }

      if (threads.length >= pageSize) {
        diagnostics.log('hub_gmail_page_full', { source, threadCount: threads.length, pageSize });
      }

      const ruleContext = { inbox: readHubInboxSettings(context?.settings ?? defaultHubSettings), meetingTitles: context?.meetingTitles ?? [] };
      const items: HubItem[] = threads.map(thread => {
        const newestMessage = pickNewestMessage(thread.messages);
        const inboundMessages = thread.messages.filter((candidate: Record<string, any>) => !isAddressListed(candidate.sender, ruleContext.inbox.addresses));
        const kind: HubItem['kind'] = inboundMessages.length === 0 ? 'fyi' : classifyThread(toInboxMessage(pickNewestMessage(inboundMessages)), ruleContext);
        return {
          externalId: thread.id,
          threadId: thread.id,
          title: newestMessage.subject ?? '',
          sender: newestMessage.sender,
          url: `${urlPrefix}${thread.id}`,
          kind,
        };
      });
      return { items, hasNextPage: false };
    },
  });
}
