import { z } from 'zod';

/**
 * Built-in roles. The role catalog is fixed for this epic: there is no custom
 * role editor and no request-supplied authorization scope. Every authorization
 * decision derives from the authenticated user's assigned roles.
 */
export const ROLE_KEYS = [
  'administrator',
  'manager',
  'consultant',
  'billing',
  'read_only',
] as const;

export const RoleKeySchema = z.enum(ROLE_KEYS);

export type RoleKey = z.infer<typeof RoleKeySchema>;

export interface RoleDefinition {
  readonly key: RoleKey;
  readonly name: string;
  readonly description: string;
  readonly permissions: readonly PermissionKey[];
}

/**
 * Permission keys group by capability area so later epics add routes with an
 * explicit, reviewable declaration. A permission may only be checked on the
 * server; the browser uses the same list to hide affordances.
 *
 * `clients.read` opens the client area; `clients.read_all` widens it to every
 * client. Without it (consultants) only clients assigned to the user are
 * visible.
 *
 * `services.manage` configures the service catalog and the workflow/checklist
 * templates that cases follow.
 *
 * `billing.payments.reverse` (administrator and manager) reverses a recorded
 * payment; it is separate from `billing.manage`, which records payments.
 *
 * `bookkeeping.read` (administrator, manager, billing) opens the firm's books;
 * `bookkeeping.manage` (administrator, billing) drafts and posts entries and
 * manages categories; `bookkeeping.reverse` (administrator, manager) corrects a
 * posted entry. They are separate from `billing.*` because the books show firm
 * costs billing staff may not otherwise see (ADR 0015).
 *
 * `storage.manage` (administrator only) connects, checks, and disconnects the
 * document storage provider and runs provider reconciliation.
 *
 * `imports.manage` (administrator only) downloads import templates, runs
 * dry runs, decides possible duplicates, and commits data imports.
 */
export const PERMISSION_KEYS = [
  'firm.settings.read',
  'firm.settings.manage',
  'users.read',
  'users.manage',
  'audit.read',
  'clients.read',
  'clients.read_all',
  'clients.manage',
  'services.manage',
  'cases.read_all',
  'cases.read_assigned',
  'cases.manage',
  'cases.work_assigned',
  'cases.assign',
  'documents.read',
  'documents.manage',
  'storage.manage',
  'billing.read',
  'billing.manage',
  'billing.payments.reverse',
  'bookkeeping.read',
  'bookkeeping.manage',
  'bookkeeping.reverse',
  'reports.read',
  'dashboard.read',
  'imports.manage',
] as const;

export const PermissionKeySchema = z.enum(PERMISSION_KEYS);

export type PermissionKey = z.infer<typeof PermissionKeySchema>;

const ALL_PERMISSIONS: readonly PermissionKey[] = PERMISSION_KEYS;

/**
 * The canonical role/permission matrix. The database seed, API guards, and web
 * navigation all consume these definitions; a migration test and shared unit
 * tests keep the SQL seed and this matrix in sync.
 */
export const ROLE_DEFINITIONS: Readonly<Record<RoleKey, RoleDefinition>> = {
  administrator: {
    key: 'administrator',
    name: 'Administrator',
    description: 'User, integration, setting, audit, and full-record control.',
    permissions: ALL_PERMISSIONS,
  },
  manager: {
    key: 'manager',
    name: 'Manager',
    description: 'All case and client visibility, assignments, review, and reports.',
    permissions: [
      'firm.settings.read',
      'clients.read',
      'clients.read_all',
      'clients.manage',
      'services.manage',
      'cases.read_all',
      'cases.manage',
      'cases.assign',
      'documents.read',
      'documents.manage',
      'billing.read',
      'billing.payments.reverse',
      'bookkeeping.read',
      'bookkeeping.reverse',
      'reports.read',
      'dashboard.read',
    ],
  },
  consultant: {
    key: 'consultant',
    name: 'Consultant',
    description: 'Assigned case and client work, checklists, and documents.',
    permissions: [
      'firm.settings.read',
      'clients.read',
      'cases.read_assigned',
      'cases.work_assigned',
      'documents.read',
      'documents.manage',
      'dashboard.read',
    ],
  },
  billing: {
    key: 'billing',
    name: 'Billing',
    description: 'Invoices, payments, receipts, and billing reports.',
    permissions: [
      'firm.settings.read',
      'clients.read',
      'clients.read_all',
      'cases.read_all',
      'billing.read',
      'billing.manage',
      'bookkeeping.read',
      'bookkeeping.manage',
      'reports.read',
      'dashboard.read',
    ],
  },
  read_only: {
    key: 'read_only',
    name: 'Read-only',
    description: 'Explicitly permitted records without mutation.',
    permissions: [
      'firm.settings.read',
      'clients.read',
      'clients.read_all',
      'cases.read_all',
      'documents.read',
      'billing.read',
      'reports.read',
      'dashboard.read',
    ],
  },
};

export const BUILT_IN_ROLES: readonly RoleDefinition[] = ROLE_KEYS.map(
  (key) => ROLE_DEFINITIONS[key],
);

export function roleHasPermission(role: RoleKey, permission: PermissionKey): boolean {
  return ROLE_DEFINITIONS[role].permissions.includes(permission);
}

/**
 * Resolves the effective permission set for a user's roles. Unknown or
 * duplicate roles are ignored; the result is stable-sorted so responses and
 * tests are deterministic.
 */
export function permissionsForRoles(roles: readonly RoleKey[]): PermissionKey[] {
  const effective = new Set<PermissionKey>();
  for (const role of roles) {
    for (const permission of ROLE_DEFINITIONS[role].permissions) {
      effective.add(permission);
    }
  }
  return [...effective].sort();
}

export function isRoleKey(value: string): value is RoleKey {
  return (ROLE_KEYS as readonly string[]).includes(value);
}

export function isPermissionKey(value: string): value is PermissionKey {
  return (PERMISSION_KEYS as readonly string[]).includes(value);
}
