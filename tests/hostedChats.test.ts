import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { addChat, applyExit, bindSessions, buildChatExited, buildHostedChatRows, buildReadoptArgs, buildReadoptCommand, filterLoadedChats, markLiveAtShutdown, selectReadopt } from '../src/server/hostedChats.ts';
import type { HostedChat } from '../src/server/hostedChats.ts';

const samplePid = 1001;
const sampleStartedAt = 1_700_000_000_000;

function liveChat(pid: number, sessionId?: string): HostedChat {
  return { pid, cwd: 'C:/sample/repo', startedAt: sampleStartedAt, state: 'live', sessionId };
}

test('filterLoadedChats_BadSessionIdOrCwdOrStory_DropsThoseEntries', () => {
  const goodSessionId = '11111111-2222-3333-4444-555555555555';
  const goodEntry = { ...liveChat(samplePid, goodSessionId), story: 'sample-story' };
  const badSessionEntry = liveChat(1002, '../escape');
  const badCwdEntry = { ...liveChat(1003, goodSessionId), cwd: 42 as unknown as string };
  const badStoryEntry = { ...liveChat(1004, goodSessionId), story: '../escape' };

  const result = filterLoadedChats([goodEntry, badSessionEntry, badCwdEntry, badStoryEntry]);

  assert.deepEqual(result.kept, [{ ...goodEntry, tool: 'claude' }]);
  assert.deepEqual(result.dropped.map(drop => drop.entry.pid), [1002, 1003, 1004]);
});

test('addChat_NewPid_AddsLiveEntry', () => {
  const entries = addChat([], liveChat(samplePid));

  assert.deepEqual(entries, [liveChat(samplePid)]);
});

test('bindSessions_PidMatches_SetsSessionId', () => {
  const bound = bindSessions([liveChat(samplePid)], [{ pid: samplePid, sessionId: 'sample-session' }]);

  assert.equal(bound.isChanged, true);
  assert.deepEqual(bound.entries, [liveChat(samplePid, 'sample-session')]);
});

test('applyExit_UserClose_RemovesEntry', () => {
  const result = applyExit([liveChat(samplePid, 'sample-session')], samplePid, 'user_close', 1);

  assert.equal(result.outcome, 'removed');
  assert.deepEqual(result.entries, []);
});

test('applyExit_HandoffClose_RemovesEntry', () => {
  const result = applyExit([liveChat(samplePid, 'sample-session')], samplePid, 'handoff_close', 1);

  assert.equal(result.outcome, 'removed');
  assert.deepEqual(result.entries, []);
});

test('markLiveAtShutdown_LiveEntryWithSession_MarksLiveAtShutdown', () => {
  const marked = markLiveAtShutdown([liveChat(samplePid, 'sample-session'), liveChat(samplePid + 1)]);

  assert.deepEqual(marked.entries, [{ ...liveChat(samplePid, 'sample-session'), state: 'live_at_shutdown' }]);
  assert.deepEqual(marked.droppedPids, [samplePid + 1]);
});

test('applyExit_AihubStoppingAfterMark_KeepsEntry', () => {
  const markedEntries = markLiveAtShutdown([liveChat(samplePid, 'sample-session')]).entries;

  const result = applyExit(markedEntries, samplePid, 'aihub_stopping', 1);

  assert.equal(result.outcome, 'kept_live_at_shutdown');
  assert.deepEqual(result.entries, markedEntries);
});

test('applyExit_ExitedNonZero_MarksLost', () => {
  const result = applyExit([liveChat(samplePid, 'sample-session')], samplePid, 'exited', 1);

  assert.equal(result.outcome, 'lost');
  assert.equal(result.entries[0].state, 'lost');
  assert.match(result.entries[0].lostReason ?? '', /code 1/);
});

test('applyExit_ExitedZero_RemovesEntry', () => {
  const result = applyExit([liveChat(samplePid, 'sample-session')], samplePid, 'exited', 0);

  assert.equal(result.outcome, 'removed');
  assert.deepEqual(result.entries, []);
});

test('buildChatExited_EntryWithStory_ReturnsEventWithCause', () => {
  const stories = [{ id: 'sample-story', root: 'C:/sample/stories', session: 'sample-session' }];
  const exit = { pid: samplePid, exitCode: 0, signal: undefined, cause: 'user_close' as const };

  const event = buildChatExited(liveChat(samplePid, 'sample-session'), stories, exit, 'removed');

  assert.equal(event?.story, 'sample-story');
  assert.equal(event?.storyFolder, join('C:/sample/stories', 'sample-story'));
  assert.deepEqual(event?.fields, { sessionId: 'sample-session', cause: 'user_close', pid: samplePid, exitCode: 0, signal: undefined, outcome: 'removed' });
});

test('buildChatExited_EntryWithoutStory_ReturnsUndefined', () => {
  const stories = [{ id: 'sample-story', root: 'C:/sample/stories', session: 'other-session' }];
  const exit = { pid: samplePid, exitCode: 0, signal: undefined, cause: 'exited' as const };

  const event = buildChatExited(liveChat(samplePid, 'sample-session'), stories, exit, 'removed');

  assert.equal(event, undefined);
});

test('buildHostedChatRows_StoryWithGateAndRunningRecord_ReturnsGateAndAgents', () => {
  const stories = [{ id: 'sample-story', phase: 'implement', gate: '3 plan', session: 'sample-session' }];
  const records = [
    { agentId: 'agent-1', story: 'sample-story', role: 'implementer', kind: 'headless', state: 'running' },
    { agentId: 'agent-2', story: 'sample-story', role: 'reviewer', kind: 'headless', state: 'finished' },
  ];
  const sessions = [{ sessionId: 'sample-session', agents: [{ agentId: 'sub-1', agentType: 'general', description: 'sample', isFinished: false, startedAt: sampleStartedAt, roleName: 'clerk' }] }];

  const rows = buildHostedChatRows([liveChat(samplePid, 'sample-session')], stories, records, sessions);

  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].story, { id: 'sample-story', phase: 'implement', gate: '3 plan' });
  assert.deepEqual(rows[0].runningAgents, [
    { agentId: 'agent-1', role: 'implementer', kind: 'headless', source: 'registry' },
    { agentId: 'sub-1', role: 'clerk', kind: 'subagent', source: 'subagent' },
  ]);
});

const allPass = { isDirectory: () => true, hasTranscript: () => true, liveSessionIds: new Set<string>() };

test('selectReadopt_LiveAtShutdownEntry_Resumes', () => {
  const entry: HostedChat = { ...liveChat(samplePid, '00000000-0000-4000-8000-000000000001'), state: 'live_at_shutdown' };

  const selection = selectReadopt([entry], allPass);

  assert.deepEqual(selection.toResume, [entry]);
  assert.deepEqual(selection.toLose, []);
});

test('selectReadopt_AgyEntryWithTranscript_Resumes', () => {
  const entry: HostedChat = { ...liveChat(samplePid, '00000000-0000-4000-8000-000000000002'), state: 'live_at_shutdown', tool: 'agy' };

  const selection = selectReadopt([entry], allPass);

  assert.deepEqual(selection.toResume, [entry]);
  assert.deepEqual(selection.toLose, []);
});

test('buildReadoptArgs_AgyWithPrompt_HasConversationAndInteractivePrompt', () => {
  const args = buildReadoptArgs('agy', 'sample-session', true);

  assert.deepEqual(args.slice(0, 4), ['--conversation', 'sample-session', '-i', args[3]]);
  assert.equal(args.length, 4);
});

test('buildReadoptArgs_AgyNoPrompt_HasConversationOnly', () => {
  assert.deepEqual(buildReadoptArgs('agy', 'sample-session', false), ['--conversation', 'sample-session']);
});

test('buildReadoptArgs_Claude_Unchanged', () => {
  const withPrompt = buildReadoptArgs('claude', 'sample-session', true);

  assert.deepEqual(withPrompt.slice(0, 2), ['--resume', 'sample-session']);
  assert.equal(withPrompt.length, 3);
  assert.deepEqual(buildReadoptArgs('claude', 'sample-session', false), ['--resume', 'sample-session']);
});

test('selectReadopt_LostEntry_NotResumed', () => {
  const lostEntry: HostedChat = { ...liveChat(samplePid, 'sample-session'), state: 'lost', lostReason: 'sample' };

  const selection = selectReadopt([lostEntry], allPass);

  assert.deepEqual(selection.toResume, []);
  assert.deepEqual(selection.toLose, []);
});

test('selectReadopt_MissingCwd_MarksLost', () => {
  const entry: HostedChat = { ...liveChat(samplePid, 'sample-session'), state: 'live_at_shutdown' };

  const selection = selectReadopt([entry], { ...allPass, isDirectory: () => false });

  assert.deepEqual(selection.toResume, []);
  assert.deepEqual(selection.toLose.map(lost => lost.entry), [entry]);
});

test('selectReadopt_MissingTranscript_MarksLost', () => {
  const entry: HostedChat = { ...liveChat(samplePid, 'sample-session'), state: 'live_at_shutdown' };

  const selection = selectReadopt([entry], { ...allPass, hasTranscript: () => false });

  assert.deepEqual(selection.toResume, []);
  assert.deepEqual(selection.toLose.map(lost => lost.entry), [entry]);
});

test('applyExit_ExitedNonZeroWithoutSessionId_ForgetsEntry', () => {
  const result = applyExit([liveChat(samplePid)], samplePid, 'exited', 1);

  assert.equal(result.outcome, 'forgotten_no_session');
  assert.deepEqual(result.entries, []);
});

test('selectReadopt_EntryWithoutSessionId_Drops', () => {
  const entry: HostedChat = { ...liveChat(samplePid), state: 'live_at_shutdown' };

  const selection = selectReadopt([entry], allPass);

  assert.deepEqual(selection.toDrop.map(drop => drop.entry), [entry]);
  assert.deepEqual(selection.toResume, []);
  assert.deepEqual(selection.toLose, []);
});

test('filterLoadedChats_LostEntryWithoutSessionId_DropsEntry', () => {
  const lostEntry: HostedChat = { ...liveChat(samplePid), state: 'lost', lostReason: 'sample' };

  const result = filterLoadedChats([lostEntry]);

  assert.deepEqual(result.kept, []);
  assert.deepEqual(result.dropped.map(drop => drop.entry), [lostEntry]);
});

test('buildHostedChatRows_LostEntryWithoutSessionId_ReturnsNoRow', () => {
  const lostEntry: HostedChat = { ...liveChat(samplePid), state: 'lost', lostReason: 'sample' };

  const rows = buildHostedChatRows([lostEntry], [], [], []);

  assert.deepEqual(rows, []);
});

test('filterLoadedChats_EntryWithoutTool_LoadsAsClaude', () => {
  const result = filterLoadedChats([liveChat(samplePid)]);

  assert.deepEqual(result.dropped, []);
  assert.equal(result.kept[0].tool, 'claude');
});

test('filterLoadedChats_UnknownTool_DropsEntry', () => {
  const unknownToolEntry = { ...liveChat(samplePid), tool: 'gpt' as unknown as 'claude' };

  const result = filterLoadedChats([unknownToolEntry]);

  assert.deepEqual(result.kept, []);
  assert.equal(result.dropped[0].reason, 'the tool is not claude or agy');
});

test('bindSessions_AgyPtyPidMatches_SetsConversationId', () => {
  const agyEntry: HostedChat = { ...liveChat(samplePid), tool: 'agy' };
  const conversationId = '99999999-2222-3333-4444-555555555555';

  const bound = bindSessions([agyEntry], [{ pid: samplePid, sessionId: conversationId }]);

  assert.equal(bound.isChanged, true);
  assert.equal(bound.entries[0].sessionId, conversationId);
  assert.equal(bound.entries[0].tool, 'agy');
});

test('buildHostedChatRows_AgyEntry_RowHasToolAgy', () => {
  const agyEntry: HostedChat = { ...liveChat(samplePid), tool: 'agy' };

  const rows = buildHostedChatRows([agyEntry], [], [], []);

  assert.equal(rows.length, 1);
  assert.equal(rows[0].tool, 'agy');
});

test('buildReadoptCommand_SessionId_ArgsHaveResumeAndPrompt', () => {
  const command = buildReadoptCommand('sample-session');

  assert.deepEqual(command.args, ['--resume', 'sample-session', 'AiHub restarted: re-ask the open gate, resume stopped agents']);
});
