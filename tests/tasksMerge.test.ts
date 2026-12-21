import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HubTaskWithItemRow } from '../src/server/hubStore.ts';
import type { OpenEvent } from '../src/server/notifier.ts';
import { mergeTasks } from '../src/server/tasksMerge.ts';

function buildTaskRow(overrides: Partial<HubTaskWithItemRow>): HubTaskWithItemRow {
  return {
    id: 'task-1',
    text: 'Sample task',
    due: null,
    state: 'open',
    origin: 'manual',
    source: null,
    externalId: null,
    profile: null,
    createdAt: '2026-12-14T08:00:00.000Z',
    snoozeUntil: null,
    estimateMinutes: null,
    plannedFor: null,
    itemTitle: null,
    itemUrl: null,
    ...overrides,
  };
}

test('mergeTasks_OneRowPerOrigin_NamesSourceAndLink', () => {
  const taskRows = [
    buildTaskRow({ id: 'mail-task', origin: 'model', source: 'gmail:sample', externalId: 'thread-1', itemTitle: 'Sample mail', itemUrl: 'https://example.test/mail' }),
    buildTaskRow({ id: 'slack-task', origin: 'model', source: 'slack:sample', externalId: 'message-1', itemTitle: 'Sample message', itemUrl: 'https://example.test/slack' }),
    buildTaskRow({ id: 'notes-task', origin: 'notes', source: 'notes', externalId: 'doc-1', itemTitle: 'Sample notes', itemUrl: 'https://example.test/doc' }),
    buildTaskRow({ id: 'manual-task', origin: 'manual' }),
  ];

  const merged = mergeTasks(taskRows, [], undefined);

  assert.deepEqual(merged.map(task => task.sourceLabel), ['mail', 'slack', 'meeting', 'manual']);
  assert.deepEqual(merged.map(task => task.link), [
    { url: 'https://example.test/mail', label: 'Sample mail' },
    { url: 'https://example.test/slack', label: 'Sample message' },
    { url: 'https://example.test/doc', label: 'Sample notes' },
    null,
  ]);
  assert.ok(merged.every(task => !task.isReadOnly));
});

test('mergeTasks_OpenGateEvent_AddsReadOnlyRow', () => {
  const openEvents: OpenEvent[] = [
    { key: 'gate-key-1', kind: 'gate', story: 'sample-story', sessionId: 'session 1', text: 'Sample gate' },
    { key: 'lost-key-1', kind: 'session_lost', sessionId: 'session-2', text: 'Sample lost' },
  ];

  const merged = mergeTasks([buildTaskRow({})], openEvents, 'open');

  assert.deepEqual(merged.map(task => task.id), ['gate-key-1', 'task-1']);
  assert.equal(merged[0].isReadOnly, true);
  assert.equal(merged[0].origin, 'gate');
  assert.equal(merged[0].sourceLabel, 'agents');
  assert.equal(merged[0].link?.url, '#/agents?session=session%201');
});
