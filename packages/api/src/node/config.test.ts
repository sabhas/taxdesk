import { describe, expect, it } from 'vitest';
import { loadServerConfig, ServerConfigError } from './config.js';

const VALID = {
  ENVIRONMENT: 'production',
  RELEASE_VERSION: '1.2.3',
  DATABASE_URL: 'postgres://taxdesk:secret-password@postgres:5432/taxdesk',
  WEB_DIST_DIR: '/app/web',
};

function problems(env: Record<string, string | undefined>): readonly string[] {
  try {
    loadServerConfig(env);
  } catch (error) {
    if (error instanceof ServerConfigError) {
      return error.problems;
    }
    throw error;
  }
  return [];
}

describe('loadServerConfig', () => {
  it('reads validated settings with safe defaults', () => {
    const config = loadServerConfig(VALID);
    expect(config).toMatchObject({
      environment: 'production',
      databaseRequireTls: true,
      databasePoolMax: 10,
      host: '127.0.0.1',
      port: 8787,
      webDistDir: '/app/web',
    });
  });

  it('passes API settings through as bindings but never the database URL', () => {
    const config = loadServerConfig({
      ...VALID,
      MFA_ENCRYPTION_KEY: 'key',
      APP_PUBLIC_URL: 'https://firm.example',
      CLIENT_IP_HEADER: 'X-Client-IP',
    });
    expect(config.bindings).toMatchObject({
      ENVIRONMENT: 'production',
      RELEASE_VERSION: '1.2.3',
      MFA_ENCRYPTION_KEY: 'key',
      APP_PUBLIC_URL: 'https://firm.example',
      CLIENT_IP_HEADER: 'X-Client-IP',
    });
    expect(config.bindings).not.toHaveProperty('DATABASE_URL');
  });

  it('makes database TLS configurable per install', () => {
    expect(loadServerConfig({ ...VALID, DATABASE_TLS: 'disable' }).databaseRequireTls).toBe(false);
    expect(loadServerConfig({ ...VALID, DATABASE_TLS: 'require' }).databaseRequireTls).toBe(true);
    expect(problems({ ...VALID, DATABASE_TLS: 'maybe' })).toEqual([
      expect.stringContaining('DATABASE_TLS'),
    ]);
  });

  it('reports every problem by variable name without echoing values', () => {
    const found = problems({
      ENVIRONMENT: 'prod',
      DATABASE_URL: 'mysql://user:hunter2@host/db',
      PORT: 'abc',
    });
    const text = found.join('\n');
    expect(text).toContain('ENVIRONMENT');
    expect(text).toContain('RELEASE_VERSION');
    expect(text).toContain('DATABASE_URL');
    expect(text).toContain('PORT');
    expect(text).not.toContain('hunter2');
  });

  it('requires the database URL', () => {
    expect(problems({ ...VALID, DATABASE_URL: undefined })).toEqual([
      expect.stringContaining('DATABASE_URL'),
    ]);
  });

  it('requires WEB_DIST_DIR outside development only', () => {
    expect(problems({ ...VALID, WEB_DIST_DIR: undefined })).toEqual([
      'WEB_DIST_DIR: required outside development',
    ]);
    expect(problems({ ...VALID, ENVIRONMENT: 'development', WEB_DIST_DIR: undefined })).toEqual([]);
  });

  it('rejects a client IP header that is not a single header name', () => {
    expect(problems({ ...VALID, CLIENT_IP_HEADER: 'X-Client-IP, X-Forwarded-For' })).toEqual([
      expect.stringContaining('CLIENT_IP_HEADER'),
    ]);
  });

  it('treats blank variables as unset', () => {
    expect(loadServerConfig({ ...VALID, PORT: '  ', DATABASE_TLS: '' }).port).toBe(8787);
  });
});
