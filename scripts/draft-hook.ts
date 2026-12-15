import { appendFileSync, openSync, closeSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

process.on('uncaughtException', () => process.exit(2));

try {
  const [planPath, runFolder] = process.argv.slice(2);
  const { decideDraftHook } = await import('../src/server/draftHook.ts');
  const { hookLogFileName } = await import('../src/server/seededChat.ts');
  const plan = JSON.parse(readFileSync(planPath, 'utf8'));
  const hookInput = JSON.parse(readFileSync(0, 'utf8'));
  const toolInput = hookInput.tool_input;
  let decision = decideDraftHook(hookInput.tool_name, plan, false, toolInput);
  if (decision.isDraftWrite) {
    try {
      closeSync(openSync(join(runFolder, 'draft-claim'), 'wx'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error;
      }

      decision = decideDraftHook(hookInput.tool_name, plan, true, toolInput);
    }
  }

  const hookOutput = decision.output.hookSpecificOutput as Record<string, unknown>;
  appendFileSync(
    join(runFolder, hookLogFileName),
    `${JSON.stringify({ at: new Date().toISOString(), tool: hookInput.tool_name, decision: hookOutput.permissionDecision, isDraftWrite: decision.isDraftWrite, reason: hookOutput.permissionDecisionReason })}\n`,
  );
  process.stdout.write(JSON.stringify(decision.output));
} catch {
  process.stderr.write('hook_failed');
  process.exit(2);
}
