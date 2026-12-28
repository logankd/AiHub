import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { appendFile, lstat, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CommsRefusedError, maxTextBytes, panelName, sha256Hex, targetEndedStatus } from './agentComms.ts';
import { pathExists } from './asyncFs.ts';
import * as diagnostics from './diagnostics.ts';
import { sanitizePeerExcerpt } from './peerProtocol.ts';
import type { PeerEscalation } from './peerProtocol.ts';
import { sessionIdPattern } from './sources/claudeSource.ts';
import type { ToolName } from './sources/sessionSource.ts';
import { createWaitBus } from './waitBus.ts';
import type { WaitSubscription } from './waitBus.ts';

export const foremanClaimedKind = 'foreman_claimed' as const;
export const foremanReleasedKind = 'foreman_released' as const;
export const foremanTakeoverKind = 'foreman_takeover' as const;
export const foremanChildLinkedKind = 'foreman_child_linked' as const;
const foremanChildReconciledKind = 'foreman_child_reconciled' as const;
export const foremanSessionMessageKind = 'foreman_session_message' as const;
export const foremanEscalationKind = 'foreman_escalation' as const;
export const foremanDelegationChangedKind = 'foreman_delegation_changed' as const;
export const foremanSessionEvictedKind = 'foreman_session_evicted' as const;
export const foremanSnapshotKind = 'foreman_snapshot' as const;
export const gateEscalationKind = 'gate' as const;
export const questionEscalationKind = 'question' as const;
export const blockerEscalationKind = 'blocker' as const;
export const completedEscalationKind = 'completed' as const;
const pendingPidPrefix = 'pending-pid-';

const maxSessionInboxItems = 100;
const maxEscalationInboxItems = 200;
const escalationCooldownMilliseconds = 15_000;
const maxEscalationCooldownEntries = 500;
const defaultCompactionThreshold = 5000;
const defaultEndedSessionTtlMilliseconds = 60 * 60 * 1000;
const tokenByteLength = 16;
const foremanWaitKey = 'foreman';
const invalidTokenRefusal = 'Refused: invalid or missing foremanToken.';
const missingForemanRefusal = 'Refused: no active Foreman lease. Call claim_foreman first.';
const ownerSessionGoneReason = 'owner session no longer live';
const tokenHashEncoding = 'hex';
const tokenEncoding = 'base64url';
const utf8Encoding = 'utf8';

interface ActiveForeman {
  sessionId: string;
  pid?: number;
  tokenHash: string;
  claimedAt: string;
  leaseEpoch: number;
}

interface ForemanChildLink {
  childSessionId: string;
  parentSessionId: string;
  pid?: number;
  tool: ToolName;
  cwd: string;
  story?: string;
  linkedAt: string;
}

type SessionDeliveryMode = 'inbox' | 'pty' | 'auto';

interface SessionInboxItem {
  id: string;
  ts: string;
  fromSessionId: string;
  toSessionId: string;
  mode: SessionDeliveryMode;
  text: string;
}

export interface ForemanEscalationInput {
  kind: string;
  story?: string;
  fromAgentId?: string;
  targetAgentId?: string;
  threadKey?: string;
  cycle?: string[];
  reason: string;
  untrustedPeerExcerpt: string;
}

interface ForemanEscalationItem extends ForemanEscalationInput {
  id: string;
  ts: string;
}

interface ForemanState {
  leaseEpoch: number;
  activeForeman?: ActiveForeman;
  childLinks: Record<string, ForemanChildLink>;
  isReadFileDelegated: boolean;
  sessionInboxes: Record<string, SessionInboxItem[]>;
  sessionEndedAt: Record<string, string>;
  escalations: ForemanEscalationItem[];
}

type ForemanEvent =
  | { kind: typeof foremanClaimedKind; ts: string; sessionId: string; pid?: number; tokenHash: string; leaseEpoch: number }
  | { kind: typeof foremanReleasedKind; ts: string; sessionId: string; leaseEpoch: number; reason: string }
  | { kind: typeof foremanTakeoverKind; ts: string; previousSessionId: string; previousLeaseEpoch: number; sessionId: string; pid?: number; tokenHash: string; leaseEpoch: number; escalation: ForemanEscalationItem }
  | { kind: typeof foremanChildLinkedKind; ts: string; link: ForemanChildLink }
  | { kind: typeof foremanChildReconciledKind; ts: string; pid: number; childSessionId: string; link: ForemanChildLink }
  | { kind: typeof foremanSessionMessageKind; ts: string; item: SessionInboxItem }
  | { kind: typeof foremanEscalationKind; ts: string; item: ForemanEscalationItem }
  | { kind: typeof foremanDelegationChangedKind; ts: string; isReadFileDelegated: boolean }
  | { kind: typeof foremanSessionEvictedKind; ts: string; sessionId: string; endedAt?: string; isDropped: boolean }
  | { kind: typeof foremanSnapshotKind; ts: string; state: ForemanState };

interface ForemanClaimResult {
  foremanToken: string;
  leaseEpoch: number;
  sessionId: string;
  pid?: number;
  claimedAt: string;
  isTakeover: boolean;
  previousSessionId?: string;
}

interface ForemanAuthInput {
  foremanToken: string;
  leaseEpoch: number;
}

interface ForemanLogOptions {
  dataFolder: string;
  port: number;
  now?: () => number;
  compactionThreshold?: number;
  endedSessionTtlMilliseconds?: number;
}

function createEmptyForemanState(): ForemanState {
  return {
    leaseEpoch: 0,
    childLinks: {},
    isReadFileDelegated: false,
    sessionInboxes: {},
    sessionEndedAt: {},
    escalations: [],
  };
}

function cloneForemanState(source: ForemanState): ForemanState {
  return {
    leaseEpoch: source.leaseEpoch,
    ...(source.activeForeman === undefined ? {} : { activeForeman: { ...source.activeForeman } }),
    childLinks: Object.fromEntries(Object.entries(source.childLinks).map(([childId, link]) => [childId, { ...link }])),
    isReadFileDelegated: source.isReadFileDelegated,
    sessionInboxes: Object.fromEntries(Object.entries(source.sessionInboxes).map(([sessionId, items]) => [sessionId, items.map(item => ({ ...item }))])),
    sessionEndedAt: { ...source.sessionEndedAt },
    escalations: source.escalations.map(item => ({ ...item, ...(item.cycle === undefined ? {} : { cycle: [...item.cycle] }) })),
  };
}

function appendCapped<TItem>(items: TItem[], item: TItem, limit: number): TItem[] {
  const nextItems = [...items, item];
  return nextItems.length > limit ? nextItems.slice(-limit) : nextItems;
}

function escalationPriority(item: { kind: string; targetAgentId?: string }): number {
  if (item.kind === foremanTakeoverKind || item.kind === gateEscalationKind || (item.kind === questionEscalationKind && item.targetAgentId === panelName)) {
    return 2;
  }

  if (item.kind === questionEscalationKind || item.kind === blockerEscalationKind || item.kind === targetEndedStatus) {
    return 0;
  }

  return 1;
}

function appendEscalationCapped(items: ForemanEscalationItem[], item: ForemanEscalationItem, limit: number): ForemanEscalationItem[] {
  const nextItems = [...items, item];
  while (nextItems.length > limit) {
    let evictIndex = nextItems.findIndex(entry => escalationPriority(entry) === 0);
    if (evictIndex === -1) {
      evictIndex = nextItems.findIndex(entry => escalationPriority(entry) === 1);
    }

    if (evictIndex === -1) {
      evictIndex = 0;
    }

    nextItems.splice(evictIndex, 1);
  }

  return nextItems;
}

function applyForemanEvent(state: ForemanState, event: ForemanEvent): void {
  if (event.kind === foremanSnapshotKind) {
    const snapshot = cloneForemanState(event.state);
    state.leaseEpoch = snapshot.leaseEpoch;
    state.activeForeman = snapshot.activeForeman;
    state.childLinks = snapshot.childLinks;
    state.isReadFileDelegated = snapshot.isReadFileDelegated;
    state.sessionInboxes = snapshot.sessionInboxes;
    state.sessionEndedAt = snapshot.sessionEndedAt;
    state.escalations = snapshot.escalations;
    return;
  }

  if (event.kind === foremanClaimedKind) {
    state.leaseEpoch = event.leaseEpoch;
    state.activeForeman = {
      sessionId: event.sessionId,
      ...(event.pid === undefined ? {} : { pid: event.pid }),
      tokenHash: event.tokenHash,
      claimedAt: event.ts,
      leaseEpoch: event.leaseEpoch,
    };
    return;
  }

  if (event.kind === foremanTakeoverKind) {
    state.leaseEpoch = event.leaseEpoch;
    state.activeForeman = {
      sessionId: event.sessionId,
      ...(event.pid === undefined ? {} : { pid: event.pid }),
      tokenHash: event.tokenHash,
      claimedAt: event.ts,
      leaseEpoch: event.leaseEpoch,
    };
    state.escalations = appendEscalationCapped(state.escalations, event.escalation, maxEscalationInboxItems);
    return;
  }

  if (event.kind === foremanReleasedKind) {
    state.leaseEpoch = Math.max(state.leaseEpoch, event.leaseEpoch);
    if (state.activeForeman?.sessionId === event.sessionId && state.activeForeman.leaseEpoch === event.leaseEpoch) {
      state.activeForeman = undefined;
    }

    return;
  }

  if (event.kind === foremanChildLinkedKind) {
    state.childLinks[event.link.childSessionId] = event.link;
    return;
  }

  if (event.kind === foremanChildReconciledKind) {
    const pendingKey = `${pendingPidPrefix}${event.pid}`;
    const existing = Object.hasOwn(state.childLinks, pendingKey) ? state.childLinks[pendingKey] : undefined;
    if (existing === undefined || Object.hasOwn(state.sessionEndedAt, pendingKey) || event.childSessionId === existing.parentSessionId || Object.hasOwn(state.childLinks, event.childSessionId)) {
      return;
    }

    delete state.childLinks[pendingKey];
    state.childLinks[event.childSessionId] = event.link;
    return;
  }

  if (event.kind === foremanSessionMessageKind) {
    const existing = Object.hasOwn(state.sessionInboxes, event.item.toSessionId) ? state.sessionInboxes[event.item.toSessionId] : [];
    state.sessionInboxes[event.item.toSessionId] = appendCapped(existing, event.item, maxSessionInboxItems);
    delete state.sessionEndedAt[event.item.toSessionId];
    return;
  }

  if (event.kind === foremanEscalationKind) {
    state.escalations = appendEscalationCapped(state.escalations, event.item, maxEscalationInboxItems);
    return;
  }

  if (event.kind === foremanDelegationChangedKind) {
    state.isReadFileDelegated = event.isReadFileDelegated;
    return;
  }

  if (event.kind === foremanSessionEvictedKind) {
    if (event.isDropped) {
      delete state.sessionInboxes[event.sessionId];
      delete state.sessionEndedAt[event.sessionId];
      if (event.sessionId.startsWith(pendingPidPrefix)) {
        delete state.childLinks[event.sessionId];
      }
    } else if (event.endedAt !== undefined) {
      state.sessionEndedAt[event.sessionId] = event.endedAt;
    }
  }
}

function foldForemanEvents(events: ForemanEvent[]): ForemanState {
  const state = createEmptyForemanState();
  for (const event of events) {
    applyForemanEvent(state, event);
  }

  return state;
}

function tokenHashesMatch(expectedHash: string, candidateToken: string): boolean {
  const expectedBuffer = Buffer.from(expectedHash, tokenHashEncoding);
  const actualBuffer = Buffer.from(sha256Hex(candidateToken), tokenHashEncoding);
  return expectedBuffer.length === actualBuffer.length && timingSafeEqual(expectedBuffer, actualBuffer);
}

function sessionInboxWaitKey(sessionId: string): string {
  return `session:${sessionId}`;
}

function selectAfterItem<TItem extends { id: string }>(items: TItem[], afterItemId: string | undefined): TItem[] {
  if (afterItemId === undefined || items.length === 0) {
    return items.map(item => ({ ...item }));
  }

  const afterIndex = items.findIndex(item => item.id === afterItemId);
  if (afterIndex === -1) {
    return items.map(item => ({ ...item }));
  }

  return items.slice(afterIndex + 1).map(item => ({ ...item }));
}

function assertPlainEventLog(filePath: string, stats: { isSymbolicLink(): boolean; nlink: number }): void {
  if (stats.isSymbolicLink() || stats.nlink > 1) {
    throw new Error(`${filePath} is a link (symbolic link: ${stats.isSymbolicLink()}, hard links: ${stats.nlink}), refusing to read or append.`);
  }
}

export function createForemanLogStore(options: ForemanLogOptions) {
  const logPath = join(options.dataFolder, `foreman-events-${options.port}.jsonl`);
  const now = options.now ?? Date.now;
  const compactionThreshold = options.compactionThreshold ?? defaultCompactionThreshold;
  const endedSessionTtlMilliseconds = options.endedSessionTtlMilliseconds ?? defaultEndedSessionTtlMilliseconds;
  const waitBus = createWaitBus();
  const lastEscalationAtByKey = new Map<string, number>();
  let state = createEmptyForemanState();
  let eventCount = 0;
  let loadPromise: Promise<void> | undefined;
  let chain: Promise<unknown> = Promise.resolve();

  function pruneExpiredEscalationCooldowns(nowMilliseconds: number): void {
    for (const [key, recordedAt] of [...lastEscalationAtByKey]) {
      if (nowMilliseconds - recordedAt >= escalationCooldownMilliseconds) {
        lastEscalationAtByKey.delete(key);
      }
    }
  }

  function runInChain<TResult>(work: () => Promise<TResult>): Promise<TResult> {
    const result = chain.then(work);
    chain = result.catch(() => undefined);
    return result;
  }

  async function ensureLoaded(): Promise<void> {
    if (loadPromise === undefined) {
      loadPromise = loadInternal();
    }

    await loadPromise;
  }

  async function loadInternal(): Promise<void> {
    if (!(await pathExists(logPath))) {
      state = createEmptyForemanState();
      eventCount = 0;
      return;
    }

    assertPlainEventLog(logPath, await lstat(logPath));
    const text = await readFile(logPath, utf8Encoding);
    const events: ForemanEvent[] = [];
    for (const [lineIndex, line] of text.split('\n').entries()) {
      if (line === '') {
        continue;
      }

      try {
        events.push(JSON.parse(line) as ForemanEvent);
      } catch (error) {
        diagnostics.warn('foreman_log_line_skipped', { logPath, lineNumber: lineIndex + 1, reason: String(error), action: 'skipped corrupt line while loading foreman event log' });
      }
    }

    state = foldForemanEvents(events);
    eventCount = events.length;
    diagnostics.log('foreman_log_loaded', { logPath, eventCount, leaseEpoch: state.leaseEpoch, hasActiveForeman: state.activeForeman !== undefined, childLinkCount: Object.keys(state.childLinks).length, isReadFileDelegated: state.isReadFileDelegated });
  }

  async function writeSnapshotLocked(): Promise<void> {
    await mkdir(options.dataFolder, { recursive: true });
    const snapshotEvent: ForemanEvent = {
      kind: foremanSnapshotKind,
      ts: new Date(now()).toISOString(),
      state: cloneForemanState(state),
    };
    const temporaryPath = `${logPath}.${randomUUID()}.tmp`;
    await writeFile(temporaryPath, `${JSON.stringify(snapshotEvent)}\n`, utf8Encoding);
    await rename(temporaryPath, logPath);
    eventCount = 1;
    diagnostics.log('foreman_log_compacted', { logPath, leaseEpoch: state.leaseEpoch, hasActiveForeman: state.activeForeman !== undefined, childLinkCount: Object.keys(state.childLinks).length, escalationCount: state.escalations.length, sessionInboxCount: Object.keys(state.sessionInboxes).length });
  }

  async function appendEventLocked(event: ForemanEvent): Promise<void> {
    await mkdir(options.dataFolder, { recursive: true });
    if (await pathExists(logPath)) {
      assertPlainEventLog(logPath, await lstat(logPath));
    }

    await appendFile(logPath, `${JSON.stringify(event)}\n`, utf8Encoding);
    applyForemanEvent(state, event);
    eventCount += 1;
    if (eventCount > compactionThreshold) {
      await writeSnapshotLocked();
    }
  }

  function verifyAuthLocked(auth: ForemanAuthInput): ActiveForeman {
    if (typeof auth.foremanToken !== 'string' || auth.foremanToken.length === 0) {
      throw new CommsRefusedError(invalidTokenRefusal);
    }

    if (!Number.isInteger(auth.leaseEpoch) || auth.leaseEpoch < 1) {
      throw new CommsRefusedError('Refused: leaseEpoch is mandatory and must be a positive integer.');
    }

    const active = state.activeForeman;
    if (active === undefined) {
      throw new CommsRefusedError(missingForemanRefusal);
    }

    if (auth.leaseEpoch !== active.leaseEpoch) {
      throw new CommsRefusedError(`Refused: stale or mismatched leaseEpoch ${auth.leaseEpoch}; active leaseEpoch is ${active.leaseEpoch}.`);
    }

    if (!tokenHashesMatch(active.tokenHash, auth.foremanToken)) {
      throw new CommsRefusedError(invalidTokenRefusal);
    }

    return active;
  }

  return {
    load: ensureLoaded,

    async claimForeman(input: { sessionId: string; pid?: number; force?: boolean }): Promise<ForemanClaimResult> {
      await ensureLoaded();
      return await runInChain(async () => {
        const current = state.activeForeman;
        if (current !== undefined && input.force !== true) {
          throw new CommsRefusedError(`Refused: Foreman lease is already held by session ${current.sessionId} (leaseEpoch ${current.leaseEpoch}). Pass force: true to take over.`);
        }

        const foremanToken = randomBytes(tokenByteLength).toString(tokenEncoding);
        const tokenHash = sha256Hex(foremanToken);
        const leaseEpoch = state.leaseEpoch + 1;
        const ts = new Date(now()).toISOString();
        if (current !== undefined) {
          const escalation: ForemanEscalationItem = {
            id: randomUUID(),
            ts,
            kind: foremanTakeoverKind,
            fromAgentId: input.sessionId,
            targetAgentId: current.sessionId,
            reason: `Foreman takeover from session ${current.sessionId} (epoch ${current.leaseEpoch}) to session ${input.sessionId} (epoch ${leaseEpoch}). Old token revoked.`,
            untrustedPeerExcerpt: '',
          };
          await appendEventLocked({
            kind: foremanTakeoverKind,
            ts,
            previousSessionId: current.sessionId,
            previousLeaseEpoch: current.leaseEpoch,
            sessionId: input.sessionId,
            ...(input.pid === undefined ? {} : { pid: input.pid }),
            tokenHash,
            leaseEpoch,
            escalation,
          });
          waitBus.notify(foremanWaitKey);
          diagnostics.warn(foremanTakeoverKind, { previousSessionId: current.sessionId, previousLeaseEpoch: current.leaseEpoch, newSessionId: input.sessionId, newPid: input.pid, leaseEpoch });
          return { foremanToken, leaseEpoch, sessionId: input.sessionId, ...(input.pid === undefined ? {} : { pid: input.pid }), claimedAt: ts, isTakeover: true, previousSessionId: current.sessionId };
        }

        await appendEventLocked({
          kind: foremanClaimedKind,
          ts,
          sessionId: input.sessionId,
          ...(input.pid === undefined ? {} : { pid: input.pid }),
          tokenHash,
          leaseEpoch,
        });
        diagnostics.log(foremanClaimedKind, { sessionId: input.sessionId, pid: input.pid, leaseEpoch });
        return { foremanToken, leaseEpoch, sessionId: input.sessionId, ...(input.pid === undefined ? {} : { pid: input.pid }), claimedAt: ts, isTakeover: false };
      });
    },

    async releaseForeman(auth: ForemanAuthInput, reason = 'explicit release'): Promise<{ isReleased: true; leaseEpoch: number }> {
      await ensureLoaded();
      return await runInChain(async () => {
        const active = verifyAuthLocked(auth);
        await appendEventLocked({
          kind: foremanReleasedKind,
          ts: new Date(now()).toISOString(),
          sessionId: active.sessionId,
          leaseEpoch: active.leaseEpoch,
          reason,
        });
        diagnostics.log(foremanReleasedKind, { sessionId: active.sessionId, leaseEpoch: active.leaseEpoch, reason });
        return { isReleased: true, leaseEpoch: state.leaseEpoch };
      });
    },

    async verifyAuth(auth: ForemanAuthInput): Promise<{ sessionId: string; pid?: number; leaseEpoch: number }> {
      await ensureLoaded();
      return await runInChain(async () => {
        const active = verifyAuthLocked(auth);
        return { sessionId: active.sessionId, ...(active.pid === undefined ? {} : { pid: active.pid }), leaseEpoch: active.leaseEpoch };
      });
    },

    async handleTerminalExit(pid: number, cause: string): Promise<boolean> {
      await ensureLoaded();
      return await runInChain(async () => {
        const ts = new Date(now()).toISOString();
        let isReleased = false;
        const active = state.activeForeman;
        if (active !== undefined && active.pid === pid) {
          await appendEventLocked({
            kind: foremanReleasedKind,
            ts,
            sessionId: active.sessionId,
            leaseEpoch: active.leaseEpoch,
            reason: `terminal exit (${cause})`,
          });
          isReleased = true;
          diagnostics.log(foremanReleasedKind, { sessionId: active.sessionId, pid, leaseEpoch: active.leaseEpoch, cause });
        }

        for (const link of Object.values(state.childLinks)) {
          if (link.pid === pid && state.sessionEndedAt[link.childSessionId] === undefined) {
            await appendEventLocked({
              kind: foremanSessionEvictedKind,
              ts,
              sessionId: link.childSessionId,
              endedAt: ts,
              isDropped: false,
            });
            const escalation: ForemanEscalationItem = {
              id: randomUUID(),
              ts,
              kind: completedEscalationKind,
              ...(link.story === undefined ? {} : { story: link.story }),
              fromAgentId: link.childSessionId,
              targetAgentId: link.parentSessionId,
              reason: sanitizePeerExcerpt(`Child session ${link.childSessionId} exited (${cause})`),
              untrustedPeerExcerpt: '',
            };
            await appendEventLocked({ kind: foremanEscalationKind, ts, item: escalation });
            waitBus.notify(foremanWaitKey);
          }
        }

        return isReleased;
      });
    },

    async reconcileOwner(liveSessionIds: Set<string>, liveTerminalPids: Set<number>): Promise<boolean> {
      await ensureLoaded();
      return await runInChain(async () => {
        const active = state.activeForeman;
        if (active === undefined) {
          return false;
        }

        const isPidLive = active.pid !== undefined && liveTerminalPids.has(active.pid);
        const isSessionLive = liveSessionIds.has(active.sessionId);
        if (isPidLive || isSessionLive) {
          return false;
        }

        await appendEventLocked({
          kind: foremanReleasedKind,
          ts: new Date(now()).toISOString(),
          sessionId: active.sessionId,
          leaseEpoch: active.leaseEpoch,
          reason: ownerSessionGoneReason,
        });
        diagnostics.log(foremanReleasedKind, { sessionId: active.sessionId, leaseEpoch: active.leaseEpoch, reason: ownerSessionGoneReason });
        return true;
      });
    },

    async linkChild(link: Omit<ForemanChildLink, 'linkedAt'>, auth?: ForemanAuthInput): Promise<ForemanChildLink> {
      await ensureLoaded();
      return await runInChain(async () => {
        if (auth !== undefined) {
          verifyAuthLocked(auth);
        }

        const ts = new Date(now()).toISOString();
        const storedLink: ForemanChildLink = { ...link, linkedAt: ts };
        await appendEventLocked({ kind: foremanChildLinkedKind, ts, link: storedLink });
        return storedLink;
      });
    },

    async reconcileChildLink(pid: number, sessionId: string): Promise<boolean> {
      if (!Number.isInteger(pid) || pid <= 0 || !sessionIdPattern.test(sessionId)) {
        return false;
      }

      await ensureLoaded();
      return await runInChain(async () => {
        const pendingKey = `${pendingPidPrefix}${pid}`;
        if (Object.hasOwn(state.sessionEndedAt, pendingKey)) {
          return false;
        }

        const existing = Object.hasOwn(state.childLinks, pendingKey) ? state.childLinks[pendingKey] : undefined;
        if (existing === undefined || sessionId === existing.childSessionId || sessionId === existing.parentSessionId || Object.hasOwn(state.childLinks, sessionId)) {
          return false;
        }

        const nextLink: ForemanChildLink = { ...existing, childSessionId: sessionId };
        await appendEventLocked({
          kind: foremanChildReconciledKind,
          ts: new Date(now()).toISOString(),
          pid,
          childSessionId: sessionId,
          link: nextLink,
        });
        diagnostics.log(foremanChildReconciledKind, { pid, previousChildSessionId: pendingKey, childSessionId: sessionId, parentSessionId: existing.parentSessionId, story: existing.story });
        return true;
      });
    },

    async appendSessionMessage(input: { fromSessionId: string; toSessionId: string; mode: SessionDeliveryMode; text: string }, auth?: ForemanAuthInput): Promise<SessionInboxItem> {
      const byteCount = Buffer.byteLength(input.text, utf8Encoding);
      if (byteCount > maxTextBytes) {
        throw new CommsRefusedError(`Refused: message is ${byteCount} bytes; limit is ${maxTextBytes} bytes.`);
      }

      await ensureLoaded();
      return await runInChain(async () => {
        if (auth !== undefined) {
          verifyAuthLocked(auth);
        }

        const ts = new Date(now()).toISOString();
        const item: SessionInboxItem = {
          id: randomUUID(),
          ts,
          fromSessionId: input.fromSessionId,
          toSessionId: input.toSessionId,
          mode: input.mode,
          text: input.text,
        };
        await appendEventLocked({ kind: foremanSessionMessageKind, ts, item });
        waitBus.notify(sessionInboxWaitKey(input.toSessionId));
        return item;
      });
    },

    async postEscalation(escalation: PeerEscalation | Omit<ForemanEscalationItem, 'id' | 'ts'>): Promise<ForemanEscalationItem | undefined> {
      await ensureLoaded();
      return await runInChain(async () => {
        const nowMilliseconds = now();
        if (escalationPriority(escalation) === 0 && escalation.fromAgentId !== undefined) {
          const cooldownKey = `${escalation.story ?? ''}|${escalation.fromAgentId}|${escalation.kind}`;
          const lastPostedAt = lastEscalationAtByKey.get(cooldownKey);
          if (lastPostedAt !== undefined && nowMilliseconds - lastPostedAt < escalationCooldownMilliseconds) {
            diagnostics.detail('foreman_escalation_throttled', { kind: escalation.kind, story: escalation.story, fromAgentId: escalation.fromAgentId, cooldownMilliseconds: escalationCooldownMilliseconds });
            return undefined;
          }

          if (lastEscalationAtByKey.size >= maxEscalationCooldownEntries) {
            pruneExpiredEscalationCooldowns(nowMilliseconds);
            while (lastEscalationAtByKey.size >= maxEscalationCooldownEntries) {
              const oldestKey = lastEscalationAtByKey.keys().next().value;
              if (oldestKey === undefined) {
                break;
              }

              lastEscalationAtByKey.delete(oldestKey);
            }
          }

          lastEscalationAtByKey.delete(cooldownKey);
          lastEscalationAtByKey.set(cooldownKey, nowMilliseconds);
        }

        const ts = new Date(nowMilliseconds).toISOString();
        const item: ForemanEscalationItem = {
          id: randomUUID(),
          ts,
          kind: escalation.kind,
          ...(escalation.story === undefined ? {} : { story: escalation.story }),
          ...(escalation.fromAgentId === undefined ? {} : { fromAgentId: escalation.fromAgentId }),
          ...(escalation.targetAgentId === undefined ? {} : { targetAgentId: escalation.targetAgentId }),
          ...(escalation.threadKey === undefined ? {} : { threadKey: escalation.threadKey }),
          ...(escalation.cycle === undefined ? {} : { cycle: [...escalation.cycle] }),
          reason: sanitizePeerExcerpt(escalation.reason),
          untrustedPeerExcerpt: sanitizePeerExcerpt(escalation.untrustedPeerExcerpt),
        };
        await appendEventLocked({ kind: foremanEscalationKind, ts, item });
        waitBus.notify(foremanWaitKey);
        return item;
      });
    },

    async setReadFileDelegated(isDelegated: boolean): Promise<{ isReadFileDelegated: boolean }> {
      await ensureLoaded();
      return await runInChain(async () => {
        await appendEventLocked({
          kind: foremanDelegationChangedKind,
          ts: new Date(now()).toISOString(),
          isReadFileDelegated: isDelegated,
        });
        return { isReadFileDelegated: state.isReadFileDelegated };
      });
    },

    async evictEndedSessionInboxes(): Promise<number> {
      await ensureLoaded();
      return await runInChain(async () => {
        const nowMilliseconds = now();
        pruneExpiredEscalationCooldowns(nowMilliseconds);
        let evictedCount = 0;
        for (const [sessionId, endedAtIso] of Object.entries(state.sessionEndedAt)) {
          if (nowMilliseconds - Date.parse(endedAtIso) >= endedSessionTtlMilliseconds) {
            await appendEventLocked({
              kind: foremanSessionEvictedKind,
              ts: new Date(nowMilliseconds).toISOString(),
              sessionId,
              isDropped: true,
            });
            evictedCount += 1;
          }
        }

        return evictedCount;
      });
    },

    async peekSessionInbox(sessionId: string, afterItemId?: string): Promise<SessionInboxItem[]> {
      await ensureLoaded();
      const items = Object.hasOwn(state.sessionInboxes, sessionId) ? state.sessionInboxes[sessionId] : [];
      return selectAfterItem(items, afterItemId);
    },

    async peekEscalations(afterItemId?: string): Promise<ForemanEscalationItem[]> {
      await ensureLoaded();
      return selectAfterItem(state.escalations, afterItemId);
    },

    subscribeSessionInbox(sessionId: string): WaitSubscription {
      return waitBus.subscribe(sessionInboxWaitKey(sessionId));
    },

    async readSnapshot(): Promise<{ leaseEpoch: number; activeForeman?: Omit<ActiveForeman, 'tokenHash'>; childLinks: ForemanChildLink[]; isReadFileDelegated: boolean; escalationCount: number }> {
      await ensureLoaded();
      const active = state.activeForeman;
      return {
        leaseEpoch: state.leaseEpoch,
        ...(active === undefined ? {} : { activeForeman: { sessionId: active.sessionId, ...(active.pid === undefined ? {} : { pid: active.pid }), claimedAt: active.claimedAt, leaseEpoch: active.leaseEpoch } }),
        childLinks: Object.values(state.childLinks).map(link => ({ ...link })),
        isReadFileDelegated: state.isReadFileDelegated,
        escalationCount: state.escalations.length,
      };
    },

    async isReadFileDelegated(): Promise<boolean> {
      await ensureLoaded();
      return await runInChain(async () => state.isReadFileDelegated);
    },

    async readEventCount(): Promise<number> {
      await ensureLoaded();
      return eventCount;
    },
  };
}

export type ForemanLogStore = ReturnType<typeof createForemanLogStore>;
