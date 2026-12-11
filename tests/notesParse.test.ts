import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseGeminiNotes } from '../src/server/notesParse.ts';

test('parseGeminiNotes_FullNotesWithSummaryAndNextSteps_ReturnsBoth', () => {
  const markdown = [
    '# Quick notes',
    '',
    '## Next steps',
    '',
    '  - \\[Quick\\] Ignored quick step',
    '',
    '# **Full notes**',
    '',
    '## Sample topic',
    '',
    '### Summary',
    '',
    'First summary line.',
    '',
    'Second summary line.',
    '',
    '### Next steps',
    '',
    '  - \\[Sample\\] First step',
    '  - \\[Sample\\] Second step',
    '',
    '### Details',
    '',
    'Detail text.',
    '',
    '# Transcript',
    '',
    '### Summary',
    '',
    'Ignored transcript summary.',
  ].join('\n');

  const notes = parseGeminiNotes(markdown);

  assert.equal(notes.summary, 'First summary line.\n\nSecond summary line.');
  assert.deepEqual(notes.nextSteps, ['[Sample] First step', '[Sample] Second step']);
});

test('parseGeminiNotes_NoHeadings_ReturnsNullAndEmpty', () => {
  const notes = parseGeminiNotes('Plain text with no headings at all.');

  assert.equal(notes.summary, null);
  assert.deepEqual(notes.nextSteps, []);
});

test('parseGeminiNotes_TabbedExportWithGarbledEmojiAndBoldHeadings_ReturnsSummaryAndAllNextSteps', () => {
  const markdown = [
    '# **✍️ Quick notes**  ',
    '',
    '## **Sample topic**',
    '',
    '  - Ignored quick line',
    '',
    '# **ð\u009F\u0093\u009D Full notes***  ',
    '',
    '## **Sample meeting**',
    '',
    '### **Summary**',
    '',
    'Opening summary sentence.  ',
    '  ',
    '**Sample lead-in**  ',
    'Closing summary sentence.  ',
    '',
    '### **Decisions**',
    '',
    '## **Aligned**',
    '',
    '  - **Sample decision** Ignored decision line.',
    '',
    '### **Next steps**',
    '',
    '## [**Sample Person**](mailto:person@example.test)',
    '',
    '  - **Sample owner** First step.',
    '',
    '## **The group**',
    '',
    '  - **Sample group** Second step.',
    '',
    '## **Unassigned**',
    '',
    '  - **Sample task** Third step.',
    '',
    '### **Details**',
    '',
    '**Sample detail** Ignored detail line.',
    '',
    '# **ð\u009F\u0093\u009D Transcript***  ',
    '',
    '### **Summary**',
    '',
    'Ignored transcript summary.',
  ].join('\n');

  const notes = parseGeminiNotes(markdown);

  assert.equal(notes.summary, 'Opening summary sentence.\n\nSample lead-in\nClosing summary sentence.');
  assert.deepEqual(notes.nextSteps, ['Sample owner First step.', 'Sample group Second step.', 'Sample task Third step.']);
});
