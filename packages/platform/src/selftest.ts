import { evaluateInstallConfig } from './config-posture.js';
import { evaluateDatabasePosture } from './database-posture.js';
import { scanText } from './secret-scan.js';
import { evaluateWorkflowPolicy } from './workflow-policy.js';

export interface GateSelfTestCase {
  readonly id: string;
  readonly rejected: boolean;
}

export interface GateSelfTestResult {
  readonly check: 'gate-selftest';
  readonly ok: boolean;
  readonly cases: readonly GateSelfTestCase[];
  readonly failed: readonly string[];
}

/**
 * Proves that each gate rejects a deliberately failing input. CI runs this so
 * the "CI blocks a deliberately failing check" exit criterion is demonstrated
 * on every build, not only during a manual test.
 */
export function runGateSelfTest(): GateSelfTestResult {
  const fakeAwsKey = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
  const secretRejected = scanText('fixture.txt', `aws_access_key_id = "${fakeAwsKey}"`).length > 0;

  const badWorkflow = [
    'name: Unsafe',
    'on:',
    '  pull_request:',
    'permissions:',
    '  contents: read',
    'jobs:',
    '  deploy:',
    '    environment: production',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - run: echo "${{ secrets.PRODUCTION_DATABASE_URL }}"',
    '',
  ].join('\n');
  const workflowRejected = evaluateWorkflowPolicy('unsafe.yml', badWorkflow).length > 0;

  // A workflow that would connect to an install with a server credential.
  const serverWorkflow = [
    'name: Push to firm',
    'on:',
    '  push:',
    '    tags: [v*]',
    'permissions:',
    '  contents: read',
    'jobs:',
    '  push:',
    '    environment: production',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - run: ssh deploy@firm.example.test taxdesk upgrade 1.0.0',
    '        env:',
    '          KEY: ${{ secrets.FIRM_SSH_KEY }}',
    '',
  ].join('\n');
  const serverAccessRejected = evaluateWorkflowPolicy('push.yml', serverWorkflow).some(
    (violation) =>
      violation.ruleId === 'SERVER_ACCESS_FORBIDDEN' ||
      violation.ruleId === 'SERVER_SECRET_FORBIDDEN',
  );

  // An install stack that publishes PostgreSQL and runs an unpinned image.
  const unsafeStack = evaluateInstallConfig({
    composeYaml: [
      'services:',
      '  app:',
      '    image: ghcr.io/vendor/taxdesk:latest',
      '  postgres:',
      '    image: postgres',
      "    ports: ['5432:5432']",
      '',
    ].join('\n'),
    envExample: 'POSTGRES_PASSWORD=hunter2hunter2\n',
    caddyfile: '',
  });
  const unsafeStackRejected = !unsafeStack.ok;

  // TD-015: an app that would receive the SMTP password and signs in as the owner.
  const leakyApp = evaluateInstallConfig({
    composeYaml: [
      'services:',
      '  app:',
      '    image: ${TAXDESK_IMAGE:?required}',
      '    environment:',
      '      DATABASE_URL: postgres://taxdesk:${POSTGRES_PASSWORD:?required}@postgres/taxdesk',
      '      SMTP_PASSWORD: ${SMTP_PASSWORD:-}',
      '  backup:',
      '    image: ${TAXDESK_IMAGE:?required}',
      '  postgres:',
      '    image: postgres:17',
      '    environment:',
      '      POSTGRES_USER: taxdesk',
      '',
    ].join('\n'),
    envExample: 'TAXDESK_IMAGE=ghcr.io/<owner>/taxdesk:<version>\n',
    caddyfile: '',
  });
  const leakyAppRejected =
    leakyApp.failed.includes('SERVICE_SECRETS_SCOPED') &&
    leakyApp.failed.includes('SERVICE_DATABASE_ROLES');

  // A database session over plaintext as a superuser that owns the database.
  const databasePostureRejected = !evaluateDatabasePosture(
    {
      tls_in_use: false,
      rolsuper: true,
      rolcreatedb: true,
      rolcreaterole: true,
      rolreplication: true,
      rolbypassrls: true,
      owns_database: true,
      owns_objects: true,
    },
    'postgres://selftest@db.example.test/taxdesk?sslmode=disable',
  ).ok;

  const cases: GateSelfTestCase[] = [
    { id: 'SECRET_PATTERN_REJECTED', rejected: secretRejected },
    { id: 'UNSAFE_WORKFLOW_REJECTED', rejected: workflowRejected },
    { id: 'SERVER_ACCESS_WORKFLOW_REJECTED', rejected: serverAccessRejected },
    { id: 'UNSAFE_INSTALL_STACK_REJECTED', rejected: unsafeStackRejected },
    { id: 'APP_WITH_OTHER_SERVICE_SECRET_REJECTED', rejected: leakyAppRejected },
    { id: 'FAILING_DATABASE_POSTURE_REJECTED', rejected: databasePostureRejected },
  ];
  const failed = cases.filter((entry) => !entry.rejected).map((entry) => entry.id);
  return { check: 'gate-selftest', ok: failed.length === 0, cases, failed };
}
