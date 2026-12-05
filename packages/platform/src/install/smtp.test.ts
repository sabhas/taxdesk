import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TLSSocket } from 'node:tls';
import { afterEach, describe, expect, it } from 'vitest';
import { dotStuff, sendMail, SmtpError } from './smtp.js';

interface FakeServerOptions {
  readonly starttls?: { key: string; cert: string };
  readonly rejectRcpt?: boolean;
}

/** A scripted SMTP server that records every command it receives. */
function fakeSmtpServer(options: FakeServerOptions = {}): Promise<{
  server: Server;
  port: number;
  commands: string[];
  data: string[];
}> {
  const commands: string[] = [];
  const data: string[] = [];
  const server = createServer((plain: Socket) => {
    let socket: Socket | TLSSocket = plain;
    let inData = false;
    let message = '';
    let buffer = '';
    let secure = false;
    const send = (line: string): void => {
      socket.write(`${line}\r\n`);
    };
    const onLine = (line: string): void => {
      if (inData) {
        if (line === '.') {
          inData = false;
          data.push(message);
          send('250 2.0.0 queued');
        } else {
          message += `${line}\n`;
        }
        return;
      }
      commands.push(line);
      const verb = line.split(' ')[0]?.toUpperCase();
      if (verb === 'EHLO') {
        const starttls = options.starttls !== undefined && !secure;
        send('250-fake.smtp.test');
        if (starttls) send('250-STARTTLS');
        send('250 AUTH PLAIN');
      } else if (verb === 'STARTTLS' && options.starttls !== undefined) {
        send('220 ready');
        socket.removeAllListeners('data');
        const tls = new TLSSocket(plain, {
          isServer: true,
          key: options.starttls.key,
          cert: options.starttls.cert,
        });
        secure = true;
        socket = tls;
        attach(tls);
      } else if (verb === 'AUTH') send('235 ok');
      else if (verb === 'MAIL') send('250 ok');
      else if (verb === 'RCPT') send(options.rejectRcpt === true ? '550 no such user' : '250 ok');
      else if (verb === 'DATA') {
        inData = true;
        message = '';
        send('354 go');
      } else if (verb === 'QUIT') {
        send('221 bye');
        socket.end();
      } else send('502 unknown');
    };
    const attach = (s: Socket | TLSSocket): void => {
      s.setEncoding('utf8');
      s.on('data', (chunk: string) => {
        buffer += chunk;
        let index = buffer.indexOf('\r\n');
        while (index >= 0) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          onLine(line);
          index = buffer.indexOf('\r\n');
        }
      });
      s.on('error', () => undefined);
    };
    attach(plain);
    send('220 fake.smtp.test ESMTP');
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        server,
        port: typeof address === 'object' && address !== null ? address.port : 0,
        commands,
        data,
      });
    });
  });
}

const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

const message = {
  host: '127.0.0.1',
  from: 'alerts@firm.example',
  to: ['ops@vendor.example', 'owner@firm.example'],
  subject: 'Problem: LAST_BACKUP',
  text: 'line one\n.leading dot\nline three',
};

function selfSignedCertificate(): { key: string; cert: string } | null {
  const dir = mkdtempSync(join(tmpdir(), 'taxdesk-smtp-'));
  try {
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-days',
        '1',
        '-subj',
        '/CN=localhost',
        '-keyout',
        join(dir, 'k'),
        '-out',
        join(dir, 'c'),
      ],
      { stdio: 'ignore' },
    );
    return {
      key: readFileSync(join(dir, 'k'), 'utf8'),
      cert: readFileSync(join(dir, 'c'), 'utf8'),
    };
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const certificate = selfSignedCertificate();

describe('SMTP client', () => {
  it('runs the submission dialogue and dot-stuffs the body', async () => {
    const fake = await fakeSmtpServer();
    servers.push(fake.server);
    await sendMail({
      ...message,
      port: fake.port,
      security: 'none',
      heloName: 'taxdesk.firm.example',
    });
    expect(fake.commands).toEqual([
      'EHLO taxdesk.firm.example',
      'MAIL FROM:<alerts@firm.example>',
      'RCPT TO:<ops@vendor.example>',
      'RCPT TO:<owner@firm.example>',
      'DATA',
      'QUIT',
    ]);
    expect(fake.data[0]).toContain('Subject: Problem: LAST_BACKUP\n');
    expect(fake.data[0]).toContain('\n..leading dot\n');
  });

  it('refuses to send a password without TLS', async () => {
    const fake = await fakeSmtpServer();
    servers.push(fake.server);
    await expect(
      sendMail({ ...message, port: fake.port, security: 'none', username: 'u', password: 'p' }),
    ).rejects.toThrow(/AUTH \(refused without TLS\)/u);
    expect(fake.commands.some((command) => command.startsWith('AUTH'))).toBe(false);
  });

  it('stops when STARTTLS is required but not offered', async () => {
    const fake = await fakeSmtpServer();
    servers.push(fake.server);
    await expect(
      sendMail({ ...message, port: fake.port, security: 'starttls', username: 'u', password: 'p' }),
    ).rejects.toThrow(/STARTTLS \(not offered\)/u);
  });

  it('reports the reply code of a refused recipient', async () => {
    const fake = await fakeSmtpServer({ rejectRcpt: true });
    servers.push(fake.server);
    const error = await sendMail({ ...message, port: fake.port, security: 'none' }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(SmtpError);
    expect((error as SmtpError).replyCode).toBe(550);
  });

  it.skipIf(certificate === null)(
    'upgrades with STARTTLS, then authenticates with AUTH PLAIN',
    async () => {
      const fake = await fakeSmtpServer(certificate === null ? {} : { starttls: certificate });
      servers.push(fake.server);
      await sendMail({
        ...message,
        port: fake.port,
        security: 'starttls',
        username: 'alerts',
        password: 'smtp-password',
        tls: { rejectUnauthorized: false },
      });
      expect(fake.commands.slice(0, 4)).toEqual([
        'EHLO taxdesk.local',
        'STARTTLS',
        'EHLO taxdesk.local',
        `AUTH PLAIN ${Buffer.from('\u0000alerts\u0000smtp-password').toString('base64')}`,
      ]);
      expect(fake.data).toHaveLength(1);
    },
  );

  it('dot-stuffs lines and normalises line endings', () => {
    expect(dotStuff('a\n.b\r\n..c')).toBe('a\r\n..b\r\n...c');
  });
});
