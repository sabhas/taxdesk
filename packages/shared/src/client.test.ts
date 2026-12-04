import { describe, expect, it } from 'vitest';
import {
  GroupBillingTotalsQuerySchema,
  GroupBillingTotalsSchema,
  InvoiceListQuerySchema,
} from './billing.js';
import { CaseListQuerySchema, CaseQueueCountsQuerySchema } from './case.js';
import {
  AopMembersInputSchema,
  CLIENT_TYPES,
  ClientAopLinkSchema,
  ClientCloseRequestSchema,
  ClientCreateRequestSchema,
  ClientGroupRefSchema,
  ClientListQuerySchema,
  ClientReopenRequestSchema,
  ClientUpdateRequestSchema,
  formatClientCode,
  formatCnic,
  formatNtn,
  maskIdentifier,
  normalizeClientName,
  normalizeCnic,
  normalizeEmail,
  normalizeNtn,
  normalizePhone,
  aopSharesNeedWarning,
  formatSharePercent,
  parseSharePercent,
} from './client.js';
import { ROLE_DEFINITIONS, roleHasPermission } from './identity.js';

const MANAGER_ID = '0198a000-0000-7000-8000-0000000000aa';

function issues(result: { success: boolean; error?: { issues: { path: unknown[] }[] } }) {
  return (result.error?.issues ?? []).map((issue) => issue.path.map(String).join('.'));
}

describe('client codes', () => {
  it('formats stable, zero-padded codes', () => {
    expect(formatClientCode(1)).toBe('CL-00001');
    expect(formatClientCode(123456)).toBe('CL-123456');
  });

  it('rejects non-positive sequences', () => {
    expect(() => formatClientCode(0)).toThrow();
    expect(() => formatClientCode(1.5)).toThrow();
  });
});

describe('national identifiers', () => {
  it('normalizes CNIC with or without separators', () => {
    expect(normalizeCnic('35202-1234567-1')).toBe('3520212345671');
    expect(normalizeCnic(' 3520212345671 ')).toBe('3520212345671');
    expect(normalizeCnic('35202-123456-1')).toBeNull();
    expect(normalizeCnic('abc')).toBeNull();
  });

  it('normalizes 7-digit, check-digit, and CNIC-based NTNs', () => {
    expect(normalizeNtn('1234567')).toBe('1234567');
    expect(normalizeNtn('1234567-8')).toBe('12345678');
    expect(normalizeNtn('35202-1234567-1')).toBe('3520212345671');
    expect(normalizeNtn('12345')).toBeNull();
  });

  it('formats and masks identifiers, keeping only four digits', () => {
    expect(formatCnic('3520212345671')).toBe('35202-1234567-1');
    expect(formatNtn('12345678')).toBe('1234567-8');
    expect(maskIdentifier('35202-1234567-1')).toBe('•••••-••••567-1');
    expect(maskIdentifier('1234567-8')).toBe('••••567-8');
    const masked = maskIdentifier('35202-1234567-1');
    expect(masked.replace(/\D/gu, '')).toHaveLength(4);
  });
});

describe('search normalization', () => {
  it('normalizes names for search and duplicate detection', () => {
    expect(normalizeClientName('ABC Traders (Pvt.) Ltd.')).toBe('abc traders');
    expect(normalizeClientName('  abc   TRADERS ')).toBe('abc traders');
    expect(normalizeClientName('Mr. Ahmed Ali')).toBe('ahmed ali');
    expect(normalizeClientName('Café & Co')).toBe('cafe');
    // A name made only of noise words still normalizes to something.
    expect(normalizeClientName('The Company')).toBe('the company');
  });

  it('normalizes national and international phone numbers to the same digits', () => {
    expect(normalizePhone('0300 1234567')).toBe('923001234567');
    expect(normalizePhone('+92 300-1234567')).toBe('923001234567');
    expect(normalizePhone('0092 300 1234567')).toBe('923001234567');
  });

  it('normalizes email case and whitespace', () => {
    expect(normalizeEmail('  Person@Example.TEST ')).toBe('person@example.test');
  });
});

describe('client create validation by type', () => {
  const contact = { name: 'Primary', email: 'primary@example.test', isPrimary: true };

  it('accepts an individual with a CNIC', () => {
    const parsed = ClientCreateRequestSchema.safeParse({
      type: 'individual',
      legalName: 'Test Individual',
      cnic: '35202-1234567-1',
      contacts: [contact],
      assignedManagerUserId: MANAGER_ID,
    });
    expect(parsed.success).toBe(true);
  });

  it('requires a CNIC for an individual', () => {
    const parsed = ClientCreateRequestSchema.safeParse({
      type: 'individual',
      legalName: 'Test Individual',
      contacts: [],
      assignedManagerUserId: null,
    });
    expect(parsed.success).toBe(false);
    expect(issues(parsed)).toContain('cnic');
  });

  it.each(['aop', 'company'] as const)(
    'requires an NTN for a %s and rejects a CNIC on it',
    (type) => {
      const missing = ClientCreateRequestSchema.safeParse({
        type,
        legalName: 'Test Business',
        contacts: [],
        assignedManagerUserId: null,
      });
      expect(issues(missing)).toContain('ntn');

      const withCnic = ClientCreateRequestSchema.safeParse({
        type,
        legalName: 'Test Business',
        ntn: '1234567-8',
        cnic: '35202-1234567-1',
        contacts: [],
        assignedManagerUserId: null,
      });
      expect(withCnic.success).toBe(false);

      const valid = ClientCreateRequestSchema.safeParse({
        type,
        legalName: 'Test Business',
        ntn: '1234567-8',
        contacts: [],
        assignedManagerUserId: null,
      });
      expect(valid.success).toBe(true);
    },
  );

  it('offers exactly the individual, AOP, and company types (TD-208)', () => {
    expect(CLIENT_TYPES).toEqual(['individual', 'aop', 'company']);
    const legacy = ClientCreateRequestSchema.safeParse({
      type: 'business',
      legalName: 'Test Business',
      ntn: '1234567-8',
      contacts: [],
      assignedManagerUserId: null,
    });
    expect(legacy.success).toBe(false);
    expect(ClientListQuerySchema.safeParse({ type: 'business' }).success).toBe(false);
    expect(ClientListQuerySchema.safeParse({ type: 'aop' }).success).toBe(true);
  });

  it('validates contacts: a channel each and at most one primary', () => {
    const noChannel = ClientCreateRequestSchema.safeParse({
      type: 'company',
      legalName: 'Test Business',
      ntn: '1234567',
      contacts: [{ name: 'Nobody', isPrimary: false }],
      assignedManagerUserId: null,
    });
    expect(issues(noChannel)).toContain('contacts.0.email');

    const twoPrimary = ClientCreateRequestSchema.safeParse({
      type: 'company',
      legalName: 'Test Business',
      ntn: '1234567',
      contacts: [contact, { ...contact, name: 'Second' }],
      assignedManagerUserId: null,
    });
    expect(issues(twoPrimary)).toContain('contacts');

    const badPhone = ClientCreateRequestSchema.safeParse({
      type: 'company',
      legalName: 'Test Business',
      ntn: '1234567',
      contacts: [{ name: 'Phone', phone: '12', isPrimary: false }],
      assignedManagerUserId: null,
    });
    expect(issues(badPhone)).toContain('contacts.0.phone');
  });

  it('requires a meaningful duplicate override reason when one is sent', () => {
    const parsed = ClientCreateRequestSchema.safeParse({
      type: 'company',
      legalName: 'Test Business',
      ntn: '1234567',
      contacts: [],
      assignedManagerUserId: null,
      duplicateOverrideReason: 'short',
    });
    expect(issues(parsed)).toContain('duplicateOverrideReason');
  });
});

describe('client update validation', () => {
  it('treats identifiers as write-only and optional', () => {
    const parsed = ClientUpdateRequestSchema.safeParse({
      type: 'individual',
      legalName: 'Test Individual',
      contacts: [],
      notes: '',
      assignedManagerUserId: null,
    });
    expect(parsed.success).toBe(true);
  });

  it('lets an individual clear their NTN but not a company', () => {
    expect(
      ClientUpdateRequestSchema.safeParse({
        type: 'individual',
        legalName: 'Test Individual',
        ntn: null,
        contacts: [],
        notes: '',
        assignedManagerUserId: null,
      }).success,
    ).toBe(true);
    expect(
      ClientUpdateRequestSchema.safeParse({
        type: 'company',
        legalName: 'Test Business',
        ntn: null,
        contacts: [],
        notes: '',
        assignedManagerUserId: null,
      }).success,
    ).toBe(false);
  });
});

describe('client list query', () => {
  it('hides archived clients by default and bounds the page size', () => {
    const parsed = ClientListQuerySchema.parse({});
    expect(parsed.state).toBe('active');
    expect(parsed.limit).toBe(25);
    expect(ClientListQuerySchema.safeParse({ limit: '500' }).success).toBe(false);
  });

  it('drops an empty search term', () => {
    expect(ClientListQuerySchema.parse({ q: '   ' }).q).toBeUndefined();
  });
});

describe('client permissions', () => {
  it('gives consultants assigned-only client visibility', () => {
    expect(roleHasPermission('consultant', 'clients.read')).toBe(true);
    expect(roleHasPermission('consultant', 'clients.read_all')).toBe(false);
    for (const role of ['administrator', 'manager', 'billing', 'read_only'] as const) {
      expect(roleHasPermission(role, 'clients.read_all')).toBe(true);
    }
  });

  it('limits client management to administrators and managers', () => {
    const managers = Object.values(ROLE_DEFINITIONS)
      .filter((definition) => definition.permissions.includes('clients.manage'))
      .map((definition) => definition.key)
      .sort();
    expect(managers).toEqual(['administrator', 'manager']);
  });
});

describe('client groups (TD-207)', () => {
  const PARENT_ID = '0198a000-0000-7000-8000-0000000000b1';
  const base = {
    type: 'individual',
    legalName: 'Group Member',
    cnic: '35202-1234567-1',
    contacts: [],
    assignedManagerUserId: null,
  };

  it('accepts an optional, nullable parent client on create and update', () => {
    expect(ClientCreateRequestSchema.safeParse(base).success).toBe(true);
    expect(
      ClientCreateRequestSchema.safeParse({ ...base, parentClientId: PARENT_ID }).success,
    ).toBe(true);
    expect(ClientCreateRequestSchema.safeParse({ ...base, parentClientId: null }).success).toBe(
      true,
    );
    const update = { ...base, notes: '' };
    const omitted = ClientUpdateRequestSchema.parse(update);
    expect(omitted).not.toHaveProperty('parentClientId');
    expect(ClientUpdateRequestSchema.parse({ ...update, parentClientId: null })).toMatchObject({
      parentClientId: null,
    });
  });

  it('rejects a parent that is not a UUIDv7', () => {
    const result = ClientCreateRequestSchema.safeParse({ ...base, parentClientId: 'CL-00001' });
    expect(result.success).toBe(false);
    expect(issues(result)).toContain('parentClientId');
  });

  it('parses the group and grouping list filters', () => {
    expect(ClientListQuerySchema.parse({ group: PARENT_ID })).toMatchObject({ group: PARENT_ID });
    expect(ClientListQuerySchema.parse({ grouping: 'heads' }).grouping).toBe('heads');
    expect(ClientListQuerySchema.parse({ grouping: 'eligible_parents' }).grouping).toBe(
      'eligible_parents',
    );
    expect(ClientListQuerySchema.safeParse({ grouping: 'members' }).success).toBe(false);
    expect(ClientListQuerySchema.safeParse({ group: 'not-a-uuid' }).success).toBe(false);
  });

  it('describes groups with visible references only', () => {
    const ref = { id: PARENT_ID, clientCode: 'CL-00001', displayName: 'Head', state: 'active' };
    expect(ClientGroupRefSchema.safeParse(ref).success).toBe(true);
    expect(ClientGroupRefSchema.safeParse({ ...ref, cnicMasked: '•••••-••••567-1' }).success).toBe(
      false,
    );
  });

  it('filters cases and invoices by group and totals a group in minor units', () => {
    expect(CaseListQuerySchema.parse({ group: PARENT_ID }).group).toBe(PARENT_ID);
    expect(CaseQueueCountsQuerySchema.parse({ group: PARENT_ID }).group).toBe(PARENT_ID);
    expect(InvoiceListQuerySchema.parse({ group: PARENT_ID }).group).toBe(PARENT_ID);
    expect(GroupBillingTotalsQuerySchema.safeParse({}).success).toBe(false);
    const totals = {
      groupClientId: PARENT_ID,
      currency: 'PKR',
      invoiceCount: 2,
      invoicedMinor: 1_500_000,
      paidMinor: 200_000,
      outstandingMinor: 1_300_000,
    };
    expect(GroupBillingTotalsSchema.safeParse(totals).success).toBe(true);
    expect(GroupBillingTotalsSchema.safeParse({ ...totals, paidMinor: 10.5 }).success).toBe(false);
  });
});

describe('AOP members (TD-208)', () => {
  const MEMBER_A = '0198a000-0000-7000-8000-0000000000b1';
  const MEMBER_B = '0198a000-0000-7000-8000-0000000000b2';
  const update = (members: unknown) => ({
    type: 'aop',
    legalName: 'Test Partners',
    contacts: [],
    notes: '',
    assignedManagerUserId: null,
    members,
  });

  it('accepts a member list only on an AOP update, and omitting it keeps the stored list', () => {
    expect(
      ClientUpdateRequestSchema.safeParse(
        update([
          { clientId: MEMBER_A, shareBasisPoints: 5000 },
          { clientId: MEMBER_B, shareBasisPoints: null },
        ]),
      ).success,
    ).toBe(true);
    expect(ClientUpdateRequestSchema.safeParse(update(undefined)).success).toBe(true);
    expect(ClientUpdateRequestSchema.safeParse({ ...update([]), type: 'company' }).success).toBe(
      false,
    );
    expect(ClientUpdateRequestSchema.safeParse({ ...update([]), type: 'individual' }).success).toBe(
      false,
    );
    // Members are set from the AOP's edit form, never on create.
    expect(
      ClientCreateRequestSchema.safeParse({
        type: 'aop',
        legalName: 'Test Partners',
        ntn: '1234567',
        contacts: [],
        assignedManagerUserId: null,
        members: [],
      }).success,
    ).toBe(false);
  });

  it('rejects a duplicate member, more than 50 members, and shares outside 0.01–100%', () => {
    expect(
      AopMembersInputSchema.safeParse([
        { clientId: MEMBER_A, shareBasisPoints: null },
        { clientId: MEMBER_A, shareBasisPoints: 100 },
      ]).success,
    ).toBe(false);
    const fiftyOne = Array.from({ length: 51 }, (_, index) => ({
      clientId: `0198a000-0000-7000-8000-${String(index).padStart(12, '0')}`,
      shareBasisPoints: null,
    }));
    expect(AopMembersInputSchema.safeParse(fiftyOne).success).toBe(false);
    expect(AopMembersInputSchema.safeParse(fiftyOne.slice(0, 50)).success).toBe(true);
    for (const share of [0, 10_001, 12.5, -1]) {
      expect(
        AopMembersInputSchema.safeParse([{ clientId: MEMBER_A, shareBasisPoints: share }]).success,
      ).toBe(false);
    }
    expect(
      AopMembersInputSchema.safeParse([{ clientId: MEMBER_A, shareBasisPoints: 10_000 }]).success,
    ).toBe(true);
  });

  it('parses and formats percentages as basis points', () => {
    expect(parseSharePercent('33.33')).toBe(3333);
    expect(parseSharePercent('50')).toBe(5000);
    expect(parseSharePercent('12.5%')).toBe(1250);
    expect(parseSharePercent(' 0.01 ')).toBe(1);
    expect(parseSharePercent('12.345')).toBeNull();
    expect(parseSharePercent('abc')).toBeNull();
    expect(parseSharePercent('')).toBeNull();
    expect(formatSharePercent(3333)).toBe('33.33%');
    expect(formatSharePercent(5000)).toBe('50%');
    expect(formatSharePercent(1250)).toBe('12.5%');
    expect(formatSharePercent(1)).toBe('0.01%');
    expect(formatSharePercent(10_000)).toBe('100%');
  });

  it('warns only when entered shares do not total 100%', () => {
    expect(aopSharesNeedWarning([]).warn).toBe(false);
    expect(aopSharesNeedWarning([null, undefined]).warn).toBe(false);
    expect(aopSharesNeedWarning([5000, 5000]).warn).toBe(false);
    expect(aopSharesNeedWarning([3333, 3333, 3333])).toEqual({
      warn: true,
      totalBasisPoints: 9999,
    });
    expect(aopSharesNeedWarning([6000, null]).warn).toBe(true);
  });

  it('describes a membership link with its share', () => {
    expect(
      ClientAopLinkSchema.safeParse({
        id: MEMBER_A,
        clientCode: 'CL-00002',
        displayName: 'Test Member',
        state: 'archived',
        shareBasisPoints: null,
      }).success,
    ).toBe(true);
  });
});

describe('onboarding and closing contracts (TD-209)', () => {
  const individual = {
    type: 'individual',
    legalName: 'Test Person',
    cnic: '35202-1234567-1',
    contacts: [],
    assignedManagerUserId: null,
  };

  it('accepts an optional onboarding date and remarks on create and update', () => {
    expect(ClientCreateRequestSchema.safeParse(individual).success).toBe(true);
    expect(
      ClientCreateRequestSchema.safeParse({
        ...individual,
        onboardedOn: '2025-02-28',
        onboardingRemarks: 'Referred by a partner.',
      }).success,
    ).toBe(true);
    const update = { type: 'individual', legalName: 'Test Person', contacts: [], notes: '' };
    expect(
      ClientUpdateRequestSchema.safeParse({
        ...update,
        assignedManagerUserId: null,
        onboardedOn: '2025-02-28',
      }).success,
    ).toBe(true);
  });

  it('rejects an onboarding date that is not a real calendar date, and over-long remarks', () => {
    for (const onboardedOn of ['2025-02-30', '28/02/2025', '2025-2-8', 'today', '']) {
      expect(
        ClientCreateRequestSchema.safeParse({ ...individual, onboardedOn }).success,
        onboardedOn,
      ).toBe(false);
    }
    expect(
      ClientCreateRequestSchema.safeParse({
        ...individual,
        onboardingRemarks: 'x'.repeat(1001),
      }).success,
    ).toBe(false);
  });

  it('requires a closing date and trimmed remarks of 5 to 500 characters', () => {
    const closedOn = '2025-12-31';
    expect(
      ClientCloseRequestSchema.safeParse({ closedOn, closingRemarks: ' Left. ' }).success,
    ).toBe(true);
    expect(ClientCloseRequestSchema.parse({ closedOn, closingRemarks: '  Moved away  ' })).toEqual({
      closedOn,
      closingRemarks: 'Moved away',
    });
    for (const closingRemarks of ['', '    ', 'Left', 'x'.repeat(501)]) {
      expect(ClientCloseRequestSchema.safeParse({ closedOn, closingRemarks }).success).toBe(false);
    }
    expect(ClientCloseRequestSchema.safeParse({ closingRemarks: 'Moved away' }).success).toBe(
      false,
    );
    expect(
      ClientCloseRequestSchema.safeParse({ closedOn: '2025-13-01', closingRemarks: 'Moved away' })
        .success,
    ).toBe(false);
    expect(
      ClientCloseRequestSchema.safeParse({ closedOn, closingRemarks: 'Moved away', extra: 1 })
        .success,
    ).toBe(false);
  });

  it('requires a reopening remark', () => {
    expect(ClientReopenRequestSchema.safeParse({ remarks: 'Came back.' }).success).toBe(true);
    expect(ClientReopenRequestSchema.safeParse({}).success).toBe(false);
    expect(ClientReopenRequestSchema.safeParse({ remarks: 'no' }).success).toBe(false);
  });
});
