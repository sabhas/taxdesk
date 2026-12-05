import { createSqlExecutor, type SqlExecutor } from '@taxdesk/database';
import { composeDependencies, type DependencyFactory } from '../dependencies.js';
import { resolveAuthConfig } from '../config.js';
import { createPostgresRepositories, createPostgresUnitOfWork } from '../repositories/postgres.js';
import type { ServerConfig } from './config.js';

export interface SharedDatabase {
  readonly executor: SqlExecutor;
  /** A dependency factory over the shared pool; closing a request's graph leaves the pool open. */
  readonly dependencyFactory: DependencyFactory;
  /** Ends the pool. Call once, after in-flight requests have finished. */
  readonly close: () => Promise<void>;
}

/**
 * One postgres-js pool for the life of the process (replacing the Worker's
 * client per request). The pool connects lazily, so a database that is down at
 * startup surfaces as failing requests and a failing `/health` readiness check,
 * not a crash.
 */
export function createSharedDatabase(
  config: Pick<ServerConfig, 'databaseUrl' | 'databaseRequireTls' | 'databasePoolMax'>,
  clock: () => Date = () => new Date(),
): SharedDatabase {
  const executor = createSqlExecutor(config.databaseUrl, {
    requireTls: config.databaseRequireTls,
    maxConnections: config.databasePoolMax,
  });
  const dependencyFactory: DependencyFactory = (env) =>
    Promise.resolve(
      composeDependencies({
        repositories: createPostgresRepositories(executor),
        unitOfWork: createPostgresUnitOfWork(executor),
        authConfig: resolveAuthConfig(env),
        clock,
      }),
    );
  return { executor, dependencyFactory, close: () => executor.close() };
}
