import type { AgyQuota } from '../../../server/agyQuota.ts';
import { fetchJsonIfAvailable } from '../../shared/api.ts';
import { agyQuotaRoute, maximumSessionCostIds } from '../../shared/routes.ts';
import type { SessionCostEntry, SessionCostsResponse, SessionView } from '../../shared/types.ts';
import { describeAgyQuota, describeAgyQuotaTitle, describeChatCost } from './format.ts';
import { refresh } from './refresh.ts';
import { agentsState } from './state.ts';

const chatExtrasPollMilliseconds = 15000;

interface PollerOptions<TAnswer> {
  missingMessage: string;
  describeShown: () => string;
  apply: (answer: TAnswer) => void;
  logChange?: (from: string, to: string, answer: TAnswer) => void;
}

interface Poller {
  isDue: () => boolean;
  poll: (url: string) => Promise<void>;
}

function createPoller<TAnswer>(options: PollerOptions<TAnswer>): Poller {
  let lastAnswerAt = 0;
  let isRequestInFlight = false;
  let hasLoggedMissingRoute = false;

  async function poll(url: string): Promise<void> {
    const shownBefore = options.describeShown();
    isRequestInFlight = true;
    try {
      const answer = await fetchJsonIfAvailable<TAnswer>(url);
      lastAnswerAt = Date.now();
      if (answer === undefined) {
        if (!hasLoggedMissingRoute) {
          hasLoggedMissingRoute = true;
          console.debug(options.missingMessage);
        }

        return;
      }

      options.apply(answer);
      const shownAfter = options.describeShown();
      if (shownAfter !== shownBefore) {
        options.logChange?.(shownBefore, shownAfter, answer);
        void refresh();
      }
    } finally {
      isRequestInFlight = false;
    }
  }

  return { isDue: () => !isRequestInFlight && Date.now() - lastAnswerAt >= chatExtrasPollMilliseconds, poll };
}

const costEntryBySessionId = new Map<string, SessionCostEntry>();
let agyQuota: AgyQuota | undefined;

function describeAllShownCosts(): string {
  return JSON.stringify([...costEntryBySessionId].map(([sessionId, entry]) => [sessionId, describeChatCost(entry)]));
}

const costPoller = createPoller<SessionCostsResponse>({
  missingMessage: 'AiHub chat costs: /api/session-costs is not available (a server started before this version), so tabs show no cost chip.',
  describeShown: describeAllShownCosts,
  apply: answer => {
    for (const [sessionId, entry] of Object.entries(answer.costs)) {
      costEntryBySessionId.set(sessionId, entry);
    }
  },
});

const quotaPoller = createPoller<AgyQuota>({
  missingMessage: `AiHub agy quota: ${agyQuotaRoute} is not available (a server started before this version), so agy tabs show no quota chip.`,
  describeShown: () => describeAgyQuota(agyQuota, new Date()) ?? '',
  apply: answer => {
    agyQuota = answer;
  },
  logChange: (from, to, answer) => {
    console.debug('AiHub agy quota: shown text changed', { from, to, quota: answer });
  },
});

export function readChatCostText(sessionId: string): string | undefined {
  return describeChatCost(costEntryBySessionId.get(sessionId));
}

export function readChatCostTitle(sessionId: string): string | undefined {
  const entry = costEntryBySessionId.get(sessionId);
  if (entry === undefined || 'missing' in entry) {
    return undefined;
  }

  return `cost of this chat so far (est.), ${entry.tool}`;
}

function pickCostSessionIds(sessions: SessionView[], selectedPid: number): string[] {
  const selectedSession = sessions.find(session => session.pid === selectedPid);
  const orderedSessions = selectedSession === undefined ? sessions : [selectedSession, ...sessions.filter(session => session !== selectedSession)];
  const ids = orderedSessions.map(session => session.sessionId).filter(sessionId => sessionId !== '');
  return [...new Set(ids)].slice(0, maximumSessionCostIds);
}

export function scheduleChatCosts(sessions: SessionView[]): void {
  if (!costPoller.isDue()) {
    return;
  }

  const ids = pickCostSessionIds(sessions, agentsState.selectedPid);
  if (ids.length === 0) {
    return;
  }

  void costPoller.poll(`/api/session-costs?ids=${ids.join(',')}`);
}

export function readAgyQuotaText(now: Date): string | undefined {
  return describeAgyQuota(agyQuota, now);
}

export function readAgyQuotaTitle(now: Date): string | undefined {
  return describeAgyQuotaTitle(agyQuota, now);
}

export function scheduleAgyQuota(sessions: SessionView[]): void {
  if (!quotaPoller.isDue()) {
    return;
  }

  if (!sessions.some(session => session.tool === 'agy')) {
    return;
  }

  void quotaPoller.poll(agyQuotaRoute);
}
