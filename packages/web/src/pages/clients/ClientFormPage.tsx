import { useEffect, useRef, useState, type ReactNode, type SubmitEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { LoaderCircle, Plus, Trash2 } from 'lucide-react';
import {
  CLIENT_LIMITS,
  ClientCreateRequestSchema,
  ClientUpdateRequestSchema,
  DuplicateOverrideReasonSchema,
  calendarDateIn,
  type Client,
  type ClientAssignee,
  type ClientCreateRequest,
  type ClientDuplicateCheckResponse,
  type ClientDuplicateMatch,
  type ClientListItem,
  type ClientType,
  type ClientUpdateRequest,
} from '@taxdesk/shared';
import { Badge } from '@/components/ui/badge';
import { Button, buttonVariants } from '@/components/ui/button';
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import { Textarea } from '@/components/ui/textarea';
import { DocumentTitle } from '@/lib/document-title';
import { ApiError } from '../../api-client.js';
import {
  checkClientDuplicates,
  createClient,
  getClient,
  listClientAssignees,
  listClients,
  updateClient,
} from '../../client-api.js';
import {
  ErrorAlert,
  InfoNotice,
  LoadingMessage,
  type ErrorNotice,
} from '../../components/feedback.js';
import { PageHeader } from '../../components/layout/PageHeader.js';
import { ROUTE_PATHS, clientPath } from '../../routes.js';
import { toErrorNotice } from '../error-notice.js';
import { useSession } from '../../session/session-context.js';
import {
  AopMembersField,
  memberShareBasisPoints,
  memberShareText,
  type MemberDraft,
} from './AopMembersField.js';
import {
  CLIENT_TYPE_LABELS,
  CLIENT_TYPE_OPTION_LABELS,
  DUPLICATE_REASON_LABELS,
  FIRM_TIMEZONE,
  contactSummary,
} from './client-format.js';

interface ContactDraft {
  readonly key: string;
  name: string;
  relationship: string;
  email: string;
  phone: string;
  isPrimary: boolean;
}

interface ClientDraft {
  type: ClientType;
  legalName: string;
  displayName: string;
  cnic: string;
  ntn: string;
  removeNtn: boolean;
  contacts: ContactDraft[];
  notes: string;
  /** The day the firm took the client on, `YYYY-MM-DD` (TD-209). */
  onboardedOn: string;
  onboardingRemarks: string;
  assignedManagerUserId: string;
  /** Group head's client ID, or '' for none (TD-207). */
  parentClientId: string;
  /** An AOP's members (TD-208); edited on the AOP's edit form only. */
  members: MemberDraft[];
  /** Sales tax registration (Epic 10). */
  registeredForGst: boolean;
  registeredForPst: boolean;
}

type FieldErrors = Readonly<Record<string, string>>;

let contactKey = 0;
function newContact(isPrimary: boolean): ContactDraft {
  contactKey += 1;
  return {
    key: `contact-${String(contactKey)}`,
    name: '',
    relationship: '',
    email: '',
    phone: '',
    isPrimary,
  };
}

function emptyDraft(): ClientDraft {
  return {
    type: 'individual',
    legalName: '',
    displayName: '',
    cnic: '',
    ntn: '',
    removeNtn: false,
    contacts: [newContact(true)],
    notes: '',
    onboardedOn: calendarDateIn(FIRM_TIMEZONE, new Date()),
    onboardingRemarks: '',
    assignedManagerUserId: '',
    parentClientId: '',
    members: [],
    registeredForGst: false,
    registeredForPst: false,
  };
}

function draftFromClient(client: Client): ClientDraft {
  return {
    type: client.type,
    legalName: client.legalName,
    displayName: client.displayName === client.legalName ? '' : client.displayName,
    cnic: '',
    ntn: '',
    removeNtn: false,
    contacts: client.contacts.map((contact) => ({
      ...newContact(contact.isPrimary),
      name: contact.name,
      relationship: contact.relationship ?? '',
      email: contact.email ?? '',
      phone: contact.phone ?? '',
    })),
    notes: client.notes,
    onboardedOn: client.onboardedOn,
    onboardingRemarks: client.onboardingRemarks,
    assignedManagerUserId: client.assignedManager?.id ?? '',
    parentClientId: client.parentClient?.id ?? '',
    members: client.aopMembers.map((member) => ({
      clientId: member.id,
      displayName: member.displayName,
      clientCode: member.clientCode,
      state: member.state,
      share: memberShareText(member.shareBasisPoints),
    })),
    registeredForGst: client.registeredForGst,
    registeredForPst: client.registeredForPst,
  };
}

/** Member lists compare by client and share, ignoring order. */
function memberFingerprint(members: readonly { clientId: string; share: number | null }[]): string {
  return JSON.stringify(
    [...members]
      .map((member) => [member.clientId, member.share])
      .sort((left, right) => String(left[0]).localeCompare(String(right[0]))),
  );
}

function optional(value: string): string | undefined {
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function requestBody(
  draft: ClientDraft,
  mode: 'create' | 'edit',
  original: Client | null = null,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    type: draft.type,
    legalName: draft.legalName,
    contacts: draft.contacts.map((contact) => ({
      name: contact.name,
      ...(optional(contact.relationship) === undefined
        ? {}
        : { relationship: optional(contact.relationship) }),
      ...(optional(contact.email) === undefined ? {} : { email: optional(contact.email) }),
      ...(optional(contact.phone) === undefined ? {} : { phone: optional(contact.phone) }),
      isPrimary: contact.isPrimary,
    })),
    notes: draft.notes,
    onboardingRemarks: draft.onboardingRemarks,
    assignedManagerUserId:
      draft.assignedManagerUserId.length === 0 ? null : draft.assignedManagerUserId,
    registeredForGst: draft.registeredForGst,
    registeredForPst: draft.registeredForPst,
  };
  if (optional(draft.displayName) !== undefined) body['displayName'] = optional(draft.displayName);
  // An empty onboarding date is left out; the API then uses today (TD-209).
  if (optional(draft.onboardedOn) !== undefined) body['onboardedOn'] = optional(draft.onboardedOn);
  // The parent link is sent only when it changes, so saving other fields never
  // touches a group link (the API keeps an omitted link).
  const parentClientId = draft.parentClientId.length === 0 ? null : draft.parentClientId;
  if (mode === 'create') {
    if (parentClientId !== null) body['parentClientId'] = parentClientId;
  } else if (parentClientId !== (original?.parentClient?.id ?? null)) {
    body['parentClientId'] = parentClientId;
  }
  if (draft.type === 'individual') {
    if (mode === 'create' || optional(draft.cnic) !== undefined) body['cnic'] = draft.cnic;
  }
  // An AOP's member list is sent only when it changes, so saving other fields
  // never replaces it (the API keeps an omitted list). TD-208.
  if (draft.type === 'aop' && mode === 'edit') {
    const next = draft.members.map((member) => ({
      clientId: member.clientId,
      share: memberShareBasisPoints(member.share) ?? null,
    }));
    const saved = (original?.aopMembers ?? []).map((member) => ({
      clientId: member.id,
      share: member.shareBasisPoints,
    }));
    if (memberFingerprint(next) !== memberFingerprint(saved)) {
      body['members'] = next.map((member) => ({
        clientId: member.clientId,
        shareBasisPoints: member.share,
      }));
    }
  }
  if (draft.type === 'individual' && mode === 'edit' && draft.removeNtn) {
    body['ntn'] = null;
  } else if (draft.type !== 'individual' && mode === 'create') {
    body['ntn'] = draft.ntn;
  } else if (optional(draft.ntn) !== undefined) {
    body['ntn'] = draft.ntn;
  }
  return body;
}

function registrationSummary(gst: boolean, pst: boolean): string {
  const parts = [gst ? 'GST' : null, pst ? 'PST' : null].filter((part) => part !== null);
  return parts.length === 0 ? 'Not registered' : parts.join(', ');
}

function issuesToErrors(issues: readonly { path: readonly PropertyKey[]; message: string }[]) {
  const errors: Record<string, string> = {};
  for (const issue of issues) {
    const key = issue.path.length === 0 ? 'form' : issue.path.map(String).join('.');
    errors[key] ??= issue.message;
  }
  return errors;
}

/** DOM id for a field path, so errors can focus and describe their input. */
function fieldId(path: string): string {
  return `client-${path.replaceAll('.', '-')}`;
}

function FormField({
  path,
  label,
  errors,
  description,
  children,
}: {
  path: string;
  label: string;
  errors: FieldErrors;
  description?: ReactNode;
  children: (props: {
    id: string;
    'aria-invalid'?: true;
    'aria-describedby'?: string;
  }) => ReactNode;
}) {
  const id = fieldId(path);
  const error = errors[path];
  const describedBy = [
    description === undefined ? null : `${id}-help`,
    error === undefined ? null : `${id}-error`,
  ]
    .filter((value) => value !== null)
    .join(' ');
  return (
    <Field data-invalid={error === undefined ? undefined : true}>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      {children({
        id,
        ...(error === undefined ? {} : { 'aria-invalid': true as const }),
        ...(describedBy.length === 0 ? {} : { 'aria-describedby': describedBy }),
      })}
      {description !== undefined && (
        <FieldDescription id={`${id}-help`}>{description}</FieldDescription>
      )}
      {error !== undefined && <FieldError id={`${id}-error`}>{error}</FieldError>}
    </Field>
  );
}

function DuplicateList({ matches }: { matches: readonly ClientDuplicateMatch[] }) {
  return (
    <ul className="mt-2 space-y-1">
      {matches.map((match) => (
        <li key={match.clientId} className="text-sm">
          <Link
            to={clientPath(match.clientId)}
            target="_blank"
            rel="noreferrer"
            className="font-medium text-primary underline-offset-4 hover:underline"
          >
            {match.displayName} ({match.clientCode}
            <span className="sr-only">, opens in a new tab</span>)
          </Link>{' '}
          — {match.reasons.map((reason) => DUPLICATE_REASON_LABELS[reason]).join(', ')}
          {match.state === 'archived' && ' (closed)'}
        </li>
      ))}
    </ul>
  );
}

interface ComparisonRow {
  readonly label: string;
  readonly mine: string;
  readonly latest: string;
}

function comparisonRows(
  draft: ClientDraft,
  latest: Client,
  assignees: readonly ClientAssignee[],
  parents: readonly ClientListItem[],
): ComparisonRow[] {
  const managerName = (id: string) =>
    id.length === 0
      ? 'Unassigned'
      : (assignees.find((assignee) => assignee.id === id)?.displayName ?? 'Selected staff member');
  const rows: ComparisonRow[] = [
    { label: 'Legal name', mine: draft.legalName, latest: latest.legalName },
    {
      label: 'Display name',
      mine: optional(draft.displayName) ?? draft.legalName,
      latest: latest.displayName,
    },
    {
      label: 'Contacts',
      mine:
        draft.contacts
          .map((contact) =>
            [contact.name, optional(contact.email), optional(contact.phone)]
              .filter((part) => part !== undefined && part.length > 0)
              .join(' · '),
          )
          .join('; ') || 'None',
      latest: latest.contacts.map(contactSummary).join('; ') || 'None',
    },
    { label: 'Notes', mine: draft.notes || 'None', latest: latest.notes || 'None' },
    { label: 'Onboarding date', mine: draft.onboardedOn || 'None', latest: latest.onboardedOn },
    {
      label: 'Onboarding remarks',
      mine: draft.onboardingRemarks || 'None',
      latest: latest.onboardingRemarks || 'None',
    },
    {
      label: 'Sales tax registration',
      mine: registrationSummary(draft.registeredForGst, draft.registeredForPst),
      latest: registrationSummary(latest.registeredForGst, latest.registeredForPst),
    },
    {
      label: 'Assigned manager',
      mine: managerName(draft.assignedManagerUserId),
      latest: latest.assignedManager?.displayName ?? 'Unassigned',
    },
    {
      label: 'Parent client',
      mine:
        draft.parentClientId.length === 0
          ? 'None'
          : draft.parentClientId === latest.parentClient?.id
            ? latest.parentClient.displayName
            : (parents.find((parent) => parent.id === draft.parentClientId)?.displayName ??
              'Selected client'),
      latest: latest.parentClient?.displayName ?? 'None',
    },
  ];
  if (latest.type === 'aop') {
    const summary = (members: readonly { name: string; share: string }[]) =>
      members.map((member) => `${member.name}${member.share}`).join('; ') || 'None';
    rows.push({
      label: 'Members',
      mine: summary(
        draft.members.map((member) => ({
          name: member.displayName,
          share: member.share.trim().length === 0 ? '' : ` (${member.share.trim()}%)`,
        })),
      ),
      latest: summary(
        latest.aopMembers.map((member) => ({
          name: member.displayName,
          share:
            member.shareBasisPoints === null
              ? ''
              : ` (${memberShareText(member.shareBasisPoints)}%)`,
        })),
      ),
    });
  }
  if (latest.type === 'individual') {
    rows.push({
      label: 'CNIC',
      mine: optional(draft.cnic) === undefined ? 'Unchanged' : 'New value entered',
      latest: latest.cnicMasked ?? '—',
    });
  }
  rows.push({
    label: 'NTN',
    mine: draft.removeNtn
      ? 'Remove'
      : optional(draft.ntn) === undefined
        ? 'Unchanged'
        : 'New value entered',
    latest: latest.ntnMasked ?? 'Not recorded',
  });
  return rows;
}

/**
 * "Parent client" (TD-207): links a client to its group head. A client that
 * heads a group cannot be given a parent, because groups are one level deep.
 */
function ParentClientField({
  draft,
  original,
  parents,
  errors,
  onChange,
}: {
  draft: ClientDraft;
  original: Client | null;
  parents: readonly ClientListItem[];
  errors: FieldErrors;
  onChange: (parentClientId: string) => void;
}) {
  const memberCount = original?.groupMembers.length ?? 0;
  const options = parents.filter((parent) => parent.id !== original?.id);
  const current = original?.parentClient ?? null;
  const showCurrent = current !== null && !options.some((parent) => parent.id === current.id);
  return (
    <FormField
      path="parentClientId"
      label="Parent client"
      description={
        memberCount > 0
          ? `This client heads a group of ${String(memberCount)} ${memberCount === 1 ? 'client' : 'clients'}, so it cannot have a parent client. Groups are one level deep.`
          : 'Optional. Link this client to the client who brought them in, to review the group together.'
      }
      errors={errors}
    >
      {(props) => (
        <NativeSelect
          {...props}
          className="w-full"
          disabled={memberCount > 0 && draft.parentClientId.length === 0}
          value={draft.parentClientId}
          onChange={(event) => {
            onChange(event.target.value);
          }}
        >
          <NativeSelectOption value="">None</NativeSelectOption>
          {showCurrent && (
            <NativeSelectOption value={current.id}>
              {current.displayName} ({current.clientCode})
              {current.state === 'archived' ? ' (closed)' : ''}
            </NativeSelectOption>
          )}
          {options.map((parent) => (
            <NativeSelectOption key={parent.id} value={parent.id}>
              {parent.displayName} ({parent.clientCode})
            </NativeSelectOption>
          ))}
        </NativeSelect>
      )}
    </FormField>
  );
}

/**
 * Create or edit a client. The shared Zod contract gives field-level feedback
 * before the request; the API re-validates and is authoritative. Creation
 * runs a duplicate preview first. A stale edit (412) loads the latest saved
 * version next to the user's unsaved input, which is never discarded unless
 * the user chooses to.
 */
export function ClientFormPage({ mode }: { mode: 'create' | 'edit' }) {
  const { clientId = '' } = useParams();
  const navigate = useNavigate();
  const { can } = useSession();
  const [draft, setDraft] = useState<ClientDraft>(emptyDraft);
  const [original, setOriginal] = useState<Client | null>(null);
  const [version, setVersion] = useState<number | null>(null);
  const [assignees, setAssignees] = useState<readonly ClientAssignee[]>([]);
  const [parents, setParents] = useState<readonly ClientListItem[]>([]);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [notice, setNotice] = useState<ErrorNotice | null>(null);
  const [loading, setLoading] = useState(mode === 'edit');
  const [saving, setSaving] = useState(false);
  const [duplicates, setDuplicates] = useState<ClientDuplicateCheckResponse | null>(null);
  const [overrideReason, setOverrideReason] = useState('');
  const [overrideError, setOverrideError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<Client | null>(null);
  const [focusRequest, setFocusRequest] = useState(0);
  const formRef = useRef<HTMLFormElement>(null);
  const conflictHeading = useRef<HTMLHeadingElement>(null);
  const duplicateHeading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    void listClientAssignees(controller.signal)
      .then((result) => {
        setAssignees(result.assignees);
      })
      .catch(() => {
        // Without the list the field still offers "Unassigned" and the current value.
      });
    // Parent client options: active clients the user can see that are not
    // themselves group members. The server re-checks every rule.
    void listClients(
      { grouping: 'eligible_parents', state: 'active', limit: 100 },
      controller.signal,
    )
      .then((result) => {
        setParents(result.clients);
      })
      .catch(() => {
        // Without the list the field still offers "None" and the current parent.
      });
    if (mode === 'edit') {
      void getClient(clientId, controller.signal)
        .then((client) => {
          setOriginal(client);
          setVersion(client.version);
          setDraft(draftFromClient(client));
          setLoading(false);
        })
        .catch((error: unknown) => {
          if (!controller.signal.aborted) {
            setNotice(toErrorNotice(error, 'Could not load this client'));
            setLoading(false);
          }
        });
    }
    return () => {
      controller.abort();
    };
  }, [mode, clientId]);

  useEffect(() => {
    // Move focus to the first invalid field in reading order after errors render.
    if (focusRequest > 0) {
      formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
    }
  }, [focusRequest]);

  useEffect(() => {
    if (conflict !== null) conflictHeading.current?.focus();
  }, [conflict]);

  useEffect(() => {
    if (duplicates !== null) duplicateHeading.current?.focus();
  }, [duplicates]);

  function change(update: Partial<ClientDraft>): void {
    setDraft((current) => ({ ...current, ...update }));
    // A changed form invalidates an earlier duplicate review.
    setDuplicates(null);
  }

  function changeContact(index: number, update: Partial<ContactDraft>): void {
    setDraft((current) => ({
      ...current,
      contacts: current.contacts.map((contact, position) => {
        if (position === index) return { ...contact, ...update };
        // Only one contact can be primary.
        return update.isPrimary === true ? { ...contact, isPrimary: false } : contact;
      }),
    }));
    setDuplicates(null);
  }

  function showErrors(next: Record<string, string>): void {
    setErrors(next);
    setFocusRequest((count) => count + 1);
  }

  function handleSaveError(error: unknown): void {
    if (error instanceof ApiError) {
      if (error.code === 'VALIDATION_FAILED' && error.fieldErrors.length > 0) {
        showErrors(
          Object.fromEntries(error.fieldErrors.map((field) => [field.field, field.message])),
        );
      }
      if (error.code === 'CLIENT_IDENTIFIER_EXISTS') {
        showErrors({
          [draft.type === 'individual' ? 'cnic' : 'ntn']:
            'Another client already has this identifier.',
        });
      }
      if (error.code === 'ASSIGNEE_INVALID') {
        showErrors({ assignedManagerUserId: error.message });
      }
      if (error.code === 'CLIENT_GROUP_INVALID') {
        showErrors({ parentClientId: error.message });
      }
      if (error.code === 'CLIENT_AOP_MEMBERS_INVALID') {
        showErrors({ members: error.message });
      }
    }
    setNotice(toErrorNotice(error, 'Could not save the client'));
  }

  async function submit(event: SubmitEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setNotice(null);
    const shareErrors = Object.fromEntries(
      draft.type === 'aop' && mode === 'edit'
        ? draft.members.flatMap((member, index) =>
            memberShareBasisPoints(member.share) === undefined
              ? [
                  [
                    `members.${String(index)}.shareBasisPoints`,
                    'Enter a percentage with at most two decimal places, for example 33.33.',
                  ],
                ]
              : [],
          )
        : [],
    );
    if (Object.keys(shareErrors).length > 0) {
      showErrors(shareErrors);
      setNotice({ title: 'Check the form', message: 'Some fields need attention.' });
      return;
    }
    const body = requestBody(draft, mode, original);
    const parsed =
      mode === 'create'
        ? ClientCreateRequestSchema.safeParse(body)
        : ClientUpdateRequestSchema.safeParse(body);
    if (!parsed.success) {
      showErrors(issuesToErrors(parsed.error.issues));
      setNotice({ title: 'Check the form', message: 'Some fields need attention.' });
      return;
    }
    setErrors({});
    setSaving(true);
    try {
      if (mode === 'create') {
        const request = parsed.data as ClientCreateRequest;
        const check = await checkClientDuplicates(request);
        if (check.blocking.length > 0 || check.warnings.length > 0) {
          setDuplicates(check);
          return;
        }
        const created = await createClient(request);
        void navigate(clientPath(created.id), { state: { notice: 'Client created.' } });
      } else {
        await save(parsed.data as ClientUpdateRequest);
      }
    } catch (error) {
      handleSaveError(error);
    } finally {
      setSaving(false);
    }
  }

  async function save(request: ClientUpdateRequest): Promise<void> {
    if (version === null) return;
    try {
      const updated = await updateClient(clientId, request, version);
      void navigate(clientPath(updated.id), { state: { notice: 'Client saved.' } });
    } catch (error) {
      if (error instanceof ApiError && error.code === 'PRECONDITION_FAILED') {
        // Keep the user's input; load the latest saved version beside it.
        const latest = await getClient(clientId);
        setConflict(latest);
        setVersion(latest.version);
        setNotice(null);
        return;
      }
      throw error;
    }
  }

  async function createAnyway(): Promise<void> {
    const reason = DuplicateOverrideReasonSchema.safeParse(overrideReason);
    if (!reason.success) {
      setOverrideError(reason.error.issues[0]?.message ?? 'Enter a reason.');
      document.getElementById('client-override-reason')?.focus();
      return;
    }
    setOverrideError(null);
    const parsed = ClientCreateRequestSchema.safeParse({
      ...requestBody(draft, 'create'),
      duplicateOverrideReason: reason.data,
    });
    if (!parsed.success) {
      showErrors(issuesToErrors(parsed.error.issues));
      return;
    }
    setSaving(true);
    setNotice(null);
    try {
      const created = await createClient(parsed.data);
      void navigate(clientPath(created.id), { state: { notice: 'Client created.' } });
    } catch (error) {
      handleSaveError(error);
    } finally {
      setSaving(false);
    }
  }

  const title = mode === 'create' ? 'New client' : `Edit ${original?.displayName ?? 'client'}`;

  if (loading || (mode === 'edit' && original === null)) {
    return (
      <section aria-labelledby="client-form-heading">
        <DocumentTitle title="Edit client" />
        <PageHeader id="client-form-heading" title="Edit client" />
        {notice !== null ? (
          <ErrorAlert notice={notice} />
        ) : (
          <LoadingMessage>Loading client…</LoadingMessage>
        )}
      </section>
    );
  }

  const cancelTo = mode === 'create' ? ROUTE_PATHS.clients : clientPath(clientId);
  const fieldProps = { errors };
  const archived = original?.state === 'archived';

  return (
    <section aria-labelledby="client-form-heading">
      {mode === 'edit' && <DocumentTitle title={title} />}
      <PageHeader
        id="client-form-heading"
        title={title}
        description={
          mode === 'edit' && original !== null
            ? `${original.clientCode} · ${CLIENT_TYPE_LABELS[original.type]}`
            : 'Fields marked required must be filled in before saving.'
        }
      />
      {notice !== null && <ErrorAlert notice={notice} />}
      {archived && <InfoNotice tone="warning">Reopen this client before editing it.</InfoNotice>}

      {conflict !== null && (
        <Card className="mb-5 border-warning" aria-labelledby="conflict-heading">
          <CardHeader>
            <CardTitle>
              <h2
                id="conflict-heading"
                ref={conflictHeading}
                tabIndex={-1}
                className="text-base font-semibold outline-none"
              >
                Someone else saved this client
              </h2>
            </CardTitle>
            <p className="text-sm text-muted-foreground">
              Your changes were not saved and are still in the form. Compare them with the latest
              saved version, then save again to apply yours on top of it, or discard yours.
            </p>
          </CardHeader>
          <CardContent>
            <table className="w-full text-sm">
              <caption className="sr-only">
                Your unsaved input compared with the latest saved version
              </caption>
              <thead>
                <tr className="text-left text-muted-foreground">
                  <th scope="col" className="py-2 pr-3 font-medium">
                    Field
                  </th>
                  <th scope="col" className="py-2 pr-3 font-medium">
                    Your unsaved input
                  </th>
                  <th scope="col" className="py-2 font-medium">
                    Latest saved
                  </th>
                </tr>
              </thead>
              <tbody>
                {comparisonRows(draft, conflict, assignees, parents).map((row) => (
                  <tr key={row.label} className="border-t align-top">
                    <th scope="row" className="py-2 pr-3 font-medium">
                      {row.label}
                      {row.mine !== row.latest && row.mine !== 'Unchanged' && (
                        <Badge variant="warning" className="ml-2">
                          Differs
                        </Badge>
                      )}
                    </th>
                    <td className="py-2 pr-3 break-words whitespace-pre-wrap">{row.mine}</td>
                    <td className="py-2 break-words whitespace-pre-wrap">{row.latest}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </CardContent>
          <CardFooter className="mt-4 flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setDraft(draftFromClient(conflict));
                setOriginal(conflict);
                setConflict(null);
              }}
            >
              Discard my changes and use the latest
            </Button>
            <Button
              type="button"
              onClick={() => {
                setOriginal(conflict);
                setConflict(null);
                document.getElementById(fieldId('legalName'))?.focus();
              }}
            >
              Keep reviewing my changes
            </Button>
          </CardFooter>
        </Card>
      )}

      <form
        ref={formRef}
        noValidate
        onSubmit={(event) => void submit(event)}
        className="max-w-3xl space-y-5"
      >
        <Card>
          <CardContent>
            <FieldGroup>
              {mode === 'create' ? (
                <FormField path="type" label="Client type" {...fieldProps}>
                  {(props) => (
                    <NativeSelect
                      {...props}
                      className="w-full"
                      value={draft.type}
                      onChange={(event) => {
                        change({ type: event.target.value as ClientType });
                      }}
                    >
                      {(Object.keys(CLIENT_TYPE_OPTION_LABELS) as ClientType[]).map((type) => (
                        <NativeSelectOption key={type} value={type}>
                          {CLIENT_TYPE_OPTION_LABELS[type]}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  )}
                </FormField>
              ) : null}
              <FormField path="legalName" label="Legal name (required)" {...fieldProps}>
                {(props) => (
                  <Input
                    {...props}
                    autoComplete="off"
                    maxLength={CLIENT_LIMITS.nameMax}
                    value={draft.legalName}
                    onChange={(event) => {
                      change({ legalName: event.target.value });
                    }}
                  />
                )}
              </FormField>
              <FormField
                path="displayName"
                label="Display name"
                description="Optional. Defaults to the legal name."
                {...fieldProps}
              >
                {(props) => (
                  <Input
                    {...props}
                    autoComplete="off"
                    maxLength={CLIENT_LIMITS.nameMax}
                    value={draft.displayName}
                    onChange={(event) => {
                      change({ displayName: event.target.value });
                    }}
                  />
                )}
              </FormField>
              {draft.type === 'individual' && (
                <FormField
                  path="cnic"
                  label={mode === 'create' ? 'CNIC (required)' : 'CNIC'}
                  description={
                    mode === 'edit'
                      ? `Stored as ${original?.cnicMasked ?? '—'}. Leave blank to keep it.`
                      : '13 digits, for example 12345-1234567-1. Stored encrypted and shown masked.'
                  }
                  {...fieldProps}
                >
                  {(props) => (
                    <Input
                      {...props}
                      inputMode="numeric"
                      autoComplete="off"
                      maxLength={15}
                      value={draft.cnic}
                      onChange={(event) => {
                        change({ cnic: event.target.value });
                      }}
                    />
                  )}
                </FormField>
              )}
              <FormField
                path="ntn"
                label={draft.type !== 'individual' && mode === 'create' ? 'NTN (required)' : 'NTN'}
                description={
                  mode === 'edit'
                    ? `Stored as ${original?.ntnMasked ?? 'not recorded'}. Leave blank to keep it.`
                    : draft.type !== 'individual'
                      ? '7 digits with an optional check digit, for example 1234567-8.'
                      : 'Optional. 7 digits with an optional check digit, or a CNIC-based NTN.'
                }
                {...fieldProps}
              >
                {(props) => (
                  <Input
                    {...props}
                    autoComplete="off"
                    maxLength={15}
                    disabled={draft.removeNtn}
                    value={draft.ntn}
                    onChange={(event) => {
                      change({ ntn: event.target.value });
                    }}
                  />
                )}
              </FormField>
              {mode === 'edit' && draft.type === 'individual' && original?.ntnMasked !== null && (
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    className="size-4 accent-primary"
                    checked={draft.removeNtn}
                    onChange={(event) => {
                      change({ removeNtn: event.target.checked, ntn: '' });
                    }}
                  />
                  Remove the stored NTN
                </label>
              )}
              <FormField path="assignedManagerUserId" label="Assigned manager" {...fieldProps}>
                {(props) => (
                  <NativeSelect
                    {...props}
                    className="w-full"
                    value={draft.assignedManagerUserId}
                    onChange={(event) => {
                      change({ assignedManagerUserId: event.target.value });
                    }}
                  >
                    <NativeSelectOption value="">Unassigned</NativeSelectOption>
                    {original?.assignedManager !== null &&
                      original?.assignedManager !== undefined &&
                      !assignees.some((a) => a.id === original.assignedManager?.id) && (
                        <NativeSelectOption value={original.assignedManager.id}>
                          {original.assignedManager.displayName} (inactive)
                        </NativeSelectOption>
                      )}
                    {assignees.map((assignee) => (
                      <NativeSelectOption key={assignee.id} value={assignee.id}>
                        {assignee.displayName}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                )}
              </FormField>
              <ParentClientField
                draft={draft}
                original={original}
                parents={parents}
                errors={errors}
                onChange={(parentClientId) => {
                  change({ parentClientId });
                }}
              />
            </FieldGroup>
          </CardContent>
        </Card>

        <Card>
          <CardContent>
            <FieldSet>
              <FieldLegend>Sales tax registration</FieldLegend>
              <FieldDescription>
                A registered client gets a return case opened automatically on the 1st of each
                month, for the month before. The first case is for the month you tick the box.
              </FieldDescription>
              <label className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  className="mt-0.5 size-4 accent-primary"
                  checked={draft.registeredForGst}
                  onChange={(event) => {
                    change({ registeredForGst: event.target.checked });
                  }}
                />
                <span>
                  Registered for GST
                  <span className="block text-muted-foreground">
                    Sales Tax: opens a Sales Tax - STR Original case each month.
                  </span>
                </span>
              </label>
              <label className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  className="mt-0.5 size-4 accent-primary"
                  checked={draft.registeredForPst}
                  onChange={(event) => {
                    change({ registeredForPst: event.target.checked });
                  }}
                />
                <span>
                  Registered for PST
                  <span className="block text-muted-foreground">
                    Sales Tax on Services: opens a Sales Tax on Services - PSTR case each month.
                  </span>
                </span>
              </label>
            </FieldSet>
          </CardContent>
        </Card>

        {mode === 'edit' && draft.type === 'aop' && (
          <Card>
            <CardContent>
              {can('clients.read_all') ? (
                <AopMembersField
                  members={draft.members}
                  errors={errors}
                  onChange={(members) => {
                    change({ members });
                  }}
                />
              ) : (
                <InfoNotice>
                  Only staff who can see every client can change an AOP’s members, so that no member
                  is removed without being seen.
                </InfoNotice>
              )}
            </CardContent>
          </Card>
        )}

        <Card>
          <CardContent>
            <FieldSet>
              <FieldLegend>Contacts</FieldLegend>
              <FieldDescription>
                Each contact needs an email address or a phone number. Mark one as primary.
              </FieldDescription>
              {errors['contacts'] !== undefined && (
                <FieldError id={fieldId('contacts')}>{errors['contacts']}</FieldError>
              )}
              {draft.contacts.map((contact, index) => {
                const base = `contacts.${String(index)}`;
                return (
                  <FieldSet key={contact.key} className="rounded-lg border p-4">
                    <FieldLegend variant="label">Contact {index + 1}</FieldLegend>
                    <div className="grid gap-4 sm:grid-cols-2">
                      <FormField path={`${base}.name`} label="Name" {...fieldProps}>
                        {(props) => (
                          <Input
                            {...props}
                            maxLength={CLIENT_LIMITS.contactNameMax}
                            value={contact.name}
                            onChange={(event) => {
                              changeContact(index, { name: event.target.value });
                            }}
                          />
                        )}
                      </FormField>
                      <FormField path={`${base}.relationship`} label="Relationship" {...fieldProps}>
                        {(props) => (
                          <Input
                            {...props}
                            maxLength={CLIENT_LIMITS.relationshipMax}
                            placeholder="Self, accountant, director…"
                            value={contact.relationship}
                            onChange={(event) => {
                              changeContact(index, { relationship: event.target.value });
                            }}
                          />
                        )}
                      </FormField>
                      <FormField path={`${base}.email`} label="Email" {...fieldProps}>
                        {(props) => (
                          <Input
                            {...props}
                            type="email"
                            autoComplete="off"
                            maxLength={CLIENT_LIMITS.emailMax}
                            value={contact.email}
                            onChange={(event) => {
                              changeContact(index, { email: event.target.value });
                            }}
                          />
                        )}
                      </FormField>
                      <FormField path={`${base}.phone`} label="Phone" {...fieldProps}>
                        {(props) => (
                          <Input
                            {...props}
                            type="tel"
                            autoComplete="off"
                            maxLength={CLIENT_LIMITS.phoneMax}
                            value={contact.phone}
                            onChange={(event) => {
                              changeContact(index, { phone: event.target.value });
                            }}
                          />
                        )}
                      </FormField>
                    </div>
                    <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                      <label className="flex items-center gap-2 text-sm">
                        <input
                          type="checkbox"
                          className="size-4 accent-primary"
                          checked={contact.isPrimary}
                          onChange={(event) => {
                            changeContact(index, { isPrimary: event.target.checked });
                          }}
                        />
                        Primary contact
                      </label>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => {
                          change({
                            contacts: draft.contacts.filter((_, position) => position !== index),
                          });
                        }}
                      >
                        <Trash2 aria-hidden="true" />
                        Remove contact {index + 1}
                      </Button>
                    </div>
                  </FieldSet>
                );
              })}
              {draft.contacts.length < CLIENT_LIMITS.contactsMax && (
                <Button
                  type="button"
                  variant="outline"
                  className="self-start"
                  onClick={() => {
                    change({
                      contacts: [...draft.contacts, newContact(draft.contacts.length === 0)],
                    });
                  }}
                >
                  <Plus aria-hidden="true" />
                  Add contact
                </Button>
              )}
            </FieldSet>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>
              <h2 className="text-base font-semibold">Onboarding</h2>
            </CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <FormField
              path="onboardedOn"
              label="Onboarding date"
              description="The day the firm took this client on. It can be earlier than today, but not in the future."
              {...fieldProps}
            >
              {(props) => (
                <Input
                  {...props}
                  type="date"
                  max={calendarDateIn(FIRM_TIMEZONE, new Date())}
                  className="max-w-48"
                  value={draft.onboardedOn}
                  onChange={(event) => {
                    change({ onboardedOn: event.target.value });
                  }}
                />
              )}
            </FormField>
            <FormField
              path="onboardingRemarks"
              label="Onboarding remarks"
              description={`Optional, up to ${String(CLIENT_LIMITS.onboardingRemarksMax)} characters. For example, how the client came to the firm or what was agreed.`}
              {...fieldProps}
            >
              {(props) => (
                <Textarea
                  {...props}
                  rows={3}
                  maxLength={CLIENT_LIMITS.onboardingRemarksMax}
                  value={draft.onboardingRemarks}
                  onChange={(event) => {
                    change({ onboardingRemarks: event.target.value });
                  }}
                />
              )}
            </FormField>
          </CardContent>
        </Card>

        <Card>
          <CardContent>
            <FormField
              path="notes"
              label="Notes"
              description={`Up to ${String(CLIENT_LIMITS.notesMax)} characters. Notes are never copied into activity history.`}
              {...fieldProps}
            >
              {(props) => (
                <Textarea
                  {...props}
                  rows={4}
                  maxLength={CLIENT_LIMITS.notesMax}
                  value={draft.notes}
                  onChange={(event) => {
                    change({ notes: event.target.value });
                  }}
                />
              )}
            </FormField>
          </CardContent>
        </Card>

        {duplicates !== null && (
          <Card
            className={duplicates.blocking.length > 0 ? 'border-destructive' : 'border-warning'}
          >
            <CardHeader>
              <CardTitle>
                <h2
                  ref={duplicateHeading}
                  tabIndex={-1}
                  className="text-base font-semibold outline-none"
                >
                  {duplicates.blocking.length > 0
                    ? 'This client already exists'
                    : 'This client may already exist'}
                </h2>
              </CardTitle>
            </CardHeader>
            <CardContent>
              {duplicates.blocking.length > 0 ? (
                <>
                  <p className="text-sm">
                    Another client has the same CNIC or NTN. Exact identifier duplicates cannot be
                    created; open the existing client instead.
                  </p>
                  <DuplicateList matches={duplicates.blocking} />
                </>
              ) : (
                <>
                  <p className="text-sm">
                    These clients share an email address, phone number, or name. Check them before
                    creating a new record.
                  </p>
                  <DuplicateList matches={duplicates.warnings} />
                  <Field className="mt-4" data-invalid={overrideError === null ? undefined : true}>
                    <FieldLabel htmlFor="client-override-reason">
                      Reason for creating a separate client (required)
                    </FieldLabel>
                    <Textarea
                      id="client-override-reason"
                      rows={2}
                      maxLength={CLIENT_LIMITS.overrideReasonMax}
                      value={overrideReason}
                      {...(overrideError === null
                        ? { 'aria-describedby': 'client-override-reason-help' }
                        : {
                            'aria-invalid': true,
                            'aria-describedby':
                              'client-override-reason-help client-override-reason-error',
                          })}
                      onChange={(event) => {
                        setOverrideReason(event.target.value);
                      }}
                    />
                    <FieldDescription id="client-override-reason-help">
                      Recorded in the client&apos;s audit history. Only managers and administrators
                      can override a duplicate warning.
                    </FieldDescription>
                    {overrideError !== null && (
                      <FieldError id="client-override-reason-error">{overrideError}</FieldError>
                    )}
                  </Field>
                </>
              )}
            </CardContent>
            {duplicates.blocking.length === 0 && (
              <CardFooter className="mt-4">
                <Button
                  type="button"
                  variant="destructive"
                  disabled={saving}
                  aria-busy={saving}
                  onClick={() => void createAnyway()}
                >
                  {saving && <LoaderCircle aria-hidden="true" className="animate-spin" />}
                  Create anyway
                </Button>
              </CardFooter>
            )}
          </Card>
        )}

        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={saving || archived} aria-busy={saving}>
            {saving && <LoaderCircle aria-hidden="true" className="animate-spin" />}
            {saving
              ? 'Saving…'
              : mode === 'create'
                ? 'Check and create client'
                : conflict === null
                  ? 'Save changes'
                  : 'Save my changes over the latest'}
          </Button>
          <Link to={cancelTo} className={buttonVariants({ variant: 'outline' })}>
            Cancel
          </Link>
        </div>
      </form>
    </section>
  );
}
