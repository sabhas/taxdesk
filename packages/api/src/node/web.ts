import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import type { Context, Hono } from 'hono';
import type { AppEnv } from '../types.js';

const SESSION_PATH = '/api/v1/auth/session';

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
};

function isHelpPath(pathname: string): boolean {
  return pathname === '/help' || pathname.startsWith('/help/');
}

function isApiPath(pathname: string): boolean {
  return pathname === '/health' || pathname === '/api' || pathname.startsWith('/api/');
}

/**
 * Resolves a URL path to a file inside `root`, or `undefined` for anything that
 * would leave it (`..`, encoded separators, NUL bytes).
 */
export function resolveInside(root: string, urlPath: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return undefined;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) {
    return undefined;
  }
  // `..` is refused outright: normalizing first would quietly collapse it.
  if (decoded.split('/').includes('..')) {
    return undefined;
  }
  const base = resolve(root);
  const target = resolve(join(base, normalize(decoded)));
  return target === base || target.startsWith(base + sep) ? target : undefined;
}

async function readFileIfPresent(path: string): Promise<Buffer | undefined> {
  try {
    if (!(await stat(path)).isFile()) {
      return undefined;
    }
    return await readFile(path);
  } catch {
    return undefined;
  }
}

function fileResponse(path: string, body: Buffer, method: string, cache: string): Response {
  return new Response(method === 'HEAD' ? null : new Uint8Array(body), {
    status: 200,
    headers: {
      'Content-Type': CONTENT_TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream',
      'Content-Length': String(body.length),
      'Cache-Control': cache,
    },
  });
}

/** Help is per-user content: never stored by a shared cache, revalidated each visit. */
function privateNoCache(response: Response): Response {
  const result = new Response(response.body, response);
  result.headers.set('Cache-Control', 'private, no-cache');
  result.headers.set('Vary', 'Cookie');
  return result;
}

function helpUnavailable(): Response {
  return privateNoCache(
    new Response(
      '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Help unavailable · TaxDesk</title></head>' +
        '<body><main><h1>Help is temporarily unavailable</h1>' +
        '<p>TaxDesk could not confirm your sign-in. Please try again in a moment.</p>' +
        '<p><a href="/">Back to TaxDesk</a></p></main></body></html>',
      { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Retry-After': '30' } },
    ),
  );
}

/**
 * TD-806 on Node: the same behavior the Pages Function had. Each request asks
 * the API whether the session cookie is valid (the browser's claim is never
 * trusted). A signed-out visitor goes to sign-in with a `returnTo`; an API
 * failure fails closed with 503.
 */
async function sessionVerdict(
  app: Hono<AppEnv>,
  c: Context<AppEnv>,
): Promise<'signed-in' | 'signed-out' | 'unavailable'> {
  const headers = new Headers({ Accept: 'application/json' });
  const cookie = c.req.header('Cookie');
  if (cookie !== undefined) {
    headers.set('Cookie', cookie);
  }
  try {
    const session = await app.fetch(
      new Request(new URL(SESSION_PATH, c.req.url), { method: 'GET', headers }),
      c.env,
    );
    if (session.status === 401 || session.status === 403) {
      return 'signed-out';
    }
    return session.ok ? 'signed-in' : 'unavailable';
  } catch {
    return 'unavailable';
  }
}

export interface WebRoutesOptions {
  /** The built web app (`packages/web/dist`). */
  readonly distDir: string;
}

/**
 * Serves the built web app from the API's own origin: static assets, the
 * client-side-route fallback to the app shell, and the session-gated staff
 * help at `/help/`. Register after the API routes; `/api/*` and `/health` are
 * never answered here, so an unknown API path stays a JSON 404.
 */
export function registerWebRoutes(app: Hono<AppEnv>, options: WebRoutesOptions): void {
  const distDir = resolve(options.distDir);

  app.on(['GET', 'HEAD'], '*', async (c, next) => {
    const { pathname, search } = new URL(c.req.url);
    if (isApiPath(pathname)) {
      await next();
      return;
    }

    if (isHelpPath(pathname)) {
      const verdict = await sessionVerdict(app, c);
      if (verdict === 'unavailable') {
        return helpUnavailable();
      }
      if (verdict === 'signed-out') {
        const signIn = new URL('/', c.req.url);
        signIn.searchParams.set('returnTo', pathname + search);
        return privateNoCache(
          new Response(null, {
            status: 303,
            headers: { Location: signIn.pathname + signIn.search },
          }),
        );
      }
      if (pathname === '/help') {
        return privateNoCache(new Response(null, { status: 308, headers: { Location: '/help/' } }));
      }
      const relative = pathname.endsWith('/') ? `${pathname}index.html` : pathname;
      const file = resolveInside(distDir, relative);
      const body = file === undefined ? undefined : await readFileIfPresent(file);
      if (file === undefined || body === undefined) {
        return privateNoCache(
          new Response('Help page not found.', {
            status: 404,
            headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          }),
        );
      }
      return privateNoCache(fileResponse(file, body, c.req.method, 'private, no-cache'));
    }

    const file = resolveInside(distDir, pathname === '/' ? '/index.html' : pathname);
    if (file !== undefined) {
      const body = await readFileIfPresent(file);
      if (body !== undefined) {
        // Vite fingerprints everything under /assets, so it can be cached for good.
        const cache = pathname.startsWith('/assets/')
          ? 'public, max-age=31536000, immutable'
          : 'no-cache';
        return fileResponse(file, body, c.req.method, cache);
      }
    }

    // A path with a file extension that does not exist is a missing file, not a
    // client-side route.
    if (extname(pathname) !== '') {
      return c.text('Not found.', 404);
    }
    const shell = join(distDir, 'index.html');
    const shellBody = await readFileIfPresent(shell);
    if (shellBody === undefined) {
      return c.text('The web application is not built.', 503);
    }
    return fileResponse(shell, shellBody, c.req.method, 'no-cache');
  });
}
