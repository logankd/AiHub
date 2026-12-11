import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { ConnectorPlanCall } from '../src/server/connectorHook.ts';
import type { HubItemRow, HubStore } from '../src/server/hubStore.ts';
import { meetingHistoryAdapter } from '../src/server/meetingHistoryAdapter.ts';
import { useTempLogFolder } from './helpers/tempLogFolder.ts';
import type { TempLogFolder } from './helpers/tempLogFolder.ts';

const now = new Date('2026-12-14T08:00:00.000Z');
const timeZone = 'Africa/Johannesburg';
const readTool = 'mcp__claude_ai_Google_Drive__read_file_content';
const documentMimeType = 'application/vnd.google-apps.document';
const shortcutMimeType = 'application/vnd.google-apps.shortcut';

let tempLogFolder: TempLogFolder;

before(async () => {
  tempLogFolder = await useTempLogFolder('aihub-history-adapter-test-');
});

after(async () => {
  await tempLogFolder.restore();
});

function buildRow(source: string, externalId: string, title: string, time: string, endAt: string | null, details: Record<string, unknown>): HubItemRow {
  return {
    source,
    externalId,
    threadId: null,
    title,
    sender: null,
    time,
    text: null,
    url: null,
    kind: source === 'calendar' ? 'event' : 'notes',
    summary: null,
    state: 'new',
    profile: null,
    fetchedAt: now.toISOString(),
    kindOverride: null,
    snoozeUntil: null,
    shownKind: 'event',
    endAt,
    details,
  };
}

function buildEvent(externalId: string, title: string, time: string, notesDocIds: string[]): HubItemRow {
  const endAt = new Date(new Date(time).getTime() + 60 * 60 * 1000).toISOString();
  return buildRow('calendar', externalId, title, time, endAt, { notesDocIds });
}

function buildStoredNotes(docId: string, modifiedTime: string, summary: string | null): HubItemRow {
  return buildRow('notes', docId, 'Stored notes', '2026-12-10T08:00:00.000Z', null, { modifiedTime, summary, nextSteps: [], linkKind: 'attachment' });
}

function buildHit(id: string, title: string, modifiedTime: string, mimeType = documentMimeType): Record<string, unknown> {
  return { id, title, mimeType, modifiedTime };
}

function planFollowUps(events: HubItemRow[], storedNotes: HubItemRow[], hits: Record<string, unknown>[]): ConnectorPlanCall[] {
  const searchCall = meetingHistoryAdapter.planCalls(undefined, now, timeZone)[1];
  const listItems: HubStore['listItems'] = query => (query.source === 'calendar' ? events : storedNotes);
  return (meetingHistoryAdapter.planFollowUpCalls as NonNullable<typeof meetingHistoryAdapter.planFollowUpCalls>)({
    results: [{ call: searchCall, rawResult: JSON.stringify({ files: hits }) }],
    now,
    timeZone,
    listItems,
  });
}

const sampleReadCall: ConnectorPlanCall = {
  callId: 'notes-read-1',
  source: 'notes',
  tool: readTool,
  pinnedInput: { fileId: 'doc-a' },
  context: { docId: 'doc-a', modifiedTime: '2026-12-10T11:30:00.000Z', eventId: 'event-1', eventStart: '2026-12-10T08:00:00.000Z', linkKind: 'attachment' },
};

function buildDocumentResult(fileContent: string, viewUrl: string): string {
  return JSON.stringify({ fileContent, title: 'Sample Review - 2026/12/10 10:00 SAST - Notes by Gemini', viewUrl });
}

test('planCalls_Now_PlansPastCalendarWindowAndDriveSearch', () => {
  const calls = meetingHistoryAdapter.planCalls(undefined, now, timeZone);

  assert.deepEqual(calls.map(call => call.callId), ['calendar-past', 'notes-search']);
  assert.equal(calls[0].tool, 'mcp__claude_ai_Google_Calendar__list_events');
  assert.equal(calls[0].pinnedInput.startTime, '2026-11-30T00:00:00');
  assert.equal(calls[0].pinnedInput.endTime, '2026-12-14T00:00:00');
  assert.equal(calls[1].tool, 'mcp__claude_ai_Google_Drive__search_files');
  assert.deepEqual(calls[1].pinnedInput, {
    query: "title contains 'Notes by Gemini' and modifiedTime > '2026-11-30T08:00:00Z'",
    pageSize: 100,
    orderBy: 'modifiedTime desc',
    excludeContentSnippets: true,
  });
});

test('toItems_PastCalendarResult_ReturnsCalendarItemsWithReplaceWindow', () => {
  const rawResult = JSON.stringify({ events: [{ id: 'event-1', summary: 'Sample Review', start: { dateTime: '2026-12-10T10:00:00+02:00' }, end: { dateTime: '2026-12-10T11:00:00+02:00' } }] });

  const result = meetingHistoryAdapter.toItems(rawResult, timeZone, { call: meetingHistoryAdapter.planCalls(undefined, now, timeZone)[0] });

  assert.deepEqual(result.items.map(item => ({ source: item.source, externalId: item.externalId })), [{ source: 'calendar', externalId: 'event-1' }]);
  assert.equal(result.hasNextPage, false);
  assert.deepEqual(result.replaceWindow, { source: 'calendar', fromTime: '2026-11-29T22:00:00.000Z', untilTime: '2026-12-13T22:00:00.000Z' });
});

test('planFollowUpCalls_EventWithAttachedDoc_PlansReadOfThatDoc', () => {
  const calls = planFollowUps(
    [buildEvent('event-1', 'Sample Review', '2026-12-10T08:00:00.000Z', ['doc-a'])],
    [],
    [buildHit('doc-a', 'Other Title - 2026/12/10 10:00 SAST - Notes by Gemini', '2026-12-10T11:30:00.000Z')],
  );

  assert.equal(calls.length, 1);
  assert.equal(calls[0].callId, 'notes-read-1');
  assert.equal(calls[0].tool, readTool);
  assert.deepEqual(calls[0].pinnedInput, { fileId: 'doc-a' });
  assert.equal(calls[0].context?.docId, 'doc-a');
  assert.equal(calls[0].context?.eventId, 'event-1');
  assert.equal(calls[0].context?.linkKind, 'attachment');
  assert.equal(calls[0].context?.modifiedTime, '2026-12-10T11:30:00.000Z');
});

test('planFollowUpCalls_EventWithoutAttachmentAndMatchingTitle_PlansReadByTitle', () => {
  const calls = planFollowUps(
    [buildEvent('event-1', 'Sample Review', '2026-12-10T08:00:00.000Z', [])],
    [],
    [buildHit('doc-a', 'Sample Review - 2026/12/10 10:00 SAST - Notes by Gemini', '2026-12-10T11:30:00.000Z')],
  );

  assert.deepEqual(calls.map(call => call.pinnedInput), [{ fileId: 'doc-a' }]);
  assert.equal(calls[0].context?.linkKind, 'title');
});

test('planFollowUpCalls_DocAndItsShortcut_PlansOneRead', () => {
  const shortcutHit = { ...buildHit('shortcut-a', 'Sample Review - 2026/12/10 10:00 SAST - Notes by Gemini', '2026-12-10T11:30:00.000Z', shortcutMimeType), shortcutDetails: { targetFileId: 'doc-a' } };

  const calls = planFollowUps(
    [buildEvent('event-1', 'Sample Review', '2026-12-10T08:00:00.000Z', [])],
    [],
    [shortcutHit, buildHit('doc-a', 'Sample Review - 2026/12/10 10:00 SAST - Notes by Gemini', '2026-12-10T11:30:00.000Z')],
  );

  assert.deepEqual(calls.map(call => call.pinnedInput), [{ fileId: 'doc-a' }]);
});

test('planFollowUpCalls_TwoDocsForOneMeeting_ReadsLatestModified', () => {
  const title = 'Sample Review - 2026/12/10 10:00 SAST - Notes by Gemini';

  const calls = planFollowUps(
    [buildEvent('event-1', 'Sample Review', '2026-12-10T08:00:00.000Z', [])],
    [],
    [buildHit('doc-old', title, '2026-12-10T11:00:00.000Z'), buildHit('doc-new', title, '2026-12-10T11:30:00.000Z')],
  );

  assert.deepEqual(calls.map(call => call.pinnedInput), [{ fileId: 'doc-new' }]);
});

test('planFollowUpCalls_StoredRowWithSameModifiedTime_PlansNoRead', () => {
  const calls = planFollowUps(
    [buildEvent('event-1', 'Sample Review', '2026-12-10T08:00:00.000Z', ['doc-a'])],
    [buildStoredNotes('doc-a', '2026-12-10T11:30:00.000Z', 'Stored summary')],
    [buildHit('doc-a', 'Sample Review - 2026/12/10 10:00 SAST - Notes by Gemini', '2026-12-10T11:30:00.000Z')],
  );

  assert.deepEqual(calls, []);
});

test('planFollowUpCalls_StoredFailureRowSameModifiedTime_PlansNoRead', () => {
  const calls = planFollowUps(
    [buildEvent('event-1', 'Sample Review', '2026-12-10T08:00:00.000Z', ['doc-a'])],
    [buildStoredNotes('doc-a', '2026-12-10T11:30:00.000Z', null)],
    [buildHit('doc-a', 'Sample Review - 2026/12/10 10:00 SAST - Notes by Gemini', '2026-12-10T11:30:00.000Z')],
  );

  assert.deepEqual(calls, []);
});

test('planFollowUpCalls_SevenChangedDocs_PlansFive', () => {
  const docNumbers = [1, 2, 3, 4, 5, 6, 7];
  const events = docNumbers.map(docNumber => buildEvent(`event-${docNumber}`, `Sample Review ${docNumber}`, `2026-12-0${docNumber}T08:00:00.000Z`, [`doc-${docNumber}`]));
  const hits = docNumbers.map(docNumber => buildHit(`doc-${docNumber}`, `Sample Review ${docNumber} - 2026/12/0${docNumber} 10:00 SAST - Notes by Gemini`, `2026-12-10T11:0${docNumber}:00.000Z`));

  const calls = planFollowUps(events, [], hits);

  assert.deepEqual(calls.map(call => call.callId), ['notes-read-1', 'notes-read-2', 'notes-read-3', 'notes-read-4', 'notes-read-5']);
  assert.deepEqual(calls.map(call => call.pinnedInput.fileId), ['doc-7', 'doc-6', 'doc-5', 'doc-4', 'doc-3']);
});

test('toItems_ReadResult_StoresSummaryAndNextStepsWithoutBody', () => {
  const fileContent = '# Full notes\n\n### Summary\n\nSample summary line.\n\n### Next steps\n\n  - \\[Sample\\] Sample step\n\n# Transcript\n\nSAMPLE-BODY-MARKER';

  const result = meetingHistoryAdapter.toItems(buildDocumentResult(fileContent, 'https://docs.google.com/document/d/doc-a/edit'), timeZone, { call: sampleReadCall });

  assert.equal(result.items.length, 1);
  const item = result.items[0];
  assert.equal(item.externalId, 'doc-a');
  assert.equal(item.threadId, 'event-1');
  assert.equal(item.time, '2026-12-10T08:00:00.000Z');
  assert.equal(item.kind, 'notes');
  assert.equal(item.text, undefined);
  assert.equal(item.url, 'https://docs.google.com/document/d/doc-a/edit');
  assert.deepEqual(item.details, { modifiedTime: '2026-12-10T11:30:00.000Z', summary: 'Sample summary line.', nextSteps: ['[Sample] Sample step'], linkKind: 'attachment' });
  assert.equal(JSON.stringify(item).includes('SAMPLE-BODY-MARKER'), false);
});

test('toItems_ReadResultForOtherDoc_StoresFailureRowWithoutNotes', () => {
  const fileContent = '# Full notes\n\n### Summary\n\nSample summary line.';

  const result = meetingHistoryAdapter.toItems(buildDocumentResult(fileContent, 'https://docs.google.com/document/d/doc-other/edit'), timeZone, { call: sampleReadCall });

  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].externalId, 'doc-a');
  assert.deepEqual(result.items[0].details, { modifiedTime: '2026-12-10T11:30:00.000Z', summary: null, nextSteps: [], linkKind: 'attachment' });
});

test('planFollowUpCalls_Now_ListsEventsFromLocalMidnightFourteenDaysBack', () => {
  const searchCall = meetingHistoryAdapter.planCalls(undefined, now, timeZone)[1];
  const calendarSinceValues: (string | undefined)[] = [];
  const listItems: HubStore['listItems'] = query => {
    if (query.source === 'calendar') {
      calendarSinceValues.push(query.since);
    }

    return [];
  };

  (meetingHistoryAdapter.planFollowUpCalls as NonNullable<typeof meetingHistoryAdapter.planFollowUpCalls>)({ results: [{ call: searchCall, rawResult: JSON.stringify({ files: [] }) }], now, timeZone, listItems });

  assert.deepEqual(calendarSinceValues, ['2026-11-29T22:00:00.000Z']);
});

test('planFollowUpCalls_EventAndStoredNotesWithoutDetails_PlansReadOfDetailedEventOnly', () => {
  const eventWithoutDetails = { ...buildEvent('event-1', 'Sample Review', '2026-12-10T08:00:00.000Z', []), details: null };
  const calls = planFollowUps(
    [eventWithoutDetails, buildEvent('event-2', 'Sample Planning', '2026-12-11T08:00:00.000Z', ['doc-b'])],
    [{ ...buildStoredNotes('doc-b', '2026-12-11T11:30:00.000Z', null), details: null }],
    [
      buildHit('doc-a', 'Sample Review - 2026/12/10 10:00 SAST - Notes by Gemini', '2026-12-10T11:30:00.000Z'),
      buildHit('doc-b', 'Other Title - 2026/12/11 10:00 SAST - Notes by Gemini', '2026-12-11T11:30:00.000Z'),
    ],
  );

  assert.deepEqual(calls.map(call => call.pinnedInput.fileId), ['doc-b']);
});

test('toFollowUpFailureItem_ReadCallWithFailure_ReturnsNotesRowWithoutSummary', () => {
  const item = (meetingHistoryAdapter.toFollowUpFailureItem as NonNullable<typeof meetingHistoryAdapter.toFollowUpFailureItem>)(sampleReadCall, 'timed_out');

  assert.equal(item.externalId, 'doc-a');
  assert.equal(item.threadId, 'event-1');
  assert.equal(item.kind, 'notes');
  assert.deepEqual(item.details, { modifiedTime: '2026-12-10T11:30:00.000Z', summary: null, nextSteps: [], linkKind: 'attachment' });
});
