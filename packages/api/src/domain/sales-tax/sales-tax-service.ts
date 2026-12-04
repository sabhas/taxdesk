import {
  AUDIT_ACTIONS,
  SALES_TAX_JOB_RUNS_LISTED,
  SALES_TAX_JOB_STALE_HOURS,
  SALES_TAX_REGISTRATIONS,
  SALES_TAX_REGISTRATION_LABELS,
  calendarDateIn,
  newUuidV7,
  periodCoveredOn,
  periodOpeningDate,
  type SalesTaxJobDetail,
  type SalesTaxJobRun,
  type SalesTaxJobStatusResponse,
  type SalesTaxJobTrigger,
  type SalesTaxMapping,
  type SalesTaxMappingEntry,
  type SalesTaxMappingUpdate,
  type SalesTaxRegistration,
} from '@taxdesk/shared';
import type { Repositories, UnitOfWork } from '../../repositories/ports.js';
import { sha256Hex } from '../../crypto/token.js';
import { appendAuditEvent } from '../auth/audit-service.js';
import { AuthError } from '../auth/errors.js';
import type { Actor } from '../auth/types.js';
import type { CaseService } from '../cases/case-service.js';
import type { ServiceTypeRecord } from '../catalog/types.js';
import { personLookup } from '../people.js';
import type { SalesTaxJobRunRecord, SalesTaxSettingsRecord } from './types.js';

export interface SalesTaxServiceDependencies {
  readonly repositories: Repositories;
  readonly unitOfWork: UnitOfWork;
  readonly caseService: CaseService;
  readonly clock: () => Date;
}

const DEFAULT_TIMEZONE = 'Asia/Karachi';
const SETTINGS_ENTITY = 'sales_tax_settings';
const RUN_ENTITY = 'sales_tax_job_run';
const RUN_NOW_SCOPE = 'sales_tax.run_now';

function stale(): AuthError {
  return new AuthError(
    412,
    'PRECONDITION_FAILED',
    'The sales tax settings changed since you loaded them. Refresh, review the latest values, and save again.',
  );
}

function serviceIdFor(
  settings: SalesTaxSettingsRecord,
  registration: SalesTaxRegistration,
): string | null {
  return registration === 'gst' ? settings.gstServiceTypeId : settings.pstServiceTypeId;
}

/** Why the job cannot open cases with this service, or `null` when it can. */
function serviceProblem(
  service: ServiceTypeRecord | null,
): 'service_not_configured' | 'service_archived' | 'service_not_monthly' | null {
  if (service === null) return 'service_not_configured';
  if (service.deletedAt !== null) return 'service_archived';
  if (service.filingFrequency !== 'monthly' || service.monthlyDueDay === null) {
    return 'service_not_monthly';
  }
  return null;
}

function warningFor(
  registration: SalesTaxRegistration,
  problem: ReturnType<typeof serviceProblem>,
): string | null {
  const label = SALES_TAX_REGISTRATION_LABELS[registration];
  switch (problem) {
    case 'service_not_configured':
      return `No service is chosen, so no monthly cases are opened for ${label}-registered clients.`;
    case 'service_archived':
      return `The chosen service is archived, so no monthly cases are opened for ${label}-registered clients. Choose an active monthly service.`;
    case 'service_not_monthly':
      return `The chosen service is not monthly, so no monthly cases are opened for ${label}-registered clients. Choose a monthly service.`;
    case null:
      return null;
  }
}

/** The structured, allow-listed operational log line. IDs and counts only. */
function logRun(record: SalesTaxJobRunRecord, level: 'info' | 'error'): void {
  const line = JSON.stringify({
    level,
    event: 'sales_tax_job.run_finished',
    runId: record.id,
    trigger: record.trigger,
    period: record.taxPeriod,
    status: record.status,
    created: record.createdCount,
    skipped: record.skippedCount,
    failed: record.failedCount,
  });
  if (level === 'error') {
    console.error(line);
  } else {
    console.info(line);
  }
}

/**
 * Monthly sales tax return cases (Epic 10, ADR 0016): the registration-to-
 * service mapping, the job that opens each registered client's case for the
 * previous month, its run history, and "Run now". The scheduled handler and
 * the route share `runJob`, so both follow the same rules and duplicate guard.
 */
export class SalesTaxService {
  constructor(private readonly dependencies: SalesTaxServiceDependencies) {}

  private get repositories(): Repositories {
    return this.dependencies.repositories;
  }

  private async timezone(): Promise<string> {
    return (await this.repositories.firm.get())?.timezone ?? DEFAULT_TIMEZONE;
  }

  // -------------------------------------------------------------------------
  // Mapping (TD-1005)
  // -------------------------------------------------------------------------

  private async toMapping(settings: SalesTaxSettingsRecord): Promise<SalesTaxMapping> {
    const entries: SalesTaxMappingEntry[] = [];
    for (const registration of SALES_TAX_REGISTRATIONS) {
      const id = serviceIdFor(settings, registration);
      const service = id === null ? null : await this.repositories.serviceTypes.findById(id);
      entries.push({
        registration,
        service:
          service === null
            ? null
            : {
                id: service.id,
                name: service.name,
                filingFrequency: service.filingFrequency,
                state: service.deletedAt === null ? 'active' : 'archived',
              },
        warning: warningFor(registration, serviceProblem(service)),
      });
    }
    return { entries, updatedAt: settings.updatedAt, version: settings.version };
  }

  async getMapping(): Promise<SalesTaxMapping> {
    return await this.toMapping(await this.repositories.salesTax.getSettings());
  }

  private async assertMappable(field: string, serviceId: string | null): Promise<void> {
    if (serviceId === null) {
      return;
    }
    const service = await this.repositories.serviceTypes.findById(serviceId);
    if (serviceProblem(service) !== null) {
      throw new AuthError(400, 'SALES_TAX_SERVICE_INVALID', 'Choose an active monthly service.', {
        errors: [{ field, message: 'Choose an active monthly service.' }],
      });
    }
  }

  async updateMapping(input: {
    readonly actor: Actor;
    readonly request: SalesTaxMappingUpdate;
    readonly expectedVersion: number;
    readonly requestId: string;
  }): Promise<SalesTaxMapping> {
    const now = this.dependencies.clock();
    const current = await this.repositories.salesTax.getSettings();
    if (current.version !== input.expectedVersion) {
      throw stale();
    }
    const { gstServiceTypeId, pstServiceTypeId } = input.request;
    if (
      gstServiceTypeId === current.gstServiceTypeId &&
      pstServiceTypeId === current.pstServiceTypeId
    ) {
      return await this.toMapping(current);
    }
    await this.assertMappable('gstServiceTypeId', gstServiceTypeId);
    await this.assertMappable('pstServiceTypeId', pstServiceTypeId);
    const updated = await this.dependencies.unitOfWork.run(async (repositories) => {
      const next = await repositories.salesTax.updateSettings({
        gstServiceTypeId,
        pstServiceTypeId,
        updatedBy: input.actor.userId,
        expectedVersion: input.expectedVersion,
        at: now.toISOString(),
      });
      if (next === null) {
        throw stale();
      }
      await appendAuditEvent(repositories.audit, now, {
        actorUserId: input.actor.userId,
        action: AUDIT_ACTIONS.salesTaxMappingUpdated,
        entityType: SETTINGS_ENTITY,
        entityId: null,
        requestId: input.requestId,
        metadata: {
          previousGstServiceTypeId: current.gstServiceTypeId,
          gstServiceTypeId,
          previousPstServiceTypeId: current.pstServiceTypeId,
          pstServiceTypeId,
        },
      });
      return next;
    });
    return await this.toMapping(updated);
  }

  // -------------------------------------------------------------------------
  // The monthly job (TD-1006)
  // -------------------------------------------------------------------------

  /**
   * Opens every missing case for the current period: the month before the one
   * "today" falls in, in the firm timezone. A client is included only when its
   * flag was turned on before the period's opening date, so the first case is
   * for the month the flag was turned on. One client's failure is recorded and
   * the run carries on. The finished run is recorded once, append-only.
   */
  async runJob(input: {
    readonly trigger: SalesTaxJobTrigger;
    readonly requestedBy: string | null;
    readonly requestId: string;
    readonly runId?: string;
  }): Promise<SalesTaxJobRunRecord> {
    const startedAt = this.dependencies.clock();
    const runId = input.runId ?? newUuidV7(startedAt.getTime());
    const timeZone = await this.timezone();
    const taxPeriod = periodCoveredOn(calendarDateIn(timeZone, startedAt));
    const openingDate = periodOpeningDate(taxPeriod);
    const details: SalesTaxJobDetail[] = [];
    let createdCount = 0;
    let skippedCount = 0;
    let failedCount = 0;
    let runFailed = false;

    try {
      const settings = await this.repositories.salesTax.getSettings();
      for (const registration of SALES_TAX_REGISTRATIONS) {
        const clients = (
          await this.repositories.clients.listSalesTaxRegistered(registration)
        ).filter((client) => {
          const since =
            registration === 'gst' ? client.salesTax.gstSince : client.salesTax.pstSince;
          return since !== null && calendarDateIn(timeZone, new Date(since)) < openingDate;
        });
        const serviceId = serviceIdFor(settings, registration);
        const service =
          serviceId === null ? null : await this.repositories.serviceTypes.findById(serviceId);
        const problem = serviceProblem(service);
        if (problem !== null || service === null) {
          skippedCount += clients.length;
          details.push({
            registration,
            outcome: problem ?? 'service_not_configured',
            clientId: null,
            clientCode: null,
            caseId: null,
            caseCode: null,
          });
          continue;
        }
        for (const client of clients) {
          if (client.deletedAt !== null) {
            skippedCount += 1;
            details.push({
              registration,
              outcome: 'client_archived',
              clientId: client.id,
              clientCode: client.clientCode,
              caseId: null,
              caseCode: null,
            });
            continue;
          }
          try {
            const result = await this.dependencies.caseService.openMonthlyCase({
              clientId: client.id,
              service,
              taxPeriod,
              runId,
              requestId: input.requestId,
            });
            if (result.outcome === 'created') {
              createdCount += 1;
              details.push({
                registration,
                outcome: 'created',
                clientId: client.id,
                clientCode: client.clientCode,
                caseId: result.record.id,
                caseCode: result.record.caseCode,
              });
            } else {
              // An existing case is the normal daily outcome after the 1st, so
              // it is counted but not listed; an archived client is listed.
              skippedCount += 1;
              if (result.outcome === 'client_unavailable') {
                details.push({
                  registration,
                  outcome: 'client_archived',
                  clientId: client.id,
                  clientCode: client.clientCode,
                  caseId: null,
                  caseCode: null,
                });
              }
            }
          } catch (error) {
            failedCount += 1;
            details.push({
              registration,
              outcome: 'client_failed',
              clientId: client.id,
              clientCode: client.clientCode,
              caseId: null,
              caseCode: null,
            });
            console.error(
              JSON.stringify({
                level: 'error',
                event: 'sales_tax_job.client_failed',
                runId,
                clientId: client.id,
                errorName: error instanceof Error ? error.name : 'UnknownError',
              }),
            );
          }
        }
      }
    } catch (error) {
      runFailed = true;
      details.push({
        registration: null,
        outcome: 'run_failed',
        clientId: null,
        clientCode: null,
        caseId: null,
        caseCode: null,
      });
      console.error(
        JSON.stringify({
          level: 'error',
          event: 'sales_tax_job.run_failed',
          runId,
          errorName: error instanceof Error ? error.name : 'UnknownError',
        }),
      );
    }

    const finishedAt = this.dependencies.clock();
    const record: SalesTaxJobRunRecord = {
      id: runId,
      trigger: input.trigger,
      taxPeriod,
      status: runFailed || failedCount > 0 ? 'failed' : 'succeeded',
      startedAt: startedAt.toISOString(),
      finishedAt: (finishedAt < startedAt ? startedAt : finishedAt).toISOString(),
      createdCount,
      skippedCount,
      failedCount,
      details,
      requestedBy: input.requestedBy,
      requestId: input.requestId,
    };
    await this.dependencies.unitOfWork.run(async (repositories) => {
      await repositories.salesTax.insertRun(record);
      await appendAuditEvent(repositories.audit, finishedAt, {
        actorUserId: input.requestedBy,
        action:
          record.status === 'succeeded'
            ? AUDIT_ACTIONS.salesTaxJobRunCompleted
            : AUDIT_ACTIONS.salesTaxJobRunFailed,
        entityType: RUN_ENTITY,
        entityId: record.id,
        requestId: input.requestId,
        metadata: {
          trigger: record.trigger,
          period: record.taxPeriod,
          created: record.createdCount,
          skipped: record.skippedCount,
          failed: record.failedCount,
        },
      });
    });
    logRun(record, record.status === 'succeeded' ? 'info' : 'error');
    return record;
  }

  // -------------------------------------------------------------------------
  // Run history and "Run now" (TD-1007)
  // -------------------------------------------------------------------------

  private async toRun(record: SalesTaxJobRunRecord): Promise<SalesTaxJobRun> {
    const lookup = personLookup(this.repositories.users);
    return {
      id: record.id,
      trigger: record.trigger,
      period: record.taxPeriod,
      status: record.status,
      startedAt: record.startedAt,
      finishedAt: record.finishedAt,
      createdCount: record.createdCount,
      skippedCount: record.skippedCount,
      failedCount: record.failedCount,
      details: record.details.map((detail) => ({ ...detail })),
      requestedBy: await lookup(record.requestedBy),
    };
  }

  async status(): Promise<SalesTaxJobStatusResponse> {
    const runs = await this.repositories.salesTax.listRuns(SALES_TAX_JOB_RUNS_LISTED);
    const lastSucceededAt = await this.repositories.salesTax.lastSucceededAt();
    const now = this.dependencies.clock().getTime();
    const staleAfterMs = SALES_TAX_JOB_STALE_HOURS * 60 * 60 * 1000;
    return {
      runs: await Promise.all(runs.map((run) => this.toRun(run))),
      lastSucceededAt,
      stale: lastSucceededAt === null || now - new Date(lastSucceededAt).getTime() > staleAfterMs,
    };
  }

  /**
   * "Run now": the same job as the schedule. The idempotency key is claimed
   * (and the run ID stored) before the run starts, so a retry with the same
   * key returns that run instead of starting another.
   */
  async runNow(input: {
    readonly actor: Actor;
    readonly idempotencyKey: string;
    readonly requestId: string;
  }): Promise<{ readonly run: SalesTaxJobRun; readonly replayed: boolean }> {
    const now = this.dependencies.clock();
    const runId = newUuidV7(now.getTime());
    const claim = await this.dependencies.unitOfWork.run(async (repositories) => {
      const begun = await repositories.idempotency.begin({
        actorUserId: input.actor.userId,
        scope: RUN_NOW_SCOPE,
        key: input.idempotencyKey,
        requestHash: await sha256Hex(JSON.stringify({ action: 'run_now' })),
        at: now.toISOString(),
      });
      if (begun.kind === 'conflict') {
        throw new AuthError(
          409,
          'IDEMPOTENCY_KEY_REUSED',
          'This idempotency key was already used for a different request. Start the action again.',
        );
      }
      if (begun.kind === 'replay') {
        const stored = begun.response as { runId?: unknown } | null;
        return { replayRunId: typeof stored?.runId === 'string' ? stored.runId : null };
      }
      await repositories.idempotency.complete({
        actorUserId: input.actor.userId,
        scope: RUN_NOW_SCOPE,
        key: input.idempotencyKey,
        resourceId: runId,
        response: { runId },
      });
      await appendAuditEvent(repositories.audit, now, {
        actorUserId: input.actor.userId,
        action: AUDIT_ACTIONS.salesTaxJobRunRequested,
        entityType: RUN_ENTITY,
        entityId: runId,
        requestId: input.requestId,
        metadata: { trigger: 'manual' },
      });
      return { replayRunId: undefined };
    });
    if (claim.replayRunId !== undefined) {
      const existing =
        claim.replayRunId === null
          ? null
          : await this.repositories.salesTax.findRun(claim.replayRunId);
      if (existing === null) {
        throw new AuthError(
          409,
          'SALES_TAX_RUN_NOT_FOUND',
          'That run has not finished. Refresh the run history, or start a new run.',
        );
      }
      return { run: await this.toRun(existing), replayed: true };
    }
    const record = await this.runJob({
      trigger: 'manual',
      requestedBy: input.actor.userId,
      requestId: input.requestId,
      runId,
    });
    return { run: await this.toRun(record), replayed: false };
  }
}
