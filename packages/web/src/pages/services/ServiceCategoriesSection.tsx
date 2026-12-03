import { useId, useState, type SubmitEvent } from 'react';
import { Archive, ArchiveRestore, LoaderCircle, Pencil, Plus } from 'lucide-react';
import {
  ServiceCategoryCreateRequestSchema,
  type FieldError as ApiFieldError,
  type ServiceCategory,
} from '@taxdesk/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { ApiError } from '../../api-client.js';
import {
  createServiceCategory,
  setServiceCategoryArchived,
  updateServiceCategory,
} from '../../case-api.js';
import {
  EmptyState,
  ErrorAlert,
  SuccessNotice,
  type ErrorNotice,
} from '../../components/feedback.js';
import { toErrorNotice } from '../error-notice.js';

interface FormState {
  name: string;
  description: string;
  sortOrder: string;
}

type Errors = Partial<Record<keyof FormState, string>>;

const FIELD_FOR: Readonly<Record<string, keyof FormState>> = {
  name: 'name',
  description: 'description',
  sortOrder: 'sortOrder',
};

function mapErrors(errors: readonly ApiFieldError[]): Errors {
  const mapped: Errors = {};
  for (const error of errors) {
    const key = FIELD_FOR[error.field];
    if (key !== undefined && mapped[key] === undefined) {
      mapped[key] = error.message;
    }
  }
  return mapped;
}

function nextSortOrder(categories: readonly ServiceCategory[]): number {
  const highest = Math.max(0, ...categories.map((category) => category.sortOrder));
  return Math.min(9999, Math.ceil((highest + 1) / 10) * 10);
}

function CategoryForm({
  editing,
  suggestedOrder,
  onSaved,
  onCancel,
}: {
  editing: ServiceCategory | null;
  suggestedOrder: number;
  onSaved: (message: string) => void;
  onCancel: () => void;
}) {
  const id = useId();
  const [form, setForm] = useState<FormState>(
    editing === null
      ? { name: '', description: '', sortOrder: String(suggestedOrder) }
      : {
          name: editing.name,
          description: editing.description,
          sortOrder: String(editing.sortOrder),
        },
  );
  const [errors, setErrors] = useState<Errors>({});
  const [notice, setNotice] = useState<ErrorNotice | null>(null);
  const [saving, setSaving] = useState(false);

  function set<K extends keyof FormState>(key: K, value: FormState[K]): void {
    setForm((current) => ({ ...current, [key]: value }));
  }

  async function submit(event: SubmitEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const order = /^\d+$/u.test(form.sortOrder.trim()) ? Number(form.sortOrder) : Number.NaN;
    const parsed = ServiceCategoryCreateRequestSchema.safeParse({
      name: form.name,
      description: form.description,
      sortOrder: Number.isNaN(order) ? -1 : order,
    });
    if (!parsed.success) {
      const local = mapErrors(
        parsed.error.issues.map((issue) => ({
          field: issue.path.map(String).join('.'),
          message: issue.message,
        })),
      );
      if (Number.isNaN(order)) local.sortOrder = 'Enter a whole number such as 10.';
      setErrors(local);
      return;
    }
    setErrors({});
    setSaving(true);
    setNotice(null);
    try {
      if (editing === null) {
        await createServiceCategory(parsed.data);
      } else {
        await updateServiceCategory(editing.id, parsed.data, editing.version);
      }
      onSaved(editing === null ? 'Category created.' : 'Category saved.');
    } catch (error) {
      if (error instanceof ApiError) {
        setErrors(mapErrors(error.fieldErrors));
      }
      if (error instanceof ApiError && error.code === 'PRECONDITION_FAILED') {
        setNotice({
          title: 'This category changed',
          message: 'Someone else saved this category. Close this panel to load the latest version.',
          requestId: error.requestId,
        });
      } else {
        setNotice(toErrorNotice(error, 'Could not save the category'));
      }
    } finally {
      setSaving(false);
    }
  }

  const describedBy = (key: keyof FormState, help?: string) =>
    [errors[key] === undefined ? null : `${id}-${key}-error`, help ?? null]
      .filter((part) => part !== null)
      .join(' ') || undefined;

  return (
    <form noValidate onSubmit={(event) => void submit(event)} className="flex h-full flex-col">
      <SheetHeader>
        <SheetTitle>{editing === null ? 'New category' : `Edit ${editing.name}`}</SheetTitle>
        <SheetDescription>
          Categories group services on this screen and in the service list when opening a case.
        </SheetDescription>
      </SheetHeader>
      <div className="flex-1 space-y-4 overflow-y-auto px-4">
        {notice !== null && <ErrorAlert notice={notice} />}
        <Field data-invalid={errors.name !== undefined}>
          <FieldLabel htmlFor={`${id}-name`}>Name</FieldLabel>
          <Input
            id={`${id}-name`}
            value={form.name}
            maxLength={120}
            aria-invalid={errors.name !== undefined}
            aria-describedby={describedBy('name')}
            onChange={(event) => {
              set('name', event.target.value);
            }}
          />
          <FieldError id={`${id}-name-error`}>{errors.name}</FieldError>
        </Field>
        <Field>
          <FieldLabel htmlFor={`${id}-description`}>Description</FieldLabel>
          <Textarea
            id={`${id}-description`}
            value={form.description}
            maxLength={1000}
            onChange={(event) => {
              set('description', event.target.value);
            }}
          />
        </Field>
        <Field data-invalid={errors.sortOrder !== undefined}>
          <FieldLabel htmlFor={`${id}-order`}>Display order</FieldLabel>
          <Input
            id={`${id}-order`}
            inputMode="numeric"
            value={form.sortOrder}
            aria-invalid={errors.sortOrder !== undefined}
            aria-describedby={describedBy('sortOrder', `${id}-order-help`)}
            onChange={(event) => {
              set('sortOrder', event.target.value);
            }}
          />
          <FieldDescription id={`${id}-order-help`}>
            Lower numbers are listed first (0–9999).
          </FieldDescription>
          <FieldError id={`${id}-sortOrder-error`}>{errors.sortOrder}</FieldError>
        </Field>
      </div>
      <SheetFooter className="flex-row justify-end">
        <Button type="button" variant="outline" onClick={onCancel} disabled={saving}>
          Cancel
        </Button>
        <Button type="submit" disabled={saving} aria-busy={saving}>
          {saving && <LoaderCircle aria-hidden="true" className="animate-spin" />}
          {editing === null ? 'Create category' : 'Save category'}
        </Button>
      </SheetFooter>
    </form>
  );
}

/**
 * Service categories (TD-311): list, add, edit, reorder, archive, and
 * restore. The API refuses to archive a category that still has active
 * services; the error explains what to do.
 */
export function ServiceCategoriesSection({
  categories,
  onChanged,
}: {
  categories: readonly ServiceCategory[];
  onChanged: () => Promise<void>;
}) {
  const headingId = useId();
  const [editing, setEditing] = useState<ServiceCategory | 'new' | null>(null);
  const [notice, setNotice] = useState<ErrorNotice | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  async function toggleArchived(category: ServiceCategory): Promise<void> {
    setBusyId(category.id);
    setNotice(null);
    setSuccess(null);
    try {
      const archiving = category.state === 'active';
      await setServiceCategoryArchived(category.id, archiving, category.version);
      setSuccess(archiving ? `${category.name} archived.` : `${category.name} restored.`);
    } catch (error) {
      setNotice(toErrorNotice(error, 'Could not change the category'));
    } finally {
      setBusyId(null);
      await onChanged();
    }
  }

  return (
    <section aria-labelledby={headingId} className="mt-10">
      <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 id={headingId} className="text-lg font-semibold">
            Categories
          </h2>
          <p className="text-sm text-muted-foreground">
            Every service belongs to one category. A category can be archived only when it has no
            active services.
          </p>
        </div>
        <Button
          type="button"
          variant="outline"
          onClick={() => {
            setEditing('new');
          }}
        >
          <Plus aria-hidden="true" />
          New category
        </Button>
      </div>
      {notice !== null && <ErrorAlert notice={notice} />}
      {success !== null && <SuccessNotice>{success}</SuccessNotice>}
      <Card className="py-0">
        {categories.length === 0 ? (
          <EmptyState title="No categories yet">
            Create a category before adding services.
          </EmptyState>
        ) : (
          <Table>
            <TableCaption className="sr-only">Service categories</TableCaption>
            <TableHeader>
              <TableRow>
                <TableHead>Category</TableHead>
                <TableHead className="text-right">Order</TableHead>
                <TableHead className="text-right">Active services</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>
                  <span className="sr-only">Actions</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {categories.map((category) => (
                <TableRow key={category.id}>
                  <TableCell>
                    <div className="font-medium">{category.name}</div>
                    {category.description.length > 0 && (
                      <div className="max-w-72 truncate text-xs text-muted-foreground">
                        {category.description}
                      </div>
                    )}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{category.sortOrder}</TableCell>
                  <TableCell className="text-right tabular-nums">
                    {category.activeServiceCount}
                  </TableCell>
                  <TableCell>
                    <Badge variant={category.state === 'active' ? 'success' : 'secondary'}>
                      {category.state === 'active' ? 'Active' : 'Archived'}
                    </Badge>
                  </TableCell>
                  <TableCell className="text-right whitespace-nowrap">
                    {category.state === 'active' && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => {
                          setEditing(category);
                        }}
                      >
                        <Pencil aria-hidden="true" />
                        Edit<span className="sr-only"> {category.name}</span>
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={busyId === category.id}
                      aria-busy={busyId === category.id}
                      onClick={() => void toggleArchived(category)}
                    >
                      {category.state === 'active' ? (
                        <Archive aria-hidden="true" />
                      ) : (
                        <ArchiveRestore aria-hidden="true" />
                      )}
                      {category.state === 'active' ? 'Archive' : 'Restore'}
                      <span className="sr-only"> {category.name}</span>
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Card>
      <Sheet
        open={editing !== null}
        onOpenChange={(open) => {
          if (!open) setEditing(null);
        }}
      >
        <SheetContent side="right" className="w-full sm:max-w-md">
          {editing !== null && (
            <CategoryForm
              key={editing === 'new' ? 'new' : editing.id}
              editing={editing === 'new' ? null : editing}
              suggestedOrder={nextSortOrder(categories)}
              onCancel={() => {
                setEditing(null);
              }}
              onSaved={(message) => {
                setEditing(null);
                setSuccess(message);
                setNotice(null);
                void onChanged();
              }}
            />
          )}
        </SheetContent>
      </Sheet>
    </section>
  );
}
