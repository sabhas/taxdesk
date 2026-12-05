import { describe, expect, it } from 'vitest';
import { DependencyConfigurationError, missingDatabaseFactory } from './dependencies.js';

describe('missingDatabaseFactory', () => {
  // The Node server always passes a factory over its shared pool. Without one
  // there is no database, and database-backed routes must answer 503 rather
  // than guess a connection.
  it('rejects with a configuration error instead of opening a connection', async () => {
    await expect(
      missingDatabaseFactory({ ENVIRONMENT: 'development', RELEASE_VERSION: 'test' }),
    ).rejects.toBeInstanceOf(DependencyConfigurationError);
  });
});
