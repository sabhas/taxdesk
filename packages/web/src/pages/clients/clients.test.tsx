import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { axe } from 'vitest-axe';
import {
  permissionsForRoles,
  type Client,
  type ClientListItem,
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
const MANAGER_ID = '0198a000-0000-7000-8000-000000000002';
const CLIENT_ID = '0198a000-0000-7000-8000-0000000000c1';
const NOW = '2026-01-01T00:00:00.000Z';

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
      idleExpiresAt: '2026-01-01T00:30:00.000Z',
      absoluteExpiresAt: '2026-01-01T12:00:00.000Z',
      mfaVerified: true,
    },
  };
}

function client(overrides: Partial<Client> = {}): Client {
  return {
    id: CLIENT_ID,
    clientCode: 'CL-00001',
    type: 'individual',
    legalName: 'Test Individual',
    displayName: 'Test Individual',
    cnicMasked: '•••••-••••567-1',
    ntnMasked: null,
    contacts: [
      {
        id: '0198a000-0000-7000-8000-0000000000d1',
        name: 'Self',
        relationship: null,
        email: 'one@example.test',
        phone: '0300 1112223',
        isPrimary: true,
      },
    ],
    notes: 'Synthetic notes.',
    assignedManager: { id: MANAGER_ID, displayName: 'Manager Person' },
    parentClient: null,
    groupMembers: [],
    aopMembers: [],
    aopMemberships: [],
    registeredForGst: false,
    registeredForPst: false,
    onboardedOn: '2025-04-01',
    onboardingRemarks: '',
    state: 'active',
    archivedAt: null,
    closedOn: null,
    closingRemarks: null,
    createdAt: NOW,
    updatedAt: NOW,
    version: 1,
    ...overrides,
  };
}

function listItem(source: Client): ClientListItem {
  return {
    id: source.id,
    clientCode: source.clientCode,
    type: source.type,
    legalName: source.legalName,
    displayName: source.displayName,
    cnicMasked: source.cnicMasked,
    ntnMasked: source.ntnMasked,
    primaryContact: source.contacts[0] ?? null,
    assignedManager: source.assignedManager,
    parentClient: source.parentClient,
    memberCount: source.groupMembers.length,
    registeredForGst: source.registeredForGst,
    registeredForPst: source.registeredForPst,
    onboardedOn: source.onboardedOn,
    state: source.state,
    closedOn: source.closedOn,
    updatedAt: source.updatedAt,
  };
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'X-Request-Id': 'req-test' },
  });
}

function problem(status: number, code: string, detail: string): Response {
  return new Response(
    JSON.stringify({
      type: `https://taxdesk.app/problems/${code.toLowerCase()}`,
      title: 'Error',
      status,
      code,
      detail,
      requestId: 'req-problem',
    }),
    { status, headers: { 'Content-Type': 'application/problem+json' } },
  );
}

interface Recorded {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

type Handler = (request: Recorded) => Response | undefined;

/** Routes fetches by method and path; every request is recorded for assertions. */
function mockApi(role: RoleKey, handlers: Handler[]): Recorded[] {
  const recorded: Recorded[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async (input: string, init: RequestInit = {}) => {
      const request: Recorded = {
        method: init.method ?? 'GET',
        url: input,
        headers: (init.headers ?? {}) as Record<string, string>,
        body: typeof init.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined,
      };
      recorded.push(request);
      if (input === '/api/v1/auth/session') {
        return json(sessionFor(role));
      }
      if (input === '/api/v1/clients/assignees') {
        return json({ assignees: [{ id: MANAGER_ID, displayName: 'Manager Person' }] });
      }
      for (const handler of handlers) {
        const response = handler(request);
        if (response !== undefined) {
          return response;
        }
      }
      return problem(500, 'INTERNAL_ERROR', `Unmocked ${request.method} ${input}`);
    }),
  );
  return recorded;
}

function at(path: string): void {
  window.history.replaceState({}, '', path);
}

describe('client list (TD-204)', () => {
  it('lists clients with masked identifiers and no serious accessibility violations', async () => {
    mockApi('manager', [
      (r) =>
        r.url.startsWith('/api/v1/clients?')
          ? json({ clients: [listItem(client())], nextCursor: null })
          : undefined,
    ]);
    at('/clients');
    const rendered = render(<App />);
    expect(await screen.findByRole('link', { name: 'Test Individual' })).toBeInTheDocument();
    expect(screen.getByText('•••••-••••567-1')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'New client' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Clients' })).toHaveAttribute('aria-current', 'page');
    const results = await axe(rendered.container);
    expect(
      results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical'),
    ).toEqual([]);
  });

  it('sends search and filters to the server and shows a no-results state', async () => {
    const recorded = mockApi('manager', [
      (r) =>
        r.url.startsWith('/api/v1/clients?') ? json({ clients: [], nextCursor: null }) : undefined,
    ]);
    at('/clients');
    render(<App />);
    await screen.findByText('No clients yet');
    fireEvent.change(screen.getByLabelText('Search'), { target: { value: 'traders' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    expect(await screen.findByText('No clients match these filters')).toBeInTheDocument();
    expect(
      Array.from(screen.getByLabelText<HTMLSelectElement>('Type').options).map(
        (option) => option.text,
      ),
    ).toEqual(['All types', 'Individual', 'AOP (Association of Persons)', 'Company']);
    fireEvent.change(screen.getByLabelText('Type'), { target: { value: 'aop' } });
    await waitFor(() => {
      const last = recorded.filter((r) => r.url.startsWith('/api/v1/clients?')).at(-1);
      expect(last?.url).toContain('q=traders');
      expect(last?.url).toContain('type=aop');
      expect(last?.url).toContain('state=active');
    });
    fireEvent.click(screen.getByRole('button', { name: 'clear all filters' }));
    expect(await screen.findByText('No clients yet')).toBeInTheDocument();
  });

  it('loads the next page with the cursor', async () => {
    const recorded = mockApi('manager', [
      (r) => {
        if (!r.url.startsWith('/api/v1/clients?')) return undefined;
        return r.url.includes('cursor=')
          ? json({
              clients: [
                listItem(
                  client({
                    id: '0198a000-0000-7000-8000-0000000000c2',
                    displayName: 'Second Client',
                    clientCode: 'CL-00002',
                  }),
                ),
              ],
              nextCursor: null,
            })
          : json({ clients: [listItem(client())], nextCursor: 'next-page' });
      },
    ]);
    at('/clients');
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Load more clients' }));
    expect(await screen.findByRole('link', { name: 'Second Client' })).toBeInTheDocument();
    expect(recorded.some((r) => r.url.includes('cursor=next-page'))).toBe(true);
    expect(screen.queryByRole('button', { name: 'Load more clients' })).not.toBeInTheDocument();
  });

  it('tells consultants they see only assigned clients and hides creation', async () => {
    mockApi('consultant', [
      (r) =>
        r.url.startsWith('/api/v1/clients?') ? json({ clients: [], nextCursor: null }) : undefined,
    ]);
    at('/clients');
    render(<App />);
    expect(await screen.findByText(/assigned to you as manager/u)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'New client' })).not.toBeInTheDocument();
  });
});

describe('create client (TD-201, TD-202, TD-205)', () => {
  it('shows field-level validation without calling the API', async () => {
    const recorded = mockApi('manager', []);
    at('/clients/new');
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Check and create client' }));
    const legalName = await screen.findByLabelText('Legal name (required)');
    expect(legalName).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByLabelText('CNIC (required)')).toHaveAttribute('aria-invalid', 'true');
    expect(legalName).toHaveFocus();
    expect(recorded.filter((r) => r.method === 'POST')).toEqual([]);
  });

  it('switches required identifier by type', async () => {
    mockApi('manager', []);
    at('/clients/new');
    render(<App />);
    const type = await screen.findByLabelText<HTMLSelectElement>('Client type');
    expect(Array.from(type.options).map((option) => option.text)).toEqual([
      'Individual',
      'AOP (Association of Persons)',
      'Company',
    ]);
    for (const value of ['aop', 'company']) {
      fireEvent.change(type, { target: { value } });
      expect(type.value).toBe(value);
      expect(screen.queryByLabelText('CNIC (required)')).not.toBeInTheDocument();
      expect(screen.getByLabelText('NTN (required)')).toBeInTheDocument();
    }
    fireEvent.change(type, { target: { value: 'individual' } });
    expect(screen.getByLabelText('CNIC (required)')).toBeInTheDocument();
  });

  function fillIndividual(): void {
    fireEvent.change(screen.getByLabelText('Legal name (required)'), {
      target: { value: 'New Individual' },
    });
    fireEvent.change(screen.getByLabelText('CNIC (required)'), {
      target: { value: '42101-7654321-9' },
    });
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Self' } });
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'one@example.test' } });
  }

  it('requires a reason to override a duplicate warning and sends it', async () => {
    const recorded = mockApi('manager', [
      (r) =>
        r.url === '/api/v1/clients/duplicate-check'
          ? json({
              blocking: [],
              warnings: [
                {
                  clientId: CLIENT_ID,
                  clientCode: 'CL-00001',
                  displayName: 'Test Individual',
                  state: 'active',
                  reasons: ['email'],
                },
              ],
            })
          : undefined,
      (r) =>
        r.url === '/api/v1/clients' && r.method === 'POST'
          ? json(client({ id: '0198a000-0000-7000-8000-0000000000c9' }), 201)
          : undefined,
      (r) =>
        r.url.startsWith('/api/v1/clients/0198a000-0000-7000-8000-0000000000c9')
          ? r.url.includes('/activity')
            ? json({ events: [], nextCursor: null })
            : json(client({ id: '0198a000-0000-7000-8000-0000000000c9' }))
          : undefined,
    ]);
    at('/clients/new');
    const rendered = render(<App />);
    await screen.findByLabelText('Legal name (required)');
    fillIndividual();
    fireEvent.click(screen.getByRole('button', { name: 'Check and create client' }));
    expect(
      await screen.findByRole('heading', { name: 'This client may already exist' }),
    ).toHaveFocus();
    expect(screen.getByText(/same email/u)).toBeInTheDocument();
    const results = await axe(rendered.container);
    expect(
      results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical'),
    ).toEqual([]);

    fireEvent.click(screen.getByRole('button', { name: 'Create anyway' }));
    expect(
      await screen.findByLabelText('Reason for creating a separate client (required)'),
    ).toHaveAttribute('aria-invalid', 'true');
    expect(recorded.filter((r) => r.url === '/api/v1/clients' && r.method === 'POST')).toEqual([]);

    fireEvent.change(screen.getByLabelText('Reason for creating a separate client (required)'), {
      target: { value: 'Spouses share a household email.' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create anyway' }));
    expect(await screen.findByText('Client created.')).toBeInTheDocument();
    const created = recorded.find((r) => r.url === '/api/v1/clients' && r.method === 'POST');
    expect(created?.body).toMatchObject({
      type: 'individual',
      cnic: '42101-7654321-9',
      duplicateOverrideReason: 'Spouses share a household email.',
    });
  });

  it('blocks an exact identifier duplicate with no override', async () => {
    mockApi('manager', [
      (r) =>
        r.url === '/api/v1/clients/duplicate-check'
          ? json({
              blocking: [
                {
                  clientId: CLIENT_ID,
                  clientCode: 'CL-00001',
                  displayName: 'Test Individual',
                  state: 'archived',
                  reasons: ['cnic'],
                },
              ],
              warnings: [],
            })
          : undefined,
    ]);
    at('/clients/new');
    render(<App />);
    await screen.findByLabelText('Legal name (required)');
    fillIndividual();
    fireEvent.click(screen.getByRole('button', { name: 'Check and create client' }));
    expect(
      await screen.findByRole('heading', { name: 'This client already exists' }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('link', { name: /Test Individual \(CL-00001/u }).closest('li'),
    ).toHaveTextContent('same CNIC (closed)');
    expect(screen.queryByRole('button', { name: 'Create anyway' })).not.toBeInTheDocument();
  });

  it('denies the create page to roles without clients.manage', async () => {
    mockApi('read_only', []);
    at('/clients/new');
    render(<App />);
    expect(
      await screen.findByRole('heading', { name: 'You do not have permission' }),
    ).toBeInTheDocument();
  });
});

describe('edit client conflicts (TD-203)', () => {
  it('preserves unsaved input and shows it beside the latest saved version', async () => {
    let getCount = 0;
    const recorded = mockApi('manager', [
      (r) => {
        if (r.url === `/api/v1/clients/${CLIENT_ID}` && r.method === 'GET') {
          getCount += 1;
          return json(
            getCount === 1
              ? client()
              : client({
                  legalName: 'Colleague Saved Name',
                  displayName: 'Colleague Saved Name',
                  version: 2,
                }),
          );
        }
        if (r.url === `/api/v1/clients/${CLIENT_ID}` && r.method === 'PATCH') {
          return r.headers['If-Match'] === '"1"'
            ? problem(412, 'PRECONDITION_FAILED', 'This client changed since you loaded it.')
            : json(client({ legalName: 'My Unsaved Name', version: 3 }));
        }
        if (r.url.startsWith(`/api/v1/clients/${CLIENT_ID}/activity`)) {
          return json({ events: [], nextCursor: null });
        }
        return undefined;
      },
    ]);
    at(`/clients/${CLIENT_ID}/edit`);
    const rendered = render(<App />);
    const legalName = await screen.findByLabelText('Legal name (required)');
    expect(screen.getByLabelText('CNIC')).toHaveValue('');
    expect(screen.getByText(/Stored as •••••-••••567-1/u)).toBeInTheDocument();
    fireEvent.change(legalName, { target: { value: 'My Unsaved Name' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    const heading = await screen.findByRole('heading', { name: 'Someone else saved this client' });
    expect(heading).toHaveFocus();
    const table = screen.getByRole('table', {
      name: 'Your unsaved input compared with the latest saved version',
    });
    const row = within(table).getByRole('row', { name: /Legal name/u });
    expect(row).toHaveTextContent('My Unsaved Name');
    expect(row).toHaveTextContent('Colleague Saved Name');
    expect(row).toHaveTextContent('Differs');
    expect(screen.getByLabelText('Legal name (required)')).toHaveValue('My Unsaved Name');
    const results = await axe(rendered.container);
    expect(
      results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical'),
    ).toEqual([]);

    fireEvent.click(screen.getByRole('button', { name: 'Save my changes over the latest' }));
    expect(await screen.findByText('Client saved.')).toBeInTheDocument();
    const patches = recorded.filter((r) => r.method === 'PATCH');
    expect(patches.map((r) => r.headers['If-Match'])).toEqual(['"1"', '"2"']);
    expect(patches[1]?.body).not.toHaveProperty('cnic');
  });

  it('can discard unsaved input in favour of the latest version', async () => {
    let getCount = 0;
    mockApi('manager', [
      (r) => {
        if (r.url === `/api/v1/clients/${CLIENT_ID}` && r.method === 'GET') {
          getCount += 1;
          return json(
            getCount === 1 ? client() : client({ legalName: 'Colleague Saved Name', version: 2 }),
          );
        }
        if (r.method === 'PATCH') {
          return problem(412, 'PRECONDITION_FAILED', 'Stale.');
        }
        return undefined;
      },
    ]);
    at(`/clients/${CLIENT_ID}/edit`);
    render(<App />);
    fireEvent.change(await screen.findByLabelText('Legal name (required)'), {
      target: { value: 'My Unsaved Name' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    fireEvent.click(
      await screen.findByRole('button', { name: 'Discard my changes and use the latest' }),
    );
    expect(screen.getByLabelText('Legal name (required)')).toHaveValue('Colleague Saved Name');
  });
});

describe('client detail, archive, and activity (TD-202, TD-206)', () => {
  function detailHandlers(current: { value: Client }): Handler[] {
    return [
      (r) => {
        if (r.url.startsWith(`/api/v1/clients/${CLIENT_ID}/activity`)) {
          return json({
            events: [
              {
                id: '0198a000-0000-7000-8000-0000000000e1',
                occurredAt: NOW,
                action: 'client.updated',
                actor: { id: MANAGER_ID, displayName: 'Manager Person' },
                changedFields: ['cnic', 'notes'],
                cnicMasked: '•••••-••••567-1',
                ntnMasked: null,
                overrideReason: null,
                closedOn: null,
                remarks: null,
              },
            ],
            nextCursor: null,
          });
        }
        if (r.url === `/api/v1/clients/${CLIENT_ID}/archive` && r.method === 'POST') {
          const body = r.body as { closedOn: string; closingRemarks: string };
          current.value = client({
            state: 'archived',
            archivedAt: NOW,
            closedOn: body.closedOn,
            closingRemarks: body.closingRemarks,
            version: 2,
          });
          return json(current.value);
        }
        if (r.url === `/api/v1/clients/${CLIENT_ID}/restore` && r.method === 'POST') {
          current.value = client({ version: 3 });
          return json(current.value);
        }
        if (r.url === `/api/v1/clients/${CLIENT_ID}`) {
          return json(current.value);
        }
        return undefined;
      },
    ];
  }

  it('shows summary, contacts, assignment, and masked activity', async () => {
    mockApi('read_only', detailHandlers({ value: client() }));
    at(`/clients/${CLIENT_ID}`);
    const rendered = render(<App />);
    expect(
      await screen.findByRole('heading', { name: 'Test Individual', level: 1 }),
    ).toBeInTheDocument();
    expect(screen.getAllByText('Manager Person').length).toBeGreaterThan(0);
    expect(screen.getByRole('link', { name: 'one@example.test' })).toBeInTheDocument();
    expect(screen.getByText('Changed: CNIC, Notes')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Close client' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Edit' })).not.toBeInTheDocument();
    const results = await axe(rendered.container);
    expect(
      results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical'),
    ).toEqual([]);
  });

  it('shows the onboarding date and remarks', async () => {
    mockApi(
      'read_only',
      detailHandlers({
        value: client({ onboardedOn: '2025-04-01', onboardingRemarks: 'Referred by a partner.' }),
      }),
    );
    at(`/clients/${CLIENT_ID}`);
    render(<App />);
    await screen.findByRole('heading', { name: 'Test Individual', level: 1 });
    expect(screen.getByText('Onboarded on')).toBeInTheDocument();
    expect(screen.getByText('Referred by a partner.')).toBeInTheDocument();
    expect(screen.queryByText('Closed on')).not.toBeInTheDocument();
  });

  it('closes only after the date and remarks are given, sending the version', async () => {
    const current = { value: client() };
    const recorded = mockApi('manager', detailHandlers(current));
    at(`/clients/${CLIENT_ID}`);
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Close client' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('no longer manages this client');
    const results = await axe(dialog);
    expect(
      results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical'),
    ).toEqual([]);
    expect(recorded.some((r) => r.url.endsWith('/archive'))).toBe(false);

    // Remarks are required and nothing is sent without them.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close client' }));
    expect(await within(dialog).findByText(/at least 5 characters/u)).toBeInTheDocument();
    expect(recorded.some((r) => r.url.endsWith('/archive'))).toBe(false);

    fireEvent.change(within(dialog).getByLabelText('Closing date'), {
      target: { value: '2025-12-31' },
    });
    fireEvent.change(within(dialog).getByLabelText('Closing remarks'), {
      target: { value: 'Client moved abroad.' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close client' }));
    expect(await screen.findByText('Client closed.')).toBeInTheDocument();
    const archive = recorded.find((r) => r.url.endsWith('/archive'));
    expect(archive?.headers['If-Match']).toBe('"1"');
    expect(archive?.body).toEqual({
      closedOn: '2025-12-31',
      closingRemarks: 'Client moved abroad.',
    });
    expect(screen.getByRole('button', { name: 'Reopen' })).toBeInTheDocument();
    expect(screen.getByText('Closing remarks')).toBeInTheDocument();
    expect(screen.getAllByText('Client moved abroad.').length).toBeGreaterThan(0);
    expect(screen.queryByRole('link', { name: 'Edit' })).not.toBeInTheDocument();
  });

  it('shows the server reason when a client with open cases cannot be closed', async () => {
    const current = { value: client() };
    mockApi('manager', [
      (r) =>
        r.url === `/api/v1/clients/${CLIENT_ID}/archive` && r.method === 'POST'
          ? problem(
              409,
              'CLIENT_HAS_OPEN_CASES',
              'This client has 2 open cases. Complete, cancel, or archive them before closing the client.',
            )
          : undefined,
      ...detailHandlers(current),
    ]);
    at(`/clients/${CLIENT_ID}`);
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Close client' }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.change(within(dialog).getByLabelText('Closing remarks'), {
      target: { value: 'Client moved abroad.' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close client' }));
    expect(await within(dialog).findByText(/2 open cases/u)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close client' })).toBeInTheDocument();
  });

  it('warns about unpaid invoices when closing but does not block it', async () => {
    const current = { value: client() };
    const recorded = mockApi('manager', [
      (r) =>
        r.url.startsWith('/api/v1/invoices?')
          ? json({
              invoices: [
                {
                  id: '0198a000-0000-7000-8000-0000000001a0',
                  invoiceNumber: 'INV-00001',
                  status: 'finalized',
                  paymentStatus: 'unpaid',
                  billingMode: 'individual',
                  currency: 'PKR',
                  client: { id: CLIENT_ID, clientCode: 'CL-00001', displayName: 'Test Individual' },
                  case: null,
                  issueDate: '2026-01-01',
                  dueDate: '2026-01-31',
                  subtotalMinor: 100_000,
                  discountMinor: 0,
                  totalMinor: 100_000,
                  paidMinor: 0,
                  outstandingMinor: 100_000,
                  pdfState: 'none',
                  createdAt: NOW,
                  updatedAt: NOW,
                  version: 1,
                },
              ],
              nextCursor: null,
            })
          : undefined,
      ...detailHandlers(current),
    ]);
    at(`/clients/${CLIENT_ID}`);
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Close client' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(await within(dialog).findByText(/unpaid invoices/u)).toBeInTheDocument();
    expect(
      recorded.some((r) => r.url.includes('balance=outstanding') && r.url.includes(CLIENT_ID)),
    ).toBe(true);
    fireEvent.change(within(dialog).getByLabelText('Closing remarks'), {
      target: { value: 'Client moved abroad.' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close client' }));
    expect(await screen.findByText('Client closed.')).toBeInTheDocument();
  });

  it('shows the conflict notice and reloads when the client changed before it was closed', async () => {
    const current = { value: client() };
    mockApi('manager', [
      (r) =>
        r.url === `/api/v1/clients/${CLIENT_ID}/archive` && r.method === 'POST'
          ? problem(412, 'PRECONDITION_FAILED', 'The record changed.')
          : undefined,
      ...detailHandlers(current),
    ]);
    at(`/clients/${CLIENT_ID}`);
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Close client' }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.change(within(dialog).getByLabelText('Closing remarks'), {
      target: { value: 'Client moved abroad.' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close client' }));
    expect(await screen.findByText('This client changed')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    });
  });

  it('shows "Not recorded" for a client closed before closing details existed', async () => {
    mockApi(
      'read_only',
      detailHandlers({
        value: client({ state: 'archived', archivedAt: NOW, closedOn: null, closingRemarks: null }),
      }),
    );
    at(`/clients/${CLIENT_ID}`);
    render(<App />);
    await screen.findByRole('heading', { name: 'Test Individual', level: 1 });
    expect(screen.getByText('Closed on')).toBeInTheDocument();
    expect(screen.getAllByText('Not recorded').length).toBeGreaterThanOrEqual(2);
  });

  it('reopens a closed client with a remark', async () => {
    const current = {
      value: client({
        state: 'archived',
        archivedAt: NOW,
        closedOn: '2025-12-31',
        closingRemarks: 'Client moved abroad.',
        version: 2,
      }),
    };
    const recorded = mockApi('manager', detailHandlers(current));
    at(`/clients/${CLIENT_ID}`);
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Reopen' }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reopen client' }));
    expect(await within(dialog).findByText(/at least 5 characters/u)).toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText('Reopening remark'), {
      target: { value: 'Client returned.' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reopen client' }));
    expect(await screen.findByText('Client reopened.')).toBeInTheDocument();
    const restore = recorded.find((r) => r.url.endsWith('/restore'));
    expect(restore?.headers['If-Match']).toBe('"2"');
    expect(restore?.body).toEqual({ remarks: 'Client returned.' });
    expect(screen.getByRole('button', { name: 'Close client' })).toBeInTheDocument();
  });

  it('shows the denial without revealing the record', async () => {
    mockApi('consultant', [
      (r) =>
        r.url.startsWith(`/api/v1/clients/${CLIENT_ID}`)
          ? problem(403, 'FORBIDDEN', 'You do not have permission to perform this action.')
          : undefined,
    ]);
    at(`/clients/${CLIENT_ID}`);
    render(<App />);
    expect(await screen.findByText('Access denied')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to clients' })).toBeInTheDocument();
  });
});

describe('client groups (TD-207)', () => {
  const HEAD_ID = '0198a000-0000-7000-8000-0000000000a1';
  const MEMBER_ID = '0198a000-0000-7000-8000-0000000000a2';
  const headRef = {
    id: HEAD_ID,
    clientCode: 'CL-00010',
    displayName: 'Group Head Trading',
    state: 'active' as const,
  };
  const memberRef = {
    id: MEMBER_ID,
    clientCode: 'CL-00011',
    displayName: 'Family Member',
    state: 'active' as const,
  };
  const head = client({
    id: HEAD_ID,
    clientCode: headRef.clientCode,
    legalName: headRef.displayName,
    displayName: headRef.displayName,
    groupMembers: [memberRef],
  });
  const member = client({
    id: MEMBER_ID,
    clientCode: memberRef.clientCode,
    legalName: memberRef.displayName,
    displayName: memberRef.displayName,
    parentClient: headRef,
  });

  it('shows the Group column and sends the Group filter to the server', async () => {
    const recorded = mockApi('manager', [
      (r) =>
        r.url.startsWith('/api/v1/clients?')
          ? json({
              clients: r.url.includes('grouping=heads')
                ? [listItem(head)]
                : [listItem(head), listItem(member), listItem(client())],
              nextCursor: null,
            })
          : undefined,
    ]);
    at('/clients');
    const rendered = render(<App />);
    expect(await screen.findByRole('link', { name: 'Group head · 1 member' })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Group' })).toBeInTheDocument();
    const partOf = screen.getByRole('link', { name: 'Part of Group Head Trading' });
    expect(partOf).toHaveAttribute('href', `/clients/${HEAD_ID}`);
    const results = await axe(rendered.container);
    expect(
      results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical'),
    ).toEqual([]);

    const groupFilter = screen.getByLabelText('Group');
    await within(groupFilter).findByRole('option', { name: 'Group Head Trading (CL-00010)' });
    fireEvent.change(groupFilter, { target: { value: HEAD_ID } });
    await waitFor(() => {
      const last = recorded
        .filter((r) => r.url.startsWith('/api/v1/clients?') && !r.url.includes('grouping='))
        .at(-1);
      expect(last?.url).toContain(`group=${HEAD_ID}`);
    });
  });

  it('shows "Part of" on a member and the group members on a head', async () => {
    mockApi('read_only', [
      (r) => {
        if (r.url.includes('/activity')) return json({ events: [], nextCursor: null });
        if (r.url === `/api/v1/clients/${MEMBER_ID}`) return json(member);
        if (r.url === `/api/v1/clients/${HEAD_ID}`) return json(head);
        return undefined;
      },
    ]);
    at(`/clients/${MEMBER_ID}`);
    const rendered = render(<App />);
    expect(await screen.findByText('Part of')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Group Head Trading' })).toHaveAttribute(
      'href',
      `/clients/${HEAD_ID}`,
    );
    expect(screen.queryByRole('heading', { name: 'Group members' })).not.toBeInTheDocument();
    const results = await axe(rendered.container);
    expect(
      results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical'),
    ).toEqual([]);
    cleanup();

    at(`/clients/${HEAD_ID}`);
    const headPage = render(<App />);
    expect(await screen.findByRole('heading', { name: 'Group members' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Family Member' })).toHaveAttribute(
      'href',
      `/clients/${MEMBER_ID}`,
    );
    expect(screen.getByRole('link', { name: 'Group cases' })).toHaveAttribute(
      'href',
      `/cases?group=${HEAD_ID}`,
    );
    expect(screen.getByRole('link', { name: 'Group billing' })).toHaveAttribute(
      'href',
      `/invoices?group=${HEAD_ID}`,
    );
    const headResults = await axe(headPage.container);
    expect(
      headResults.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical'),
    ).toEqual([]);
  });

  it('sends the parent client on create', async () => {
    const recorded = mockApi('manager', [
      (r) =>
        r.url.startsWith('/api/v1/clients?')
          ? json({ clients: [listItem(head)], nextCursor: null })
          : undefined,
      (r) =>
        r.url === '/api/v1/clients/duplicate-check'
          ? json({ blocking: [], warnings: [] })
          : undefined,
      (r) => (r.url === '/api/v1/clients' && r.method === 'POST' ? json(member, 201) : undefined),
      (r) =>
        r.url.startsWith(`/api/v1/clients/${MEMBER_ID}`)
          ? r.url.includes('/activity')
            ? json({ events: [], nextCursor: null })
            : json(member)
          : undefined,
    ]);
    at('/clients/new');
    render(<App />);
    const parent = await screen.findByLabelText('Parent client');
    await within(parent).findByRole('option', { name: 'Group Head Trading (CL-00010)' });
    fireEvent.change(screen.getByLabelText('Legal name (required)'), {
      target: { value: 'Family Member' },
    });
    fireEvent.change(screen.getByLabelText('CNIC (required)'), {
      target: { value: '42101-7654321-9' },
    });
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Self' } });
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'one@example.test' } });
    fireEvent.change(parent, { target: { value: HEAD_ID } });
    fireEvent.click(screen.getByRole('button', { name: 'Check and create client' }));
    expect(await screen.findByText('Client created.')).toBeInTheDocument();
    const created = recorded.find((r) => r.url === '/api/v1/clients' && r.method === 'POST');
    expect(created?.body).toMatchObject({ parentClientId: HEAD_ID });
  });

  it('sends the onboarding date and remarks on create and defaults the date to today', async () => {
    const recorded = mockApi('manager', [
      (r) =>
        r.url.startsWith('/api/v1/clients?') ? json({ clients: [], nextCursor: null }) : undefined,
      (r) =>
        r.url === '/api/v1/clients/duplicate-check'
          ? json({ blocking: [], warnings: [] })
          : undefined,
      (r) => (r.url === '/api/v1/clients' && r.method === 'POST' ? json(member, 201) : undefined),
      (r) =>
        r.url.startsWith(`/api/v1/clients/${MEMBER_ID}`)
          ? r.url.includes('/activity')
            ? json({ events: [], nextCursor: null })
            : json(member)
          : undefined,
    ]);
    at('/clients/new');
    render(<App />);
    const date = await screen.findByLabelText('Onboarding date');
    expect((date as HTMLInputElement).value).toMatch(/^\d{4}-\d{2}-\d{2}$/u);
    fireEvent.change(date, { target: { value: '2025-03-15' } });
    fireEvent.change(screen.getByLabelText('Onboarding remarks'), {
      target: { value: 'Referred by a partner.' },
    });
    fireEvent.change(screen.getByLabelText('Legal name (required)'), {
      target: { value: 'Family Member' },
    });
    fireEvent.change(screen.getByLabelText('CNIC (required)'), {
      target: { value: '42101-7654321-9' },
    });
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Self' } });
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'one@example.test' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check and create client' }));
    expect(await screen.findByText('Client created.')).toBeInTheDocument();
    const created = recorded.find((r) => r.url === '/api/v1/clients' && r.method === 'POST');
    expect(created?.body).toMatchObject({
      onboardedOn: '2025-03-15',
      onboardingRemarks: 'Referred by a partner.',
    });
  });

  it('shows the onboarded date and closed status in the list, and filters closed clients', async () => {
    const closed = client({
      id: MEMBER_ID,
      clientCode: 'CL-00011',
      legalName: 'Former Client',
      displayName: 'Former Client',
      state: 'archived',
      archivedAt: NOW,
      closedOn: '2025-12-31',
      closingRemarks: 'Moved abroad.',
    });
    const recorded = mockApi('manager', [
      (r) =>
        r.url.startsWith('/api/v1/clients?')
          ? json({ clients: [listItem(closed), listItem(client())], nextCursor: null })
          : undefined,
    ]);
    at('/clients?state=all');
    render(<App />);
    expect(await screen.findByRole('link', { name: 'Former Client' })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Onboarded' })).toBeInTheDocument();
    expect(within(screen.getByRole('table')).getByText('Closed')).toBeInTheDocument();
    expect(screen.getByLabelText('Status')).toHaveTextContent('Active and closed');
    expect(recorded.some((r) => r.url.includes('state=all'))).toBe(true);
  });

  it('sends the parent only when it changes and shows a group rule error on the field', async () => {
    const recorded = mockApi('manager', [
      (r) =>
        r.url.startsWith('/api/v1/clients?')
          ? json({ clients: [listItem(head), listItem(client())], nextCursor: null })
          : undefined,
      (r) => {
        if (r.url === `/api/v1/clients/${MEMBER_ID}` && r.method === 'GET') return json(member);
        if (r.url === `/api/v1/clients/${MEMBER_ID}` && r.method === 'PATCH') {
          const body = r.body as Record<string, unknown>;
          if (body['parentClientId'] === CLIENT_ID) {
            return new Response(
              JSON.stringify({
                type: 'https://taxdesk.app/problems/client_group_invalid',
                title: 'Error',
                status: 409,
                code: 'CLIENT_GROUP_INVALID',
                detail: 'This client is already part of a group, so it cannot be a parent client.',
                requestId: 'req-group',
                errors: [
                  {
                    field: 'parentClientId',
                    message:
                      'This client is already part of a group, so it cannot be a parent client.',
                  },
                ],
              }),
              { status: 409, headers: { 'Content-Type': 'application/problem+json' } },
            );
          }
          return json({ ...member, version: 2 });
        }
        if (r.url.includes('/activity')) return json({ events: [], nextCursor: null });
        return undefined;
      },
    ]);
    at(`/clients/${MEMBER_ID}/edit`);
    const rendered = render(<App />);
    const parent = await screen.findByLabelText('Parent client');
    expect(parent).toHaveValue(HEAD_ID);

    fireEvent.change(parent, { target: { value: CLIENT_ID } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => {
      expect(screen.getByLabelText('Parent client')).toHaveAttribute('aria-invalid', 'true');
    });
    const results = await axe(rendered.container);
    expect(
      results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical'),
    ).toEqual([]);

    fireEvent.change(parent, { target: { value: HEAD_ID } });
    fireEvent.change(screen.getByLabelText('Notes'), { target: { value: 'Edited notes.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByText('Client saved.')).toBeInTheDocument();
    const patches = recorded.filter((r) => r.method === 'PATCH');
    expect(patches[0]?.body).toMatchObject({ parentClientId: CLIENT_ID });
    expect(patches[1]?.body).not.toHaveProperty('parentClientId');
  });

  it('does not offer a parent to a client that heads a group', async () => {
    mockApi('manager', [
      (r) =>
        r.url.startsWith('/api/v1/clients?')
          ? json({ clients: [listItem(head), listItem(client())], nextCursor: null })
          : undefined,
      (r) => (r.url === `/api/v1/clients/${HEAD_ID}` ? json(head) : undefined),
    ]);
    at(`/clients/${HEAD_ID}/edit`);
    render(<App />);
    const parent = await screen.findByLabelText('Parent client');
    expect(parent).toBeDisabled();
    expect(screen.getByText(/heads a group of 1 client/u)).toBeInTheDocument();
    expect(
      within(parent).queryByRole('option', { name: 'Group Head Trading (CL-00010)' }),
    ).not.toBeInTheDocument();
  });
});

describe('client types and AOP members (TD-208)', () => {
  const AOP_ID = '0198a000-0000-7000-8000-0000000000c1';
  const FIRST_ID = '0198a000-0000-7000-8000-0000000000c2';
  const SECOND_ID = '0198a000-0000-7000-8000-0000000000c3';
  const firstRef = {
    id: FIRST_ID,
    clientCode: 'CL-00021',
    displayName: 'Partner One',
    state: 'active' as const,
  };
  const aopRef = {
    id: AOP_ID,
    clientCode: 'CL-00020',
    displayName: 'Synthetic Partners',
    state: 'active' as const,
  };
  const aop = client({
    id: AOP_ID,
    clientCode: aopRef.clientCode,
    type: 'aop',
    legalName: aopRef.displayName,
    displayName: aopRef.displayName,
    cnicMasked: null,
    ntnMasked: '•••4567-8',
    aopMembers: [{ ...firstRef, shareBasisPoints: 6000 }],
  });
  const first = client({
    id: FIRST_ID,
    clientCode: firstRef.clientCode,
    legalName: firstRef.displayName,
    displayName: firstRef.displayName,
    aopMemberships: [{ ...aopRef, state: 'archived', shareBasisPoints: 6000 }],
  });
  const second = client({
    id: SECOND_ID,
    clientCode: 'CL-00022',
    legalName: 'Partner Two',
    displayName: 'Partner Two',
  });

  it('shows an AOP’s members with shares and the share total warning', async () => {
    mockApi('manager', [
      (r) => {
        if (r.url.includes('/activity')) return json({ events: [], nextCursor: null });
        if (r.url === `/api/v1/clients/${AOP_ID}`) return json(aop);
        return undefined;
      },
    ]);
    at(`/clients/${AOP_ID}`);
    const rendered = render(<App />);
    const heading = await screen.findByRole('heading', { name: 'Members' });
    expect(screen.getByText('AOP')).toBeInTheDocument();
    const card = heading.closest<HTMLElement>('[data-slot="card"]')!;
    expect(within(card).getByRole('link', { name: 'Partner One' })).toHaveAttribute(
      'href',
      `/clients/${FIRST_ID}`,
    );
    // The member's share and the recorded total.
    expect(within(card).getAllByText('60%')).toHaveLength(2);
    expect(within(card).getByText(/do not add up to 100%/u)).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'AOPs' })).not.toBeInTheDocument();
    const results = await axe(rendered.container);
    expect(
      results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical'),
    ).toEqual([]);
  });

  it('shows an individual’s AOPs read-only, with archived AOPs badged', async () => {
    mockApi('read_only', [
      (r) => {
        if (r.url.includes('/activity')) return json({ events: [], nextCursor: null });
        if (r.url === `/api/v1/clients/${FIRST_ID}`) return json(first);
        return undefined;
      },
    ]);
    at(`/clients/${FIRST_ID}`);
    const rendered = render(<App />);
    const heading = await screen.findByRole('heading', { name: 'AOPs' });
    const card = heading.closest<HTMLElement>('[data-slot="card"]')!;
    expect(within(card).getByRole('link', { name: 'Synthetic Partners' })).toHaveAttribute(
      'href',
      `/clients/${AOP_ID}`,
    );
    expect(within(card).getByText('Closed')).toBeInTheDocument();
    expect(within(card).queryByRole('button')).not.toBeInTheDocument();
    const results = await axe(rendered.container);
    expect(
      results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical'),
    ).toEqual([]);
  });

  it('adds a member with a share, warns on the total, and sends the list only when it changes', async () => {
    const recorded = mockApi('manager', [
      (r) => {
        if (r.url.startsWith('/api/v1/clients?') && r.url.includes('type=individual')) {
          return json({ clients: [listItem(first), listItem(second)], nextCursor: null });
        }
        if (r.url.startsWith('/api/v1/clients?')) return json({ clients: [], nextCursor: null });
        if (r.url === `/api/v1/clients/${AOP_ID}` && r.method === 'GET') return json(aop);
        if (r.url === `/api/v1/clients/${AOP_ID}` && r.method === 'PATCH') {
          return json({ ...aop, version: 2 });
        }
        if (r.url.includes('/activity')) return json({ events: [], nextCursor: null });
        return undefined;
      },
    ]);
    at(`/clients/${AOP_ID}/edit`);
    const rendered = render(<App />);
    expect(await screen.findByLabelText('Share (%) for Partner One')).toHaveValue('60');
    // An unchanged member list is not sent.
    fireEvent.change(screen.getByLabelText('Notes'), { target: { value: 'Edited notes.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByText('Client saved.')).toBeInTheDocument();
    expect(recorded.find((r) => r.method === 'PATCH')?.body).not.toHaveProperty('members');

    at(`/clients/${AOP_ID}/edit`);
    rendered.unmount();
    const again = render(<App />);
    await screen.findByLabelText('Share (%) for Partner One');
    fireEvent.change(screen.getByLabelText('Find an individual client to add'), {
      target: { value: 'partner' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    expect(await screen.findByRole('button', { name: 'Added' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Add Partner Two' }));
    const searchRequest = recorded.find((r) => r.url.includes('type=individual'));
    expect(searchRequest?.url).toContain('state=active');

    fireEvent.change(screen.getByLabelText('Share (%) for Partner Two'), {
      target: { value: '12.345' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => {
      expect(screen.getByLabelText('Share (%) for Partner Two')).toHaveAttribute(
        'aria-invalid',
        'true',
      );
    });
    expect(recorded.filter((r) => r.method === 'PATCH')).toHaveLength(1);

    fireEvent.change(screen.getByLabelText('Share (%) for Partner Two'), {
      target: { value: '30' },
    });
    expect(screen.getByText(/add up to 90%, not 100%/u)).toBeInTheDocument();
    const results = await axe(again.container);
    expect(
      results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical'),
    ).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByText('Client saved.')).toBeInTheDocument();
    expect(recorded.filter((r) => r.method === 'PATCH')[1]?.body).toMatchObject({
      type: 'aop',
      members: [
        { clientId: FIRST_ID, shareBasisPoints: 6000 },
        { clientId: SECOND_ID, shareBasisPoints: 3000 },
      ],
    });
  });

  it('shows a member rule error from the server on the member list', async () => {
    mockApi('manager', [
      (r) => {
        if (r.url.startsWith('/api/v1/clients?')) return json({ clients: [], nextCursor: null });
        if (r.url === `/api/v1/clients/${AOP_ID}` && r.method === 'GET') return json(aop);
        if (r.url === `/api/v1/clients/${AOP_ID}` && r.method === 'PATCH') {
          return new Response(
            JSON.stringify({
              type: 'https://taxdesk.app/problems/client_aop_members_invalid',
              title: 'Error',
              status: 409,
              code: 'CLIENT_AOP_MEMBERS_INVALID',
              detail: 'CL-00021 is closed. Reopen it before adding it as an AOP member.',
              requestId: 'req-aop',
              errors: [
                {
                  field: 'members',
                  message: 'CL-00021 is closed. Reopen it before adding it as an AOP member.',
                },
              ],
            }),
            { status: 409, headers: { 'Content-Type': 'application/problem+json' } },
          );
        }
        return undefined;
      },
    ]);
    at(`/clients/${AOP_ID}/edit`);
    render(<App />);
    fireEvent.change(await screen.findByLabelText('Share (%) for Partner One'), {
      target: { value: '50' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => {
      expect(screen.getByLabelText('Find an individual client to add')).toHaveAttribute(
        'aria-invalid',
        'true',
      );
    });
    expect(screen.getAllByText(/Reopen it before adding it/u).length).toBeGreaterThan(0);
  });
});
