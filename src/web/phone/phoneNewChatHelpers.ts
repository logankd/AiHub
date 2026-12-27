const maximumRecentFolders = 8;

export function normalizeFolderInput(rawFolder: string): string {
  return rawFolder.trim().replace(/^"(.*)"$/, '$1').trim();
}

export function labelForFolder(folder: string): string {
  const parts = folder.split(/[\\/]/).filter(part => part !== '');
  return parts[parts.length - 1] ?? folder;
}

export function buildPhoneFolderSuggestions(options: { defaultFolder?: string; serverFolders?: string[]; chatFolders: string[]; recentFolders: string[] }): string[] {
  const candidates = [
    options.defaultFolder ?? '',
    ...(options.serverFolders ?? []),
    ...options.chatFolders,
    ...options.recentFolders,
  ];
  const uniqueFolders = new Set(candidates.map(folder => folder.trim()).filter(folder => folder !== ''));
  return [...uniqueFolders].slice(0, maximumRecentFolders);
}

export function pickPhoneDefaultFolder(options: { serverDefaultFolder?: string; lastFolder: string; chatFolders: string[]; serverFolders?: string[] }): string {
  const candidates = [
    options.serverDefaultFolder ?? '',
    options.lastFolder,
    options.chatFolders[0] ?? '',
    options.serverFolders?.[0] ?? '',
  ];
  for (const candidate of candidates) {
    const trimmed = candidate.trim();
    if (trimmed !== '') {
      return trimmed;
    }
  }

  return '';
}
