interface ThreadDetail {
  time?: string;
  snippet?: string;
}

const snippetLimit = 500;
const epochMillisecondsPattern = /^\d{10,}$/;

function parseMessageTime(value: unknown): number | undefined {
  let milliseconds: number;
  if (typeof value === 'number') {
    milliseconds = value;
  } else if (typeof value === 'string' && epochMillisecondsPattern.test(value.trim())) {
    milliseconds = Number(value.trim());
  } else if (typeof value === 'string') {
    milliseconds = Date.parse(value);
  } else {
    return undefined;
  }

  return Number.isNaN(new Date(milliseconds).getTime()) ? undefined : milliseconds;
}

// The newest parseable message date of a thread as ISO text, or undefined when no message carries a date.
export function readNewestMessageTime(messages: Record<string, unknown>[]): string | undefined {
  let newestMilliseconds: number | undefined;
  for (const message of messages) {
    const messageMilliseconds = parseMessageTime(message.date);
    if (messageMilliseconds !== undefined && (newestMilliseconds === undefined || messageMilliseconds > newestMilliseconds)) {
      newestMilliseconds = messageMilliseconds;
    }
  }

  return newestMilliseconds === undefined ? undefined : new Date(newestMilliseconds).toISOString();
}

export function parseThreadDetail(rawResult: string): ThreadDetail | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawResult);
  } catch {
    return undefined;
  }

  if (typeof parsed !== 'object' || parsed === null) {
    return undefined;
  }

  const envelope = parsed as Record<string, any>;
  const messages: unknown = Array.isArray(envelope.messages) ? envelope.messages : envelope.thread?.messages;
  if (!Array.isArray(messages)) {
    return undefined;
  }

  const messageRecords = messages.filter((message): message is Record<string, any> => typeof message === 'object' && message !== null);
  if (messageRecords.length === 0) {
    return undefined;
  }

  let chosenMessage = messageRecords[messageRecords.length - 1];
  let chosenMilliseconds: number | undefined;
  for (const message of messageRecords) {
    const messageMilliseconds = parseMessageTime(message.date);
    if (messageMilliseconds !== undefined && (chosenMilliseconds === undefined || messageMilliseconds >= chosenMilliseconds)) {
      chosenMessage = message;
      chosenMilliseconds = messageMilliseconds;
    }
  }

  const detail: ThreadDetail = {};
  if (chosenMilliseconds !== undefined) {
    detail.time = new Date(chosenMilliseconds).toISOString();
  }

  const snippet = typeof chosenMessage.snippet === 'string' ? chosenMessage.snippet.trim().slice(0, snippetLimit) : '';
  if (snippet !== '') {
    detail.snippet = snippet;
  }

  return detail;
}
