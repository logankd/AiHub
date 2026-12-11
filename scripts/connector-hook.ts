import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ToolResultShape } from '../src/server/toolResultText.ts';

const [planPath] = process.argv.slice(2);
const stdinText = readFileSync(0, 'utf8');
let eventName = 'PreToolUse';
let logPath: string | undefined;
try {
  const hookInput = JSON.parse(stdinText);
  eventName = hookInput.hook_event_name;
  const plan = JSON.parse(readFileSync(planPath, 'utf8'));
  logPath = plan.logPath;
  const { decidePreToolUse, decidePostToolUse } = await import('../src/server/connectorHook.ts');
  const { describeToolResultShape, readToolResultText } = await import('../src/server/toolResultText.ts');
  const hookLogLines = existsSync(plan.logPath)
    ? readFileSync(plan.logPath, 'utf8')
        .split('\n')
        .filter(hookLine => hookLine.trim() !== '')
        .map(hookLine => JSON.parse(hookLine))
    : [];

  if (eventName === 'PreToolUse') {
    const decision = decidePreToolUse(hookInput.tool_name, plan, hookLogLines, hookInput.tool_input);
    appendFileSync(plan.logPath, `${JSON.stringify({ event: 'pre', callId: decision.callId, toolUseId: hookInput.tool_use_id, tool: hookInput.tool_name, decision: decision.decision })}\n`);
    process.stdout.write(JSON.stringify(decision.output));
  } else {
    const decision = decidePostToolUse(hookInput, plan, hookLogLines);
    const isFailure = eventName === 'PostToolUseFailure';
    let characters = 0;
    let shape: ToolResultShape | undefined;
    if (decision.callId !== undefined && !isFailure) {
      shape = describeToolResultShape(hookInput.tool_response);
      const resultText = shape === 'object' ? JSON.stringify(hookInput.tool_response) : readToolResultText(hookInput.tool_response);
      characters = resultText.length;
      writeFileSync(join(plan.resultFolder, `${decision.callId}.txt`), resultText);
    }

    appendFileSync(
      plan.logPath,
      `${JSON.stringify({ event: 'post', callId: decision.callId, tool: hookInput.tool_name, decision: isFailure ? 'failed' : 'recorded', isError: isFailure, characters, failure: isFailure ? 'tool_error' : undefined, shape })}\n`,
    );
    process.stdout.write(JSON.stringify(decision.output));
  }
} catch {
  if (eventName === 'PreToolUse') {
    process.stderr.write('hook_failed');
    process.exit(2);
  }

  if (logPath !== undefined) {
    appendFileSync(logPath, `${JSON.stringify({ event: 'error', decision: 'hook_error' })}\n`);
  }

  process.stderr.write('hook_error');
}
