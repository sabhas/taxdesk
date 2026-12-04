import { useCallback, useEffect, useId, useState, type SubmitEvent } from 'react';
import { Archive, ArchiveRestore, LoaderCircle, Pencil, Plus } from 'lucide-react';
import {
  DUPLICATE_CASE_POLICIES,
  FIRM_CURRENCY,
  MONTHLY_DUE_DAY_LIMITS,
  ServiceTypeCreateRequestSchema,
  formatMinorAmount,
  parseMajorAmount,
  type DuplicateCasePolicy,
  type FieldError as ApiFieldError,
  type FilingFrequency,
  type ServiceCategory,
  type ServiceType,
  type WorkflowTemplateSummary,
} from '@taxdesk/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field';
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
import { Textarea } from '@/components/ui/textarea';
import { ApiError } from '../../api-client.js';
import { Link } from 'react-router';
import {
  createServiceType,
  listServiceCategories,
  listServiceTypes,
  listWorkflowTemplates,
  setServiceTypeArchived,
  updateServiceType,
} from '../../case-api.js';
import {
  EmptyState,
  ErrorAlert,
  LoadingMessage,
  SuccessNotice,
  type ErrorNotice,
} from '../../components/feedback.js';
import { PageHeader } from '../../components/layout/PageHeader.js';
import { toErrorNotice } from '../error-notice.js';
import { DUPLICATE_POLICY_LABELS } from '../cases/case-format.js';
import { ROUTE_PATHS } from '../../routes.js';
import { ServiceCategoriesSection } from './ServiceCategoriesSection.js';
import { groupServicesByCategory } from './service-groups.js';

interface FormState {
  name: string;
  description: string;
  fee: string;
  offset: string;
  policy: DuplicateCasePolicy;
  categoryId: string;
  templateId: string;
  frequency: FilingFrequency;
  dueDay: string;
}

const EMPTY_FORM: FormState = {
  name: '',
  description: '',
  fee: '0',
  offset: '30',
  policy: 'warn',
  categoryId: '',
  templateId: '',
  frequency: 'annual',
  dueDay: String(MONTHLY_DUE_DAY_LIMITS.default),
};

function formFrom(service: ServiceType): FormState {
  return {
    name: service.name,
    description: service.description,
    fee: formatMinorAmount(service.defaultFeeMinor).replace(/,/gu, ''),
    offset: String(service.defaultDeadlineOffsetDays),
    policy: service.duplicateCasePolicy,
    categoryId: service.category.id,
    templateId: service.workflowTemplate.id,
    frequency: service.filingFrequency,
    dueDay: String(service.monthlyDueDay ?? MONTHLY_DUE_DAY_LIMITS.default),
  };
}

type Errors = Partial<Record<keyof FormState, string>>;

const FIELD_FOR: Readonly<Record<string, keyof FormState>> = {
  name: 'name',
  description: 'description',
  defaultFeeMinor: 'fee',
  defaultDeadlineOffsetDays: 'offset',
  duplicateCasePolicy: 'policy',
  categoryId: 'categoryId',
  workflowTemplateId: 'templateId',
  filingFrequency: 'frequency',
  monthlyDueDay: 'dueDay',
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

function ServiceForm({
  editing,
  categories,
  templates,
  onSaved,
  onCancel,
}: {
  editing: ServiceType | null;
  categories: readonly ServiceCategory[];
  templates: readonly WorkflowTemplateSummary[];
  onSaved: (service: ServiceType, message: string) => void;
  onCancel: () => void;
}) {
  const id = useId();
  const [form, setForm] = useState<FormState>(editing === null ? EMPTY_FORM : formFrom(editing));
  const [errors, setErrors] = useState<Errors>({});
  const [notice, setNotice] = useState<ErrorNotice | null>(null);
  const [saving, setSaving] = useState(false);

  function set<K extends keyof FormState>(key: K, value: FormState[K]): void {
    setForm((current) => ({ ...current, [key]: value }));
  }

  async function submit(event: SubmitEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const fee = parseMajorAmount(form.fee);
    const offset = /^\d+$/u.test(form.offset.trim()) ? Number(form.offset) : Number.NaN;
    const dueDay = /^\d+$/u.test(form.dueDay.trim()) ? Number(form.dueDay) : Number.NaN;
    const local: Errors = {};
    if (form.frequency === 'monthly' && Number.isNaN(dueDay)) {
      local.dueDay = 'Enter a day of the month from 1 to 28.';
    }
    if (fee === null) local.fee = 'Enter an amount such as 15000 or 15000.50.';
    if (Number.isNaN(offset)) local.offset = 'Enter a whole number of days.';
    const parsed = ServiceTypeCreateRequestSchema.safeParse({
      name: form.name,
      description: form.description,
      defaultFeeMinor: fee ?? 0,
      defaultDeadlineOffsetDays: Number.isNaN(offset) ? 0 : offset,
      duplicateCasePolicy: form.policy,
      categoryId: form.categoryId,
      workflowTemplateId: form.templateId,
      filingFrequency: form.frequency,
      monthlyDueDay: form.frequency === 'monthly' ? (Number.isNaN(dueDay) ? 18 : dueDay) : null,
    });
    if (!parsed.success) {
      Object.assign(
        local,
        mapErrors(
          parsed.error.issues.map((issue) => ({
            field: issue.path.map(String).join('.'),
            message: issue.message,
          })),
        ),
        local,
      );
    }
    setErrors(local);
    if (!parsed.success || Object.keys(local).length > 0) {
      return;
    }
    setSaving(true);
    setNotice(null);
    try {
      const saved =
        editing === null
          ? await createServiceType(parsed.data)
          : await updateServiceType(editing.id, parsed.data, editing.version);
      onSaved(saved, editing === null ? 'Service created.' : 'Service saved.');
    } catch (error) {
      if (error instanceof ApiError) {
        setErrors(mapErrors(error.fieldErrors));
      }
      if (error instanceof ApiError && error.code === 'PRECONDITION_FAILED') {
        setNotice({
          title: 'This service changed',
          message: 'Someone else saved this service. Close this panel to load the latest version.',
          requestId: error.requestId,
        });
      } else {
        setNotice(toErrorNotice(error, 'Could not save the service'));
      }
    } finally {
      setSaving(false);
    }
  }

  const publishedTemplates = templates.filter((template) => template.latestPublished !== null);

  const describedBy = (key: keyof FormState, help?: string) =>
    [errors[key] === undefined ? null : `${id}-${key}-error`, help ?? null]
      .filter((part) => part !== null)
      .join(' ') || undefined;

  return (
    <form noValidate onSubmit={(event) => void submit(event)} className="flex h-full flex-col">
      <SheetHeader>
        <SheetTitle>{editing === null ? 'New service' : `Edit ${editing.name}`}</SheetTitle>
        <SheetDescription>
          Cases copy the name and fee and follow the workflow's latest published version when they
          are opened, so changes here never rewrite existing cases.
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
            {categories.map((category) => (
              <NativeSelectOption key={category.id} value={category.id}>
                {category.name}
              </NativeSelectOption>
            ))}
          </NativeSelect>
          <FieldError id={`${id}-categoryId-error`}>{errors.categoryId}</FieldError>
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
        <div className="grid gap-4 sm:grid-cols-2">
          <Field data-invalid={errors.fee !== undefined}>
            <FieldLabel htmlFor={`${id}-fee`}>Default fee ({FIRM_CURRENCY})</FieldLabel>
            <Input
              id={`${id}-fee`}
              inputMode="decimal"
              value={form.fee}
              aria-invalid={errors.fee !== undefined}
              aria-describedby={describedBy('fee')}
              onChange={(event) => {
                set('fee', event.target.value);
              }}
            />
            <FieldError id={`${id}-fee-error`}>{errors.fee}</FieldError>
          </Field>
          <Field data-invalid={errors.offset !== undefined}>
            <FieldLabel htmlFor={`${id}-offset`}>Default deadline (days)</FieldLabel>
            <Input
              id={`${id}-offset`}
              inputMode="numeric"
              value={form.offset}
              aria-invalid={errors.offset !== undefined}
              aria-describedby={describedBy('offset', `${id}-offset-help`)}
              onChange={(event) => {
                set('offset', event.target.value);
              }}
            />
            <FieldDescription id={`${id}-offset-help`}>
              Days after a case is opened.
            </FieldDescription>
            <FieldError id={`${id}-offset-error`}>{errors.offset}</FieldError>
          </Field>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field data-invalid={errors.frequency !== undefined}>
            <FieldLabel htmlFor={`${id}-frequency`}>Filing frequency</FieldLabel>
            <NativeSelect
              id={`${id}-frequency`}
              className="w-full"
              value={form.frequency}
              aria-invalid={errors.frequency !== undefined}
              aria-describedby={describedBy('frequency', `${id}-frequency-help`)}
              onChange={(event) => {
                set('frequency', event.target.value as FilingFrequency);
              }}
            >
              <NativeSelectOption value="annual">Annual (tax year)</NativeSelectOption>
              <NativeSelectOption value="monthly">Monthly (tax period)</NativeSelectOption>
            </NativeSelect>
            <FieldDescription id={`${id}-frequency-help`}>
              Monthly cases record the month they cover. A service with cases keeps its frequency.
            </FieldDescription>
            <FieldError id={`${id}-frequency-error`}>{errors.frequency}</FieldError>
          </Field>
          {form.frequency === 'monthly' && (
            <Field data-invalid={errors.dueDay !== undefined}>
              <FieldLabel htmlFor={`${id}-due-day`}>Monthly due day</FieldLabel>
              <Input
                id={`${id}-due-day`}
                inputMode="numeric"
                value={form.dueDay}
                aria-invalid={errors.dueDay !== undefined}
                aria-describedby={describedBy('dueDay', `${id}-due-day-help`)}
                onChange={(event) => {
                  set('dueDay', event.target.value);
                }}
              />
              <FieldDescription id={`${id}-due-day-help`}>
                Day (1–28) of the month after the period. Changes apply to new cases only.
              </FieldDescription>
              <FieldError id={`${id}-dueDay-error`}>{errors.dueDay}</FieldError>
            </Field>
          )}
        </div>
        <Field>
          <FieldLabel htmlFor={`${id}-policy`}>Duplicate open cases</FieldLabel>
          <NativeSelect
            id={`${id}-policy`}
            className="w-full"
            value={form.policy}
            aria-describedby={`${id}-policy-help`}
            onChange={(event) => {
              set('policy', event.target.value as DuplicateCasePolicy);
            }}
          >
            {DUPLICATE_CASE_POLICIES.map((policy) => (
              <NativeSelectOption key={policy} value={policy}>
                {DUPLICATE_POLICY_LABELS[policy]}
              </NativeSelectOption>
            ))}
          </NativeSelect>
          <FieldDescription id={`${id}-policy-help`}>
            Applies when a client already has an open case for this service and tax year (or month,
            for a monthly service).
          </FieldDescription>
        </Field>
        <Field data-invalid={errors.templateId !== undefined}>
          <FieldLabel htmlFor={`${id}-template`}>Workflow</FieldLabel>
          <NativeSelect
            id={`${id}-template`}
            className="w-full"
            value={form.templateId}
            aria-invalid={errors.templateId !== undefined}
            aria-describedby={describedBy('templateId', `${id}-template-help`)}
            onChange={(event) => {
              set('templateId', event.target.value);
            }}
          >
            <NativeSelectOption value="">Choose a workflow</NativeSelectOption>
            {publishedTemplates.map((template) => (
              <NativeSelectOption key={template.id} value={template.id}>
                {template.name} (version {template.latestPublished?.versionNumber})
              </NativeSelectOption>
            ))}
          </NativeSelect>
          <FieldDescription id={`${id}-template-help`}>
            New cases for this service follow this workflow's latest published version.{' '}
            {publishedTemplates.length === 0 && (
              <>
                No workflow is published yet.{' '}
                <Link className="underline" to={ROUTE_PATHS.workflows}>
                  Publish one on the Workflows page
                </Link>
                .
              </>
            )}
          </FieldDescription>
          <FieldError id={`${id}-templateId-error`}>{errors.templateId}</FieldError>
        </Field>
      </div>
      <SheetFooter className="flex-row justify-end">
        <Button type="button" variant="outline" onClick={onCancel} disabled={saving}>
          Cancel
        </Button>
        <Button type="submit" disabled={saving} aria-busy={saving}>
          {saving && <LoaderCircle aria-hidden="true" className="animate-spin" />}
          {editing === null ? 'Create service' : 'Save service'}
        </Button>
      </SheetFooter>
    </form>
  );
}

function ServiceTable({
  caption,
  services,
  busyId,
  onEdit,
  onToggleArchived,
}: {
  caption: string;
  services: readonly ServiceType[];
  busyId: string | null;
  onEdit: (service: ServiceType) => void;
  onToggleArchived: (service: ServiceType) => void;
}) {
  return (
    <Table>
      <TableCaption className="sr-only">{caption}</TableCaption>
      <TableHeader>
        <TableRow>
          <TableHead>Service</TableHead>
          <TableHead className="text-right">Default fee</TableHead>
          <TableHead>Deadline</TableHead>
          <TableHead>Duplicates</TableHead>
          <TableHead>Workflow</TableHead>
          <TableHead>Status</TableHead>
          <TableHead>
            <span className="sr-only">Actions</span>
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {services.map((service) => (
          <TableRow key={service.id}>
            <TableCell>
              <div className="font-medium">{service.name}</div>
              {service.description.length > 0 && (
                <div className="max-w-72 truncate text-xs text-muted-foreground">
                  {service.description}
                </div>
              )}
            </TableCell>
            <TableCell className="text-right font-mono tabular-nums">
              {FIRM_CURRENCY} {formatMinorAmount(service.defaultFeeMinor)}
            </TableCell>
            <TableCell>
              {service.filingFrequency === 'monthly' && service.monthlyDueDay !== null
                ? `Monthly, due day ${String(service.monthlyDueDay)}`
                : `${String(service.defaultDeadlineOffsetDays)} days`}
            </TableCell>
            <TableCell>{service.duplicateCasePolicy === 'block' ? 'Blocked' : 'Warn'}</TableCell>
            <TableCell>
              {service.workflowTemplate.name}{' '}
              <span className="text-xs text-muted-foreground">
                v{service.workflowTemplate.publishedVersionNumber}
              </span>
            </TableCell>
            <TableCell>
              <Badge variant={service.state === 'active' ? 'success' : 'secondary'}>
                {service.state === 'active' ? 'Active' : 'Archived'}
              </Badge>
            </TableCell>
            <TableCell className="text-right whitespace-nowrap">
              {service.state === 'active' && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    onEdit(service);
                  }}
                >
                  <Pencil aria-hidden="true" />
                  Edit<span className="sr-only"> {service.name}</span>
                </Button>
              )}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={busyId === service.id}
                aria-busy={busyId === service.id}
                onClick={() => {
                  onToggleArchived(service);
                }}
              >
                {service.state === 'active' ? (
                  <Archive aria-hidden="true" />
                ) : (
                  <ArchiveRestore aria-hidden="true" />
                )}
                {service.state === 'active' ? 'Archive' : 'Restore'}
                <span className="sr-only"> {service.name}</span>
              </Button>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

/**
 * The firm's service catalog (TD-301, TD-311). Services are grouped by
 * category; each one owns the workflow its new cases follow. Archived services
 * stay listed under "Archived" and keep their cases; they cannot be chosen for
 * new cases. Categories are managed below the services.
 */
export function ServicesPage() {
  const headingId = useId();
  const [state, setState] = useState<'active' | 'archived' | 'all'>('active');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [services, setServices] = useState<readonly ServiceType[] | null>(null);
  const [categories, setCategories] = useState<readonly ServiceCategory[]>([]);
  const [templates, setTemplates] = useState<readonly WorkflowTemplateSummary[]>([]);
  const [notice, setNotice] = useState<ErrorNotice | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [editing, setEditing] = useState<ServiceType | 'new' | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const [list, categoryList, templateList] = await Promise.all([
          listServiceTypes(state, signal),
          listServiceCategories('all', signal),
          listWorkflowTemplates(signal),
        ]);
        setServices(list.serviceTypes);
        setCategories(categoryList.serviceCategories);
        setTemplates(templateList.templates);
      } catch (error) {
        if (signal?.aborted !== true) {
          setServices([]);
          setNotice(toErrorNotice(error, 'Could not load services'));
        }
      }
    },
    [state],
  );

  useEffect(() => {
    const controller = new AbortController();
    setServices(null);
    void load(controller.signal);
    return () => {
      controller.abort();
    };
  }, [load]);

  async function toggleArchived(service: ServiceType): Promise<void> {
    setBusyId(service.id);
    setNotice(null);
    setSuccess(null);
    try {
      const archiving = service.state === 'active';
      await setServiceTypeArchived(service.id, archiving, service.version);
      setSuccess(archiving ? `${service.name} archived.` : `${service.name} restored.`);
      await load();
    } catch (error) {
      setNotice(toErrorNotice(error, 'Could not change the service'));
      await load();
    } finally {
      setBusyId(null);
    }
  }

  const activeCategories = categories.filter((category) => category.state === 'active');
  const groups =
    services === null
      ? []
      : groupServicesByCategory(services).filter(
          (group) => categoryFilter.length === 0 || group.category.id === categoryFilter,
        );

  return (
    <section aria-labelledby={headingId}>
      <PageHeader
        id={headingId}
        title="Services"
        description="The services the firm offers, grouped by category, with default fees, deadlines, and the workflow new cases follow."
        actions={
          <Button
            type="button"
            onClick={() => {
              setEditing('new');
            }}
          >
            <Plus aria-hidden="true" />
            New service
          </Button>
        }
      />
      <div className="mb-4 grid max-w-xl gap-3 sm:grid-cols-2">
        <Field>
          <FieldLabel htmlFor={`${headingId}-state`}>Show</FieldLabel>
          <NativeSelect
            id={`${headingId}-state`}
            className="w-full"
            value={state}
            onChange={(event) => {
              setState(event.target.value as typeof state);
            }}
          >
            <NativeSelectOption value="active">Active services</NativeSelectOption>
            <NativeSelectOption value="archived">Archived services</NativeSelectOption>
            <NativeSelectOption value="all">All services</NativeSelectOption>
          </NativeSelect>
        </Field>
        <Field>
          <FieldLabel htmlFor={`${headingId}-category`}>Category</FieldLabel>
          <NativeSelect
            id={`${headingId}-category`}
            className="w-full"
            value={categoryFilter}
            onChange={(event) => {
              setCategoryFilter(event.target.value);
            }}
          >
            <NativeSelectOption value="">All categories</NativeSelectOption>
            {categories.map((category) => (
              <NativeSelectOption key={category.id} value={category.id}>
                {category.name}
                {category.state === 'archived' ? ' (archived)' : ''}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </Field>
      </div>
      {notice !== null && <ErrorAlert notice={notice} />}
      {success !== null && <SuccessNotice>{success}</SuccessNotice>}
      {services === null ? (
        <LoadingMessage>Loading services…</LoadingMessage>
      ) : groups.length === 0 ? (
        <Card className="py-0">
          <EmptyState
            title={
              state === 'active' && categoryFilter === ''
                ? 'No services yet'
                : 'No services to show'
            }
          >
            {state === 'active' && categoryFilter === ''
              ? 'Create a service so staff can open cases for it.'
              : undefined}
          </EmptyState>
        </Card>
      ) : (
        <div className="space-y-6">
          {groups.map((group) => (
            <section key={group.category.id} aria-labelledby={`${headingId}-${group.category.id}`}>
              <h2 id={`${headingId}-${group.category.id}`} className="mb-2 text-base font-semibold">
                {group.category.name}
              </h2>
              <Card className="py-0">
                <ServiceTable
                  caption={`${group.category.name} services`}
                  services={group.services}
                  busyId={busyId}
                  onEdit={setEditing}
                  onToggleArchived={(service) => void toggleArchived(service)}
                />
              </Card>
            </section>
          ))}
        </div>
      )}
      <ServiceCategoriesSection
        categories={categories}
        onChanged={async () => {
          await load();
        }}
      />
      <Sheet
        open={editing !== null}
        onOpenChange={(open) => {
          if (!open) setEditing(null);
        }}
      >
        <SheetContent side="right" className="w-full sm:max-w-md">
          {editing !== null && (
            <ServiceForm
              key={editing === 'new' ? 'new' : editing.id}
              editing={editing === 'new' ? null : editing}
              categories={activeCategories}
              templates={templates}
              onCancel={() => {
                setEditing(null);
              }}
              onSaved={(_saved, message) => {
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
