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

export interface SlackMessageRead {
  text: string;
  senderName: string;
}

const readTsPrefix = 'Message TS:';
const channelMessageFromPattern = /^=== Message from (.*?)\s*\(([A-Z0-9]+)\) at .*===\s*$/;
const threadMessageFromPattern = /^From: (.*?)\s*\(([A-Z0-9]+)\)\s*$/;
const readMetadataLinePattern = /^(Thread: \d+ repl|Reactions: )/;
const senderLookBackLines = 3;

// Reads one message from a slack_read_channel or slack_read_thread result in the detailed format. Both
// formats give a "Message TS: <ts>" line, then the text as "> " quoted lines; the sender is on a
// "=== Message from ... ===" (channel) or "From: ..." (thread) line just above. The detailed format adds
// "Thread: n replies" and "Reactions: ..." lines at the end of the quote, which are not message text.
export function parseSlackMessage(messages: string, messageTs: string): SlackMessageRead | undefined {
  const lines = messages.split(/\r?\n/);
  const tsIndex = lines.findIndex(line => line.startsWith(readTsPrefix) && line.slice(readTsPrefix.length).trim() === messageTs);
  if (tsIndex === -1) {
    return undefined;
  }

  let senderName = '';
  for (let lineIndex = tsIndex - 1; lineIndex >= Math.max(0, tsIndex - senderLookBackLines); lineIndex--) {
    const fromMatch = channelMessageFromPattern.exec(lines[lineIndex]) ?? threadMessageFromPattern.exec(lines[lineIndex]);
    if (fromMatch !== null) {
      senderName = fromMatch[1].replace(trailingEmailPattern, '').trim();
      break;
    }
  }

  const textLines: string[] = [];
  for (const textLine of lines.slice(tsIndex + 1)) {
    if (!textLine.startsWith('>')) {
      break;
    }

    textLines.push(textLine.replace(/^> ?/, ''));
  }

  while (textLines.length > 0 && readMetadataLinePattern.test(textLines[textLines.length - 1])) {
    textLines.pop();
  }

  return { text: textLines.join('\n').trim(), senderName };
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
