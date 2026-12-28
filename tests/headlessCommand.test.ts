import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildHeadlessCommand, checkLaunchRequest, headlessAgentToolNames, roleProfiles } from '../src/server/agentProfiles.ts';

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

test('roleProfiles_HeavyReasoningRoles_UseOpusDefaultAndExpectedSentinels', () => {
  assert.deepEqual(roleProfiles.reviewer.models.claude, ['opus', 'sonnet', 'haiku']);
  assert.equal(roleProfiles.reviewer.sentinel, 'REVIEW COMPLETE');
  assert.deepEqual(roleProfiles.planner.models.claude, ['opus', 'sonnet', 'haiku']);
  assert.equal(roleProfiles.planner.sentinel, 'PLAN COMPLETE');
  assert.deepEqual(roleProfiles.challenger, {
    models: { claude: ['opus', 'sonnet'], agy: ['gemini-4-hydrogen-high', 'gemini-4-hydrogen-low'] },
    claudeTools: 'Read,Grep,Glob',
    agyMode: 'plan',
    sentinel: 'CHALLENGE COMPLETE',
  });
  assert.deepEqual(roleProfiles.security, {
    models: { claude: ['opus', 'sonnet'], agy: ['gemini-4-hydrogen-high', 'gemini-4-hydrogen-low'] },
    claudeTools: 'Read,Grep,Glob',
    agyMode: 'plan',
    sentinel: 'SECURITY COMPLETE',
  });

  const challengerCommand = buildHeadlessCommand('claude', 'challenger', 'opus', 'challenge prompt');
  assert.equal(challengerCommand.args[challengerCommand.args.indexOf('--model') + 1], 'opus');
  assert.equal(challengerCommand.args[challengerCommand.args.indexOf('--tools') + 1], 'Read,Grep,Glob');

  const securityCommand = buildHeadlessCommand('claude', 'security', 'sonnet', 'security prompt');
  assert.equal(securityCommand.args[securityCommand.args.indexOf('--model') + 1], 'sonnet');
  assert.equal(securityCommand.args[securityCommand.args.indexOf('--tools') + 1], 'Read,Grep,Glob');
});

test('checkLaunchRequest_ChallengerSecurityAndDefaults_SelectsOpusAndRefusesDisallowedModel', async () => {
  const rootFolder = await mkdtemp(join(tmpdir(), 'aihub-profiles-'));
  const storyRoot = join(rootFolder, 'stories');
  const storyFolder = join(storyRoot, 'sample-story');
  const repoFolder = join(rootFolder, 'repo');
  const argsFile = join(storyFolder, 'brief.md');
  const outputPath = join(storyFolder, 'output.md');
  await mkdir(storyFolder, { recursive: true });
  await mkdir(repoFolder, { recursive: true });
  await writeFile(argsFile, 'sample headless prompt', 'utf8');

  try {
    for (const role of ['reviewer', 'planner', 'challenger', 'security']) {
      const checked = await checkLaunchRequest(
        {
          story: 'sample-story',
          sessionId: '11111111-1111-4111-8111-111111111111',
          tool: 'claude',
          role,
          mode: 'headless',
          cwd: repoFolder,
          argsFile,
          outputPath,
        },
        [storyRoot],
        storyFolder,
      );
      assert.equal(checked.model, 'opus', role);
      assert.equal(checked.role, role);
    }

    const sonnetSecurity = await checkLaunchRequest(
      {
        story: 'sample-story',
        sessionId: '11111111-1111-4111-8111-111111111111',
        tool: 'claude',
        role: 'security',
        mode: 'headless',
        model: 'sonnet',
        cwd: repoFolder,
        argsFile,
        outputPath,
      },
      [storyRoot],
      storyFolder,
    );
    assert.equal(sonnetSecurity.model, 'sonnet');

    await assert.rejects(
      checkLaunchRequest(
        {
          story: 'sample-story',
          sessionId: '11111111-1111-4111-8111-111111111111',
          tool: 'claude',
          role: 'challenger',
          mode: 'headless',
          model: 'haiku',
          cwd: repoFolder,
          argsFile,
          outputPath,
        },
        [storyRoot],
        storyFolder,
      ),
      /not allowed/,
    );

    await assert.rejects(
      checkLaunchRequest(
        {
          story: 'sample-story',
          sessionId: '11111111-1111-4111-8111-111111111111',
          tool: 'claude',
          role: 'security',
          mode: 'headless',
          model: '--dangerously-skip-permissions',
          cwd: repoFolder,
          argsFile,
          outputPath,
        },
        [storyRoot],
        storyFolder,
      ),
      /not allowed/,
    );
  } finally {
    await rm(rootFolder, { recursive: true, force: true });
  }
});
