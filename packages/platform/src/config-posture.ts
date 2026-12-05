import { parse } from 'yaml';
import type { CheckResult } from './contracts.js';
import { secretsWithheldFrom, type SettingConsumer } from './install/settings.js';
import { scanText } from './secret-scan.js';

/** The committed install bundle files `ci:config-posture` reads (ADR 0018). */
export interface InstallConfigSources {
  /** `deploy/compose.yml`. */
  readonly composeYaml: string;
  /** `deploy/taxdesk.env.example`. */
  readonly envExample: string;
  /** `deploy/caddy/Caddyfile`. */
  readonly caddyfile: string;
}

export interface InstallConfigReport {
  readonly check: 'config-posture';
  readonly ok: boolean;
  readonly checks: readonly CheckResult[];
  readonly failed: readonly string[];
}

type Mapping = Record<string, unknown>;

interface ServiceView {
  readonly name: string;
  readonly definition: Mapping;
  readonly image: string;
}

/** The variable every install pins its TaxDesk image with (`taxdesk upgrade` changes it). */
const IMAGE_VARIABLE = 'TAXDESK_IMAGE';

/** The TaxDesk services whose secrets are scoped (TD-015), by Compose service name. */
const SCOPED_SERVICES: readonly SettingConsumer[] = ['app', 'backup'];

/** Names whose value is a credential or key and must never appear in the example. */
const SECRET_NAME = /(?:KEY|SECRET|PASSWORD|PASSPHRASE|TOKEN|CREDENTIAL)/i;

/** Placeholder forms the example may use for a secret: empty or `<...>`. */
const PLACEHOLDER = /^<[^<>]*>$/;

function check(id: string, passed: boolean, okDetail: string, failDetail: string): CheckResult {
  return { id, passed, detail: passed ? okDetail : failDetail };
}

function isMapping(value: unknown): value is Mapping {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A YAML value as text: scalars as written, mappings and lists as JSON. */
function text(value: unknown): string {
  if (value === undefined || value === null) {
    return '';
  }
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return value.toString();
  }
  return JSON.stringify(value);
}

function asStrings(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map(text);
  }
  return value === undefined || value === null ? [] : [text(value)];
}

/** A service's networks, whether written as a list or a mapping. */
function serviceNetworks(definition: Mapping): string[] {
  const networks = definition['networks'];
  if (Array.isArray(networks)) {
    return networks.map(String);
  }
  return isMapping(networks) ? Object.keys(networks) : [];
}

/** A service's environment as name → value, whether written as a list or a mapping. */
function serviceEnvironment(definition: Mapping): Map<string, string> {
  const environment = definition['environment'];
  const result = new Map<string, string>();
  if (Array.isArray(environment)) {
    for (const entry of environment.map(String)) {
      const separator = entry.indexOf('=');
      if (separator > 0) {
        result.set(entry.slice(0, separator), entry.slice(separator + 1));
      }
    }
  } else if (isMapping(environment)) {
    for (const [name, value] of Object.entries(environment)) {
      result.set(name, text(value));
    }
  }
  return result;
}

/**
 * Every variable Compose interpolates: `$VAR`, `${VAR}`, `${VAR:-default}`,
 * `${VAR:?error}` and friends. `$$` is a literal dollar sign and is skipped.
 */
export function composeVariables(text: string): Map<string, { readonly hasDefault: boolean }> {
  const result = new Map<string, { hasDefault: boolean }>();
  const pattern =
    /\$(\$)|\$\{([A-Za-z_][A-Za-z0-9_]*)((?::?[-?+])[^}]*)?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;
  for (const match of text.matchAll(pattern)) {
    if (match[1] !== undefined) {
      continue;
    }
    const name = match[2] ?? match[4];
    if (name === undefined) {
      continue;
    }
    const modifier = match[3] ?? '';
    const hasDefault = /^:?-/.test(modifier);
    const previous = result.get(name);
    // A variable counts as defaulted only if every use supplies a default.
    result.set(name, { hasDefault: (previous?.hasDefault ?? true) && hasDefault });
  }
  return result;
}

/** `NAME=value` assignments in an env file, including commented-out `# NAME=` examples. */
export function envAssignments(text: string): Map<string, { value: string; commented: boolean }> {
  const result = new Map<string, { value: string; commented: boolean }>();
  for (const line of text.split('\n')) {
    const match = /^\s*(#\s*)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (match?.[2] === undefined) {
      continue;
    }
    const commented = match[1] !== undefined;
    if (commented && result.has(match[2])) {
      continue;
    }
    result.set(match[2], { value: (match[3] ?? '').trim(), commented });
  }
  return result;
}

/** Caddy `header_up` directives that set (not remove) a header from the client address. */
export function caddyClientIpHeaders(caddyfile: string): string[] {
  const headers: string[] = [];
  for (const line of caddyfile.split('\n')) {
    const code = line.replace(/(^|\s)#.*$/, '$1').trim();
    const match = /^header_up\s+([+]?)([A-Za-z0-9-]+)\s+(.+)$/.exec(code);
    if (match?.[2] === undefined || match[3] === undefined || match[2].startsWith('-')) {
      continue;
    }
    if (/\{(?:client_ip|remote_host|remote|http\.request\.remote(?:\.host)?)\}/.test(match[3])) {
      headers.push(match[2]);
    }
  }
  return headers;
}

function isTaxDeskImage(image: string): boolean {
  return image.includes(IMAGE_VARIABLE);
}

/** True when an image reference names an explicit tag or digest that is not `latest`. */
function isPinnedThirdPartyImage(image: string): boolean {
  if (image.includes('@sha256:')) {
    return true;
  }
  const lastSegment = image.slice(image.lastIndexOf('/') + 1);
  const separator = lastSegment.lastIndexOf(':');
  if (separator === -1) {
    return false;
  }
  const tag = lastSegment.slice(separator + 1);
  return tag.length > 0 && tag !== 'latest' && !tag.includes('$');
}

function collectServices(compose: Mapping): ServiceView[] {
  const services = compose['services'];
  if (!isMapping(services)) {
    return [];
  }
  return Object.entries(services)
    .filter((entry): entry is [string, Mapping] => isMapping(entry[1]))
    .map(([name, definition]) => ({
      name,
      definition,
      image: typeof definition['image'] === 'string' ? definition['image'] : '',
    }));
}

function mountsDockerSocket(definition: Mapping): boolean {
  return asStrings(definition['volumes']).some((volume) => volume.includes('docker.sock'));
}

function runsAsRoot(definition: Mapping): boolean {
  const user = definition['user'];
  if (user === undefined || user === null) {
    return false;
  }
  const name = text(user).split(':')[0]?.trim();
  return name === 'root' || name === '0';
}

/**
 * Everything a service would receive that names a variable: its environment
 * keys and every variable interpolated anywhere in its definition (so
 * `DATABASE_URL: postgres://u:${POSTGRES_PASSWORD}@…` counts as receiving
 * POSTGRES_PASSWORD).
 */
function receivedVariables(definition: Mapping): Set<string> {
  return new Set([
    ...serviceEnvironment(definition).keys(),
    ...composeVariables(JSON.stringify(definition)).keys(),
  ]);
}

/** The user name in a postgres:// URL, or undefined. */
function databaseUser(url: string | undefined): string | undefined {
  const match = /^postgres(?:ql)?:\/\/([^:@/]+)[:@]/u.exec(url ?? '');
  return match?.[1];
}

/**
 * Static checks of the committed install bundle (ADR 0018, TD-014): the
 * Compose project, the env example and the Caddy edge. Rules are generic so a
 * new service or env variable is checked without editing this list:
 *
 * - PostgreSQL publishes no port and joins internal networks only.
 * - Every TaxDesk-image service runs as non-root, read-only, with all
 *   capabilities dropped and no new privileges; no service is privileged,
 *   uses the host network or mounts the Docker socket.
 * - The TaxDesk image comes only from the `TAXDESK_IMAGE` variable, and every
 *   other image has an explicit tag that is not `latest`.
 * - Every variable `compose.yml` interpolates is documented in the env
 *   example, which holds placeholders only, never a real-looking secret.
 * - Caddy sets exactly one client-address header, and it is the one the app
 *   reads (`CLIENT_IP_HEADER`).
 * - TD-015: the `app` and `backup` services load no env file and receive no
 *   secret of another service (the settings table says whose each one is),
 *   and neither signs in to PostgreSQL as the role that owns the database.
 */
export function evaluateInstallConfig(sources: InstallConfigSources): InstallConfigReport {
  let compose: Mapping = {};
  let parsed = false;
  try {
    const document: unknown = parse(sources.composeYaml, { merge: true });
    if (isMapping(document)) {
      compose = document;
      parsed = isMapping(compose['services']);
    }
  } catch {
    parsed = false;
  }

  const services = collectServices(compose);
  const declaredNetworks = isMapping(compose['networks']) ? compose['networks'] : {};
  const postgres = services.filter((service) => /(^|\/)postgres(:|@|$)/.test(service.image));
  const taxdesk = services.filter((service) => isTaxDeskImage(service.image));

  const postgresPorts = postgres.filter(
    (service) =>
      asStrings(service.definition['ports']).length > 0 ||
      service.definition['network_mode'] !== undefined,
  );

  const postgresNotInternal = postgres.filter((service) => {
    const networks = serviceNetworks(service.definition);
    return (
      networks.length === 0 ||
      networks.some((network) => {
        const declared = declaredNetworks[network];
        return !(isMapping(declared) && declared['internal'] === true);
      })
    );
  });

  const unhardened = taxdesk.filter((service) => {
    const definition = service.definition;
    return (
      definition['read_only'] !== true ||
      !asStrings(definition['cap_drop']).includes('ALL') ||
      !asStrings(definition['security_opt']).some((option) =>
        /^no-new-privileges(?::true)?$/.test(option),
      ) ||
      runsAsRoot(definition)
    );
  });

  const privileged = services.filter(
    (service) =>
      service.definition['privileged'] === true ||
      service.definition['network_mode'] === 'host' ||
      service.definition['pid'] === 'host' ||
      mountsDockerSocket(service.definition),
  );

  const imageNotVariable = taxdesk.filter(
    (service) => !new RegExp(`^\\$\\{${IMAGE_VARIABLE}(?:[:?][^}]*)?\\}$`).test(service.image),
  );
  const literalTaxDeskImage = services.filter(
    (service) => !isTaxDeskImage(service.image) && /(^|\/)taxdesk(:|@|$)/.test(service.image),
  );
  const unpinnedThirdParty = services.filter(
    (service) =>
      service.image.length > 0 &&
      !isTaxDeskImage(service.image) &&
      !isPinnedThirdPartyImage(service.image),
  );
  const env = envAssignments(sources.envExample);
  const exampleImage = env.get(IMAGE_VARIABLE)?.value ?? '';
  const exampleImageLatest = exampleImage.endsWith(':latest') || exampleImage.length === 0;

  const variables = composeVariables(sources.composeYaml);
  const undocumented = [...variables.entries()]
    .filter(([name, { hasDefault }]) => {
      if (env.has(name)) {
        return false;
      }
      // A defaulted override may be documented by name in a comment instead.
      return !(hasDefault && new RegExp(`\\b${name}\\b`).test(sources.envExample));
    })
    .map(([name]) => name)
    .sort();

  const realLookingSecrets = [...env.entries()]
    .filter(
      ([name, { value }]) => SECRET_NAME.test(name) && value.length > 0 && !PLACEHOLDER.test(value),
    )
    .map(([name]) => name)
    .sort();
  const scannerFindings = scanText('deploy/taxdesk.env.example', sources.envExample);

  const inlineSecrets: string[] = [];
  for (const service of services) {
    for (const [name, value] of serviceEnvironment(service.definition)) {
      const literalSecret = SECRET_NAME.test(name) && value.length > 0 && !value.includes('${');
      const urlPassword = /:\/\/[^:/@\s]+:([^@\s]+)@/.exec(value)?.[1];
      const literalUrlPassword = urlPassword !== undefined && !urlPassword.includes('${');
      if (literalSecret || literalUrlPassword) {
        inlineSecrets.push(`${service.name}.${name}`);
      }
    }
  }

  // TD-015: each scoped service receives only its own secrets.
  const scopeProblems: string[] = [];
  for (const consumer of SCOPED_SERVICES) {
    const service = services.find((entry) => entry.name === consumer);
    if (service === undefined) {
      scopeProblems.push(`${consumer}: service missing`);
      continue;
    }
    if (service.definition['env_file'] !== undefined) {
      scopeProblems.push(`${consumer}: loads an env_file`);
    }
    const received = receivedVariables(service.definition);
    const leaked = secretsWithheldFrom(consumer).filter((name) => received.has(name));
    if (leaked.length > 0) {
      scopeProblems.push(`${consumer}: ${leaked.join(', ')}`);
    }
  }

  const ownerRole =
    postgres
      .map((service) => serviceEnvironment(service.definition).get('POSTGRES_USER'))
      .find((value) => value !== undefined && value !== '') ?? 'postgres';
  const ownerConnections = SCOPED_SERVICES.filter((consumer) => {
    const service = services.find((entry) => entry.name === consumer);
    if (service === undefined) return true;
    const user = databaseUser(serviceEnvironment(service.definition).get('DATABASE_URL'));
    return user === undefined || user === ownerRole || user === 'postgres';
  });

  const caddyHeaders = caddyClientIpHeaders(sources.caddyfile);
  const appHeaders = [
    ...new Set(
      services
        .map((service) => serviceEnvironment(service.definition).get('CLIENT_IP_HEADER'))
        .filter((value): value is string => value !== undefined),
    ),
  ];
  const caddyHeader = caddyHeaders[0];
  const clientIpConsistent =
    caddyHeaders.length === 1 &&
    caddyHeader !== undefined &&
    appHeaders.length === 1 &&
    appHeaders[0]?.toLowerCase() === caddyHeader.toLowerCase();

  const names = (list: readonly { name: string }[]): string => list.map((s) => s.name).join(', ');

  const checks: CheckResult[] = [
    check(
      'COMPOSE_VALID',
      parsed,
      'deploy/compose.yml parses and declares services.',
      'deploy/compose.yml does not parse or declares no services.',
    ),
    check(
      'POSTGRES_PRESENT',
      postgres.length > 0,
      'The stack runs its own PostgreSQL service.',
      'No PostgreSQL service was found in the stack.',
    ),
    check(
      'POSTGRES_NO_PUBLISHED_PORT',
      postgres.length > 0 && postgresPorts.length === 0,
      'PostgreSQL publishes no port and does not share the host network.',
      `PostgreSQL publishes a port or uses a host network mode: ${names(postgresPorts) || 'missing'}.`,
    ),
    check(
      'POSTGRES_INTERNAL_NETWORK_ONLY',
      postgres.length > 0 && postgresNotInternal.length === 0,
      'PostgreSQL joins only networks declared internal: true.',
      `PostgreSQL joins a network that is not internal: ${names(postgresNotInternal) || 'missing'}.`,
    ),
    check(
      'APP_CONTAINERS_HARDENED',
      taxdesk.length > 0 && unhardened.length === 0,
      'Every TaxDesk container is non-root, read-only, drops all capabilities and sets no-new-privileges.',
      `TaxDesk containers missing hardening: ${names(unhardened) || 'no TaxDesk service found'}.`,
    ),
    check(
      'NO_PRIVILEGED_CONTAINERS',
      privileged.length === 0,
      'No service is privileged, shares a host namespace or mounts the Docker socket.',
      `Services with host-level access: ${names(privileged)}.`,
    ),
    check(
      'IMAGE_PINNED_BY_VARIABLE',
      taxdesk.length > 0 &&
        imageNotVariable.length === 0 &&
        literalTaxDeskImage.length === 0 &&
        !exampleImageLatest,
      `The TaxDesk image comes only from \${${IMAGE_VARIABLE}}, pinned to a version.`,
      `The TaxDesk image must be \${${IMAGE_VARIABLE}} pinned to a version, never a literal or latest.`,
    ),
    check(
      'THIRD_PARTY_IMAGES_PINNED',
      unpinnedThirdParty.length === 0,
      'Every third-party image names an explicit tag or digest.',
      `Images without a pinned tag (or using latest): ${names(unpinnedThirdParty)}.`,
    ),
    check(
      'ENV_VARIABLES_DOCUMENTED',
      undocumented.length === 0,
      'Every variable compose.yml uses is documented in taxdesk.env.example.',
      `Variables used by compose.yml but missing from taxdesk.env.example: ${undocumented.join(', ')}.`,
    ),
    check(
      'ENV_EXAMPLE_PLACEHOLDERS_ONLY',
      realLookingSecrets.length === 0 && scannerFindings.length === 0,
      'taxdesk.env.example holds placeholders only, never a real-looking secret.',
      `taxdesk.env.example holds a value that looks real: ${[
        ...realLookingSecrets,
        ...scannerFindings.map((finding) => finding.ruleId),
      ].join(', ')}.`,
    ),
    check(
      'COMPOSE_NO_INLINE_SECRETS',
      inlineSecrets.length === 0,
      'compose.yml takes every secret from the env file, never inline.',
      `compose.yml sets a secret inline: ${inlineSecrets.join(', ')}.`,
    ),
    check(
      'SERVICE_SECRETS_SCOPED',
      scopeProblems.length === 0,
      "The app and backup services load no env file and receive no other service's secret.",
      `A service would receive a secret that is not its own: ${scopeProblems.join('; ')}.`,
    ),
    check(
      'SERVICE_DATABASE_ROLES',
      ownerConnections.length === 0,
      'The app and backup services sign in to PostgreSQL with their own roles, never as the owner.',
      `These services sign in to PostgreSQL as the owner or without a role: ${ownerConnections.join(', ')}.`,
    ),
    check(
      'CLIENT_IP_HEADER_CONSISTENT',
      clientIpConsistent,
      `Caddy sets exactly one client-address header (${caddyHeader ?? ''}) and the app reads only it.`,
      `Caddy must set exactly one client-address header matching CLIENT_IP_HEADER (Caddy: ${
        caddyHeaders.join(', ') || 'none'
      }; app: ${appHeaders.join(', ') || 'none'}).`,
    ),
  ];

  const failed = checks.filter((entry) => !entry.passed).map((entry) => entry.id);
  return { check: 'config-posture', ok: failed.length === 0, checks, failed };
}
