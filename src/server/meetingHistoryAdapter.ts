import { addDaysToDateText, buildWindowCall, mapCalendarEvents, toLocalDateText, toLocalMidnightIso } from './calendarEvents.ts';
import type { ConnectorPlanCall } from './connectorHook.ts';
import * as diagnostics from './diagnostics.ts';
import { isNotesMatch } from './notesMatch.ts';
import { parseGeminiNotes } from './notesParse.ts';
import { createConnectorAdapter } from './sourceAdapter.ts';
import type { HubItem } from './sourceAdapter.ts';

const notesSource = 'notes';
const calendarSource = 'calendar';
const pastCalendarCallId = 'calendar-past';
const notesSearchCallId = 'notes-search';
const searchToolName = 'mcp__claude_ai_Google_Drive__search_files';
const readToolName = 'mcp__claude_ai_Google_Drive__read_file_content';
const geminiNotesSuffix = 'Notes by Gemini';
const shortcutMimeType = 'application/vnd.google-apps.shortcut';
const pastDays = 14;
const searchPageSize = 100;
const maximumReadsPerPass = 5;
const eventListLimit = 1000;
const millisecondsPerDay = 24 * 60 * 60 * 1000;
const persistedOutputMarker = '<persisted-output>';
const attachmentLink = 'attachment';
const titleLink = 'title';
const badShapeFailure = 'bad_shape';
const notJsonFailure = 'not_json';

interface NotesHit {
  title: string;
  modifiedTime: string;
}

interface LinkedDoc {
  docId: string;
  modifiedTime: string;
  eventId: string;
  eventStart: string;
  linkKind: typeof attachmentLink | typeof titleLink;
}

function buildFailureItem(call: ConnectorPlanCall, failure: string, errorName: string): HubItem {
  const context = call.context as Record<string, string>;
  diagnostics.warn('hub_notes_read_failed', { docId: context.docId, failure, errorName, action: 'a notes row without summary is stored for this doc version, so it is not read again until its modified time changes' });
  return {
    externalId: context.docId,
    threadId: context.eventId,
    title: 'Meeting notes',
    time: context.eventStart,
    url: `https://docs.google.com/document/d/${encodeURIComponent(context.docId)}/edit`,
    kind: notesSource,
    details: { modifiedTime: context.modifiedTime, summary: null, nextSteps: [], linkKind: context.linkKind },
  };
}

export const meetingHistoryAdapter = createConnectorAdapter({
  source: notesSource,
  minimumIntervalMinutes: 60,

  planCalls(_since, now, timeZone) {
    const searchFrom = new Date(now.getTime() - pastDays * millisecondsPerDay).toISOString().replace(/\.\d{3}Z$/, 'Z');
    return [
      buildWindowCall(pastCalendarCallId, notesSource, now, timeZone, -pastDays, 0),
      {
        callId: notesSearchCallId,
        source: notesSource,
        tool: searchToolName,
        pinnedInput: { query: `title contains '${geminiNotesSuffix}' and modifiedTime > '${searchFrom}'`, pageSize: searchPageSize, orderBy: 'modifiedTime desc', excludeContentSnippets: true },
      },
    ];
  },

  planFollowUpCalls({ results, now, timeZone, listItems }) {
    const searchResult = results.find(result => result.call.callId === notesSearchCallId);
    if (searchResult === undefined) {
      return [];
    }

    const hits = new Map<string, NotesHit>();
    const shortcutHits = new Map<string, NotesHit>();
    const searchFiles: Record<string, any>[] = JSON.parse(searchResult.rawResult).files;
    for (const file of searchFiles) {
      const hit = { title: file.title as string, modifiedTime: file.modifiedTime as string };
      if (file.mimeType === shortcutMimeType) {
        shortcutHits.set(file.shortcutDetails.targetFileId, hit);
      } else {
        hits.set(file.id, hit);
      }
    }

    for (const [docId, hit] of shortcutHits) {
      if (!hits.has(docId)) {
        hits.set(docId, hit);
      }
    }

    const nowText = now.toISOString();
    const since = toLocalMidnightIso(addDaysToDateText(toLocalDateText(now, timeZone), -pastDays), timeZone);
    const pastEvents = listItems({ source: calendarSource, since, until: nowText, limit: eventListLimit }).filter(event => event.details !== null && (event.endAt ?? event.time) < nowText);
    const storedModifiedTimes = new Map(
      listItems({ source: notesSource, limit: eventListLimit })
        .filter(notesRow => notesRow.details !== null)
        .map(notesRow => [notesRow.externalId, (notesRow.details as Record<string, string>).modifiedTime]),
    );
    const attachedDocIds = new Set(pastEvents.flatMap(event => (event.details as Record<string, string[]>).notesDocIds));

    const linkedDocs: LinkedDoc[] = [];
    const linkedDocIds = new Set<string>();
    for (const event of pastEvents) {
      const notesDocIds = (event.details as Record<string, string[]>).notesDocIds;
      const candidates: LinkedDoc[] =
        notesDocIds.length > 0
          ? notesDocIds.map(docId => ({ docId, modifiedTime: hits.get(docId)?.modifiedTime ?? '', eventId: event.externalId, eventStart: event.time, linkKind: attachmentLink }))
          : [...hits]
              .filter(([docId, hit]) => !attachedDocIds.has(docId) && isNotesMatch(hit.title, event.title, event.time, timeZone))
              .map(([docId, hit]) => ({ docId, modifiedTime: hit.modifiedTime, eventId: event.externalId, eventStart: event.time, linkKind: titleLink }));
      const latestCandidate = candidates.reduce<LinkedDoc | undefined>((latest, candidate) => (latest === undefined || candidate.modifiedTime > latest.modifiedTime ? candidate : latest), undefined);
      if (latestCandidate !== undefined && !linkedDocIds.has(latestCandidate.docId)) {
        linkedDocIds.add(latestCandidate.docId);
        linkedDocs.push(latestCandidate);
      }
    }

    const changedDocs = linkedDocs.filter(linkedDoc => storedModifiedTimes.get(linkedDoc.docId) !== linkedDoc.modifiedTime).sort((leftDoc, rightDoc) => rightDoc.modifiedTime.localeCompare(leftDoc.modifiedTime));
    const readDocs = changedDocs.slice(0, maximumReadsPerPass);
    diagnostics.log('hub_notes_planned', {
      eventCount: pastEvents.length,
      attachmentLinkCount: linkedDocs.filter(linkedDoc => linkedDoc.linkKind === attachmentLink).length,
      titleLinkCount: linkedDocs.filter(linkedDoc => linkedDoc.linkKind === titleLink).length,
      unchangedCount: linkedDocs.length - changedDocs.length,
      readCount: readDocs.length,
      deferredCount: changedDocs.length - readDocs.length,
    });
    return readDocs.map((linkedDoc, position) => ({
      callId: `notes-read-${position + 1}`,
      source: notesSource,
      tool: readToolName,
      pinnedInput: { fileId: linkedDoc.docId },
      context: { docId: linkedDoc.docId, modifiedTime: linkedDoc.modifiedTime, eventId: linkedDoc.eventId, eventStart: linkedDoc.eventStart, linkKind: linkedDoc.linkKind },
    }));
  },

  toFollowUpFailureItem(call, failure) {
    return buildFailureItem(call, failure, 'Error');
  },

  toItems(rawResult, timeZone, context) {
    const call = context?.call as ConnectorPlanCall;
    if (call.callId === pastCalendarCallId) {
      const pinnedInput = call.pinnedInput as Record<string, string>;
      const result = mapCalendarEvents(rawResult, timeZone, { onUntitled: 'skip' });
      return {
        items: result.items.map(item => ({ ...item, source: calendarSource })),
        hasNextPage: result.hasNextPage,
        replaceWindow: { source: calendarSource, fromTime: toLocalMidnightIso(pinnedInput.startTime.slice(0, 10), timeZone), untilTime: toLocalMidnightIso(pinnedInput.endTime.slice(0, 10), timeZone) },
      };
    }

    if (call.callId === notesSearchCallId) {
      const files = JSON.parse(rawResult).files;
      if (!Array.isArray(files)) {
        throw new Error(badShapeFailure);
      }

      if (files.length >= searchPageSize) {
        diagnostics.log('hub_notes_page_full', { hitCount: files.length, meaning: 'hits beyond this page are not considered until older hits leave the 14 day window' });
      }

      return { items: [], hasNextPage: false };
    }

    const readContext = call.context as Record<string, string>;
    let document: Record<string, any>;
    try {
      document = JSON.parse(rawResult);
    } catch (error) {
      return { items: [buildFailureItem(call, notJsonFailure, (error as Error).name)], hasNextPage: false };
    }

    const isShapeValid = typeof document.fileContent === 'string' && typeof document.title === 'string' && typeof document.viewUrl === 'string';
    if (!isShapeValid) {
      return { items: [buildFailureItem(call, badShapeFailure, 'Error')], hasNextPage: false };
    }

    if (document.fileContent.startsWith(persistedOutputMarker)) {
      return { items: [buildFailureItem(call, 'persisted_output', 'Error')], hasNextPage: false };
    }

    if (!document.viewUrl.includes(readContext.docId)) {
      return { items: [buildFailureItem(call, 'other_doc', 'Error')], hasNextPage: false };
    }

    if (readContext.linkKind === attachmentLink && !document.title.endsWith(geminiNotesSuffix)) {
      return { items: [buildFailureItem(call, 'title_mismatch', 'Error')], hasNextPage: false };
    }

    const parsedNotes = parseGeminiNotes(document.fileContent);
    return {
      items: [
        {
          externalId: readContext.docId,
          threadId: readContext.eventId,
          title: document.title,
          time: readContext.eventStart,
          url: document.viewUrl.startsWith('https://') ? document.viewUrl : undefined,
          kind: notesSource,
          details: { modifiedTime: readContext.modifiedTime, summary: parsedNotes.summary, nextSteps: parsedNotes.nextSteps, linkKind: readContext.linkKind },
        },
      ],
      hasNextPage: false,
    };
  },
});
