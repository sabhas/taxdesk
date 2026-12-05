import { loadServerConfig, ServerConfigError } from './config.js';
import { startServer } from './server.js';

/**
 * Entry point of the Node.js server: `node dist/server.js`, or `pnpm dev:api`.
 * Configuration comes from the environment (and, in development, from the
 * root `.env` / `.env.local` files via `node --env-file`).
 */
async function main(): Promise<void> {
  let config;
  try {
    config = loadServerConfig(process.env);
  } catch (error) {
    if (error instanceof ServerConfigError) {
      console.error(
        JSON.stringify({
          level: 'error',
          event: 'server.invalid_config',
          problems: error.problems,
        }),
      );
      process.exit(1);
    }
    throw error;
  }

  const running = await startServer({ config });

  let signalled = false;
  const stop = (signal: string): void => {
    if (signalled) {
      return;
    }
    signalled = true;
    console.log(JSON.stringify({ level: 'info', event: 'server.signal', signal }));
    running.shutdown().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.on('SIGTERM', () => {
    stop('SIGTERM');
  });
  process.on('SIGINT', () => {
    stop('SIGINT');
  });
}

main().catch((error: unknown) => {
  console.error(
    JSON.stringify({
      level: 'error',
      event: 'server.start_failed',
      errorName: error instanceof Error ? error.name : 'UnknownError',
    }),
  );
  process.exit(1);
});
