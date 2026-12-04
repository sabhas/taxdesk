import { useCallback, useEffect, useId, useState } from 'react';
import { Download, Lock } from 'lucide-react';
import type {
  BookkeepingSettings,
  MonthlySummary,
  ProfitAndLoss,
  UnbilledReimbursable,
} from '@taxdesk/shared';
import { Button, buttonVariants } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Field, FieldDescription, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { cn } from '@/lib/utils';
import {
  bookkeepingReportCsvUrl,
  getBookkeepingSettings,
  getMonthlySummary,
  getProfitAndLoss,
  getUnbilledReimbursable,
  updateBookkeepingSettings,
} from '../../bookkeeping-api.js';
import {
  EmptyState,
  ErrorAlert,
  InfoNotice,
  LoadingMessage,
  SuccessNotice,
  type ErrorNotice,
} from '../../components/feedback.js';
import { toErrorNotice } from '../error-notice.js';
import {
  MONTH_NAMES,
  formatDate,
  localToday,
  money,
  monthLabel,
  rangeFor,
  type RangeChoice,
} from './books-format.js';

interface Loaded {
  readonly profitAndLoss: ProfitAndLoss;
  readonly monthly: MonthlySummary | null;
  readonly unbilled: UnbilledReimbursable;
}

function PeriodCard({
  settings,
  onSaved,
}: {
  settings: BookkeepingSettings;
  onSaved: (settings: BookkeepingSettings) => void;
}) {
  const id = useId();
  const [month, setMonth] = useState(String(settings.fiscalYearStartMonth));
  const [lockedThrough, setLockedThrough] = useState(settings.lockedThrough ?? '');
  const [notice, setNotice] = useState<ErrorNotice | null>(null);
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);

  async function save(): Promise<void> {
    setSaving(true);
    setNotice(null);
    setSaved(false);
    try {
      const next = await updateBookkeepingSettings(
        {
          fiscalYearStartMonth: Number(month),
          lockedThrough: lockedThrough === '' ? null : lockedThrough,
        },
        settings.version,
      );
      onSaved(next);
      setSaved(true);
    } catch (error) {
      setNotice(toErrorNotice(error, 'Could not save the period settings'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card className="space-y-4 p-4">
      <h3 className="flex items-center gap-2 text-sm font-semibold">
        <Lock aria-hidden="true" className="size-4" /> Fiscal year and period lock
      </h3>
      {notice !== null && <ErrorAlert notice={notice} />}
      {saved && <SuccessNotice>Period settings saved.</SuccessNotice>}
      <div className="flex flex-wrap items-end gap-3">
        <Field>
          <FieldLabel htmlFor={`${id}-month`}>Fiscal year starts in</FieldLabel>
          <NativeSelect
            id={`${id}-month`}
            value={month}
            onChange={(event) => {
              setMonth(event.target.value);
            }}
          >
            {MONTH_NAMES.map((name, index) => (
              <NativeSelectOption key={name} value={String(index + 1)}>
                {name}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </Field>
        <Field>
          <FieldLabel htmlFor={`${id}-lock`}>Lock books through</FieldLabel>
          <Input
            id={`${id}-lock`}
            type="date"
            value={lockedThrough}
            onChange={(event) => {
              setLockedThrough(event.target.value);
            }}
          />
          <FieldDescription>
            Entries dated on or before this day cannot be posted or reversed. Leave empty for no
            lock.
          </FieldDescription>
        </Field>
        <Button type="button" disabled={saving} aria-busy={saving} onClick={() => void save()}>
          {saving ? 'Saving…' : 'Save'}
        </Button>
      </div>
    </Card>
  );
}

export function BookReportsSection({ canChangePeriod }: { canChangePeriod: boolean }) {
  const id = useId();
  const [settings, setSettings] = useState<BookkeepingSettings | null>(null);
  const [choice, setChoice] = useState<RangeChoice>('month');
  const today = localToday();
  const [custom, setCustom] = useState({ from: `${today.slice(0, 8)}01`, to: today });
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [notice, setNotice] = useState<ErrorNotice | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void getBookkeepingSettings(controller.signal)
      .then(setSettings)
      .catch((error: unknown) => {
        if (!controller.signal.aborted)
          setNotice(toErrorNotice(error, 'Could not load the period settings'));
      });
    return () => {
      controller.abort();
    };
  }, []);

  const range =
    choice === 'custom' ? custom : rangeFor(choice, today, settings?.fiscalYearStartMonth ?? 7);
  const rangeKey = `${range.from}|${range.to}`;
  const ready = settings !== null;

  const load = useCallback(
    async (signal: AbortSignal) => {
      const [from = '', to = ''] = rangeKey.split('|');
      setLoaded(null);
      setNotice(null);
      try {
        const [profitAndLoss, unbilled] = await Promise.all([
          getProfitAndLoss({ from, to }, signal),
          getUnbilledReimbursable({ from, to }, signal),
        ]);
        let monthly: MonthlySummary | null = null;
        try {
          monthly = await getMonthlySummary({ from, to }, signal);
        } catch {
          // A range longer than the monthly summary allows still shows the rest.
          if (signal.aborted) return;
          monthly = null;
        }
        setLoaded({ profitAndLoss, monthly, unbilled });
      } catch (error) {
        if (signal.aborted) return;
        setNotice(toErrorNotice(error, 'Could not load the reports'));
      }
    },
    [rangeKey],
  );

  useEffect(() => {
    if (!ready) return undefined;
    const controller = new AbortController();
    void load(controller.signal);
    return () => {
      controller.abort();
    };
  }, [load, ready]);

  const csv = (
    report: 'profit_and_loss' | 'monthly_summary' | 'unbilled_reimbursable',
    label: string,
  ) => (
    <a
      className={cn(buttonVariants({ variant: 'outline', size: 'sm' }))}
      href={bookkeepingReportCsvUrl(report, range)}
      download
    >
      <Download aria-hidden="true" />
      Export {label} CSV
    </a>
  );

  return (
    <section aria-labelledby={`${id}-heading`} className="space-y-5">
      <h2 id={`${id}-heading`} className="text-lg font-semibold">
        Reports
      </h2>
      <InfoNotice>
        Cash basis: client invoices count when the payment is received, and a reversal counts on the
        day it is posted. Drafts are not included.
      </InfoNotice>
      <div className="flex flex-wrap items-end gap-3">
        <Field>
          <FieldLabel htmlFor={`${id}-range`}>Period</FieldLabel>
          <NativeSelect
            id={`${id}-range`}
            value={choice}
            onChange={(event) => {
              setChoice(event.target.value as RangeChoice);
            }}
          >
            <NativeSelectOption value="month">This month</NativeSelectOption>
            <NativeSelectOption value="quarter">This quarter</NativeSelectOption>
            <NativeSelectOption value="fiscal_year">This fiscal year</NativeSelectOption>
            <NativeSelectOption value="custom">Custom range</NativeSelectOption>
          </NativeSelect>
        </Field>
        {choice === 'custom' && (
          <>
            <Field>
              <FieldLabel htmlFor={`${id}-from`}>From</FieldLabel>
              <Input
                id={`${id}-from`}
                type="date"
                value={custom.from}
                onChange={(event) => {
                  setCustom({ ...custom, from: event.target.value });
                }}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor={`${id}-to`}>To</FieldLabel>
              <Input
                id={`${id}-to`}
                type="date"
                value={custom.to}
                onChange={(event) => {
                  setCustom({ ...custom, to: event.target.value });
                }}
              />
            </Field>
          </>
        )}
        <p className="pb-2 text-sm text-muted-foreground">
          {formatDate(range.from)} to {formatDate(range.to)}
        </p>
      </div>
      {notice !== null && <ErrorAlert notice={notice} />}
      {loaded === null && notice === null && <LoadingMessage>Loading reports…</LoadingMessage>}
      {loaded !== null && (
        <>
          <Card className="space-y-3 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-base font-semibold">Profit and loss</h3>
              {csv('profit_and_loss', 'profit and loss')}
            </div>
            <Table>
              <TableCaption className="sr-only">
                Profit and loss for the selected period
              </TableCaption>
              <TableHeader>
                <TableRow>
                  <TableHead>Line</TableHead>
                  <TableHead className="text-right">Amount</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                <TableRow>
                  <TableCell>Client invoice payments</TableCell>
                  <TableCell className="text-right tabular-nums">
                    {money(loaded.profitAndLoss.income.invoicePaymentsMinor)}
                  </TableCell>
                </TableRow>
                {loaded.profitAndLoss.income.otherIncomeByCategory.map((row) => (
                  <TableRow key={row.categoryId}>
                    <TableCell>{row.name}</TableCell>
                    <TableCell className="text-right tabular-nums">
                      {money(row.amountMinor)}
                    </TableCell>
                  </TableRow>
                ))}
                <TableRow className="font-medium">
                  <TableCell>Total income</TableCell>
                  <TableCell className="text-right tabular-nums">
                    {money(loaded.profitAndLoss.income.totalMinor)}
                  </TableCell>
                </TableRow>
                {loaded.profitAndLoss.expenses.byCategory.map((row) => (
                  <TableRow key={row.categoryId}>
                    <TableCell>{row.name}</TableCell>
                    <TableCell className="text-right tabular-nums">
                      {money(row.amountMinor)}
                    </TableCell>
                  </TableRow>
                ))}
                <TableRow className="font-medium">
                  <TableCell>Total expenses</TableCell>
                  <TableCell className="text-right tabular-nums">
                    {money(loaded.profitAndLoss.expenses.totalMinor)}
                  </TableCell>
                </TableRow>
              </TableBody>
              <TableFooter>
                <TableRow>
                  <TableCell>Net result</TableCell>
                  <TableCell className="text-right tabular-nums">
                    {money(loaded.profitAndLoss.netMinor)}
                  </TableCell>
                </TableRow>
              </TableFooter>
            </Table>
          </Card>

          <Card className="space-y-3 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-base font-semibold">Monthly summary</h3>
              {loaded.monthly !== null && csv('monthly_summary', 'monthly summary')}
            </div>
            {loaded.monthly === null ? (
              <p className="text-sm text-muted-foreground">
                The monthly summary covers at most 24 months. Choose a shorter period to see it.
              </p>
            ) : (
              <Table>
                <TableCaption className="sr-only">Income and expenses by month</TableCaption>
                <TableHeader>
                  <TableRow>
                    <TableHead>Month</TableHead>
                    <TableHead className="text-right">Invoice payments</TableHead>
                    <TableHead className="text-right">Other income</TableHead>
                    <TableHead className="text-right">Expenses</TableHead>
                    <TableHead className="text-right">Net</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {loaded.monthly.months.map((row) => (
                    <TableRow key={row.month}>
                      <TableCell>{monthLabel(row.month)}</TableCell>
                      <TableCell className="text-right tabular-nums">
                        {money(row.invoicePaymentsMinor)}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {money(row.otherIncomeMinor)}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {money(row.expensesMinor)}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {money(row.netMinor)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
                <TableFooter>
                  <TableRow>
                    <TableCell>Total</TableCell>
                    <TableCell className="text-right tabular-nums">
                      {money(loaded.monthly.totals.invoicePaymentsMinor)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {money(loaded.monthly.totals.otherIncomeMinor)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {money(loaded.monthly.totals.expensesMinor)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {money(loaded.monthly.totals.netMinor)}
                    </TableCell>
                  </TableRow>
                </TableFooter>
              </Table>
            )}
          </Card>

          <Card className="space-y-3 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-base font-semibold">Unbilled reimbursable costs</h3>
              {csv('unbilled_reimbursable', 'unbilled costs')}
            </div>
            {loaded.unbilled.items.length === 0 ? (
              <EmptyState title="No unbilled reimbursable costs">
                Costs flagged reimbursable and linked to a client appear here.
              </EmptyState>
            ) : (
              <Table>
                <TableCaption className="sr-only">Reimbursable costs not yet billed</TableCaption>
                <TableHeader>
                  <TableRow>
                    <TableHead>Date</TableHead>
                    <TableHead>Vendor</TableHead>
                    <TableHead>Client</TableHead>
                    <TableHead>Case</TableHead>
                    <TableHead className="text-right">Amount</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {loaded.unbilled.items.map((item) => (
                    <TableRow key={item.entryId}>
                      <TableCell>{formatDate(item.entryDate)}</TableCell>
                      <TableCell>{item.counterparty}</TableCell>
                      <TableCell>
                        {item.clientCode} · {item.clientDisplayName}
                      </TableCell>
                      <TableCell>{item.caseCode ?? '—'}</TableCell>
                      <TableCell className="text-right tabular-nums">
                        {money(item.amountMinor)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
                <TableFooter>
                  <TableRow>
                    <TableCell colSpan={4}>Total</TableCell>
                    <TableCell className="text-right tabular-nums">
                      {money(loaded.unbilled.totalMinor)}
                    </TableCell>
                  </TableRow>
                </TableFooter>
              </Table>
            )}
          </Card>
        </>
      )}
      {canChangePeriod && settings !== null && (
        <PeriodCard settings={settings} onSaved={setSettings} />
      )}
      {!canChangePeriod && settings?.lockedThrough != null && (
        <InfoNotice>
          Books are locked through {formatDate(settings.lockedThrough)}. Entries on or before this
          day cannot be posted or reversed.
        </InfoNotice>
      )}
    </section>
  );
}
