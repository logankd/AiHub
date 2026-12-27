import type { ConnectorPlanCall } from './connectorHook.ts';
import type { ConnectorCallFailure, ConnectorRunResult } from './connectorRun.ts';
import * as diagnostics from './diagnostics.ts';

export interface DirectConnectorCredentials {
  slackToken?: string;
  googleAccessToken?: string;
  googleClientId?: string;
  googleClientSecret?: string;
  googleRefreshToken?: string;
}

export interface DirectConnectorRunOptions {
  calls: ConnectorPlanCall[];
  runId: string;
  stage?: number;
  credentials?: DirectConnectorCredentials;
  fetchImpl?: typeof fetch;
}

interface CachedGoogleToken {
  accessToken: string;
  expiresAtMs: number;
}

const googleTokenUrl = 'https://oauth2.googleapis.com/token';
const googleTokenSkewMs = 60_000;
let cachedGoogleToken: CachedGoogleToken | undefined;

export function readDirectConnectorCredentials(env: NodeJS.ProcessEnv = process.env): DirectConnectorCredentials {
  return {
    slackToken: nonEmpty(env.AIHUB_SLACK_TOKEN),
    googleAccessToken: nonEmpty(env.AIHUB_GOOGLE_ACCESS_TOKEN),
    googleClientId: nonEmpty(env.AIHUB_GOOGLE_CLIENT_ID),
    googleClientSecret: nonEmpty(env.AIHUB_GOOGLE_CLIENT_SECRET),
    googleRefreshToken: nonEmpty(env.AIHUB_GOOGLE_REFRESH_TOKEN),
  };
}

export function hasDirectConnectorCredentials(credentials: DirectConnectorCredentials = readDirectConnectorCredentials()): boolean {
  return (
    credentials.slackToken !== undefined ||
    credentials.googleAccessToken !== undefined ||
    (credentials.googleClientId !== undefined && credentials.googleClientSecret !== undefined && credentials.googleRefreshToken !== undefined)
  );
}

function nonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

async function resolveGoogleAccessToken(credentials: DirectConnectorCredentials, fetchImpl: typeof fetch): Promise<string> {
  if (credentials.googleAccessToken !== undefined) {
    return credentials.googleAccessToken;
  }

  if (cachedGoogleToken !== undefined && Date.now() < cachedGoogleToken.expiresAtMs - googleTokenSkewMs) {
    return cachedGoogleToken.accessToken;
  }

  if (credentials.googleClientId === undefined || credentials.googleClientSecret === undefined || credentials.googleRefreshToken === undefined) {
    throw new Error('Google credentials not configured (set AIHUB_GOOGLE_ACCESS_TOKEN or AIHUB_GOOGLE_CLIENT_ID + AIHUB_GOOGLE_CLIENT_SECRET + AIHUB_GOOGLE_REFRESH_TOKEN)');
  }

  const body = new URLSearchParams({
    client_id: credentials.googleClientId,
    client_secret: credentials.googleClientSecret,
    refresh_token: credentials.googleRefreshToken,
    grant_type: 'refresh_token',
  });
  const response = await fetchImpl(googleTokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
  });
  if (!response.ok) {
    throw new Error(`Google token refresh failed with HTTP ${response.status}`);
  }

  const payload = (await response.json()) as { access_token?: string; expires_in?: number };
  if (typeof payload.access_token !== 'string' || payload.access_token === '') {
    throw new Error('Google token refresh returned no access_token');
  }

  const expiresInSeconds = typeof payload.expires_in === 'number' ? payload.expires_in : 3600;
  cachedGoogleToken = {
    accessToken: payload.access_token,
    expiresAtMs: Date.now() + expiresInSeconds * 1000,
  };
  return cachedGoogleToken.accessToken;
}

async function fetchJson(fetchImpl: typeof fetch, url: string, token: string): Promise<Record<string, any>> {
  const response = await fetchImpl(url, { headers: { authorization: `Bearer ${token}` } });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} from ${new URL(url).hostname}`);
  }

  return (await response.json()) as Record<string, any>;
}

function splitAddressList(headerValue: string | undefined): string[] {
  if (headerValue === undefined || headerValue.trim() === '') {
    return [];
  }

  return headerValue
    .split(',')
    .map(entry => entry.trim())
    .filter(entry => entry !== '');
}

function readHeaderValue(headers: { name?: string; value?: string }[] | undefined, targetName: string): string | undefined {
  if (!Array.isArray(headers)) {
    return undefined;
  }

  const lowerTarget = targetName.toLowerCase();
  const match = headers.find(header => typeof header.name === 'string' && header.name.toLowerCase() === lowerTarget);
  return typeof match?.value === 'string' ? match.value : undefined;
}

function toRfc3339(localDateTime: string): string {
  if (localDateTime.endsWith('Z') || /[+-]\d{2}:\d{2}$/.test(localDateTime)) {
    return localDateTime;
  }

  return `${localDateTime}Z`;
}

async function runCalendarListEvents(input: Record<string, unknown>, token: string, fetchImpl: typeof fetch): Promise<string> {
  const params = new URLSearchParams({ singleEvents: 'true', orderBy: 'startTime' });
  if (typeof input.startTime === 'string') {
    params.set('timeMin', toRfc3339(input.startTime));
  }

  if (typeof input.endTime === 'string') {
    params.set('timeMax', toRfc3339(input.endTime));
  }

  if (typeof input.timeZone === 'string') {
    params.set('timeZone', input.timeZone);
  }

  if (typeof input.pageSize === 'number') {
    params.set('maxResults', String(input.pageSize));
  }

  const url = `https://www.googleapis.com/calendar/v3/calendars/primary/events?${params.toString()}`;
  const data = await fetchJson(fetchImpl, url, token);
  return JSON.stringify({ events: Array.isArray(data.items) ? data.items : [], nextPageToken: data.nextPageToken });
}

async function runGmailSearchThreads(input: Record<string, unknown>, token: string, fetchImpl: typeof fetch): Promise<string> {
  const params = new URLSearchParams();
  if (typeof input.query === 'string') {
    params.set('q', input.query);
  }

  if (typeof input.pageSize === 'number') {
    params.set('maxResults', String(input.pageSize));
  }

  const listUrl = `https://gmail.googleapis.com/gmail/v1/users/me/threads?${params.toString()}`;
  const listData = await fetchJson(fetchImpl, listUrl, token);
  const rawThreads: Record<string, any>[] = Array.isArray(listData.threads) ? listData.threads : [];
  const threads: Record<string, unknown>[] = [];
  for (const threadStub of rawThreads) {
    if (typeof threadStub.id !== 'string') {
      continue;
    }

    const detailUrl = `https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(threadStub.id)}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=To&metadataHeaders=Cc&metadataHeaders=Date`;
    const detail = await fetchJson(fetchImpl, detailUrl, token);
    const rawMessages: Record<string, any>[] = Array.isArray(detail.messages) ? detail.messages : [];
    const messages = rawMessages
      .filter(message => typeof message.id === 'string')
      .map(message => {
        const headers = message.payload?.headers as { name?: string; value?: string }[] | undefined;
        return {
          id: message.id,
          sender: readHeaderValue(headers, 'From') ?? '',
          subject: readHeaderValue(headers, 'Subject') ?? '',
          toRecipients: splitAddressList(readHeaderValue(headers, 'To')),
          ccRecipients: splitAddressList(readHeaderValue(headers, 'Cc')),
          date: message.internalDate ?? readHeaderValue(headers, 'Date'),
        };
      });
    if (messages.length > 0) {
      threads.push({ id: threadStub.id, messages });
    }
  }

  return JSON.stringify({ threads, nextPageToken: listData.nextPageToken });
}

async function runGmailGetThread(input: Record<string, unknown>, token: string, fetchImpl: typeof fetch): Promise<string> {
  const threadId = String(input.threadId ?? input.id ?? '');
  if (threadId === '') {
    throw new Error('Gmail get_thread requires threadId');
  }

  const url = `https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(threadId)}?format=metadata&metadataHeaders=Date`;
  const detail = await fetchJson(fetchImpl, url, token);
  const rawMessages: Record<string, any>[] = Array.isArray(detail.messages) ? detail.messages : [];
  const messages = rawMessages.map(message => ({
    id: message.id,
    date: message.internalDate ?? readHeaderValue(message.payload?.headers, 'Date'),
    snippet: typeof message.snippet === 'string' ? message.snippet : '',
  }));
  return JSON.stringify({ messages });
}

async function runDriveSearchFiles(input: Record<string, unknown>, token: string, fetchImpl: typeof fetch): Promise<string> {
  const params = new URLSearchParams({ fields: 'files(id,name,mimeType,modifiedTime,shortcutDetails)' });
  if (typeof input.query === 'string') {
    params.set('q', input.query.replaceAll('title contains', 'name contains'));
  }

  if (typeof input.pageSize === 'number') {
    params.set('pageSize', String(input.pageSize));
  }

  if (typeof input.orderBy === 'string') {
    params.set('orderBy', input.orderBy);
  }

  const url = `https://www.googleapis.com/drive/v3/files?${params.toString()}`;
  const data = await fetchJson(fetchImpl, url, token);
  const rawFiles: Record<string, any>[] = Array.isArray(data.files) ? data.files : [];
  const files = rawFiles.map(file => ({
    id: file.id,
    title: file.name,
    mimeType: file.mimeType,
    modifiedTime: file.modifiedTime,
    shortcutDetails: file.shortcutDetails?.targetId !== undefined ? { targetFileId: file.shortcutDetails.targetId } : undefined,
  }));
  return JSON.stringify({ files });
}

async function runDriveReadFileContent(input: Record<string, unknown>, token: string, fetchImpl: typeof fetch): Promise<string> {
  const fileId = String(input.fileId ?? '');
  if (fileId === '') {
    throw new Error('Drive read_file_content requires fileId');
  }

  const exportUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}/export?mimeType=text%2Fplain`;
  const exportResponse = await fetchImpl(exportUrl, { headers: { authorization: `Bearer ${token}` } });
  if (exportResponse.ok) {
    return await exportResponse.text();
  }

  const mediaUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`;
  const mediaResponse = await fetchImpl(mediaUrl, { headers: { authorization: `Bearer ${token}` } });
  if (!mediaResponse.ok) {
    throw new Error(`Drive file read failed with HTTP ${mediaResponse.status}`);
  }

  return await mediaResponse.text();
}

function formatSlackQuotedText(text: string): string {
  const lines = text.split(/\r?\n/);
  return lines.map(line => `> ${line}`).join('\n');
}

async function runSlackSearch(input: Record<string, unknown>, token: string, fetchImpl: typeof fetch): Promise<string> {
  const params = new URLSearchParams({
    query: String(input.query ?? ''),
    count: String(input.limit ?? 20),
    sort: 'timestamp',
    sort_dir: 'desc',
  });
  const url = `https://slack.com/api/search.messages?${params.toString()}`;
  const data = await fetchJson(fetchImpl, url, token);
  if (data.ok !== true) {
    throw new Error(`Slack search.messages failed: ${String(data.error ?? 'unknown_error')}`);
  }

  const matches: Record<string, any>[] = Array.isArray(data.messages?.matches) ? data.messages.matches : [];
  const total = matches.length;
  const blocks: string[] = [`## Messages (${total} ${total === 1 ? 'result' : 'results'})`];
  for (let index = 0; index < matches.length; index++) {
    const match = matches[index];
    const channelId = String(match.channel?.id ?? '');
    const channelName = String(match.channel?.name ?? channelId);
    const senderId = String(match.user ?? match.bot_id ?? 'UNKNOWN');
    const senderName = String(match.username ?? senderId);
    const botTag = match.bot_id !== undefined ? ' [BOT]' : '';
    const messageTs = String(match.ts ?? '');
    const permalink = String(match.permalink ?? '');
    const text = String(match.text ?? '');
    blocks.push(
      [
        `### Result ${index + 1} of ${total}`,
        `Channel: ${channelName} (ID: ${channelId})`,
        `From: ${senderName} (ID: ${senderId})${botTag}`,
        `Message_ts: ${messageTs}`,
        `Permalink: [link](${permalink})`,
        `Text: ${text}`,
      ].join('\n'),
    );
  }

  return blocks.join('\n\n');
}

async function runSlackReadChannel(input: Record<string, unknown>, token: string, fetchImpl: typeof fetch): Promise<string> {
  const params = new URLSearchParams({ channel: String(input.channel_id ?? '') });
  if (input.limit !== undefined) {
    params.set('limit', String(input.limit));
  }

  if (input.oldest !== undefined) {
    params.set('oldest', String(input.oldest));
  }

  if (input.latest !== undefined) {
    params.set('latest', String(input.latest));
  }

  const url = `https://slack.com/api/conversations.history?${params.toString()}`;
  const data = await fetchJson(fetchImpl, url, token);
  if (data.ok !== true) {
    throw new Error(`Slack conversations.history failed: ${String(data.error ?? 'unknown_error')}`);
  }

  const messages: Record<string, any>[] = Array.isArray(data.messages) ? data.messages : [];
  return messages
    .map(message => {
      const senderId = String(message.user ?? message.bot_id ?? 'UNKNOWN');
      const messageTs = String(message.ts ?? '');
      const text = String(message.text ?? '');
      return `=== Message from ${senderId} (${senderId}) at ${messageTs} ===\nMessage TS: ${messageTs}\n${formatSlackQuotedText(text)}`;
    })
    .join('\n\n');
}

async function runSlackReadThread(input: Record<string, unknown>, token: string, fetchImpl: typeof fetch): Promise<string> {
  const params = new URLSearchParams({
    channel: String(input.channel_id ?? ''),
    ts: String(input.message_ts ?? ''),
  });
  if (input.limit !== undefined) {
    params.set('limit', String(input.limit));
  }

  const url = `https://slack.com/api/conversations.replies?${params.toString()}`;
  const data = await fetchJson(fetchImpl, url, token);
  if (data.ok !== true) {
    throw new Error(`Slack conversations.replies failed: ${String(data.error ?? 'unknown_error')}`);
  }

  const messages: Record<string, any>[] = Array.isArray(data.messages) ? data.messages : [];
  return messages
    .map(message => {
      const senderId = String(message.user ?? message.bot_id ?? 'UNKNOWN');
      const messageTs = String(message.ts ?? '');
      const text = String(message.text ?? '');
      return `From: ${senderId} (${senderId})\nMessage TS: ${messageTs}\n${formatSlackQuotedText(text)}`;
    })
    .join('\n\n');
}

async function executeDirectCall(call: ConnectorPlanCall, credentials: DirectConnectorCredentials, fetchImpl: typeof fetch): Promise<string> {
  if (call.tool === 'mcp__claude_ai_Google_Calendar__list_events') {
    const token = await resolveGoogleAccessToken(credentials, fetchImpl);
    return runCalendarListEvents(call.pinnedInput, token, fetchImpl);
  }

  if (call.tool === 'mcp__claude_ai_Gmail__search_threads') {
    const token = await resolveGoogleAccessToken(credentials, fetchImpl);
    return runGmailSearchThreads(call.pinnedInput, token, fetchImpl);
  }

  if (call.tool === 'mcp__claude_ai_Gmail__get_thread') {
    const token = await resolveGoogleAccessToken(credentials, fetchImpl);
    return runGmailGetThread(call.pinnedInput, token, fetchImpl);
  }

  if (call.tool === 'mcp__claude_ai_Google_Drive__search_files') {
    const token = await resolveGoogleAccessToken(credentials, fetchImpl);
    return runDriveSearchFiles(call.pinnedInput, token, fetchImpl);
  }

  if (call.tool === 'mcp__claude_ai_Google_Drive__read_file_content') {
    const token = await resolveGoogleAccessToken(credentials, fetchImpl);
    return runDriveReadFileContent(call.pinnedInput, token, fetchImpl);
  }

  if (call.tool === 'mcp__claude_ai_Slack__slack_search_public_and_private') {
    if (credentials.slackToken === undefined) {
      throw new Error('Slack credentials not configured (set AIHUB_SLACK_TOKEN)');
    }

    return runSlackSearch(call.pinnedInput, credentials.slackToken, fetchImpl);
  }

  if (call.tool === 'mcp__claude_ai_Slack__slack_read_channel') {
    if (credentials.slackToken === undefined) {
      throw new Error('Slack credentials not configured (set AIHUB_SLACK_TOKEN)');
    }

    return runSlackReadChannel(call.pinnedInput, credentials.slackToken, fetchImpl);
  }

  if (call.tool === 'mcp__claude_ai_Slack__slack_read_thread') {
    if (credentials.slackToken === undefined) {
      throw new Error('Slack credentials not configured (set AIHUB_SLACK_TOKEN)');
    }

    return runSlackReadThread(call.pinnedInput, credentials.slackToken, fetchImpl);
  }

  throw new Error(`Unsupported direct connector tool: ${call.tool}`);
}

export async function directConnectorRun(options: DirectConnectorRunOptions): Promise<ConnectorRunResult> {
  const credentials = options.credentials ?? readDirectConnectorCredentials();
  const fetchImpl = options.fetchImpl ?? fetch;
  const startedAt = Date.now();
  const results = new Map<string, string>();
  const failures: ConnectorCallFailure[] = [];

  for (const call of options.calls) {
    try {
      const rawResult = await executeDirectCall(call, credentials, fetchImpl);
      results.set(call.callId, rawResult);
    } catch (error) {
      failures.push({ callId: call.callId, failure: 'tool_error' });
      diagnostics.warn('direct_connector_call_failed', {
        runId: options.runId,
        stage: options.stage ?? 1,
        callId: call.callId,
        tool: call.tool,
        reason: String(error),
      });
    }
  }

  const durationMs = Date.now() - startedAt;
  const missingCallIds = options.calls.filter(call => !results.has(call.callId)).map(call => call.callId);
  const terminalReason = missingCallIds.length === 0 ? 'completed' : 'partial';
  diagnostics.log('direct_connector_run_done', {
    runId: options.runId,
    stage: options.stage ?? 1,
    callCount: options.calls.length,
    succeededCount: results.size,
    failedCount: failures.length,
    durationMs,
  });
  return {
    results,
    missingCallIds,
    failures,
    attempts: 1,
    costUsd: 0,
    durationMs,
    terminalReason,
    deniedTools: [],
  };
}
