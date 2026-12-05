import { z } from 'zod';
import { DeploymentEnvironmentSchema } from '@taxdesk/shared';
import type { ApiBindings } from '../config.js';
import { CLIENT_IP_HEADER_PATTERN } from '../transport/request.js';

/**
 * Environment variables read by the Node server (ADR 0018). Everything else the
 * API understands (`MFA_ENCRYPTION_KEY`, `ONEDRIVE_CLIENT_ID`, and so on) is
 * passed through to the same `ApiBindings` shape the Worker receives.
 */
const ServerEnvSchema = z.object({
  ENVIRONMENT: DeploymentEnvironmentSchema,
  RELEASE_VERSION: z.string().trim().min(1),
  DATABASE_URL: z
    .string()
    .trim()
    .refine((value) => /^postgres(?:ql)?:\/\/\S+$/u.test(value), {
      message: 'must be a postgres:// or postgresql:// URL',
    }),
  /**
   * `require` encrypts the connection to PostgreSQL (the default). `disable` is
   * for a database reached only over a private network, such as the Compose
   * network of an install.
   */
  DATABASE_TLS: z.enum(['require', 'disable']).default('require'),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  HOST: z.string().trim().min(1).default('127.0.0.1'),
  PORT: z.coerce.number().int().min(0).max(65535).default(8787),
  /** The built web app. Required outside development. */
  WEB_DIST_DIR: z.string().trim().min(1).optional(),
  CLIENT_IP_HEADER: z
    .string()
    .trim()
    .regex(CLIENT_IP_HEADER_PATTERN, 'must be a single HTTP header name')
    .optional(),
  APP_PUBLIC_URL: z.url().optional(),
  /** How long shutdown waits for in-flight requests before closing them. */
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(25_000),
});

export interface ServerConfig {
  readonly environment: z.infer<typeof DeploymentEnvironmentSchema>;
  readonly databaseUrl: string;
  readonly databaseRequireTls: boolean;
  readonly databasePoolMax: number;
  readonly host: string;
  readonly port: number;
  readonly webDistDir: string | undefined;
  readonly shutdownTimeoutMs: number;
  /** The `ApiBindings` every request receives (without `REMOTE_ADDRESS`). */
  readonly bindings: ApiBindings;
}

export class ServerConfigError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`Invalid server configuration: ${problems.join('; ')}`);
    this.name = 'ServerConfigError';
  }
}

/**
 * Validates `process.env` once at startup. Problems name the variable and never
 * its value, so a bad secret is not echoed into the log.
 */
export function loadServerConfig(
  source: Readonly<Record<string, string | undefined>>,
): ServerConfig {
  const defined = Object.fromEntries(
    Object.entries(source).filter(
      (entry): entry is [string, string] => entry[1] !== undefined && entry[1].trim() !== '',
    ),
  );
  const parsed = ServerEnvSchema.safeParse(defined);
  if (!parsed.success) {
    throw new ServerConfigError(
      parsed.error.issues.map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`),
    );
  }
  const env = parsed.data;
  if (env.ENVIRONMENT !== 'development' && env.WEB_DIST_DIR === undefined) {
    throw new ServerConfigError(['WEB_DIST_DIR: required outside development']);
  }

  // The Worker `ApiBindings` shape: the validated values plus every other
  // variable, so the existing config resolvers read them unchanged.
  const passthrough = Object.fromEntries(
    Object.entries(defined).filter(([name]) => name !== 'DATABASE_URL'),
  );
  const bindings: ApiBindings = {
    ...passthrough,
    ENVIRONMENT: env.ENVIRONMENT,
    RELEASE_VERSION: env.RELEASE_VERSION,
  };

  return {
    environment: env.ENVIRONMENT,
    databaseUrl: env.DATABASE_URL,
    databaseRequireTls: env.DATABASE_TLS === 'require',
    databasePoolMax: env.DATABASE_POOL_MAX,
    host: env.HOST,
    port: env.PORT,
    webDistDir: env.WEB_DIST_DIR,
    shutdownTimeoutMs: env.SHUTDOWN_TIMEOUT_MS,
    bindings,
  };
}
