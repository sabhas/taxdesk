import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { axe } from 'vitest-axe';
import {
  permissionsForRoles,
  type ClientListItem,
  type CurrentSession,
  type FirmSettings,
  type RoleKey,
  type SalesTaxJobRun,
  type SalesTaxMapping,
  type ServiceType,
} from '@taxdesk/shared';
import { App } from '../App.js';

/**
 * Epic 10 screens: the client registration checkboxes, the month picker when
 * opening a monthly case, and the Firm settings card for the monthly job.
 * All names and identifiers are synthetic.
 */

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  window.history.replaceState({}, '', '/');
});

const USER_ID = '0198a000-0000-7000-8000-000000000001';
const CLIENT_ID = '0198a000-0000-7000-8000-0000000000c1';
const SERVICE_ID = '0198a000-0000-7000-8000-0000000000e1';
const ANNUAL_ID = '0198a000-0000-7000-8000-0000000000e2';
const RUN_ID = '0198a000-0000-7000-8000-0000000000f1';
const NOW = '2026-12-02T05:00:00.000Z';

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
      idleExpiresAt: '2026-12-02T05:30:00.000Z',
      absoluteExpiresAt: '2026-12-02T17:00:00.000Z',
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
      if (input === '/api/v1/auth/session') return json(sessionFor(role));
      for (const handler of handlers) {
        const response = handler(request);
        if (response !== undefined) return response;
      }
      return problem(500, 'INTERNAL_ERROR', `Unmocked ${request.method} ${input}`);
    }),
  );
  return recorded;
}

function at(path: string): void {
  window.history.replaceState({}, '', path);
}

async function noSeriousViolations(container: HTMLElement): Promise<void> {
  const results = await axe(container);
  expect(
    results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical'),
  ).toEqual([]);
}

function service(overrides: Partial<ServiceType> = {}): ServiceType {
  return {
    id: SERVICE_ID,
    name: 'Sales Tax - STR Original',
    description: '',
    defaultFeeMinor: 500_000,
    defaultDeadlineOffsetDays: 30,
    duplicateCasePolicy: 'block',
    filingFrequency: 'monthly',
    monthlyDueDay: 18,
    category: { id: '0198a000-0000-7000-8000-0000000000a1', name: 'Sales Tax', sortOrder: 20 },
    workflowTemplate: {
      id: '0198a000-0000-7000-8000-0000000000a2',
      name: 'Monthly return',
      publishedVersionNumber: 1,
    },
    state: 'active',
    archivedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    version: 1,
    ...overrides,
  };
}

const clientItem: ClientListItem = {
  id: CLIENT_ID,
  clientCode: 'CL-00001',
  type: 'company',
  legalName: 'Synthetic Traders (Pvt.) Ltd.',
  displayName: 'Synthetic Traders',
  cnicMasked: null,
  ntnMasked: '•••••01-1',
  primaryContact: null,
  assignedManager: null,
  parentClient: null,
  memberCount: 0,
  registeredForGst: true,
  registeredForPst: false,
  onboardedOn: '2025-04-01',
  state: 'active',
  closedOn: null,
  updatedAt: NOW,
};

describe('client sales tax registration (TD-1004)', () => {
  it('lists GST and PST badges and sends the registration filter', async () => {
    const recorded = mockApi('manager', [
      (r) => (r.url === '/api/v1/clients/assignees' ? json({ assignees: [] }) : undefined),
      (r) =>
        r.url.startsWith('/api/v1/clients?')
          ? json({ clients: [clientItem], nextCursor: null })
          : undefined,
    ]);
    at('/clients');
    const rendered = render(<App />);
    await screen.findByRole('link', { name: 'Synthetic Traders' });
    expect(screen.getByTitle('Registered for GST (Sales Tax)')).toHaveTextContent('GST');
    fireEvent.change(screen.getByLabelText('Sales tax'), { target: { value: 'gst' } });
    await waitFor(() => {
      const last = recorded.filter((r) => r.url.startsWith('/api/v1/clients?')).at(-1);
      expect(last?.url).toContain('registration=gst');
    });
    await noSeriousViolations(rendered.container);
  });

  it('offers both checkboxes on the client form', async () => {
    mockApi('manager', [
      (r) => (r.url === '/api/v1/clients/assignees' ? json({ assignees: [] }) : undefined),
      (r) =>
        r.url.startsWith('/api/v1/clients?') ? json({ clients: [], nextCursor: null }) : undefined,
    ]);
    at('/clients/new');
    const rendered = render(<App />);
    const gst = await screen.findByRole('checkbox', { name: /Registered for GST/u });
    const pst = screen.getByRole('checkbox', { name: /Registered for PST/u });
    expect(gst).not.toBeChecked();
    expect(pst).not.toBeChecked();
    fireEvent.click(gst);
    expect(gst).toBeChecked();
    expect(screen.getByText(/opened automatically on the 1st of each/u)).toBeInTheDocument();
    await noSeriousViolations(rendered.container);
  });
});

describe('the cases list period column (TD-1003)', () => {
  it('shows the month in a Period column and marks automatic cases', async () => {
    const base = {
      client: { id: CLIENT_ID, clientCode: 'CL-00001', displayName: 'Synthetic Traders' },
      status: { key: 'intake', name: 'Intake', kind: 'open' },
      dueDate: '2026-12-18',
      urgency: null,
      primaryConsultant: null,
      reviewer: null,
      state: 'active',
      updatedAt: NOW,
    };
    mockApi('manager', [
      (r) =>
        r.url.startsWith('/api/v1/service-types') ? json({ serviceTypes: [service()] }) : undefined,
      (r) =>
        r.url.startsWith('/api/v1/service-categories?')
          ? json({ serviceCategories: [] })
          : undefined,
      (r) => (r.url === '/api/v1/cases/assignees' ? json({ assignees: [] }) : undefined),
      (r) =>
        r.url.startsWith('/api/v1/cases/queue-counts')
          ? json({ my: 0, team: 2, unassigned: 2, due_soon: 0, overdue: 0 })
          : undefined,
      (r) =>
        r.url.startsWith('/api/v1/cases?')
          ? json({
              cases: [
                {
                  ...base,
                  id: '0198a000-0000-7000-8000-0000000000d1',
                  caseCode: 'TC-00001',
                  serviceName: 'Sales Tax - STR Original',
                  taxYear: 2027,
                  taxPeriod: '2026-11',
                  openedAutomatically: true,
                },
                {
                  ...base,
                  id: '0198a000-0000-7000-8000-0000000000d2',
                  caseCode: 'TC-00002',
                  serviceName: 'Income tax return',
                  taxYear: 2026,
                  taxPeriod: null,
                  openedAutomatically: false,
                },
              ],
              nextCursor: null,
              total: 2,
            })
          : undefined,
    ]);
    at('/cases?view=team');
    const rendered = render(<App />);
    await screen.findByRole('link', { name: 'TC-00001' });
    const headers = screen.getAllByRole('columnheader').map((cell) => cell.textContent);
    expect(headers.slice(0, 4)).toEqual(['Case', 'Client', 'Service', 'Period']);
    const rows = screen.getAllByRole('row');
    const monthly = rows.find((row) => within(row).queryByText('TC-00001') !== null)!;
    expect(within(monthly).getAllByRole('cell')[3]).toHaveTextContent('Nov 2026');
    expect(within(monthly).getByText('Automatic')).toBeInTheDocument();
    const annual = rows.find((row) => within(row).queryByText('TC-00002') !== null)!;
    expect(within(annual).getAllByRole('cell')[3]).toHaveTextContent('Tax year 2026');
    await noSeriousViolations(rendered.container);
  });
});

describe('opening a monthly case (TD-1003)', () => {
  it('asks for the month, shows the tax year, prefills the due date, and sends the period', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(NOW));
    const recorded = mockApi('manager', [
      (r) =>
        r.url.startsWith('/api/v1/clients?')
          ? json({ clients: [clientItem], nextCursor: null })
          : undefined,
      (r) =>
        r.url.startsWith('/api/v1/service-types')
          ? json({
              serviceTypes: [
                service(),
                service({
                  id: ANNUAL_ID,
                  name: 'Income tax return',
                  filingFrequency: 'annual',
                  monthlyDueDay: null,
                  duplicateCasePolicy: 'warn',
                }),
              ],
            })
          : undefined,
      (r) =>
        r.url === '/api/v1/cases/assignees'
          ? json({ assignees: [{ id: USER_ID, displayName: 'Test Person' }] })
          : undefined,
      (r) =>
        r.url === '/api/v1/cases' && r.method === 'POST'
          ? problem(409, 'CASE_DUPLICATE_BLOCKED', 'A case for Nov 2026 already exists.')
          : undefined,
    ]);
    at('/cases/new');
    const rendered = render(<App />);
    const serviceSelect = await screen.findByLabelText('Service');
    await within(serviceSelect).findByRole('option', { name: 'Sales Tax - STR Original' });
    expect(screen.getByLabelText('Tax year')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Client'), { target: { value: CLIENT_ID } });
    fireEvent.change(serviceSelect, { target: { value: SERVICE_ID } });
    const month = screen.getByLabelText('Tax period (month)');
    expect(month).toHaveValue('2026-11');
    expect(screen.queryByLabelText('Tax year')).not.toBeInTheDocument();
    expect(screen.getByText('Nov 2026 is in tax year 2027.')).toBeInTheDocument();
    expect(screen.getByLabelText('Due date')).toHaveValue('2026-12-18');

    fireEvent.change(month, { target: { value: '2026-10' } });
    expect(screen.getByLabelText('Due date')).toHaveValue('2026-11-18');
    await noSeriousViolations(rendered.container);

    fireEvent.click(screen.getByRole('button', { name: 'Open case' }));
    await screen.findByText('A case for Nov 2026 already exists.');
    const sent = recorded.find((r) => r.url === '/api/v1/cases' && r.method === 'POST');
    expect(sent?.body).toMatchObject({ taxPeriod: '2026-10', dueDate: '2026-11-18' });
    expect(sent?.body).not.toHaveProperty('taxYear');
  });
});

describe('monthly sales tax settings (TD-1005, TD-1007)', () => {
  const firm: FirmSettings = {
    id: '0198a000-0000-7000-8000-0000000000b1',
    firmName: 'Synthetic Firm',
    timezone: 'Asia/Karachi',
    currency: 'PKR',
    invoicePrefix: 'INV',
    receiptPrefix: 'RCP',
    documentMaxUploadBytes: 250 * 1024 * 1024,
    dueSoonDays: 7,
    logo: null,
    createdAt: NOW,
    updatedAt: NOW,
    version: 1,
  };

  const mapping = (version: number, pst: string | null): SalesTaxMapping => ({
    entries: [
      {
        registration: 'gst',
        service: {
          id: SERVICE_ID,
          name: 'Sales Tax - STR Original',
          filingFrequency: 'monthly',
          state: 'active',
        },
        warning: null,
      },
      {
        registration: 'pst',
        service:
          pst === null
            ? null
            : {
                id: pst,
                name: 'Sales Tax on Services - PSTR',
                filingFrequency: 'monthly',
                state: 'active',
              },
        warning:
          pst === null
            ? 'No service is chosen, so no monthly cases are opened for PST-registered clients.'
            : null,
      },
    ],
    updatedAt: NOW,
    version,
  });

  const run: SalesTaxJobRun = {
    id: RUN_ID,
    trigger: 'manual',
    period: '2026-11',
    status: 'succeeded',
    startedAt: NOW,
    finishedAt: NOW,
    createdCount: 3,
    skippedCount: 1,
    failedCount: 0,
    details: [],
    requestedBy: { id: USER_ID, displayName: 'Test Person' },
  };

  function handlers(runs: SalesTaxJobRun[], stale: boolean): Handler[] {
    const pstService = service({
      id: '0198a000-0000-7000-8000-0000000000e3',
      name: 'Sales Tax on Services - PSTR',
    });
    return [
      (r) => (r.url === '/api/v1/firm/settings' ? json(firm) : undefined),
      (r) =>
        r.url === '/api/v1/firm/sales-tax/mapping'
          ? r.method === 'PUT'
            ? json(mapping(2, pstService.id))
            : json(mapping(1, null))
          : undefined,
      (r) =>
        r.url === '/api/v1/firm/sales-tax/runs'
          ? r.method === 'POST'
            ? json(run, 201)
            : json({ runs, lastSucceededAt: runs.length === 0 ? null : NOW, stale })
          : undefined,
      (r) =>
        r.url.startsWith('/api/v1/service-types')
          ? json({ serviceTypes: [service(), pstService] })
          : undefined,
    ];
  }

  it('warns when the job has not run, saves the mapping with If-Match, and runs it now', async () => {
    const recorded = mockApi('administrator', handlers([], true));
    at('/firm-settings');
    const rendered = render(<App />);
    expect(
      await screen.findByText(/The monthly job has not completed a run yet/u),
    ).toBeInTheDocument();
    expect(screen.getByText('No runs yet.')).toBeInTheDocument();
    const pst = screen.getByLabelText(/Service opened for clients registered for PST/u);
    expect(screen.getByText(/no monthly cases are opened for PST-registered/u)).toBeInTheDocument();
    await noSeriousViolations(rendered.container);

    fireEvent.change(pst, { target: { value: '0198a000-0000-7000-8000-0000000000e3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save services' }));
    expect(await screen.findByText('Monthly return services saved.')).toBeInTheDocument();
    const put = recorded.find((r) => r.method === 'PUT');
    expect(put?.headers['If-Match']).toBe('"1"');
    expect(put?.body).toEqual({
      gstServiceTypeId: SERVICE_ID,
      pstServiceTypeId: '0198a000-0000-7000-8000-0000000000e3',
    });

    fireEvent.click(screen.getByRole('button', { name: 'Run now' }));
    expect(
      await screen.findByText('Run for Nov 2026 finished: 3 opened, 1 skipped, 0 failed.'),
    ).toBeInTheDocument();
    const post = recorded.find((r) => r.method === 'POST' && r.url.endsWith('/runs'));
    expect(post?.headers['Idempotency-Key']).toMatch(/.{16,}/u);
  });

  it('shows the run history read-only to staff without firm.settings.manage', async () => {
    mockApi('read_only', handlers([run], false));
    at('/firm-settings');
    const rendered = render(<App />);
    const table = await screen.findByRole('table', { name: /most recent runs/u });
    expect(within(table).getByText('Nov 2026')).toBeInTheDocument();
    expect(within(table).getByText('Run now by Test Person')).toBeInTheDocument();
    expect(within(table).getByText('3 opened, 1 skipped, 0 failed')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Run now' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save services' })).not.toBeInTheDocument();
    expect(screen.getByLabelText(/registered for GST/u)).toBeDisabled();
    await noSeriousViolations(rendered.container);
  });
});
