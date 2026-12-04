import { useCallback, useEffect, useId, useState, type SubmitEvent } from 'react';
import { Archive, ArchiveRestore, LoaderCircle, Pencil, Plus } from 'lucide-react';
import {
  BookkeepingCategoryCreateRequestSchema,
  type BookkeepingCategory,
  type EntryKind,
} from '@taxdesk/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Field, FieldError, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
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
import { ApiError } from '../../api-client.js';
import {
  createBookkeepingCategory,
  listBookkeepingCategories,
  renameBookkeepingCategory,
  setBookkeepingCategoryArchived,
} from '../../bookkeeping-api.js';
import {
  EmptyState,
  ErrorAlert,
  LoadingMessage,
  SuccessNotice,
  type ErrorNotice,
} from '../../components/feedback.js';
import { toErrorNotice } from '../error-notice.js';

function CategoryForm({
  editing,
  onSaved,
  onCancel,
}: {
  editing: BookkeepingCategory | null;
  onSaved: (message: string) => void;
  onCancel: () => void;
}) {
  const id = useId();
  const [kind, setKind] = useState<EntryKind>(editing?.kind ?? 'expense');
  const [name, setName] = useState(editing?.name ?? '');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<ErrorNotice | null>(null);
  const [saving, setSaving] = useState(false);

  async function submit(event: SubmitEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const parsed = BookkeepingCategoryCreateRequestSchema.safeParse({ kind, name });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? 'Check the name.');
      return;
    }
    setError(null);
    setSaving(true);
    setNotice(null);
    try {
      if (editing === null) {
        await createBookkeepingCategory(parsed.data);
      } else {
        await renameBookkeepingCategory(editing.id, parsed.data.name, editing.version);
      }
      onSaved(editing === null ? 'Category created.' : 'Category renamed.');
    } catch (failure) {
      if (
        failure instanceof ApiError &&
        failure.fieldErrors.some((field) => field.field === 'name')
      ) {
        setError(
          failure.fieldErrors.find((field) => field.field === 'name')?.message ?? failure.message,
        );
      } else if (failure instanceof ApiError && failure.code === 'PRECONDITION_FAILED') {
        setNotice({
          title: 'This category changed',
          message: 'Someone else saved this category. Close this panel to load the latest version.',
          requestId: failure.requestId,
        });
      } else {
        setNotice(toErrorNotice(failure, 'Could not save the category'));
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <form noValidate onSubmit={(event) => void submit(event)} className="flex h-full flex-col">
      <SheetHeader>
        <SheetTitle>{editing === null ? 'New category' : `Rename ${editing.name}`}</SheetTitle>
        <SheetDescription>
          Names are unique within expenses and within other income. Categories are archived, never
          deleted, so old entries keep theirs.
        </SheetDescription>
      </SheetHeader>
      <div className="flex-1 space-y-4 px-4">
        {notice !== null && <ErrorAlert notice={notice} />}
        {editing === null && (
          <Field>
            <FieldLabel htmlFor={`${id}-kind`}>Kind</FieldLabel>
            <NativeSelect
              id={`${id}-kind`}
              className="w-full"
              value={kind}
              onChange={(event) => {
                setKind(event.target.value as EntryKind);
              }}
            >
              <NativeSelectOption value="expense">Expense</NativeSelectOption>
              <NativeSelectOption value="income">Other income</NativeSelectOption>
            </NativeSelect>
          </Field>
        )}
        <Field data-invalid={error !== null}>
          <FieldLabel htmlFor={`${id}-name`}>Name</FieldLabel>
          <Input
            id={`${id}-name`}
            value={name}
            maxLength={80}
            aria-invalid={error !== null}
            aria-describedby={error === null ? undefined : `${id}-name-error`}
            onChange={(event) => {
              setName(event.target.value);
            }}
          />
          <FieldError id={`${id}-name-error`}>{error ?? undefined}</FieldError>
        </Field>
      </div>
      <SheetFooter>
        <Button type="submit" disabled={saving} aria-busy={saving}>
          {saving && <LoaderCircle aria-hidden="true" className="animate-spin" />}
          {saving ? 'Saving…' : 'Save category'}
        </Button>
        <Button type="button" variant="outline" disabled={saving} onClick={onCancel}>
          Cancel
        </Button>
      </SheetFooter>
    </form>
  );
}

export function CategoriesSection({ canManage }: { canManage: boolean }) {
  const headingId = useId();
  const [categories, setCategories] = useState<readonly BookkeepingCategory[] | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [notice, setNotice] = useState<ErrorNotice | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [editing, setEditing] = useState<BookkeepingCategory | 'new' | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const list = await listBookkeepingCategories(
          { state: showArchived ? 'all' : 'active' },
          signal,
        );
        setCategories(list.categories);
      } catch (error) {
        if (signal?.aborted === true) return;
        setCategories([]);
        setNotice(toErrorNotice(error, 'Could not load the categories'));
      }
    },
    [showArchived],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => {
      controller.abort();
    };
  }, [load]);

  async function toggleArchived(category: BookkeepingCategory): Promise<void> {
    setBusyId(category.id);
    setNotice(null);
    try {
      await setBookkeepingCategoryArchived(
        category.id,
        category.state === 'active',
        category.version,
      );
      setSuccess(category.state === 'active' ? 'Category archived.' : 'Category restored.');
      await load();
    } catch (error) {
      setNotice(toErrorNotice(error, 'Could not change the category'));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section aria-labelledby={headingId} className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 id={headingId} className="text-lg font-semibold">
            Categories
          </h2>
          <p className="text-sm text-muted-foreground">
            A flat list used to classify expenses and other income. Archived categories stay on old
            entries but cannot be picked for new ones.
          </p>
        </div>
        {canManage && (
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
        )}
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={showArchived}
          onChange={(event) => {
            setShowArchived(event.target.checked);
          }}
        />
        Show archived categories
      </label>
      {notice !== null && <ErrorAlert notice={notice} />}
      {success !== null && <SuccessNotice>{success}</SuccessNotice>}
      <Card className="py-0">
        {categories === null ? (
          <LoadingMessage>Loading categories…</LoadingMessage>
        ) : categories.length === 0 ? (
          <EmptyState title="No categories">Create a category to classify entries.</EmptyState>
        ) : (
          <Table>
            <TableCaption className="sr-only">Bookkeeping categories</TableCaption>
            <TableHeader>
              <TableRow>
                <TableHead>Category</TableHead>
                <TableHead>Kind</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>
                  <span className="sr-only">Actions</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {categories.map((category) => (
                <TableRow key={category.id}>
                  <TableCell className="font-medium">{category.name}</TableCell>
                  <TableCell>{category.kind === 'expense' ? 'Expense' : 'Other income'}</TableCell>
                  <TableCell>
                    <Badge variant={category.state === 'active' ? 'success' : 'secondary'}>
                      {category.state === 'active' ? 'Active' : 'Archived'}
                    </Badge>
                  </TableCell>
                  <TableCell className="text-right whitespace-nowrap">
                    {canManage && category.state === 'active' && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => {
                          setEditing(category);
                        }}
                      >
                        <Pencil aria-hidden="true" />
                        Rename<span className="sr-only"> {category.name}</span>
                      </Button>
                    )}
                    {canManage && (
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
                    )}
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
              onCancel={() => {
                setEditing(null);
              }}
              onSaved={(message) => {
                setEditing(null);
                setSuccess(message);
                setNotice(null);
                void load();
              }}
            />
          )}
        </SheetContent>
      </Sheet>
    </section>
  );
}
