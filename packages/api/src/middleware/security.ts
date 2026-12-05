import type { MiddlewareHandler } from 'hono';
import type { AppEnv } from '../types.js';
import { AuthError } from '../domain/auth/errors.js';
import { effectiveRequestUrl } from '../transport/request.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Headers for the web application: the shell, its assets, and the staff help.
 * This map is the single source of truth for them (the retired Cloudflare
 * Pages `_headers` file carried the same rules). `script-src` and `frame-src`
 * allow the Turnstile widget.
 */
export const WEB_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy':
    "default-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; object-src 'none'; script-src 'self' https://challenges.cloudflare.com; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-src https://challenges.cloudflare.com; font-src 'self'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
};

/**
 * Headers for API responses. The CSP is deliberately restrictive: the API
 * returns JSON only and never needs scripts, frames, or forms.
 */
export const API_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

function isApiPath(pathname: string): boolean {
  return pathname === '/health' || pathname === '/api' || pathname.startsWith('/api/');
}

/**
 * Security headers for every response, chosen by path: the API policy for
 * `/api/*` and `/health`, the web policy for everything else. Headers are set
 * by the app so every install sends the same ones whatever proxy fronts it.
 */
export const securityHeadersMiddleware: MiddlewareHandler<AppEnv> = async (c, next) => {
  await next();
  const url = effectiveRequestUrl(c);
  const headers = isApiPath(url.pathname) ? API_SECURITY_HEADERS : WEB_SECURITY_HEADERS;
  for (const [name, value] of Object.entries(headers)) {
    c.header(name, value);
  }
  if (url.protocol === 'https:') {
    c.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
};

/**
 * Origin check for state-changing requests. SameSite=Strict cookies are the
 * primary CSRF defense; this is the transport-level complement. Non-browser
 * clients without Origin/Sec-Fetch headers are allowed and still need a session.
 */
export const originCheckMiddleware: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (SAFE_METHODS.has(c.req.method)) {
    await next();
    return;
  }

  const origin = c.req.header('Origin');
  const site = c.req.header('Sec-Fetch-Site');
  const allowed = new Set<string>([
    effectiveRequestUrl(c).origin,
    ...c.get('dependencies').authConfig.allowedOrigins,
  ]);

  if (origin !== undefined && !allowed.has(origin)) {
    throw new AuthError(403, 'ORIGIN_NOT_ALLOWED', 'The request origin is not allowed.');
  }
  if (site === 'cross-site' || site === 'same-site') {
    throw new AuthError(403, 'ORIGIN_NOT_ALLOWED', 'The request origin is not allowed.');
  }

  await next();
};
