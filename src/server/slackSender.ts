import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as diagnostics from './diagnostics.ts';
import { redactSecrets } from './redact.ts';
import { slackSendToolName } from './slackSendHook.ts';
import { claudeExecutablePath } from './sources/claudeSource.ts';

export interface SlackSendExpectation {
  target: string;
  text: string;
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
const connectorStartDelayMilliseconds = 4000;
const maximumSenderAttempts = 2;
const hookScriptPath = join(import.meta.dirname, '..', '..', 'scripts', 'slack-send-hook.ts');
const keptEnvNames = ['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN'];

function toShellPath(path: string): string {
  return path.replaceAll('\\', '/');
}

export function buildSlackSenderCommand(): string[] {
  return [
    '-p',
    '--model',
    'haiku',
    '--tools',
    '',
    '--permission-mode',
    'dontAsk',
    '--allowedTools',
    slackSendTool,
    '--output-format',
    'stream-json',
    '--verbose',
    '--disable-slash-commands',
  ];
}

export function buildSlackSenderSettingsArgs(settingsPath: string): string[] {
  return ['--settings', settingsPath, '--setting-sources', 'project'];
}

export function buildSlackSenderSettings(planPath: string, logPath: string): object {
  return {
    hooks: {
      SessionStart: [{ hooks: [{ type: 'command', command: `node -e "setTimeout(()=>{},${connectorStartDelayMilliseconds})"` }] }],
      PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: `node "${toShellPath(hookScriptPath)}" "${toShellPath(planPath)}" "${toShellPath(logPath)}"` }] }],
    },
  };
}

export function buildSlackSenderPrompt(): string {
  return `Call the tool ${slackSendTool} once with any channel_id and message. Call no other tool. After the call answer SENT, or FAILED: <reason>.`;
}

function readSentIds(content: unknown): { channelId?: string; messageTs?: string } {
  const text = typeof content === 'string' ? content : Array.isArray(content) ? content.map((block: Record<string, any>) => String(block.text ?? '')).join('') : '';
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
  writeFileSync(settingsPath, JSON.stringify(buildSlackSenderSettings(planPath, logPath)));
  const childEnv: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && (keptEnvNames.includes(name) || (name !== 'CLAUDECODE' && !name.startsWith('CLAUDE_')))) {
      childEnv[name] = value;
    }
  }

  const args = [...buildSlackSenderCommand(), ...buildSlackSenderSettingsArgs(settingsPath)];
  diagnostics.log('slack_sender_spawn', { file: claudeExecutable, args, cwd, sendId, attempt,target: expectation.target, textCharacters: expectation.text.length, timeoutMilliseconds: senderTimeoutMilliseconds });
  let timer: NodeJS.Timeout | undefined;
  try {
    const child = spawn(claudeExecutable, args, { cwd, env: childEnv, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => {
      stdout += chunk;
    });
    child.stderr.on('data', chunk => {
      stderr += chunk;
    });
    child.stdin.on('error', error => {
      diagnostics.warn('slack_sender_stdin_failed', { reason: String(error), action: 'the prompt may not have reached claude; its exit and stdout still decide the verdict' });
    });
    child.stdin.end(buildSlackSenderPrompt());

    let isTimedOut = false;
    timer = setTimeout(() => {
      isTimedOut = true;
      child.kill();
    }, senderTimeoutMilliseconds);
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', code => resolve(code));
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
    clearTimeout(timer);
    rmSync(cwd, { recursive: true, force: true });
  }
}

export async function send(expectation: SlackSendExpectation): Promise<SlackSendResult> {
  const sendId = randomUUID();
  let result = await runSenderOnce(expectation, sendId, 1);
  for (let attempt = 2; attempt <= maximumSenderAttempts && !result.isSuccess && result.sendToolUseCount === 0; attempt++) {
    diagnostics.warn('slack_sender_retry', { sendId, attempt, reasons: result.reasons, action: 'the run ended with no send tool call, so nothing was posted; trying once more' });
    result = await runSenderOnce(expectation, sendId, attempt);
  }

  return result;
}
