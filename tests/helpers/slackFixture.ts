export const sampleUserId = 'U0SAMPLE01';
export const sampleOtherUserId = 'U0SAMPLE02';
export const sampleChannelId = 'C0SAMPLE01';
export const sampleChannelLabel = '#sample-channel-one';

export interface SlackFixtureBlock {
  channelLabel: string;
  channelId: string;
  participants: { name: string; id: string }[];
  senderName: string;
  senderId: string;
  isBot: boolean;
  messageTs: string;
  threadTs?: string;
  textLines: string[];
  contextLines: string[];
}

export function buildSlackBlock(overrides: Partial<SlackFixtureBlock> = {}): SlackFixtureBlock {
  return {
    channelLabel: sampleChannelLabel,
    channelId: sampleChannelId,
    participants: [],
    senderName: 'Sample Person',
    senderId: sampleOtherUserId,
    isBot: false,
    messageTs: '1797231600.000100',
    textLines: ['Sample message'],
    contextLines: [],
    ...overrides,
  };
}

function buildBlockLines(block: SlackFixtureBlock, position: number, total: number): string[] {
  const permalinkQuery = block.threadTs === undefined ? '' : `?thread_ts=${block.threadTs}&cid=${block.channelId}`;
  const lines = [`### Result ${position} of ${total}`, `Channel: ${block.channelLabel} (ID: ${block.channelId})`];
  if (block.participants.length > 0) {
    lines.push(`Participants: ${block.participants.map(participant => `${participant.name} (ID: ${participant.id})`).join(', ')}`);
  }

  lines.push(
    `From: ${block.senderName} sample.person@example.com (ID: ${block.senderId}) ${block.isBot ? ' [BOT]' : ''}`,
    'Time: 2026-12-14 09:00:00 SAST',
    `Message_ts: ${block.messageTs}`,
    `Permalink: [link](https://sample.slack.com/archives/${block.channelId}/p${block.messageTs.replace('.', '')}${permalinkQuery})`,
    'Text: ',
    ...block.textLines.map(textLine => (textLine === '' ? '>' : `> ${textLine}`)),
  );
  if (block.contextLines.length > 0) {
    lines.push('Context before: ', ...block.contextLines);
  }

  lines.push('', '---');
  return lines;
}

export function buildSlackMarkdown(blocks: SlackFixtureBlock[]): string {
  const lines = ['# Search Results for: sample', '', `## Messages (${blocks.length} results)`];
  blocks.forEach((block, index) => lines.push(...buildBlockLines(block, index + 1, blocks.length)));
  return lines.join('\n');
}

export function buildSlackRawResult(blocks: SlackFixtureBlock[]): string {
  return JSON.stringify({ results: buildSlackMarkdown(blocks), pagination_info: 'No more results.' });
}
