import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { judgeClaudeOutput } from '../src/server/agentProfiles.ts';
import { buildFakeCommand, readFakeAgentPlan } from '../scripts/fake-agent.ts';

test('readFakeAgentPlan_WithEnvUnset_ReturnsUndefined', () => {
  assert.equal(readFakeAgentPlan({ AIHUB_PORT: '4421' }, 'sample prompt'), undefined);
});

test('readFakeAgentPlan_WithoutDirective_ReturnsDefaultSleep', () => {
  const plan = readFakeAgentPlan({ AIHUB_FAKE_AGENT: '1', AIHUB_PORT: '4421' }, 'sample prompt');

  assert.deepEqual(plan, { mode: 'sleep', seconds: 600, source: 'default' });
});

test('readFakeAgentPlan_WithThrowDirective_ReturnsThrowMode', () => {
  const plan = readFakeAgentPlan({ AIHUB_FAKE_AGENT: '1', AIHUB_PORT: '4421' }, '\nfake-agent: throw\nsample text');

  assert.deepEqual(plan, { mode: 'throw', seconds: 0, source: 'prompt directive' });
});

test('readFakeAgentPlan_OnLivePort_ThrowsRefusal', () => {
  assert.throws(() => readFakeAgentPlan({ AIHUB_FAKE_AGENT: '1', AIHUB_PORT: '4317' }, 'sample prompt'), /refused on the live port/);
});

test('buildFakeCommand_WithZeroSeconds_PrintsOutputJudgedWithoutReasons', () => {
  const command = buildFakeCommand({ mode: 'sleep', seconds: 0, source: 'default' });
  const stdoutText = execFileSync(command.executable, command.args, { encoding: 'utf8' });

  const verdict = judgeClaudeOutput(stdoutText, undefined);

  assert.deepEqual(verdict.reasons, []);
  assert.match(verdict.response, /no model was called/);
});
