import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { extname, join, relative, sep } from 'node:path';
import type { Express, RequestHandler } from 'express';
import * as diagnostics from './diagnostics.ts';

export type WebMode = 'dev' | 'dist';

interface BuiltFile {
  body: Buffer;
  contentType: string;
  etag: string;
}

interface WebClientOptions {
  mode: WebMode;
  webRoot: string;
  distFolder: string;
  port: number;
  httpServer: Server;
  repoFolder: string;
  cacheDir?: string;
}

export interface WebClient {
  close: () => Promise<void>;
  indexEtag: string | undefined;
}

const maximumDistBytes = 50 * 1024 * 1024;
const contentTypes: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};
const assetPathPattern = /["'(](\/assets\/[^"')\s]+)/g;
const missingBuildPage = '<!doctype html><title>AiHub</title><p>The AiHub web client is not built. Run <code>npm run build</code>, then restart AiHub.</p>';
const startingPage = '<!doctype html><meta http-equiv="refresh" content="1"><title>AiHub</title><p>AiHub is starting&hellip;</p>';

export function readWebMode(value: string | undefined): WebMode {
  if (value === 'dev' || value === 'dist') {
    return value;
  }

  if (value !== undefined) {
    diagnostics.warn('web_mode_unknown', { value, action: 'using dist; AIHUB_WEB accepts dev or dist' });
  }

  return 'dist';
}

export function loadBuiltFiles(distFolder: string): Map<string, BuiltFile> | undefined {
  if (!existsSync(distFolder)) {
    return undefined;
  }

  const files = new Map<string, BuiltFile>();
  const folderStack = [distFolder];
  let totalBytes = 0;
  while (folderStack.length > 0) {
    const folder = folderStack.pop() as string;
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const entryPath = join(folder, entry.name);
      if (entry.isDirectory()) {
        folderStack.push(entryPath);
        continue;
      }

      const body = readFileSync(entryPath);
      totalBytes += body.length;
      if (totalBytes > maximumDistBytes) {
        diagnostics.warn('web_dist_too_large', { distFolder, limitBytes: maximumDistBytes, action: 'the build is treated as missing' });
        return undefined;
      }

      const urlPath = `/${relative(distFolder, entryPath).split(sep).join('/')}`;
      const contentType = contentTypes[extname(entry.name).toLowerCase()] ?? 'application/octet-stream';
      const etag = `"${createHash('sha1').update(body).digest('hex')}"`;
      files.set(urlPath, { body, contentType, etag });
    }
  }

  const indexFile = files.get('/index.html');
  if (indexFile === undefined) {
    return undefined;
  }

  const namedAssets = [...indexFile.body.toString('utf8').matchAll(assetPathPattern)].map(match => match[1]);
  const missingAssets = namedAssets.filter(assetPath => !files.has(assetPath));
  if (missingAssets.length > 0) {
    diagnostics.warn('web_dist_incomplete', { distFolder, missingAssets, action: 'the build is treated as missing; run npm run build' });
    return undefined;
  }

  return files;
}

export function createBuiltFilesHandler(files: Map<string, BuiltFile>, options: { transformIndex?: (html: string) => string }): RequestHandler {
  const indexFile = files.get('/index.html') as BuiltFile;
  const servedIndexFile: BuiltFile =
    options.transformIndex === undefined
      ? indexFile
      : (() => {
          const body = Buffer.from(options.transformIndex(indexFile.body.toString('utf8')), 'utf8');
          return { body, contentType: indexFile.contentType, etag: `"${createHash('sha1').update(body).digest('hex')}"` };
        })();
  return (request, response, next) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      next();
      return;
    }

    const isAsset = request.path.startsWith('/assets/');
    const file = request.path === '/index.html' ? servedIndexFile : (files.get(request.path) ?? servedIndexFile);
    response.set('Content-Type', file.contentType);
    response.set('ETag', file.etag);
    response.set('Cache-Control', isAsset && file !== servedIndexFile ? 'public, max-age=31536000, immutable' : 'no-cache');
    if (request.headers['if-none-match'] === file.etag) {
      response.status(304).end();
      return;
    }

    response.send(file.body);
  };
}

export async function registerWebClient(app: Express, options: WebClientOptions): Promise<WebClient> {
  app.use((request, response, next) => {
    if (/^\/(api\/|mcp)/.test(request.path)) {
      response.status(404).json({ error: 'No such API route' });
      return;
    }

    next();
  });

  if (options.mode === 'dist') {
    const files = loadBuiltFiles(options.distFolder);
    if (files === undefined) {
      diagnostics.warn('web_dist_missing', { distFolder: options.distFolder, action: 'every web page answers 503 until npm run build has run and AiHub is restarted' });
      app.use((request, response, next) => {
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          next();
          return;
        }

        response.status(503).type('html').send(missingBuildPage);
      });
      return { close: async () => {}, indexEtag: undefined };
    }

    const indexFile = files.get('/index.html') as BuiltFile;
    app.use(createBuiltFilesHandler(files, {}));
    diagnostics.log('web_ready', { mode: 'dist', distFolder: options.distFolder, fileCount: files.size, indexBytes: indexFile.body.length, millisecondsSinceProcessStart: Math.round(performance.now()) });
    return { close: async () => {}, indexEtag: indexFile.etag };
  }

  let isViteReady = false;
  app.use((_request, response, next) => {
    if (isViteReady) {
      next();
      return;
    }

    response.status(503).set('Retry-After', '1').type('html').send(startingPage);
  });

  const { createServer } = await import('vite');
  const viteServer = await createServer({
    root: options.webRoot,
    appType: 'spa',
    cacheDir: options.cacheDir ?? join(options.repoFolder, 'node_modules', `.vite-${options.port}`),
    server: { middlewareMode: true, hmr: { server: options.httpServer } },
  });
  app.use(viteServer.middlewares);
  isViteReady = true;
  diagnostics.log('vite_ready', { millisecondsSinceProcessStart: Math.round(performance.now()) });
  return { close: () => viteServer.close(), indexEtag: undefined };
}
