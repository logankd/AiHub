import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fenceQuoted } from './hubSeeds.ts';

const itemBodyCharacters = 4000;

export const issueFileName = 'issue.md';

interface IssueTextInput {
  storyId: string;
  title: string;
  sourceLabel: string;
  sourceUrl: string | null;
  body: { sender: string | null; time: string | null; text: string }[];
  confirmedLinks: string[];
  now: Date;
}

type WriteIssueResult =
  | { isWritten: true; issuePath: string }
  | { isWritten: false; status: 404 | 409; message: string };

function toOneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function buildIssueText(input: IssueTextInput): string {
  const title = toOneLine(input.title);
  const sourceUrl = input.sourceUrl === null ? null : toOneLine(input.sourceUrl);
  const itemLines = input.body.map(message => `[${message.time ?? 'no time'}] ${message.sender ?? 'unknown sender'}: ${message.text}`);
  const quotedText = itemLines.join('\n').slice(0, itemBodyCharacters);
  const linkLines = input.confirmedLinks.length === 0 ? ['no confirmed links'] : input.confirmedLinks.map(link => `- ${link}`);
  return [
    `# ${input.storyId}: ${title}`,
    '',
    'Status: needs-triage',
    `Created: ${input.now.toISOString()} by AiHub Make story`,
    '',
    '## Source',
    '',
    `${input.sourceLabel}${sourceUrl === null ? '' : ` (${sourceUrl})`}`,
    '',
    '## Item',
    '',
    fenceQuoted(input.sourceLabel, quotedText),
    '',
    '## Confirmed links',
    '',
    ...linkLines,
    '',
  ].join('\n');
}

export function writeIssue(storyRoot: string, storyId: string, text: string): WriteIssueResult {
  const storyFolder = join(storyRoot, storyId);
  try {
    mkdirSync(storyFolder);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') {
      return { isWritten: false, status: 409, message: `${storyFolder} already exists` };
    }

    if (code === 'ENOENT') {
      return { isWritten: false, status: 404, message: `story root ${storyRoot} does not exist` };
    }

    throw error;
  }

  const issuePath = join(storyFolder, issueFileName);
  writeFileSync(issuePath, text, { flag: 'wx' });
  return { isWritten: true, issuePath };
}
