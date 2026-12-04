import { createApp } from './app.js';
import type { ApiBindings } from './config.js';
import { runScheduledSalesTaxJob } from './scheduled.js';

export { createApp, type CreateAppOptions } from './app.js';
export type { AppEnv } from './types.js';

const app = createApp();

export default {
  fetch: app.fetch,
  // Daily cron trigger (wrangler.toml): the monthly sales tax job (Epic 10).
  scheduled(controller, env, context) {
    context.waitUntil(runScheduledSalesTaxJob(env, controller.scheduledTime));
  },
} satisfies ExportedHandler<ApiBindings>;
