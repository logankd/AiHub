import { fetchJsonIfAvailable, postJson, readErrorMessage } from '../../shared/api.ts';
import { showAlert, showConfirm, showForm } from '../../shared/dialog.ts';
import { readStringSet, writeStringSet } from '../../shared/storage.ts';
import { refresh } from './refresh.ts';
import { pickNewChatTool } from './newChatTool.ts';
import { agentsState, lastFolderKey, lastToolKey, recentFoldersKey } from './state.ts';

const maximumRecentFolders = 8;
const noProfilesText = 'no profiles yet';

interface NewChatForm extends Record<string, string> {
  folder: string;
  tool: string;
}

function rememberFolder(folder: string): void {
  const recentFolders = [folder, ...readStringSet(recentFoldersKey)];
  writeStringSet(recentFoldersKey, new Set(recentFolders.slice(0, maximumRecentFolders)));
  localStorage.setItem(lastFolderKey, folder);
}

function listFolderSuggestions(): string[] {
  const hostedChatFolders = agentsState.hostedChatRows.map(chat => chat.cwd);
  const suggestions = new Set([...hostedChatFolders, ...readStringSet(recentFoldersKey)].filter(folder => folder !== ''));
  return [...suggestions].slice(0, maximumRecentFolders);
}

export async function startNewChat(): Promise<void> {
  const shell: { pid?: number; cwd?: string } = (await fetchJsonIfAvailable<{ pid?: number; cwd?: string }>('/api/shell')) ?? {};
  const lastFolder = localStorage.getItem(lastFolderKey) ?? '';
  const defaultFolder = shell.cwd ?? lastFolder;
  console.debug('AiHub new chat: default folder chosen', { defaultFolder, shellPid: shell.pid, shellCwd: shell.cwd, lastFolder, source: shell.cwd === undefined ? 'last folder used (no AiHub shell open)' : 'current directory of the AiHub shell' });
  const config = await fetchJsonIfAvailable<{ defaultChatTool?: unknown }>('/api/config');
  const lastTool = localStorage.getItem(lastToolKey);
  const toolPick = pickNewChatTool(lastTool, config?.defaultChatTool);
  console.debug('AiHub new chat: default tool chosen', { tool: toolPick.tool, source: toolPick.source, lastTool, configTool: config?.defaultChatTool, isConfigAvailable: config !== undefined });
  const form = await showForm<NewChatForm>('New chat', [
    { name: 'folder', label: 'Folder', kind: 'text', value: defaultFolder, suggestions: listFolderSuggestions(), isRequired: true },
    { name: 'profile', label: 'Profile', kind: 'select', options: [noProfilesText], isDisabled: true },
    { name: 'tool', label: 'Tool', kind: 'select', options: ['claude', 'agy'], value: toolPick.tool },
  ], { submitLabel: 'Start chat' });
  if (form === undefined) {
    return;
  }

  const folder = form.folder.trim().replace(/^"(.*)"$/, '$1');
  const tool = form.tool;
  console.debug('AiHub new chat: folder and tool entered', { folder, tool, defaultFolder, isDefaultKept: folder === defaultFolder });
  let response = await postJson('/api/terminals', { cwd: folder, tool });
  if (response.status === 404) {
    const shouldCreate = await showConfirm(`${folder} does not exist. Create it?`, { confirmLabel: 'Create folder' });
    if (!shouldCreate) {
      return;
    }

    response = await postJson('/api/terminals', { cwd: folder, tool, shouldCreate: true });
  }

  if (!response.ok) {
    await showAlert(await readErrorMessage(response));
    return;
  }

  rememberFolder(folder);
  localStorage.setItem(lastToolKey, tool);
  agentsState.selectedPid = (await response.json()).pid;
  await refresh();
}
