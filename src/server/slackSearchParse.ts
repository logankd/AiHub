export interface SlackHit {
  channelId: string;
  channelLabel: string;
  participantIds: string[];
  participantNames: string[];
  senderName: string;
  senderId: string;
  isBot: boolean;
  messageTs: string;
  threadTs?: string;
  permalink: string;
  text: string;
}

export const badShapeFailure = 'bad_shape';
const textPrefix = 'Text:';
const participantsPrefix = 'Participants: ';
const messageTsPrefix = 'Message_ts:';
const resultHeaderPattern = /^### Result \d+ of \d+$/;
const messagesHeaderPattern = /^## Messages \((\d+) results?\)$/;
const channelPattern = /^Channel: (.+) \(ID: ([A-Z0-9]+)\)\s*$/;
const participantPattern = /(?:^|, )(.+?) \(ID: ([A-Z0-9]+)\)/g;
const fromPattern = /^From: (.*?)\s*\(ID: ([A-Z0-9]+)\)\s*(\[BOT\])?\s*$/;
const trailingEmailPattern = /\s*<?[^\s<>]+@[^\s<>]+>?$/;
const messageTsPattern = /^\d+\.\d+$/;
const permalinkPattern = /^Permalink: \[[^\]]*\]\((https:\/\/[a-z0-9-]+\.slack\.com\/archives\/[^)\s]+)\)\s*$/;
const quotedLinePattern = /^>( |$)/;

function readThreadTs(permalink: string): string | undefined {
  const threadTs = new URL(permalink).searchParams.get('thread_ts');
  return threadTs !== null && messageTsPattern.test(threadTs) ? threadTs : undefined;
}

function parseBlock(blockLines: string[]): SlackHit {
  const textLineIndex = blockLines.findIndex(blockLine => blockLine.startsWith(textPrefix));
  const labelLines = textLineIndex === -1 ? blockLines : blockLines.slice(0, textLineIndex);

  let channelLabel: string | undefined;
  let channelId: string | undefined;
  let participantIds: string[] = [];
  let participantNames: string[] = [];
  let senderName = '';
  let senderId: string | undefined;
  let isBot = false;
  let messageTs: string | undefined;
  let permalink: string | undefined;
  for (const labelLine of labelLines) {
    const channelMatch = channelPattern.exec(labelLine);
    const fromMatch = fromPattern.exec(labelLine);
    const permalinkMatch = permalinkPattern.exec(labelLine);
    if (channelMatch !== null) {
      channelLabel = channelMatch[1];
      channelId = channelMatch[2];
    } else if (labelLine.startsWith(participantsPrefix)) {
      const participants = [...labelLine.slice(participantsPrefix.length).matchAll(participantPattern)];
      participantNames = participants.map(participant => participant[1]);
      participantIds = participants.map(participant => participant[2]);
    } else if (fromMatch !== null) {
      senderName = fromMatch[1].replace(trailingEmailPattern, '').trim();
      senderId = fromMatch[2];
      isBot = fromMatch[3] !== undefined;
    } else if (labelLine.startsWith(messageTsPrefix)) {
      messageTs = labelLine.slice(messageTsPrefix.length).trim();
    } else if (permalinkMatch !== null) {
      permalink = permalinkMatch[1];
    }
  }

  if (channelId === undefined || channelLabel === undefined || senderId === undefined || messageTs === undefined || !messageTsPattern.test(messageTs) || permalink === undefined) {
    throw new Error(badShapeFailure);
  }

  const textLines: string[] = [];
  if (textLineIndex !== -1) {
    textLines.push(blockLines[textLineIndex].slice(textPrefix.length).trim());
    for (const textBlockLine of blockLines.slice(textLineIndex + 1)) {
      if (textBlockLine === '---' || textBlockLine.startsWith('Context before:') || textBlockLine.startsWith('Context after:')) {
        break;
      }

      if (quotedLinePattern.test(textBlockLine)) {
        textLines.push(textBlockLine.replace(/^> ?/, ''));
      }
    }
  }

  return {
    channelId,
    channelLabel,
    participantIds,
    participantNames,
    senderName,
    senderId,
    isBot,
    messageTs,
    threadTs: readThreadTs(permalink),
    permalink,
    text: textLines.join('\n').trim(),
  };
}

export function parseSlackSearchResults(markdown: string): SlackHit[] {
  const lines = markdown.split(/\r?\n/);
  const blocks: string[][] = [];
  let announcedCount = 0;
  for (const line of lines) {
    const messagesMatch = messagesHeaderPattern.exec(line);
    if (messagesMatch !== null) {
      announcedCount = Number(messagesMatch[1]);
    } else if (resultHeaderPattern.test(line)) {
      blocks.push([]);
    } else if (blocks.length > 0) {
      blocks[blocks.length - 1].push(line);
    }
  }

  if (announcedCount > 0 && blocks.length === 0) {
    throw new Error(badShapeFailure);
  }

  return blocks.map(parseBlock);
}
