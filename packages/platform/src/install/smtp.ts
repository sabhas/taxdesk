import { isIP, connect as netConnect, type Socket } from 'node:net';
import { connect as tlsConnect, type ConnectionOptions, type TLSSocket } from 'node:tls';
import { randomBytes } from 'node:crypto';

/**
 * A minimal SMTP submission client for install alerts (TD-012): implicit TLS
 * (port 465) or STARTTLS (port 587), AUTH PLAIN, one message. It refuses to
 * send a password over an unencrypted connection. Server replies are never
 * printed in full: errors carry the reply code only.
 */

export type SmtpSecurity = 'starttls' | 'tls' | 'none';

export interface SmtpOptions {
  readonly host: string;
  readonly port: number;
  readonly security: SmtpSecurity;
  readonly username?: string;
  readonly password?: string;
  readonly from: string;
  readonly to: readonly string[];
  readonly subject: string;
  readonly text: string;
  readonly heloName?: string;
  readonly timeoutMs?: number;
  /** Extra TLS options, for tests (a self-signed certificate). */
  readonly tls?: ConnectionOptions;
  readonly now?: () => Date;
}

export class SmtpError extends Error {
  constructor(
    readonly stage: string,
    readonly replyCode: number | null,
  ) {
    super(`SMTP ${stage} failed${replyCode === null ? '' : ` with reply ${String(replyCode)}`}.`);
    this.name = 'SmtpError';
  }
}

interface Reply {
  readonly code: number;
  readonly lines: readonly string[];
}

/** Reads complete SMTP replies (`250-…` continuation lines, then `250 …`). */
class ReplyReader {
  private buffer = '';
  private readonly waiting: ((reply: Reply | Error) => void)[] = [];
  private readonly ready: (Reply | Error)[] = [];
  private lines: string[] = [];

  attach(socket: Socket | TLSSocket): void {
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      this.buffer += chunk;
      let index = this.buffer.indexOf('\n');
      while (index >= 0) {
        const line = this.buffer.slice(0, index).replace(/\r$/u, '');
        this.buffer = this.buffer.slice(index + 1);
        this.line(line);
        index = this.buffer.indexOf('\n');
      }
    });
  }

  fail(error: Error): void {
    this.push(error);
  }

  private line(line: string): void {
    const match = /^(\d{3})([ -])(.*)$/u.exec(line);
    if (match === null) {
      this.push(new SmtpError('reply', null));
      return;
    }
    this.lines.push(match[3] ?? '');
    if (match[2] === ' ') {
      const reply = { code: Number(match[1]), lines: this.lines };
      this.lines = [];
      this.push(reply);
    }
  }

  private push(item: Reply | Error): void {
    const waiter = this.waiting.shift();
    if (waiter === undefined) this.ready.push(item);
    else waiter(item);
  }

  next(): Promise<Reply> {
    const item = this.ready.shift();
    if (item !== undefined) {
      return item instanceof Error ? Promise.reject(item) : Promise.resolve(item);
    }
    return new Promise((resolve, reject) => {
      this.waiting.push((value) => {
        if (value instanceof Error) reject(value);
        else resolve(value);
      });
    });
  }

  /** Drops buffered input; called after STARTTLS so nothing sent in clear is trusted. */
  reset(): void {
    this.buffer = '';
    this.lines = [];
    this.ready.length = 0;
  }
}

/** Escapes leading dots and normalises line endings for the DATA section. */
export function dotStuff(text: string): string {
  return text
    .replace(/\r?\n/gu, '\r\n')
    .split('\r\n')
    .map((line) => (line.startsWith('.') ? `.${line}` : line))
    .join('\r\n');
}

function headerSafe(value: string): string {
  return value.replace(/[\r\n]+/gu, ' ').trim();
}

export function buildMessage(options: SmtpOptions, at: Date): string {
  const domain = options.from.split('@')[1] ?? 'localhost';
  const headers = [
    `From: ${headerSafe(options.from)}`,
    `To: ${options.to.map(headerSafe).join(', ')}`,
    `Subject: ${headerSafe(options.subject)}`,
    `Date: ${at.toUTCString()}`,
    `Message-ID: <${randomBytes(12).toString('hex')}@${headerSafe(domain)}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: 8bit',
  ];
  return `${headers.join('\r\n')}\r\n\r\n${dotStuff(options.text)}\r\n.\r\n`;
}

export async function sendMail(options: SmtpOptions): Promise<void> {
  // SNI takes a host name only (RFC 6066).
  const sni = isIP(options.host) === 0 ? { servername: options.host } : {};
  const timeoutMs = options.timeoutMs ?? 20_000;
  const helo = options.heloName ?? 'taxdesk.local';
  const reader = new ReplyReader();
  let socket: Socket | TLSSocket = await new Promise<Socket | TLSSocket>((resolve, reject) => {
    const onError = (): void => {
      reject(new SmtpError('connect', null));
    };
    const s =
      options.security === 'tls'
        ? tlsConnect({ host: options.host, port: options.port, ...sni, ...options.tls }, () => {
            resolve(s);
          })
        : netConnect({ host: options.host, port: options.port }, () => {
            resolve(s);
          });
    s.once('error', onError);
  });
  socket.setTimeout(timeoutMs, () => {
    reader.fail(new SmtpError('timeout', null));
    socket.destroy();
  });
  socket.on('error', () => {
    reader.fail(new SmtpError('connection', null));
  });
  reader.attach(socket);

  const write = (line: string): void => {
    socket.write(line);
  };
  const expect = async (stage: string, ...codes: number[]): Promise<Reply> => {
    const reply = await reader.next();
    if (!codes.includes(reply.code)) throw new SmtpError(stage, reply.code);
    return reply;
  };

  try {
    await expect('greeting', 220);
    write(`EHLO ${helo}\r\n`);
    let ehlo = await expect('EHLO', 250);
    if (options.security === 'starttls') {
      if (!ehlo.lines.some((line) => /^STARTTLS\b/iu.test(line))) {
        throw new SmtpError('STARTTLS (not offered)', null);
      }
      write('STARTTLS\r\n');
      await expect('STARTTLS', 220);
      reader.reset();
      const plain = socket;
      plain.removeAllListeners('data');
      socket = await new Promise<TLSSocket>((resolve, reject) => {
        const secure = tlsConnect({ socket: plain, ...sni, ...options.tls }, () => {
          resolve(secure);
        });
        secure.once('error', () => {
          reject(new SmtpError('TLS handshake', null));
        });
      });
      socket.on('error', () => {
        reader.fail(new SmtpError('connection', null));
      });
      reader.attach(socket);
      write(`EHLO ${helo}\r\n`);
      ehlo = await expect('EHLO', 250);
    }
    if (options.username !== undefined && options.username !== '') {
      if (options.security === 'none') {
        throw new SmtpError('AUTH (refused without TLS)', null);
      }
      const token = Buffer.from(
        `\u0000${options.username}\u0000${options.password ?? ''}`,
        'utf8',
      ).toString('base64');
      write(`AUTH PLAIN ${token}\r\n`);
      await expect('AUTH', 235);
    }
    write(`MAIL FROM:<${headerSafe(options.from)}>\r\n`);
    await expect('MAIL FROM', 250);
    for (const recipient of options.to) {
      write(`RCPT TO:<${headerSafe(recipient)}>\r\n`);
      await expect('RCPT TO', 250, 251);
    }
    write('DATA\r\n');
    await expect('DATA', 354);
    write(buildMessage(options, (options.now ?? (() => new Date()))()));
    await expect('message', 250);
    write('QUIT\r\n');
    await expect('QUIT', 221).catch(() => undefined);
  } finally {
    socket.destroy();
  }
}
