import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { promisify } from 'node:util';
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib';

const gzipAsync = promisify(gzip);
const brotliAsync = promisify(brotliCompress);

import {
  handleBuildingsRequest,
  handleConfigRequest,
  handleGeocodeRequest,
  handleReverseRequest,
  handleRoutesRequest,
  handleWeatherRequest,
  jsonResponse,
} from './engine.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.join(__dirname, '..', 'dist');
const PORT = Number(process.env.PORT ?? 3456);

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function toWebRequest(req: http.IncomingMessage, url: URL, signal?: AbortSignal): Request {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (Array.isArray(v)) {
      for (const item of v) headers.append(k, item);
    } else if (v !== undefined) {
      headers.set(k, v);
    }
  }
  return new Request(url.toString(), {
    method: req.method ?? 'GET',
    headers,
    signal,
  });
}

const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'SAMEORIGIN',
};

const STATIC_404_EXTS = new Set([
  '.js',
  '.mjs',
  '.css',
  '.map',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.svg',
  '.ico',
  '.json',
  '.webmanifest',
  '.woff',
  '.woff2',
]);

async function sendCompressed(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  status: number,
  headersObj: Record<string, string>,
  body: Buffer
): Promise<void> {
  const mergedHeaders = { ...SECURITY_HEADERS, ...headersObj };
  const ct = (mergedHeaders['content-type'] ?? mergedHeaders['Content-Type'] ?? '').toLowerCase();
  const compressible =
    body.byteLength >= 1024 &&
    (ct.includes('json') ||
      ct.includes('javascript') ||
      ct.includes('text/') ||
      ct.includes('svg') ||
      ct.includes('manifest'));
  const acceptEnc = String(req.headers['accept-encoding'] ?? '').toLowerCase();

  if (compressible && acceptEnc.includes('br')) {
    const out = await brotliAsync(body, {
      params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
    });
    res.writeHead(status, { ...mergedHeaders, 'Content-Encoding': 'br', Vary: 'Accept-Encoding' });
    res.end(out);
    return;
  }
  if (compressible && acceptEnc.includes('gzip')) {
    const out = await gzipAsync(body, { level: 5 });
    res.writeHead(status, { ...mergedHeaders, 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' });
    res.end(out);
    return;
  }

  res.writeHead(status, mergedHeaders);
  res.end(body);
}

async function writeWebResponse(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  response: Response
): Promise<void> {
  const headersObj: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headersObj[key] = value;
  });
  const body = Buffer.from(await response.arrayBuffer());
  await sendCompressed(req, res, response.status, headersObj, body);
}

async function handleApi(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
  const ac = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) ac.abort();
  };
  req.on('close', onClose);
  try {
    const webReq = toWebRequest(req, url, ac.signal);
    let response: Response;

    switch (url.pathname) {
      case '/api/config':
        response = await handleConfigRequest(webReq);
        break;
      case '/api/weather':
        response = await handleWeatherRequest(webReq);
        break;
      case '/api/geocode':
        response = await handleGeocodeRequest(webReq);
        break;
      case '/api/reverse':
        response = await handleReverseRequest(webReq);
        break;
      case '/api/buildings':
        response = await handleBuildingsRequest(webReq);
        break;
      case '/api/routes':
        response = await handleRoutesRequest(webReq);
        break;
      default:
        response = jsonResponse({ error: 'Not found' }, 404);
        break;
    }

    if (res.destroyed || res.writableEnded || ac.signal.aborted) return;
    await writeWebResponse(req, res, response);
  } catch (err) {
    if (res.destroyed || res.writableEnded || ac.signal.aborted) return;
    console.error('[API Error]', url.pathname, err);
    await writeWebResponse(req, res, jsonResponse({ error: 'Erreur interne du serveur' }, 500));
  } finally {
    req.off('close', onClose);
  }
}

async function handleStatic(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  pathname: string
): Promise<void> {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400);
    res.end('Bad Request');
    return;
  }
  if (decoded.includes('\0')) {
    res.writeHead(400);
    res.end('Bad Request');
    return;
  }

  const rel = decoded === '/' ? '/index.html' : decoded;
  const resolved = path.resolve(DIST_DIR, '.' + rel);
  if (resolved !== DIST_DIR && !resolved.startsWith(DIST_DIR + path.sep)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  try {
    const st = await fs.stat(resolved);
    if (!st.isFile()) throw new Error('Not a file');
    const content = await fs.readFile(resolved);
    const ext = path.extname(resolved);
    const cacheControl = rel.startsWith('/assets/')
      ? 'public, max-age=31536000, immutable'
      : 'no-cache';
    await sendCompressed(
      req,
      res,
      200,
      {
        'Content-Type': MIME[ext] ?? 'application/octet-stream',
        'Cache-Control': cacheControl,
      },
      content
    );
  } catch {
    // Missing asset or static file must return 404 (never index.html in 200, which breaks PWA/module chunks)
    const ext = path.extname(rel).toLowerCase();
    if (rel.startsWith('/assets/') || STATIC_404_EXTS.has(ext)) {
      res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    try {
      const indexHtml = await fs.readFile(path.join(DIST_DIR, 'index.html'));
      await sendCompressed(
        req,
        res,
        200,
        { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' },
        indexHtml
      );
    } catch {
      res.writeHead(404, SECURITY_HEADERS);
      res.end('Build not found — run npm run build');
    }
  }
}

function getLocalLanIp(): string | null {
  const ifaces = os.networkInterfaces();
  for (const list of Object.values(ifaces)) {
    for (const info of list ?? []) {
      if (info.family === 'IPv4' && !info.internal) return info.address;
    }
  }
  return null;
}

function main(): void {
  const server = http.createServer((req, res) => {
    const method = req.method ?? 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' });
      res.end('Method Not Allowed');
      return;
    }

    let url: URL;
    try {
      url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    } catch {
      res.writeHead(400);
      res.end('Bad Request');
      return;
    }

    if (url.pathname.startsWith('/api/')) {
      void handleApi(req, res, url);
    } else {
      void handleStatic(req, res, url.pathname);
    }
  });

  server.listen(PORT, '0.0.0.0', () => {
    const lan = getLocalLanIp();
    console.log('\n🦎  Lézarde — Mode Multi-villes par tuiles (bâtiments z=15 / réseau z=14)');
    console.log(`   Local : http://localhost:${PORT}`);
    if (lan) console.log(`   Mobile (Wi-Fi) : http://${lan}:${PORT}`);
    console.log('');
  });
}

main();
