import { useCallback, useEffect, useId, useState } from 'react';
import { LoaderCircle, Plus } from 'lucide-react';
import type {
  BookkeepingCategory,
  BookkeepingEntry,
  EntryKind,
  EntryStatus,
} from '@taxdesk/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Field, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import { Sheet, SheetContent } from '@/components/ui/sheet';
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { listBookkeepingCategories, listBookkeepingEntries } from '../../bookkeeping-api.js';
import {
  EmptyState,
  ErrorAlert,
  LoadingMessage,
  SuccessNotice,
  type ErrorNotice,
} from '../../components/feedback.js';
import { toErrorNotice } from '../error-notice.js';
import { KIND_LABELS, entryState, formatDate, money } from './books-format.js';
import { EntryDetail } from './EntryDetail.js';
import { EntryForm } from './EntryForm.js';

const PAGE_SIZE = 25;

type Open =
  | { readonly mode: 'new' }
  | { readonly mode: 'edit'; readonly entry: BookkeepingEntry }
  | { readonly mode: 'view'; readonly entry: BookkeepingEntry }
  | null;

/** The expense list or the other-income list: same rules, one component. */
export function EntriesSection({
  kind,
  canManage,
  canReverse,
}: {
  kind: EntryKind;
  canManage: boolean;
  canReverse: boolean;
}) {
  const id = useId();
  const labels = KIND_LABELS[kind];
  const [status, setStatus] = useState<EntryStatus | ''>('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [entries, setEntries] = useState<readonly BookkeepingEntry[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [categories, setCategories] = useState<readonly BookkeepingCategory[]>([]);
  const [notice, setNotice] = useState<ErrorNotice | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [open, setOpen] = useState<Open>(null);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      setEntries(null);
      setNotice(null);
      try {
        const page = await listBookkeepingEntries(
          {
            kind,
            limit: PAGE_SIZE,
            ...(status === '' ? {} : { status }),
            ...(from === '' ? {} : { from }),
            ...(to === '' ? {} : { to }),
          },
          signal,
        );
        setEntries(page.entries);
        setCursor(page.nextCursor);
      } catch (error) {
        if (signal?.aborted === true) return;
        setEntries([]);
        setNotice(toErrorNotice(error, `Could not load ${labels.many.toLowerCase()}`));
      }
    },
    [kind, status, from, to, labels.many],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => {
      controller.abort();
    };
  }, [load]);

  useEffect(() => {
    const controller = new AbortController();
    void listBookkeepingCategories({ state: 'active' }, controller.signal)
      .then((list) => {
        setCategories(list.categories);
      })
      .catch(() => {
        // The form shows an empty category list; the list itself still loads.
      });
    return () => {
      controller.abort();
    };
  }, []);

  async function loadMore(): Promise<void> {
    if (cursor === null) return;
    setLoadingMore(true);
    try {
      const page = await listBookkeepingEntries({
        kind,
        limit: PAGE_SIZE,
        cursor,
        ...(status === '' ? {} : { status }),
        ...(from === '' ? {} : { from }),
        ...(to === '' ? {} : { to }),
      });
      setEntries((current) => [...(current ?? []), ...page.entries]);
      setCursor(page.nextCursor);
    } catch (error) {
      setNotice(toErrorNotice(error, 'Could not load more entries'));
    } finally {
      setLoadingMore(false);
    }
  }

  const heading = `${id}-heading`;
  return (
    <section aria-labelledby={heading} className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <h2 id={heading} className="text-lg font-semibold">
          {labels.many}
        </h2>
        {canManage && (
          <Button
            type="button"
            onClick={() => {
              setOpen({ mode: 'new' });
            }}
          >
            <Plus aria-hidden="true" />
            New {labels.one}
          </Button>
        )}
      </div>
      {kind === 'income' && (
        <p className="text-sm text-muted-foreground">
          Client invoice payments are counted in the reports automatically. Record only other income
          here, such as workshop fees or interest.
        </p>
      )}
      <div className="flex flex-wrap items-end gap-3">
        <Field>
          <FieldLabel htmlFor={`${id}-status`}>Status</FieldLabel>
          <NativeSelect
            id={`${id}-status`}
            value={status}
            onChange={(event) => {
              setStatus(event.target.value as EntryStatus | '');
            }}
          >
            <NativeSelectOption value="">Any status</NativeSelectOption>
            <NativeSelectOption value="draft">Draft</NativeSelectOption>
            <NativeSelectOption value="posted">Posted</NativeSelectOption>
          </NativeSelect>
        </Field>
        <Field>
          <FieldLabel htmlFor={`${id}-from`}>From</FieldLabel>
          <Input
            id={`${id}-from`}
            type="date"
            value={from}
            onChange={(event) => {
              setFrom(event.target.value);
            }}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor={`${id}-to`}>To</FieldLabel>
          <Input
            id={`${id}-to`}
            type="date"
            value={to}
            onChange={(event) => {
              setTo(event.target.value);
            }}
          />
        </Field>
      </div>
      {notice !== null && <ErrorAlert notice={notice} />}
      {success !== null && <SuccessNotice>{success}</SuccessNotice>}
      <Card className="py-0">
        {entries === null ? (
          <LoadingMessage>Loading {labels.many.toLowerCase()}…</LoadingMessage>
        ) : entries.length === 0 ? (
          <EmptyState title={`No ${labels.many.toLowerCase()} found`}>
            {canManage
              ? `Add one with “New ${labels.one}”, or change the filters.`
              : 'Change the filters to see other entries.'}
          </EmptyState>
        ) : (
          <>
            <Table>
              <TableCaption className="sr-only">{labels.many}</TableCaption>
              <TableHeader>
                <TableRow>
                  <TableHead>Date</TableHead>
                  <TableHead>{labels.party}</TableHead>
                  <TableHead>Category</TableHead>
                  <TableHead className="text-right">Amount</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>
                    <span className="sr-only">Actions</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {entries.map((entry) => {
                  const state = entryState(entry);
                  return (
                    <TableRow key={entry.id}>
                      <TableCell className="whitespace-nowrap">
                        {formatDate(entry.entryDate)}
                      </TableCell>
                      <TableCell className="max-w-56 truncate">{entry.counterparty}</TableCell>
                      <TableCell>{entry.categoryName}</TableCell>
                      <TableCell className="text-right whitespace-nowrap tabular-nums">
                        {entry.reversesEntryId === null ? '' : '−'}
                        {money(entry.amountMinor)}
                      </TableCell>
                      <TableCell>
                        <Badge variant={state.variant}>{state.label}</Badge>
                      </TableCell>
                      <TableCell className="text-right">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            setOpen({ mode: 'view', entry });
                          }}
                        >
                          Open
                          <span className="sr-only">
                            {' '}
                            {entry.counterparty}, {formatDate(entry.entryDate)}
                          </span>
                        </Button>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
            {cursor !== null && (
              <div className="flex justify-center border-t p-3">
                <Button
                  type="button"
                  variant="outline"
                  disabled={loadingMore}
                  aria-busy={loadingMore}
                  onClick={() => void loadMore()}
                >
                  {loadingMore && <LoaderCircle aria-hidden="true" className="animate-spin" />}
                  {loadingMore ? 'Loading…' : 'Load more'}
                </Button>
              </div>
            )}
          </>
        )}
      </Card>
      <Sheet
        open={open !== null}
        onOpenChange={(next) => {
          if (!next) setOpen(null);
        }}
      >
        <SheetContent side="right" className="w-full sm:max-w-md">
          {open?.mode === 'new' && (
            <EntryForm
              key="new"
              kind={kind}
              editing={null}
              categories={categories}
              onCancel={() => {
                setOpen(null);
              }}
              onSaved={(saved, message) => {
                setOpen({ mode: 'view', entry: saved });
                setSuccess(message);
                void load();
              }}
            />
          )}
          {open?.mode === 'edit' && (
            <EntryForm
              key={open.entry.id}
              kind={kind}
              editing={open.entry}
              categories={categories}
              onCancel={() => {
                setOpen({ mode: 'view', entry: open.entry });
              }}
              onSaved={(saved, message) => {
                setOpen({ mode: 'view', entry: saved });
                setSuccess(message);
                void load();
              }}
            />
          )}
          {open?.mode === 'view' && (
            <EntryDetail
              key={`${open.entry.id}:${String(open.entry.version)}`}
              initial={open.entry}
              canManage={canManage}
              canReverse={canReverse}
              onEdit={(entry) => {
                setOpen({ mode: 'edit', entry });
              }}
              onChanged={(message) => {
                setOpen(null);
                setSuccess(message);
                void load();
              }}
            />
          )}
        </SheetContent>
      </Sheet>
    </section>
  );
}
