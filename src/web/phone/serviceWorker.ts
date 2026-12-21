import { isRemoteMode } from './remoteMode.ts';

function describeWhyNotRegistered(): string | undefined {
  if (!import.meta.env.PROD) {
    return 'the page runs from the Vite dev server, so no offline shell is installed';
  }

  if (window.location.protocol !== 'https:') {
    return 'the page is not served over https, and a service worker needs a secure origin';
  }

  if (!isRemoteMode()) {
    return 'the page is not the remote phone page, so only the phone listener installs the offline shell';
  }

  if (!('serviceWorker' in navigator)) {
    return 'this browser has no service worker support';
  }

  return undefined;
}

export function registerServiceWorker(): void {
  const reason = describeWhyNotRegistered();
  if (reason !== undefined) {
    console.info('AiHub phone: the service worker is not registered.', { reason });
    return;
  }

  navigator.serviceWorker.register('/sw.js', { scope: '/' }).then(
    registration => {
      console.info('AiHub phone: the service worker is registered.', { scope: registration.scope });
    },
    error => {
      console.warn('AiHub phone: the service worker could not be registered, so the app works online only.', { reason: String(error) });
    },
  );
}
