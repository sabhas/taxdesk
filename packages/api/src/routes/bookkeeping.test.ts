/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return -- route tests navigate untyped JSON response bodies */
import { describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import { ROLE_KEYS, roleHasPermission, type RoleKey } from '@taxdesk/shared';
import { createApp } from '../app.js';
import type { AppEnv } from '../types.js';
import {
  connectStorage,
  createTestHarness,
  seedFirm,
  seedUser,
  sessionCookieFor,
  type TestHarness,
} from '../testing/harness.js';
import type { UserRecord } from '../domain/auth/types.js';

const PASSWORD = 'correct horse battery staple';
const EXPENSE_RENT = '019ab3f1-0000-7000-8000-000000020001';
const EXPENSE_UTILITIES = '019ab3f1-0000-7000-8000-000000020003';
const INCOME_CONSULTATION = '019ab3f1-0000-7000-8000-000000020101';
let counter = 0;

interface Called {
  status: number;
  etag: string | null;
  headers: Headers;
  text: string;
  data: Record<string, any>;
}

interface CallOptions {
  as: RoleKey;
  method?: string;
  body?: unknown;
  raw?: Uint8Array;
  ifMatch?: number;
  key?: string;
}

interface World {
  harness: TestHarness;
  app: Hono<AppEnv>;
  users: Record<RoleKey, UserRecord>;
  call: (path: string, options: CallOptions) => Promise<Called>;
}

async function world(options: { connected?: boolean } = {}): Promise<World> {
  // 09:00 on 2026-06-01 in Asia/Karachi.
  const harness = createTestHarness({ now: new Date('2026-06-01T04:00:00.000Z') });
  await seedFirm(harness);
  const app = createApp({
    dependencyFactory: () => Promise.resolve(harness.dependencies),
    clock: harness.now,
  });
  const cookies = {} as Record<RoleKey, string>;
  const users = {} as Record<RoleKey, UserRecord>;
  for (const role of ROLE_KEYS) {
    const { user } = await seedUser(harness, {
      username: `books-${role.replace('_', '-')}`,
      displayName: `Staff ${role}`,
      password: PASSWORD,
      role,
      mfaEnrolled: true,
    });
    cookies[role] = (await sessionCookieFor(harness, user)).cookie;
    users[role] = user;
  }
  if (options.connected !== false) {
    await connectStorage(harness, users.administrator);
  }
  const call = async (path: string, options: CallOptions): Promise<Called> => {
    harness.advance(1_000);
    const headers: Record<string, string> = {
      'X-Request-Id': `books-${String(++counter)}`,
      Cookie: cookies[options.as],
    };
    let body: BodyInit | undefined;
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    } else if (options.raw !== undefined) {
      headers['Content-Type'] = 'application/octet-stream';
      body = options.raw.slice().buffer;
    }
    if (options.ifMatch !== undefined) {
      headers['If-Match'] = `"${String(options.ifMatch)}"`;
    }
    if (options.key !== undefined) {
      headers['Idempotency-Key'] = options.key;
    }
    const response = await app.request(
      path,
      { method: options.method ?? 'GET', headers, ...(body === undefined ? {} : { body }) },
      { ENVIRONMENT: 'development', RELEASE_VERSION: 'test' },
    );
    const text = await response.text();
    let data: Record<string, any> = {};
    if ((response.headers.get('Content-Type') ?? '').includes('json') && text.length > 0) {
      data = JSON.parse(text) as Record<string, any>;
    }
    return {
      status: response.status,
      etag: response.headers.get('ETag'),
      headers: response.headers,
      text,
      data,
    };
  };
  return { harness, app, users, call };
}

const key = (): string => `idem-key-${String(++counter).padStart(12, '0')}`;

function expenseBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'expense',
    entryDate: '2026-05-20',
    categoryId: EXPENSE_RENT,
    counterparty: 'Synthetic Landlord',
    method: 'bank_transfer',
    amountMinor: 5_000_000,
    description: 'May rent',
    ...overrides,
  };
}

/** The body of a draft edit: everything but the immutable kind. */
function editBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const body = expenseBody(overrides);
  delete body['kind'];
  return body;
}

async function draft(
  w: World,
  overrides: Record<string, unknown> = {},
): Promise<Record<string, any>> {
  const result = await w.call('/api/v1/bookkeeping/entries', {
    as: 'billing',
    method: 'POST',
    body: expenseBody(overrides),
  });
  expect(result.status, result.text).toBe(201);
  return result.data;
}

async function post(
  w: World,
  entry: Record<string, any>,
  as: RoleKey = 'billing',
): Promise<Called> {
  return await w.call(`/api/v1/bookkeeping/entries/${entry['id'] as string}/post`, {
    as,
    method: 'POST',
    ifMatch: entry['version'],
    key: key(),
  });
}

async function posted(
  w: World,
  overrides: Record<string, unknown> = {},
): Promise<Record<string, any>> {
  const result = await post(w, await draft(w, overrides));
  expect(result.status, result.text).toBe(200);
  return result.data;
}

function reverse(
  w: World,
  entry: Record<string, any>,
  as: RoleKey = 'manager',
  idempotencyKey = key(),
) {
  return w.call(`/api/v1/bookkeeping/entries/${entry['id'] as string}/reverse`, {
    as,
    method: 'POST',
    key: idempotencyKey,
    body: { reason: 'Entered against the wrong month.' },
  });
}

describe('permissions (TD-901)', () => {
  it.each(ROLE_KEYS)('applies the bookkeeping permission matrix to the %s role', async (role) => {
    const w = await world();
    const entry = await draft(w);
    const read = await w.call('/api/v1/bookkeeping/entries', { as: role });
    expect(read.status).toBe(roleHasPermission(role, 'bookkeeping.read') ? 200 : 403);

    const create = await w.call('/api/v1/bookkeeping/entries', {
      as: role,
      method: 'POST',
      body: expenseBody(),
    });
    expect(create.status).toBe(roleHasPermission(role, 'bookkeeping.manage') ? 201 : 403);

    const posted = await w.call(`/api/v1/bookkeeping/entries/${entry['id'] as string}/post`, {
      as: role,
      method: 'POST',
      ifMatch: 1,
      key: key(),
    });
    expect(posted.status === 200 ? 'allowed' : String(posted.status)).toBe(
      roleHasPermission(role, 'bookkeeping.manage') ? 'allowed' : '403',
    );

    const target = posted.status === 200 ? posted.data : (await post(w, entry)).data;
    const reversed = await reverse(w, target, role);
    expect(reversed.status).toBe(roleHasPermission(role, 'bookkeeping.reverse') ? 201 : 403);
  });

  it('lets only an administrator change the fiscal year and the period lock', async () => {
    const w = await world();
    const settings = await w.call('/api/v1/bookkeeping/settings', { as: 'manager' });
    expect(settings.status).toBe(200);
    expect(settings.data['fiscalYearStartMonth']).toBe(7);
    for (const as of ['manager', 'billing'] as const) {
      const denied = await w.call('/api/v1/bookkeeping/settings', {
        as,
        method: 'PATCH',
        ifMatch: 1,
        body: { fiscalYearStartMonth: 1, lockedThrough: null },
      });
      expect(denied.status).toBe(403);
    }
  });
});

describe('categories (TD-902)', () => {
  it('seeds the default lists and filters by kind and state', async () => {
    const w = await world();
    const expense = await w.call('/api/v1/bookkeeping/categories?kind=expense', { as: 'manager' });
    const names = expense.data['categories'].map((c: any) => c.name);
    expect(names).toEqual(
      expect.arrayContaining(['Rent', 'Salaries', 'Utilities', 'Bank charges']),
    );
    const income = await w.call('/api/v1/bookkeeping/categories?kind=income', { as: 'manager' });
    expect(income.data['categories'].every((c: any) => c.kind === 'income')).toBe(true);
  });

  it('renames, archives, and restores with If-Match, and keeps names unique per kind ignoring case', async () => {
    const w = await world();
    const created = await w.call('/api/v1/bookkeeping/categories', {
      as: 'billing',
      method: 'POST',
      body: { kind: 'expense', name: 'Courier' },
    });
    expect(created.status).toBe(201);
    const duplicate = await w.call('/api/v1/bookkeeping/categories', {
      as: 'billing',
      method: 'POST',
      body: { kind: 'expense', name: 'courier' },
    });
    expect(duplicate.status).toBe(409);
    expect(duplicate.data['code']).toBe('BOOKKEEPING_CATEGORY_NAME_EXISTS');
    // The same name is fine under the other kind.
    const otherKind = await w.call('/api/v1/bookkeeping/categories', {
      as: 'billing',
      method: 'POST',
      body: { kind: 'income', name: 'Courier' },
    });
    expect(otherKind.status).toBe(201);

    const id = created.data['id'] as string;
    const stale = await w.call(`/api/v1/bookkeeping/categories/${id}`, {
      as: 'billing',
      method: 'PATCH',
      ifMatch: 9,
      body: { name: 'Couriers' },
    });
    expect(stale.status).toBe(412);
    const renamed = await w.call(`/api/v1/bookkeeping/categories/${id}`, {
      as: 'billing',
      method: 'PATCH',
      ifMatch: 1,
      body: { name: 'Couriers' },
    });
    expect(renamed.data['name']).toBe('Couriers');
    const archived = await w.call(`/api/v1/bookkeeping/categories/${id}/archive`, {
      as: 'billing',
      method: 'POST',
      ifMatch: renamed.data['version'],
    });
    expect(archived.data['state']).toBe('archived');
    const hidden = await w.call('/api/v1/bookkeeping/categories?kind=expense', { as: 'billing' });
    expect(hidden.data['categories'].map((c: any) => c.id)).not.toContain(id);

    const events = w.harness.state.auditEvents.map((e) => e.action);
    expect(events).toEqual(
      expect.arrayContaining([
        'bookkeeping.category.created',
        'bookkeeping.category.renamed',
        'bookkeeping.category.archived',
      ]),
    );
  });

  it('keeps an archived category on old entries but refuses it for new ones', async () => {
    const w = await world();
    const old = await posted(w, { categoryId: EXPENSE_UTILITIES });
    const category = await w.call(`/api/v1/bookkeeping/categories?kind=expense`, { as: 'billing' });
    const utilities = category.data['categories'].find((c: any) => c.id === EXPENSE_UTILITIES);
    await w.call(`/api/v1/bookkeeping/categories/${EXPENSE_UTILITIES}/archive`, {
      as: 'billing',
      method: 'POST',
      ifMatch: utilities.version,
    });
    const again = await w.call('/api/v1/bookkeeping/entries', {
      as: 'billing',
      method: 'POST',
      body: expenseBody({ categoryId: EXPENSE_UTILITIES }),
    });
    expect(again.status).toBe(400);
    const kept = await w.call(`/api/v1/bookkeeping/entries/${old['id'] as string}`, {
      as: 'billing',
    });
    expect(kept.data['categoryName']).toBe('Utilities');
  });
});

describe('drafts and posting (TD-903, TD-905)', () => {
  it('creates, edits, and deletes a draft with If-Match and audits each step', async () => {
    const w = await world();
    const entry = await draft(w);
    expect(entry['status']).toBe('draft');
    const edit = await w.call(`/api/v1/bookkeeping/entries/${entry['id'] as string}`, {
      as: 'billing',
      method: 'PATCH',
      ifMatch: entry['version'],
      body: editBody({ amountMinor: 6_000_000 }),
    });
    expect(edit.status, edit.text).toBe(200);
    expect(edit.data['amountMinor']).toBe(6_000_000);
    const stale = await w.call(`/api/v1/bookkeeping/entries/${entry['id'] as string}`, {
      as: 'billing',
      method: 'PATCH',
      ifMatch: entry['version'],
      body: editBody(),
    });
    expect(stale.status).toBe(412);
    const noHeader = await w.call(`/api/v1/bookkeeping/entries/${entry['id'] as string}`, {
      as: 'billing',
      method: 'DELETE',
    });
    expect(noHeader.status).toBe(428);
    const removed = await w.call(`/api/v1/bookkeeping/entries/${entry['id'] as string}`, {
      as: 'billing',
      method: 'DELETE',
      ifMatch: edit.data['version'],
    });
    expect(removed.status).toBe(204);
    const gone = await w.call(`/api/v1/bookkeeping/entries/${entry['id'] as string}`, {
      as: 'billing',
    });
    expect(gone.status).toBe(404);
    expect(w.harness.state.auditEvents.map((e) => e.action)).toEqual(
      expect.arrayContaining([
        'bookkeeping.entry.drafted',
        'bookkeeping.entry.draft_updated',
        'bookkeeping.entry.draft_deleted',
      ]),
    );
  });

  it('validates the amount, the date, the category kind, and reimbursable', async () => {
    const w = await world();
    const attempt = (overrides: Record<string, unknown>) =>
      w.call('/api/v1/bookkeeping/entries', {
        as: 'billing',
        method: 'POST',
        body: expenseBody(overrides),
      });
    expect((await attempt({ amountMinor: 0 })).status).toBe(400);
    expect((await attempt({ amountMinor: -5 })).status).toBe(400);
    expect((await attempt({ entryDate: '2026-12-31' })).status).toBe(400);
    expect((await attempt({ categoryId: INCOME_CONSULTATION })).status).toBe(400);
    expect(
      (await attempt({ kind: 'income', categoryId: INCOME_CONSULTATION, reimbursable: true }))
        .status,
    ).toBe(400);
    expect((await attempt({ counterparty: '   ' })).status).toBe(400);
  });

  it('refuses a client or case link that does not exist or does not match', async () => {
    const w = await world();
    const missing = await w.call('/api/v1/bookkeeping/entries', {
      as: 'billing',
      method: 'POST',
      body: expenseBody({ clientId: '019ab3f1-0000-7000-8000-00000000ffff' }),
    });
    expect(missing.status).toBe(400);
    expect(missing.data['errors'][0].field).toBe('clientId');
    const caseWithoutClient = await w.call('/api/v1/bookkeeping/entries', {
      as: 'billing',
      method: 'POST',
      body: expenseBody({ caseId: '019ab3f1-0000-7000-8000-00000000fffe' }),
    });
    expect(caseWithoutClient.status).toBe(400);
  });

  it('posts once: a retry with the same key returns the original outcome', async () => {
    const w = await world();
    const entry = await draft(w);
    const idem = key();
    const first = await w.call(`/api/v1/bookkeeping/entries/${entry['id'] as string}/post`, {
      as: 'billing',
      method: 'POST',
      ifMatch: entry['version'],
      key: idem,
    });
    const retry = await w.call(`/api/v1/bookkeeping/entries/${entry['id'] as string}/post`, {
      as: 'billing',
      method: 'POST',
      ifMatch: entry['version'],
      key: idem,
    });
    expect(first.status).toBe(200);
    expect(retry.status).toBe(200);
    expect(retry.data).toEqual(first.data);
    expect(first.data['status']).toBe('posted');
    const postedEvents = w.harness.state.auditEvents.filter(
      (e) => e.action === 'bookkeeping.entry.posted',
    );
    expect(postedEvents).toHaveLength(1);
    expect(postedEvents[0]?.metadata['amountMinor']).toBe(5_000_000);

    const withoutKey = await w.call(`/api/v1/bookkeeping/entries/${entry['id'] as string}/post`, {
      as: 'billing',
      method: 'POST',
      ifMatch: 2,
    });
    expect(withoutKey.status).toBe(428);
    const otherRequest = await w.call(`/api/v1/bookkeeping/entries/${entry['id'] as string}/post`, {
      as: 'billing',
      method: 'POST',
      ifMatch: 5,
      key: idem,
    });
    expect(otherRequest.data['code']).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('never edits or deletes a posted entry', async () => {
    const w = await world();
    const entry = await posted(w);
    const edit = await w.call(`/api/v1/bookkeeping/entries/${entry['id'] as string}`, {
      as: 'billing',
      method: 'PATCH',
      ifMatch: entry['version'],
      body: editBody(),
    });
    expect(edit.status).toBe(409);
    expect(edit.data['code']).toBe('BOOKKEEPING_ENTRY_NOT_DRAFT');
    const del = await w.call(`/api/v1/bookkeeping/entries/${entry['id'] as string}`, {
      as: 'billing',
      method: 'DELETE',
      ifMatch: entry['version'],
    });
    expect(del.status).toBe(409);
    const again = await post(w, entry);
    expect(again.status).toBe(409);
  });

  it('records other income with the same rules (TD-905)', async () => {
    const w = await world();
    const income = await w.call('/api/v1/bookkeeping/entries', {
      as: 'billing',
      method: 'POST',
      body: {
        kind: 'income',
        entryDate: '2026-05-25',
        categoryId: INCOME_CONSULTATION,
        counterparty: 'Synthetic Workshop',
        method: 'cash',
        amountMinor: 200_000,
      },
    });
    expect(income.status, income.text).toBe(201);
    const done = await post(w, income.data);
    expect(done.data['status']).toBe('posted');
    expect(done.data['kind']).toBe('income');
    const wrongKind = await w.call('/api/v1/bookkeeping/entries', {
      as: 'billing',
      method: 'POST',
      body: { ...expenseBody(), kind: 'income' },
    });
    expect(wrongKind.status).toBe(400);
  });

  it('lists with cursor pagination, filters, and vendor suggestions', async () => {
    const w = await world();
    await posted(w, { entryDate: '2026-05-01', counterparty: 'Alpha Supplies' });
    await draft(w, { entryDate: '2026-05-02', counterparty: 'Alpine Traders' });
    await posted(w, {
      entryDate: '2026-05-03',
      counterparty: 'Beta Stationers',
      categoryId: EXPENSE_UTILITIES,
    });
    const page1 = await w.call('/api/v1/bookkeeping/entries?limit=2', { as: 'manager' });
    expect(page1.data['entries']).toHaveLength(2);
    expect(page1.data['entries'][0].entryDate).toBe('2026-05-03');
    expect(page1.data['nextCursor']).not.toBeNull();
    const page2 = await w.call(
      `/api/v1/bookkeeping/entries?limit=2&cursor=${encodeURIComponent(page1.data['nextCursor'])}`,
      { as: 'manager' },
    );
    expect(page2.data['entries']).toHaveLength(1);
    expect(page2.data['nextCursor']).toBeNull();
    const drafts = await w.call('/api/v1/bookkeeping/entries?status=draft', { as: 'manager' });
    expect(drafts.data['entries']).toHaveLength(1);
    const utilities = await w.call(`/api/v1/bookkeeping/entries?categoryId=${EXPENSE_UTILITIES}`, {
      as: 'manager',
    });
    expect(utilities.data['entries']).toHaveLength(1);
    const badCursor = await w.call('/api/v1/bookkeeping/entries?cursor=nope', { as: 'manager' });
    expect(badCursor.status).toBe(400);
    const suggestions = await w.call('/api/v1/bookkeeping/counterparties?kind=expense&q=al', {
      as: 'billing',
    });
    expect(suggestions.data['suggestions'].sort()).toEqual(['Alpha Supplies', 'Alpine Traders']);
  });
});

describe('reversal (TD-906)', () => {
  it('creates one linked reversal dated today and leaves the original intact', async () => {
    const w = await world();
    const entry = await posted(w);
    const result = await reverse(w, entry);
    expect(result.status, result.text).toBe(201);
    expect(result.data['reversesEntryId']).toBe(entry['id']);
    expect(result.data['entryDate']).toBe('2026-06-01');
    expect(result.data['status']).toBe('posted');
    expect(result.data['reversalReason']).toBe('Entered against the wrong month.');
    const original = await w.call(`/api/v1/bookkeeping/entries/${entry['id'] as string}`, {
      as: 'manager',
    });
    expect(original.data['amountMinor']).toBe(5_000_000);
    expect(original.data['reversedByEntryId']).toBe(result.data['id']);
    expect(original.data['entryDate']).toBe('2026-05-20');
  });

  it('refuses a second reversal, a reversal of a reversal, and a draft', async () => {
    const w = await world();
    const entry = await posted(w);
    const first = await reverse(w, entry);
    const second = await reverse(w, entry);
    expect(second.status).toBe(409);
    expect(second.data['code']).toBe('BOOKKEEPING_ALREADY_REVERSED');
    const ofReversal = await reverse(w, first.data);
    expect(ofReversal.status).toBe(409);
    expect(ofReversal.data['code']).toBe('BOOKKEEPING_ENTRY_IS_REVERSAL');
    const aDraft = await draft(w);
    const ofDraft = await reverse(w, aDraft);
    expect(ofDraft.data['code']).toBe('BOOKKEEPING_ENTRY_NOT_POSTED');
  });

  it('returns the original outcome for a retry and requires a reason and a key', async () => {
    const w = await world();
    const entry = await posted(w);
    const idem = key();
    const first = await reverse(w, entry, 'manager', idem);
    const retry = await reverse(w, entry, 'manager', idem);
    expect(retry.status).toBe(201);
    expect(retry.data).toEqual(first.data);
    expect(
      w.harness.state.auditEvents.filter((e) => e.action === 'bookkeeping.entry.reversed'),
    ).toHaveLength(1);
    const another = await posted(w);
    const noReason = await w.call(
      `/api/v1/bookkeeping/entries/${another['id'] as string}/reverse`,
      {
        as: 'manager',
        method: 'POST',
        key: key(),
        body: { reason: ' ' },
      },
    );
    expect(noReason.status).toBe(400);
    const noKey = await w.call(`/api/v1/bookkeeping/entries/${another['id'] as string}/reverse`, {
      as: 'manager',
      method: 'POST',
      body: { reason: 'Duplicate.' },
    });
    expect(noKey.status).toBe(428);
  });
});

describe('fiscal year and period lock (TD-907)', () => {
  async function lock(
    w: World,
    lockedThrough: string | null,
    fiscalYearStartMonth = 7,
  ): Promise<Called> {
    const current = await w.call('/api/v1/bookkeeping/settings', { as: 'administrator' });
    return await w.call('/api/v1/bookkeeping/settings', {
      as: 'administrator',
      method: 'PATCH',
      ifMatch: current.data['version'],
      body: { fiscalYearStartMonth, lockedThrough },
    });
  }

  it('refuses to post or reverse on or before the lock date, but saves drafts', async () => {
    const w = await world();
    const early = await draft(w, { entryDate: '2026-04-30' });
    const open = await posted(w, { entryDate: '2026-05-20' });
    expect((await lock(w, '2026-04-30')).status).toBe(200);

    const blocked = await post(w, early);
    expect(blocked.status).toBe(409);
    expect(blocked.data['code']).toBe('BOOKKEEPING_PERIOD_LOCKED');
    const savedInLocked = await draft(w, { entryDate: '2026-04-15' });
    expect(savedInLocked['status']).toBe('draft');
    const mayEdit = await w.call(`/api/v1/bookkeeping/entries/${early['id'] as string}`, {
      as: 'billing',
      method: 'PATCH',
      ifMatch: early['version'],
      body: editBody({ entryDate: '2026-04-29' }),
    });
    expect(mayEdit.status).toBe(200);
    // The day after the lock is open.
    const dayAfter = await post(w, await draft(w, { entryDate: '2026-05-01' }));
    expect(dayAfter.status).toBe(200);

    // A reversal takes effect today (2026-06-01); locking through today blocks it.
    expect((await lock(w, '2026-06-01')).status).toBe(200);
    const refused = await reverse(w, open);
    expect(refused.status).toBe(409);
    expect(refused.data['code']).toBe('BOOKKEEPING_PERIOD_LOCKED');
    expect((await lock(w, null)).status).toBe(200);
    expect((await reverse(w, open)).status).toBe(201);
  });

  it('audits changes to the lock and the fiscal year, and uses If-Match', async () => {
    const w = await world();
    const done = await lock(w, '2026-03-31', 1);
    expect(done.data['fiscalYearStartMonth']).toBe(1);
    expect(done.data['lockedThrough']).toBe('2026-03-31');
    const actions = w.harness.state.auditEvents.map((e) => e.action);
    expect(actions).toContain('bookkeeping.period.locked');
    expect(actions).toContain('bookkeeping.period.fiscal_year_changed');
    const stale = await w.call('/api/v1/bookkeeping/settings', {
      as: 'administrator',
      method: 'PATCH',
      ifMatch: 1,
      body: { fiscalYearStartMonth: 7, lockedThrough: null },
    });
    expect(stale.status).toBe(412);
    const invalid = await w.call('/api/v1/bookkeeping/settings', {
      as: 'administrator',
      method: 'PATCH',
      ifMatch: done.data['version'],
      body: { fiscalYearStartMonth: 13, lockedThrough: null },
    });
    expect(invalid.status).toBe(400);
  });
});

describe('receipts (TD-904)', () => {
  const pdf = new TextEncoder().encode('%PDF-1.4\nsynthetic receipt\n');
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

  const upload = (
    w: World,
    entry: Record<string, any>,
    bytes: Uint8Array,
    name = 'receipt.pdf',
    idem = key(),
  ) =>
    w.call(
      `/api/v1/bookkeeping/entries/${entry['id'] as string}/receipts?fileName=${encodeURIComponent(name)}`,
      {
        as: 'billing',
        method: 'POST',
        raw: bytes,
        key: idem,
      },
    );

  it('attaches receipts to a draft and a posted entry, then downloads them with an audit event', async () => {
    const w = await world();
    const entry = await draft(w);
    const first = await upload(w, entry, pdf);
    expect(first.status, first.text).toBe(201);
    expect(first.data['contentType']).toBe('application/pdf');
    const second = await upload(w, entry, png, 'photo.png');
    expect(second.status).toBe(201);
    const done = await post(
      w,
      (await w.call(`/api/v1/bookkeeping/entries/${entry['id'] as string}`, { as: 'billing' }))
        .data,
    );
    const third = await upload(w, done.data, pdf, 'later.pdf');
    expect(third.status).toBe(201);

    const list = await w.call(`/api/v1/bookkeeping/entries/${entry['id'] as string}/receipts`, {
      as: 'manager',
    });
    expect(list.data['receipts']).toHaveLength(3);
    expect(JSON.stringify(list.data)).not.toMatch(/external|path|token/iu);
    const fetched = await w.call(
      `/api/v1/bookkeeping/entries/${entry['id'] as string}/receipts/${first.data['id'] as string}`,
      { as: 'manager' },
    );
    expect(fetched.status).toBe(200);
    expect(fetched.headers.get('Content-Type')).toBe('application/pdf');
    expect(fetched.text).toContain('synthetic receipt');
    const events = w.harness.state.auditEvents.filter((e) =>
      e.action.startsWith('bookkeeping.receipt'),
    );
    expect(events.map((e) => e.action)).toEqual([
      'bookkeeping.receipt.added',
      'bookkeeping.receipt.added',
      'bookkeeping.receipt.added',
      'bookkeeping.receipt.downloaded',
    ]);
    expect(JSON.stringify(events)).not.toContain('synthetic receipt');
  });

  it('is idempotent on retry and refuses wrong types, empty files, and too many receipts', async () => {
    const w = await world();
    const entry = await draft(w);
    const idem = key();
    const first = await upload(w, entry, pdf, 'a.pdf', idem);
    const retry = await upload(w, entry, pdf, 'a.pdf', idem);
    expect(retry.data).toEqual(first.data);
    expect(
      (
        await w.call(`/api/v1/bookkeeping/entries/${entry['id'] as string}/receipts`, {
          as: 'billing',
        })
      ).data['receipts'],
    ).toHaveLength(1);
    expect(
      (await upload(w, entry, new TextEncoder().encode('MZ not a receipt'), 'x.pdf')).status,
    ).toBe(415);
    expect((await upload(w, entry, new Uint8Array(), 'x.pdf')).status).toBe(400);
    expect((await upload(w, entry, pdf, '../x.pdf')).status).toBe(400);
    for (let index = 0; index < 9; index += 1) {
      expect((await upload(w, entry, pdf, `r${String(index)}.pdf`)).status).toBe(201);
    }
    const over = await upload(w, entry, pdf, 'one-more.pdf');
    expect(over.status).toBe(409);
    expect(over.data['code']).toBe('BOOKKEEPING_RECEIPT_LIMIT');
  });

  it('refuses a receipt larger than the limit and reports an unconnected store clearly', async () => {
    const w = await world();
    const entry = await draft(w);
    const big = new Uint8Array(4 * 1024 * 1024 + 1);
    big.set(pdf);
    expect((await upload(w, entry, big)).status).toBe(413);
    const unconnected = await world({ connected: false });
    const other = await draft(unconnected);
    const blocked = await upload(unconnected, other, pdf);
    expect(blocked.status).toBe(503);
    expect(blocked.data['code']).toBe('STORAGE_NOT_CONNECTED');
  });

  it('does not show or download another entry’s receipt', async () => {
    const w = await world();
    const one = await draft(w);
    const two = await draft(w);
    const receipt = await upload(w, one, pdf);
    const crossed = await w.call(
      `/api/v1/bookkeeping/entries/${two['id'] as string}/receipts/${receipt.data['id'] as string}`,
      { as: 'manager' },
    );
    expect(crossed.status).toBe(404);
    const denied = await w.call(`/api/v1/bookkeeping/entries/${one['id'] as string}/receipts`, {
      as: 'consultant',
    });
    expect(denied.status).toBe(403);
  });
});

let cnicCounter = 1;

async function createClient(w: World, name?: string): Promise<Record<string, any>> {
  const result = await w.call('/api/v1/clients', {
    as: 'manager',
    method: 'POST',
    body: {
      type: 'individual',
      legalName: name ?? `Synthetic Client ${String(cnicCounter)}`,
      cnic: `35202-${String(5_000_000 + cnicCounter++).padStart(7, '0')}-1`,
      contacts: [],
      assignedManagerUserId: null,
    },
  });
  expect(result.status, result.text).toBe(201);
  return result.data;
}

async function paidInvoice(
  w: World,
  client: Record<string, any>,
  amountMinor: number,
  receivedOn: string,
): Promise<Record<string, any>> {
  const created = await w.call('/api/v1/invoices', {
    as: 'billing',
    method: 'POST',
    body: { clientId: client['id'] },
  });
  const updated = await w.call(`/api/v1/invoices/${created.data['id'] as string}`, {
    as: 'billing',
    method: 'PATCH',
    ifMatch: created.data['version'],
    body: {
      items: [{ description: 'Return filing', quantity: 1, unitAmountMinor: amountMinor }],
      discountMinor: 0,
      issueDate: null,
      dueDate: '2026-12-31',
      notes: '',
    },
  });
  const done = await w.call(`/api/v1/invoices/${created.data['id'] as string}/finalize`, {
    as: 'billing',
    method: 'POST',
    ifMatch: updated.data['version'],
    key: key(),
  });
  expect(done.status, done.text).toBe(200);
  const payment = await w.call(`/api/v1/invoices/${created.data['id'] as string}/payments`, {
    as: 'billing',
    method: 'POST',
    key: key(),
    body: { amountMinor, method: 'cash', receivedOn, reference: '' },
  });
  expect(payment.status, payment.text).toBe(201);
  return { invoice: done.data, payment: payment.data['payment'] };
}

async function incomeEntry(
  w: World,
  entryDate: string,
  amountMinor: number,
): Promise<Record<string, any>> {
  const created = await w.call('/api/v1/bookkeeping/entries', {
    as: 'billing',
    method: 'POST',
    body: {
      kind: 'income',
      entryDate,
      categoryId: INCOME_CONSULTATION,
      counterparty: 'Synthetic Workshop',
      method: 'cash',
      amountMinor,
    },
  });
  const done = await post(w, created.data);
  expect(done.status, done.text).toBe(200);
  return done.data;
}

describe('client and case links, reimbursable costs (TD-903, TD-908)', () => {
  it('links an expense to a client and lists it as unbilled until it is reversed', async () => {
    const w = await world();
    const client = await createClient(w);
    const reimbursable = await posted(w, {
      clientId: client['id'],
      reimbursable: true,
      amountMinor: 120_000,
      entryDate: '2026-05-10',
      counterparty: 'Synthetic Courier',
    });
    expect(reimbursable['clientCode']).toBe(client['clientCode']);
    await posted(w, { clientId: client['id'], reimbursable: false, entryDate: '2026-05-11' });
    await posted(w, { reimbursable: true, entryDate: '2026-05-12' });

    const report = await w.call(
      '/api/v1/bookkeeping/reports/unbilled-reimbursable?from=2026-05-01&to=2026-05-31',
      { as: 'manager' },
    );
    expect(report.status, report.text).toBe(200);
    expect(report.data['items']).toHaveLength(1);
    expect(report.data['items'][0].entryId).toBe(reimbursable['id']);
    expect(report.data['items'][0].clientDisplayName).toBe(client['displayName']);
    expect(report.data['totalMinor']).toBe(120_000);

    await reverse(w, reimbursable);
    const after = await w.call(
      '/api/v1/bookkeeping/reports/unbilled-reimbursable?from=2026-05-01&to=2026-06-30',
      { as: 'manager' },
    );
    expect(after.data['items']).toHaveLength(0);
  });
});

describe('reports (TD-908)', () => {
  it('combines invoice payments, other income, and expenses on a cash basis', async () => {
    const w = await world();
    const client = await createClient(w);
    await paidInvoice(w, client, 1_000_000, '2026-05-15');
    await paidInvoice(w, client, 400_000, '2026-04-10');
    await incomeEntry(w, '2026-05-20', 250_000);
    await posted(w, { entryDate: '2026-05-05', amountMinor: 300_000 });
    await posted(w, {
      entryDate: '2026-05-06',
      amountMinor: 100_000,
      categoryId: EXPENSE_UTILITIES,
    });
    await draft(w, { entryDate: '2026-05-07', amountMinor: 9_999_999 });

    const report = await w.call(
      '/api/v1/bookkeeping/reports/profit-and-loss?from=2026-05-01&to=2026-05-31',
      {
        as: 'manager',
      },
    );
    expect(report.status, report.text).toBe(200);
    expect(report.data['income'].invoicePaymentsMinor).toBe(1_000_000);
    expect(report.data['income'].otherIncomeMinor).toBe(250_000);
    expect(report.data['income'].totalMinor).toBe(1_250_000);
    expect(report.data['expenses'].totalMinor).toBe(400_000);
    expect(report.data['expenses'].byCategory.map((c: any) => [c.name, c.amountMinor])).toEqual([
      ['Rent', 300_000],
      ['Utilities', 100_000],
    ]);
    expect(report.data['netMinor']).toBe(850_000);
  });

  it('counts a reversal in the period it is posted and a payment reversal by its own day', async () => {
    const w = await world();
    const client = await createClient(w);
    const { payment } = await paidInvoice(w, client, 1_000_000, '2026-05-15');
    const entry = await posted(w, { entryDate: '2026-05-05', amountMinor: 300_000 });
    await reverse(w, entry);
    const reversedPayment = await w.call(`/api/v1/payments/${payment.id as string}/reverse`, {
      as: 'manager',
      method: 'POST',
      key: key(),
      body: { amountMinor: 200_000, reason: 'Bounced.' },
    });
    expect(reversedPayment.status, reversedPayment.text).toBe(200);

    const may = await w.call(
      '/api/v1/bookkeeping/reports/profit-and-loss?from=2026-05-01&to=2026-05-31',
      {
        as: 'manager',
      },
    );
    expect(may.data['expenses'].totalMinor).toBe(300_000);
    expect(may.data['income'].invoicePaymentsMinor).toBe(1_000_000);
    const june = await w.call(
      '/api/v1/bookkeeping/reports/profit-and-loss?from=2026-06-01&to=2026-06-30',
      {
        as: 'manager',
      },
    );
    expect(june.data['expenses'].totalMinor).toBe(-300_000);
    expect(june.data['income'].invoicePaymentsMinor).toBe(-200_000);
  });

  it('reconciles the monthly summary with the profit and loss for the same range', async () => {
    const w = await world();
    const client = await createClient(w);
    await paidInvoice(w, client, 1_000_000, '2026-03-15');
    await paidInvoice(w, client, 700_000, '2026-04-30');
    await paidInvoice(w, client, 300_000, '2026-05-01');
    await incomeEntry(w, '2026-04-02', 250_000);
    await posted(w, { entryDate: '2026-03-05', amountMinor: 300_000 });
    await posted(w, { entryDate: '2026-05-31', amountMinor: 120_000 });
    const reversible = await posted(w, { entryDate: '2026-04-15', amountMinor: 80_000 });
    await reverse(w, reversible);

    for (const range of [
      { from: '2026-03-01', to: '2026-06-30' },
      { from: '2026-03-10', to: '2026-05-20' },
      { from: '2026-04-30', to: '2026-05-01' },
    ]) {
      const query = `from=${range.from}&to=${range.to}`;
      const pl = await w.call(`/api/v1/bookkeeping/reports/profit-and-loss?${query}`, {
        as: 'manager',
      });
      const monthly = await w.call(`/api/v1/bookkeeping/reports/monthly-summary?${query}`, {
        as: 'manager',
      });
      expect(monthly.status, monthly.text).toBe(200);
      expect(monthly.data['totals'].invoicePaymentsMinor, query).toBe(
        pl.data['income'].invoicePaymentsMinor,
      );
      expect(monthly.data['totals'].otherIncomeMinor, query).toBe(
        pl.data['income'].otherIncomeMinor,
      );
      expect(monthly.data['totals'].incomeMinor, query).toBe(pl.data['income'].totalMinor);
      expect(monthly.data['totals'].expensesMinor, query).toBe(pl.data['expenses'].totalMinor);
      expect(monthly.data['totals'].netMinor, query).toBe(pl.data['netMinor']);
      const sum = (pick: string): number =>
        monthly.data['months'].reduce(
          (total: number, row: any) => total + (row[pick] as number),
          0,
        );
      expect(sum('netMinor'), query).toBe(pl.data['netMinor']);
      // Net equals income minus expenses everywhere.
      expect(pl.data['netMinor']).toBe(
        pl.data['income'].totalMinor - pl.data['expenses'].totalMinor,
      );
      // Category rows add up to their totals.
      expect(
        pl.data['expenses'].byCategory.reduce(
          (total: number, row: any) => total + (row.amountMinor as number),
          0,
        ),
      ).toBe(pl.data['expenses'].totalMinor);
    }
    const march = await w.call(
      '/api/v1/bookkeeping/reports/monthly-summary?from=2026-03-01&to=2026-05-31',
      { as: 'manager' },
    );
    expect(march.data['months'].map((row: any) => row.month)).toEqual([
      '2026-03',
      '2026-04',
      '2026-05',
    ]);
  });

  it('rejects an invalid or oversized range and hides reports from unauthorized roles', async () => {
    const w = await world();
    const bad = await w.call(
      '/api/v1/bookkeeping/reports/profit-and-loss?from=2026-06-01&to=2026-05-01',
      {
        as: 'manager',
      },
    );
    expect(bad.status).toBe(400);
    const tooManyMonths = await w.call(
      '/api/v1/bookkeeping/reports/monthly-summary?from=2020-01-01&to=2026-05-31',
      { as: 'manager' },
    );
    expect(tooManyMonths.status).toBe(400);
    const denied = await w.call(
      '/api/v1/bookkeeping/reports/profit-and-loss?from=2026-05-01&to=2026-05-31',
      {
        as: 'consultant',
      },
    );
    expect(denied.status).toBe(403);
  });
});

describe('CSV export (TD-909)', () => {
  it('exports each report with the screen’s filters, guards formulas, and audits the export', async () => {
    const w = await world();
    await posted(w, { counterparty: '=HYPERLINK("http://example.test")', amountMinor: 123_450 });
    const pl = await w.call(
      '/api/v1/bookkeeping/reports/profit-and-loss/export.csv?from=2026-05-01&to=2026-05-31',
      { as: 'manager' },
    );
    expect(pl.status, pl.text).toBe(200);
    expect(pl.headers.get('Content-Type')).toContain('text/csv');
    expect(pl.text).toContain('Expenses,Rent,1234.50');
    expect(pl.text).toContain('Net,Net result,-1234.50');

    const monthly = await w.call(
      '/api/v1/bookkeeping/reports/monthly-summary/export.csv?from=2026-05-01&to=2026-05-31',
      { as: 'manager' },
    );
    expect(monthly.text).toContain('2026-05,0.00,0.00,0.00,1234.50,-1234.50');

    const client = await createClient(w, '=cmd|calc');
    await posted(w, { clientId: client['id'], reimbursable: true, counterparty: '+SUM(1)' });
    const unbilled = await w.call(
      '/api/v1/bookkeeping/reports/unbilled-reimbursable/export.csv?from=2026-05-01&to=2026-05-31',
      { as: 'manager' },
    );
    expect(unbilled.text).toContain("'+SUM(1)");
    expect(unbilled.text).toContain("'=cmd|calc");
    expect(unbilled.text).not.toMatch(/^[=+@-]/mu);

    const exports = w.harness.state.auditEvents.filter(
      (e) => e.action === 'bookkeeping.report.exported',
    );
    expect(exports.map((e) => e.metadata['report'])).toEqual([
      'profit_and_loss',
      'monthly_summary',
      'unbilled_reimbursable',
    ]);
    expect(exports[0]?.metadata).toMatchObject({ from: '2026-05-01', to: '2026-05-31' });

    const denied = await w.call(
      '/api/v1/bookkeeping/reports/profit-and-loss/export.csv?from=2026-05-01&to=2026-05-31',
      { as: 'read_only' },
    );
    expect(denied.status).toBe(403);
    const unknown = await w.call(
      '/api/v1/bookkeeping/reports/nonsense/export.csv?from=2026-05-01&to=2026-05-31',
      { as: 'manager' },
    );
    expect(unknown.status).toBe(404);
  });
});
