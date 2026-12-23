import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import express from 'express';
import type { ErrorRequestHandler, RequestHandler } from 'express';
import { readRemoteSettings } from './config.ts';
import type { AiHubConfig } from './config.ts';
import { setCallerKind } from './callerKind.ts';
import * as diagnostics from './diagnostics.ts';
import type { DeviceStore } from './deviceStore.ts';
import { createPhoneApi } from './phoneApi.ts';
import type { PhoneDataDeps } from './phoneApi.ts';
import type { Pairing } from './pairing.ts';
import type { PushStore } from './pushStore.ts';
import { createRemoteGate, guardedPathPattern } from './remoteGate.ts';
import { registerRemotePty } from './remotePty.ts';
import type { RemotePtyDeps } from './remotePty.ts';
import { createUnlock } from './unlock.ts';
import { createBuiltFilesHandler, loadBuiltFiles } from './webClient.ts';
import type { WebMode } from './webClient.ts';

interface RemoteListenerOptions {
  config: AiHubConfig;
  webMode: WebMode;
  distFolder: string;
  deskPort: number;
  deviceStore: DeviceStore;
  pairing: Pairing;
  data?: Omit<PhoneDataDeps, 'isUnlocked'>;
  pty?: PhonePtyDeps;
  push?: PushStore;
}

type PhonePtyDeps = Pick<RemotePtyDeps, 'attach' | 'isChatTerminal' | 'readTerminalKind'>;

interface RemoteListener {
  close: () => Promise<void>;
  ready: Promise<boolean>;
}

const slowRouteMilliseconds = 1000;
const heldRoutePattern = /^\/api\/events(\/|$)/;
const htmlTagPattern = /<html(?=[\s>])/i;
const viewportMetaPattern = /<meta\s[^>]*name\s*=\s*["']viewport["'][^>]*>/i;
const viewportContentPattern = /(content\s*=\s*)(["'])([^"']*)\2/i;
const contentSecurityPolicy =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; report-uri /api/csp";

export const markPhoneCaller: RequestHandler = (_request, response, next) => {
  setCallerKind(response, 'phone');
  next();
};

const logSlowRoutes: RequestHandler = (request, response, next) => {
  const startedAt = performance.now();
  response.on('close', () => {
    const milliseconds = performance.now() - startedAt;
    if (milliseconds <= slowRouteMilliseconds || heldRoutePattern.test(request.path)) {
      return;
    }

    diagnostics.warn('remote_route_slow', {
      method: request.method,
      path: request.path,
      status: response.statusCode,
      milliseconds: Math.round(milliseconds),
      slowRouteMilliseconds,
      isFinished: response.writableFinished,
      reason: 'a request on the phone listener ran over a second; isFinished false means the phone closed the connection before the answer was sent',
    });
  });

  next();
};

const addSecurityHeaders: RequestHandler = (request, response, next) => {
  response.set('Content-Security-Policy-Report-Only', contentSecurityPolicy);
  response.set('X-Content-Type-Options', 'nosniff');
  response.set('Referrer-Policy', 'no-referrer');
  response.set('X-Frame-Options', 'DENY');
  response.set('Cross-Origin-Opener-Policy', 'same-origin');
  if (request.path.startsWith('/api/')) {
    response.set('Cache-Control', 'no-store');
  }

  next();
};

const answerErrorAsJson: ErrorRequestHandler = (error, request, response, _next) => {
  const status = typeof error?.status === 'number' && error.status < 500 ? error.status : 500;
  diagnostics.warn('remote_request_failed', { method: request.method, path: request.path, status, errorType: String(error?.type ?? error?.name ?? 'unknown'), reason: status < 500 ? 'the request was refused before any route ran; the body text is never logged' : String(error?.message ?? error).slice(0, 200), action: status < 500 ? 'none needed; the phone sent a bad body' : 'read the stack in the server log', stack: status >= 500 && error instanceof Error ? error.stack : undefined });
  response.status(status).json({ error: status < 500 ? 'bad request' : 'server error' });
};

function transformIndex(html: string): string {
  const withMarker = html.replace(htmlTagPattern, '<html data-remote="1"');
  const viewportMeta = viewportMetaPattern.exec(withMarker)?.[0];
  if (viewportMeta === undefined || !viewportContentPattern.test(viewportMeta)) {
    diagnostics.warn('remote_viewport_meta_missing', { meaning: 'the built index has no viewport meta with a content value, so viewport-fit=cover was not added', action: 'the phone page works but the safe-area padding may not apply on a notched phone; check src/web/index.html' });
    return withMarker;
  }

  const withViewportFit = viewportMeta.replace(viewportContentPattern, (_match, prefix: string, quote: string, content: string) => `${prefix}${quote}${content.includes('viewport-fit') ? content : `${content}, viewport-fit=cover`}${quote}`);
  return withMarker.replace(viewportMeta, withViewportFit);
}

function buildSwAssetsScript(files: Map<string, { etag: string }>): { body: string; fileCount: number; version: string } {
  const shellPaths = [...files.keys()].filter(path => path !== '/sw.js' && path !== '/index.html').sort();
  const version = createHash('sha1').update(shellPaths.map(path => `${path}${files.get(path)?.etag}`).join('\n')).update(files.get('/index.html')?.etag ?? '').digest('hex').slice(0, 16);
  const body = `self.__assets = ${JSON.stringify({ version, files: ['/', ...shellPaths] })};\n`;
  return { body, fileCount: shellPaths.length + 1, version };
}

export function startRemoteListener(options: RemoteListenerOptions): RemoteListener | undefined {
  const settings = readRemoteSettings(options.config, options.deskPort);
  if (settings === undefined) {
    diagnostics.log('remote_listener_not_started', { reason: 'no_config', action: 'add a remote block (host, login, port) to aihub.config.json and restart to enable the phone listener' });
    return undefined;
  }

  if (options.webMode !== 'dist') {
    diagnostics.warn('remote_listener_not_started', { reason: 'web_mode_dev', port: settings.port, action: 'set AIHUB_WEB=dist and run npm run build, then restart; the phone listener never serves the Vite dev server' });
    return undefined;
  }

  const files = loadBuiltFiles(options.distFolder);
  if (files === undefined) {
    diagnostics.warn('remote_listener_not_started', { reason: 'no_build', port: settings.port, distFolder: options.distFolder, action: 'run npm run build, then restart AiHub' });
    return undefined;
  }

  const indexHtml = (files.get('/index.html') as { body: Buffer }).body.toString('utf8');
  if (!htmlTagPattern.test(indexHtml)) {
    diagnostics.warn('remote_listener_not_started', { reason: 'index_marker_missing', port: settings.port, action: 'the built index.html has no html tag to mark as remote; rebuild the web client' });
    return undefined;
  }

  if (!files.has('/sw.js')) {
    diagnostics.warn('remote_sw_missing', { port: settings.port, meaning: 'the build has no sw.js, so the phone cannot install the offline shell and /sw.js answers with the index page', action: 'rebuild the web client with npm run build' });
  }

  const swAssets = buildSwAssetsScript(files);
  diagnostics.log('remote_sw_assets_built', { port: settings.port, version: swAssets.version, fileCount: swAssets.fileCount, meaning: 'the offline shell list was built in memory from the built files; it is never written to the dist folder' });
  const unlock = createUnlock({ deviceStore: options.deviceStore, host: settings.host });
  const data = options.data === undefined ? undefined : { ...options.data, isUnlocked: unlock.isUnlocked };
  const app = express();
  app.disable('x-powered-by');
  app.use(markPhoneCaller);
  app.use(logSlowRoutes);
  app.use(createRemoteGate(settings, options.deviceStore));
  app.use(addSecurityHeaders);
  app.use(express.json({ limit: '64kb' }));
  app.use(createPhoneApi({ readNow: () => Date.now(), pairing: options.pairing, deviceStore: options.deviceStore, data, unlock, push: options.push }));
  app.use((request, response, next) => {
    if (guardedPathPattern.test(request.path)) {
      response.status(404).json({ error: 'No such route' });
      return;
    }

    next();
  });
  app.use((request, response, next) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      next();
      return;
    }

    if (request.path === '/sw-assets.js') {
      response.set('Content-Type', 'text/javascript; charset=utf-8');
      response.set('Cache-Control', 'no-cache');
      response.send(swAssets.body);
      return;
    }

    if (request.path === '/sw.js') {
      response.set('Service-Worker-Allowed', '/');
    }

    next();
  });
  app.use(createBuiltFilesHandler(files, { transformIndex }));
  app.use((_request, response) => {
    response.status(404).json({ error: 'No such route' });
  });
  app.use(answerErrorAsJson);

  const httpServer = createServer(app);
  if (options.pty !== undefined) {
    registerRemotePty(httpServer, { settings, deviceStore: options.deviceStore, ...options.pty, isUnlocked: unlock.isUnlocked });
  }

  const ready = new Promise<boolean>(resolve => {
    httpServer.once('error', (error: NodeJS.ErrnoException) => {
      diagnostics.warn('remote_listener_failed', { port: settings.port, code: error.code, reason: String(error), action: error.code === 'EADDRINUSE' ? 'another program holds the remote port; the desk listener keeps running; change remote.port and restart' : 'the desk listener keeps running; the phone listener is off until restart' });
      resolve(false);
    });
    httpServer.listen(settings.port, '127.0.0.1', () => {
      diagnostics.log('remote_listener_started', { port: settings.port, hostSuffix: 'ts.net', builtFiles: files.size, cspMode: 'report-only', meaning: 'the phone listener accepts local connections; tailscale serve must forward https to this port' });
      resolve(true);
    });
  });

  return {
    ready,
    close: async () => {
      httpServer.closeAllConnections();
      await new Promise<void>(resolve => {
        if (!httpServer.listening) {
          resolve();
          return;
        }

        httpServer.close(() => resolve());
      });
    },
  };
}
