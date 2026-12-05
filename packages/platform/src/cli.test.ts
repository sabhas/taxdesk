import { describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import { runCli, type PlatformCliDependencies } from './cli.js';
import type { DatabasePrivileges } from './contracts.js';
import type { DatabasePostureReport } from './database-posture.js';
import type { SecretScanResult } from './secret-scan.js';
import type { StagingSmokeResult } from './staging-smoke.js';
import type { WorkflowPolicyResult } from './workflow-policy.js';

function posture(): DatabasePostureReport {
  const privileges: DatabasePrivileges = {
    tlsInUse: true,
    connectionRequiresTls: true,
    roleIsSuperuser: false,
    roleCanCreateDatabases: false,
    roleCanCreateRoles: false,
    roleCanReplicate: false,
    roleBypassesRowLevelSecurity: false,
    roleOwnsDatabase: false,
    roleOwnsObjects: false,
  };
  return { ok: true, checks: [], failed: [], privileges };
}

function healthySmoke(): StagingSmokeResult {
  return { check: 'staging-smoke', ok: true, checks: [], failed: [], releaseVersion: 'abc123' };
}

function dependencies(overrides: Partial<PlatformCliDependencies> = {}): PlatformCliDependencies {
  const secretResult: SecretScanResult = {
    check: 'secret-scan',
    ok: true,
    scannedFiles: 1,
    findings: [],
  };
  const workflowResult: WorkflowPolicyResult = {
    check: 'workflow-policy',
    ok: true,
    workflows: [],
    violations: [],
  };
  return {
    env: {},
    cwd: '/repo',
    stdout: vi.fn(),
    stderr: vi.fn(),
    scanRepository: vi.fn(async (): Promise<SecretScanResult> => secretResult),
    evaluateRepositoryWorkflows: vi.fn(async (): Promise<WorkflowPolicyResult> => workflowResult),
    runStagingSmoke: vi.fn(async () => healthySmoke()),
    collectDatabasePosture: vi.fn(async () => posture()),
    readTextFile: vi.fn(async () => ''),
    appendTextFile: vi.fn(async () => undefined),
    ...overrides,
  };
}

type LineMock = Mock<(line: string) => void>;

interface Captured {
  readonly deps: PlatformCliDependencies;
  readonly stdout: LineMock;
  readonly stderr: LineMock;
}

function capture(overrides: Partial<PlatformCliDependencies> = {}): Captured {
  const stdout = vi.fn<(line: string) => void>();
  const stderr = vi.fn<(line: string) => void>();
  const deps = dependencies({ stdout, stderr, ...overrides });
  return { deps, stdout, stderr };
}

function lastJson(stdout: LineMock): unknown {
  const line = stdout.mock.calls.at(-1)?.[0] ?? '';
  return JSON.parse(line) as unknown;
}

describe('runCli', () => {
  it('requires a command', async () => {
    const { deps, stderr } = capture();
    expect(await runCli([], deps)).toBe(2);
    expect(stderr).toHaveBeenCalled();
  });

  it('rejects an unknown command', async () => {
    const { deps, stderr } = capture();
    expect(await runCli(['nope'], deps)).toBe(2);
    expect(String(stderr.mock.calls[0]?.[0])).toContain('Unknown command');
  });

  it('prints usage for --help', async () => {
    const { deps, stdout } = capture();
    expect(await runCli(['--help'], deps)).toBe(0);
    expect(String(stdout.mock.calls[0]?.[0])).toContain('TaxDesk platform checks');
  });

  it('runs the secret scan and fails on findings', async () => {
    const { deps, stdout } = capture({
      scanRepository: vi.fn(async (): Promise<SecretScanResult> => ({
        check: 'secret-scan',
        ok: false,
        scannedFiles: 3,
        findings: [{ path: '.env', line: 1, ruleId: 'ENV_FILE' }],
      })),
    });
    expect(await runCli(['secrets'], deps)).toBe(1);
    expect(lastJson(stdout)).toMatchObject({ check: 'secret-scan', ok: false });
  });

  it('runs the workflow policy gate', async () => {
    const { deps } = capture({
      evaluateRepositoryWorkflows: vi.fn(async (): Promise<WorkflowPolicyResult> => ({
        check: 'workflow-policy',
        ok: true,
        workflows: ['ci.yml'],
        violations: [],
      })),
    });
    expect(await runCli(['workflows'], deps)).toBe(0);
  });

  it('checks the install bundle files', async () => {
    const files: Record<string, string> = {
      'deploy/compose.yml': [
        'services:',
        '  app:',
        '    image: ${TAXDESK_IMAGE:?required}',
        '    environment:',
        '      CLIENT_IP_HEADER: X-TaxDesk-Client-IP',
        '      DATABASE_URL: postgres://taxdesk_app@postgres/taxdesk',
        '    networks: [backend]',
        '    read_only: true',
        '    cap_drop: [ALL]',
        "    security_opt: ['no-new-privileges:true']",
        '  backup:',
        '    image: ${TAXDESK_IMAGE:?required}',
        '    environment:',
        '      DATABASE_URL: postgres://taxdesk_backup@postgres/taxdesk',
        '    networks: [backend]',
        '    read_only: true',
        '    cap_drop: [ALL]',
        "    security_opt: ['no-new-privileges:true']",
        '  postgres:',
        '    image: postgres:17',
        '    networks: [backend]',
        'networks:',
        '  backend:',
        '    internal: true',
        '',
      ].join('\n'),
      'deploy/taxdesk.env.example': 'TAXDESK_IMAGE=ghcr.io/<owner>/taxdesk:<version>\n',
      'deploy/caddy/Caddyfile': 'header_up X-TaxDesk-Client-IP {client_ip}\n',
    };
    const readTextFile = vi.fn(async (path: string) => {
      const entry = Object.entries(files).find(([name]) => path.endsWith(name));
      if (entry === undefined) {
        throw new Error(`unexpected read ${path}`);
      }
      return entry[1];
    });
    const { deps, stdout } = capture({ readTextFile });
    expect(await runCli(['config-posture'], deps)).toBe(0);
    expect(lastJson(stdout)).toMatchObject({ check: 'config-posture', ok: true });

    files['deploy/compose.yml'] = (files['deploy/compose.yml'] ?? '').replace(
      '    image: postgres:17\n',
      "    image: postgres:17\n    ports: ['5432:5432']\n",
    );
    expect(await runCli(['config-posture'], deps)).toBe(1);
    expect(lastJson(stdout)).toMatchObject({ failed: ['POSTGRES_NO_PUBLISHED_PORT'] });
  });

  it('validates a release candidate tag and writes the workflow outputs', async () => {
    const appendTextFile = vi.fn(async () => undefined);
    const readTextFile = vi.fn(async () => '# Changelog\n\n## [Unreleased]\n\n- Notes.\n');
    const { deps, stdout } = capture({
      appendTextFile,
      readTextFile,
      env: { GITHUB_REF_NAME: 'v1.2.0-rc.1', GITHUB_OUTPUT: '/tmp/output' },
    });
    expect(await runCli(['release-tag'], deps)).toBe(0);
    expect(lastJson(stdout)).toMatchObject({
      check: 'release-tag',
      ok: true,
      version: '1.2.0-rc.1',
      prerelease: true,
    });
    const written = appendTextFile.mock.calls[0] as unknown as [string, string];
    expect(written[0]).toBe('/tmp/output');
    expect(written[1]).toMatch(
      /^tag=v1\.2\.0-rc\.1\nversion=1\.2\.0-rc\.1\nprerelease=true\nnotes<<(TAXDESK_NOTES_\w+)\n- Notes\.\n\1\n$/,
    );
  });

  it('rejects a malformed tag and a final release without changelog notes', async () => {
    const appendTextFile = vi.fn(async () => undefined);
    const readTextFile = vi.fn(async () => '# Changelog\n\n## [Unreleased]\n\n- Notes.\n');
    const { deps, stdout } = capture({ appendTextFile, readTextFile });
    expect(await runCli(['release-tag', '--tag', 'v1.2.0-beta.1'], deps)).toBe(1);
    expect(lastJson(stdout)).toMatchObject({ failed: ['TAG_SHAPE'] });
    expect(
      await runCli(['release-tag', '--tag', 'v1.2.0', '--tags-at-commit', 'v1.2.0-rc.1'], deps),
    ).toBe(1);
    expect(lastJson(stdout)).toMatchObject({ failed: ['CHANGELOG_NOTES'], prerelease: false });
    expect(appendTextFile).not.toHaveBeenCalled();
  });

  it('promotes the latest candidate on the same commit for a final release', async () => {
    const appendTextFile = vi.fn(async () => undefined);
    const readTextFile = vi.fn(async () => '# Changelog\n\n## [1.2.0]\n\n- Final.\n');
    const { deps, stdout } = capture({
      appendTextFile,
      readTextFile,
      env: {
        GITHUB_REF_NAME: 'v1.2.0',
        GITHUB_OUTPUT: '/tmp/output',
        RELEASE_TAGS_AT_COMMIT: 'v1.2.0\nv1.2.0-rc.1\nv1.2.0-rc.3\n',
      },
    });
    expect(await runCli(['release-tag'], deps)).toBe(0);
    expect(lastJson(stdout)).toMatchObject({
      ok: true,
      prerelease: false,
      candidate: 'v1.2.0-rc.3',
    });
    const written = appendTextFile.mock.calls[0] as unknown as [string, string];
    expect(written[1]).toContain('candidate_tag=v1.2.0-rc.3\ncandidate_version=1.2.0-rc.3\n');
  });

  it('refuses a final release with no candidate on its commit', async () => {
    const appendTextFile = vi.fn(async () => undefined);
    const readTextFile = vi.fn(async () => '# Changelog\n\n## [1.2.0]\n\n- Final.\n');
    const { deps, stdout } = capture({
      appendTextFile,
      readTextFile,
      env: { GITHUB_OUTPUT: '/tmp/output', RELEASE_TAGS_AT_COMMIT: 'v1.2.0\nv1.1.0-rc.1' },
    });
    expect(await runCli(['release-tag', '--tag', 'v1.2.0'], deps)).toBe(1);
    expect(lastJson(stdout)).toMatchObject({ failed: ['PROMOTION_CANDIDATE'] });
    expect(appendTextFile).not.toHaveBeenCalled();
  });

  it('proves each gate rejects a deliberately failing input', async () => {
    const { deps, stdout } = capture();
    expect(await runCli(['selftest'], deps)).toBe(0);
    expect(lastJson(stdout)).toMatchObject({ check: 'gate-selftest', ok: true });
  });

  it('requires a staging URL for the smoke check', async () => {
    const { deps } = capture();
    expect(await runCli(['staging-smoke'], deps)).toBe(2);
  });

  it('passes the staging URL and release version to the smoke check', async () => {
    const runStagingSmoke = vi.fn(async () => healthySmoke());
    const { deps, stdout } = capture({ runStagingSmoke });
    expect(
      await runCli(
        ['staging-smoke', '--url', 'https://staging.example.test', '--release', 'abc123'],
        deps,
      ),
    ).toBe(0);
    expect(runStagingSmoke).toHaveBeenCalledWith({
      baseUrl: 'https://staging.example.test',
      expectedReleaseVersion: 'abc123',
      requireHttps: true,
    });
    expect(lastJson(stdout)).toMatchObject({ check: 'staging-smoke', ok: true });
  });

  it('smoke-tests a production install when asked, and rejects an unknown environment', async () => {
    const runStagingSmoke = vi.fn(async () => healthySmoke());
    const { deps } = capture({ runStagingSmoke });
    expect(
      await runCli(
        ['staging-smoke', '--url', 'https://firm.example.test', '--environment', 'production'],
        deps,
      ),
    ).toBe(0);
    expect(runStagingSmoke).toHaveBeenCalledWith({
      baseUrl: 'https://firm.example.test',
      expectedEnvironment: 'production',
      requireHttps: true,
    });
    expect(
      await runCli(['staging-smoke', '--url', 'https://x.test', '--environment', 'dev'], deps),
    ).toBe(2);
  });

  it('requires DATABASE_URL for the database posture check', async () => {
    const { deps } = capture();
    expect(await runCli(['database-posture'], deps)).toBe(2);
  });

  it('evaluates database posture with the supplied connection string', async () => {
    const collectDatabasePosture = vi.fn(async () => posture());
    const { deps, stdout } = capture({ collectDatabasePosture });
    expect(
      await runCli(['database-posture', '--database-url', 'postgres://h/db?sslmode=require'], deps),
    ).toBe(0);
    expect(collectDatabasePosture).toHaveBeenCalledWith('postgres://h/db?sslmode=require', {
      allowInsecureLocal: false,
    });
    expect(lastJson(stdout)).toMatchObject({ check: 'database-posture', ok: true });
  });
});
