import type { Express } from 'express';
import * as diagnostics from './diagnostics.ts';
import type { HubCounter, SeenIdsRead, UnreadCounts } from './unreadCounts.ts';
import { buildUnreadCounts, listFinishedAgentIds, planSeenIds } from './unreadCounts.ts';
import { isThemeSetting } from './needsStore.ts';
import type { NeedsStore, SeenIdsKind } from './needsStore.ts';

interface UnreadHubSources {
  hub: HubCounter | undefined;
  inboxSource: string | undefined;
  slackSource: string | undefined;
}

interface UiRoutesDeps {
  needsStore: NeedsStore;
  readOpenGateCount: () => Promise<number>;
  listStories: () => Promise<{ isDone: boolean; gate: string }[]>;
  readSessions: () => Promise<{ sessions: { agents: { agentId: string; isFinished: boolean }[] }[]; runs: { agentId: string; state: string }[] }>;
  readLedger: () => Promise<{ items: { key: string }[]; files: { isPresent: boolean; isReadFailed?: boolean }[] }>;
  readHubSources: () => Promise<UnreadHubSources>;
  now: () => Date;
}

const timedSections = ['meetings', 'tasks'] as const;
const idSections = ['agents', 'ledger'] as const;

type TimedSection = typeof timedSections[number];
type IdSection = typeof idSections[number];

interface SeenChange {
  oldValue: string | number | undefined;
  newValue: string | number | undefined;
}

function isTimedSection(section: string): section is TimedSection {
  return (timedSections as readonly string[]).includes(section);
}

function isIdSection(section: string): section is IdSection {
  return (idSections as readonly string[]).includes(section);
}

function idKindOf(section: IdSection): SeenIdsKind {
  return section === 'ledger' ? 'ledger' : 'agents';
}

export function registerUiRoutes(app: Express, deps: UiRoutesDeps): { readUnreadCounts: () => Promise<UnreadCounts> } {
  const lastSkipBySection = new Map<string, string>();

  async function readAgentsRead(): Promise<SeenIdsRead> {
    try {
      const response = await deps.readSessions();
      return { ids: listFinishedAgentIds(response.sessions, response.runs), isReadGood: true };
    } catch (error) {
      diagnostics.warnRepeating('unread_agents_read_failed', 'unread_read_failed', { section: 'agents', failure: String(error), action: 'the agents badge shows 0 and the seen set is left as it was until a read succeeds' });
      return { ids: [], isReadGood: false };
    }
  }

  async function readLedgerRead(): Promise<SeenIdsRead> {
    try {
      const ledger = await deps.readLedger();
      return { ids: ledger.items.map(item => item.key), isReadGood: ledger.files.every(file => file.isReadFailed !== true) };
    } catch (error) {
      diagnostics.warnRepeating('unread_ledger_read_failed', 'unread_read_failed', { section: 'ledger', failure: String(error), action: 'the ledger badge shows 0 and the seen set is left as it was until a read succeeds' });
      return { ids: [], isReadGood: false };
    }
  }

  function logPruneSkipped(section: string, read: SeenIdsRead, reason: string): void {
    const key = `${section}:${reason}`;
    if (lastSkipBySection.get(section) === key) {
      return;
    }

    lastSkipBySection.set(section, key);
    diagnostics.log('unread_prune_skipped', { section, reason, rowsRead: read.ids.length, isReadGood: read.isReadGood, action: 'no baseline is set and no seen id is dropped, so a recovering read does not turn old rows into badges' });
  }

  async function storeBaselineWhenMissing(section: IdSection, read: SeenIdsRead): Promise<string[] | undefined> {
    const kind = idKindOf(section);
    const stored = deps.needsStore.readSeenIds(kind);
    if (stored !== undefined) {
      return stored;
    }

    const plan = planSeenIds(read);
    if (plan.action === 'skip') {
      logPruneSkipped(section, read, plan.reason);
      return undefined;
    }

    await deps.needsStore.writeSeenIds(kind, plan.ids);
    diagnostics.log('unread_baseline_stored', { section, storedIds: plan.ids.length, meaning: 'this section was never opened, so the ids that exist now count as seen and its badge starts at 0' });
    return plan.ids;
  }

  async function storeTimeBaselineWhenMissing(section: TimedSection): Promise<string> {
    const stored = deps.needsStore.readSectionSeenAt(section);
    if (stored !== undefined) {
      return stored;
    }

    const nowIso = deps.now().toISOString();
    await deps.needsStore.markSectionSeen(section, nowIso);
    diagnostics.log('unread_baseline_stored', { section, storedAt: nowIso, meaning: 'this section was never opened, so now is its baseline and its badge starts at 0' });
    return nowIso;
  }

  async function readUnreadCounts(): Promise<UnreadCounts> {
    const [openGates, stories, agents, ledger, hubSources] = await Promise.all([deps.readOpenGateCount(), deps.listStories(), readAgentsRead(), readLedgerRead(), deps.readHubSources()]);
    const meetingsSeenAt = await storeTimeBaselineWhenMissing('meetings');
    const tasksSeenAt = await storeTimeBaselineWhenMissing('tasks');
    const agentSeenIds = await storeBaselineWhenMissing('agents', agents);
    const ledgerSeenIds = await storeBaselineWhenMissing('ledger', ledger);
    return buildUnreadCounts({ openGates, stories, hub: hubSources.hub, inboxSource: hubSources.inboxSource, slackSource: hubSources.slackSource, meetingsSeenAt, tasksSeenAt, agents, agentSeenIds, ledger, ledgerSeenIds });
  }

  async function markTimedSeen(section: TimedSection): Promise<SeenChange> {
    const oldValue = deps.needsStore.readSectionSeenAt(section);
    const newValue = deps.now().toISOString();
    await deps.needsStore.markSectionSeen(section, newValue);
    return { oldValue, newValue };
  }

  async function markIdsSeen(section: IdSection): Promise<SeenChange> {
    const kind = idKindOf(section);
    const oldValue = deps.needsStore.readSeenIds(kind)?.length;
    const read = section === 'ledger' ? await readLedgerRead() : await readAgentsRead();
    const plan = planSeenIds(read);
    if (plan.action === 'store') {
      await deps.needsStore.writeSeenIds(kind, plan.ids);
      return { oldValue, newValue: plan.ids.length };
    }

    logPruneSkipped(section, read, plan.reason);
    return { oldValue, newValue: oldValue };
  }

  app.get('/api/ui/counts', async (_request, response) => {
    try {
      response.json({ unread: await readUnreadCounts() });
    } catch (error) {
      diagnostics.warn('ui_counts_failed', { failure: String(error), stack: error instanceof Error ? error.stack : undefined });
      response.status(500).json({ error: 'The unread counts could not be read. See the server log for ui_counts_failed.' });
    }
  });

  app.post('/api/ui/seen', async (request, response) => {
    const section: unknown = request.body?.section;
    if (typeof section !== 'string' || (!isTimedSection(section) && !isIdSection(section))) {
      diagnostics.log('ui_seen_refused', { section: typeof section === 'string' ? section : typeof section, allowed: [...timedSections, ...idSections], action: 'nothing was stored' });
      response.status(400).json({ error: `section must be one of ${[...timedSections, ...idSections].join(', ')}` });
      return;
    }

    try {
      const { oldValue, newValue } = isTimedSection(section) ? await markTimedSeen(section) : await markIdsSeen(section);
      const after = await readUnreadCounts();
      diagnostics.log('ui_seen', { section, oldValue, newValue, after });
      response.json({ unread: after });
    } catch (error) {
      diagnostics.warn('ui_seen_failed', { section, failure: String(error), stack: error instanceof Error ? error.stack : undefined });
      response.status(500).json({ error: 'The section could not be marked as seen. See the server log for ui_seen_failed.' });
    }
  });

  app.get('/api/ui/theme', (_request, response) => {
    response.json({ theme: deps.needsStore.readTheme() });
  });

  app.put('/api/ui/theme', async (request, response) => {
    const theme: unknown = request.body?.theme;
    if (!isThemeSetting(theme)) {
      diagnostics.log('ui_theme_refused', { theme: typeof theme === 'string' ? theme : typeof theme, allowed: ['system', 'light', 'dark'], action: 'nothing was stored' });
      response.status(400).json({ error: 'theme must be one of system, light, dark' });
      return;
    }

    try {
      const oldTheme = deps.needsStore.readTheme();
      await deps.needsStore.setTheme(theme);
      diagnostics.log('ui_theme_set', { oldTheme, newTheme: theme });
      response.json({ theme });
    } catch (error) {
      diagnostics.warn('ui_theme_failed', { theme, failure: String(error), stack: error instanceof Error ? error.stack : undefined });
      response.status(500).json({ error: 'The theme could not be stored. See the server log for ui_theme_failed.' });
    }
  });

  return { readUnreadCounts };
}
