import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as diagnostics from './diagnostics.ts';

export interface StoredEvent {
  notifiedAt: string;
  isBaseline: boolean;
  slackAttemptedAt?: string;
  slackSkipReason?: string;
}

export interface NotificationFile {
  version: 1;
  events: Record<string, StoredEvent>;
  slackSendTimes: string[];
  isOverflowSent: boolean;
}

export interface NotificationStoreOptions {
  dataFolder: string;
  port: number;
  now?: () => number;
}

export interface NotificationStore {
  readonly isFresh: boolean;
  has(key: string): boolean;
  get(key: string): StoredEvent | undefined;
  add(key: string, notifiedAt: string, isBaseline: boolean): void;
  markSlackAttempted(key: string, attemptedAt: string, skipReason?: string): void;
  pruneClosed(openKeys: ReadonlySet<string>, nowMilliseconds: number): number;
  setSlackSendTimes(sendTimes: string[]): void;
  setOverflowSent(isOverflowSent: boolean): void;
  readFile(): NotificationFile;
  save(): Promise<void>;
}

export const defaultPort = 4317;
const pruneAgeMilliseconds = 30 * 24 * 60 * 60 * 1000;

export function createNotificationStore({ dataFolder, port, now = Date.now }: NotificationStoreOptions): NotificationStore {
  const path = join(dataFolder, port === defaultPort ? 'notifications.json' : `notifications-${port}.json`);
  let file: NotificationFile = { version: 1, events: {}, slackSendTimes: [], isOverflowSent: false };
  let isFresh = true;
  let saveChain: Promise<unknown> = Promise.resolve();

  if (existsSync(path)) {
    const text = readFileSync(path, 'utf8');
    try {
      const parsed = JSON.parse(text) as NotificationFile;
      if (parsed.version !== 1 || typeof parsed.events !== 'object' || parsed.events === null) {
        throw new Error('the file is not a version 1 notification file');
      }

      file = { version: 1, events: parsed.events, slackSendTimes: parsed.slackSendTimes ?? [], isOverflowSent: parsed.isOverflowSent ?? false };
      isFresh = false;
      diagnostics.detail('notification_store_read', { path, bytes: text.length, eventCount: Object.keys(file.events).length });
    } catch (error) {
      const badPath = `${path}.${new Date(now()).toISOString().replaceAll(':', '-')}.bad`;
      renameSync(path, badPath);
      diagnostics.warn('notification_store_bad', { path, badPath, bytes: text.length, reason: String(error), action: 'the file was renamed; the store starts empty and the next pass stores everything open as baseline, so nothing old is notified' });
    }
  }

  return {
    get isFresh() {
      return isFresh;
    },
    has: key => key in file.events,
    get: key => file.events[key],
    add(key, notifiedAt, isBaseline) {
      file.events[key] = { notifiedAt, isBaseline };
    },
    markSlackAttempted(key, attemptedAt, skipReason) {
      file.events[key].slackAttemptedAt = attemptedAt;
      if (skipReason !== undefined) {
        file.events[key].slackSkipReason = skipReason;
      }
    },
    pruneClosed(openKeys, nowMilliseconds) {
      const expiredKeys = Object.entries(file.events)
        .filter(([key, storedEvent]) => !openKeys.has(key) && nowMilliseconds - Date.parse(storedEvent.notifiedAt) > pruneAgeMilliseconds)
        .map(([key]) => key);
      for (const key of expiredKeys) {
        delete file.events[key];
      }

      return expiredKeys.length;
    },
    setSlackSendTimes(sendTimes) {
      file.slackSendTimes = sendTimes;
    },
    setOverflowSent(isOverflowSent) {
      file.isOverflowSent = isOverflowSent;
    },
    readFile: () => file,
    save() {
      const written = saveChain.then(async () => {
        await mkdir(dataFolder, { recursive: true });
        const temporaryPath = `${path}.${randomUUID()}.tmp`;
        const text = JSON.stringify(file, null, 2);
        await writeFile(temporaryPath, text);
        await rename(temporaryPath, path);
        isFresh = false;
        diagnostics.detail('notification_store_write', { path, temporaryPath, bytes: text.length, eventCount: Object.keys(file.events).length });
      });
      saveChain = written.catch(() => undefined);
      return written;
    },
  };
}
