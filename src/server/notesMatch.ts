const notesTitlePattern = new RegExp('^(.*) - (\\d{4})/(\\d{2})/(\\d{2}) (\\d{2}):(\\d{2}) ([A-Z]{2,5}) - Notes by Gemini$');
const matchToleranceMilliseconds = 30 * 60 * 1000;
const millisecondsPerMinute = 60 * 1000;
const offsetMinutesByZoneName: Record<string, number> = {
  SAST: 120,
  CAT: 120,
  EET: 120,
  UTC: 0,
  GMT: 0,
  BST: 60,
  CET: 60,
  CEST: 120,
  EST: -300,
  EDT: -240,
  CST: -360,
  CDT: -300,
  MST: -420,
  MDT: -360,
  PST: -480,
  PDT: -420,
  IST: 330,
};

function normalizeTitle(title: string): string {
  return title.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

export function isNotesMatch(notesTitle: string, eventTitle: string, eventStart: string, timeZone: string): boolean {
  const titleParts = notesTitlePattern.exec(notesTitle);
  if (titleParts === null || normalizeTitle(titleParts[1]) !== normalizeTitle(eventTitle)) {
    return false;
  }

  const [, , year, month, day, hour, minute, zoneName] = titleParts;
  const offsetMinutes = offsetMinutesByZoneName[zoneName];
  const eventStartTime = new Date(eventStart);
  if (offsetMinutes === undefined) {
    const eventDateText = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(eventStartTime);
    return eventDateText === `${year}-${month}-${day}`;
  }

  const titleInstant = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute)) - offsetMinutes * millisecondsPerMinute;
  return Math.abs(titleInstant - eventStartTime.getTime()) <= matchToleranceMilliseconds;
}
