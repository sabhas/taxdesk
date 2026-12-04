import { useEffect, useState, type SubmitEvent } from 'react';
import { LoaderCircle, Play } from 'lucide-react';
import {
  SALES_TAX_JOB_OUTCOME_LABELS,
  SALES_TAX_JOB_STALE_HOURS,
  SALES_TAX_REGISTRATIONS,
  SALES_TAX_REGISTRATION_CATEGORIES,
  SALES_TAX_REGISTRATION_LABELS,
  formatTaxPeriod,
  type SalesTaxJobRun,
  type SalesTaxJobStatusResponse,
  type SalesTaxMapping,
  type SalesTaxRegistration,
  type ServiceType,
} from '@taxdesk/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { Field, FieldDescription, FieldGroup, FieldLabel } from '@/components/ui/field';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { newRequestId } from '../api-client.js';
import { listServiceTypes } from '../case-api.js';
import {
  ErrorAlert,
  InfoNotice,
  LoadingMessage,
  SuccessNotice,
  type ErrorNotice,
} from '../components/feedback.js';
import {
  getSalesTaxJobStatus,
  getSalesTaxMapping,
  runSalesTaxJobNow,
  updateSalesTaxMapping,
} from '../sales-tax-api.js';
import { formatDateTime } from './cases/case-format.js';
import { toErrorNotice } from './error-notice.js';

type Choices = Record<SalesTaxRegistration, string>;

function choicesFrom(mapping: SalesTaxMapping): Choices {
  const choice = (registration: SalesTaxRegistration) =>
    mapping.entries.find((entry) => entry.registration === registration)?.service?.id ?? '';
  return { gst: choice('gst'), pst: choice('pst') };
}

function runSummary(run: SalesTaxJobRun): string {
  return `${String(run.createdCount)} opened, ${String(run.skippedCount)} skipped, ${String(run.failedCount)} failed`;
}

/**
 * Monthly sales tax returns (Epic 10): which service each registration opens,
 * the job's recent runs, and "Run now". Readers see it; administrators change it.
 */
export function SalesTaxSettingsCard({ canManage }: { canManage: boolean }) {
  const [mapping, setMapping] = useState<SalesTaxMapping | null>(null);
  const [status, setStatus] = useState<SalesTaxJobStatusResponse | null>(null);
  const [services, setServices] = useState<readonly ServiceType[]>([]);
  const [choices, setChoices] = useState<Choices>({ gst: '', pst: '' });
  const [notice, setNotice] = useState<ErrorNotice | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [running, setRunning] = useState(false);
  const [runKey, setRunKey] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void Promise.all([
      getSalesTaxMapping(controller.signal),
      getSalesTaxJobStatus(controller.signal),
      // The service list is only for choosing; the mapping names its services.
      listServiceTypes('active', controller.signal).catch(() => ({ serviceTypes: [] })),
    ])
      .then(([loadedMapping, loadedStatus, serviceList]) => {
        setMapping(loadedMapping);
        setChoices(choicesFrom(loadedMapping));
        setStatus(loadedStatus);
        setServices(serviceList.serviceTypes);
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setNotice(toErrorNotice(error, 'Could not load the monthly sales tax settings'));
        }
      });
    return () => {
      controller.abort();
    };
  }, []);

  async function save(event: SubmitEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (mapping === null) return;
    setSaving(true);
    setNotice(null);
    setSuccess(null);
    try {
      const updated = await updateSalesTaxMapping(
        {
          gstServiceTypeId: choices.gst.length === 0 ? null : choices.gst,
          pstServiceTypeId: choices.pst.length === 0 ? null : choices.pst,
        },
        mapping.version,
      );
      setMapping(updated);
      setChoices(choicesFrom(updated));
      setSuccess('Monthly return services saved.');
    } catch (error) {
      setNotice(toErrorNotice(error, 'Could not save the monthly return services'));
    } finally {
      setSaving(false);
    }
  }

  async function runNow(): Promise<void> {
    // One key per click; a retry after a dropped response reuses it.
    const key = runKey ?? newRequestId();
    setRunKey(key);
    setRunning(true);
    setNotice(null);
    setSuccess(null);
    try {
      const run = await runSalesTaxJobNow(key);
      setRunKey(null);
      setSuccess(
        `Run for ${formatTaxPeriod(run.period)} ${run.status === 'succeeded' ? 'finished' : 'finished with failures'}: ${runSummary(run)}.`,
      );
      setStatus(await getSalesTaxJobStatus());
    } catch (error) {
      setNotice(toErrorNotice(error, 'Could not run the monthly job'));
    } finally {
      setRunning(false);
    }
  }

  const monthlyServices = services.filter((service) => service.filingFrequency === 'monthly');

  return (
    <Card className="mt-5 max-w-3xl">
      <CardHeader>
        <CardTitle>
          <h2 className="text-base font-semibold">Monthly sales tax returns</h2>
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-5">
        <p className="text-sm text-muted-foreground">
          Each day at 00:05 the monthly job opens a return case for every client registered for GST
          or PST that does not yet have one for the month just ended. A client registered during a
          month gets its first case for that month.
        </p>
        {notice !== null && <ErrorAlert notice={notice} />}
        {success !== null && <SuccessNotice>{success}</SuccessNotice>}
        {mapping === null || status === null ? (
          notice === null && <LoadingMessage>Loading monthly sales tax settings…</LoadingMessage>
        ) : (
          <>
            {status.stale && (
              <InfoNotice tone="warning">
                {status.lastSucceededAt === null
                  ? 'The monthly job has not completed a run yet.'
                  : `The monthly job has not completed a run in the last ${String(SALES_TAX_JOB_STALE_HOURS)} hours (last success ${formatDateTime(status.lastSucceededAt)}).`}{' '}
                Check the run history below{canManage ? ', then use Run now' : ''}.
              </InfoNotice>
            )}
            <form onSubmit={(event) => void save(event)}>
              <FieldGroup>
                {SALES_TAX_REGISTRATIONS.map((registration) => {
                  const entry = mapping.entries.find((item) => item.registration === registration);
                  const current = entry?.service ?? null;
                  const id = `sales-tax-${registration}`;
                  return (
                    <Field key={registration}>
                      <FieldLabel htmlFor={id}>
                        Service opened for clients registered for{' '}
                        {SALES_TAX_REGISTRATION_LABELS[registration]}
                      </FieldLabel>
                      <NativeSelect
                        id={id}
                        className="w-full"
                        disabled={!canManage}
                        aria-describedby={`${id}-help`}
                        value={choices[registration]}
                        onChange={(event) => {
                          const value = event.target.value;
                          setChoices((previous) => ({ ...previous, [registration]: value }));
                        }}
                      >
                        <NativeSelectOption value="">Open no cases</NativeSelectOption>
                        {current !== null &&
                          !monthlyServices.some((service) => service.id === current.id) && (
                            <NativeSelectOption value={current.id}>
                              {current.name}
                              {current.state === 'archived' ? ' (archived)' : ''}
                            </NativeSelectOption>
                          )}
                        {monthlyServices.map((service) => (
                          <NativeSelectOption key={service.id} value={service.id}>
                            {service.name}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                      <FieldDescription id={`${id}-help`}>
                        {entry?.warning ??
                          `The ${SALES_TAX_REGISTRATION_CATEGORIES[registration]} service opened each month. Only active monthly services can be chosen.`}
                      </FieldDescription>
                    </Field>
                  );
                })}
              </FieldGroup>
              {canManage && (
                <CardFooter className="mt-4 justify-end gap-2 px-0">
                  <Button type="submit" disabled={saving} aria-busy={saving}>
                    {saving && <LoaderCircle aria-hidden="true" className="animate-spin" />}
                    {saving ? 'Saving…' : 'Save services'}
                  </Button>
                </CardFooter>
              )}
            </form>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">Recent runs</h3>
              {canManage && (
                <Button
                  type="button"
                  variant="outline"
                  disabled={running}
                  aria-busy={running}
                  onClick={() => void runNow()}
                >
                  {running ? (
                    <LoaderCircle aria-hidden="true" className="animate-spin" />
                  ) : (
                    <Play aria-hidden="true" />
                  )}
                  {running ? 'Running…' : 'Run now'}
                </Button>
              )}
            </div>
            {status.runs.length === 0 ? (
              <p className="text-sm text-muted-foreground">No runs yet.</p>
            ) : (
              <Table>
                <TableCaption className="sr-only">
                  The monthly job’s most recent runs, newest first.
                </TableCaption>
                <TableHeader>
                  <TableRow>
                    <TableHead>Started</TableHead>
                    <TableHead>Period</TableHead>
                    <TableHead>Trigger</TableHead>
                    <TableHead>Result</TableHead>
                    <TableHead>Outcome</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {status.runs.map((run) => (
                    <TableRow key={run.id}>
                      <TableCell>{formatDateTime(run.startedAt)}</TableCell>
                      <TableCell>{formatTaxPeriod(run.period)}</TableCell>
                      <TableCell>
                        {run.trigger === 'schedule'
                          ? 'Scheduled'
                          : `Run now${run.requestedBy === null ? '' : ` by ${run.requestedBy.displayName}`}`}
                      </TableCell>
                      <TableCell>
                        <Badge variant={run.status === 'succeeded' ? 'success' : 'destructive'}>
                          {run.status === 'succeeded' ? 'Succeeded' : 'Failed'}
                        </Badge>
                      </TableCell>
                      <TableCell>
                        <div>{runSummary(run)}</div>
                        {run.details.some(
                          (detail) =>
                            detail.outcome !== 'created' && detail.outcome !== 'case_exists',
                        ) && (
                          <ul className="mt-1 list-disc pl-4 text-xs text-muted-foreground">
                            {run.details
                              .filter(
                                (detail) =>
                                  detail.outcome !== 'created' && detail.outcome !== 'case_exists',
                              )
                              .slice(0, 5)
                              .map((detail, index) => (
                                <li
                                  key={`${detail.outcome}-${detail.clientId ?? ''}-${String(index)}`}
                                >
                                  {detail.registration === null
                                    ? ''
                                    : `${SALES_TAX_REGISTRATION_LABELS[detail.registration]}: `}
                                  {SALES_TAX_JOB_OUTCOME_LABELS[detail.outcome]}
                                  {detail.clientCode === null ? '' : ` (${detail.clientCode})`}
                                </li>
                              ))}
                          </ul>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
