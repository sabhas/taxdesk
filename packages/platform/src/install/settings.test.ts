import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  SECRET_NAMES,
  SETTINGS,
  buildSettings,
  envLine,
  isLocalHost,
  parseEnvFile,
  redact,
  renderEnvFile,
  validateSettings,
  validateServiceUrl,
} from './settings.js';

const ANSWERS: Record<string, string> = {
  TAXDESK_IMAGE: 'ghcr.io/vendor/taxdesk:1.2.3',
  TAXDESK_IMAGE_REPOSITORY: 'ghcr.io/vendor/taxdesk',
  TAXDESK_RELEASE_REPO: 'vendor/taxdesk',
  TAXDESK_REGISTRY_USERNAME: 'vendor-bot',
  TAXDESK_REGISTRY_TOKEN: 'pull-token-value-123',
  TAXDESK_DOMAIN: 'taxdesk.firm.example',
  EDGE_MODE: 'cloudflare',
  ACME_EMAIL: 'ops@vendor.example',
  TURNSTILE_SITE_KEY: 'site-key-1',
  TURNSTILE_SECRET_KEY: 'turnstile-secret-value',
  ONEDRIVE_CLIENT_ID: '00000000-0000-0000-0000-000000000000',
  BACKUP_S3_ENDPOINT: 'https://account.r2.cloudflarestorage.com',
  BACKUP_S3_BUCKET: 'firm-backups',
  BACKUP_S3_ACCESS_KEY_ID: 'uploader',
  BACKUP_S3_SECRET_ACCESS_KEY: 's3 secret with $pace and #',
  ALERT_CHANNEL: 'webhook',
  ALERT_WEBHOOK_URL: 'https://hooks.example.com/alert/abc123',
};

describe('install settings', () => {
  it('generates every encryption key and the database password', () => {
    const settings = buildSettings(ANSWERS);
    const generated = SETTINGS.filter((spec) => spec.generate !== undefined).map(
      (spec) => spec.name,
    );
    expect(generated).toEqual([
      'POSTGRES_PASSWORD',
      'MFA_ENCRYPTION_KEY',
      'CLIENT_DATA_ENCRYPTION_KEY',
      'CLIENT_IDENTIFIER_INDEX_KEY',
      'STORAGE_TOKEN_ENCRYPTION_KEY',
      'BACKUP_ENCRYPTION_KEY',
    ]);
    for (const name of generated.slice(1)) {
      expect(Buffer.from(settings[name] ?? '', 'base64url')).toHaveLength(32);
    }
    expect(settings['POSTGRES_PASSWORD']).toMatch(/^[0-9a-f]{64}$/u);
    expect(new Set(generated.map((name) => settings[name])).size).toBe(generated.length);
    expect(validateSettings(settings)).toEqual([]);
  });

  it('never takes a generated key from an answer', () => {
    const settings = buildSettings({ ...ANSWERS, MFA_ENCRYPTION_KEY: 'typed-by-operator' });
    expect(settings['MFA_ENCRYPTION_KEY']).not.toBe('typed-by-operator');
  });

  it('applies defaults', () => {
    const settings = buildSettings(ANSWERS);
    expect(settings['ENVIRONMENT']).toBe('production');
    expect(settings['BACKUP_TIME']).toBe('02:00');
    expect(settings['BACKUP_RETENTION_DAYS']).toBe('35');
    expect(settings['BACKUP_S3_PREFIX']).toBe('taxdesk');
  });

  it('reports problems by name without the value', () => {
    const problems = validateSettings({
      ...buildSettings(ANSWERS),
      EDGE_MODE: 'proxy-secret-mode',
      BACKUP_RETENTION_DAYS: '7',
      ALERT_CHANNEL: 'email',
      ALERT_WEBHOOK_URL: '',
    });
    const text = JSON.stringify(problems);
    expect(problems.map((problem) => problem.name)).toEqual([
      'EDGE_MODE',
      'BACKUP_RETENTION_DAYS',
      'ALERT_EMAIL_TO',
      'SMTP_HOST',
      'SMTP_FROM',
    ]);
    expect(text).not.toContain('proxy-secret-mode');
  });

  it('requires https for remote services and allows http only on the server', () => {
    expect(validateServiceUrl('https://s3.example.com')).toBeUndefined();
    expect(validateServiceUrl('http://minio:9000')).toBeUndefined();
    expect(validateServiceUrl('http://s3.example.com')).toMatch(/https/u);
    expect(validateServiceUrl('https://user:pw@example.com')).toMatch(/password/u);
    expect(isLocalHost('127.0.0.1')).toBe(true);
    expect(isLocalHost('example.com')).toBe(false);
  });

  it('renders a Compose env file that parses back to the same values', () => {
    const settings = buildSettings(ANSWERS);
    const text = renderEnvFile(settings, new Date('2026-12-05T00:00:00Z'));
    expect(text).toContain("BACKUP_S3_SECRET_ACCESS_KEY='s3 secret with $pace and #'");
    expect(parseEnvFile(text)).toEqual(settings);
  });

  it('refuses a value the env file cannot hold', () => {
    expect(() => envLine('X', "it's")).toThrow(/single quote/u);
    expect(() => envLine('X', 'a\nb')).toThrow(/newline/u);
    expect(envLine('X', 'a/b+c=')).toBe('X=a/b+c=');
  });

  it('marks every credential as a secret', () => {
    expect(SECRET_NAMES).toEqual(
      expect.arrayContaining([
        'TAXDESK_REGISTRY_TOKEN',
        'POSTGRES_PASSWORD',
        'TURNSTILE_SECRET_KEY',
        'ONEDRIVE_CLIENT_SECRET',
        'BACKUP_S3_SECRET_ACCESS_KEY',
        'SMTP_PASSWORD',
        'ALERT_WEBHOOK_URL',
        'BACKUP_ENCRYPTION_KEY',
      ]),
    );
  });

  it('redacts secret values, URL credentials and signatures', () => {
    const settings = buildSettings(ANSWERS);
    const env = { ...settings, DATABASE_URL: 'postgres://taxdesk:pw-value@postgres:5432/taxdesk' };
    const text = redact(
      `token pull-token-value-123 key ${settings['BACKUP_ENCRYPTION_KEY'] ?? ''} at postgres://taxdesk:pw-value@postgres:5432/taxdesk and https://u:p@host/x Credential=AKID/2026 Signature=abcdef01`,
      env,
    );
    expect(text).not.toContain('pull-token-value-123');
    expect(text).not.toContain(settings['BACKUP_ENCRYPTION_KEY']);
    expect(text).not.toContain('pw-value');
    expect(text).not.toContain('u:p@');
    expect(text).not.toContain('AKID');
    expect(text).not.toContain('abcdef01');
  });

  it('documents every setting in deploy/taxdesk.env.example', () => {
    const example = parseEnvFile(
      readFileSync(new URL('../../../../deploy/taxdesk.env.example', import.meta.url), 'utf8'),
    );
    expect(SETTINGS.map((spec) => spec.name).filter((name) => !(name in example))).toEqual([]);
  });
});
