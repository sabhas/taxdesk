/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return, @typescript-eslint/dot-notation -- route tests navigate untyped JSON response bodies */
import { describe, expect, it } from 'vitest';
import type { RoleKey } from '@taxdesk/shared';
import { createApp } from '../app.js';
import { AopMemberRuleError } from '../repositories/ports.js';
import {
  createTestHarness,
  seedFirm,
  seedUser,
  sessionCookieFor,
  type TestHarness,
} from '../testing/harness.js';
import type { Actor as DomainActor, UserRecord } from '../domain/auth/types.js';
import { AuthError } from '../domain/auth/errors.js';

/**
 * TD-208 client types and AOP membership: the member list on the AOP's
 * versioned edit, the membership rules, visibility, archive behavior, and the
 * `client.aop_members_changed` audit event.
 */

const PASSWORD = 'correct horse battery staple';
let counter = 0;
let identifierCounter = 1;

type Actor = RoleKey;

interface Called {
  status: number;
  etag: string | null;
  data: Record<string, any>;
  text: string;
}

interface CallOptions {
  as: Actor;
  method?: string;
  body?: unknown;
  ifMatch?: number;
}

interface World {
  harness: TestHarness;
  users: Record<Actor, UserRecord>;
  call: (path: string, options: CallOptions) => Promise<Called>;
}

async function world(): Promise<World> {
  const harness = createTestHarness({ now: new Date('2026-06-01T04:00:00.000Z') });
  await seedFirm(harness);
  const app = createApp({
    dependencyFactory: () => Promise.resolve(harness.dependencies),
    clock: harness.now,
  });
  const cookies = {} as Record<Actor, string>;
  const users = {} as Record<Actor, UserRecord>;
  const roles: RoleKey[] = ['administrator', 'manager', 'consultant', 'billing', 'read_only'];
  for (const role of roles) {
    const { user } = await seedUser(harness, {
      username: `aop-${role.replace('_', '-')}`,
      displayName: `Staff ${role}`,
      password: PASSWORD,
      role,
      mfaEnrolled: true,
    });
    cookies[role] = (await sessionCookieFor(harness, user)).cookie;
    users[role] = user;
  }
  const call = async (path: string, options: CallOptions): Promise<Called> => {
    harness.advance(1_000);
    const headers: Record<string, string> = {
      'X-Request-Id': `aop-${String(++counter)}`,
      Cookie: cookies[options.as],
    };
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    if (options.ifMatch !== undefined) headers['If-Match'] = `"${String(options.ifMatch)}"`;
    const response = await app.request(
      path,
      {
        method: options.method ?? 'GET',
        headers,
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      },
      { ENVIRONMENT: 'development', RELEASE_VERSION: 'test' },
    );
    const text = await response.text();
    return {
      status: response.status,
      etag: response.headers.get('ETag'),
      data: text.length === 0 ? {} : (JSON.parse(text) as Record<string, any>),
      text,
    };
  };
  return { harness, users, call };
}

function body(type: 'individual' | 'aop' | 'company', overrides: Record<string, unknown> = {}) {
  const sequence = identifierCounter++;
  const base =
    type === 'individual'
      ? {
          legalName: `Synthetic Person ${String(sequence)}`,
          cnic: `35202-${String(5_000_000 + sequence).padStart(7, '0')}-1`,
        }
      : {
          legalName: `Synthetic ${type === 'aop' ? 'Partners' : 'Company'} ${String(sequence)}`,
          ntn: String(3_000_000 + sequence),
        };
  return { type, ...base, contacts: [], assignedManagerUserId: null, ...overrides };
}

async function create(
  w: World,
  type: 'individual' | 'aop' | 'company',
  overrides: Record<string, unknown> = {},
): Promise<Record<string, any>> {
  const result = await w.call('/api/v1/clients', {
    as: 'manager',
    method: 'POST',
    body: body(type, overrides),
  });
  expect(result.status, result.text).toBe(201);
  return result.data;
}

async function getClient(w: World, id: string, as: Actor = 'manager'): Promise<Called> {
  return await w.call(`/api/v1/clients/${id}`, { as });
}

/** The edit form's body for a client, with an AOP member list. */
function editBody(client: Record<string, any>, overrides: Record<string, unknown> = {}) {
  return {
    type: client['type'],
    legalName: client['legalName'],
    contacts: [],
    notes: client['notes'],
    assignedManagerUserId: client['assignedManager']?.id ?? null,
    ...overrides,
  };
}

async function setMembers(
  w: World,
  aop: Record<string, any>,
  members: { clientId: string; shareBasisPoints: number | null }[],
  as: Actor = 'manager',
): Promise<Called> {
  const current = await getClient(w, aop['id']);
  return await w.call(`/api/v1/clients/${aop['id'] as string}`, {
    as,
    method: 'PATCH',
    ifMatch: current.data['version'],
    body: editBody(current.data, { members }),
  });
}

async function archive(w: World, client: Record<string, any>, archived = true): Promise<void> {
  const current = await getClient(w, client['id']);
  const result = await w.call(
    `/api/v1/clients/${client['id'] as string}/${archived ? 'archive' : 'restore'}`,
    {
      as: 'manager',
      method: 'POST',
      ifMatch: current.data['version'],
      body: archived
        ? { closedOn: '2026-06-01', closingRemarks: 'Client left the firm.' }
        : { remarks: 'Client came back.' },
    },
  );
  expect(result.status, result.text).toBe(200);
}

function links(client: Called, key: 'aopMembers' | 'aopMemberships') {
  return (client.data[key] as Record<string, any>[]).map((link) => [
    link['clientCode'],
    link['shareBasisPoints'],
    link['state'],
  ]);
}

describe('TD-208 client types', () => {
  it('creates individuals, AOPs, and companies and filters the list by type', async () => {
    const w = await world();
    const person = await create(w, 'individual');
    const aop = await create(w, 'aop');
    const company = await create(w, 'company');
    expect([person['type'], aop['type'], company['type']]).toEqual([
      'individual',
      'aop',
      'company',
    ]);
    expect(aop['cnicMasked']).toBeNull();
    expect(aop['ntnMasked']).not.toBeNull();
    for (const [type, id] of [
      ['individual', person['id']],
      ['aop', aop['id']],
      ['company', company['id']],
    ] as const) {
      const list = await w.call(`/api/v1/clients?type=${type}`, { as: 'read_only' });
      expect((list.data['clients'] as { id: string }[]).map((row) => row.id)).toEqual([id]);
    }
    const legacy = await w.call('/api/v1/clients?type=business', { as: 'read_only' });
    expect(legacy.status).toBe(400);
  });

  it('keeps the type fixed on edit', async () => {
    const w = await world();
    const aop = await create(w, 'aop');
    const result = await w.call(`/api/v1/clients/${aop['id'] as string}`, {
      as: 'manager',
      method: 'PATCH',
      ifMatch: aop['version'],
      body: editBody(aop, { type: 'company' }),
    });
    expect(result.status).toBe(400);
  });
});

describe('TD-208 AOP members', () => {
  it('links individuals to an AOP with optional shares and shows both sides', async () => {
    const w = await world();
    const aop = await create(w, 'aop', { legalName: 'Synthetic Partners Alpha' });
    const first = await create(w, 'individual', { legalName: 'Alpha Person' });
    const second = await create(w, 'individual', { legalName: 'Beta Person' });

    const saved = await setMembers(w, aop, [
      { clientId: second['id'], shareBasisPoints: null },
      { clientId: first['id'], shareBasisPoints: 6000 },
    ]);
    expect(saved.status, saved.text).toBe(200);
    const before = aop['version'] as number;
    expect(saved.data['version']).toBe(before + 1);
    expect(saved.etag).toBe(`"${String(before + 1)}"`);
    // Sorted by display name, and a total under 100% still saves.
    expect(links(saved, 'aopMembers')).toEqual([
      [first['clientCode'], 6000, 'active'],
      [second['clientCode'], null, 'active'],
    ]);
    expect(saved.data['aopMemberships']).toEqual([]);

    const member = await getClient(w, first['id']);
    expect(links(member, 'aopMemberships')).toEqual([[aop['clientCode'], 6000, 'active']]);
    expect(member.data['aopMembers']).toEqual([]);
    // The individual's own record is untouched.
    expect(member.data['version']).toBe(first['version']);
  });

  it('lets one individual belong to several AOPs and to a client group at the same time', async () => {
    const w = await world();
    const firstAop = await create(w, 'aop');
    const secondAop = await create(w, 'aop');
    const head = await create(w, 'company');
    const person = await create(w, 'individual', { parentClientId: head['id'] });
    expect(
      (await setMembers(w, firstAop, [{ clientId: person['id'], shareBasisPoints: 2500 }])).status,
    ).toBe(200);
    expect(
      (await setMembers(w, secondAop, [{ clientId: person['id'], shareBasisPoints: null }])).status,
    ).toBe(200);

    const detail = await getClient(w, person['id']);
    expect(
      links(detail, 'aopMemberships')
        .map(([code]) => code)
        .sort(),
    ).toEqual([firstAop['clientCode'], secondAop['clientCode']].sort());
    expect(detail.data['parentClient']['id']).toBe(head['id']);
  });

  it('keeps the list when members are omitted, replaces it when sent, and rejects a stale version', async () => {
    const w = await world();
    const aop = await create(w, 'aop');
    const first = await create(w, 'individual');
    const second = await create(w, 'individual');
    await setMembers(w, aop, [{ clientId: first['id'], shareBasisPoints: 5000 }]);

    const current = await getClient(w, aop['id']);
    const renamed = await w.call(`/api/v1/clients/${aop['id'] as string}`, {
      as: 'manager',
      method: 'PATCH',
      ifMatch: current.data['version'],
      body: editBody(current.data, { legalName: 'Renamed Partners' }),
    });
    expect(renamed.status).toBe(200);
    expect(links(renamed, 'aopMembers')).toEqual([[first['clientCode'], 5000, 'active']]);

    const stale = await w.call(`/api/v1/clients/${aop['id'] as string}`, {
      as: 'manager',
      method: 'PATCH',
      ifMatch: current.data['version'],
      body: editBody(current.data, { members: [] }),
    });
    expect(stale.status).toBe(412);

    const replaced = await setMembers(w, aop, [
      { clientId: second['id'], shareBasisPoints: 10_000 },
    ]);
    expect(links(replaced, 'aopMembers')).toEqual([[second['clientCode'], 10_000, 'active']]);
    const cleared = await setMembers(w, aop, []);
    expect(cleared.data['aopMembers']).toEqual([]);
    expect((await getClient(w, first['id'])).data['aopMemberships']).toEqual([]);
  });

  it('accepts only active individual clients as new members', async () => {
    const w = await world();
    const aop = await create(w, 'aop');
    const otherAop = await create(w, 'aop');
    const company = await create(w, 'company');
    const archived = await create(w, 'individual');
    await archive(w, archived);

    for (const clientId of [
      company['id'],
      otherAop['id'],
      aop['id'],
      archived['id'],
      '0198a000-0000-7000-8000-00000000dead',
    ]) {
      const result = await setMembers(w, aop, [{ clientId, shareBasisPoints: null }]);
      expect(result.status, result.text).toBe(409);
      expect(result.data['code']).toBe('CLIENT_AOP_MEMBERS_INVALID');
      expect(result.data['errors'][0]['field']).toBe('members');
    }
    expect((await getClient(w, aop['id'])).data['version']).toBe(aop['version']);
  });

  it('rejects members on a company or an individual, duplicates, more than 50, and bad shares', async () => {
    const w = await world();
    const aop = await create(w, 'aop');
    const company = await create(w, 'company');
    const person = await create(w, 'individual');
    for (const target of [company, person]) {
      const result = await w.call(`/api/v1/clients/${target['id'] as string}`, {
        as: 'manager',
        method: 'PATCH',
        ifMatch: target['version'],
        body: editBody(target, { members: [] }),
      });
      expect(result.status).toBe(400);
    }
    const duplicate = await setMembers(w, aop, [
      { clientId: person['id'], shareBasisPoints: null },
      { clientId: person['id'], shareBasisPoints: 100 },
    ]);
    expect(duplicate.status).toBe(400);
    const tooMany = await setMembers(
      w,
      aop,
      Array.from({ length: 51 }, (_, index) => ({
        clientId: `0198a000-0000-7000-8000-${String(index).padStart(12, '0')}`,
        shareBasisPoints: null,
      })),
    );
    expect(tooMany.status).toBe(400);
    for (const share of [0, 10_001, 33.5]) {
      const result = await setMembers(w, aop, [
        { clientId: person['id'], shareBasisPoints: share },
      ]);
      expect(result.status).toBe(400);
    }
  });

  it('keeps links when either side is archived or restored, and keeps archived members on later edits', async () => {
    const w = await world();
    const aop = await create(w, 'aop');
    const member = await create(w, 'individual');
    const other = await create(w, 'individual');
    await setMembers(w, aop, [{ clientId: member['id'], shareBasisPoints: 4000 }]);

    await archive(w, member);
    expect(links(await getClient(w, aop['id']), 'aopMembers')).toEqual([
      [member['clientCode'], 4000, 'archived'],
    ]);
    // An archived member already on the list may stay, and its share may change.
    const kept = await setMembers(w, aop, [
      { clientId: member['id'], shareBasisPoints: 5000 },
      { clientId: other['id'], shareBasisPoints: 5000 },
    ]);
    expect(kept.status, kept.text).toBe(200);
    expect(links(kept, 'aopMembers')).toEqual(
      expect.arrayContaining([[member['clientCode'], 5000, 'archived']]),
    );

    await archive(w, aop);
    expect(links(await getClient(w, other['id']), 'aopMemberships')).toEqual([
      [aop['clientCode'], 5000, 'archived'],
    ]);
    await archive(w, aop, false);
    await archive(w, member, false);
    expect(links(await getClient(w, aop['id']), 'aopMembers')).toEqual(
      expect.arrayContaining([
        [member['clientCode'], 5000, 'active'],
        [other['clientCode'], 5000, 'active'],
      ]),
    );
  });
});

describe('TD-208 authorization and visibility', () => {
  it('limits member changes to client managers', async () => {
    const w = await world();
    const aop = await create(w, 'aop');
    const person = await create(w, 'individual');
    for (const role of ['consultant', 'billing', 'read_only'] as const) {
      const result = await setMembers(
        w,
        aop,
        [{ clientId: person['id'], shareBasisPoints: null }],
        role,
      );
      expect(result.status).toBe(403);
    }
    const admin = await setMembers(
      w,
      aop,
      [{ clientId: person['id'], shareBasisPoints: null }],
      'administrator',
    );
    expect(admin.status).toBe(200);
  });

  it('refuses a member list from an editor who cannot see every client', async () => {
    const w = await world();
    const aop = await create(w, 'aop', { assignedManagerUserId: w.users.consultant.id });
    const person = await create(w, 'individual', { assignedManagerUserId: w.users.consultant.id });
    // No built-in role has clients.manage without clients.read_all; the
    // service still refuses one, so a full replacement never drops a hidden member.
    const actor = {
      userId: w.users.consultant.id,
      user: w.users.consultant,
      roles: ['custom'],
      permissions: ['clients.read', 'clients.manage'],
      mfaEnrolled: true,
      mfaVerified: true,
    } as unknown as DomainActor;
    const attempt = w.harness.dependencies.clientService.updateClient({
      actor,
      clientId: aop['id'],
      expectedVersion: aop['version'],
      requestId: 'aop-direct',
      request: {
        type: 'aop',
        legalName: aop['legalName'],
        contacts: [],
        notes: '',
        assignedManagerUserId: w.users.consultant.id,
        members: [{ clientId: person['id'], shareBasisPoints: null }],
      },
    });
    await expect(attempt).rejects.toBeInstanceOf(AuthError);
    await expect(attempt).rejects.toMatchObject({ status: 403 });
  });

  it('shows only visible members and AOPs and never counts hidden ones', async () => {
    const w = await world();
    const consultant = w.users.consultant.id;
    const visibleAop = await create(w, 'aop', { assignedManagerUserId: consultant });
    const hiddenAop = await create(w, 'aop');
    const visiblePerson = await create(w, 'individual', { assignedManagerUserId: consultant });
    const hiddenPerson = await create(w, 'individual');
    await setMembers(w, visibleAop, [
      { clientId: visiblePerson['id'], shareBasisPoints: 5000 },
      { clientId: hiddenPerson['id'], shareBasisPoints: 5000 },
    ]);
    await setMembers(w, hiddenAop, [{ clientId: visiblePerson['id'], shareBasisPoints: null }]);

    const aopView = await getClient(w, visibleAop['id'], 'consultant');
    expect(links(aopView, 'aopMembers')).toEqual([[visiblePerson['clientCode'], 5000, 'active']]);
    expect(aopView.text).not.toContain(hiddenPerson['clientCode']);

    const personView = await getClient(w, visiblePerson['id'], 'consultant');
    expect(links(personView, 'aopMemberships')).toEqual([
      [visibleAop['clientCode'], 5000, 'active'],
    ]);
    expect(personView.text).not.toContain(hiddenAop['clientCode']);

    const managerView = await getClient(w, visiblePerson['id'], 'manager');
    expect(managerView.data['aopMemberships']).toHaveLength(2);
  });
});

describe('TD-208 audit', () => {
  it('writes client.aop_members_changed with codes and shares only', async () => {
    const w = await world();
    const aop = await create(w, 'aop', { legalName: 'Confidential Partners Name' });
    const first = await create(w, 'individual', { legalName: 'Confidential Member Name' });
    const second = await create(w, 'individual');
    const third = await create(w, 'individual');
    await setMembers(w, aop, [
      { clientId: first['id'], shareBasisPoints: 5000 },
      { clientId: second['id'], shareBasisPoints: null },
    ]);
    await setMembers(w, aop, [
      { clientId: first['id'], shareBasisPoints: 4000 },
      { clientId: third['id'], shareBasisPoints: 6000 },
    ]);
    // Re-sending the same list writes nothing.
    await setMembers(w, aop, [
      { clientId: first['id'], shareBasisPoints: 4000 },
      { clientId: third['id'], shareBasisPoints: 6000 },
    ]);

    const events = w.harness.state.auditEvents.filter(
      (event) => event.action === 'client.aop_members_changed' && event.entityId === aop['id'],
    );
    expect(events.map((event) => event.metadata)).toEqual([
      {
        clientCode: aop['clientCode'],
        memberCount: 2,
        addedCodes: `${first['clientCode'] as string},${second['clientCode'] as string}`,
        addedShares: '5000,',
        removedCodes: '',
        removedShares: '',
        resharedCodes: '',
        previousShares: '',
        shares: '',
      },
      {
        clientCode: aop['clientCode'],
        memberCount: 2,
        addedCodes: third['clientCode'],
        addedShares: '6000',
        removedCodes: second['clientCode'],
        removedShares: '',
        resharedCodes: first['clientCode'],
        previousShares: '5000',
        shares: '4000',
      },
    ]);
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain('Confidential');
    // A member-only change is not also logged as a field update.
    expect(
      w.harness.state.auditEvents.filter(
        (event) => event.action === 'client.updated' && event.entityId === aop['id'],
      ),
    ).toEqual([]);

    const activity = await w.call(`/api/v1/clients/${aop['id'] as string}/activity`, {
      as: 'manager',
    });
    expect(
      (activity.data['events'] as { action: string }[]).filter(
        (event) => event.action === 'client.aop_members_changed',
      ),
    ).toHaveLength(2);
  });

  it('hides a member change from a user who cannot see every member it names', async () => {
    const w = await world();
    const consultant = w.users.consultant.id;
    const aop = await create(w, 'aop', { assignedManagerUserId: consultant });
    const visible = await create(w, 'individual', { assignedManagerUserId: consultant });
    const hidden = await create(w, 'individual');
    await setMembers(w, aop, [{ clientId: visible['id'], shareBasisPoints: null }]);
    await setMembers(w, aop, [
      { clientId: visible['id'], shareBasisPoints: null },
      { clientId: hidden['id'], shareBasisPoints: null },
    ]);
    const activity = await w.call(`/api/v1/clients/${aop['id'] as string}/activity`, {
      as: 'consultant',
    });
    expect(activity.status).toBe(200);
    expect(
      (activity.data['events'] as { action: string }[]).filter(
        (event) => event.action === 'client.aop_members_changed',
      ),
    ).toHaveLength(1);
    expect(activity.text).not.toContain(hidden['clientCode']);
  });
});

describe('TD-208 repository backstop', () => {
  it('rejects a non-AOP owner, a non-individual member, and a repeated member', async () => {
    const w = await world();
    const aop = await create(w, 'aop');
    const company = await create(w, 'company');
    const person = await create(w, 'individual');
    const at = '2026-06-01T04:00:00.000Z';
    const clients = w.harness.repositories.clients;
    const link = (aopClientId: string, memberClientId: string) => ({
      aopClientId,
      memberClientId,
      shareBasisPoints: null,
      createdAt: at,
    });
    await expect(
      clients.replaceAopMembers(company['id'], [link(company['id'], person['id'])]),
    ).rejects.toBeInstanceOf(AopMemberRuleError);
    await expect(
      clients.replaceAopMembers(aop['id'], [link(aop['id'], company['id'])]),
    ).rejects.toBeInstanceOf(AopMemberRuleError);
    await expect(
      clients.replaceAopMembers(aop['id'], [
        link(aop['id'], person['id']),
        link(aop['id'], person['id']),
      ]),
    ).rejects.toBeInstanceOf(AopMemberRuleError);
  });
});
