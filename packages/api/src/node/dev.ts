/**
 * Local development entry (`pnpm dev:api`): fills in the settings a developer
 * should not have to repeat, then starts the same server as production. Real
 * environment variables, `.env`, `.env.local` and `packages/api/.dev.vars`
 * always win over these defaults. The database matches `docker-compose.dev.yml`.
 */
const DEFAULTS: Readonly<Record<string, string>> = {
  ENVIRONMENT: 'development',
  RELEASE_VERSION: '0.0.0-dev',
  DATABASE_URL: 'postgres://taxdesk:taxdesk@localhost:5432/taxdesk_development',
  DATABASE_TLS: 'disable',
  PORT: '8787',
  APP_ORIGIN: 'http://localhost:5173',
  APP_PUBLIC_URL: 'http://localhost:5173',
};

for (const [name, value] of Object.entries(DEFAULTS)) {
  const current = process.env[name];
  if (current === undefined || current.trim() === '') {
    process.env[name] = value;
  }
}

await import('./main.js');
