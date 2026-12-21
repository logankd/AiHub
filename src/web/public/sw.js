importScripts('/sw-assets.js');

const assets = self.__assets;
const cachePrefix = 'aihub-shell-';
const cacheName = `${cachePrefix}${assets.version}`;
const guardedPathPattern = /^\/(api|pty)(\/|$)/i;

async function putInCache(request, response) {
  const cache = await caches.open(cacheName);
  await cache.put(request, response);
}

async function answerFromCacheFirst(request) {
  const cached = await caches.match(request);
  if (cached !== undefined) {
    return cached;
  }

  const response = await fetch(request);
  if (response.ok) {
    await putInCache(request, response.clone());
  }

  return response;
}

async function answerFromNetworkFirst(request) {
  try {
    return await fetch(request);
  } catch (error) {
    const cachedRoot = await caches.match('/');
    if (cachedRoot !== undefined) {
      return cachedRoot;
    }

    throw error;
  }
}

async function deleteOlderCaches() {
  const names = await caches.keys();
  const olderNames = names.filter(name => name.startsWith(cachePrefix) && name !== cacheName);
  await Promise.all(olderNames.map(name => caches.delete(name)));
  await self.clients.claim();
}

const genericTitle = 'AiHub needs you';
const bodyByKind = {
  gate: 'A story is waiting for your answer.',
  request: 'An access request is waiting for you.',
  session_lost: 'A session was lost and needs a look.',
};

async function showPushNotification(data) {
  const id = typeof data.id === 'string' ? data.id : '';
  const body = bodyByKind[data.kind] ?? 'Open AiHub to see what is waiting.';
  await self.registration.showNotification(genericTitle, { body, tag: id === '' ? 'aihub-needs' : id, renotify: true, data: { id } });
  if (typeof data.count === 'number' && typeof self.navigator?.setAppBadge === 'function') {
    try {
      if (data.count > 0) {
        await self.navigator.setAppBadge(data.count);
      } else {
        await self.navigator.clearAppBadge();
      }
    } catch (error) {
      console.warn('AiHub worker: the app badge could not be set.', String(error));
    }
  }
}

async function focusOrOpenNeeds(id) {
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  if (windows.length > 0) {
    await windows[0].focus();
    windows[0].postMessage({ type: 'open-need', id });
    return;
  }

  await self.clients.openWindow('/#/needs');
}

self.addEventListener('push', event => {
  let data = {};
  try {
    data = event.data.json();
  } catch (error) {
    data = {};
  }

  if (typeof data !== 'object' || data === null) {
    data = {};
  }

  event.waitUntil(showPushNotification(data));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const id = typeof event.notification.data?.id === 'string' ? event.notification.data.id : '';
  event.waitUntil(focusOrOpenNeeds(id));
});

self.addEventListener('install', event => {
  event.waitUntil(caches.open(cacheName).then(cache => cache.addAll(assets.files)));
});

self.addEventListener('activate', event => {
  event.waitUntil(deleteOlderCaches());
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') {
    return;
  }

  const url = new URL(request.url);
  if (url.origin !== self.location.origin || guardedPathPattern.test(url.pathname)) {
    return;
  }

  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(answerFromCacheFirst(request));
    return;
  }

  if (request.mode === 'navigate') {
    event.respondWith(answerFromNetworkFirst(request));
  }
});
