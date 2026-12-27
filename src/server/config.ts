import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import { readFile, rename, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, win32 } from 'node:path';
import * as diagnostics from './diagnostics.ts';
import type { ToolName } from './sources/sessionSource.ts';
import { clearSharedStories } from './stories.ts';

export interface ModelPrice {
  input: number;
  output: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  cacheRead: number;
}

export interface SlackSettings {
  isEnabled: boolean;
  target: string;
  delaySeconds: number;
}

export interface HubWorkHours {
  days: string[];
  start: string;
  end: string;
  timeZone: string;
}

interface HubBrief {
  isEnabled: boolean;
  time: string;
  days: string[];
}

export interface HubSettings {
  isEnabled: boolean;
  intervalMinutes: number;
  retentionDays: number;
  workHours: HubWorkHours;
  inbox?: Partial<HubInboxSettings>;
  slack?: Partial<HubSlackSettings>;
  brief?: HubBrief;
  ledgerFolder?: string;
  links?: HubLinksSettings;
  connectorCuts?: HubConnectorCuts;
}

interface HubConnectorCuts {
  oneTurn?: boolean;
}

export interface HubLinksSettings {
  storyIdPattern?: string;
}

export interface HubSlackSettings {
  workspaceAlias: string;
  userId: string;
  channels: string[];
}

export interface HubInboxSettings {
  accountAlias: string;
  addresses: string[];
  trackerSenders: string[];
  people: string[];
}

export interface RemoteSettings {
  host: string;
  login: string;
  port: number;
  push?: { isEnabled: boolean };
}

export interface AiHubConfig {
  storyRoots: string[];
  prices: Record<string, ModelPrice>;
  slack?: SlackSettings;
  hub?: HubSettings;
  remote?: RemoteSettings;
  defaultChatTool?: ToolName;
}

export interface ConfigReadResult {
  config: AiHubConfig;
  isInvalid: boolean;
}

const priceFields: (keyof ModelPrice)[] = ['input', 'output', 'cacheWrite5m', 'cacheWrite1h', 'cacheRead'];

const reservedModelIds = ['__proto__', 'constructor', 'prototype'];

const slackTargetPattern = /^[UCD][A-Z0-9]{6,}$/;
const maximumSlackDelaySeconds = 3600;
const defaultSlackSettings: SlackSettings = { isEnabled: false, target: 'U0C5CEC1H1C', delaySeconds: 120 };

const hubWeekdays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const hubTimePattern = /^([01]\d|2[0-3]):[0-5]\d$/;

export const defaultHubSettings: HubSettings = {
  isEnabled: false,
  intervalMinutes: 20,
  retentionDays: 30,
  workHours: { days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'], start: '10:00', end: '22:30', timeZone: 'Africa/Johannesburg' },
};

const defaultHubBrief: HubBrief = { isEnabled: false, time: '10:00', days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'] };

const hubInboxAliasPattern = /^[a-z0-9]{1,16}$/;
const maximumHubInboxListLength = 200;

const defaultHubInboxSettings: HubInboxSettings = {
  accountAlias: 'd2d',
  addresses: [],
  trackerSenders: ['azuredevops@microsoft.com'],
  people: [],
};

const hubSlackUserIdPattern = /^[UW][A-Z0-9]{6,}$/;
const hubSlackChannelPattern = /^[a-z0-9][a-z0-9._-]{0,79}$/;
const maximumHubSlackChannels = 10;
const maximumStoryIdPatternLength = 200;
const quantifiedGroupPattern = /(?:^|[^\\])(?:\\\\)*\)[*+{]/;
const maximumLedgerFolderLength = 1000;

export const defaultHubSlackSettings: HubSlackSettings = {
  workspaceAlias: 'd2d',
  userId: 'U0C5CEC1H1C',
  channels: ['mcg-internal-discussion', 'digital2dna_mcg_collaboration'],
};

export const configPath = process.env.AIHUB_CONFIG ?? join(import.meta.dirname, '..', '..', 'aihub.config.json');
const isExplicitConfig = process.env.AIHUB_CONFIG !== undefined;

function stopOnExplicitConfigProblem(problem: string, details: Record<string, unknown>): void {
  if (!isExplicitConfig) {
    return;
  }

  diagnostics.warn('config_fail_closed', { configPath, problem, ...details, action: 'AIHUB_CONFIG is set, so AiHub exits with code 1 instead of falling back to the default story roots' });
  console.error(`AiHub stopped: AIHUB_CONFIG ${configPath} has a problem (${problem}). AiHub never falls back to the default story roots when AIHUB_CONFIG is set.`);
  process.exit(1);
}

function modelPrice(input: number, output: number, cacheRead: number): ModelPrice {
  return { input, output, cacheWrite5m: input * 1.25, cacheWrite1h: input * 2, cacheRead };
}

function geminiPrice(input: number, output: number, cacheRead: number): ModelPrice {
  return { input, output, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead };
}

const defaultConfig: AiHubConfig = {
  storyRoots: [join(homedir(), 'Repos', 'AiHub', '.scratch'), join(homedir(), 'Repos', 'Mcg.Ai', '.scratch')],
  prices: {
    'claude-fable-5-2': modelPrice(8, 40, 0.2),
    'claude-mythos-5-2': modelPrice(8, 40, 0.2),
    'claude-fable-5-1': modelPrice(10, 50, 0.25),
    'claude-mythos-5-1': modelPrice(10, 50, 0.25),
    'claude-fable-5': modelPrice(10, 50, 1),
    'claude-opus-5-5': modelPrice(4, 20, 0.2),
    'claude-opus-5': modelPrice(5, 25, 0.5),
    'claude-opus-4-8': modelPrice(5, 25, 0.5),
    'claude-opus-4-7': modelPrice(5, 25, 0.5),
    'claude-opus-4-6': modelPrice(5, 25, 0.5),
    'claude-sonnet-5-5': modelPrice(2, 10, 0.1),
    'claude-sonnet-5': modelPrice(2, 10, 0.2),
    'claude-sonnet-4-6': modelPrice(3, 15, 0.3),
    'claude-haiku-5-5': modelPrice(0.1, 0.5, 0.01),
    'claude-haiku-4-5': modelPrice(1, 5, 0.1),
    // agy (Gemini) models, standard API rates per million tokens, looked up 2026-12-07 on third-party price
    // lists (licenseware.io, maximem.ai, apidog.com); Google's own page was not reachable, so check
    // ai.google.dev/pricing when a story's agy cost matters. -high and -low are thinking levels of one model
    // and share its price; output includes thinking tokens. Gemini caches implicitly, so there is no cache
    // write charge. gemini-3.8-flash is on an introductory rate until 2026-12-31 and doubles to 1.5/7.5 after.
    'gemini-4-hydrogen-high': geminiPrice(1.5, 7.5, 0.075),
    'gemini-4-hydrogen-low': geminiPrice(1.5, 7.5, 0.075),
    'gemini-3.8-flash-low': geminiPrice(0.75, 3.75, 0.075),
    'gemini-3.8-flash-high': geminiPrice(0.75, 3.75, 0.075),
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStoryRoot(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    win32.isAbsolute(value) &&
    !value.startsWith('\\') &&
    win32.resolve(value) === value &&
    win32.dirname(value) !== win32.parse(value).root
  );
}

function isLedgerFolder(value: unknown): boolean {
  return typeof value === 'string' && value.length <= maximumLedgerFolderLength && win32.isAbsolute(value) && !value.startsWith('\\') && win32.resolve(value) === value;
}

function isTimeZone(value: unknown): boolean {
  if (typeof value !== 'string') {
    return false;
  }

  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function isHubInboxAddressList(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length <= maximumHubInboxListLength &&
    value.every(address => typeof address === 'string' && address.length >= 3 && address.length <= 254 && address.includes('@'))
  );
}

function isHubInboxSettings(value: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }

  return (
    (value.accountAlias === undefined || (typeof value.accountAlias === 'string' && hubInboxAliasPattern.test(value.accountAlias))) &&
    (value.addresses === undefined || isHubInboxAddressList(value.addresses)) &&
    (value.trackerSenders === undefined || isHubInboxAddressList(value.trackerSenders)) &&
    (value.people === undefined || isHubInboxAddressList(value.people))
  );
}

function isHubSlackSettings(value: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }

  return (
    (value.workspaceAlias === undefined || (typeof value.workspaceAlias === 'string' && hubInboxAliasPattern.test(value.workspaceAlias))) &&
    (value.userId === undefined || (typeof value.userId === 'string' && hubSlackUserIdPattern.test(value.userId))) &&
    (value.channels === undefined ||
      (Array.isArray(value.channels) &&
        value.channels.length <= maximumHubSlackChannels &&
        new Set(value.channels).size === value.channels.length &&
        value.channels.every(channelName => typeof channelName === 'string' && hubSlackChannelPattern.test(channelName))))
  );
}

function isStoryIdPattern(value: unknown): boolean {
  if (typeof value !== 'string' || value.length < 1 || value.length > maximumStoryIdPatternLength || quantifiedGroupPattern.test(value)) {
    return false;
  }

  try {
    return !new RegExp(value, 'gi').test('');
  } catch {
    return false;
  }
}

function isHubLinksSettings(value: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }

  return value.storyIdPattern === undefined || isStoryIdPattern(value.storyIdPattern);
}

function isHubBrief(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.isEnabled === 'boolean' &&
    typeof value.time === 'string' &&
    hubTimePattern.test(value.time) &&
    Array.isArray(value.days) &&
    value.days.length > 0 &&
    new Set(value.days).size === value.days.length &&
    value.days.every(day => hubWeekdays.includes(day))
  );
}

function isHubSettings(value: unknown): boolean {
  if (!isRecord(value) || !isRecord(value.workHours)) {
    return false;
  }

  const workHours = value.workHours;
  return (
    (value.inbox === undefined || isHubInboxSettings(value.inbox)) &&
    (value.slack === undefined || isHubSlackSettings(value.slack)) &&
    (value.brief === undefined || isHubBrief(value.brief)) &&
    (value.links === undefined || isHubLinksSettings(value.links)) &&
    (value.connectorCuts === undefined || isRecord(value.connectorCuts)) &&
    (value.ledgerFolder === undefined || value.ledgerFolder === '' || isLedgerFolder(value.ledgerFolder)) &&
    typeof value.isEnabled === 'boolean' &&
    typeof value.intervalMinutes === 'number' &&
    Number.isInteger(value.intervalMinutes) &&
    value.intervalMinutes >= 5 &&
    value.intervalMinutes <= 720 &&
    typeof value.retentionDays === 'number' &&
    Number.isInteger(value.retentionDays) &&
    value.retentionDays >= 1 &&
    value.retentionDays <= 365 &&
    Array.isArray(workHours.days) &&
    workHours.days.length > 0 &&
    new Set(workHours.days).size === workHours.days.length &&
    workHours.days.every(day => hubWeekdays.includes(day)) &&
    typeof workHours.start === 'string' &&
    hubTimePattern.test(workHours.start) &&
    typeof workHours.end === 'string' &&
    hubTimePattern.test(workHours.end) &&
    workHours.start < workHours.end &&
    isTimeZone(workHours.timeZone)
  );
}

export function isConfig(value: unknown): value is AiHubConfig {
  if (!isRecord(value) || !Array.isArray(value.storyRoots) || !isRecord(value.prices)) {
    return false;
  }

  if (!value.storyRoots.every(isStoryRoot)) {
    return false;
  }

  if (Object.keys(value.prices).some(modelId => reservedModelIds.includes(modelId))) {
    return false;
  }

  if (value.slack !== undefined) {
    const slack = value.slack;
    const isSlackValid =
      isRecord(slack) &&
      typeof slack.isEnabled === 'boolean' &&
      typeof slack.target === 'string' &&
      slackTargetPattern.test(slack.target) &&
      typeof slack.delaySeconds === 'number' &&
      Number.isFinite(slack.delaySeconds) &&
      slack.delaySeconds >= 0 &&
      slack.delaySeconds <= maximumSlackDelaySeconds;
    if (!isSlackValid) {
      return false;
    }
  }

  if (value.hub !== undefined && !isHubSettings(value.hub)) {
    return false;
  }

  if (value.remote !== undefined && !isRecord(value.remote)) {
    return false;
  }

  if (value.defaultChatTool !== undefined && value.defaultChatTool !== 'claude' && value.defaultChatTool !== 'agy') {
    return false;
  }

  return Object.values(value.prices).every(
    price => isRecord(price) && priceFields.every(field => typeof price[field] === 'number' && Number.isFinite(price[field]) && price[field] >= 0),
  );
}

export function readSlackSettings(config: AiHubConfig): SlackSettings {
  return config.slack ?? defaultSlackSettings;
}

export function readHubSettings(config: AiHubConfig): HubSettings {
  const hub = config.hub ?? defaultHubSettings;
  return { ...hub, brief: config.hub?.brief ?? defaultHubBrief, slack: readHubSlackSettings(hub) };
}

export function readDefaultChatTool(config: AiHubConfig): ToolName {
  return config.defaultChatTool ?? 'claude';
}

const remoteHostPattern = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.ts\.net$/;
const remoteLoginPattern = /^\S+$/;
let lastRemoteProblem: string | undefined;

export function readRemoteSettings(config: AiHubConfig, deskPort: number): RemoteSettings | undefined {
  const remote: unknown = config.remote;
  if (remote === undefined) {
    return undefined;
  }

  const fields = isRecord(remote) ? remote : {};
  let failingField: string | undefined;
  if (typeof fields.host !== 'string' || !remoteHostPattern.test(fields.host)) {
    failingField = 'host';
  } else if (typeof fields.login !== 'string' || !remoteLoginPattern.test(fields.login)) {
    failingField = 'login';
  } else if (typeof fields.port !== 'number' || !Number.isInteger(fields.port) || fields.port < 1024 || fields.port > 65535 || fields.port === deskPort) {
    failingField = 'port';
  } else if (fields.push !== undefined && !(isRecord(fields.push) && typeof fields.push.isEnabled === 'boolean')) {
    failingField = 'push';
  }

  if (failingField !== undefined) {
    if (lastRemoteProblem !== failingField) {
      lastRemoteProblem = failingField;
      diagnostics.warn('remote_config_invalid', { field: failingField, action: 'the remote block is treated as unset, so no phone listener starts; the rest of the config loads as written' });
    }

    return undefined;
  }

  lastRemoteProblem = undefined;
  return remote as RemoteSettings;
}

export function mergeConfigForSave(body: AiHubConfig, diskConfig: AiHubConfig): AiHubConfig {
  const hub = body.hub === undefined ? diskConfig.hub : { ...body.hub, brief: body.hub.brief ?? diskConfig.hub?.brief, slack: body.hub.slack ?? diskConfig.hub?.slack, ledgerFolder: body.hub.ledgerFolder ?? diskConfig.hub?.ledgerFolder, links: body.hub.links ?? diskConfig.hub?.links, connectorCuts: body.hub.connectorCuts ?? diskConfig.hub?.connectorCuts };
  return { ...body, slack: body.slack ?? diskConfig.slack, hub, remote: diskConfig.remote, defaultChatTool: body.defaultChatTool ?? diskConfig.defaultChatTool };
}

let lastInvalidConnectorCuts: string | undefined;

export function readHubConnectorCuts(settings: HubSettings): Required<HubConnectorCuts> {
  const rawOneTurn: unknown = settings.connectorCuts?.oneTurn;
  if (rawOneTurn === undefined || typeof rawOneTurn === 'boolean') {
    lastInvalidConnectorCuts = undefined;
    return { oneTurn: rawOneTurn ?? true };
  }

  const rawText = JSON.stringify(rawOneTurn);
  if (lastInvalidConnectorCuts !== rawText) {
    lastInvalidConnectorCuts = rawText;
    diagnostics.warn('hub_connector_cuts_invalid', { key: 'oneTurn', value: rawOneTurn, fallback: true, action: 'oneTurn must be true or false, so the default (on) is used' });
  }

  return { oneTurn: true };
}

export function readHubLinksSettings(settings: HubSettings): HubLinksSettings {
  return { storyIdPattern: settings.links?.storyIdPattern };
}

export function readHubInboxSettings(settings: HubSettings): HubInboxSettings {
  return {
    accountAlias: settings.inbox?.accountAlias ?? defaultHubInboxSettings.accountAlias,
    addresses: settings.inbox?.addresses ?? defaultHubInboxSettings.addresses,
    trackerSenders: settings.inbox?.trackerSenders ?? defaultHubInboxSettings.trackerSenders,
    people: settings.inbox?.people ?? defaultHubInboxSettings.people,
  };
}

export function readHubSlackSettings(settings: HubSettings): HubSlackSettings {
  return {
    workspaceAlias: settings.slack?.workspaceAlias ?? defaultHubSlackSettings.workspaceAlias,
    userId: settings.slack?.userId ?? defaultHubSlackSettings.userId,
    channels: settings.slack?.channels ?? [...defaultHubSlackSettings.channels],
  };
}

let lastConfigReadKey: string | undefined;
let cachedConfigRead: { mtimeMs: number; size: number; result: ConfigReadResult } | undefined;

function logConfigReadWhenChanged(level: 'log' | 'warn', result: string, details: Record<string, unknown>, listedValues: string[] = []): void {
  const key = [configPath, result, ...listedValues].join(' | ');
  if (key === lastConfigReadKey) {
    return;
  }

  lastConfigReadKey = key;
  diagnostics[level]('config_read', { configPath, result, ...details });
}

export async function readConfig(): Promise<ConfigReadResult> {
  let configStats: Stats;
  try {
    configStats = await stat(configPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      throw error;
    }

    stopOnExplicitConfigProblem('missing file', {});
    logConfigReadWhenChanged('log', 'missing file, using defaults', {});
    return { config: defaultConfig, isInvalid: false };
  }

  const { mtimeMs, size } = configStats;
  if (cachedConfigRead !== undefined && cachedConfigRead.mtimeMs === mtimeMs && cachedConfigRead.size === size) {
    return cachedConfigRead.result;
  }

  const text = await readFile(configPath, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    stopOnExplicitConfigProblem('invalid JSON', { error: String(error), bytes: text.length });
    logConfigReadWhenChanged('warn', 'invalid JSON, using defaults', { error: String(error), bytes: text.length });
    cachedConfigRead = { mtimeMs, size, result: { config: defaultConfig, isInvalid: true } };
    return cachedConfigRead.result;
  }

  if (!isConfig(parsed)) {
    stopOnExplicitConfigProblem('schema mismatch', { bytes: text.length });
    logConfigReadWhenChanged('warn', 'schema mismatch, using defaults', { bytes: text.length });
    cachedConfigRead = { mtimeMs, size, result: { config: defaultConfig, isInvalid: true } };
    return cachedConfigRead.result;
  }

  logConfigReadWhenChanged('log', 'loaded', { storyRoots: parsed.storyRoots, priceModels: Object.keys(parsed.prices) }, [...parsed.storyRoots, ...Object.keys(parsed.prices)]);
  cachedConfigRead = { mtimeMs, size, result: { config: parsed, isInvalid: false } };
  return cachedConfigRead.result;
}

export async function writeConfig(config: AiHubConfig): Promise<void> {
  const temporaryPath = `${configPath}.${randomUUID()}.tmp`;
  const slack = config.slack === undefined ? undefined : { isEnabled: config.slack.isEnabled, target: config.slack.target, delaySeconds: config.slack.delaySeconds };
  const hub =
    config.hub === undefined
      ? undefined
      : {
          isEnabled: config.hub.isEnabled,
          intervalMinutes: config.hub.intervalMinutes,
          retentionDays: config.hub.retentionDays,
          workHours: { days: config.hub.workHours.days, start: config.hub.workHours.start, end: config.hub.workHours.end, timeZone: config.hub.workHours.timeZone },
          inbox:
            config.hub.inbox === undefined
              ? undefined
              : { accountAlias: config.hub.inbox.accountAlias, addresses: config.hub.inbox.addresses, trackerSenders: config.hub.inbox.trackerSenders, people: config.hub.inbox.people },
          slack:
            config.hub.slack === undefined
              ? undefined
              : { workspaceAlias: config.hub.slack.workspaceAlias, userId: config.hub.slack.userId, channels: config.hub.slack.channels },
          brief: config.hub.brief === undefined ? undefined : { isEnabled: config.hub.brief.isEnabled, time: config.hub.brief.time, days: config.hub.brief.days },
          ledgerFolder: config.hub.ledgerFolder || undefined,
          links: config.hub.links === undefined ? undefined : { storyIdPattern: config.hub.links.storyIdPattern },
          connectorCuts: config.hub.connectorCuts === undefined ? undefined : { oneTurn: config.hub.connectorCuts.oneTurn },
        };
  const hubLog =
    hub === undefined
      ? undefined
      : {
          ...hub,
          inbox:
            hub.inbox === undefined
              ? undefined
              : { accountAlias: hub.inbox.accountAlias, addressCount: hub.inbox.addresses?.length, trackerSenderCount: hub.inbox.trackerSenders?.length, peopleCount: hub.inbox.people?.length },
          slack: hub.slack === undefined ? undefined : { workspaceAlias: hub.slack.workspaceAlias, channelCount: hub.slack.channels?.length },
        };
  await writeFile(temporaryPath, JSON.stringify({ storyRoots: config.storyRoots, prices: config.prices, slack, hub, remote: config.remote, defaultChatTool: config.defaultChatTool }, null, 2));
  await rename(temporaryPath, configPath);
  cachedConfigRead = undefined;
  clearSharedStories();
  diagnostics.log('config_write', { configPath, temporaryPath, storyRoots: config.storyRoots, priceModels: Object.keys(config.prices), slack, hub: hubLog, defaultChatTool: config.defaultChatTool ?? null });
}
