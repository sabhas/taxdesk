import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { axe } from 'vitest-axe';
import {
  permissionsForRoles,
  type BookkeepingCategory,
  type BookkeepingEntry,
  type CurrentSession,
  type RoleKey,
} from '@taxdesk/shared';
import { App } from '../../App.js';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState({}, '', '/');
});

const USER_ID = '0198a000-0000-7000-8000-000000000001';
const NOW = '2026-06-01T04:00:00.000Z';
const RENT = '019ab3f1-0000-7000-8000-000000020001';
const ENTRY_ID = '0198a000-0000-7000-8000-0000000000e1';

function sessionFor(role: RoleKey): CurrentSession {
  return {
    user: {
      id: USER_ID,
      username: 'person',
      displayName: 'Test Person',
      status: 'active',
      mfaEnrolled: true,
      createdAt: NOW,
    },
    roles: [role],
    permissions: permissionsForRoles([role]),
    session: {
      idleExpiresAt: '2026-06-01T04:30:00.000Z',
      absoluteExpiresAt: '2026-06-01T16:00:00.000Z',
      mfaVerified: true,
    },
  };
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'X-Request-Id': 'req-test' },
  });
}

function problem(
  status: number,
  code: string,
  detail: string,
  errors?: { field: string; message: string }[],
): Response {
  return new Response(
    JSON.stringify({
      type: `https://taxdesk.app/problems/${code.toLowerCase()}`,
      title: 'Error',
      status,
      code,
      detail,
      requestId: 'req-problem',
      ...(errors === undefined ? {} : { errors }),
    }),
    { status, headers: { 'Content-Type': 'application/problem+json' } },
  );
}

interface Call {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: string | null;
}

type Handler = (call: Call) => Response | undefined;

function mockApi(role: RoleKey, handler: Handler): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation((input: string, init: RequestInit = {}) => {
      const call: Call = {
        method: init.method ?? 'GET',
        url: input,
        headers: (init.headers ?? {}) as Record<string, string>,
        body: typeof init.body === 'string' ? init.body : null,
      };
      calls.push(call);
      if (input === '/api/v1/auth/session') return Promise.resolve(json(sessionFor(role)));
      if (call.method === 'GET' && input.startsWith('/api/v1/bookkeeping/categories')) {
        return Promise.resolve(json({ categories: categories }));
      }
      if (input.startsWith('/api/v1/bookkeeping/counterparties')) {
        return Promise.resolve(json({ suggestions: ['Synthetic Landlord'] }));
      }
      return Promise.resolve(
        handler(call) ?? problem(404, 'NOT_FOUND', `Unexpected request ${input}`),
      );
    }),
  );
  return calls;
}

function visit(path: string) {
  window.history.replaceState({}, '', path);
  return render(<App />);
}

async function expectNoSeriousViolations(container: HTMLElement): Promise<void> {
  const results = await axe(container);
  expect(
    results.violations.filter(
      (violation) => violation.impact === 'serious' || violation.impact === 'critical',
    ),
  ).toHaveLength(0);
}

const category = (
  id: string,
  kind: 'expense' | 'income',
  name: string,
  state: 'active' | 'archived' = 'active',
): BookkeepingCategory => ({
  id,
  kind,
  name,
  state,
  archivedAt: state === 'archived' ? NOW : null,
  createdAt: NOW,
  updatedAt: NOW,
  version: 1,
});

const categories: BookkeepingCategory[] = [
  category(RENT, 'expense', 'Rent'),
  category('019ab3f1-0000-7000-8000-000000020003', 'expense', 'Utilities'),
  category('019ab3f1-0000-7000-8000-000000020101', 'income', 'Consultation'),
];

function entry(overrides: Partial<BookkeepingEntry> = {}): BookkeepingEntry {
  return {
    id: ENTRY_ID,
    kind: 'expense',
    status: 'draft',
    entryDate: '2026-05-20',
    categoryId: RENT,
    categoryName: 'Rent',
    counterparty: 'Synthetic Landlord',
    method: 'bank_transfer',
    amountMinor: 5_000_000,
    description: 'May rent',
    clientId: null,
    clientCode: null,
    clientDisplayName: null,
    caseId: null,
    caseCode: null,
    reimbursable: false,
    reversesEntryId: null,
    reversalReason: null,
    reversedByEntryId: null,
    receiptCount: 0,
    createdBy: USER_ID,
    postedAt: null,
    postedBy: null,
    createdAt: NOW,
    updatedAt: NOW,
    version: 1,
    ...overrides,
  };
}

const list = (entries: BookkeepingEntry[]) => json({ entries, nextCursor: null });

describe('Books navigation and permissions (TD-910)', () => {
  it.each([
    ['administrator', true],
    ['manager', true],
    ['billing', true],
    ['consultant', false],
    ['read_only', false],
  ] as const)('shows the Books link for %s only when allowed', async (role, visible) => {
    mockApi(role, () => json({ entries: [], nextCursor: null }));
    visit('/');
    await screen.findByRole('heading', { level: 1 });
    const nav = screen.getByRole('navigation', { name: /main|primary/iu });
    expect(within(nav).queryByRole('link', { name: 'Books' }) !== null).toBe(visible);
  });

  it('shows a permission message to a role without bookkeeping.read', async () => {
    mockApi('consultant', () => undefined);
    visit('/books');
    expect(await screen.findByText('You do not have permission')).toBeTruthy();
  });

  it('hides create and edit controls from a role that cannot manage', async () => {
    mockApi('manager', (call) =>
      call.url.startsWith('/api/v1/bookkeeping/entries')
        ? list([entry({ status: 'posted' })])
        : undefined,
    );
    visit('/books');
    await screen.findByText('Synthetic Landlord');
    expect(screen.queryByRole('button', { name: /new expense/iu })).toBeNull();
  });
});

describe('expense list states (TD-910)', () => {
  it('shows loading, then an empty state with a way forward', async () => {
    mockApi('billing', (call) =>
      call.url.startsWith('/api/v1/bookkeeping/entries') ? list([]) : undefined,
    );
    const { container } = visit('/books');
    expect(await screen.findByText(/loading expenses/iu)).toBeTruthy();
    expect(await screen.findByText('No expenses found')).toBeTruthy();
    await expectNoSeriousViolations(container);
  });

  it('shows an error notice with a reference ID when the list fails', async () => {
    mockApi('billing', (call) =>
      call.url.startsWith('/api/v1/bookkeeping/entries')
        ? problem(500, 'INTERNAL_ERROR', 'Something broke.')
        : undefined,
    );
    visit('/books');
    expect(await screen.findByText('Could not load expenses')).toBeTruthy();
    expect(screen.getByText('req-problem')).toBeTruthy();
  });

  it('lists entries with status badges and has no axe violations', async () => {
    mockApi('billing', (call) =>
      call.url.startsWith('/api/v1/bookkeeping/entries')
        ? list([
            entry(),
            entry({
              id: '0198a000-0000-7000-8000-0000000000e2',
              status: 'posted',
              reversedByEntryId: '0198a000-0000-7000-8000-0000000000f9',
              counterparty: 'Second Vendor',
            }),
          ])
        : undefined,
    );
    const { container } = visit('/books');
    expect(await screen.findByText('Synthetic Landlord')).toBeTruthy();
    const table = screen.getByRole('table');
    expect(within(table).getByText('Draft')).toBeTruthy();
    expect(within(table).getByText('Reversed')).toBeTruthy();
    await expectNoSeriousViolations(container);
  });
});

describe('drafting and posting (TD-903)', () => {
  it('validates the form, saves a draft, and shows it ready to post', async () => {
    const calls = mockApi('billing', (call) => {
      if (call.method === 'POST' && call.url === '/api/v1/bookkeeping/entries') {
        return json(entry(), 201);
      }
      if (call.url.startsWith('/api/v1/bookkeeping/entries/') && call.url.endsWith('/receipts')) {
        return json({ receipts: [] });
      }
      if (call.url.startsWith('/api/v1/bookkeeping/entries')) return list([]);
      return undefined;
    });
    visit('/books');
    fireEvent.click(await screen.findByRole('button', { name: /new expense/iu }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save draft' }));
    expect(await within(dialog).findByText('Choose a category.')).toBeTruthy();
    expect(within(dialog).getByText(/enter an amount greater than zero/iu)).toBeTruthy();

    fireEvent.change(within(dialog).getByLabelText('Category'), { target: { value: RENT } });
    fireEvent.change(within(dialog).getByLabelText('Vendor'), {
      target: { value: 'Synthetic Landlord' },
    });
    fireEvent.change(within(dialog).getByLabelText('Amount (PKR)'), {
      target: { value: '50,000' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save draft' }));
    expect(await screen.findByRole('button', { name: 'Post' })).toBeTruthy();
    const create = calls.find(
      (call) => call.method === 'POST' && call.url === '/api/v1/bookkeeping/entries',
    );
    expect(JSON.parse(create?.body ?? '{}')).toMatchObject({
      kind: 'expense',
      categoryId: RENT,
      amountMinor: 5_000_000,
      counterparty: 'Synthetic Landlord',
    });
  });

  it('posts with an idempotency key and If-Match, and reuses the key on retry', async () => {
    let attempts = 0;
    const calls = mockApi('billing', (call) => {
      if (call.url === `/api/v1/bookkeeping/entries/${ENTRY_ID}/post`) {
        attempts += 1;
        return attempts === 1
          ? problem(503, 'SERVICE_UNAVAILABLE', 'Try again.')
          : json(entry({ status: 'posted', version: 2 }));
      }
      if (call.url.endsWith('/receipts')) return json({ receipts: [] });
      if (call.url.startsWith('/api/v1/bookkeeping/entries')) return list([entry()]);
      return undefined;
    });
    visit('/books');
    fireEvent.click(await screen.findByRole('button', { name: /open synthetic landlord/iu }));
    fireEvent.click(await screen.findByRole('button', { name: 'Post' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Post entry' }));
    expect(await screen.findByText('Could not post the entry')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Post entry' }));
    expect(await screen.findByText('Entry posted.')).toBeTruthy();
    const posts = calls.filter((call) => call.url.endsWith('/post'));
    expect(posts).toHaveLength(2);
    expect(posts[0]?.headers['Idempotency-Key']).toBeTruthy();
    expect(posts[1]?.headers['Idempotency-Key']).toBe(posts[0]?.headers['Idempotency-Key']);
    expect(posts[0]?.headers['If-Match']).toBe('"1"');
  });

  it('shows a refresh message when another person changed the draft', async () => {
    mockApi('billing', (call) => {
      if (call.url === `/api/v1/bookkeeping/entries/${ENTRY_ID}/post`) {
        return problem(412, 'PRECONDITION_FAILED', 'This entry changed since you loaded it.');
      }
      if (call.url.endsWith('/receipts')) return json({ receipts: [] });
      if (call.url === `/api/v1/bookkeeping/entries/${ENTRY_ID}`)
        return json(entry({ version: 2 }));
      if (call.url.startsWith('/api/v1/bookkeeping/entries')) return list([entry()]);
      return undefined;
    });
    visit('/books');
    fireEvent.click(await screen.findByRole('button', { name: /open synthetic landlord/iu }));
    fireEvent.click(await screen.findByRole('button', { name: 'Post' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Post entry' }));
    expect(await screen.findByText(/changed since you loaded it/iu)).toBeTruthy();
  });

  it('refuses a locked-period post with the server’s message', async () => {
    mockApi('billing', (call) => {
      if (call.url === `/api/v1/bookkeeping/entries/${ENTRY_ID}/post`) {
        return problem(
          409,
          'BOOKKEEPING_PERIOD_LOCKED',
          'The books are locked through 2026-05-31.',
        );
      }
      if (call.url.endsWith('/receipts')) return json({ receipts: [] });
      if (call.url.startsWith('/api/v1/bookkeeping/entries')) return list([entry()]);
      return undefined;
    });
    visit('/books');
    fireEvent.click(await screen.findByRole('button', { name: /open synthetic landlord/iu }));
    fireEvent.click(await screen.findByRole('button', { name: 'Post' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Post entry' }));
    expect(await screen.findByText(/locked through 2026-05-31/iu)).toBeTruthy();
  });
});

describe('reversal and receipts (TD-904, TD-906)', () => {
  const posted = entry({ status: 'posted', version: 2, receiptCount: 1 });

  it('offers Reverse only to a role with bookkeeping.reverse, and needs a reason', async () => {
    const calls = mockApi('manager', (call) => {
      if (call.url === `/api/v1/bookkeeping/entries/${ENTRY_ID}/reverse`) {
        return json(
          entry({
            id: '0198a000-0000-7000-8000-0000000000e3',
            status: 'posted',
            reversesEntryId: ENTRY_ID,
            reversalReason: 'Wrong month.',
          }),
          201,
        );
      }
      if (call.url.endsWith('/receipts')) {
        return json({
          receipts: [
            {
              id: '0198a000-0000-7000-8000-0000000000c1',
              entryId: ENTRY_ID,
              fileName: 'receipt.pdf',
              contentType: 'application/pdf',
              sizeBytes: 10,
              uploadedAt: NOW,
            },
          ],
        });
      }
      if (call.url.startsWith('/api/v1/bookkeeping/entries')) return list([posted]);
      return undefined;
    });
    visit('/books');
    fireEvent.click(await screen.findByRole('button', { name: /open synthetic landlord/iu }));
    const dialog = await screen.findByRole('dialog');
    expect(
      await within(dialog).findByRole('link', { name: /download receipt\.pdf/iu }),
    ).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: 'Post' })).toBeNull();
    expect(within(dialog).queryByLabelText('Attach a receipt')).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reverse' }));
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Reverse entry' }));
    expect(await within(dialog).findByText('Enter a reason for the reversal.')).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText('Reason'), {
      target: { value: 'Wrong month.' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reverse entry' }));
    expect(await screen.findByText('Entry reversed.')).toBeTruthy();
    const reverse = calls.find((call) => call.url.endsWith('/reverse'));
    expect(JSON.parse(reverse?.body ?? '{}')).toEqual({ reason: 'Wrong month.' });
    expect(reverse?.headers['Idempotency-Key']).toBeTruthy();
  });

  it('does not offer Reverse to billing, but does offer receipts', async () => {
    mockApi('billing', (call) => {
      if (call.url.endsWith('/receipts')) return json({ receipts: [] });
      if (call.url.startsWith('/api/v1/bookkeeping/entries')) return list([posted]);
      return undefined;
    });
    visit('/books');
    fireEvent.click(await screen.findByRole('button', { name: /open synthetic landlord/iu }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByLabelText('Attach a receipt')).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: 'Reverse' })).toBeNull();
    await expectNoSeriousViolations(dialog);
  });

  it('shows the storage message when a receipt cannot be uploaded', async () => {
    mockApi('billing', (call) => {
      if (call.method === 'POST' && call.url.includes('/receipts')) {
        return problem(
          503,
          'STORAGE_RECONNECT_REQUIRED',
          'Document storage needs to be reconnected.',
        );
      }
      if (call.url.endsWith('/receipts')) return json({ receipts: [] });
      if (call.url.startsWith('/api/v1/bookkeeping/entries')) return list([posted]);
      return undefined;
    });
    visit('/books');
    fireEvent.click(await screen.findByRole('button', { name: /open synthetic landlord/iu }));
    const input = await screen.findByLabelText('Attach a receipt');
    fireEvent.change(input, {
      target: { files: [new File(['%PDF-1.4'], 'receipt.pdf', { type: 'application/pdf' })] },
    });
    expect(await screen.findByText(/needs to be reconnected/iu)).toBeTruthy();
  });
});

describe('categories (TD-902)', () => {
  it('lists, creates, and archives categories for a role that can manage', async () => {
    const calls = mockApi('billing', (call) => {
      if (call.method === 'POST' && call.url === '/api/v1/bookkeeping/categories') {
        return json(category('0198a000-0000-7000-8000-0000000000c2', 'expense', 'Courier'), 201);
      }
      if (call.method === 'POST' && call.url.endsWith('/archive')) {
        return json(category(RENT, 'expense', 'Rent', 'archived'));
      }
      return undefined;
    });
    const { container } = visit('/books/categories');
    expect(await screen.findByRole('cell', { name: 'Utilities' })).toBeTruthy();
    await expectNoSeriousViolations(container);
    fireEvent.click(screen.getByRole('button', { name: /new category/iu }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Courier' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save category' }));
    expect(await screen.findByText('Category created.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /archive rent/iu }));
    expect(await screen.findByText('Category archived.')).toBeTruthy();
    expect(calls.some((call) => call.url.endsWith(`/${RENT}/archive`))).toBe(true);
  });

  it('shows a name conflict from the server beside the field', async () => {
    mockApi('billing', (call) =>
      call.method === 'POST' && call.url === '/api/v1/bookkeeping/categories'
        ? problem(
            409,
            'BOOKKEEPING_CATEGORY_NAME_EXISTS',
            'A category of this kind already uses this name.',
            [{ field: 'name', message: 'A category of this kind already uses this name.' }],
          )
        : undefined,
    );
    visit('/books/categories');
    fireEvent.click(await screen.findByRole('button', { name: /new category/iu }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Rent' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save category' }));
    expect(await within(dialog).findByText(/already uses this name/iu)).toBeTruthy();
  });

  it('hides category controls from a role that cannot manage', async () => {
    mockApi('manager', () => undefined);
    visit('/books/categories');
    await screen.findByRole('cell', { name: 'Utilities' });
    expect(screen.queryByRole('button', { name: /new category/iu })).toBeNull();
    expect(screen.queryByRole('button', { name: /archive/iu })).toBeNull();
  });
});

describe('reports (TD-908, TD-909)', () => {
  const pl = {
    from: '2026-06-01',
    to: '2026-06-30',
    income: {
      invoicePaymentsMinor: 1_000_000,
      otherIncomeMinor: 250_000,
      totalMinor: 1_250_000,
      otherIncomeByCategory: [
        {
          categoryId: '019ab3f1-0000-7000-8000-000000020101',
          name: 'Consultation',
          amountMinor: 250_000,
        },
      ],
    },
    expenses: {
      totalMinor: 400_000,
      byCategory: [{ categoryId: RENT, name: 'Rent', amountMinor: 400_000 }],
    },
    netMinor: 850_000,
  };
  const monthly = {
    from: '2026-06-01',
    to: '2026-06-30',
    months: [
      {
        month: '2026-06',
        invoicePaymentsMinor: 1_000_000,
        otherIncomeMinor: 250_000,
        incomeMinor: 1_250_000,
        expensesMinor: 400_000,
        netMinor: 850_000,
      },
    ],
    totals: {
      invoicePaymentsMinor: 1_000_000,
      otherIncomeMinor: 250_000,
      incomeMinor: 1_250_000,
      expensesMinor: 400_000,
      netMinor: 850_000,
    },
  };

  function reportHandler(call: Call): Response | undefined {
    if (call.url === '/api/v1/bookkeeping/settings') {
      return json({ fiscalYearStartMonth: 7, lockedThrough: null, updatedAt: NOW, version: 1 });
    }
    if (call.url.startsWith('/api/v1/bookkeeping/reports/profit-and-loss')) return json(pl);
    if (call.url.startsWith('/api/v1/bookkeeping/reports/monthly-summary')) return json(monthly);
    if (call.url.startsWith('/api/v1/bookkeeping/reports/unbilled-reimbursable')) {
      return json({ items: [], totalMinor: 0 });
    }
    return undefined;
  }

  it('shows the profit and loss with CSV links that keep the screen’s filters', async () => {
    mockApi('manager', reportHandler);
    const { container } = visit('/books/reports');
    expect(await screen.findByText('Net result')).toBeTruthy();
    expect(screen.getAllByText('PKR 8,500.00').length).toBeGreaterThan(0);
    expect(screen.getByText('No unbilled reimbursable costs')).toBeTruthy();
    const link = screen.getByRole('link', { name: /export profit and loss csv/iu });
    expect(link.getAttribute('href')).toMatch(
      /^\/api\/v1\/bookkeeping\/reports\/profit-and-loss\/export\.csv\?from=\d{4}-\d{2}-01&to=\d{4}-\d{2}-\d{2}$/u,
    );
    await expectNoSeriousViolations(container);
  });

  it('shows the period controls only to an administrator, and saves them with If-Match', async () => {
    mockApi('manager', reportHandler);
    visit('/books/reports');
    await screen.findByText('Net result');
    expect(screen.queryByLabelText('Lock books through')).toBeNull();
    cleanup();

    const calls = mockApi('administrator', (call) => {
      if (call.method === 'PATCH' && call.url === '/api/v1/bookkeeping/settings') {
        return json({
          fiscalYearStartMonth: 7,
          lockedThrough: '2026-05-31',
          updatedAt: NOW,
          version: 2,
        });
      }
      return reportHandler(call);
    });
    visit('/books/reports');
    const lock = await screen.findByLabelText('Lock books through');
    fireEvent.change(lock, { target: { value: '2026-05-31' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Period settings saved.')).toBeTruthy();
    const patch = calls.find((call) => call.method === 'PATCH');
    expect(patch?.headers['If-Match']).toBe('"1"');
    expect(JSON.parse(patch?.body ?? '{}')).toEqual({
      fiscalYearStartMonth: 7,
      lockedThrough: '2026-05-31',
    });
  });

  it('shows an error notice when a report fails', async () => {
    mockApi('manager', (call) =>
      call.url.startsWith('/api/v1/bookkeeping/reports/profit-and-loss')
        ? problem(500, 'INTERNAL_ERROR', 'Broken.')
        : reportHandler(call),
    );
    visit('/books/reports');
    expect(await screen.findByText('Could not load the reports')).toBeTruthy();
  });

  it('names the lock to a manager when books are locked', async () => {
    mockApi('manager', (call) =>
      call.url === '/api/v1/bookkeeping/settings'
        ? json({ fiscalYearStartMonth: 7, lockedThrough: '2026-05-31', updatedAt: NOW, version: 3 })
        : reportHandler(call),
    );
    visit('/books/reports');
    expect(await screen.findByText(/books are locked through 31\/05\/2026/iu)).toBeTruthy();
    await waitFor(() => {
      expect(screen.getByText('Net result')).toBeTruthy();
    });
  });
});
