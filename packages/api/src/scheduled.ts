import type { ApiBindings } from './config.js';
import { createDefaultDependencies, type DependencyFactory } from './dependencies.js';

/**
 * The Worker's cron handler (Epic 10, ADR 0016). A daily trigger runs the
 * monthly sales tax job; it opens any missing return case for the current
 * period, so a missed or failed run is repaired by the next day's run.
 */
export async function runScheduledSalesTaxJob(
  env: ApiBindings,
  scheduledTime: number,
  dependencyFactory: DependencyFactory = (bindings) => createDefaultDependencies(bindings),
): Promise<void> {
  const requestId = `cron-${new Date(scheduledTime).toISOString()}`;
  let dependencies;
  try {
    dependencies = await dependencyFactory(env);
  } catch (error) {
    console.error(
      JSON.stringify({
        level: 'error',
        event: 'sales_tax_job.unavailable',
        requestId,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      }),
    );
    throw error;
  }
  try {
    await dependencies.salesTaxService.runJob({
      trigger: 'schedule',
      requestedBy: null,
      requestId,
    });
  } finally {
    await dependencies.close();
  }
}
