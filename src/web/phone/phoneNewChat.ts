import { fetchJsonIfAvailable, postJson, readErrorMessage } from '../shared/api.ts';
import { showAlert, showConfirm, showCustom } from '../shared/dialog.ts';
import { createElement } from '../shared/dom.ts';
import { readStringSet, writeStringSet } from '../shared/storage.ts';
import type { HostedChatRow } from '../shared/types.ts';
import { pickNewChatTool } from '../views/agents/newChatTool.ts';
import { lastFolderKey, lastToolKey, recentFoldersKey } from '../views/agents/state.ts';
import { loadFeeds } from './live.ts';
import { buildPhoneFolderSuggestions, labelForFolder, normalizeFolderInput, pickPhoneDefaultFolder } from './phoneNewChatHelpers.ts';
import { isRemoteMode } from './remoteMode.ts';
import { getUnlockState, refreshUnlock, unlockWithPassword } from './unlockClient.ts';

const maximumRecentFolders = 8;
const folderDatalistId = 'phone-new-chat-folders';
const chatTools: readonly ('claude' | 'agy')[] = ['claude', 'agy'];

interface TerminalDefaultsResponse {
  defaultFolder?: string;
  defaultChatTool?: unknown;
  folders?: string[];
}

interface PhoneNewChatChoice {
  folder: string;
  tool: string;
}

let isFlowActive = false;

function rememberFolder(folder: string): void {
  const recentFolders = [folder, ...readStringSet(recentFoldersKey)];
  writeStringSet(recentFoldersKey, new Set(recentFolders.slice(0, maximumRecentFolders)));
  localStorage.setItem(lastFolderKey, folder);
}

function showSetupPasswordNotice(): Promise<void> {
  return showCustom<void>((dialogElement, finish) => {
    const titleElement = createElement('div', 'dialog-title', 'Password required');
    const textElement = createElement('div', 'dialog-text', 'Set a password in More to start a new chat from your phone.');
    const cancelButton = createElement('button', 'dialog-cancel ghost-button', 'Cancel') as HTMLButtonElement;
    cancelButton.type = 'button';
    cancelButton.addEventListener('click', () => finish());
    const openMoreButton = createElement('button', 'dialog-ok pill-button is-primary', 'Open More') as HTMLButtonElement;
    openMoreButton.type = 'button';
    openMoreButton.addEventListener('click', () => {
      finish();
      window.location.hash = '#/more';
    });
    const actionsElement = createElement('div', 'dialog-actions');
    actionsElement.append(cancelButton, openMoreButton);
    dialogElement.append(titleElement, textElement, actionsElement);
  }, undefined);
}

function showUnlockDialog(): Promise<boolean> {
  return showCustom<boolean>((dialogElement, finish) => {
    const formElement = document.createElement('form');
    formElement.className = 'dialog-form';
    const titleElement = createElement('div', 'dialog-title', 'Unlock to start a chat');
    const passwordInput = document.createElement('input');
    passwordInput.type = 'password';
    passwordInput.className = 'phone-password-input';
    passwordInput.placeholder = 'Password';
    passwordInput.autocomplete = 'current-password';
    passwordInput.required = true;
    const fieldElement = createElement('label', 'dialog-field', 'Password');
    fieldElement.append(passwordInput);
    const errorElement = createElement('div', 'phone-dialog-error');
    errorElement.hidden = true;
    const cancelButton = createElement('button', 'dialog-cancel ghost-button', 'Cancel') as HTMLButtonElement;
    cancelButton.type = 'button';
    cancelButton.addEventListener('click', () => finish(false));
    const unlockButton = createElement('button', 'dialog-ok pill-button is-primary', 'Unlock') as HTMLButtonElement;
    unlockButton.type = 'submit';
    const actionsElement = createElement('div', 'dialog-actions');
    actionsElement.append(cancelButton, unlockButton);
    formElement.append(titleElement, fieldElement, errorElement, actionsElement);
    formElement.addEventListener('submit', async submitEvent => {
      submitEvent.preventDefault();
      unlockButton.disabled = true;
      errorElement.hidden = true;
      const errorText = await unlockWithPassword(passwordInput.value);
      unlockButton.disabled = false;
      if (errorText !== '') {
        errorElement.textContent = errorText;
        errorElement.hidden = false;
        passwordInput.focus();
        return;
      }

      finish(true);
    });
    dialogElement.append(formElement);
  }, false);
}

async function ensureUnlocked(): Promise<boolean> {
  let state = getUnlockState();
  if (state.isUnlocked) {
    return true;
  }

  state = await refreshUnlock();
  if (state.isUnlocked) {
    return true;
  }

  if (!state.hasPassword) {
    await showSetupPasswordNotice();
    return false;
  }

  return await showUnlockDialog();
}

async function loadDefaults(): Promise<TerminalDefaultsResponse> {
  const defaults = await fetchJsonIfAvailable<TerminalDefaultsResponse>('/api/terminals/defaults');
  if (defaults !== undefined) {
    return defaults;
  }

  if (isRemoteMode()) {
    return {};
  }

  const [shell, config] = await Promise.all([
    fetchJsonIfAvailable<{ cwd?: string }>('/api/shell'),
    fetchJsonIfAvailable<{ defaultChatTool?: unknown }>('/api/config'),
  ]);
  return {
    defaultFolder: shell?.cwd ?? '',
    defaultChatTool: config?.defaultChatTool,
    folders: shell?.cwd === undefined ? [] : [shell.cwd],
  };
}

function showPhoneNewChatDialog(defaultFolder: string, suggestions: string[], defaultTool: 'claude' | 'agy'): Promise<PhoneNewChatChoice | undefined> {
  return showCustom<PhoneNewChatChoice | undefined>((dialogElement, finish) => {
    const formElement = document.createElement('form');
    formElement.className = 'dialog-form';
    formElement.append(createElement('div', 'dialog-title', 'New chat'));

    const folderInput = document.createElement('input');
    folderInput.type = 'text';
    folderInput.value = defaultFolder;
    folderInput.required = true;
    folderInput.autocomplete = 'off';
    folderInput.autocapitalize = 'off';
    folderInput.spellcheck = false;
    folderInput.placeholder = 'C:\\Users\\...';
    if (suggestions.length > 0) {
      folderInput.setAttribute('list', folderDatalistId);
    }

    const folderLabel = createElement('label', 'dialog-field', 'Folder');
    folderLabel.append(folderInput);
    formElement.append(folderLabel);

    if (suggestions.length > 0) {
      const datalistElement = document.createElement('datalist');
      datalistElement.id = folderDatalistId;
      for (const suggestion of suggestions) {
        const optionElement = document.createElement('option');
        optionElement.value = suggestion;
        datalistElement.append(optionElement);
      }

      formElement.append(datalistElement);

      const chipsElement = createElement('div', 'phone-folder-chips');
      const chipButtons: HTMLButtonElement[] = [];
      const syncChipSelection = () => {
        const currentFolder = normalizeFolderInput(folderInput.value);
        for (const chipButton of chipButtons) {
          chipButton.classList.toggle('is-selected', chipButton.dataset.folder === currentFolder);
        }
      };

      for (const suggestion of suggestions) {
        const chipButton = createElement('button', 'pill-button phone-folder-chip', labelForFolder(suggestion)) as HTMLButtonElement;
        chipButton.type = 'button';
        chipButton.dataset.folder = suggestion;
        chipButton.title = suggestion;
        chipButton.setAttribute('aria-label', suggestion);
        chipButton.addEventListener('click', () => {
          folderInput.value = suggestion;
          syncChipSelection();
        });
        chipButtons.push(chipButton);
        chipsElement.append(chipButton);
      }

      folderInput.addEventListener('input', syncChipSelection);
      syncChipSelection();
      formElement.append(chipsElement);
    }

    const toolSelect = document.createElement('select');
    for (const toolName of chatTools) {
      const optionElement = document.createElement('option');
      optionElement.value = toolName;
      optionElement.textContent = toolName;
      toolSelect.append(optionElement);
    }

    toolSelect.value = defaultTool;
    const toolLabel = createElement('label', 'dialog-field', 'Tool');
    toolLabel.append(toolSelect);
    formElement.append(toolLabel);

    const cancelButton = createElement('button', 'dialog-cancel ghost-button', 'Cancel') as HTMLButtonElement;
    cancelButton.type = 'button';
    cancelButton.addEventListener('click', () => finish(undefined));
    const submitButton = createElement('button', 'dialog-ok pill-button is-primary', 'Start chat') as HTMLButtonElement;
    submitButton.type = 'submit';
    const actionsElement = createElement('div', 'dialog-actions');
    actionsElement.append(cancelButton, submitButton);
    formElement.append(actionsElement);

    formElement.addEventListener('submit', submitEvent => {
      submitEvent.preventDefault();
      finish({ folder: folderInput.value, tool: toolSelect.value });
    });
    dialogElement.append(formElement);
  }, undefined);
}

export async function startPhoneNewChat(chats: HostedChatRow[]): Promise<void> {
  if (isFlowActive) {
    return;
  }

  isFlowActive = true;
  try {
    if (!(await ensureUnlocked())) {
      return;
    }

    const defaults = await loadDefaults();
    const chatFolders = chats.map(chat => chat.cwd);
    const recentFolders = [...readStringSet(recentFoldersKey)];
    const defaultFolder = pickPhoneDefaultFolder({
      serverDefaultFolder: defaults.defaultFolder,
      lastFolder: localStorage.getItem(lastFolderKey) ?? '',
      chatFolders,
      serverFolders: defaults.folders,
    });
    const suggestions = buildPhoneFolderSuggestions({
      defaultFolder,
      serverFolders: defaults.folders,
      chatFolders,
      recentFolders,
    });
    const toolPick = pickNewChatTool(localStorage.getItem(lastToolKey), defaults.defaultChatTool);
    const choice = await showPhoneNewChatDialog(defaultFolder, suggestions, toolPick.tool);
    if (choice === undefined) {
      return;
    }

    const folder = normalizeFolderInput(choice.folder);
    const tool = choice.tool;
    let response = await postJson('/api/terminals', { cwd: folder, tool });
    if (response.status === 404) {
      const shouldCreate = await showConfirm(`${folder} does not exist. Create it?`, { confirmLabel: 'Create folder' });
      if (!shouldCreate) {
        return;
      }

      response = await postJson('/api/terminals', { cwd: folder, tool, shouldCreate: true });
    }

    if (response.status === 403) {
      const message = await readErrorMessage(response);
      if (message === 'remote_terminal_needs_unlock') {
        await refreshUnlock();
        await showAlert('Your phone locked before the chat could start. Unlock and try again.');
        return;
      }

      await showAlert(message);
      return;
    }

    if (!response.ok) {
      await showAlert(await readErrorMessage(response));
      return;
    }

    const body = await response.json() as { pid?: number };
    rememberFolder(folder);
    localStorage.setItem(lastToolKey, tool);
    await loadFeeds();
    if (typeof body.pid === 'number') {
      window.location.hash = `#/agents/${body.pid}`;
    }
  } finally {
    isFlowActive = false;
  }
}
