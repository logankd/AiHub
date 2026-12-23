import { fetchJson, readErrorMessage } from '../shared/api.ts';
import { readNotificationPermission } from '../notifications.ts';
import { createElement } from '../shared/dom.ts';
import { createEmptyState } from '../shared/emptyState.ts';
import { createSkeleton, createSkeletonClock } from '../shared/skeleton.ts';
import { desktopNotificationsStorageKey } from '../shared/storage.ts';
import { applyTheme, cacheTheme, loadTheme, readCachedTheme } from '../shared/theme.ts';
import type { ThemeChoice } from '../shared/theme.ts';
import type { ConfigView, PriceView, View } from '../shared/types.ts';

const weekdays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const priceFields: { key: keyof PriceView; label: string }[] = [
  { key: 'input', label: 'input' },
  { key: 'output', label: 'output' },
  { key: 'cacheWrite5m', label: 'cache write 5m' },
  { key: 'cacheWrite1h', label: 'cache write 1h' },
  { key: 'cacheRead', label: 'cache read' },
];

const configBannerElement = document.querySelector<HTMLElement>('#config-banner')!;
const installButtonElement = document.querySelector<HTMLButtonElement>('#install-app')!;
const enableNotificationsButtonElement = document.querySelector<HTMLButtonElement>('#enable-notifications')!;

let loadedConfig: ConfigView | undefined;
let isFormDirty = false;
let storyRootsInputElement: HTMLTextAreaElement;
let priceRowsElement: HTMLElement;
let hubEnabledInputElement: HTMLInputElement;
let intervalInputElement: HTMLInputElement;
let retentionInputElement: HTMLInputElement;
let workDayInputElements: HTMLInputElement[];
let workStartInputElement: HTMLInputElement;
let workEndInputElement: HTMLInputElement;
let timeZoneInputElement: HTMLInputElement;
let ledgerFolderInputElement: HTMLInputElement;
let briefEnabledInputElement: HTMLInputElement;
let briefTimeInputElement: HTMLInputElement;
let briefDayInputElements: HTMLInputElement[];
let briefTargetElement: HTMLElement;
let desktopNotificationsInputElement: HTMLInputElement;
let slackEnabledInputElement: HTMLInputElement;
let slackTargetInputElement: HTMLInputElement;
let slackDelayInputElement: HTMLInputElement;
let hubSlackAliasInputElement: HTMLInputElement;
let hubSlackUserInputElement: HTMLInputElement;
let hubSlackChannelsInputElement: HTMLTextAreaElement;
let skeletonElement: HTMLElement | undefined;
const skeletonClock = createSkeletonClock('settings');
let removeSkeleton: (() => void) | undefined;
let saveButtonElement: HTMLButtonElement;
let statusElement: HTMLElement;
let devicesStatusElement: HTMLElement;
let pairButtonElement: HTMLButtonElement;
let pairPanelElement: HTMLElement;
let devicesListElement: HTMLElement;
let pairCountdownTimer: number | undefined;
let themeRadioElements: HTMLInputElement[] = [];
let themeStatusElement: HTMLElement;

function createLabeledInput(labelText: string, type: string, attributes: Record<string, string> = {}): { labelElement: HTMLElement; inputElement: HTMLInputElement } {
  const labelElement = createElement('label', 'settings-field');
  labelElement.append(labelText);
  const inputElement = document.createElement('input');
  inputElement.type = type;
  for (const [name, value] of Object.entries(attributes)) {
    inputElement.setAttribute(name, value);
  }

  labelElement.append(inputElement);
  return { labelElement, inputElement };
}

function createSwitch(labelText: string): { labelElement: HTMLElement; inputElement: HTMLInputElement } {
  const labelElement = createElement('label', 'settings-switch');
  const inputElement = document.createElement('input');
  inputElement.type = 'checkbox';
  labelElement.append(inputElement, labelText);
  return { labelElement, inputElement };
}

function createDayChecks(): { containerElement: HTMLElement; inputElements: HTMLInputElement[] } {
  const containerElement = createElement('div', 'settings-days');
  const inputElements = weekdays.map(day => {
    const dayElement = createSwitch(day);
    dayElement.inputElement.value = day;
    containerElement.append(dayElement.labelElement);
    return dayElement.inputElement;
  });

  return { containerElement, inputElements };
}

function createSection(title: string): HTMLElement {
  const sectionElement = createElement('fieldset', 'settings-section');
  sectionElement.append(createElement('legend', '', title));
  return sectionElement;
}

function addPriceRow(modelId: string, price: PriceView | undefined): void {
  const rowElement = createElement('div', 'price-row');
  const modelIdInputElement = document.createElement('input');
  modelIdInputElement.type = 'text';
  modelIdInputElement.className = 'price-model';
  modelIdInputElement.placeholder = 'model id';
  modelIdInputElement.value = modelId;
  rowElement.append(modelIdInputElement);
  for (const field of priceFields) {
    const valueInputElement = document.createElement('input');
    valueInputElement.type = 'number';
    valueInputElement.step = 'any';
    valueInputElement.min = '0';
    valueInputElement.className = 'price-value';
    valueInputElement.dataset.field = field.key;
    valueInputElement.title = field.label;
    valueInputElement.placeholder = field.label;
    valueInputElement.value = price === undefined ? '' : String(price[field.key]);
    rowElement.append(valueInputElement);
  }

  const removeButtonElement = createElement('button', 'price-remove ghost-button', 'remove') as HTMLButtonElement;
  removeButtonElement.type = 'button';
  removeButtonElement.addEventListener('click', () => {
    isFormDirty = true;
    rowElement.remove();
  });
  rowElement.append(removeButtonElement);
  priceRowsElement.append(rowElement);
}

function updateBriefTarget(): void {
  briefTargetElement.textContent = `Sent to ${slackTargetInputElement.value.trim()} only when Slack direct messages are enabled below.`;
}

function fillForm(config: ConfigView): void {
  const brief = config.hub.brief;
  storyRootsInputElement.value = config.storyRoots.join('\n');
  priceRowsElement.replaceChildren();
  for (const [modelId, price] of Object.entries(config.prices)) {
    addPriceRow(modelId, price);
  }

  hubEnabledInputElement.checked = config.hub.isEnabled;
  intervalInputElement.value = String(config.hub.intervalMinutes);
  retentionInputElement.value = String(config.hub.retentionDays);
  for (const dayInputElement of workDayInputElements) {
    dayInputElement.checked = config.hub.workHours.days.includes(dayInputElement.value);
  }

  workStartInputElement.value = config.hub.workHours.start;
  workEndInputElement.value = config.hub.workHours.end;
  timeZoneInputElement.value = config.hub.workHours.timeZone;
  ledgerFolderInputElement.value = config.hub.ledgerFolder ?? '';
  briefEnabledInputElement.checked = brief.isEnabled;
  briefTimeInputElement.value = brief.time;
  for (const dayInputElement of briefDayInputElements) {
    dayInputElement.checked = brief.days.includes(dayInputElement.value);
  }

  slackEnabledInputElement.checked = config.slack.isEnabled;
  slackTargetInputElement.value = config.slack.target;
  slackDelayInputElement.value = String(config.slack.delaySeconds);
  const hubSlack = config.hub.slack;
  hubSlackAliasInputElement.value = hubSlack?.workspaceAlias ?? '';
  hubSlackUserInputElement.value = hubSlack?.userId ?? '';
  hubSlackChannelsInputElement.value = (hubSlack?.channels ?? []).join('\n');
  hubSlackAliasInputElement.disabled = hubSlack === undefined;
  hubSlackUserInputElement.disabled = hubSlack === undefined;
  hubSlackChannelsInputElement.disabled = hubSlack === undefined;
  desktopNotificationsInputElement.checked = localStorage.getItem(desktopNotificationsStorageKey) !== 'false';
  configBannerElement.hidden = !config.isInvalid;
  updateBriefTarget();
}

async function loadConfig(): Promise<ConfigView> {
  const config = await fetchJson<ConfigView>('/api/config');
  loadedConfig = config;
  fillForm(config);
  isFormDirty = false;
  saveButtonElement.disabled = false;
  return config;
}

function readPrices(): { prices?: Record<string, PriceView>; error?: string } {
  const prices: Record<string, PriceView> = {};
  const rowElements = [...priceRowsElement.querySelectorAll<HTMLElement>('.price-row')];
  for (const [rowIndex, rowElement] of rowElements.entries()) {
    const rowName = `Price row ${rowIndex + 1}`;
    const modelId = rowElement.querySelector<HTMLInputElement>('.price-model')!.value.trim();
    if (modelId === '') {
      return { error: `${rowName}: the model id is blank` };
    }

    if (modelId in prices) {
      return { error: `${rowName} (${modelId}): the model id is listed twice` };
    }

    const price: PriceView = { input: 0, output: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0 };
    for (const field of priceFields) {
      const text = rowElement.querySelector<HTMLInputElement>(`[data-field="${field.key}"]`)!.value.trim();
      const value = Number(text);
      if (text === '' || !Number.isFinite(value) || value < 0) {
        return { error: `${rowName} (${modelId}): ${field.label} must be a number of 0 or more` };
      }

      price[field.key] = value;
    }

    prices[modelId] = price;
  }

  return { prices };
}

function readCheckedDays(dayInputElements: HTMLInputElement[]): string[] {
  return dayInputElements.filter(dayInputElement => dayInputElement.checked).map(dayInputElement => dayInputElement.value);
}

function readHubSlack(): { workspaceAlias: string; userId: string; channels: string[] } {
  const channels = hubSlackChannelsInputElement.value
    .split(/\r?\n/)
    .map(channel => channel.trim().replace(/^#/, ''))
    .filter(channel => channel !== '');
  return { workspaceAlias: hubSlackAliasInputElement.value.trim(), userId: hubSlackUserInputElement.value.trim(), channels };
}

async function saveConfig(): Promise<void> {
  const { prices, error } = readPrices();
  if (prices === undefined) {
    statusElement.textContent = error!;
    return;
  }

  const storyRoots = storyRootsInputElement.value
    .split(/\r?\n/)
    .map(storyRoot => storyRoot.trim())
    .filter(storyRoot => storyRoot !== '');
  const hub = {
    isEnabled: hubEnabledInputElement.checked,
    intervalMinutes: Number(intervalInputElement.value),
    retentionDays: Number(retentionInputElement.value),
    workHours: { days: readCheckedDays(workDayInputElements), start: workStartInputElement.value, end: workEndInputElement.value, timeZone: timeZoneInputElement.value.trim() },
    inbox: loadedConfig!.hub.inbox,
    slack: loadedConfig!.hub.slack === undefined ? undefined : readHubSlack(),
    brief: { isEnabled: briefEnabledInputElement.checked, time: briefTimeInputElement.value, days: readCheckedDays(briefDayInputElements) },
    ledgerFolder: ledgerFolderInputElement.value.trim(),
  };
  const slack = { isEnabled: slackEnabledInputElement.checked, target: slackTargetInputElement.value.trim(), delaySeconds: Number(slackDelayInputElement.value) };
  const response = await fetch('/api/config', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ storyRoots, prices, slack, hub }) });
  if (!response.ok) {
    statusElement.textContent = await readErrorMessage(response);
    return;
  }

  const savedConfig = await loadConfig();
  statusElement.textContent = savedConfig.hub.slack === undefined ? 'Saved, but the Slack section needs the restarted AiHub' : 'Saved';
}

async function submitSettings(): Promise<void> {
  if (saveButtonElement.disabled) {
    return;
  }

  saveButtonElement.disabled = true;
  try {
    await saveConfig();
  } catch (error) {
    statusElement.textContent = `The settings could not be saved: ${String(error)}`;
  } finally {
    saveButtonElement.disabled = loadedConfig === undefined;
  }
}

interface RemoteStatusView {
  isConfigured: boolean;
  isListening: boolean;
  reason?: string;
  host?: string;
  notifyChannel?: string;
  pushSubscriptions?: number;
}

interface RemoteDeviceView {
  id: string;
  label: string;
  expiresAt: string;
  lastSeenAt: string;
}

interface PairStartView {
  code: string;
  url: string;
  qrDataUrl?: string;
  expiresAt: string;
}

function clearPairPanel(): void {
  if (pairCountdownTimer !== undefined) {
    window.clearInterval(pairCountdownTimer);
    pairCountdownTimer = undefined;
  }

  pairPanelElement.replaceChildren();
  pairPanelElement.hidden = true;
}

function showPairPanel(pairing: PairStartView): void {
  clearPairPanel();
  const countdownElement = createElement('div', 'settings-note');
  const expiresAt = Date.parse(pairing.expiresAt);
  const updateCountdown = (): void => {
    const secondsLeft = Math.ceil((expiresAt - Date.now()) / 1000);
    if (secondsLeft <= 0) {
      clearPairPanel();
      return;
    }

    countdownElement.textContent = `Valid for ${Math.floor(secondsLeft / 60)}:${String(secondsLeft % 60).padStart(2, '0')}`;
  };
  if (pairing.qrDataUrl !== undefined) {
    const qrElement = document.createElement('img');
    qrElement.src = pairing.qrDataUrl;
    qrElement.alt = 'QR code that pairs a phone';
    qrElement.className = 'devices-qr';
    pairPanelElement.append(qrElement);
  }

  pairPanelElement.append(createElement('div', 'devices-code', pairing.code), createElement('div', 'settings-note', 'Scan the QR code with the phone, or paste this code into the pair page. It works once.'), countdownElement);
  pairPanelElement.hidden = false;
  updateCountdown();
  pairCountdownTimer = window.setInterval(updateCountdown, 1000);
}

function renderDevices(devices: RemoteDeviceView[]): void {
  devicesListElement.replaceChildren();
  if (devices.length === 0) {
    devicesListElement.append(createElement('div', 'settings-note', 'No phone is paired yet.'));
    return;
  }

  for (const device of devices) {
    const rowElement = createElement('div', 'devices-row');
    rowElement.append(createElement('span', 'devices-label', device.label), createElement('span', 'settings-note', `last seen ${new Date(device.lastSeenAt).toLocaleString()}, expires ${new Date(device.expiresAt).toLocaleDateString()}`));
    const revokeButtonElement = createElement('button', '', 'Revoke') as HTMLButtonElement;
    revokeButtonElement.type = 'button';
    revokeButtonElement.addEventListener('click', () => {
      revokeButtonElement.disabled = true;
      fetch(`/api/remote/devices/${encodeURIComponent(device.id)}`, { method: 'DELETE' }).then(() => refreshDevices()).catch(error => {
        devicesStatusElement.textContent = `The device could not be revoked: ${String(error)}`;
      });
    });
    rowElement.append(revokeButtonElement);
    devicesListElement.append(rowElement);
  }
}

async function refreshDevices(): Promise<void> {
  try {
    const statusResponse = await fetch('/api/remote/status');
    const isJson = (statusResponse.headers.get('content-type') ?? '').includes('application/json');
    if (statusResponse.status === 404 || !isJson) {
      devicesStatusElement.textContent = 'Restart AiHub to use phone access.';
      pairButtonElement.hidden = true;
      devicesListElement.replaceChildren();
      return;
    }

    const status = await statusResponse.json() as RemoteStatusView;
    pairButtonElement.hidden = !status.isListening;
    devicesStatusElement.textContent = status.isListening ? `Phone listener is on for ${status.host}.` : status.isConfigured ? `Phone listener is off (${status.reason ?? 'unknown'}). Set AIHUB_WEB=dist, build the web client and restart AiHub.` : 'Phone access is not set up: add a remote block (host, login, port) to aihub.config.json and restart AiHub.';
    devicesStatusElement.append(createElement('div', 'devices-notify', status.notifyChannel === 'push' ? `Notifications: push to ${status.pushSubscriptions ?? 0} device(s)` : 'Notifications: Slack DM (no phone subscribed)'));
    const devicesResponse = await fetch('/api/remote/devices');
    renderDevices(devicesResponse.ok ? (await devicesResponse.json() as { devices: RemoteDeviceView[] }).devices : []);
  } catch (error) {
    devicesStatusElement.textContent = `The phone access status could not be read: ${String(error)}`;
  }
}

function buildDevicesSection(): HTMLElement {
  const devicesSection = createSection('Devices');
  devicesStatusElement = createElement('div', 'settings-note');
  pairButtonElement = createElement('button', '', 'Pair a phone') as HTMLButtonElement;
  pairButtonElement.type = 'button';
  pairButtonElement.hidden = true;
  pairButtonElement.addEventListener('click', () => {
    pairButtonElement.disabled = true;
    fetch('/api/pair/start', { method: 'POST' })
      .then(async response => {
        if (!response.ok) {
          devicesStatusElement.textContent = `Pairing could not start: ${await readErrorMessage(response)}`;
          return;
        }

        showPairPanel(await response.json() as PairStartView);
      })
      .catch(error => {
        devicesStatusElement.textContent = `Pairing could not start: ${String(error)}`;
      })
      .finally(() => {
        pairButtonElement.disabled = false;
      });
  });
  pairPanelElement = createElement('div', 'devices-pair');
  pairPanelElement.hidden = true;
  devicesListElement = createElement('div', 'devices-list');
  devicesSection.append(devicesStatusElement, pairButtonElement, pairPanelElement, devicesListElement);
  return devicesSection;
}

function selectThemeRadio(value: ThemeChoice): void {
  for (const radioElement of themeRadioElements) {
    radioElement.checked = radioElement.value === value;
  }
}

async function saveTheme(value: ThemeChoice): Promise<void> {
  applyTheme(value);
  cacheTheme(value);
  const fallbackMessage = 'Saved on this device. AiHub needs a restart to keep it for the phone.';
  try {
    const response = await fetch('/api/ui/theme', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ theme: value }) });
    const body: unknown = await response.json();
    if (!response.ok || typeof body !== 'object' || body === null || (body as { theme?: unknown }).theme !== value) {
      console.warn('AiHub settings: the theme PUT was not accepted, so the choice stays on this device only', { status: response.status, value });
      themeStatusElement.textContent = fallbackMessage;
      return;
    }

    themeStatusElement.textContent = '';
  } catch (error) {
    console.warn('AiHub settings: the theme PUT failed, so the choice stays on this device only', { value, failure: String(error) });
    themeStatusElement.textContent = fallbackMessage;
  }
}

function buildThemeSection(): HTMLElement {
  const themeSection = createSection('Theme');
  const choices: { value: ThemeChoice; label: string }[] = [{ value: 'system', label: 'System' }, { value: 'light', label: 'Light' }, { value: 'dark', label: 'Dark' }];
  themeRadioElements = choices.map(choice => {
    const labelElement = createElement('label', 'settings-switch');
    const radioElement = document.createElement('input');
    radioElement.type = 'radio';
    radioElement.name = 'theme';
    radioElement.value = choice.value;
    radioElement.addEventListener('change', () => void saveTheme(choice.value));
    labelElement.append(radioElement, choice.label);
    themeSection.append(labelElement);
    return radioElement;
  });
  selectThemeRadio(readCachedTheme());
  themeStatusElement = createElement('div', 'settings-note');
  themeSection.append(themeStatusElement);
  themeSection.addEventListener('input', inputEvent => inputEvent.stopPropagation());
  return themeSection;
}

function buildForm(): HTMLFormElement {
  const formElement = document.createElement('form');
  formElement.id = 'settings-form';
  formElement.noValidate = true;

  const rootsSection = createSection('Story roots');
  const rootsLabelElement = createElement('label', 'settings-field');
  rootsLabelElement.append('One folder per line');
  storyRootsInputElement = document.createElement('textarea');
  storyRootsInputElement.rows = 3;
  rootsLabelElement.append(storyRootsInputElement);
  rootsSection.append(rootsLabelElement);

  const pricesSection = createSection('Prices, USD per Mtok');
  const priceHeaderElement = createElement('div', 'price-row price-header');
  priceHeaderElement.append(createElement('span', '', 'model id'), ...priceFields.map(field => createElement('span', '', field.label)), createElement('span', ''));
  priceRowsElement = createElement('div', 'price-rows');
  const addModelButtonElement = createElement('button', '', 'add model') as HTMLButtonElement;
  addModelButtonElement.type = 'button';
  addModelButtonElement.addEventListener('click', () => {
    isFormDirty = true;
    addPriceRow('', undefined);
  });
  pricesSection.append(priceHeaderElement, priceRowsElement, addModelButtonElement);

  const hubSection = createSection('Hub');
  const hubEnabled = createSwitch('Hub on (calendar, mail and Slack refresh)');
  hubEnabledInputElement = hubEnabled.inputElement;
  const sourcesElement = createElement('div', 'settings-note', 'Sources: Calendar, Gmail and Slack follow the Hub switch; they have no switch of their own yet.');
  const interval = createLabeledInput('Refresh interval in minutes, 5 to 720', 'number', { min: '5', max: '720' });
  intervalInputElement = interval.inputElement;
  const retention = createLabeledInput('Keep items for days, 1 to 365', 'number', { min: '1', max: '365' });
  retentionInputElement = retention.inputElement;
  const workDays = createDayChecks();
  workDayInputElements = workDays.inputElements;
  const workStart = createLabeledInput('Work hours start', 'time');
  workStartInputElement = workStart.inputElement;
  const workEnd = createLabeledInput('Work hours end', 'time');
  workEndInputElement = workEnd.inputElement;
  const timeZone = createLabeledInput('Time zone (IANA name)', 'text');
  timeZoneInputElement = timeZone.inputElement;
  const ledgerFolder = createLabeledInput('Feature lists folder (absolute path; empty uses the first story root)', 'text');
  ledgerFolderInputElement = ledgerFolder.inputElement;
  hubSection.append(hubEnabled.labelElement, sourcesElement, interval.labelElement, retention.labelElement, createElement('div', 'settings-note', 'Work days'), workDays.containerElement, workStart.labelElement, workEnd.labelElement, timeZone.labelElement, ledgerFolder.labelElement);

  const slackSection = createSection('Slack');
  const hubSlackAlias = createLabeledInput('Workspace alias (lowercase letters and digits)', 'text');
  hubSlackAliasInputElement = hubSlackAlias.inputElement;
  const hubSlackUser = createLabeledInput('Your Slack user id', 'text');
  hubSlackUserInputElement = hubSlackUser.inputElement;
  const hubSlackChannelsLabelElement = createElement('label', 'settings-field');
  hubSlackChannelsLabelElement.append('Channels to follow, one name per line, at most 10');
  hubSlackChannelsInputElement = document.createElement('textarea');
  hubSlackChannelsInputElement.rows = 3;
  hubSlackChannelsLabelElement.append(hubSlackChannelsInputElement);
  slackSection.append(hubSlackAlias.labelElement, hubSlackUser.labelElement, hubSlackChannelsLabelElement, createElement('div', 'settings-note', 'Read-only: AiHub lists mentions, direct messages, your threads and these channels, and never sends to Slack from here.'));

  const briefSection = createSection('Daily brief');
  const briefEnabled = createSwitch('Send the daily brief');
  briefEnabledInputElement = briefEnabled.inputElement;
  const briefTime = createLabeledInput('Time (in the work hours time zone)', 'time');
  briefTimeInputElement = briefTime.inputElement;
  const briefDays = createDayChecks();
  briefDayInputElements = briefDays.inputElements;
  briefTargetElement = createElement('div', 'settings-note');
  briefSection.append(briefEnabled.labelElement, briefTime.labelElement, briefDays.containerElement, briefTargetElement);

  const notificationsSection = createSection('Notifications');
  const desktopNotifications = createSwitch('Desktop notifications');
  desktopNotificationsInputElement = desktopNotifications.inputElement;
  desktopNotificationsInputElement.addEventListener('change', () => localStorage.setItem(desktopNotificationsStorageKey, String(desktopNotificationsInputElement.checked)));
  const slackEnabled = createSwitch('Send Slack direct messages for gates left open');
  slackEnabledInputElement = slackEnabled.inputElement;
  const slackTarget = createLabeledInput('Slack target (user or channel id)', 'text');
  slackTargetInputElement = slackTarget.inputElement;
  slackTargetInputElement.addEventListener('input', updateBriefTarget);
  const slackDelay = createLabeledInput('Slack delay in seconds, 0 to 3600', 'number', { min: '0', max: '3600' });
  slackDelayInputElement = slackDelay.inputElement;
  notificationsSection.append(desktopNotifications.labelElement, enableNotificationsButtonElement, installButtonElement, slackEnabled.labelElement, slackTarget.labelElement, slackDelay.labelElement);

  const profilesSection = createSection('Profiles');
  profilesSection.append(createEmptyState({ title: 'Profiles', text: 'No profiles yet: arrives with profiles (V1-V4)' }));

  saveButtonElement = createElement('button', '', 'Save settings') as HTMLButtonElement;
  saveButtonElement.type = 'submit';
  saveButtonElement.disabled = true;
  statusElement = createElement('span', 'settings-status');
  const saveRowElement = createElement('div', 'settings-save');
  saveRowElement.append(saveButtonElement, statusElement);

  formElement.append(buildThemeSection(), rootsSection, pricesSection, hubSection, slackSection, briefSection, notificationsSection, buildDevicesSection(), profilesSection, saveRowElement);
  formElement.addEventListener('input', () => {
    isFormDirty = true;
  });
  formElement.addEventListener('submit', submitEvent => {
    submitEvent.preventDefault();
    void submitSettings();
  });
  return formElement;
}

export const settingsView: View = {
  route: 'settings',
  mount(sectionElement) {
    const formElement = buildForm();
    formElement.hidden = true;
    skeletonElement = createSkeleton(6, 'settings');
    removeSkeleton = () => {
      skeletonElement?.remove();
      skeletonElement = undefined;
      formElement.hidden = false;
      skeletonClock.clear();
    };
    sectionElement.append(skeletonElement, formElement);
  },
  show() {
    skeletonClock.start();
    enableNotificationsButtonElement.hidden = readNotificationPermission() !== 'default';
    void refreshDevices();
    void loadTheme().then(selectThemeRadio);
    if (isFormDirty) {
      return;
    }

    loadConfig().catch(error => {
      statusElement.textContent = `The settings could not be loaded: ${String(error)}`;
    }).finally(() => {
      removeSkeleton?.();
    });
  },
  hide() {
    clearPairPanel();
  },
};
