/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return -- route tests navigate untyped JSON response bodies */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Hono } from 'hono';
import { STARTER_WORKFLOW_DEFINITION, importTemplate, type RoleKey } from '@taxdesk/shared';
import { createApp } from '../app.js';
import { runScheduledSalesTaxJob } from '../scheduled.js';
import type { AppEnv } from '../types.js';
import {
  createTestHarness,
  seedFirm,
  seedUser,
  sessionCookieFor,
  type TestHarness,
} from '../testing/harness.js';
import type { UserRecord } from '../domain/auth/types.js';
import { INCOME_TAX_CATEGORY_ID } from '../repositories/in-memory-cases.js';

/**
 * Recurring sales tax returns (Epic 10, ADR 0016): monthly services, tax
 * periods on cases, client registration flags, the registration-to-service
 * mapping, the monthly job, "Run now", the cron entry, and imports.
 * All names and identifiers are synthetic.
 */

const PASSWORD = 'correct horse battery staple';
const ROLES: RoleKey[] = ['administrator', 'manager', 'consultant', 'billing', 'read_only'];
let counter = 0;

interface Called {
  status: number;
  etag: string | null;
  data: Record<string, any>;
}

interface CallOptions {
  as: RoleKey;
  method?: string;
  body?: unknown;
  ifMatch?: number;
  key?: string;
}

interface World {
  harness: TestHarness;
  app: Hono<AppEnv>;
  users: Record<RoleKey, UserRecord>;
  call: (path: string, options: CallOptions) => Promise<Called>;
  /** Moves the clock to `iso` (forward only) and signs everyone in again. */
  jumpTo: (iso: string) => Promise<void>;
}

afterEach(() => {
  vi.restoreAllMocks();
});

async function world(start = '2026-11-15T04:00:00.000Z'): Promise<World> {
  const harness = createTestHarness({ now: new Date(start) });
  await seedFirm(harness);
  const app = createApp({
    dependencyFactory: () => Promise.resolve(harness.dependencies),
    clock: harness.now,
  });
  const cookies = {} as Record<RoleKey, string>;
  const users = {} as Record<RoleKey, UserRecord>;
  for (const role of ROLES) {
    const { user } = await seedUser(harness, {
      username: `st-${role.replace('_', '-')}`,
      displayName: `Staff ${role}`,
      password: PASSWORD,
      role,
      mfaEnrolled: true,
    });
    users[role] = user;
  }
  const signIn = async () => {
    for (const role of ROLES) {
      cookies[role] = (await sessionCookieFor(harness, users[role])).cookie;
    }
  };
  await signIn();
  const call = async (path: string, options: CallOptions): Promise<Called> => {
    harness.advance(1_000);
    const headers: Record<string, string> = {
      'X-Request-Id': `st-${String(++counter)}`,
      Cookie: cookies[options.as],
    };
    let body: string | undefined;
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
    if (options.ifMatch !== undefined) headers['If-Match'] = `"${String(options.ifMatch)}"`;
    if (options.key !== undefined) headers['Idempotency-Key'] = options.key;
    const response = await app.request(
      path,
      { method: options.method ?? 'GET', headers, ...(body === undefined ? {} : { body }) },
      { ENVIRONMENT: 'development', RELEASE_VERSION: 'test' },
    );
    const text = await response.text();
    return {
      status: response.status,
      etag: response.headers.get('ETag'),
      data: text.length === 0 ? {} : (JSON.parse(text) as Record<string, any>),
    };
  };
  const jumpTo = async (iso: string) => {
    const delta = new Date(iso).getTime() - harness.now().getTime();
    expect(delta).toBeGreaterThanOrEqual(0);
    harness.advance(delta);
    await signIn();
  };
  return { harness, app, users, call, jumpTo };
}

const key = (): string => `st-key-${String(++counter).padStart(12, '0')}`;

async function publishedTemplate(w: World): Promise<string> {
  const template = await w.call('/api/v1/workflow-templates', {
    as: 'manager',
    method: 'POST',
    body: { name: `Return ${String(++counter)}`, definition: STARTER_WORKFLOW_DEFINITION },
  });
  expect(template.status).toBe(201);
  const versionId = template.data['draft'].id as string;
  const published = await w.call(
    `/api/v1/workflow-templates/${template.data['id'] as string}/versions/${versionId}/publish`,
    { as: 'manager', method: 'POST', ifMatch: 1 },
  );
  expect(published.status).toBe(200);
  return template.data['id'] as string;
}

async function createService(
  w: World,
  overrides: Record<string, unknown> = {},
): Promise<Record<string, any>> {
  const templateId = await publishedTemplate(w);
  const result = await w.call('/api/v1/service-types', {
    as: 'manager',
    method: 'POST',
    body: {
      name: `Synthetic service ${String(++counter)}`,
      description: '',
      defaultFeeMinor: 500_000,
      defaultDeadlineOffsetDays: 30,
      duplicateCasePolicy: 'block',
      categoryId: INCOME_TAX_CATEGORY_ID,
      workflowTemplateId: templateId,
      ...overrides,
    },
  });
  expect(result.status).toBe(201);
  return result.data;
}

const monthly = (w: World, overrides: Record<string, unknown> = {}) =>
  createService(w, { filingFrequency: 'monthly', monthlyDueDay: 18, ...overrides });

let cnicCounter = 1;

async function createClient(
  w: World,
  flags: { gst?: boolean; pst?: boolean } = {},
): Promise<Record<string, any>> {
  const cnic = `00000-${String(2_000_000 + cnicCounter++).padStart(7, '0')}-1`;
  const result = await w.call('/api/v1/clients', {
    as: 'manager',
    method: 'POST',
    body: {
      type: 'individual',
      legalName: `Synthetic Trader ${String(cnicCounter)}`,
      cnic,
      contacts: [],
      assignedManagerUserId: w.users.manager.id,
      ...(flags.gst === undefined ? {} : { registeredForGst: flags.gst }),
      ...(flags.pst === undefined ? {} : { registeredForPst: flags.pst }),
    },
  });
  expect(result.status).toBe(201);
  return result.data;
}

async function mapServices(
  w: World,
  gst: string | null,
  pst: string | null,
): Promise<Record<string, any>> {
  const current = await w.call('/api/v1/firm/sales-tax/mapping', { as: 'administrator' });
  const result = await w.call('/api/v1/firm/sales-tax/mapping', {
    as: 'administrator',
    method: 'PUT',
    ifMatch: current.data['version'],
    body: { gstServiceTypeId: gst, pstServiceTypeId: pst },
  });
  expect(result.status).toBe(200);
  return result.data;
}

function casesFor(w: World, clientId: string) {
  return [...w.harness.state.cases.values()].filter((c) => c.clientId === clientId);
}

async function runJob(w: World) {
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
  return await w.harness.dependencies.salesTaxService.runJob({
    trigger: 'schedule',
    requestedBy: null,
    requestId: `cron-${String(++counter)}`,
  });
}

describe('monthly services (TD-1002)', () => {
  it('records a frequency and due day, and validates them together', async () => {
    const w = await world();
    const service = await monthly(w);
    expect(service).toMatchObject({ filingFrequency: 'monthly', monthlyDueDay: 18 });
    const annual = await createService(w);
    expect(annual).toMatchObject({ filingFrequency: 'annual', monthlyDueDay: null });

    const templateId = await publishedTemplate(w);
    const missing = await w.call('/api/v1/service-types', {
      as: 'manager',
      method: 'POST',
      body: {
        name: 'Synthetic missing day',
        description: '',
        defaultFeeMinor: 0,
        defaultDeadlineOffsetDays: 30,
        duplicateCasePolicy: 'block',
        categoryId: INCOME_TAX_CATEGORY_ID,
        workflowTemplateId: templateId,
        filingFrequency: 'monthly',
        monthlyDueDay: null,
      },
    });
    expect(missing.status).toBe(400);
  });

  it('keeps the frequency once the service has cases, but lets the due day change', async () => {
    const w = await world();
    const service = await monthly(w);
    const client = await createClient(w);
    const opened = await w.call('/api/v1/cases', {
      as: 'manager',
      method: 'POST',
      body: {
        clientId: client['id'],
        serviceTypeId: service['id'],
        taxPeriod: '2026-10',
        dueDate: '2026-11-18',
        primaryConsultantUserId: w.users.consultant.id,
        reviewerUserId: null,
      },
    });
    expect(opened.status).toBe(201);
    const body = {
      name: service['name'],
      description: '',
      defaultFeeMinor: 500_000,
      defaultDeadlineOffsetDays: 30,
      duplicateCasePolicy: 'block',
      categoryId: INCOME_TAX_CATEGORY_ID,
      workflowTemplateId: service['workflowTemplate'].id,
    };
    const locked = await w.call(`/api/v1/service-types/${service['id'] as string}`, {
      as: 'manager',
      method: 'PATCH',
      ifMatch: service['version'],
      body: { ...body, filingFrequency: 'annual', monthlyDueDay: null },
    });
    expect(locked.status).toBe(409);
    expect(locked.data['code']).toBe('SERVICE_FREQUENCY_LOCKED');
    const dueDay = await w.call(`/api/v1/service-types/${service['id'] as string}`, {
      as: 'manager',
      method: 'PATCH',
      ifMatch: service['version'],
      body: { ...body, filingFrequency: 'monthly', monthlyDueDay: 15 },
    });
    expect(dueDay.status).toBe(200);
    expect(dueDay.data['monthlyDueDay']).toBe(15);
    // An existing case keeps its due date.
    const [existing] = casesFor(w, client['id']);
    expect(existing?.dueDate).toBe('2026-11-18');
  });
});

describe('tax periods on cases (TD-1003)', () => {
  const open = (w: World, body: Record<string, unknown>) =>
    w.call('/api/v1/cases', {
      as: 'manager',
      method: 'POST',
      body: {
        dueDate: '2026-11-18',
        primaryConsultantUserId: w.users.consultant.id,
        reviewerUserId: null,
        ...body,
      },
    });

  it('derives the tax year from the month and refuses a period on an annual service', async () => {
    const w = await world();
    const service = await monthly(w);
    const annual = await createService(w, { duplicateCasePolicy: 'warn' });
    const client = await createClient(w);
    const ids = { clientId: client['id'], serviceTypeId: service['id'] };

    const created = await open(w, { ...ids, taxPeriod: '2026-10' });
    expect(created.status).toBe(201);
    expect(created.data).toMatchObject({
      taxYear: 2027,
      taxPeriod: '2026-10',
      openedAutomatically: false,
    });

    const june = await open(w, { ...ids, taxPeriod: '2026-06' });
    expect(june.status).toBe(201);
    expect(june.data['taxYear']).toBe(2026);

    const required = await open(w, { ...ids, taxYear: 2027 });
    expect(required.status).toBe(400);
    expect(required.data['code']).toBe('CASE_PERIOD_REQUIRED');

    const mismatch = await open(w, { ...ids, taxPeriod: '2026-09', taxYear: 2026 });
    expect(mismatch.status).toBe(400);

    const notAllowed = await open(w, {
      clientId: client['id'],
      serviceTypeId: annual['id'],
      taxYear: 2026,
      taxPeriod: '2026-10',
    });
    expect(notAllowed.status).toBe(400);
    expect(notAllowed.data['code']).toBe('CASE_PERIOD_NOT_ALLOWED');
  });

  it('blocks a second case for the same month and allows the next month', async () => {
    const w = await world();
    const service = await monthly(w);
    const client = await createClient(w);
    const ids = { clientId: client['id'], serviceTypeId: service['id'] };
    expect((await open(w, { ...ids, taxPeriod: '2026-10' })).status).toBe(201);
    const duplicate = await open(w, { ...ids, taxPeriod: '2026-10' });
    expect(duplicate.status).toBe(409);
    expect(duplicate.data['code']).toBe('CASE_DUPLICATE_BLOCKED');
    expect(duplicate.data['detail']).toContain('Oct 2026');
    expect((await open(w, { ...ids, taxPeriod: '2026-09' })).status).toBe(201);
  });

  it('filters the case list by period', async () => {
    const w = await world();
    const service = await monthly(w);
    const client = await createClient(w);
    const ids = { clientId: client['id'], serviceTypeId: service['id'] };
    await open(w, { ...ids, taxPeriod: '2026-10' });
    await open(w, { ...ids, taxPeriod: '2026-09' });
    const list = await w.call('/api/v1/cases?view=team&period=2026-10', { as: 'manager' });
    expect(list.status).toBe(200);
    expect(list.data['cases'].map((c: any) => c.taxPeriod)).toEqual(['2026-10']);
    const bad = await w.call('/api/v1/cases?view=team&period=2026-13', { as: 'manager' });
    expect(bad.status).toBe(400);
  });

  it('shows the month on the default invoice line (TD-1009)', async () => {
    const w = await world();
    const service = await monthly(w);
    const client = await createClient(w);
    const opened = await open(w, {
      clientId: client['id'],
      serviceTypeId: service['id'],
      taxPeriod: '2026-10',
    });
    const invoice = await w.call('/api/v1/invoices', {
      as: 'administrator',
      method: 'POST',
      body: { caseId: opened.data['id'] },
    });
    expect(invoice.status).toBe(201);
    expect(invoice.data['items'][0].description).toBe(`${service['name'] as string} — Oct 2026`);
  });
});

describe('client sales tax registration (TD-1004)', () => {
  it('records the flags on create and update, audits them, and filters the list', async () => {
    const w = await world();
    const gst = await createClient(w, { gst: true });
    expect(gst).toMatchObject({ registeredForGst: true, registeredForPst: false });
    const none = await createClient(w);
    expect(none).toMatchObject({ registeredForGst: false, registeredForPst: false });

    const updated = await w.call(`/api/v1/clients/${none['id'] as string}`, {
      as: 'manager',
      method: 'PATCH',
      ifMatch: none['version'],
      body: {
        type: 'individual',
        legalName: none['legalName'],
        contacts: [],
        notes: '',
        assignedManagerUserId: w.users.manager.id,
        registeredForPst: true,
      },
    });
    expect(updated.status).toBe(200);
    expect(updated.data).toMatchObject({ registeredForGst: false, registeredForPst: true });
    const audit = [...w.harness.state.auditEvents]
      .reverse()
      .find((event) => event.action === 'client.updated' && event.entityId === none['id']);
    expect(String(audit?.metadata['changedFields'])).toContain('registeredForPst');

    const gstList = await w.call('/api/v1/clients?registration=gst', { as: 'manager' });
    expect(gstList.data['clients'].map((c: any) => c.id)).toEqual([gst['id']]);
    const pstList = await w.call('/api/v1/clients?registration=pst', { as: 'manager' });
    expect(pstList.data['clients'].map((c: any) => c.id)).toEqual([none['id']]);
    const bad = await w.call('/api/v1/clients?registration=vat', { as: 'manager' });
    expect(bad.status).toBe(400);
  });

  it('refuses the flags from a role without clients.manage', async () => {
    const w = await world();
    const client = await createClient(w);
    const denied = await w.call(`/api/v1/clients/${client['id'] as string}`, {
      as: 'read_only',
      method: 'PATCH',
      ifMatch: client['version'],
      body: { type: 'individual', registeredForGst: true },
    });
    expect(denied.status).toBe(403);
  });
});

describe('registration-to-service mapping (TD-1005)', () => {
  it('lets staff read it, administrators change it with If-Match, and audits changes', async () => {
    const w = await world();
    const gstService = await monthly(w);
    const annual = await createService(w);

    const initial = await w.call('/api/v1/firm/sales-tax/mapping', { as: 'read_only' });
    expect(initial.status).toBe(200);
    expect(initial.etag).toBe(`"${String(initial.data['version'])}"`);
    expect(initial.data['entries']).toEqual([
      expect.objectContaining({ registration: 'gst', service: null, warning: expect.any(String) }),
      expect.objectContaining({ registration: 'pst', service: null, warning: expect.any(String) }),
    ]);

    const body = { gstServiceTypeId: gstService['id'], pstServiceTypeId: null };
    const manager = await w.call('/api/v1/firm/sales-tax/mapping', {
      as: 'manager',
      method: 'PUT',
      ifMatch: initial.data['version'],
      body,
    });
    expect(manager.status).toBe(403);
    const noIfMatch = await w.call('/api/v1/firm/sales-tax/mapping', {
      as: 'administrator',
      method: 'PUT',
      body,
    });
    expect(noIfMatch.status).toBe(428);
    const notMonthly = await w.call('/api/v1/firm/sales-tax/mapping', {
      as: 'administrator',
      method: 'PUT',
      ifMatch: initial.data['version'],
      body: { gstServiceTypeId: annual['id'], pstServiceTypeId: null },
    });
    expect(notMonthly.status).toBe(400);
    expect(notMonthly.data['code']).toBe('SALES_TAX_SERVICE_INVALID');

    const saved = await w.call('/api/v1/firm/sales-tax/mapping', {
      as: 'administrator',
      method: 'PUT',
      ifMatch: initial.data['version'],
      body,
    });
    expect(saved.status).toBe(200);
    expect(saved.data['version']).toBe((initial.data['version'] as number) + 1);
    expect(saved.data['entries'][0]).toMatchObject({
      registration: 'gst',
      service: { id: gstService['id'], filingFrequency: 'monthly', state: 'active' },
      warning: null,
    });
    const stale = await w.call('/api/v1/firm/sales-tax/mapping', {
      as: 'administrator',
      method: 'PUT',
      ifMatch: initial.data['version'],
      body: { gstServiceTypeId: null, pstServiceTypeId: null },
    });
    expect(stale.status).toBe(412);
    const audit = w.harness.state.auditEvents.find(
      (event) => event.action === 'sales_tax.mapping_updated',
    );
    expect(audit?.actorUserId).toBe(w.users.administrator.id);
    expect(audit?.metadata).toMatchObject({ gstServiceTypeId: gstService['id'] });
  });
});

describe('the monthly job (TD-1006)', () => {
  it('opens the previous month for clients registered before the 1st, once', async () => {
    const w = await world('2026-11-15T04:00:00.000Z');
    const gstService = await monthly(w);
    const pstService = await monthly(w, { monthlyDueDay: 20 });
    await mapServices(w, gstService['id'], pstService['id']);
    const both = await createClient(w, { gst: true, pst: true });
    const unregistered = await createClient(w);

    // 1 December 2026 00:05 in Karachi (UTC+5).
    await w.jumpTo('2026-11-30T19:05:00.000Z');
    const late = await createClient(w, { gst: true });
    const first = await runJob(w);
    expect(first).toMatchObject({
      taxPeriod: '2026-11',
      status: 'succeeded',
      createdCount: 2,
      failedCount: 0,
    });
    const opened = casesFor(w, both['id']);
    expect(opened.map((c) => [c.serviceTypeId, c.taxPeriod, c.dueDate]).sort()).toEqual(
      [
        [gstService['id'], '2026-11', '2026-12-18'],
        [pstService['id'], '2026-11', '2026-12-20'],
      ].sort(),
    );
    for (const record of opened) {
      expect(record).toMatchObject({
        taxYear: 2027,
        openedAutomatically: true,
        createdBy: null,
        primaryConsultantUserId: w.users.manager.id,
        reviewerUserId: null,
      });
    }
    // Registered on 1 December: its first case is for December, not November.
    expect(casesFor(w, late['id'])).toHaveLength(0);
    expect(casesFor(w, unregistered['id'])).toHaveLength(0);
    const audit = w.harness.state.auditEvents.filter(
      (event) => event.action === 'case.created' && event.metadata['source'] === 'monthly_job',
    );
    expect(audit).toHaveLength(2);
    expect(audit[0]?.actorUserId).toBeNull();
    expect(audit[0]?.metadata['runId']).toBe(first.id);

    // The next day's run finds both cases and opens nothing.
    await w.jumpTo('2026-12-01T19:05:00.000Z');
    const second = await runJob(w);
    expect(second).toMatchObject({ taxPeriod: '2026-11', createdCount: 0, skippedCount: 2 });
    expect(casesFor(w, both['id'])).toHaveLength(2);

    // On 1 January the late client gets its December case.
    await w.jumpTo('2026-12-31T19:05:00.000Z');
    const january = await runJob(w);
    expect(january.taxPeriod).toBe('2026-12');
    expect(casesFor(w, late['id']).map((c) => c.taxPeriod)).toEqual(['2026-12']);
  });

  it('skips a client whose case for the month already exists, even if closed or archived', async () => {
    const w = await world('2026-11-15T04:00:00.000Z');
    const service = await monthly(w);
    await mapServices(w, service['id'], null);
    const client = await createClient(w, { gst: true });
    await w.jumpTo('2026-11-30T19:05:00.000Z');
    const manual = await w.call('/api/v1/cases', {
      as: 'manager',
      method: 'POST',
      body: {
        clientId: client['id'],
        serviceTypeId: service['id'],
        taxPeriod: '2026-11',
        dueDate: '2026-12-18',
        primaryConsultantUserId: w.users.consultant.id,
        reviewerUserId: null,
      },
    });
    expect(manual.status).toBe(201);
    const stored = w.harness.state.cases.get(manual.data['id'] as string);
    w.harness.state.cases.set(manual.data['id'] as string, {
      ...stored!,
      deletedAt: w.harness.now().toISOString(),
    });
    const run = await runJob(w);
    expect(run).toMatchObject({ createdCount: 0, skippedCount: 1, status: 'succeeded' });
    expect(casesFor(w, client['id'])).toHaveLength(1);
  });

  it('opens nothing for a registration whose service is unset or archived, and says why', async () => {
    const w = await world('2026-11-15T04:00:00.000Z');
    const service = await monthly(w);
    await mapServices(w, service['id'], null);
    await createClient(w, { gst: true, pst: true });
    const archived = await w.call(`/api/v1/service-types/${service['id'] as string}/archive`, {
      as: 'manager',
      method: 'POST',
      ifMatch: service['version'],
    });
    expect(archived.status).toBe(200);
    const mapping = await w.call('/api/v1/firm/sales-tax/mapping', { as: 'administrator' });
    expect(mapping.data['entries'][0].warning).toContain('archived');

    await w.jumpTo('2026-11-30T19:05:00.000Z');
    const run = await runJob(w);
    expect(run).toMatchObject({ createdCount: 0, skippedCount: 2, status: 'succeeded' });
    expect(run.details.map((detail) => [detail.registration, detail.outcome])).toEqual([
      ['gst', 'service_archived'],
      ['pst', 'service_not_configured'],
    ]);
  });

  it('skips and lists an archived registered client', async () => {
    const w = await world('2026-11-15T04:00:00.000Z');
    const service = await monthly(w);
    await mapServices(w, service['id'], null);
    const archivedClient = await createClient(w, { gst: true });
    const archived = await w.call(`/api/v1/clients/${archivedClient['id'] as string}/archive`, {
      as: 'manager',
      method: 'POST',
      body: { closedOn: '2026-11-15', closingRemarks: 'Client left the firm.' },
      ifMatch: archivedClient['version'],
    });
    expect(archived.status).toBe(200);
    await w.jumpTo('2026-11-30T19:05:00.000Z');
    const run = await runJob(w);
    expect(run).toMatchObject({ status: 'succeeded', createdCount: 0, skippedCount: 1 });
    expect(run.details).toContainEqual(
      expect.objectContaining({ outcome: 'client_archived', clientId: archivedClient['id'] }),
    );
    expect(casesFor(w, archivedClient['id'])).toHaveLength(0);
  });

  it('records a client failure, carries on, and marks the run failed', async () => {
    const w = await world('2026-11-15T04:00:00.000Z');
    const service = await monthly(w);
    await mapServices(w, service['id'], null);
    const broken = await createClient(w, { gst: true });
    const fine = await createClient(w, { gst: true });
    await w.jumpTo('2026-11-30T19:05:00.000Z');
    const caseService = w.harness.dependencies.caseService;
    const original = caseService.openMonthlyCase.bind(caseService);
    vi.spyOn(caseService, 'openMonthlyCase').mockImplementation(async (input) => {
      if (input.clientId === broken['id']) throw new Error('synthetic failure');
      return await original(input);
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const run = await runJob(w);
    expect(run).toMatchObject({ status: 'failed', createdCount: 1, failedCount: 1 });
    expect(run.details).toContainEqual(
      expect.objectContaining({ outcome: 'client_failed', clientId: broken['id'] }),
    );
    expect(casesFor(w, fine['id'])).toHaveLength(1);
    expect(
      w.harness.state.auditEvents.some((event) => event.action === 'sales_tax_job.run_failed'),
    ).toBe(true);
  });
});

describe('run history and Run now (TD-1007)', () => {
  it('warns before any run, runs once per idempotency key, and lists runs', async () => {
    const w = await world('2026-11-15T04:00:00.000Z');
    const service = await monthly(w);
    await mapServices(w, service['id'], null);
    await createClient(w, { gst: true });
    await w.jumpTo('2026-11-30T19:05:00.000Z');
    vi.spyOn(console, 'info').mockImplementation(() => undefined);

    const before = await w.call('/api/v1/firm/sales-tax/runs', { as: 'read_only' });
    expect(before.status).toBe(200);
    expect(before.data).toMatchObject({ runs: [], lastSucceededAt: null, stale: true });

    const denied = await w.call('/api/v1/firm/sales-tax/runs', {
      as: 'manager',
      method: 'POST',
      body: {},
      key: key(),
    });
    expect(denied.status).toBe(403);
    const noKey = await w.call('/api/v1/firm/sales-tax/runs', {
      as: 'administrator',
      method: 'POST',
      body: {},
    });
    expect(noKey.status).toBe(428);

    const runKey = key();
    const run = await w.call('/api/v1/firm/sales-tax/runs', {
      as: 'administrator',
      method: 'POST',
      body: {},
      key: runKey,
    });
    expect(run.status).toBe(201);
    expect(run.data).toMatchObject({
      trigger: 'manual',
      period: '2026-11',
      status: 'succeeded',
      createdCount: 1,
      requestedBy: { id: w.users.administrator.id },
    });
    const replay = await w.call('/api/v1/firm/sales-tax/runs', {
      as: 'administrator',
      method: 'POST',
      body: {},
      key: runKey,
    });
    expect(replay.status).toBe(200);
    expect(replay.data['id']).toBe(run.data['id']);
    expect(w.harness.state.cases.size).toBe(1);

    const after = await w.call('/api/v1/firm/sales-tax/runs', { as: 'read_only' });
    expect(after.data['runs'].map((r: any) => r.id)).toEqual([run.data['id']]);
    expect(after.data['stale']).toBe(false);
    const actions = w.harness.state.auditEvents.map((event) => event.action);
    expect(actions).toContain('sales_tax_job.run_requested');
    expect(actions).toContain('sales_tax_job.run_completed');

    // Two days without a success: the page warns again.
    await w.jumpTo('2026-12-03T19:10:00.000Z');
    const later = await w.call('/api/v1/firm/sales-tax/runs', { as: 'administrator' });
    expect(later.data['stale']).toBe(true);
  });
});

describe('the Worker cron entry (TD-1006)', () => {
  it('runs the scheduled job and closes its dependencies', async () => {
    const w = await world('2026-11-15T04:00:00.000Z');
    const service = await monthly(w);
    await mapServices(w, service['id'], null);
    const client = await createClient(w, { gst: true });
    await w.jumpTo('2026-11-30T19:05:00.000Z');
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const close = vi.fn(() => Promise.resolve());
    await runScheduledSalesTaxJob(
      { ENVIRONMENT: 'development', RELEASE_VERSION: 'test' },
      w.harness.now().getTime(),
      () => Promise.resolve({ ...w.harness.dependencies, close }),
    );
    expect(close).toHaveBeenCalledOnce();
    expect(casesFor(w, client['id'])).toHaveLength(1);
    const runs = await w.harness.dependencies.salesTaxService.status();
    expect(runs.runs[0]).toMatchObject({ trigger: 'schedule', requestedBy: null });
  });
});

describe('import templates version 2 (TD-1008)', () => {
  function csv(template: 'clients.v2' | 'cases.v2', rows: string[][]): string {
    const header = importTemplate(template).columns.map((column) => column.name);
    return [header, ...rows].map((cells) => cells.join(',')).join('\r\n') + '\r\n';
  }

  async function dryRun(w: World, template: 'clients.v2' | 'cases.v2', content: string) {
    const result = await w.call('/api/v1/imports', {
      as: 'administrator',
      method: 'POST',
      body: { template, fileName: 'import.csv', content },
    });
    expect(result.status).toBe(201);
    return result.data;
  }

  async function reasons(w: World, batchId: string) {
    const rows = await w.call(`/api/v1/imports/${batchId}/rows`, { as: 'administrator' });
    return new Map(rows.data['rows'].map((row: any) => [row.rowNumber, row]));
  }

  it('imports registration flags and validates monthly case periods', async () => {
    const w = await world();
    const service = await monthly(w, { name: 'Synthetic STR' });
    const clientCsv = csv('clients.v2', [
      [
        'IMP-1',
        'individual',
        'Synthetic Importer',
        '',
        '00000-3000001-1',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        'yes',
        'no',
      ],
      [
        'IMP-2',
        'individual',
        'Synthetic Other',
        '',
        '00000-3000002-1',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        'maybe',
        '',
      ],
    ]);
    const clients = await dryRun(w, 'clients.v2', clientCsv);
    const clientRows = await reasons(w, clients['id']);
    expect((clientRows.get(3) as any)?.errors.map((e: any) => e.column)).toContain(
      'registered_for_gst',
    );

    const good = await dryRun(
      w,
      'clients.v2',
      csv('clients.v2', [
        [
          'IMP-1',
          'individual',
          'Synthetic Importer',
          '',
          '00000-3000001-1',
          '',
          '',
          '',
          '',
          '',
          '',
          '',
          'yes',
          'no',
        ],
      ]),
    );
    const committed = await w.call(`/api/v1/imports/${good['id'] as string}/commit`, {
      as: 'administrator',
      method: 'POST',
      body: {
        content: csv('clients.v2', [
          [
            'IMP-1',
            'individual',
            'Synthetic Importer',
            '',
            '00000-3000001-1',
            '',
            '',
            '',
            '',
            '',
            '',
            '',
            'yes',
            'no',
          ],
        ]),
      },
      ifMatch: good['version'],
      key: key(),
    });
    expect(committed.status).toBe(200);
    const imported = [...w.harness.state.clients.values()].find(
      (client) => client.legalName === 'Synthetic Importer',
    );
    expect(imported?.salesTax.gstSince).not.toBeNull();
    expect(imported?.salesTax.pstSince).toBeNull();

    const cases = await dryRun(
      w,
      'cases.v2',
      csv('cases.v2', [
        ['T-1', 'IMP-1', service['name'], '', '2026-10', '', '', '', '', ''],
        ['T-2', 'IMP-1', service['name'], '2027', '', '', '', '', '', ''],
        ['T-3', 'IMP-1', service['name'], '2026', '2026-09', '', '', '', '', ''],
        ['T-4', 'IMP-1', service['name'], '', '2026-10', '', '', '', '', ''],
      ]),
    );
    const caseRows = await reasons(w, cases['id']);
    expect((caseRows.get(2) as any)?.action).toBe('create');
    expect((caseRows.get(3) as any)?.reason).toBe('PERIOD_REQUIRED');
    expect((caseRows.get(4) as any)?.reason).toBe('PERIOD_YEAR_MISMATCH');
    expect((caseRows.get(5) as any)?.reason).toBe('DUPLICATE_IN_FILE');
  });
});
