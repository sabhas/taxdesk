import { randomBytes } from 'node:crypto';

/**
 * The install's env file (ADR 0018 decision 8, TD-010). One table lists every
 * setting: whether it is a secret, whether the installer generates it, and how
 * it is validated. `taxdesk install` renders the file from the operator's
 * answers; `taxdesk doctor` validates the running copy. Problems name the
 * variable and never its value.
 */

export type Env = Readonly<Record<string, string | undefined>>;

export type Generator = 'key32' | 'hex32';

/**
 * The TaxDesk containers that receive a setting (TD-015). `deploy/compose.yml`
 * passes each container exactly its settings, by name; nothing loads the whole
 * env file. A setting no container receives stays on the host: Compose,
 * Caddy, PostgreSQL and the `taxdesk` script read it there.
 */
export type SettingConsumer = 'app' | 'backup';

export interface SettingSpec {
  readonly name: string;
  readonly group: string;
  /** Never printed, logged, or echoed while typed. */
  readonly secret: boolean;
  /**
   * Containers that receive the value (TD-015). A database password counts as
   * received by the service whose DATABASE_URL carries it.
   */
  readonly receivedBy: readonly SettingConsumer[];
  /**
   * The container receives the value only inside its DATABASE_URL, not as a
   * variable of its own, so a check run in the container cannot see it.
   */
  readonly insideDatabaseUrl?: true;
  /** The installer creates the value; the operator never types it. */
  readonly generate?: Generator;
  readonly defaultValue?: string;
  /** Required for every install, or only when the predicate holds. */
  readonly required: boolean | ((values: Env) => boolean);
  /** Returns a problem (without the value) or undefined. */
  readonly validate?: (value: string, values: Env) => string | undefined;
}

const HOSTNAME =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/u;
const EMAIL = /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/u;
const KEY32 = /^[A-Za-z0-9_-]{43}$/u;
const HEX64 = /^[0-9a-f]{64}$/u;
const IMAGE_REF = /^[a-z0-9][a-z0-9._/:-]*(?:@sha256:[0-9a-f]{64})?$/u;
const IMAGE_REPOSITORY = /^[a-z0-9][a-z0-9._/:-]*[a-z0-9]$/u;

function matches(pattern: RegExp, message: string): (value: string) => string | undefined {
  return (value) => (pattern.test(value) ? undefined : message);
}

function oneOf(values: readonly string[]): (value: string) => string | undefined {
  return (value) => (values.includes(value) ? undefined : `must be one of ${values.join(', ')}`);
}

function integerBetween(min: number, max: number): (value: string) => string | undefined {
  return (value) => {
    const parsed = Number(value);
    return /^\d+$/u.test(value) && parsed >= min && parsed <= max
      ? undefined
      : `must be a whole number from ${String(min)} to ${String(max)}`;
  };
}

/**
 * True for a host that never leaves the server: localhost, a loopback
 * address, or a single-label name such as a Compose service (`minio`). Only
 * those may be reached over plain HTTP.
 */
export function isLocalHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/gu, '').toLowerCase();
  return (
    host === 'localhost' ||
    host === '::1' ||
    /^127\.\d+\.\d+\.\d+$/u.test(host) ||
    /^[a-z0-9-]+$/u.test(host)
  );
}

/** An https URL, or http to a local host (tests and on-server services only). */
export function validateServiceUrl(value: string): string | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'must be a URL';
  }
  if (url.username !== '' || url.password !== '') {
    return 'must not contain a user name or password';
  }
  if (url.protocol === 'https:') return undefined;
  if (url.protocol === 'http:' && isLocalHost(url.hostname)) return undefined;
  return 'must use https (plain http is allowed only for a host on this server)';
}

const isEmail = (values: Env): boolean => values['ALERT_CHANNEL'] === 'email';
const isWebhook = (values: Env): boolean => values['ALERT_CHANNEL'] === 'webhook';

/** Every setting in the env file, in file order. */
export const SETTINGS: readonly SettingSpec[] = [
  // Release
  {
    name: 'TAXDESK_IMAGE',
    group: 'Release',
    secret: false,
    receivedBy: [],
    required: true,
    validate: matches(IMAGE_REF, 'must be an image reference such as ghcr.io/owner/taxdesk:1.2.3'),
  },
  {
    name: 'TAXDESK_IMAGE_REPOSITORY',
    group: 'Release',
    secret: false,
    receivedBy: [],
    required: true,
    validate: matches(
      IMAGE_REPOSITORY,
      'must be an image repository such as ghcr.io/owner/taxdesk',
    ),
  },
  {
    name: 'TAXDESK_RELEASE_REPO',
    group: 'Release',
    secret: false,
    receivedBy: [],
    required: true,
    validate: matches(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u, 'must be owner/repository'),
  },
  {
    name: 'TAXDESK_REGISTRY_USERNAME',
    group: 'Release',
    secret: false,
    receivedBy: [],
    required: false,
  },
  {
    name: 'TAXDESK_REGISTRY_TOKEN',
    group: 'Release',
    secret: true,
    receivedBy: [],
    required: false,
  },
  {
    name: 'ENVIRONMENT',
    group: 'Release',
    secret: false,
    receivedBy: ['app', 'backup'],
    required: true,
    defaultValue: 'production',
    validate: oneOf(['production', 'staging']),
  },
  // Edge
  {
    name: 'TAXDESK_DOMAIN',
    group: 'Edge',
    secret: false,
    receivedBy: ['backup'],
    required: true,
    validate: matches(HOSTNAME, 'must be a lower-case host name such as taxdesk.example.com'),
  },
  {
    name: 'EDGE_MODE',
    group: 'Edge',
    secret: false,
    receivedBy: [],
    required: true,
    defaultValue: 'direct',
    validate: oneOf(['direct', 'cloudflare']),
  },
  {
    name: 'ACME_EMAIL',
    group: 'Edge',
    secret: false,
    receivedBy: [],
    required: true,
    validate: matches(EMAIL, 'must be an email address'),
  },
  // Database
  {
    name: 'POSTGRES_PASSWORD',
    group: 'Database',
    secret: true,
    receivedBy: [],
    generate: 'hex32',
    required: true,
    validate: matches(HEX64, 'must be 64 hexadecimal characters (generated by the installer)'),
  },
  // TD-015: the app and the backup service sign in with their own roles
  // (deploy/database-roles.sql), never as the owner above.
  ...['APP_DATABASE_PASSWORD', 'BACKUP_DATABASE_PASSWORD'].map((name): SettingSpec => ({
    name,
    group: 'Database',
    secret: true,
    receivedBy: name === 'APP_DATABASE_PASSWORD' ? ['app'] : ['backup'],
    insideDatabaseUrl: true,
    generate: 'hex32',
    required: true,
    validate: matches(HEX64, 'must be 64 hexadecimal characters (generated by the installer)'),
  })),
  // Encryption keys
  ...[
    'MFA_ENCRYPTION_KEY',
    'CLIENT_DATA_ENCRYPTION_KEY',
    'CLIENT_IDENTIFIER_INDEX_KEY',
    'STORAGE_TOKEN_ENCRYPTION_KEY',
    'BACKUP_ENCRYPTION_KEY',
  ].map((name): SettingSpec => ({
    name,
    group: 'Encryption keys',
    secret: true,
    // The backup key decrypts every backup, so only the backup service holds it.
    receivedBy: name === 'BACKUP_ENCRYPTION_KEY' ? ['backup'] : ['app'],
    generate: 'key32',
    required: true,
    validate: matches(KEY32, 'must be 32 bytes of base64url (43 characters)'),
  })),
  // Sign-in protection
  {
    name: 'TURNSTILE_SITE_KEY',
    group: 'Turnstile',
    secret: false,
    receivedBy: ['app'],
    required: true,
  },
  {
    name: 'TURNSTILE_SECRET_KEY',
    group: 'Turnstile',
    secret: true,
    receivedBy: ['app'],
    required: true,
  },
  // Document storage
  {
    name: 'ONEDRIVE_CLIENT_ID',
    group: 'OneDrive',
    secret: false,
    receivedBy: ['app'],
    required: true,
  },
  {
    name: 'ONEDRIVE_CLIENT_SECRET',
    group: 'OneDrive',
    secret: true,
    receivedBy: ['app'],
    required: false,
  },
  {
    name: 'ONEDRIVE_AUTHORITY',
    group: 'OneDrive',
    secret: false,
    receivedBy: ['app'],
    required: false,
  },
  {
    name: 'DOCUMENT_MAX_UPLOAD_BYTES',
    group: 'OneDrive',
    secret: false,
    receivedBy: ['app'],
    required: false,
    validate: integerBetween(1, 2_147_483_647),
  },
  // Backup target (ADR 0019)
  {
    name: 'BACKUP_S3_ENDPOINT',
    group: 'Backup target',
    secret: false,
    receivedBy: ['backup'],
    required: true,
    validate: validateServiceUrl,
  },
  {
    name: 'BACKUP_S3_REGION',
    group: 'Backup target',
    secret: false,
    receivedBy: ['backup'],
    required: true,
    defaultValue: 'auto',
    validate: matches(/^[a-z0-9-]{1,40}$/u, 'must be a region name such as auto or eu-central-1'),
  },
  {
    name: 'BACKUP_S3_BUCKET',
    group: 'Backup target',
    secret: false,
    receivedBy: ['backup'],
    required: true,
    validate: matches(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/u, 'must be a bucket name'),
  },
  {
    name: 'BACKUP_S3_PREFIX',
    group: 'Backup target',
    secret: false,
    receivedBy: ['backup'],
    required: false,
    defaultValue: 'taxdesk',
    validate: matches(/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/u, 'must be one folder name'),
  },
  {
    name: 'BACKUP_S3_PATH_STYLE',
    group: 'Backup target',
    secret: false,
    receivedBy: ['backup'],
    required: false,
    defaultValue: 'true',
    validate: oneOf(['true', 'false']),
  },
  {
    name: 'BACKUP_S3_ACCESS_KEY_ID',
    group: 'Backup target',
    secret: false,
    receivedBy: ['backup'],
    required: true,
  },
  {
    name: 'BACKUP_S3_SECRET_ACCESS_KEY',
    group: 'Backup target',
    secret: true,
    receivedBy: ['backup'],
    required: true,
  },
  {
    name: 'BACKUP_TIME',
    group: 'Backup target',
    secret: false,
    receivedBy: ['backup'],
    required: false,
    defaultValue: '02:00',
    validate: matches(/^(?:[01]\d|2[0-3]):[0-5]\d$/u, 'must be HH:MM (24-hour, firm time)'),
  },
  {
    name: 'BACKUP_RETENTION_DAYS',
    group: 'Backup target',
    secret: false,
    receivedBy: ['backup'],
    required: false,
    defaultValue: '35',
    validate: integerBetween(35, 3650),
  },
  // Alerts
  {
    name: 'ALERT_CHANNEL',
    group: 'Alerts',
    secret: false,
    receivedBy: ['backup'],
    required: true,
    validate: oneOf(['email', 'webhook']),
  },
  {
    name: 'ALERT_EMAIL_TO',
    group: 'Alerts',
    secret: false,
    receivedBy: ['backup'],
    required: isEmail,
    validate: (value) =>
      value.split(',').every((address) => EMAIL.test(address.trim()))
        ? undefined
        : 'must be one or more comma-separated email addresses',
  },
  {
    name: 'SMTP_HOST',
    group: 'Alerts',
    secret: false,
    receivedBy: ['backup'],
    required: isEmail,
    validate: matches(/^[A-Za-z0-9.-]{1,253}$/u, 'must be a host name'),
  },
  {
    name: 'SMTP_PORT',
    group: 'Alerts',
    secret: false,
    receivedBy: ['backup'],
    required: false,
    defaultValue: '587',
    validate: integerBetween(1, 65535),
  },
  {
    name: 'SMTP_SECURITY',
    group: 'Alerts',
    secret: false,
    receivedBy: ['backup'],
    required: false,
    defaultValue: 'starttls',
    validate: (value, values) =>
      value === 'starttls' || value === 'tls'
        ? undefined
        : value === 'none' && isLocalHost(values['SMTP_HOST'] ?? '')
          ? undefined
          : 'must be starttls or tls (none only for a host on this server)',
  },
  {
    name: 'SMTP_USERNAME',
    group: 'Alerts',
    secret: false,
    receivedBy: ['backup'],
    required: false,
  },
  { name: 'SMTP_PASSWORD', group: 'Alerts', secret: true, receivedBy: ['backup'], required: false },
  {
    name: 'SMTP_FROM',
    group: 'Alerts',
    secret: false,
    receivedBy: ['backup'],
    required: isEmail,
    validate: matches(EMAIL, 'must be an email address'),
  },
  {
    name: 'ALERT_WEBHOOK_URL',
    group: 'Alerts',
    secret: true,
    receivedBy: ['backup'],
    required: isWebhook,
    validate: validateServiceUrl,
  },
  // Optional tuning
  { name: 'APP_ORIGIN', group: 'Optional', secret: false, receivedBy: ['app'], required: false },
  {
    name: 'DATABASE_POOL_MAX',
    group: 'Optional',
    secret: false,
    receivedBy: ['app'],
    required: false,
    validate: integerBetween(1, 100),
  },
  {
    name: 'BACKUP_MAX_AGE_HOURS',
    group: 'Optional',
    secret: false,
    receivedBy: ['backup'],
    required: false,
    validate: integerBetween(1, 168),
  },
  {
    name: 'ALERT_DISK_MIN_FREE_PERCENT',
    group: 'Optional',
    secret: false,
    receivedBy: ['backup'],
    required: false,
    validate: integerBetween(1, 90),
  },
  {
    name: 'ALERT_CERT_MIN_DAYS',
    group: 'Optional',
    secret: false,
    receivedBy: ['backup'],
    required: false,
    validate: integerBetween(1, 60),
  },
  {
    name: 'TAXDESK_TLS_CHECK_ADDRESS',
    group: 'Optional',
    secret: false,
    receivedBy: ['backup'],
    required: false,
    validate: matches(/^[A-Za-z0-9.-]+:\d{1,5}$/u, 'must be host:port'),
  },
];

export const SECRET_NAMES: readonly string[] = SETTINGS.filter((spec) => spec.secret).map(
  (spec) => spec.name,
);

/** The settings a container receives (TD-015). */
export function settingsFor(consumer: SettingConsumer): readonly SettingSpec[] {
  return SETTINGS.filter((spec) => spec.receivedBy.includes(consumer));
}

/**
 * Secrets a container must never receive: every secret setting that is not
 * its own. For the app that is the owner's database password, the backup
 * service's database password and encryption key, the backup target and SMTP
 * credentials, the alert webhook and the registry token.
 */
export function secretsWithheldFrom(consumer: SettingConsumer): readonly string[] {
  return SETTINGS.filter((spec) => spec.secret && !spec.receivedBy.includes(consumer)).map(
    (spec) => spec.name,
  );
}

export function generateValue(kind: Generator): string {
  return kind === 'key32' ? randomBytes(32).toString('base64url') : randomBytes(32).toString('hex');
}

export interface SettingProblem {
  readonly name: string;
  readonly problem: string;
}

function isRequired(spec: SettingSpec, values: Env): boolean {
  return typeof spec.required === 'function' ? spec.required(values) : spec.required;
}

/**
 * Problems name the variable and never its value. With a consumer, only the
 * settings that container receives as variables are checked, as a container
 * sees no other: its database password arrives inside DATABASE_URL, and the
 * database role check (APP_DATABASE_ROLE) proves that one by signing in.
 */
export function validateSettings(values: Env, consumer?: SettingConsumer): SettingProblem[] {
  const problems: SettingProblem[] = [];
  const specs =
    consumer === undefined
      ? SETTINGS
      : settingsFor(consumer).filter((spec) => spec.insideDatabaseUrl !== true);
  for (const spec of specs) {
    const raw = values[spec.name];
    const value = raw === undefined ? '' : raw.trim();
    if (value === '') {
      if (isRequired(spec, values) && spec.defaultValue === undefined) {
        problems.push({ name: spec.name, problem: 'is required' });
      }
      continue;
    }
    if (/[\r\n]/u.test(value)) {
      problems.push({ name: spec.name, problem: 'must be one line' });
      continue;
    }
    const problem = spec.validate?.(value, values);
    if (problem !== undefined) problems.push({ name: spec.name, problem });
  }
  if (consumer !== 'app' && values['ALERT_CHANNEL'] === 'email') {
    const user = values['SMTP_USERNAME']?.trim() ?? '';
    const password = values['SMTP_PASSWORD']?.trim() ?? '';
    if ((user === '') !== (password === '')) {
      problems.push({
        name: 'SMTP_PASSWORD',
        problem: 'SMTP_USERNAME and SMTP_PASSWORD must be set together',
      });
    }
  }
  return problems;
}

/** The value as the env file stores it, with the spec's default applied. */
export function settingValue(values: Env, name: string): string {
  const raw = values[name]?.trim() ?? '';
  if (raw !== '') return raw;
  return SETTINGS.find((spec) => spec.name === name)?.defaultValue ?? '';
}

/**
 * Builds the install's settings from the operator's answers. Every generated
 * setting (database password, encryption keys) is created here and is never
 * taken from an answer, so a key cannot be typed, reused, or copied from a
 * ticket. Unknown answer names are ignored.
 */
export function buildSettings(answers: Env, generate = generateValue): Record<string, string> {
  const settings: Record<string, string> = {};
  for (const spec of SETTINGS) {
    if (spec.generate !== undefined) {
      settings[spec.name] = generate(spec.generate);
      continue;
    }
    const value = settingValue(answers, spec.name);
    if (value !== '') settings[spec.name] = value;
  }
  return settings;
}

const BARE_VALUE = /^[A-Za-z0-9._~:/@+=,%-]*$/u;

/**
 * One `NAME=value` line in Docker Compose env-file syntax. Values outside a
 * safe character set are single-quoted, which Compose reads literally (no `$`
 * interpolation). A value that cannot be represented is rejected.
 */
export function envLine(name: string, value: string): string {
  if (/[\r\n']/u.test(value)) {
    throw new Error(`${name} contains a newline or single quote, which the env file cannot hold.`);
  }
  return BARE_VALUE.test(value) ? `${name}=${value}` : `${name}='${value}'`;
}

/** Renders the env file. The header says what it is; values are not commented. */
export function renderEnvFile(settings: Readonly<Record<string, string>>, now: Date): string {
  const lines = [
    '# TaxDesk install settings, written by `taxdesk install`.',
    `# Created ${now.toISOString()}. Owner root, mode 600. Never copy this file`,
    "# off the server except into the operator's offline key store.",
  ];
  let group = '';
  for (const spec of SETTINGS) {
    const value = settings[spec.name];
    if (value === undefined) continue;
    if (spec.group !== group) {
      group = spec.group;
      lines.push('', `# --- ${group}`);
    }
    lines.push(envLine(spec.name, value));
  }
  return `${lines.join('\n')}\n`;
}

/** Parses env-file text (`NAME=value`, `NAME='value'`, `NAME="value"`, comments). */
export function parseEnvFile(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/u.exec(line);
    if (match === null) continue;
    const name = match[1] ?? '';
    let value = match[2] ?? '';
    if (value.length >= 2 && (value.startsWith("'") || value.startsWith('"'))) {
      const quote = value[0];
      if (value.endsWith(quote ?? '')) value = value.slice(1, -1);
    }
    values[name] = value;
  }
  return values;
}

/**
 * Replaces every secret value (and any credential-bearing URL) in a message
 * with `[redacted]`, for text that came from a remote server or a library.
 */
export function redact(text: string, env: Env): string {
  let result = text;
  const secrets = SECRET_NAMES.map((name) => env[name]?.trim() ?? '')
    .concat([env['DATABASE_URL']?.trim() ?? ''])
    .filter((value) => value.length >= 4)
    .sort((a, b) => b.length - a.length);
  for (const secret of secrets) {
    result = result.split(secret).join('[redacted]');
  }
  return result
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/giu, '$1[redacted]@')
    .replace(/(Credential=)[^,\s]+/gu, '$1[redacted]')
    .replace(/(Signature=)[0-9a-f]+/gu, '$1[redacted]');
}
