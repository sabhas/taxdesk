import type {
  ClientActivityAction,
  ClientContact,
  ClientField,
  ClientType,
  DuplicateMatchReason,
} from '@taxdesk/shared';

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
  assignedManager: 'Assigned manager',
  registeredForGst: 'Registered for GST',
  registeredForPst: 'Registered for PST',
};

export const ACTIVITY_LABELS: Readonly<Record<ClientActivityAction, string>> = {
  'client.created': 'Created the client',
  'client.updated': 'Updated the client',
  'client.archived': 'Archived the client',
  'client.restored': 'Restored the client',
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

export function formatDateTime(value: string): string {
  return new Date(value).toLocaleString();
}

export function contactSummary(contact: ClientContact): string {
  return [contact.name, contact.email, contact.phone].filter((part) => part !== null).join(' · ');
}
