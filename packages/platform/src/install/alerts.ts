import { sendMail, type SmtpSecurity } from './smtp.js';
import { settingValue, type Env } from './settings.js';
import type { FetchFn } from './s3.js';

/**
 * Install alerts (ADR 0018 decision 9, ADR 0019 decision 4). The backup
 * service runs the health checks every hour and sends an alert when a check
 * starts failing, a reminder while it keeps failing, and a notice when it
 * recovers. Dedupe state is kept on the state volume so a restart does not
 * repeat alerts. An alert holds the check id and its detail text, which never
 * contains a secret.
 */

export interface AlertCheck {
  readonly id: string;
  readonly status: 'ok' | 'warn' | 'fail';
  readonly detail: string;
}

export interface AlertState {
  readonly schemaVersion: 1;
  /** Failing check id → when it was first and last alerted. */
  readonly failing: Record<string, { since: string; lastAlertAt: string }>;
}

export const EMPTY_ALERT_STATE: AlertState = { schemaVersion: 1, failing: {} };

export interface AlertMessage {
  readonly kind: 'failing' | 'still-failing' | 'recovered';
  readonly checkId: string;
  readonly detail: string;
}

/** How often an alert repeats while a check keeps failing. */
export const REMIND_AFTER_MS = 24 * 60 * 60 * 1000;

/**
 * Compares the latest results with the dedupe state. Returns the messages to
 * send and the state to save once they are sent. A warning is not alerted.
 */
export function planAlerts(
  checks: readonly AlertCheck[],
  state: AlertState,
  now: Date,
  remindAfterMs = REMIND_AFTER_MS,
): { messages: AlertMessage[]; next: AlertState } {
  const messages: AlertMessage[] = [];
  const failing: AlertState['failing'] = {};
  const at = now.toISOString();
  for (const check of checks) {
    const previous = state.failing[check.id];
    if (check.status === 'fail') {
      if (previous === undefined) {
        messages.push({ kind: 'failing', checkId: check.id, detail: check.detail });
        failing[check.id] = { since: at, lastAlertAt: at };
      } else if (now.getTime() - new Date(previous.lastAlertAt).getTime() >= remindAfterMs) {
        messages.push({ kind: 'still-failing', checkId: check.id, detail: check.detail });
        failing[check.id] = { since: previous.since, lastAlertAt: at };
      } else {
        failing[check.id] = previous;
      }
    } else if (previous !== undefined) {
      messages.push({ kind: 'recovered', checkId: check.id, detail: check.detail });
    }
  }
  return { messages, next: { schemaVersion: 1, failing } };
}

export function parseAlertState(text: string | undefined): AlertState {
  if (text === undefined) return EMPTY_ALERT_STATE;
  try {
    const parsed = JSON.parse(text) as Partial<AlertState>;
    if (parsed.schemaVersion !== 1 || typeof parsed.failing !== 'object') {
      return EMPTY_ALERT_STATE;
    }
    return { schemaVersion: 1, failing: parsed.failing };
  } catch {
    return EMPTY_ALERT_STATE;
  }
}

const LABEL: Record<AlertMessage['kind'], string> = {
  failing: 'FAILING',
  'still-failing': 'STILL FAILING',
  recovered: 'RECOVERED',
};

export function alertSubject(domain: string, messages: readonly AlertMessage[]): string {
  const worst = messages.some((message) => message.kind !== 'recovered') ? 'Problem' : 'Recovered';
  return `[TaxDesk ${domain}] ${worst}: ${messages.map((message) => message.checkId).join(', ')}`;
}

export function alertText(domain: string, messages: readonly AlertMessage[], now: Date): string {
  const lines = [
    `TaxDesk install ${domain} health report at ${now.toISOString()}.`,
    '',
    ...messages.map((message) => `${LABEL[message.kind]}  ${message.checkId}: ${message.detail}`),
    '',
    'Run `taxdesk doctor` on the server for the full report.',
  ];
  return lines.join('\n');
}

export interface AlertSender {
  readonly channel: 'email' | 'webhook';
  send(subject: string, text: string, messages: readonly AlertMessage[]): Promise<void>;
}

export class AlertDeliveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AlertDeliveryError';
  }
}

/** Builds the configured channel from the env file. */
export function createAlertSender(
  env: Env,
  deps: { fetch: FetchFn; now: () => Date },
): AlertSender {
  const domain = settingValue(env, 'TAXDESK_DOMAIN');
  const channel = settingValue(env, 'ALERT_CHANNEL');
  if (channel === 'email') {
    const username = settingValue(env, 'SMTP_USERNAME');
    return {
      channel: 'email',
      async send(subject, text) {
        await sendMail({
          host: settingValue(env, 'SMTP_HOST'),
          port: Number(settingValue(env, 'SMTP_PORT')),
          security: settingValue(env, 'SMTP_SECURITY') as SmtpSecurity,
          ...(username === '' ? {} : { username, password: settingValue(env, 'SMTP_PASSWORD') }),
          from: settingValue(env, 'SMTP_FROM'),
          to: settingValue(env, 'ALERT_EMAIL_TO')
            .split(',')
            .map((address) => address.trim())
            .filter((address) => address !== ''),
          subject,
          text,
          heloName: domain === '' ? 'taxdesk.local' : domain,
          now: deps.now,
        });
      },
    };
  }
  if (channel === 'webhook') {
    const url = settingValue(env, 'ALERT_WEBHOOK_URL');
    return {
      channel: 'webhook',
      async send(subject, text, messages) {
        let response: Response;
        try {
          response = await deps.fetch(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              source: 'taxdesk',
              install: domain,
              at: deps.now().toISOString(),
              subject,
              text,
              alerts: messages,
            }),
            signal: AbortSignal.timeout(20_000),
          });
        } catch {
          throw new AlertDeliveryError('The alert webhook could not be reached.');
        }
        if (!response.ok) {
          throw new AlertDeliveryError(
            `The alert webhook answered HTTP ${String(response.status)}.`,
          );
        }
      },
    };
  }
  throw new AlertDeliveryError('ALERT_CHANNEL must be email or webhook.');
}
