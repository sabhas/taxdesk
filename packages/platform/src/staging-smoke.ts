import { randomUUID } from 'node:crypto';
import { AppInfoSchema, HealthSchema, ProblemDetailsSchema } from '@taxdesk/shared';
import type { CheckResult } from './contracts.js';

export interface StagingSmokeOptions {
  readonly baseUrl: string;
  readonly fetchImpl?: typeof fetch;
  readonly requestId?: string;
  readonly expectedReleaseVersion?: string;
  /** The environment the install must report; defaults to `staging`. */
  readonly expectedEnvironment?: 'staging' | 'production';
  /** Defaults to true; localhost is exempt so the check can be exercised locally. */
  readonly requireHttps?: boolean;
}

export interface StagingSmokeResult {
  readonly check: 'staging-smoke';
  readonly ok: boolean;
  readonly checks: readonly CheckResult[];
  readonly failed: readonly string[];
  readonly releaseVersion?: string;
}

const SENSITIVE_MARKERS =
  /(?:postgres(?:ql)?:\/\/|password\s*[:=]|secret\s*[:=]|authorization:\s*bearer|api[_-]?key\s*[:=])/i;

interface FetchedResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
}

function check(id: string, passed: boolean, detail: string): CheckResult {
  return { id, passed, detail };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function isLocalHost(hostname: string): boolean {
  return (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '[::1]' ||
    hostname === '::1'
  );
}

async function get(
  fetchImpl: typeof fetch,
  url: string,
  requestId: string,
  accept = 'application/json',
): Promise<FetchedResponse> {
  const response = await fetchImpl(url, {
    method: 'GET',
    headers: {
      Accept: accept,
      'X-Request-Id': requestId,
    },
    // A redirect is itself the answer for the signed-out help check.
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
  });
  return {
    status: response.status,
    headers: response.headers,
    text: await response.text(),
  };
}

/** Headers every web response from an install must carry (TD-008). */
const REQUIRED_WEB_HEADERS: readonly (readonly [string, (value: string) => boolean])[] = [
  ['content-security-policy', (value) => value.includes("frame-ancestors 'none'")],
  ['x-frame-options', (value) => value.toUpperCase() === 'DENY'],
  ['x-content-type-options', (value) => value.toLowerCase() === 'nosniff'],
  ['referrer-policy', (value) => value.length > 0],
];

function isAppShell(response: FetchedResponse): boolean {
  return (
    response.status === 200 &&
    response.headers.get('content-type')?.startsWith('text/html') === true &&
    response.text.includes('id="root"')
  );
}

/**
 * Verifies a running self-hosted install (ADR 0018) through its public URL:
 * one origin serves the web app, the API and the staff help.
 *
 * The check covers health, app info, the Problem Details error contract,
 * request-ID propagation, secret-free responses, the web app shell and its
 * client-route fallback, the security headers, HSTS over HTTPS, and that the
 * staff help is not served to a signed-out visitor. It never prints a response
 * body: failures include only a check ID and a safe detail.
 */
export async function runStagingSmoke(options: StagingSmokeOptions): Promise<StagingSmokeResult> {
  const checks: CheckResult[] = [];
  let base: URL;
  try {
    base = new URL(options.baseUrl);
  } catch {
    return {
      check: 'staging-smoke',
      ok: false,
      checks: [check('BASE_URL_VALID', false, 'The install URL is not a valid URL.')],
      failed: ['BASE_URL_VALID'],
    };
  }

  const httpsOk =
    options.requireHttps === false || base.protocol === 'https:' || isLocalHost(base.hostname);
  checks.push(
    check(
      'BASE_URL_HTTPS',
      httpsOk,
      httpsOk ? 'The install uses HTTPS.' : 'The install must use HTTPS.',
    ),
  );

  if (!httpsOk) {
    const failed = checks.filter((entry) => !entry.passed).map((entry) => entry.id);
    return { check: 'staging-smoke', ok: false, checks, failed };
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const environment = options.expectedEnvironment ?? 'staging';
  const requestId = options.requestId ?? `staging-smoke-${randomUUID()}`;
  const baseUrl = base.toString().replace(/\/$/, '');

  try {
    const healthResponse = await get(fetchImpl, `${baseUrl}/health`, requestId);
    checks.push(
      check(
        'HEALTH_STATUS',
        healthResponse.status === 200,
        healthResponse.status === 200 ? 'Health returned 200.' : 'Health did not return 200.',
      ),
    );
    checks.push(
      check(
        'HEALTH_CONTENT_TYPE',
        healthResponse.headers.get('content-type')?.startsWith('application/json') === true,
        'Health must return application/json.',
      ),
    );
    checks.push(
      check(
        'HEALTH_CACHE_CONTROL',
        healthResponse.headers.get('cache-control') === 'no-store',
        'Health must return Cache-Control: no-store.',
      ),
    );

    const healthBody = parseJson(healthResponse.text);
    const healthParsed = HealthSchema.safeParse(healthBody);
    checks.push(
      check(
        'HEALTH_CONTRACT',
        healthParsed.success,
        healthParsed.success ? 'Health matches the shared contract.' : 'Health payload is invalid.',
      ),
    );

    if (healthParsed.success) {
      checks.push(
        check(
          'HEALTH_ENVIRONMENT',
          healthParsed.data.environment === environment,
          healthParsed.data.environment === environment
            ? `Health reports the ${environment} environment.`
            : `Health does not report the ${environment} environment.`,
        ),
      );
      checks.push(
        check(
          'REQUEST_ID_ECHO',
          healthParsed.data.requestId === requestId &&
            healthResponse.headers.get('x-request-id') === requestId,
          'The request ID is echoed in the header and body.',
        ),
      );
      checks.push(
        check(
          'RELEASE_VERSION',
          options.expectedReleaseVersion === undefined ||
            healthParsed.data.releaseVersion === options.expectedReleaseVersion,
          options.expectedReleaseVersion === undefined
            ? 'No expected release version was supplied.'
            : 'Health reports the expected release version.',
        ),
      );
    }

    checks.push(
      check(
        'HEALTH_SECRET_FREE',
        !SENSITIVE_MARKERS.test(healthResponse.text),
        'Health response contains no connection or secret markers.',
      ),
    );

    const appInfoResponse = await get(fetchImpl, `${baseUrl}/api/v1/app-info`, requestId);
    const appInfoParsed = AppInfoSchema.safeParse(parseJson(appInfoResponse.text));
    checks.push(
      check(
        'APP_INFO_STATUS',
        appInfoResponse.status === 200,
        appInfoResponse.status === 200 ? 'App info returned 200.' : 'App info did not return 200.',
      ),
    );
    const appInfoContractOk =
      appInfoParsed.success &&
      appInfoParsed.data.name === 'TaxDesk API' &&
      appInfoParsed.data.environment === environment;
    // Name the actual mismatch. Reporting "payload is invalid" for a wrong
    // environment sent the first staging investigation looking at the contract
    // instead of at the route that built it.
    let appInfoDetail = `App info matches the ${environment} contract.`;
    if (!appInfoParsed.success) {
      appInfoDetail = 'App info does not match the shared contract.';
    } else if (appInfoParsed.data.name !== 'TaxDesk API') {
      appInfoDetail = 'App info reports a different service name.';
    } else if (appInfoParsed.data.environment !== environment) {
      appInfoDetail = `App info reports the ${appInfoParsed.data.environment} environment instead of ${environment}.`;
    }
    checks.push(check('APP_INFO_CONTRACT', appInfoContractOk, appInfoDetail));
    checks.push(
      check(
        'APP_INFO_SECRET_FREE',
        !SENSITIVE_MARKERS.test(appInfoResponse.text),
        'App info response contains no connection or secret markers.',
      ),
    );

    const notFoundResponse = await get(
      fetchImpl,
      `${baseUrl}/api/v1/ci-smoke-not-found`,
      requestId,
    );
    const notFoundParsed = ProblemDetailsSchema.safeParse(parseJson(notFoundResponse.text));
    checks.push(
      check(
        'PROBLEM_DETAILS_STATUS',
        notFoundResponse.status === 404,
        notFoundResponse.status === 404
          ? 'Unknown routes return 404.'
          : 'Unknown routes did not return 404.',
      ),
    );
    checks.push(
      check(
        'PROBLEM_DETAILS_CONTENT_TYPE',
        notFoundResponse.headers.get('content-type')?.startsWith('application/problem+json') ===
          true,
        'Unknown routes must return application/problem+json.',
      ),
    );
    checks.push(
      check(
        'PROBLEM_DETAILS_CONTRACT',
        notFoundParsed.success && notFoundParsed.data.requestId === requestId,
        notFoundParsed.success && notFoundParsed.data.requestId === requestId
          ? 'Problem Details matches the shared contract and request ID.'
          : 'Problem Details payload or request ID is invalid.',
      ),
    );

    const shellResponse = await get(fetchImpl, `${baseUrl}/`, requestId, 'text/html');
    checks.push(
      check(
        'WEB_SHELL',
        isAppShell(shellResponse),
        isAppShell(shellResponse)
          ? 'The web app shell is served from the same origin.'
          : 'The web app shell was not served from the same origin.',
      ),
    );
    const missingHeaders = REQUIRED_WEB_HEADERS.filter(
      ([name, valid]) => !valid(shellResponse.headers.get(name) ?? ''),
    ).map(([name]) => name);
    checks.push(
      check(
        'WEB_SECURITY_HEADERS',
        missingHeaders.length === 0,
        missingHeaders.length === 0
          ? 'The web app sends its security headers.'
          : `The web app is missing security headers: ${missingHeaders.join(', ')}.`,
      ),
    );
    if (base.protocol === 'https:') {
      const hsts = shellResponse.headers.get('strict-transport-security') ?? '';
      checks.push(
        check(
          'WEB_HSTS',
          /max-age=\d{7,}/.test(hsts),
          'The web app sends Strict-Transport-Security over HTTPS.',
        ),
      );
    }

    const routeResponse = await get(fetchImpl, `${baseUrl}/clients`, requestId, 'text/html');
    checks.push(
      check(
        'WEB_ROUTE_FALLBACK',
        isAppShell(routeResponse),
        isAppShell(routeResponse)
          ? 'Client-side routes fall back to the app shell.'
          : 'A client-side route did not return the app shell.',
      ),
    );

    const helpResponse = await get(fetchImpl, `${baseUrl}/help/`, requestId, 'text/html');
    const helpGated =
      (helpResponse.status === 303 || helpResponse.status === 302) &&
      (helpResponse.headers.get('location') ?? '').includes('returnTo=');
    checks.push(
      check(
        'HELP_REQUIRES_SESSION',
        helpGated,
        helpGated
          ? 'The staff help redirects a signed-out visitor to sign in.'
          : 'The staff help did not redirect a signed-out visitor to sign in.',
      ),
    );

    const releaseVersion = healthParsed.success ? healthParsed.data.releaseVersion : undefined;
    const failed = checks.filter((entry) => !entry.passed).map((entry) => entry.id);
    return {
      check: 'staging-smoke',
      ok: failed.length === 0,
      checks,
      failed,
      ...(releaseVersion === undefined ? {} : { releaseVersion }),
    };
  } catch {
    const failed = [
      ...checks.filter((entry) => !entry.passed).map((entry) => entry.id),
      'SMOKE_REQUEST_FAILED',
    ];
    return {
      check: 'staging-smoke',
      ok: false,
      checks: [
        ...checks,
        check('SMOKE_REQUEST_FAILED', false, 'A request to the install did not complete.'),
      ],
      failed,
    };
  }
}
