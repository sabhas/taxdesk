import { randomUUID } from 'node:crypto';
import { appendFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CheckReportSchema, type CheckResult } from './contracts.js';
import {
  collectDatabasePosture,
  type DatabasePostureOptions,
  type DatabasePostureReport,
} from './database-posture.js';
import { evaluateInstallConfig } from './config-posture.js';
import {
  githubOutputLines,
  parseReleaseTag,
  promotionCandidate,
  releaseNotes,
  splitTagList,
  type ReleaseTag,
} from './release.js';
import { scanRepository, type SecretScanResult } from './secret-scan.js';
import { runGateSelfTest } from './selftest.js';
import {
  runStagingSmoke,
  type StagingSmokeOptions,
  type StagingSmokeResult,
} from './staging-smoke.js';
import { evaluateRepositoryWorkflows, type WorkflowPolicyResult } from './workflow-policy.js';

const REPOSITORY_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

const USAGE = `TaxDesk platform checks (TD-006, TD-013, TD-014)

Usage:
  platform secrets          Scan tracked files for committed secrets.
  platform workflows        Enforce the CI and release workflow security policy.
  platform config-posture   Verify the install bundle (deploy/compose.yml, the env
                            example and the Caddy edge).
  platform selftest         Prove each gate rejects a deliberately failing input.
  platform staging-smoke    Verify a running install (web app, API and help on one
                            origin). --url <base>, --release <version>,
                            --environment <staging|production> (default staging).
  platform release-tag      Validate a release tag and find its changelog notes.
                            --tag <vX.Y.Z[-rc.N]> (default GITHUB_REF_NAME),
                            --changelog <path> (default CHANGELOG.md),
                            --tags-at-commit <list> (default
                            RELEASE_TAGS_AT_COMMIT): the output of
                            \`git tag --points-at HEAD\`. A final tag needs a
                            vX.Y.Z-rc.N candidate on the same commit.
                            Writes tag, version, prerelease, candidate and
                            notes to GITHUB_OUTPUT when it is set.
  platform database-posture Report a database connection's TLS use and whether its
                            role is least privilege and not the database owner.
                            --database-url <url> (default DATABASE_URL),
                            --allow-insecure-local for sslmode=disable.

Environment:
  STAGING_WEB_URL                    Base URL of the install to smoke-test.
  RELEASE_VERSION                    Expected release version (e.g. 1.2.0-rc.1).
  GITHUB_REF_NAME, GITHUB_OUTPUT     Set by GitHub Actions for release-tag.
  RELEASE_TAGS_AT_COMMIT             Tags on the release commit, for release-tag.
  DATABASE_URL                       Database connection string for database-posture.
`;

/** Injected dependencies keep the CLI testable without a network or database. */
export interface PlatformCliDependencies {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
  readonly scanRepository: (root: string) => Promise<SecretScanResult>;
  readonly evaluateRepositoryWorkflows: (root: string) => Promise<WorkflowPolicyResult>;
  readonly runStagingSmoke: (options: StagingSmokeOptions) => Promise<StagingSmokeResult>;
  readonly collectDatabasePosture: (
    connectionString: string,
    options?: DatabasePostureOptions,
  ) => Promise<DatabasePostureReport>;
  readonly readTextFile: (path: string) => Promise<string>;
  readonly appendTextFile: (path: string, text: string) => Promise<void>;
}

class UsageError extends Error {}

interface ParsedOptions {
  readonly values: ReadonlyMap<string, string>;
  readonly flags: ReadonlySet<string>;
}

function parseFlags(argv: readonly string[]): {
  command: string | undefined;
  options: ParsedOptions;
} {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  let command: string | undefined;

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === undefined) {
      continue;
    }
    if (argument === '--') {
      continue;
    }
    if (argument === '--help') {
      flags.add('help');
      continue;
    }
    if (argument === '--allow-http') {
      flags.add('allow-http');
      continue;
    }
    if (argument === '--allow-insecure-local') {
      flags.add('allow-insecure-local');
      continue;
    }
    if (argument.startsWith('--')) {
      const name = argument.slice(2);
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('--')) {
        throw new UsageError(`Option --${name} requires a value.`);
      }
      values.set(name, next);
      index += 1;
      continue;
    }
    if (command === undefined) {
      command = argument;
    } else {
      throw new UsageError(`Unexpected argument "${argument}".`);
    }
  }

  return { command, options: { values, flags } };
}

function readValue(options: ParsedOptions, name: string): string | undefined {
  return options.values.get(name);
}

function emit(deps: PlatformCliDependencies, report: unknown): void {
  deps.stdout(JSON.stringify(report));
}

function report(check: string, ok: boolean, checks: readonly CheckResult[]): unknown {
  return CheckReportSchema.parse({
    check,
    ok,
    checks,
    failed: checks.filter((entry) => !entry.passed).map((entry) => entry.id),
  });
}

async function commandSecrets(deps: PlatformCliDependencies): Promise<number> {
  const result = await deps.scanRepository(deps.cwd);
  emit(deps, result);
  return result.ok ? 0 : 1;
}

async function commandWorkflows(deps: PlatformCliDependencies): Promise<number> {
  const result = await deps.evaluateRepositoryWorkflows(deps.cwd);
  emit(deps, result);
  return result.ok ? 0 : 1;
}

async function commandConfigPosture(deps: PlatformCliDependencies): Promise<number> {
  const [composeYaml, envExample, caddyfile] = await Promise.all([
    deps.readTextFile(join(deps.cwd, 'deploy/compose.yml')),
    deps.readTextFile(join(deps.cwd, 'deploy/taxdesk.env.example')),
    deps.readTextFile(join(deps.cwd, 'deploy/caddy/Caddyfile')),
  ]);
  const result = evaluateInstallConfig({ composeYaml, envExample, caddyfile });
  emit(deps, result);
  return result.ok ? 0 : 1;
}

function commandSelfTest(deps: PlatformCliDependencies): number {
  const result = runGateSelfTest();
  emit(deps, result);
  return result.ok ? 0 : 1;
}

async function commandStagingSmoke(
  deps: PlatformCliDependencies,
  options: ParsedOptions,
): Promise<number> {
  const baseUrl = readValue(options, 'url') ?? deps.env['STAGING_WEB_URL'];
  if (baseUrl === undefined || baseUrl.length === 0) {
    throw new UsageError('STAGING_WEB_URL or --url is required.');
  }
  const expectedReleaseVersion = readValue(options, 'release') ?? deps.env['RELEASE_VERSION'];
  const requestId = readValue(options, 'request-id');
  const environment = readValue(options, 'environment') ?? 'staging';
  if (environment !== 'staging' && environment !== 'production') {
    throw new UsageError('--environment must be staging or production.');
  }
  const result = await deps.runStagingSmoke({
    baseUrl,
    ...(environment === 'staging' ? {} : { expectedEnvironment: environment }),
    ...(expectedReleaseVersion === undefined || expectedReleaseVersion.length === 0
      ? {}
      : { expectedReleaseVersion }),
    ...(requestId === undefined ? {} : { requestId }),
    requireHttps: !options.flags.has('allow-http'),
  });
  emit(deps, result);
  return result.ok ? 0 : 1;
}

async function commandReleaseTag(
  deps: PlatformCliDependencies,
  options: ParsedOptions,
): Promise<number> {
  const tag = readValue(options, 'tag') ?? deps.env['GITHUB_REF_NAME'];
  if (tag === undefined || tag.length === 0) {
    throw new UsageError('--tag or GITHUB_REF_NAME is required.');
  }
  const release = parseReleaseTag(tag);
  if (release === undefined) {
    emit(
      deps,
      report('release-tag', false, [
        {
          id: 'TAG_SHAPE',
          passed: false,
          detail: 'Release tags must be vX.Y.Z or vX.Y.Z-rc.N.',
        },
      ]),
    );
    return 1;
  }
  const changelogPath = join(deps.cwd, readValue(options, 'changelog') ?? 'CHANGELOG.md');
  let notes: string | undefined;
  try {
    notes = releaseNotes(await deps.readTextFile(changelogPath), release);
  } catch {
    notes = undefined;
  }
  const checks: CheckResult[] = [
    { id: 'TAG_SHAPE', passed: true, detail: `${release.tag} is a valid release tag.` },
    {
      id: 'CHANGELOG_NOTES',
      passed: notes !== undefined,
      detail:
        notes !== undefined
          ? 'CHANGELOG.md has notes for this release.'
          : release.prerelease
            ? 'CHANGELOG.md has no section for this version and no Unreleased section.'
            : `CHANGELOG.md has no "## [${release.version}]" section.`,
    },
  ];
  let candidate: ReleaseTag | undefined;
  if (!release.prerelease) {
    const tagsAtCommit = splitTagList(
      readValue(options, 'tags-at-commit') ?? deps.env['RELEASE_TAGS_AT_COMMIT'] ?? '',
    );
    candidate = promotionCandidate(release, tagsAtCommit);
    checks.push({
      id: 'PROMOTION_CANDIDATE',
      passed: candidate !== undefined,
      detail:
        candidate !== undefined
          ? `${release.tag} promotes ${candidate.tag}, tagged on the same commit.`
          : `No v${release.version}-rc.N tag points at this commit. A final release promotes a tested candidate: tag the candidate's commit, not a new one.`,
    });
  }
  const ok = checks.every((entry) => entry.passed);
  const outputPath = deps.env['GITHUB_OUTPUT'];
  if (ok && outputPath !== undefined && outputPath.length > 0) {
    await deps.appendTextFile(
      outputPath,
      githubOutputLines(
        release,
        notes ?? '',
        `TAXDESK_NOTES_${randomUUID().replaceAll('-', '')}`,
        candidate,
      ),
    );
  }
  emit(deps, {
    ...(report('release-tag', ok, checks) as Record<string, unknown>),
    version: release.version,
    prerelease: release.prerelease,
    ...(candidate === undefined ? {} : { candidate: candidate.tag }),
  });
  return ok ? 0 : 1;
}

async function commandDatabasePosture(
  deps: PlatformCliDependencies,
  options: ParsedOptions,
): Promise<number> {
  const connectionString = readValue(options, 'database-url') ?? deps.env['DATABASE_URL'];
  if (connectionString === undefined || connectionString.length === 0) {
    throw new UsageError('DATABASE_URL or --database-url is required.');
  }
  const result = await deps.collectDatabasePosture(connectionString, {
    allowInsecureLocal: options.flags.has('allow-insecure-local'),
  });
  emit(deps, { check: 'database-posture', ...result });
  return result.ok ? 0 : 1;
}

/**
 * Runs one CLI invocation and returns the process exit code: 0 success, 1 a
 * failed gate, 2 a usage error. The final stdout line is a JSON report unless a
 * usage error prevented a command from running.
 */
export async function runCli(
  argv: readonly string[],
  deps: PlatformCliDependencies,
): Promise<number> {
  let parsed: ReturnType<typeof parseFlags>;
  try {
    parsed = parseFlags(argv);
  } catch (error) {
    deps.stderr(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    return 2;
  }

  if (parsed.options.flags.has('help') || parsed.command === 'help') {
    deps.stdout(USAGE.trimEnd());
    return 0;
  }

  if (parsed.command === undefined) {
    deps.stderr(USAGE.trimEnd());
    return 2;
  }

  try {
    switch (parsed.command) {
      case 'secrets':
        return await commandSecrets(deps);
      case 'workflows':
        return await commandWorkflows(deps);
      case 'config-posture':
        return await commandConfigPosture(deps);
      case 'selftest':
        return commandSelfTest(deps);
      case 'staging-smoke':
        return await commandStagingSmoke(deps, parsed.options);
      case 'release-tag':
        return await commandReleaseTag(deps, parsed.options);
      case 'database-posture':
        return await commandDatabasePosture(deps, parsed.options);
      default:
        deps.stderr(`Unknown command "${parsed.command}".\n\n${USAGE}`);
        return 2;
    }
  } catch (error) {
    if (error instanceof UsageError) {
      deps.stderr(`${error.message}\n\n${USAGE}`);
      return 2;
    }
    // Never print the raw error: a driver error can include connection details.
    emit(deps, {
      check: parsed.command,
      ok: false,
      checks: [],
      failed: ['COMMAND_FAILED'],
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    return 1;
  }
}

function defaultDependencies(): PlatformCliDependencies {
  return {
    env: process.env,
    cwd: REPOSITORY_ROOT,
    stdout: (line) => {
      process.stdout.write(`${line}\n`);
    },
    stderr: (line) => {
      process.stderr.write(`${line}\n`);
    },
    scanRepository: (root) => scanRepository(root),
    evaluateRepositoryWorkflows: (root) => evaluateRepositoryWorkflows(root),
    runStagingSmoke: (options) => runStagingSmoke(options),
    collectDatabasePosture: (connectionString, options) =>
      collectDatabasePosture(connectionString, options ?? {}),
    readTextFile: async (path) => await readFile(path, 'utf8'),
    appendTextFile: async (path, text) => {
      await appendFile(path, text, 'utf8');
    },
  };
}

const entryPoint = process.argv[1];
if (entryPoint !== undefined && import.meta.url === pathToFileURL(entryPoint).href) {
  process.exitCode = await runCli(process.argv.slice(2), defaultDependencies());
}
