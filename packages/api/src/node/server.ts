import { existsSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { serve, type HttpBindings, type Http2Bindings } from '@hono/node-server';
import { createApp } from '../app.js';
import type { ApiBindings } from '../config.js';
import type { DependencyFactory } from '../dependencies.js';
import type { ServerConfig } from './config.js';
import { createSharedDatabase } from './database.js';
import { startSalesTaxScheduler, type SalesTaxScheduler } from './scheduler.js';
import { registerWebRoutes } from './web.js';

export interface RunningServer {
  readonly port: number;
  /**
   * Stops accepting requests, lets in-flight requests finish (up to the
   * configured timeout), stops the scheduler, and closes the database pool.
   * Safe to call more than once.
   */
  shutdown(): Promise<void>;
}

export interface StartServerOptions {
  readonly config: ServerConfig;
  /** Tests replace the PostgreSQL pool with an in-memory graph. */
  readonly dependencyFactory?: DependencyFactory;
  readonly closeDatabase?: () => Promise<void>;
  readonly clock?: () => Date;
  /** Tests turn the scheduler off so no timer outlives them. */
  readonly scheduler?: boolean;
}

/**
 * One structured line per request: method, path (never the query string, which
 * can carry tokens), status, duration, and the request ID the response carries.
 */
async function accessLogged(
  request: Request,
  handle: () => Promise<Response> | Response,
): Promise<Response> {
  const started = performance.now();
  const response = await handle();
  console.log(
    JSON.stringify({
      level: 'info',
      event: 'http.request',
      method: request.method,
      path: new URL(request.url).pathname,
      status: response.status,
      durationMs: Math.round(performance.now() - started),
      requestId: response.headers.get('X-Request-Id'),
    }),
  );
  return response;
}

function log(event: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ level: 'info', event, ...fields }));
}

/**
 * The single Node.js process of an install: API, web app, staff help, and the
 * daily sales tax job on one origin (ADR 0018).
 */
export async function startServer(options: StartServerOptions): Promise<RunningServer> {
  const { config } = options;
  const clock = options.clock ?? (() => new Date());

  let database: ReturnType<typeof createSharedDatabase> | undefined;
  let dependencyFactory = options.dependencyFactory;
  let closeDatabase = options.closeDatabase;
  if (dependencyFactory === undefined) {
    database = createSharedDatabase(config, clock);
    dependencyFactory = database.dependencyFactory;
    closeDatabase = database.close;
  }

  const app = createApp({ dependencyFactory, clock });

  if (config.webDistDir !== undefined) {
    if (!existsSync(config.webDistDir)) {
      throw new Error('WEB_DIST_DIR does not exist. Build the web app first.');
    }
    registerWebRoutes(app, { distDir: config.webDistDir });
  }

  const server = serve({
    fetch: (request, env: HttpBindings | Http2Bindings) => {
      const bindings: ApiBindings = {
        ...config.bindings,
        ...(env.incoming.socket.remoteAddress === undefined
          ? {}
          : { REMOTE_ADDRESS: env.incoming.socket.remoteAddress }),
      };
      return accessLogged(request, () => app.fetch(request, bindings));
    },
    hostname: config.host,
    port: config.port,
  }) as Server;

  server.on('error', (error: Error) => {
    // After startup: log the kind only, never the message.
    console.error(JSON.stringify({ level: 'error', event: 'server.error', errorName: error.name }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    if (server.listening) {
      resolve();
    } else {
      server.once('listening', () => {
        resolve();
      });
    }
  });
  const port = (server.address() as AddressInfo).port;
  log('server.listening', { port, environment: config.environment });

  const scheduler: SalesTaxScheduler | undefined =
    options.scheduler === false
      ? undefined
      : startSalesTaxScheduler({
          env: config.bindings,
          dependencyFactory,
          now: clock,
        });
  if (scheduler !== undefined) {
    log('scheduler.started', { nextRunAt: scheduler.nextRunAt().toISOString() });
  }

  let shuttingDown: Promise<void> | undefined;
  const shutdown = (): Promise<void> => {
    shuttingDown ??= (async () => {
      log('server.shutting_down');
      const closed = new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
      // Idle keep-alive connections would otherwise hold close() open.
      server.closeIdleConnections();
      const timeout = setTimeout(() => {
        server.closeAllConnections();
      }, config.shutdownTimeoutMs);
      try {
        await closed;
      } finally {
        clearTimeout(timeout);
      }
      await scheduler?.stop();
      await closeDatabase?.();
      log('server.stopped');
    })();
    return shuttingDown;
  };

  return { port, shutdown };
}
