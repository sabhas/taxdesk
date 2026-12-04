import type {
  ClientActivityAction,
  ClientContact,
  ClientField,
  ClientType,
  DuplicateMatchReason,
} from '@taxdesk/shared';

/** The firm's timezone; onboarding and closing dates are days in it (TD-209). */
export const FIRM_TIMEZONE = 'Asia/Karachi';

/** Short client type labels for lists, badges, and detail pages (ADR 0014). */
export const CLIENT_TYPE_LABELS: Readonly<Record<ClientType, string>> = {
  individual: 'Individual',
  aop: 'AOP',
  company: 'Company',
};

/** Client type labels in type selectors, where "AOP" is spelled out. */
export const CLIENT_TYPE_OPTION_LABELS: Readonly<Record<ClientType, string>> = {
  individual: 'Individual',
  aop: 'AOP (Association of Persons)',
  company: 'Company',
};

export const CLIENT_FIELD_LABELS: Readonly<Record<ClientField, string>> = {
  legalName: 'Legal name',
  displayName: 'Display name',
  cnic: 'CNIC',
  ntn: 'NTN',
  contacts: 'Contacts',
  notes: 'Notes',
  onboardedOn: 'Onboarding date',
  onboardingRemarks: 'Onboarding remarks',
  assignedManager: 'Assigned manager',
  registeredForGst: 'Registered for GST',
  registeredForPst: 'Registered for PST',
};

export const ACTIVITY_LABELS: Readonly<Record<ClientActivityAction, string>> = {
  'client.created': 'Created the client',
  'client.updated': 'Updated the client',
  'client.archived': 'Closed the client',
  'client.restored': 'Reopened the client',
  'client.duplicate_override': 'Overrode a duplicate warning',
  'client.group_changed': 'Changed the parent client',
  'client.aop_members_changed': 'Changed the AOP members',
};

export const DUPLICATE_REASON_LABELS: Readonly<Record<DuplicateMatchReason, string>> = {
  cnic: 'same CNIC',
  ntn: 'same NTN',
  email: 'same email',
  phone: 'same phone',
  name: 'same name',
};

/** A calendar date (`YYYY-MM-DD`) for display, in the user's locale, without any zone shift. */
export function formatDate(value: string): string {
  const [year, month, day] = value.split('-').map(Number);
  return new Date(Date.UTC(year ?? 1970, (month ?? 1) - 1, day ?? 1)).toLocaleDateString(
    undefined,
    { timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric' },
  );
}

export function formatDateTime(value: string): string {
  return new Date(value).toLocaleString();
}

export function contactSummary(contact: ClientContact): string {
  return [contact.name, contact.email, contact.phone].filter((part) => part !== null).join(' · ');
}
