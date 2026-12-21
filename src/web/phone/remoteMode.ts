const previewStorageKey = 'aihub-phone-preview';
const previewLockedStorageKey = 'aihub-phone-preview-locked';

export function isRemoteMode(): boolean {
  return document.documentElement.dataset.remote === '1';
}

export function isPhonePreview(): boolean {
  return !isRemoteMode() && window.location.hostname === '127.0.0.1' && localStorage.getItem(previewStorageKey) === '1';
}

export function isPhoneShell(): boolean {
  return isRemoteMode() || isPhonePreview();
}

export function isPreviewLocked(): boolean {
  return localStorage.getItem(previewLockedStorageKey) === '1';
}

export function setPreviewLocked(isLocked: boolean): void {
  if (isLocked) {
    localStorage.setItem(previewLockedStorageKey, '1');
    return;
  }

  localStorage.removeItem(previewLockedStorageKey);
}
