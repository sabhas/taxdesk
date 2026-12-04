import { useEffect, useId, useState, type SubmitEvent } from 'react';
import { LoaderCircle, X } from 'lucide-react';
import {
  EntryCreateRequestSchema,
  PAYMENT_METHODS,
  parseMajorAmount,
  type BookkeepingCategory,
  type BookkeepingEntry,
  type CaseListItem,
  type ClientListItem,
  type EntryDraftRequest,
  type EntryKind,
  type FieldError as ApiFieldError,
  type PaymentMethod,
} from '@taxdesk/shared';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import { SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Textarea } from '@/components/ui/textarea';
import { ApiError } from '../../api-client.js';
import {
  createBookkeepingDraft,
  suggestCounterparties,
  updateBookkeepingDraft,
} from '../../bookkeeping-api.js';
import { listCases } from '../../case-api.js';
import { listClients } from '../../client-api.js';
import { ErrorAlert, type ErrorNotice } from '../../components/feedback.js';
import { toErrorNotice } from '../error-notice.js';
import { KIND_LABELS, PAYMENT_METHOD_LABELS, localToday } from './books-format.js';

interface FormState {
  entryDate: string;
  categoryId: string;
  counterparty: string;
  method: PaymentMethod;
  amount: string;
  description: string;
  clientId: string;
  caseId: string;
  reimbursable: boolean;
}

type FieldKey =
  | 'entryDate'
  | 'categoryId'
  | 'counterparty'
  | 'method'
  | 'amount'
  | 'description'
  | 'clientId'
  | 'caseId'
  | 'reimbursable';
type Errors = Partial<Record<FieldKey, string>>;

const FIELD_FOR: Readonly<Record<string, FieldKey>> = {
  entryDate: 'entryDate',
  categoryId: 'categoryId',
  counterparty: 'counterparty',
  method: 'method',
  amountMinor: 'amount',
  description: 'description',
  clientId: 'clientId',
  caseId: 'caseId',
  reimbursable: 'reimbursable',
};

function mapErrors(errors: readonly ApiFieldError[]): Errors {
  const mapped: Errors = {};
  for (const error of errors) {
    const key = FIELD_FOR[error.field];
    if (key !== undefined && mapped[key] === undefined) mapped[key] = error.message;
  }
  return mapped;
}

function toMajor(minor: number): string {
  const whole = Math.trunc(minor / 100);
  const fraction = String(minor % 100).padStart(2, '0');
  return `${String(whole)}.${fraction}`;
}

/** Create or edit a draft. A posted entry is never edited; it is reversed instead. */
export function EntryForm({
  kind,
  editing,
  categories,
  onSaved,
  onCancel,
}: {
  kind: EntryKind;
  editing: BookkeepingEntry | null;
  categories: readonly BookkeepingCategory[];
  onSaved: (entry: BookkeepingEntry, message: string) => void;
  onCancel: () => void;
}) {
  const id = useId();
  const labels = KIND_LABELS[kind];
  const active = categories.filter(
    (category) => category.kind === kind && category.state === 'active',
  );
  const [form, setForm] = useState<FormState>(
    editing === null
      ? {
          entryDate: localToday(),
          categoryId: '',
          counterparty: '',
          method: 'bank_transfer',
          amount: '',
          description: '',
          clientId: '',
          caseId: '',
          reimbursable: false,
        }
      : {
          entryDate: editing.entryDate,
          categoryId: editing.categoryId,
          counterparty: editing.counterparty,
          method: editing.method,
          amount: toMajor(editing.amountMinor),
          description: editing.description,
          clientId: editing.clientId ?? '',
          caseId: editing.caseId ?? '',
          reimbursable: editing.reimbursable,
        },
  );
  const [errors, setErrors] = useState<Errors>({});
  const [notice, setNotice] = useState<ErrorNotice | null>(null);
  const [saving, setSaving] = useState(false);
  const [suggestions, setSuggestions] = useState<readonly string[]>([]);
  const [clientQuery, setClientQuery] = useState('');
  const [clientResults, setClientResults] = useState<readonly ClientListItem[]>([]);
  const [clientLabel, setClientLabel] = useState(
    editing?.clientCode == null ? '' : `${editing.clientCode} · ${editing.clientDisplayName ?? ''}`,
  );
  const [cases, setCases] = useState<readonly CaseListItem[]>([]);

  function set<K extends keyof FormState>(key: K, value: FormState[K]): void {
    setForm((current) => ({ ...current, [key]: value }));
  }

  // Vendor and source suggestions from earlier entries.
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void suggestCounterparties(kind, form.counterparty, controller.signal)
        .then((result) => {
          setSuggestions(result.suggestions);
        })
        .catch(() => {
          setSuggestions([]);
        });
    }, 200);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [kind, form.counterparty]);

  // Client search, expenses only.
  useEffect(() => {
    if (clientQuery.trim().length < 2) {
      setClientResults([]);
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void listClients({ q: clientQuery, limit: 8 }, controller.signal)
        .then((result) => {
          setClientResults(result.clients);
        })
        .catch(() => {
          setClientResults([]);
        });
    }, 250);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [clientQuery]);

  // The linked client's open cases.
  useEffect(() => {
    if (form.clientId.length === 0) {
      setCases([]);
      return;
    }
    const controller = new AbortController();
    void listCases({ view: 'team', client: form.clientId, limit: 50 }, controller.signal)
      .then((result) => {
        setCases(result.cases);
      })
      .catch(() => {
        setCases([]);
      });
    return () => {
      controller.abort();
    };
  }, [form.clientId]);

  async function submit(event: SubmitEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const minor = parseMajorAmount(form.amount);
    const local: Errors = {};
    if (minor === null || minor <= 0) {
      local.amount = 'Enter an amount greater than zero, such as 1500 or 1500.50.';
    }
    const parsed = EntryCreateRequestSchema.safeParse({
      kind,
      entryDate: form.entryDate,
      categoryId: form.categoryId,
      counterparty: form.counterparty,
      method: form.method,
      amountMinor: minor ?? 0,
      description: form.description,
      clientId: form.clientId.length === 0 ? null : form.clientId,
      caseId: form.caseId.length === 0 ? null : form.caseId,
      reimbursable: kind === 'expense' && form.reimbursable,
    });
    if (!parsed.success) {
      for (const [key, message] of Object.entries(
        mapErrors(
          parsed.error.issues.map((issue) => ({
            field: issue.path.map(String).join('.'),
            message: issue.message,
          })),
        ),
      )) {
        local[key as FieldKey] ??= message;
      }
      if (form.categoryId.length === 0) local.categoryId = 'Choose a category.';
    }
    if (Object.keys(local).length > 0 || !parsed.success) {
      setErrors(local);
      return;
    }
    setErrors({});
    setSaving(true);
    setNotice(null);
    try {
      const draft: EntryDraftRequest = {
        entryDate: parsed.data.entryDate,
        categoryId: parsed.data.categoryId,
        counterparty: parsed.data.counterparty,
        method: parsed.data.method,
        amountMinor: parsed.data.amountMinor,
        description: parsed.data.description,
        clientId: parsed.data.clientId,
        caseId: parsed.data.caseId,
        reimbursable: parsed.data.reimbursable,
      };
      const saved =
        editing === null
          ? await createBookkeepingDraft(parsed.data)
          : await updateBookkeepingDraft(editing.id, draft, editing.version);
      onSaved(
        saved,
        editing === null ? 'Draft saved. Post it when it is ready.' : 'Draft updated.',
      );
    } catch (error) {
      if (error instanceof ApiError) setErrors(mapErrors(error.fieldErrors));
      if (error instanceof ApiError && error.code === 'PRECONDITION_FAILED') {
        setNotice({
          title: 'This draft changed',
          message: 'Someone else saved this draft. Close this panel to load the latest version.',
          requestId: error.requestId,
        });
      } else {
        setNotice(toErrorNotice(error, 'Could not save the draft'));
      }
    } finally {
      setSaving(false);
    }
  }

  const describedBy = (key: FieldKey, help?: string) =>
    [errors[key] === undefined ? null : `${id}-${key}-error`, help ?? null]
      .filter((part) => part !== null)
      .join(' ') || undefined;

  return (
    <form noValidate onSubmit={(event) => void submit(event)} className="flex h-full flex-col">
      <SheetHeader>
        <SheetTitle>
          {editing === null ? `New ${labels.one}` : `Edit ${labels.one} draft`}
        </SheetTitle>
        <SheetDescription>
          {kind === 'income'
            ? 'Money that is not a client invoice payment. Invoice payments are counted automatically, so do not enter them here.'
            : 'Saved as a draft first. Only posted entries count in the books.'}
        </SheetDescription>
      </SheetHeader>
      <div className="flex-1 space-y-4 overflow-y-auto px-4">
        {notice !== null && <ErrorAlert notice={notice} />}
        <Field data-invalid={errors.entryDate !== undefined}>
          <FieldLabel htmlFor={`${id}-date`}>Date</FieldLabel>
          <Input
            id={`${id}-date`}
            type="date"
            value={form.entryDate}
            aria-invalid={errors.entryDate !== undefined}
            aria-describedby={describedBy('entryDate')}
            onChange={(event) => {
              set('entryDate', event.target.value);
            }}
          />
          <FieldError id={`${id}-entryDate-error`}>{errors.entryDate}</FieldError>
        </Field>
        <Field data-invalid={errors.categoryId !== undefined}>
          <FieldLabel htmlFor={`${id}-category`}>Category</FieldLabel>
          <NativeSelect
            id={`${id}-category`}
            className="w-full"
            value={form.categoryId}
            aria-invalid={errors.categoryId !== undefined}
            aria-describedby={describedBy('categoryId')}
            onChange={(event) => {
              set('categoryId', event.target.value);
            }}
          >
            <NativeSelectOption value="">Choose a category</NativeSelectOption>
            {active.map((category) => (
              <NativeSelectOption key={category.id} value={category.id}>
                {category.name}
              </NativeSelectOption>
            ))}
          </NativeSelect>
          <FieldError id={`${id}-categoryId-error`}>{errors.categoryId}</FieldError>
        </Field>
        <Field data-invalid={errors.counterparty !== undefined}>
          <FieldLabel htmlFor={`${id}-party`}>{KIND_LABELS[kind].party}</FieldLabel>
          <Input
            id={`${id}-party`}
            list={`${id}-party-list`}
            value={form.counterparty}
            maxLength={160}
            autoComplete="off"
            aria-invalid={errors.counterparty !== undefined}
            aria-describedby={describedBy('counterparty')}
            onChange={(event) => {
              set('counterparty', event.target.value);
            }}
          />
          <datalist id={`${id}-party-list`}>
            {suggestions.map((suggestion) => (
              <option key={suggestion} value={suggestion} />
            ))}
          </datalist>
          <FieldError id={`${id}-counterparty-error`}>{errors.counterparty}</FieldError>
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field data-invalid={errors.amount !== undefined}>
            <FieldLabel htmlFor={`${id}-amount`}>Amount (PKR)</FieldLabel>
            <Input
              id={`${id}-amount`}
              inputMode="decimal"
              value={form.amount}
              aria-invalid={errors.amount !== undefined}
              aria-describedby={describedBy('amount')}
              onChange={(event) => {
                set('amount', event.target.value);
              }}
            />
            <FieldError id={`${id}-amount-error`}>{errors.amount}</FieldError>
          </Field>
          <Field>
            <FieldLabel htmlFor={`${id}-method`}>Payment method</FieldLabel>
            <NativeSelect
              id={`${id}-method`}
              className="w-full"
              value={form.method}
              onChange={(event) => {
                set('method', event.target.value as PaymentMethod);
              }}
            >
              {PAYMENT_METHODS.map((method) => (
                <NativeSelectOption key={method} value={method}>
                  {PAYMENT_METHOD_LABELS[method]}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </Field>
        </div>
        <Field>
          <FieldLabel htmlFor={`${id}-description`}>Description (optional)</FieldLabel>
          <Textarea
            id={`${id}-description`}
            value={form.description}
            maxLength={500}
            onChange={(event) => {
              set('description', event.target.value);
            }}
          />
        </Field>
        {kind === 'expense' && (
          <fieldset className="space-y-3 rounded-lg border p-3">
            <legend className="px-1 text-sm font-medium">Link to a client (optional)</legend>
            {form.clientId.length === 0 ? (
              <Field data-invalid={errors.clientId !== undefined}>
                <FieldLabel htmlFor={`${id}-client-search`}>Find a client</FieldLabel>
                <Input
                  id={`${id}-client-search`}
                  value={clientQuery}
                  placeholder="Name or client code"
                  autoComplete="off"
                  onChange={(event) => {
                    setClientQuery(event.target.value);
                  }}
                />
                {clientResults.length > 0 && (
                  <ul aria-label="Matching clients" className="divide-y rounded-md border text-sm">
                    {clientResults.map((client) => (
                      <li key={client.id}>
                        <button
                          type="button"
                          className="w-full px-3 py-2 text-left hover:bg-muted focus-visible:bg-muted"
                          onClick={() => {
                            set('clientId', client.id);
                            setClientLabel(`${client.clientCode} · ${client.displayName}`);
                            setClientQuery('');
                            setClientResults([]);
                          }}
                        >
                          {client.clientCode} · {client.displayName}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                <FieldError id={`${id}-clientId-error`}>{errors.clientId}</FieldError>
              </Field>
            ) : (
              <>
                <div className="flex items-center justify-between gap-2 text-sm">
                  <span>{clientLabel}</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      set('clientId', '');
                      set('caseId', '');
                      set('reimbursable', false);
                    }}
                  >
                    <X aria-hidden="true" />
                    Remove client
                  </Button>
                </div>
                <Field data-invalid={errors.caseId !== undefined}>
                  <FieldLabel htmlFor={`${id}-case`}>Case (optional)</FieldLabel>
                  <NativeSelect
                    id={`${id}-case`}
                    className="w-full"
                    value={form.caseId}
                    onChange={(event) => {
                      set('caseId', event.target.value);
                    }}
                  >
                    <NativeSelectOption value="">No case</NativeSelectOption>
                    {cases.map((item) => (
                      <NativeSelectOption key={item.id} value={item.id}>
                        {item.caseCode} · {item.serviceName} {item.taxYear}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                  <FieldError id={`${id}-caseId-error`}>{errors.caseId}</FieldError>
                </Field>
                <div className="flex items-start gap-2">
                  <Checkbox
                    id={`${id}-reimbursable`}
                    checked={form.reimbursable}
                    onCheckedChange={(checked) => {
                      set('reimbursable', checked);
                    }}
                  />
                  <div className="space-y-1">
                    <label htmlFor={`${id}-reimbursable`} className="text-sm font-medium">
                      Reimbursable by this client
                    </label>
                    <FieldDescription>
                      It appears in the unbilled reimbursable costs report until you bill it.
                    </FieldDescription>
                  </div>
                </div>
              </>
            )}
          </fieldset>
        )}
      </div>
      <SheetFooter>
        <Button type="submit" disabled={saving} aria-busy={saving}>
          {saving && <LoaderCircle aria-hidden="true" className="animate-spin" />}
          {saving ? 'Saving…' : 'Save draft'}
        </Button>
        <Button type="button" variant="outline" disabled={saving} onClick={onCancel}>
          Cancel
        </Button>
      </SheetFooter>
    </form>
  );
}
