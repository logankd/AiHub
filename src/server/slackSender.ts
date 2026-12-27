import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as diagnostics from './diagnostics.ts';
import { buildSessionStartWaitHook, headlessBaseArgs, runHeadlessClaude, toShellPath } from './headlessRun.ts';
import { redactSecrets } from './redact.ts';
import { slackSendToolName } from './slackSendHook.ts';
import { claudeExecutablePath } from './sources/claudeSource.ts';
import { readToolResultText } from './toolResultText.ts';

export interface SlackSendExpectation {
  target: string;
  text: string;
}

export interface SlackSendRequest extends SlackSendExpectation {
  caller: string;
}

export interface SlackSendResult {
  isSuccess: boolean;
  reasons: string[];
  costUsd?: number;
  durationMs?: number;
  sendToolUseCount?: number;
  sentChannelId?: string;
  messageTs?: string;
}

export const slackSendTool = slackSendToolName;
const senderTimeoutMilliseconds = 60 * 1000;
const maximumSenderAttempts = 2;
const hookScriptPath = join(import.meta.dirname, '..', '..', 'scripts', 'slack-send-hook.ts');

export function buildSlackSenderCommand(): string[] {
  return ['-p', '--allowedTools', slackSendTool, ...headlessBaseArgs];
}

export function buildSlackSenderSettingsArgs(settingsPath: string): string[] {
  return ['--settings', settingsPath, '--setting-sources', 'project'];
}

export function buildSlackSenderSettings(planPath: string, logPath: string): object {
  return {
    hooks: {
      SessionStart: buildSessionStartWaitHook(),
      PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: `node "${toShellPath(hookScriptPath)}" "${toShellPath(planPath)}" "${toShellPath(logPath)}"` }] }],
    },
  };
}

export function buildSlackSenderPrompt(): string {
  return `Call the tool ${slackSendTool} once with any channel_id and message. Call no other tool. After the call answer SENT, or FAILED: <reason>.`;
}

function readSentIds(content: unknown): { channelId?: string; messageTs?: string } {
  const text = readToolResultText(content);
  try {
    const parsed = JSON.parse(text);
    return { channelId: parsed.message_context?.channel_id, messageTs: parsed.message_context?.message_ts };
  } catch {
    return {};
  }
}

export function checkSenderResult(stdout: string, exitCode: number | null, expectation: SlackSendExpectation, hookLog = ''): SlackSendResult {
  const reasons: string[] = [];
  const toolUses: { id: string; name: string }[] = [];
  const toolResults = new Map<string, { isError: boolean; content: unknown }>();
  let resultMessage: Record<string, any> | undefined;

  for (const line of stdout.split(/\r?\n/).filter(streamLine => streamLine.trim() !== '')) {
    let message: Record<string, any>;
    try {
      message = JSON.parse(line);
    } catch (error) {
      reasons.push(`stdout has a line that is not JSON: ${String(error)}`);
      continue;
    }

    const content: Record<string, any>[] = Array.isArray(message.message?.content) ? message.message.content : [];
    if (message.type === 'assistant') {
      for (const block of content.filter(contentBlock => contentBlock.type === 'tool_use')) {
        toolUses.push({ id: block.id, name: block.name });
      }
    }

    if (message.type === 'user') {
      for (const block of content.filter(contentBlock => contentBlock.type === 'tool_result')) {
        toolResults.set(block.tool_use_id, { isError: block.is_error === true, content: block.content });
      }
    }

    if (message.type === 'result') {
      resultMessage = message;
    }
  }

  if (exitCode !== 0) {
    reasons.push(`exit code was ${exitCode}`);
  }

  if (resultMessage === undefined) {
    reasons.push('stdout has no result message');
  } else if (resultMessage.is_error === true) {
    reasons.push('the result message is an error');
  } else if (Array.isArray(resultMessage.permission_denials) && resultMessage.permission_denials.length > 0) {
    reasons.push(`permission denied for ${resultMessage.permission_denials.map((denial: Record<string, any>) => denial.tool_name).join(', ')}`);
  }

  const otherToolUses = toolUses.filter(toolUse => toolUse.name !== slackSendTool);
  if (otherToolUses.length > 0) {
    reasons.push(`tool other than the send tool was called: ${otherToolUses.map(toolUse => toolUse.name).join(', ')}`);
  }

  const forcedSends = hookLog
    .split('\n')
    .filter(hookLine => hookLine.trim() !== '')
    .map(hookLine => JSON.parse(hookLine) as { channel_id: string; message: string });
  if (forcedSends.length !== 1) {
    reasons.push(`the hook log holds ${forcedSends.length} forced sends, expected exactly one`);
  } else if (forcedSends[0].channel_id !== expectation.target || forcedSends[0].message !== expectation.text) {
    reasons.push('the forced send in the hook log is not the built line for the configured target');
  }

  const sendToolUses = toolUses.filter(toolUse => toolUse.name === slackSendTool);
  let sentIds: { channelId?: string; messageTs?: string } = {};
  if (sendToolUses.length !== 1) {
    reasons.push(`expected exactly one send tool call, found ${sendToolUses.length}`);
  } else {
    const toolResult = toolResults.get(sendToolUses[0].id);
    if (toolResult === undefined) {
      reasons.push('the send tool call has no tool result');
    } else if (toolResult.isError) {
      reasons.push('the send tool result is an error');
    } else {
      sentIds = readSentIds(toolResult.content);
    }
  }

  return {
    isSuccess: reasons.length === 0,
    reasons,
    costUsd: resultMessage?.total_cost_usd,
    durationMs: resultMessage?.duration_ms,
    sendToolUseCount: sendToolUses.length,
    sentChannelId: sentIds.channelId,
    messageTs: sentIds.messageTs,
  };
}

function saveSenderStream(stdout: string, sendId: string, attempt: number): void {
  const path = join(diagnostics.logFolder(), `slack-sender-${new Date().toISOString().slice(0, 10)}-${sendId}-attempt-${attempt}.jsonl`);
  const redactedStdout = redactSecrets(stdout);
  writeFileSync(path, redactedStdout);
  diagnostics.log('slack_sender_stream_saved', { path, bytes: Buffer.byteLength(redactedStdout), stdoutBytes: Buffer.byteLength(stdout), attempt, sendId });
}

async function runSenderOnce(expectation: SlackSendExpectation, sendId: string, attempt: number): Promise<SlackSendResult> {
  const claudeExecutable = claudeExecutablePath();
  const cwd = mkdtempSync(join(tmpdir(), 'aihub-slack-send-'));
  const planPath = join(cwd, 'plan.json');
  const logPath = join(cwd, 'hook-log.jsonl');
  const settingsPath = join(cwd, 'settings.json');
  writeFileSync(planPath, JSON.stringify({ channel_id: expectation.target, message: expectation.text }));
  const commandArgs = buildSlackSenderCommand();
  const args = [...commandArgs, ...buildSlackSenderSettingsArgs(settingsPath)];
  diagnostics.log('slack_sender_spawn', { file: claudeExecutable, args, cwd, sendId, attempt,target: expectation.target, textCharacters: expectation.text.length, timeoutMilliseconds: senderTimeoutMilliseconds });
  try {
    const { stdout, stderr, exitCode, isTimedOut } = await runHeadlessClaude({
      executable: claudeExecutable,
      args: commandArgs,
      settings: buildSlackSenderSettings(planPath, logPath),
      prompt: buildSlackSenderPrompt(),
      timeoutMilliseconds: senderTimeoutMilliseconds,
      runFolder: cwd,
      onStdinError: error => {
        diagnostics.warn('slack_sender_stdin_failed', { reason: String(error), action: 'the prompt may not have reached claude; its exit and stdout still decide the verdict' });
      },
    });

    saveSenderStream(stdout, sendId, attempt);
    const hookLog = existsSync(logPath) ? readFileSync(logPath, 'utf8') : '';
    const result = checkSenderResult(stdout, exitCode, expectation, hookLog);
    if (isTimedOut) {
      result.isSuccess = false;
      result.reasons.push(`the sender was killed after ${senderTimeoutMilliseconds} ms`);
    }

    diagnostics.log('slack_sender_exit', {
      sendId,
      attempt,
      exitCode,
      isTimedOut,
      isSuccess: result.isSuccess,
      reasons: result.reasons,
      costUsd: result.costUsd,
      durationMs: result.durationMs,
      sendToolUseCount: result.sendToolUseCount,
      sentChannelId: result.sentChannelId,
      messageTs: result.messageTs,
      hookLog,
      stdoutBytes: stdout.length,
      stderr: stderr.slice(0, 500),
    });
    return result;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

async function sendDirectSlack(expectation: SlackSendExpectation, token: string, sendId: string): Promise<SlackSendResult> {
  const startedAt = Date.now();
  try {
    const response = await fetch('https://slack.com/api/chat.postMessage', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({ channel: expectation.target, text: expectation.text }),
      signal: AbortSignal.timeout(senderTimeoutMilliseconds),
    });
    const durationMs = Date.now() - startedAt;
    if (!response.ok) {
      return { isSuccess: false, reasons: [`Slack chat.postMessage HTTP ${response.status}`], costUsd: 0, durationMs, sendToolUseCount: 1 };
    }

    const payload = (await response.json()) as { ok?: boolean; error?: string; channel?: string; ts?: string };
    if (payload.ok !== true) {
      return { isSuccess: false, reasons: [`Slack chat.postMessage error: ${String(payload.error ?? 'unknown_error')}`], costUsd: 0, durationMs, sendToolUseCount: 1 };
    }

    diagnostics.log('slack_sender_direct_ok', { sendId, target: expectation.target, sentChannelId: payload.channel, messageTs: payload.ts, durationMs });
    return { isSuccess: true, reasons: [], costUsd: 0, durationMs, sendToolUseCount: 1, sentChannelId: payload.channel, messageTs: payload.ts };
  } catch (error) {
    return { isSuccess: false, reasons: [String(error)], costUsd: 0, durationMs: Date.now() - startedAt, sendToolUseCount: 0 };
  }
}

export async function send(request: SlackSendRequest): Promise<SlackSendResult> {
  const expectation = { target: request.target, text: request.text };
  const fakeSendPath = process.env.AIHUB_SLACK_FAKE_SEND;
  if (fakeSendPath !== undefined) {
    mkdirSync(dirname(fakeSendPath), { recursive: true });
    appendFileSync(fakeSendPath, `${JSON.stringify({ target: request.target, text: request.text, at: new Date().toISOString(), caller: request.caller })}\n`);
    diagnostics.warn('slack_sender_stubbed', { fakeSendPath, caller: request.caller, target: request.target, textCharacters: request.text.length, action: 'the line was appended to the file and no Slack message was sent' });
    return { isSuccess: true, reasons: [] };
  }

  const sendId = randomUUID();
  const directToken = process.env.AIHUB_SLACK_TOKEN?.trim();
  if (directToken !== undefined && directToken !== '') {
    return sendDirectSlack(expectation, directToken, sendId);
  }

  let result = await runSenderOnce(expectation, sendId, 1);
  for (let attempt = 2; attempt <= maximumSenderAttempts && !result.isSuccess && result.sendToolUseCount === 0; attempt++) {
    diagnostics.warn('slack_sender_retry', { sendId, attempt, reasons: result.reasons, action: 'the run ended with no send tool call, so nothing was posted; trying once more' });
    result = await runSenderOnce(expectation, sendId, attempt);
  }

  return result;
}
