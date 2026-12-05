import { describe, expect, it } from 'vitest';
import {
  EMPTY_ALERT_STATE,
  alertSubject,
  createAlertSender,
  parseAlertState,
  planAlerts,
  type AlertCheck,
} from './alerts.js';

const T0 = new Date('2026-12-05T10:00:00Z');
const hours = (n: number): Date => new Date(T0.getTime() + n * 3_600_000);

const failing: AlertCheck = { id: 'LAST_BACKUP', status: 'fail', detail: 'stale' };
const ok: AlertCheck = { id: 'LAST_BACKUP', status: 'ok', detail: 'fresh' };
const disk: AlertCheck = { id: 'DISK_SPACE', status: 'warn', detail: 'low-ish' };

describe('alert dedupe', () => {
  it('alerts once when a check starts failing, not every hour', () => {
    const first = planAlerts([failing, disk], EMPTY_ALERT_STATE, T0);
    expect(first.messages).toEqual([{ kind: 'failing', checkId: 'LAST_BACKUP', detail: 'stale' }]);
    const second = planAlerts([failing], first.next, hours(1));
    expect(second.messages).toEqual([]);
    expect(second.next).toEqual(first.next);
  });

  it('reminds after a day while a check keeps failing', () => {
    const first = planAlerts([failing], EMPTY_ALERT_STATE, T0);
    const later = planAlerts([failing], first.next, hours(24));
    expect(later.messages[0]?.kind).toBe('still-failing');
    expect(later.next.failing['LAST_BACKUP']).toEqual({
      since: T0.toISOString(),
      lastAlertAt: hours(24).toISOString(),
    });
  });

  it('sends a recovery notice once and forgets the check', () => {
    const first = planAlerts([failing], EMPTY_ALERT_STATE, T0);
    const recovered = planAlerts([ok], first.next, hours(2));
    expect(recovered.messages).toEqual([
      { kind: 'recovered', checkId: 'LAST_BACKUP', detail: 'fresh' },
    ]);
    expect(planAlerts([ok], recovered.next, hours(3)).messages).toEqual([]);
  });

  it('does not alert on warnings', () => {
    expect(planAlerts([disk], EMPTY_ALERT_STATE, T0).messages).toEqual([]);
  });

  it('treats a missing or damaged state file as empty', () => {
    expect(parseAlertState(undefined)).toEqual(EMPTY_ALERT_STATE);
    expect(parseAlertState('{not json')).toEqual(EMPTY_ALERT_STATE);
    expect(parseAlertState('{"schemaVersion":2}')).toEqual(EMPTY_ALERT_STATE);
  });

  it('names the problem in the subject', () => {
    expect(
      alertSubject('taxdesk.firm.example', [
        { kind: 'failing', checkId: 'CERTIFICATE', detail: '' },
      ]),
    ).toBe('[TaxDesk taxdesk.firm.example] Problem: CERTIFICATE');
  });
});

describe('webhook channel', () => {
  it('posts JSON to the configured URL', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const sender = createAlertSender(
      {
        ALERT_CHANNEL: 'webhook',
        ALERT_WEBHOOK_URL: 'https://hooks.example.com/t/1',
        TAXDESK_DOMAIN: 'firm.example',
      },
      {
        fetch: (url, init) => {
          calls.push({ url, init });
          return Promise.resolve(new Response(null, { status: 204 }));
        },
        now: () => T0,
      },
    );
    await sender.send('subject', 'text', [
      { kind: 'failing', checkId: 'DISK_SPACE', detail: '1 GiB free' },
    ]);
    expect(calls[0]?.url).toBe('https://hooks.example.com/t/1');
    const body = JSON.parse(calls[0]?.init.body as string) as Record<string, unknown>;
    expect(body).toMatchObject({ source: 'taxdesk', install: 'firm.example', subject: 'subject' });
  });

  it('fails without echoing the URL when the webhook refuses', async () => {
    const sender = createAlertSender(
      { ALERT_CHANNEL: 'webhook', ALERT_WEBHOOK_URL: 'https://hooks.example.com/secret-token' },
      { fetch: () => Promise.resolve(new Response('', { status: 500 })), now: () => T0 },
    );
    const error = await sender.send('s', 't', []).then(
      () => new Error('sent'),
      (caught: unknown) => caught as Error,
    );
    expect(error.message).toBe('The alert webhook answered HTTP 500.');
  });
});
