import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  caddyClientIpHeaders,
  composeVariables,
  envAssignments,
  evaluateInstallConfig,
  type InstallConfigSources,
} from './config-posture.js';

const REPOSITORY_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

const COMPOSE = `
name: taxdesk
x-owner: &owner postgres://taxdesk:\${POSTGRES_PASSWORD:?required}@postgres:5432/taxdesk
services:
  app:
    image: \${TAXDESK_IMAGE:?required}
    environment:
      DATABASE_URL: postgres://taxdesk_app:\${APP_DATABASE_PASSWORD:?required}@postgres:5432/taxdesk
      MFA_ENCRYPTION_KEY: \${MFA_ENCRYPTION_KEY:?required}
      APP_PUBLIC_URL: https://\${TAXDESK_DOMAIN:?required}
      CLIENT_IP_HEADER: X-TaxDesk-Client-IP
    networks: [backend, edge]
    read_only: true
    cap_drop: [ALL]
    security_opt: ['no-new-privileges:true']
  backup:
    image: \${TAXDESK_IMAGE:?required}
    environment:
      DATABASE_URL: postgres://taxdesk_backup:\${BACKUP_DATABASE_PASSWORD:?required}@postgres:5432/taxdesk
      BACKUP_ENCRYPTION_KEY: \${BACKUP_ENCRYPTION_KEY:?required}
      SMTP_PASSWORD: \${SMTP_PASSWORD:-}
    networks:
      - backend
    read_only: true
    cap_drop: [ALL]
    security_opt: ['no-new-privileges:true']
  migrate:
    image: \${TAXDESK_IMAGE:?required}
    profiles: [tools]
    environment:
      DATABASE_URL: *owner
    networks:
      - backend
    read_only: true
    cap_drop: [ALL]
    security_opt: ['no-new-privileges:true']
  postgres:
    image: postgres:17
    environment:
      POSTGRES_USER: taxdesk
      POSTGRES_PASSWORD: \${POSTGRES_PASSWORD:?required}
    networks: [backend]
  caddy:
    image: caddy:2.11
    ports: ['80:80', '443:443']
    networks: [edge]
networks:
  backend:
    internal: true
  edge: {}
`;

const ENV_EXAMPLE = `# Example
TAXDESK_IMAGE=ghcr.io/<owner>/taxdesk:<version>
TAXDESK_DOMAIN=taxdesk.example.com
POSTGRES_PASSWORD=<generated>
APP_DATABASE_PASSWORD=<generated>
BACKUP_DATABASE_PASSWORD=<generated>
MFA_ENCRYPTION_KEY=<generated>
BACKUP_ENCRYPTION_KEY=<generated>
SMTP_PASSWORD=<smtp-password>
ONEDRIVE_CLIENT_SECRET=
`;

const CADDYFILE = `{$TAXDESK_DOMAIN} {
	reverse_proxy app:8787 {
		header_up X-TaxDesk-Client-IP {client_ip}
		header_up -X-Real-IP
	}
}
`;

function sources(overrides: Partial<InstallConfigSources> = {}): InstallConfigSources {
  return { composeYaml: COMPOSE, envExample: ENV_EXAMPLE, caddyfile: CADDYFILE, ...overrides };
}

function failed(overrides: Partial<InstallConfigSources>): readonly string[] {
  return evaluateInstallConfig(sources(overrides)).failed;
}

describe('evaluateInstallConfig', () => {
  it('accepts a hardened stack with a documented, placeholder-only env example', () => {
    const report = evaluateInstallConfig(sources());
    expect(report.failed).toEqual([]);
    expect(report.ok).toBe(true);
  });

  it('rejects compose.yml that does not parse', () => {
    expect(failed({ composeYaml: 'services: [' })).toContain('COMPOSE_VALID');
  });

  it('rejects a published PostgreSQL port', () => {
    const composeYaml = COMPOSE.replace(
      '    image: postgres:17\n',
      "    image: postgres:17\n    ports: ['5432:5432']\n",
    );
    expect(failed({ composeYaml })).toEqual(['POSTGRES_NO_PUBLISHED_PORT']);
  });

  it('rejects PostgreSQL on a network that is not internal, or on the default network', () => {
    const shared = COMPOSE.replace('    networks: [backend]\n', '    networks: [backend, edge]\n');
    expect(failed({ composeYaml: shared })).toEqual(['POSTGRES_INTERNAL_NETWORK_ONLY']);
    const defaulted = COMPOSE.replace('    networks: [backend]\n', '');
    expect(failed({ composeYaml: defaulted })).toEqual(['POSTGRES_INTERNAL_NETWORK_ONLY']);
  });

  it('rejects an app container that is writable, root, or keeps capabilities', () => {
    for (const composeYaml of [
      COMPOSE.replace('    read_only: true\n', ''),
      COMPOSE.replace('    cap_drop: [ALL]\n', ''),
      COMPOSE.replace("    security_opt: ['no-new-privileges:true']\n", ''),
      COMPOSE.replace('    read_only: true\n', '    read_only: true\n    user: root\n'),
    ]) {
      expect(failed({ composeYaml })).toEqual(['APP_CONTAINERS_HARDENED']);
    }
  });

  it('rejects a privileged service or one that mounts the Docker socket', () => {
    const composeYaml = COMPOSE.replace(
      '    image: caddy:2.11\n',
      '    image: caddy:2.11\n    volumes: [/var/run/docker.sock:/var/run/docker.sock]\n',
    );
    expect(failed({ composeYaml })).toEqual(['NO_PRIVILEGED_CONTAINERS']);
  });

  it('rejects a literal or latest TaxDesk image', () => {
    const literal = COMPOSE.replace(
      '    image: ${TAXDESK_IMAGE:?required}\n',
      '    image: ghcr.io/vendor/taxdesk:1.0.0\n',
    );
    expect(failed({ composeYaml: literal })).toContain('IMAGE_PINNED_BY_VARIABLE');
    const latest = ENV_EXAMPLE.replace(
      'TAXDESK_IMAGE=ghcr.io/<owner>/taxdesk:<version>',
      'TAXDESK_IMAGE=ghcr.io/<owner>/taxdesk:latest',
    );
    expect(failed({ envExample: latest })).toEqual(['IMAGE_PINNED_BY_VARIABLE']);
  });

  it('rejects an unpinned or latest third-party image', () => {
    for (const image of ['caddy', 'caddy:latest']) {
      const composeYaml = COMPOSE.replace('image: caddy:2.11', `image: ${image}`);
      expect(failed({ composeYaml })).toEqual(['THIRD_PARTY_IMAGES_PINNED']);
    }
  });

  it('rejects a compose variable the env example does not document', () => {
    const composeYaml = COMPOSE.replace(
      '      CLIENT_IP_HEADER: X-TaxDesk-Client-IP\n',
      '      CLIENT_IP_HEADER: X-TaxDesk-Client-IP\n      BACKUP_BUCKET: ${BACKUP_BUCKET}\n',
    );
    const report = evaluateInstallConfig(sources({ composeYaml }));
    expect(report.failed).toEqual(['ENV_VARIABLES_DOCUMENTED']);
    expect(report.checks.find((c) => c.id === 'ENV_VARIABLES_DOCUMENTED')?.detail).toContain(
      'BACKUP_BUCKET',
    );
    // A new variable is accepted as soon as the example documents it.
    expect(failed({ composeYaml, envExample: `${ENV_EXAMPLE}BACKUP_BUCKET=<bucket>\n` })).toEqual(
      [],
    );
  });

  it('rejects a real-looking secret in the env example', () => {
    const envExample = ENV_EXAMPLE.replace(
      'MFA_ENCRYPTION_KEY=<generated>',
      'MFA_ENCRYPTION_KEY=q8Zx3mV0pL2nR7tY1uI4oP6aS9dF5gH8jK0lZ2xC4vB',
    );
    expect(failed({ envExample })).toEqual(['ENV_EXAMPLE_PLACEHOLDERS_ONLY']);
  });

  it('rejects a secret written inline in compose.yml', () => {
    const composeYaml = COMPOSE.replace(
      'POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:?required}',
      'POSTGRES_PASSWORD: hunter2hunter2',
    );
    expect(failed({ composeYaml })).toEqual(['COMPOSE_NO_INLINE_SECRETS']);
    const inlineUrl = COMPOSE.replace(
      'postgres://taxdesk_app:${APP_DATABASE_PASSWORD:?required}@',
      'postgres://taxdesk_app:hunter2@',
    );
    expect(failed({ composeYaml: inlineUrl })).toContain('COMPOSE_NO_INLINE_SECRETS');
  });

  it('rejects an app that would receive a backup, SMTP, registry or owner secret (TD-015)', () => {
    for (const [line, secret] of [
      ['      SMTP_PASSWORD: ${SMTP_PASSWORD:-}\n', 'SMTP_PASSWORD'],
      [
        '      BACKUP_ENCRYPTION_KEY: ${BACKUP_ENCRYPTION_KEY:?required}\n',
        'BACKUP_ENCRYPTION_KEY',
      ],
      [
        '      BACKUP_S3_SECRET_ACCESS_KEY: ${BACKUP_S3_SECRET_ACCESS_KEY:-}\n',
        'BACKUP_S3_SECRET_ACCESS_KEY',
      ],
      ['      ALERT_WEBHOOK_URL: ${ALERT_WEBHOOK_URL:-}\n', 'ALERT_WEBHOOK_URL'],
      ['      TAXDESK_REGISTRY_TOKEN: ${TAXDESK_REGISTRY_TOKEN:-}\n', 'TAXDESK_REGISTRY_TOKEN'],
      // A secret interpolated into another value is received just the same.
      [
        '      OWNER_URL: postgres://x:${POSTGRES_PASSWORD:?required}@postgres/taxdesk\n',
        'POSTGRES_PASSWORD',
      ],
    ] as const) {
      const composeYaml = COMPOSE.replace(
        '      CLIENT_IP_HEADER: X-TaxDesk-Client-IP\n',
        `      CLIENT_IP_HEADER: X-TaxDesk-Client-IP\n${line}`,
      );
      const envExample = `${ENV_EXAMPLE}${secret}=<placeholder>\n`;
      const report = evaluateInstallConfig(sources({ composeYaml, envExample }));
      expect(report.failed).toEqual(['SERVICE_SECRETS_SCOPED']);
      expect(report.checks.find((c) => c.id === 'SERVICE_SECRETS_SCOPED')?.detail).toContain(
        `app: ${secret}`,
      );
    }
  });

  it('rejects an app or backup service that loads the whole env file', () => {
    const composeYaml = COMPOSE.replace(
      '  app:\n    image: ${TAXDESK_IMAGE:?required}\n',
      '  app:\n    image: ${TAXDESK_IMAGE:?required}\n    env_file: [/opt/taxdesk/taxdesk.env]\n',
    );
    expect(failed({ composeYaml })).toEqual(['SERVICE_SECRETS_SCOPED']);
  });

  it("rejects a backup service that would receive the app's keys", () => {
    const composeYaml = COMPOSE.replace(
      '      SMTP_PASSWORD: ${SMTP_PASSWORD:-}\n',
      '      SMTP_PASSWORD: ${SMTP_PASSWORD:-}\n      MFA_ENCRYPTION_KEY: ${MFA_ENCRYPTION_KEY:?required}\n',
    );
    expect(failed({ composeYaml })).toEqual(['SERVICE_SECRETS_SCOPED']);
  });

  it('rejects an app or backup service that signs in as the database owner', () => {
    const appAsOwner = COMPOSE.replace(
      'postgres://taxdesk_app:${APP_DATABASE_PASSWORD:?required}@',
      'postgres://taxdesk:${APP_DATABASE_PASSWORD:?required}@',
    );
    expect(failed({ composeYaml: appAsOwner })).toEqual(['SERVICE_DATABASE_ROLES']);
    const backupAsSuperuser = COMPOSE.replace(
      'postgres://taxdesk_backup:${BACKUP_DATABASE_PASSWORD:?required}@',
      'postgres://postgres:${BACKUP_DATABASE_PASSWORD:?required}@',
    );
    expect(failed({ composeYaml: backupAsSuperuser })).toEqual(['SERVICE_DATABASE_ROLES']);
    // The owner's own password in the app's URL fails both rules.
    const ownerUrl = COMPOSE.replace(
      'postgres://taxdesk_app:${APP_DATABASE_PASSWORD:?required}@',
      'postgres://taxdesk:${POSTGRES_PASSWORD:?required}@',
    );
    expect(failed({ composeYaml: ownerUrl })).toEqual([
      'SERVICE_SECRETS_SCOPED',
      'SERVICE_DATABASE_ROLES',
    ]);
  });

  it('rejects a second client-address header or one the app does not read', () => {
    const twoHeaders = CADDYFILE.replace(
      '\t\theader_up -X-Real-IP\n',
      '\t\theader_up X-Forwarded-For {client_ip}\n',
    );
    expect(failed({ caddyfile: twoHeaders })).toEqual(['CLIENT_IP_HEADER_CONSISTENT']);
    const mismatch = COMPOSE.replace(
      'CLIENT_IP_HEADER: X-TaxDesk-Client-IP',
      'CLIENT_IP_HEADER: CF-Connecting-IP',
    );
    expect(failed({ composeYaml: mismatch })).toEqual(['CLIENT_IP_HEADER_CONSISTENT']);
    const missing = CADDYFILE.replace('\t\theader_up X-TaxDesk-Client-IP {client_ip}\n', '');
    expect(failed({ caddyfile: missing })).toEqual(['CLIENT_IP_HEADER_CONSISTENT']);
  });
});

describe('parsers', () => {
  it('finds every interpolated variable and whether it always has a default', () => {
    const variables = composeVariables('a: ${A:-x}\nb: ${B:?err} $C $$D ${E}\nf: ${A}');
    expect([...variables.keys()].sort()).toEqual(['A', 'B', 'C', 'E']);
    expect(variables.get('A')?.hasDefault).toBe(false);
    expect(composeVariables('x: ${A:-1}').get('A')?.hasDefault).toBe(true);
  });

  it('reads assignments, including commented examples', () => {
    const env = envAssignments('A=1\n# B=<x>\n  C=\nnot a line\n');
    expect([...env.keys()]).toEqual(['A', 'B', 'C']);
    expect(env.get('B')).toEqual({ value: '<x>', commented: true });
  });

  it('ignores header removals and comments in the Caddyfile', () => {
    expect(
      caddyClientIpHeaders(
        '# header_up X-A {client_ip}\nheader_up -X-B\nheader_up X-C {client_ip}',
      ),
    ).toEqual(['X-C']);
  });
});

describe('committed install bundle', () => {
  it('passes every config posture check', async () => {
    const read = (path: string): Promise<string> => readFile(join(REPOSITORY_ROOT, path), 'utf8');
    const report = evaluateInstallConfig({
      composeYaml: await read('deploy/compose.yml'),
      envExample: await read('deploy/taxdesk.env.example'),
      caddyfile: await read('deploy/caddy/Caddyfile'),
    });
    expect(report.failed).toEqual([]);
  });
});
