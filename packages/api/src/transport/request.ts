import type { Context } from 'hono';
import { type z } from 'zod';
import { IDEMPOTENCY_KEY_PATTERN } from '@taxdesk/shared';
import type { ApiBindings } from '../config.js';
import type { AppEnv } from '../types.js';
import { AuthError } from '../domain/auth/errors.js';
import { parseIfMatch } from './cookies.js';

const CLIENT_IP_PATTERN = /^[0-9a-fA-F:.]{2,64}$/u;

/** A header name the proxy can set: letters, digits, and hyphens only. */
export const CLIENT_IP_HEADER_PATTERN = /^[A-Za-z][A-Za-z0-9-]{0,63}$/u;

/** Hono passes no bindings when a test calls `app.request` without an env. */
function bindingsOf(c: Context<AppEnv>): ApiBindings | undefined {
  const env: ApiBindings | undefined = c.env;
  return env;
}

/**
 * The caller's network address for login throttling. It comes from exactly one
 * place: the header the deployment names in `CLIENT_IP_HEADER` (the one header
 * the trusted proxy sets), or, when none is configured, the socket address the
 * Node server supplies as `REMOTE_ADDRESS`. Every other forwarded-address
 * header (`X-Forwarded-For`, `X-Real-IP`, and any other proxy's) is ignored, so
 * a client cannot choose its own throttle bucket.
 */
export function clientIp(c: Context<AppEnv>): string | undefined {
  const env = bindingsOf(c);
  const headerName = env?.CLIENT_IP_HEADER;
  const candidate =
    typeof headerName === 'string' && headerName.length > 0
      ? c.req.header(headerName)
      : env?.REMOTE_ADDRESS;
  const value = typeof candidate === 'string' ? candidate.trim() : undefined;
  return value !== undefined && CLIENT_IP_PATTERN.test(value) ? value : undefined;
}

/**
 * The URL the browser used. Behind a TLS-terminating proxy the Node server
 * sees `http://`, so when the install's public URL is HTTPS the scheme is
 * taken from it; the host is the request's own.
 */
export function effectiveRequestUrl(c: Context<AppEnv>): URL {
  const url = new URL(c.req.url);
  if (url.protocol === 'http:' && (bindingsOf(c)?.APP_PUBLIC_URL ?? '').startsWith('https://')) {
    url.protocol = 'https:';
  }
  return url;
}

export function requestOrigin(c: Context<AppEnv>): string {
  return effectiveRequestUrl(c).origin;
}

export function publicBaseUrl(c: Context<AppEnv>): string {
  const configured = c.get('dependencies').authConfig.appPublicUrl;
  return configured ?? requestOrigin(c);
}

/** Parses a JSON body with a shared Zod contract and maps failures to 400. */
export async function parseJsonBody<T>(c: Context<AppEnv>, schema: z.ZodType<T>): Promise<T> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new AuthError(400, 'VALIDATION_FAILED', 'Send a valid JSON request body.');
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new AuthError(400, 'VALIDATION_FAILED', 'Check the highlighted fields.', {
      errors: parsed.error.issues.map((issue) => ({
        field: issue.path.length === 0 ? 'body' : issue.path.map(String).join('.'),
        message: issue.message,
      })),
    });
  }
  return parsed.data;
}

export function requireIfMatch(c: Context<AppEnv>): number {
  const header = c.req.header('If-Match');
  if (header === undefined) {
    throw new AuthError(
      428,
      'PRECONDITION_REQUIRED',
      'Send the record version in an If-Match header.',
    );
  }
  const version = parseIfMatch(header);
  if (version === null) {
    throw new AuthError(
      428,
      'PRECONDITION_REQUIRED',
      'The If-Match header is not a valid version.',
    );
  }
  return version;
}

export function setEtag(c: Context<AppEnv>, version: number): void {
  c.header('ETag', `"${String(version)}"`);
}

/**
 * Financial commands require an `Idempotency-Key` header so a network retry
 * returns the original outcome instead of repeating the entry.
 */
export function requireIdempotencyKey(c: Context<AppEnv>): string {
  const header = c.req.header('Idempotency-Key');
  if (header === undefined || header.trim().length === 0) {
    throw new AuthError(
      428,
      'IDEMPOTENCY_KEY_REQUIRED',
      'Send an Idempotency-Key header with this request.',
    );
  }
  const key = header.trim();
  if (!IDEMPOTENCY_KEY_PATTERN.test(key)) {
    throw new AuthError(400, 'VALIDATION_FAILED', 'The Idempotency-Key header is not valid.', {
      errors: [
        {
          field: 'Idempotency-Key',
          message: 'Use 16 to 128 letters, digits, hyphens, or underscores.',
        },
      ],
    });
  }
  return key;
}
