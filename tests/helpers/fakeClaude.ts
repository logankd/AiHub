import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const settings = JSON.parse(readFileSync(args[args.indexOf('--settings') + 1], 'utf8'));
readFileSync(0, 'utf8');
const delayMilliseconds = Number(process.env.AIHUB_FAKE_CLAUDE_DELAY_MS ?? 0);
if (delayMilliseconds > 0) {
  await new Promise(resolve => setTimeout(resolve, delayMilliseconds));
}

const allowedToolsIndex = args.indexOf('--allowedTools');
const argumentsAfterAllowedTools = allowedToolsIndex === -1 ? [] : args.slice(allowedToolsIndex + 1);
const nextFlagIndex = argumentsAfterAllowedTools.findIndex(argument => argument.startsWith('-'));
const allowedToolNames = nextFlagIndex === -1 ? argumentsAfterAllowedTools : argumentsAfterAllowedTools.slice(0, nextFlagIndex);
const fixturesByTool: Record<string, string> = JSON.parse(process.env.AIHUB_FAKE_CLAUDE_FIXTURES ?? '{}');
const mappedToolName = allowedToolNames.find(toolName => fixturesByTool[toolName] !== undefined);
const fixturePath = (mappedToolName === undefined ? undefined : fixturesByTool[mappedToolName]) ?? process.env.AIHUB_FAKE_CLAUDE_FIXTURE ?? join(import.meta.dirname, '..', 'fixtures', 'calendar-stream.jsonl');

function runHook(eventName: string, input: Record<string, unknown>): { exitCode: number | null; output: Record<string, any> } {
  const command: string = settings.hooks[eventName][0].hooks[0].command;
  const hookResult = spawnSync(command, { shell: true, input: JSON.stringify({ hook_event_name: eventName, ...input }), encoding: 'utf8' });
  return { exitCode: hookResult.status, output: hookResult.stdout.trim() === '' ? {} : JSON.parse(hookResult.stdout) };
}

function emit(message: object): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const toolNamesById = new Map<string, string>();
const toolInputsById = new Map<string, unknown>();
const deniedToolUseIds = new Set<string>();
const permissionDenials: { tool_name: string }[] = [];
let isStopped = false;

const fixtureMessages = readFileSync(fixturePath, 'utf8')
  .split(/\r?\n/)
  .filter(fixtureLine => fixtureLine.trim() !== '')
  .map(fixtureLine => JSON.parse(fixtureLine));
const resultMessage: Record<string, any> = fixtureMessages.find(fixtureMessage => fixtureMessage.type === 'result') ?? { type: 'result', subtype: 'success', is_error: false };

for (const message of fixtureMessages.filter(fixtureMessage => fixtureMessage.type !== 'result')) {
  const content: Record<string, any>[] = Array.isArray(message.message?.content) ? message.message.content : [];

  emit(message);
  if (message.type === 'assistant') {
    for (const block of content.filter(contentBlock => contentBlock.type === 'tool_use')) {
      toolNamesById.set(block.id, block.name);
      toolInputsById.set(block.id, block.input);
      const preResult = runHook('PreToolUse', { tool_name: block.name, tool_use_id: block.id, tool_input: block.input });
      if (preResult.exitCode === 2 || preResult.output.hookSpecificOutput?.permissionDecision === 'deny') {
        deniedToolUseIds.add(block.id);
        permissionDenials.push({ tool_name: block.name });
        emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: block.id, is_error: true, content: 'denied by hook' }] } });
      }
    }
  }

  if (message.type === 'user') {
    for (const block of content.filter(contentBlock => contentBlock.type === 'tool_result' && !deniedToolUseIds.has(contentBlock.tool_use_id))) {
      const postResult = runHook('PostToolUse', {
        tool_name: toolNamesById.get(block.tool_use_id),
        tool_use_id: block.tool_use_id,
        tool_input: toolInputsById.get(block.tool_use_id),
        tool_response: message.hook_tool_response ?? block.content,
      });
      if (postResult.output.continue === false) {
        isStopped = true;
      }
    }
  }

  if (isStopped) {
    break;
  }
}

emit({ ...resultMessage, terminal_reason: isStopped ? 'hook_stopped' : resultMessage.terminal_reason, permission_denials: permissionDenials });
