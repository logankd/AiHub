const maxOpenNotes = 300;

export function parseOpenNotes(raw: string | null): Set<string> {
  if (raw === null) {
    return new Set();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    console.debug(`AiHub meetings: stored open notes are not valid JSON (${(error as Error).message}); every notes block starts closed`);
    return new Set();
  }

  if (!Array.isArray(parsed)) {
    console.debug('AiHub meetings: stored open notes are not an array; every notes block starts closed');
    return new Set();
  }

  return new Set(parsed.filter((entry): entry is string => typeof entry === 'string'));
}

export function withNoteOpen(open: Set<string>, eventId: string, isOpen: boolean): Set<string> {
  const next = new Set(open);
  next.delete(eventId);
  if (isOpen) {
    next.add(eventId);
  }

  return new Set([...next].slice(-maxOpenNotes));
}

export function serialiseOpenNotes(open: Set<string>): string {
  return JSON.stringify([...open]);
}
