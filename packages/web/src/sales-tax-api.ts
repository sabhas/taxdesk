import {
  SalesTaxJobRunSchema,
  SalesTaxJobStatusResponseSchema,
  SalesTaxMappingSchema,
  type SalesTaxJobRun,
  type SalesTaxJobStatusResponse,
  type SalesTaxMapping,
  type SalesTaxMappingUpdate,
} from '@taxdesk/shared';
import { apiRequest } from './api-client.js';

/**
 * Monthly sales tax returns (Epic 10): the registration-to-service mapping and
 * the monthly job's runs, both on the Firm settings page.
 */

function signalOption(signal: AbortSignal | undefined) {
  return signal === undefined ? {} : { signal };
}

export async function getSalesTaxMapping(signal?: AbortSignal): Promise<SalesTaxMapping> {
  return await apiRequest('/api/v1/firm/sales-tax/mapping', SalesTaxMappingSchema, {
    sessionScoped: true,
    ...signalOption(signal),
  });
}

export async function updateSalesTaxMapping(
  request: SalesTaxMappingUpdate,
  version: number,
): Promise<SalesTaxMapping> {
  return await apiRequest('/api/v1/firm/sales-tax/mapping', SalesTaxMappingSchema, {
    method: 'PUT',
    body: request,
    ifMatch: version,
    sessionScoped: true,
  });
}

export async function getSalesTaxJobStatus(
  signal?: AbortSignal,
): Promise<SalesTaxJobStatusResponse> {
  return await apiRequest('/api/v1/firm/sales-tax/runs', SalesTaxJobStatusResponseSchema, {
    sessionScoped: true,
    ...signalOption(signal),
  });
}

/** Runs the job now. Reuse one key per click so a retry never runs it twice. */
export async function runSalesTaxJobNow(idempotencyKey: string): Promise<SalesTaxJobRun> {
  return await apiRequest('/api/v1/firm/sales-tax/runs', SalesTaxJobRunSchema, {
    method: 'POST',
    body: {},
    idempotencyKey,
    sessionScoped: true,
  });
}
