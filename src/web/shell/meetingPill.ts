import { setAppBarPill } from './appBar.ts';

interface PillMeeting {
  title: string;
  start: string;
  joinUrl: string | null;
  isInProgress: boolean;
}

interface NextMeetingPayload {
  isHubEnabled?: boolean;
  timeZone?: string;
  meeting?: PillMeeting | null;
}

const pollIntervalMilliseconds = 60000;
const textIntervalMilliseconds = 15000;
const horizonMilliseconds = 12 * 60 * 60 * 1000;
const longWaitMinutes = 60;
const millisecondsPerMinute = 60000;
let meeting: PillMeeting | null = null;
let workTimeZone: string | undefined;
let pollTimer: number | undefined;
let textTimer: number | undefined;
let lastLoggedKey = '';
let lastHiddenReason = '';

function logHidden(reason: string): void {
  if (reason === lastHiddenReason) {
    return;
  }

  lastHiddenReason = reason;
  lastLoggedKey = '';
  console.info('AiHub meeting pill: hidden', { reason });
}

function formatStartTime(startMilliseconds: number): string {
  try {
    return new Intl.DateTimeFormat('en-GB', { timeZone: workTimeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(startMilliseconds);
  } catch (error) {
    console.warn('AiHub meeting pill: time zone not usable, using the browser zone', { timeZone: workTimeZone, error: String(error) });
    return new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(startMilliseconds);
  }
}

function describeTiming(current: PillMeeting, nowMilliseconds: number): string | undefined {
  const startMilliseconds = new Date(current.start).getTime();
  if (Number.isNaN(startMilliseconds)) {
    return undefined;
  }

  if (current.isInProgress && startMilliseconds <= nowMilliseconds) {
    return `${current.title} now`;
  }

  const untilStart = startMilliseconds - nowMilliseconds;
  if (untilStart <= 0) {
    return `${current.title} now`;
  }

  if (untilStart > horizonMilliseconds) {
    return undefined;
  }

  const minutes = Math.max(1, Math.ceil(untilStart / millisecondsPerMinute));
  if (minutes > longWaitMinutes) {
    const startTime = formatStartTime(startMilliseconds);
    return `${current.title} at ${startTime}`;
  }

  return `${current.title} in ${minutes} min`;
}

function buildPill(text: string, joinUrl: string | undefined): HTMLElement {
  const pill = document.createElement('div');
  pill.className = 'meeting-pill';
  const label = document.createElement('a');
  label.className = 'meeting-pill-label';
  label.href = '#/meetings';
  label.textContent = text;
  pill.append(label);
  if (joinUrl !== undefined) {
    const join = document.createElement('a');
    join.className = 'meeting-pill-join';
    join.href = joinUrl;
    join.target = '_blank';
    join.rel = 'noopener noreferrer';
    join.textContent = 'Join';
    pill.append(join);
  }

  return pill;
}

function renderPill(): void {
  if (meeting === null) {
    setAppBarPill(undefined);
    return;
  }

  const text = describeTiming(meeting, Date.now());
  if (text === undefined) {
    setAppBarPill(undefined);
    logHidden('outside-window');
    return;
  }

  const joinUrl = meeting.joinUrl ?? undefined;
  setAppBarPill(buildPill(text, joinUrl));
  lastHiddenReason = '';
  const key = `${meeting.title}|${meeting.start}|${meeting.isInProgress}|${joinUrl !== undefined}`;
  if (key !== lastLoggedKey) {
    lastLoggedKey = key;
    console.info('AiHub meeting pill: updated', {
      title: meeting.title,
      start: meeting.start,
      isInProgress: meeting.isInProgress,
      hasJoinUrl: joinUrl !== undefined
    });
  }
}

async function readNextMeeting(): Promise<{ payload: NextMeetingPayload | undefined; status: number }> {
  try {
    const response = await fetch('/api/today/next-meeting');
    const isJson = (response.headers.get('content-type') ?? '').includes('application/json');
    if (!response.ok || !isJson) {
      return { payload: undefined, status: response.ok ? 0 : response.status };
    }

    return { payload: await response.json() as NextMeetingPayload, status: response.status };
  } catch (error) {
    console.warn('AiHub meeting pill: could not read the next meeting', { error: String(error) });
    return { payload: undefined, status: 0 };
  }
}

async function pollMeeting(): Promise<void> {
  const { payload, status } = await readNextMeeting();
  if (payload === undefined) {
    meeting = null;
    renderPill();
    logHidden(status === 503 ? 'store-closed' : `unavailable-status-${status}`);
    return;
  }

  workTimeZone = payload.timeZone;

  if (payload.isHubEnabled === false) {
    meeting = null;
    renderPill();
    logHidden('hub-off');
    return;
  }

  meeting = payload.meeting ?? null;
  renderPill();
  if (meeting === null) {
    logHidden('no-meeting');
  }
}

function startTimers(): void {
  stopTimers();
  void pollMeeting();
  pollTimer = window.setInterval(() => void pollMeeting(), pollIntervalMilliseconds);
  textTimer = window.setInterval(renderPill, textIntervalMilliseconds);
}

function stopTimers(): void {
  if (pollTimer !== undefined) {
    window.clearInterval(pollTimer);
    pollTimer = undefined;
  }

  if (textTimer !== undefined) {
    window.clearInterval(textTimer);
    textTimer = undefined;
  }
}

export function startMeetingPill(): void {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      stopTimers();
    } else {
      startTimers();
    }
  });
  if (document.visibilityState !== 'hidden') {
    startTimers();
  }
}
