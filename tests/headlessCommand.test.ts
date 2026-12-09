import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildHeadlessCommand, headlessAgentToolNames } from '../src/server/agentProfiles.ts';

const sampleIdentity = { mcpConfigPath: 'C:\\sample\\agents\\run-1\\mcp.json', footer: '\nSAMPLE-FOOTER token sample-token\n' };

test('buildHeadlessCommand_WithoutIdentity_ReturnsCurrentArguments', () => {
  const command = buildHeadlessCommand('claude', 'reviewer', 'sonnet', 'sample prompt');

  assert.deepEqual(command.args, ['-p', '--model', 'sonnet', '--tools', 'Read,Grep,Glob', '--permission-mode', 'dontAsk', '--strict-mcp-config', '--output-format', 'json', '--disable-slash-commands']);
  assert.deepEqual(command.loggedArgs, command.args);
  assert.equal(command.stdin, 'sample prompt');
});

test('buildHeadlessCommand_WithIdentity_AddsMcpConfigAndFiveAgentTools', () => {
  const command = buildHeadlessCommand('claude', 'reviewer', 'sonnet', 'sample prompt', sampleIdentity);

  const configIndex = command.args.indexOf('--mcp-config');
  assert.equal(command.args[configIndex - 1], '--strict-mcp-config');
  assert.equal(command.args[configIndex + 1], sampleIdentity.mcpConfigPath);
  const allowedTools = command.args[command.args.indexOf('--allowedTools') + 1].split(',');
  assert.deepEqual(allowedTools, headlessAgentToolNames);
  assert.equal(allowedTools.length, 5);
  assert.equal(allowedTools.some(toolName => toolName.includes('launch_agent') || toolName.includes('register_agent')), false);
});

test('buildHeadlessCommand_WithIdentity_PutsFooterInStdinOnly', () => {
  const command = buildHeadlessCommand('claude', 'reviewer', 'sonnet', 'sample prompt', sampleIdentity);

  assert.equal(command.stdin, `sample prompt${sampleIdentity.footer}`);
  assert.equal(command.loggedArgs.some(argument => argument.includes('SAMPLE-FOOTER')), false);
});
