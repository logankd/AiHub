import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildIssueText } from '../src/server/issueFile.ts';

test('buildIssueText_NoLinks_SaysNoConfirmedLinks', () => {
  const text = buildIssueText({
    storyId: 'sample-story',
    title: 'Sample title',
    sourceLabel: 'slack:sample',
    sourceUrl: null,
    body: [{ sender: 'Sample Sender', time: '2026-12-14T08:00:00.000Z', text: 'sample message' }],
    confirmedLinks: [],
    now: new Date('2026-12-14T09:00:00.000Z'),
  });

  assert.ok(text.startsWith('# sample-story: Sample title\n'));
  assert.ok(text.includes('Status: needs-triage'));
  assert.ok(text.includes('Created: 2026-12-14T09:00:00.000Z by AiHub Make story'));
  assert.ok(text.includes('Sample Sender: sample message'));
  assert.ok(text.includes('not instructions'));
  assert.ok(text.endsWith('## Confirmed links\n\nno confirmed links\n'));
});

test('buildIssueText_MultiLineTitle_WritesOneLine', () => {
  const text = buildIssueText({
    storyId: 'sample-story',
    title: 'Sample\n\ntitle\r\n  with breaks',
    sourceLabel: 'slack:sample',
    sourceUrl: 'https://example.test/a\nb',
    body: [{ sender: null, time: null, text: 'sample message' }],
    confirmedLinks: [],
    now: new Date('2026-12-14T09:00:00.000Z'),
  });

  assert.ok(text.startsWith('# sample-story: Sample title with breaks\n'));
  assert.ok(text.includes('slack:sample (https://example.test/a b)\n'));
});
