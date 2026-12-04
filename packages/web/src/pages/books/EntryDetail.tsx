import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Download, LoaderCircle, Paperclip, Pencil, Send, Trash2, Undo2 } from 'lucide-react';
import {
  BOOKKEEPING_LIMITS,
  type BookkeepingEntry,
  type BookkeepingReceipt,
} from '@taxdesk/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Field, FieldDescription, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Textarea } from '@/components/ui/textarea';
import { newRequestId } from '../../api-client.js';
import {
  deleteBookkeepingDraft,
  getBookkeepingEntry,
  listBookkeepingReceipts,
  postBookkeepingEntry,
  receiptDownloadUrl,
  reverseBookkeepingEntry,
  uploadBookkeepingReceipt,
} from '../../bookkeeping-api.js';
import {
  ErrorAlert,
  InfoNotice,
  LoadingMessage,
  type ErrorNotice,
} from '../../components/feedback.js';
import { toErrorNotice } from '../error-notice.js';
import {
  KIND_LABELS,
  PAYMENT_METHOD_LABELS,
  entryState,
  formatDate,
  money,
} from './books-format.js';

type Panel = 'none' | 'post' | 'delete' | 'reverse';

function Detail({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-3 gap-2 text-sm">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="col-span-2 break-words">{children}</dd>
    </div>
  );
}

/**
 * One entry: its fields, its receipts, and the actions its state allows. A
 * draft is edited, posted, or deleted; a posted entry is only reversed.
 * Confirmations are inline so one dialog never opens another.
 */
export function EntryDetail({
  initial,
  canManage,
  canReverse,
  onEdit,
  onChanged,
}: {
  initial: BookkeepingEntry;
  canManage: boolean;
  canReverse: boolean;
  onEdit: (entry: BookkeepingEntry) => void;
  /** Called after an action changed the list (post, delete, reverse, receipt). */
  onChanged: (message: string | null) => void;
}) {
  const id = useId();
  const [entry, setEntry] = useState(initial);
  const [receipts, setReceipts] = useState<readonly BookkeepingReceipt[] | null>(null);
  const [receiptsNotice, setReceiptsNotice] = useState<ErrorNotice | null>(null);
  const [notice, setNotice] = useState<ErrorNotice | null>(null);
  const [panel, setPanel] = useState<Panel>('none');
  const [reason, setReason] = useState('');
  const [reasonError, setReasonError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [uploading, setUploading] = useState(false);
  // One idempotency key per action while this panel is open, so a retry after a
  // dropped connection returns the original outcome instead of repeating it.
  const keys = useRef(new Map<string, string>());
  const keyFor = (action: string): string => {
    const existing = keys.current.get(action);
    if (existing !== undefined) return existing;
    const created = newRequestId();
    keys.current.set(action, created);
    return created;
  };
  const state = entryState(entry);
  const labels = KIND_LABELS[entry.kind];

  const loadReceipts = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const list = await listBookkeepingReceipts(initial.id, signal);
        setReceipts(list.receipts);
        setReceiptsNotice(null);
      } catch (error) {
        if (signal?.aborted === true) return;
        setReceipts([]);
        setReceiptsNotice(toErrorNotice(error, 'Could not load the receipts'));
      }
    },
    [initial.id],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadReceipts(controller.signal);
    return () => {
      controller.abort();
    };
  }, [loadReceipts]);

  async function refresh(): Promise<void> {
    setEntry(await getBookkeepingEntry(entry.id));
  }

  async function run(action: () => Promise<string | null>, title: string): Promise<void> {
    setWorking(true);
    setNotice(null);
    try {
      const message = await action();
      setPanel('none');
      if (message !== null) onChanged(message);
    } catch (error) {
      setNotice(toErrorNotice(error, title));
      // The entry may have changed under us (posted or reversed elsewhere).
      void refresh().catch(() => undefined);
    } finally {
      setWorking(false);
    }
  }

  async function upload(file: File | undefined): Promise<void> {
    if (file === undefined) return;
    setUploading(true);
    setNotice(null);
    try {
      await uploadBookkeepingReceipt(entry.id, file, newRequestId());
      await Promise.all([loadReceipts(), refresh()]);
    } catch (error) {
      setNotice(toErrorNotice(error, 'Could not attach the receipt'));
    } finally {
      setUploading(false);
    }
  }

  return (
    <div className="flex h-full flex-col">
      <SheetHeader>
        <SheetTitle>
          {entry.counterparty} <Badge variant={state.variant}>{state.label}</Badge>
        </SheetTitle>
        <SheetDescription>
          {money(entry.amountMinor)} {entry.kind === 'expense' ? 'spent' : 'received'} on{' '}
          {formatDate(entry.entryDate)}.
        </SheetDescription>
      </SheetHeader>
      <div className="flex-1 space-y-5 overflow-y-auto px-4 pb-4">
        {notice !== null && <ErrorAlert notice={notice} />}
        {entry.reversesEntryId !== null && (
          <InfoNotice>
            This entry reverses an earlier one.
            {entry.reversalReason !== null && <> Reason: {entry.reversalReason}</>}
          </InfoNotice>
        )}
        {entry.reversedByEntryId !== null && (
          <InfoNotice tone="warning">
            This entry was reversed. The reversal counts in the period it was posted.
          </InfoNotice>
        )}
        <dl className="space-y-2">
          <Detail label="Category">{entry.categoryName}</Detail>
          <Detail label={labels.party}>{entry.counterparty}</Detail>
          <Detail label="Method">{PAYMENT_METHOD_LABELS[entry.method]}</Detail>
          {entry.description.length > 0 && <Detail label="Description">{entry.description}</Detail>}
          {entry.clientCode !== null && (
            <Detail label="Client">
              {entry.clientCode} · {entry.clientDisplayName}
              {entry.caseCode !== null && <> · {entry.caseCode}</>}
            </Detail>
          )}
          {entry.reimbursable && (
            <Detail label="Reimbursable">Yes, to be billed to the client</Detail>
          )}
        </dl>

        <section aria-labelledby={`${id}-receipts`} className="space-y-2">
          <h3 id={`${id}-receipts`} className="flex items-center gap-2 text-sm font-semibold">
            <Paperclip aria-hidden="true" className="size-4" /> Receipts
          </h3>
          {receiptsNotice !== null && <ErrorAlert notice={receiptsNotice} />}
          {receipts === null ? (
            <LoadingMessage>Loading receipts…</LoadingMessage>
          ) : receipts.length === 0 ? (
            <p className="text-sm text-muted-foreground">No receipts attached.</p>
          ) : (
            <ul className="divide-y rounded-md border text-sm">
              {receipts.map((receipt) => (
                <li key={receipt.id} className="flex items-center justify-between gap-2 px-3 py-2">
                  <span className="min-w-0 truncate">{receipt.fileName}</span>
                  <a
                    className="inline-flex shrink-0 items-center gap-1 text-primary underline-offset-2 hover:underline"
                    href={receiptDownloadUrl(entry.id, receipt)}
                    download
                  >
                    <Download aria-hidden="true" className="size-4" />
                    Download<span className="sr-only"> {receipt.fileName}</span>
                  </a>
                </li>
              ))}
            </ul>
          )}
          {canManage && (
            <Field>
              <FieldLabel htmlFor={`${id}-file`}>Attach a receipt</FieldLabel>
              <Input
                id={`${id}-file`}
                type="file"
                accept="application/pdf,image/jpeg,image/png"
                disabled={uploading}
                onChange={(event) => {
                  void upload(event.target.files?.[0]);
                  event.target.value = '';
                }}
              />
              <FieldDescription>
                PDF, JPEG, or PNG, up to{' '}
                {String(BOOKKEEPING_LIMITS.receiptMaxBytes / (1024 * 1024))} MB.
                {uploading && ' Uploading…'}
              </FieldDescription>
            </Field>
          )}
        </section>

        {panel === 'post' && (
          <section aria-label="Confirm posting" className="space-y-3 rounded-lg border p-3">
            <p className="text-sm">
              Post this {labels.one}? A posted entry cannot be edited or deleted. A mistake is
              corrected by reversing it.
            </p>
            <div className="flex gap-2">
              <Button
                type="button"
                disabled={working}
                aria-busy={working}
                onClick={() =>
                  void run(async () => {
                    await postBookkeepingEntry(entry.id, entry.version, keyFor('post'));
                    return 'Entry posted.';
                  }, 'Could not post the entry')
                }
              >
                {working && <LoaderCircle aria-hidden="true" className="animate-spin" />}
                Post entry
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={working}
                onClick={() => {
                  setPanel('none');
                }}
              >
                Cancel
              </Button>
            </div>
          </section>
        )}
        {panel === 'delete' && (
          <section aria-label="Confirm deleting" className="space-y-3 rounded-lg border p-3">
            <p className="text-sm">Delete this draft? This cannot be undone.</p>
            <div className="flex gap-2">
              <Button
                type="button"
                variant="destructive"
                disabled={working}
                aria-busy={working}
                onClick={() =>
                  void run(async () => {
                    await deleteBookkeepingDraft(entry.id, entry.version);
                    return 'Draft deleted.';
                  }, 'Could not delete the draft')
                }
              >
                {working && <LoaderCircle aria-hidden="true" className="animate-spin" />}
                Delete draft
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={working}
                onClick={() => {
                  setPanel('none');
                }}
              >
                Cancel
              </Button>
            </div>
          </section>
        )}
        {panel === 'reverse' && (
          <section aria-label="Reverse this entry" className="space-y-3 rounded-lg border p-3">
            <p className="text-sm">
              Reversing adds a linked entry that cancels this one, dated today. The original stays
              in the books. An entry can be reversed once.
            </p>
            <Field data-invalid={reasonError !== null}>
              <FieldLabel htmlFor={`${id}-reason`}>Reason</FieldLabel>
              <Textarea
                id={`${id}-reason`}
                value={reason}
                maxLength={BOOKKEEPING_LIMITS.reasonMax}
                aria-invalid={reasonError !== null}
                aria-describedby={reasonError === null ? undefined : `${id}-reason-error`}
                onChange={(event) => {
                  setReason(event.target.value);
                }}
              />
              {reasonError !== null && (
                <p id={`${id}-reason-error`} role="alert" className="text-sm text-destructive">
                  {reasonError}
                </p>
              )}
            </Field>
            <div className="flex gap-2">
              <Button
                type="button"
                variant="destructive"
                disabled={working}
                aria-busy={working}
                onClick={() => {
                  if (reason.trim().length === 0) {
                    setReasonError('Enter a reason for the reversal.');
                    return;
                  }
                  setReasonError(null);
                  void run(async () => {
                    await reverseBookkeepingEntry(entry.id, reason.trim(), keyFor('reverse'));
                    return 'Entry reversed.';
                  }, 'Could not reverse the entry');
                }}
              >
                {working && <LoaderCircle aria-hidden="true" className="animate-spin" />}
                Reverse entry
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={working}
                onClick={() => {
                  setPanel('none');
                }}
              >
                Cancel
              </Button>
            </div>
          </section>
        )}
      </div>
      {panel === 'none' && (
        <div className="flex flex-wrap gap-2 border-t p-4">
          {entry.status === 'draft' && canManage && (
            <>
              <Button
                type="button"
                onClick={() => {
                  setPanel('post');
                }}
              >
                <Send aria-hidden="true" />
                Post
              </Button>
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  onEdit(entry);
                }}
              >
                <Pencil aria-hidden="true" />
                Edit
              </Button>
              {entry.receiptCount === 0 && (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setPanel('delete');
                  }}
                >
                  <Trash2 aria-hidden="true" />
                  Delete draft
                </Button>
              )}
            </>
          )}
          {entry.status === 'posted' &&
            entry.reversesEntryId === null &&
            entry.reversedByEntryId === null &&
            canReverse && (
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setPanel('reverse');
                }}
              >
                <Undo2 aria-hidden="true" />
                Reverse
              </Button>
            )}
        </div>
      )}
    </div>
  );
}
