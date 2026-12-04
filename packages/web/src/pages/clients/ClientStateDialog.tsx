import { useEffect, useId, useState, type SyntheticEvent } from 'react';
import { LoaderCircle } from 'lucide-react';
import {
  CLIENT_LIMITS,
  ClientCloseRequestSchema,
  ClientReopenRequestSchema,
  calendarDateIn,
  type Client,
} from '@taxdesk/shared';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { ApiError } from '../../api-client.js';
import { listInvoices } from '../../billing-api.js';
import { closeClient, reopenClient } from '../../client-api.js';
import { ErrorAlert, InfoNotice, type ErrorNotice } from '../../components/feedback.js';
import { useSession } from '../../session/session-context.js';
import { toErrorNotice } from '../error-notice.js';
import { FIRM_TIMEZONE } from './client-format.js';

/**
 * Closing and reopening a client (TD-209). Closing records the date the firm
 * stopped managing the client and why; reopening records why it came back.
 * The form mounts only while the dialog is open, so each open starts clean.
 */
export function ClientStateDialog({
  client,
  open,
  onOpenChange,
  onChanged,
  onConflict,
}: {
  client: Client;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onChanged: (updated: Client) => void;
  /** The client changed under the user: reload it and tell them. */
  onConflict: (error: ApiError) => void;
}) {
  const closed = client.state === 'archived';
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        {open && (
          <StateForm
            client={client}
            closed={closed}
            onCancel={() => {
              onOpenChange(false);
            }}
            onChanged={onChanged}
            onConflict={onConflict}
          />
        )}
      </AlertDialogContent>
    </AlertDialog>
  );
}

function StateForm({
  client,
  closed,
  onCancel,
  onChanged,
  onConflict,
}: {
  client: Client;
  closed: boolean;
  onCancel: () => void;
  onChanged: (updated: Client) => void;
  onConflict: (error: ApiError) => void;
}) {
  const id = useId();
  const { can } = useSession();
  const today = calendarDateIn(FIRM_TIMEZONE, new Date());
  const [closedOn, setClosedOn] = useState(today);
  const [remarks, setRemarks] = useState('');
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  const [working, setWorking] = useState(false);
  const [notice, setNotice] = useState<ErrorNotice | null>(null);
  const [hasOutstanding, setHasOutstanding] = useState(false);

  // Closing leaves invoices alone, so an unpaid balance is a warning, not a block.
  // Staff without billing access simply do not see it.
  useEffect(() => {
    if (closed || !can('billing.read')) return;
    const controller = new AbortController();
    void listInvoices({ clientId: client.id, balance: 'outstanding', limit: 1 }, controller.signal)
      .then((result) => {
        setHasOutstanding(result.invoices.length > 0);
      })
      .catch(() => {
        // No warning when the balance cannot be read; the close itself is unaffected.
      });
    return () => {
      controller.abort();
    };
  }, [can, client.id, closed]);

  async function submit(event: SyntheticEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setNotice(null);
    const parsed = closed
      ? ClientReopenRequestSchema.safeParse({ remarks })
      : ClientCloseRequestSchema.safeParse({ closedOn, closingRemarks: remarks });
    if (!parsed.success) {
      setErrors(
        Object.fromEntries(
          parsed.error.issues.map((issue) => [
            issue.path[0] === 'closingRemarks' ? 'remarks' : String(issue.path[0] ?? 'remarks'),
            issue.message,
          ]),
        ),
      );
      return;
    }
    setErrors({});
    setWorking(true);
    try {
      const updated = closed
        ? await reopenClient(
            client.id,
            ClientReopenRequestSchema.parse({ remarks }),
            client.version,
          )
        : await closeClient(
            client.id,
            ClientCloseRequestSchema.parse({ closedOn, closingRemarks: remarks }),
            client.version,
          );
      onChanged(updated);
    } catch (error) {
      if (error instanceof ApiError && error.code === 'PRECONDITION_FAILED') {
        onConflict(error);
        return;
      }
      if (error instanceof ApiError && error.code === 'VALIDATION_FAILED') {
        setErrors(
          Object.fromEntries(
            error.fieldErrors.map((field) => [
              field.field === 'closingRemarks' ? 'remarks' : field.field,
              field.message,
            ]),
          ),
        );
      }
      setNotice(toErrorNotice(error, closed ? 'Could not reopen' : 'Could not close'));
    } finally {
      setWorking(false);
    }
  }

  const remarksLabel = closed ? 'Reopening remark' : 'Closing remarks';
  return (
    <form
      noValidate
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        void submit(event);
      }}
    >
      <AlertDialogHeader>
        <AlertDialogTitle>
          {closed ? `Reopen ${client.displayName}?` : `Close ${client.displayName}?`}
        </AlertDialogTitle>
        <AlertDialogDescription>
          {closed
            ? 'The client returns to default search and selection lists and can be edited again. The closing date and remarks are cleared from the record; they stay in the activity history.'
            : 'Closing means the firm no longer manages this client. The client is hidden from default search and selection lists, no new work is opened for it, and it cannot be edited until reopened. Its record, cases, invoices, and activity history are kept.'}
        </AlertDialogDescription>
      </AlertDialogHeader>
      {notice !== null && <ErrorAlert notice={notice} />}
      {!closed && hasOutstanding && (
        <InfoNotice tone="warning">
          This client has unpaid invoices. Closing does not change them, and payments can still be
          recorded.
        </InfoNotice>
      )}
      {!closed && (
        <Field data-invalid={errors['closedOn'] !== undefined}>
          <FieldLabel htmlFor={`${id}-closed-on`}>Closing date</FieldLabel>
          <Input
            id={`${id}-closed-on`}
            type="date"
            className="max-w-48"
            min={client.onboardedOn}
            max={today}
            value={closedOn}
            aria-invalid={errors['closedOn'] !== undefined}
            aria-describedby={
              errors['closedOn'] === undefined ? undefined : `${id}-closed-on-error`
            }
            onChange={(event) => {
              setClosedOn(event.target.value);
            }}
          />
          <FieldError id={`${id}-closed-on-error`}>{errors['closedOn']}</FieldError>
        </Field>
      )}
      <Field data-invalid={errors['remarks'] !== undefined}>
        <FieldLabel htmlFor={`${id}-remarks`}>{remarksLabel}</FieldLabel>
        <Textarea
          id={`${id}-remarks`}
          rows={3}
          maxLength={CLIENT_LIMITS.closingRemarksMax}
          value={remarks}
          aria-invalid={errors['remarks'] !== undefined}
          aria-describedby={`${id}-remarks-hint${errors['remarks'] === undefined ? '' : ` ${id}-remarks-error`}`}
          onChange={(event) => {
            setRemarks(event.target.value);
          }}
        />
        <FieldDescription id={`${id}-remarks-hint`}>
          Required, {CLIENT_LIMITS.closingRemarksMin} to {CLIENT_LIMITS.closingRemarksMax}{' '}
          characters.{' '}
          {closed
            ? 'Say why the client is coming back.'
            : 'Say why the client is leaving, for example the client moved abroad or the business was wound up.'}
        </FieldDescription>
        <FieldError id={`${id}-remarks-error`}>{errors['remarks']}</FieldError>
      </Field>
      <AlertDialogFooter>
        <AlertDialogCancel disabled={working} onClick={onCancel}>
          Cancel
        </AlertDialogCancel>
        <Button
          type="submit"
          variant={closed ? 'default' : 'destructive'}
          disabled={working}
          aria-busy={working}
        >
          {working && <LoaderCircle aria-hidden="true" className="animate-spin" />}
          {closed ? 'Reopen client' : 'Close client'}
        </Button>
      </AlertDialogFooter>
    </form>
  );
}
