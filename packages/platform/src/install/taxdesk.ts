import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdir, readFile, readdir, rm, statfs, writeFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { connect as tlsConnect } from 'node:tls';
import { pathToFileURL } from 'node:url';
import {
  collectDatabasePosture,
  roleChecks,
  type DatabasePostureReport,
} from '../database-posture.js';
import { createOpsDependencies, type OpsDependencies } from '../ops-cli.js';
import { createAlertSender, type AlertSender } from './alerts.js';
import {
  BACKUP_REASONS,
  checkTargetIsAppendOnly,
  downloadBackup,
  listTargetBackups,
  pruneLocalBackups,
  restoreBackup,
  runBackupJob,
  type BackupReason,
  type JobDependencies,
  type JobFileSystem,
} from './backup-job.js';
import {
  configurationCheck,
  formatChecks,
  runChecks,
  type CheckDependencies,
  type DoctorCheck,
} from './checks.js';
import { runService } from './service.js';
import {
  buildSettings,
  redact,
  renderEnvFile,
  SECRET_NAMES,
  SETTINGS,
  secretsWithheldFrom,
  validateSettings,
  type Env,
} from './settings.js';

/**
 * The in-image installer CLI (ADR 0018), bundled to `/app/platform/taxdesk.js`.
 * The host-side `taxdesk` script (deploy/taxdesk) runs it with
 * `docker compose run --rm backup node /app/platform/taxdesk.js <command>`.
 *
 * Commands live in one table. No command prints a secret: reports carry
 * setting names, counts, dates and object keys only, and any text that came
 * from a remote server passes through `redact` first.
 */

export interface InstallCliDependencies {
  readonly env: Env;
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
  /** Production services; tests replace them. Built lazily by the entry point. */
  readonly services?: () => InstallServices;
}

export interface InstallServices {
  readonly job: JobDependencies;
  readonly checks: CheckDependencies;
  readonly alerts: () => AlertSender;
  readonly writeNewFile: (path: string, text: string, force: boolean) => Promise<void>;
  readonly exists: (path: string) => Promise<boolean>;
  readonly sleep: (ms: number) => Promise<void>;
  readonly stopping: () => boolean;
  /** Reads the role posture of a database connection (TD-015). */
  readonly databasePosture: (connectionString: string) => Promise<DatabasePostureReport>;
}

export interface InstallCommand {
  /** One line shown in the usage text. */
  readonly summary: string;
  /** Returns the process exit code. */
  readonly run: (args: readonly string[], deps: InstallCliDependencies) => Promise<number>;
}

/** The release this image was built for; `RELEASE_VERSION` is set in the image. */
export function releaseVersion(env: Readonly<Record<string, string | undefined>>): string {
  const value = env['RELEASE_VERSION']?.trim();
  return value === undefined || value === '' ? 'unknown' : value;
}

/** Answers come from `TAXDESK_INSTALL_<SETTING>` variables set by deploy/taxdesk. */
export const ANSWER_PREFIX = 'TAXDESK_INSTALL_';

export function answersFromEnv(env: Env): Record<string, string> {
  const answers: Record<string, string> = {};
  for (const spec of SETTINGS) {
    const value = env[`${ANSWER_PREFIX}${spec.name}`];
    if (value !== undefined) answers[spec.name] = value;
  }
  return answers;
}

class UsageError extends Error {}

function option(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(`--${name}`);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new UsageError(`--${name} requires a value.`);
  }
  return value;
}

function services(deps: InstallCliDependencies): InstallServices {
  if (deps.services === undefined) throw new Error('No services configured.');
  return deps.services();
}

function restoreCredentials(
  env: Env,
): { accessKeyId: string; secretAccessKey: string } | undefined {
  const accessKeyId = env['BACKUP_RESTORE_ACCESS_KEY_ID']?.trim() ?? '';
  const secretAccessKey = env['BACKUP_RESTORE_SECRET_ACCESS_KEY']?.trim() ?? '';
  return accessKeyId === '' || secretAccessKey === ''
    ? undefined
    : { accessKeyId, secretAccessKey };
}

function report(deps: InstallCliDependencies, value: Record<string, unknown>): void {
  deps.stdout(redact(JSON.stringify(value), deps.env));
}

function errorDetail(deps: InstallCliDependencies, error: unknown): string {
  return redact(error instanceof Error ? error.message : 'unknown error', deps.env);
}

const renderEnv: InstallCommand = {
  summary:
    'Write the env file from TAXDESK_INSTALL_* answers, generating every key (--out <path> [--force]).',
  run: async (args, deps) => {
    const out = option(args, 'out');
    if (out === undefined) throw new UsageError('--out is required.');
    const settings = buildSettings(answersFromEnv(deps.env));
    const problems = validateSettings(settings);
    if (problems.length > 0) {
      for (const problem of problems) deps.stderr(`${problem.name} ${problem.problem}.`);
      return 2;
    }
    const svc = services(deps);
    const force = args.includes('--force');
    if (!force && (await svc.exists(out))) {
      deps.stderr(`${out} already exists; it holds this install's keys and is never replaced.`);
      return 1;
    }
    await svc.writeNewFile(out, renderEnvFile(settings, new Date()), force);
    const generated = SETTINGS.filter((spec) => spec.generate !== undefined).map(
      (spec) => spec.name,
    );
    report(deps, {
      check: 'render-env',
      ok: true,
      file: out,
      settings: Object.keys(settings).length,
      generated,
      secrets: SECRET_NAMES.filter((name) => settings[name] !== undefined).length,
    });
    return 0;
  },
};

const checkEnv: InstallCommand = {
  summary: 'Validate the settings this container received (names only, never values).',
  run: (_args, deps) => {
    const problems = validateSettings(deps.env);
    for (const problem of problems) deps.stderr(`${problem.name} ${problem.problem}.`);
    report(deps, {
      check: 'check-env',
      ok: problems.length === 0,
      problems: problems.map((p) => p.name),
    });
    return Promise.resolve(problems.length === 0 ? 0 : 1);
  },
};

const doctor: InstallCommand = {
  summary:
    'Report version, configuration, migrations, disk, certificate and last backup ([--json]).',
  run: async (args, deps) => {
    const checks = await runChecks(services(deps).checks);
    if (args.includes('--json')) {
      report(deps, { check: 'doctor', ok: checks.every((c) => c.status !== 'fail'), checks });
    } else {
      for (const line of formatChecks(checks)) deps.stdout(redact(line, deps.env));
    }
    return checks.some((check) => check.status === 'fail') ? 1 : 0;
  },
};

/**
 * The app container's own checks (TD-015), run by `taxdesk doctor` in a
 * one-off container of the `app` service so it sees exactly what the app
 * sees: its settings are valid, it holds none of the secrets it must not
 * have, and its DATABASE_URL signs in as a role that is not a superuser, does
 * not own the database and owns no object.
 */
export async function appChecks(
  env: Env,
  svc: Pick<InstallServices, 'databasePosture'>,
): Promise<DoctorCheck[]> {
  const leaked = secretsWithheldFrom('app').filter((name) => (env[name]?.trim() ?? '') !== '');
  const secretsCheck: DoctorCheck =
    leaked.length === 0
      ? {
          id: 'APP_SECRETS',
          status: 'ok',
          detail: 'The app holds no backup, SMTP, registry or other service secret.',
        }
      : {
          id: 'APP_SECRETS',
          status: 'fail',
          detail: `The app receives secrets it must not hold: ${leaked.join(', ')}.`,
        };
  let roleCheck: DoctorCheck;
  const url = env['DATABASE_URL']?.trim() ?? '';
  if (url === '') {
    roleCheck = { id: 'APP_DATABASE_ROLE', status: 'fail', detail: 'DATABASE_URL is not set.' };
  } else {
    try {
      const failed = roleChecks(await svc.databasePosture(url)).filter((entry) => !entry.passed);
      roleCheck =
        failed.length === 0
          ? {
              id: 'APP_DATABASE_ROLE',
              status: 'ok',
              detail:
                'The app signs in as a role that is not a superuser, cannot create databases or roles, does not own the database and owns no object.',
            }
          : {
              id: 'APP_DATABASE_ROLE',
              status: 'fail',
              detail: `${failed.map((entry) => entry.detail).join(' ')} Run: sudo taxdesk upgrade <version> (TD-015).`,
            };
    } catch {
      roleCheck = {
        id: 'APP_DATABASE_ROLE',
        status: 'fail',
        detail: 'The database did not answer the app role.',
      };
    }
  }
  return [configurationCheck(env, 'app', 'APP_CONFIGURATION'), secretsCheck, roleCheck];
}

const appCheck: InstallCommand = {
  summary:
    "Check the app container: its settings, that it holds no other service's secret, and its database role.",
  run: async (_args, deps) => {
    const checks = await appChecks(deps.env, services(deps));
    for (const line of formatChecks(checks)) deps.stdout(redact(line, deps.env));
    return checks.some((check) => check.status === 'fail') ? 1 : 0;
  },
};

const backup: InstallCommand = {
  summary: 'Run the encrypted export and upload it to the backup target now ([--reason manual]).',
  run: async (args, deps) => {
    const reason = (option(args, 'reason') ?? 'manual') as BackupReason;
    if (!BACKUP_REASONS.includes(reason)) {
      throw new UsageError(`--reason must be one of ${BACKUP_REASONS.join(', ')}.`);
    }
    const svc = services(deps);
    const record = await runBackupJob(svc.job, reason);
    await pruneLocalBackups(svc.job);
    report(deps, {
      check: 'backup',
      ok: record.status === 'succeeded',
      id: record.id,
      reason: record.reason,
      failedStage: record.failedStage,
      failureCode: record.failureCode,
      sizeBytes: record.manifest?.artifact?.sizeBytes ?? null,
      migrationHead: record.manifest?.source.migrationHead ?? null,
      target: record.target,
    });
    return record.status === 'succeeded' ? 0 : 1;
  },
};

const backupService: InstallCommand = {
  summary: 'Run the daily backup and hourly health alerts until stopped (the backup service).',
  run: async (_args, deps) => {
    const svc = services(deps);
    await runService({
      job: svc.job,
      checks: svc.checks,
      alerts: svc.alerts(),
      log: (event) => {
        report(deps, { level: 'info', ...event });
      },
      sleep: svc.sleep,
      stopping: svc.stopping,
    });
    return 0;
  },
};

const restore: InstallCommand = {
  summary:
    'Drop and restore the database from a backup, then restore-verify (--backup <id> | --object <manifest key>) --confirm-drop-database.',
  run: async (args, deps) => {
    if (!args.includes('--confirm-drop-database')) {
      throw new UsageError('restore replaces the database; pass --confirm-drop-database.');
    }
    const svc = services(deps);
    let id = option(args, 'backup');
    const object = option(args, 'object');
    if ((id === undefined) === (object === undefined)) {
      throw new UsageError('Give exactly one of --backup <id> or --object <manifest key>.');
    }
    if (object !== undefined) {
      id = await downloadBackup(svc.job, object, restoreCredentials(deps.env));
    }
    const result = await restoreBackup(svc.job, id ?? '');
    report(deps, { check: 'restore', ...result });
    return result.ok ? 0 : 1;
  },
};

const listBackups: InstallCommand = {
  summary: 'List backup manifests on the target (needs a list credential: BACKUP_RESTORE_*).',
  run: async (_args, deps) => {
    const objects = await listTargetBackups(services(deps).job, restoreCredentials(deps.env));
    report(deps, { check: 'list-backups', ok: true, backups: objects });
    return 0;
  },
};

const checkTarget: InstallCommand = {
  summary: 'Prove the install credential can upload but not delete on the backup target.',
  run: async (_args, deps) => {
    const result = await checkTargetIsAppendOnly(services(deps).job);
    report(deps, { check: 'check-target', ok: result.uploaded && result.deleteRefused, ...result });
    return result.uploaded && result.deleteRefused ? 0 : 1;
  },
};

const alertTest: InstallCommand = {
  summary: 'Send a test alert on the configured channel.',
  run: async (_args, deps) => {
    const sender = services(deps).alerts();
    const domain = deps.env['TAXDESK_DOMAIN'] ?? 'unknown';
    const message = {
      kind: 'recovered' as const,
      checkId: 'ALERT_TEST',
      detail: 'Test alert from taxdesk alert-test.',
    };
    try {
      await sender.send(
        `[TaxDesk ${domain}] Test alert`,
        `This is a test alert from the TaxDesk install ${domain}.`,
        [message],
      );
    } catch (error) {
      report(deps, {
        check: 'alert-test',
        ok: false,
        channel: sender.channel,
        detail: errorDetail(deps, error),
      });
      return 1;
    }
    report(deps, { check: 'alert-test', ok: true, channel: sender.channel });
    return 0;
  },
};

export const COMMANDS: Readonly<Record<string, InstallCommand>> = {
  version: {
    summary: 'Print the release version of this image.',
    run: (_args, deps) => {
      deps.stdout(releaseVersion(deps.env));
      return Promise.resolve(0);
    },
  },
  'render-env': renderEnv,
  'check-env': checkEnv,
  doctor,
  'app-check': appCheck,
  backup,
  'backup-service': backupService,
  restore,
  'list-backups': listBackups,
  'check-target': checkTarget,
  'alert-test': alertTest,
};

export function usage(commands: Readonly<Record<string, InstallCommand>> = COMMANDS): string {
  const width = Math.max(...Object.keys(commands).map((name) => name.length));
  const lines = Object.entries(commands).map(
    ([name, command]) => `  ${name.padEnd(width)}  ${command.summary}`,
  );
  return ['TaxDesk installer (in-image)', '', 'Usage: taxdesk.js <command>', '', ...lines].join(
    '\n',
  );
}

export async function runInstallCli(
  argv: readonly string[],
  deps: InstallCliDependencies,
  commands: Readonly<Record<string, InstallCommand>> = COMMANDS,
): Promise<number> {
  const [name, ...rest] = argv;
  if (name === undefined || name === 'help' || name === '--help' || name === '-h') {
    deps.stdout(usage(commands));
    return name === undefined ? 2 : 0;
  }
  const command = Object.hasOwn(commands, name) ? commands[name] : undefined;
  if (command === undefined) {
    deps.stderr(`Unknown command: ${name}`);
    deps.stderr(usage(commands));
    return 2;
  }
  try {
    return await command.run(rest, deps);
  } catch (error) {
    if (error instanceof UsageError) {
      deps.stderr(error.message);
      return 2;
    }
    // Never print a raw driver or HTTP error unredacted.
    report(deps, {
      check: name,
      ok: false,
      errorName: error instanceof Error ? error.name : 'Error',
      detail: errorDetail(deps, error),
    });
    return 1;
  }
}

// ---------------------------------------------------------------------------
// Production services
// ---------------------------------------------------------------------------

const nodeFileSystem: JobFileSystem = {
  readFile: async (path) => await readFile(path),
  writeFile: async (path, data) => {
    await writeFile(path, data, { mode: 0o600 });
  },
  mkdir: async (path) => {
    await mkdir(path, { recursive: true, mode: 0o700 });
  },
  readdir: async (path) => await readdir(path).catch(() => []),
  rm: async (path) => {
    await rm(path, { recursive: true, force: true });
  },
  exists: async (path) => {
    try {
      await access(path, constants.F_OK);
      return true;
    } catch {
      return false;
    }
  },
};

function runPgRestore(env: Record<string, string>, database: string, file: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'pg_restore',
      ['--no-owner', '--no-privileges', '--exit-on-error', '--dbname', database, file],
      { env: { PATH: process.env['PATH'] ?? '', ...env }, stdio: ['ignore', 'ignore', 'ignore'] },
    );
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`pg_restore exited with ${String(code)}`));
    });
  });
}

function certificateExpiry(host: string, port: number, servername: string): Promise<Date> {
  return new Promise((resolve, reject) => {
    // Only the expiry is read here; trust is the browser's job. An install on
    // `tls internal` (tests) has a private CA, so the chain is not verified.
    const socket = tlsConnect({ host, port, servername, rejectUnauthorized: false }, () => {
      const certificate = socket.getPeerCertificate();
      socket.end();
      const expires = new Date(certificate.valid_to);
      if (Number.isNaN(expires.getTime())) reject(new Error('No certificate.'));
      else resolve(expires);
    });
    socket.setTimeout(10_000, () => {
      socket.destroy();
      reject(new Error('Timed out.'));
    });
    socket.on('error', reject);
  });
}

export function createInstallServices(env: Env): InstallServices {
  const ops: OpsDependencies = createOpsDependencies();
  let stopping = false;
  let wake: (() => void) | undefined;
  const stop = (): void => {
    stopping = true;
    wake?.();
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  const job: JobDependencies = {
    env,
    now: () => new Date(),
    fetch: (url, init) => fetch(url, init),
    fs: nodeFileSystem,
    ops,
    pgRestore: runPgRestore,
  };
  return {
    job,
    checks: {
      env,
      now: job.now,
      fs: nodeFileSystem,
      ops,
      diskUsage: async (path) => {
        await mkdir(path, { recursive: true }).catch(() => undefined);
        const stats = await statfs(path);
        return { totalBytes: stats.blocks * stats.bsize, freeBytes: stats.bavail * stats.bsize };
      },
      certificateExpiry,
    },
    alerts: () => createAlertSender(env, { fetch: job.fetch, now: job.now }),
    writeNewFile: async (path, text, force) => {
      await writeFile(path, text, { mode: 0o600, flag: force ? 'w' : 'wx' });
    },
    exists: (path) => nodeFileSystem.exists(path),
    sleep: (ms) =>
      new Promise((resolve) => {
        const timer = setTimeout(resolve, ms);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      }),
    stopping: () => stopping,
    databasePosture: (connectionString) =>
      collectDatabasePosture(connectionString, {
        // Inside the install's Compose network the database is reached without
        // TLS by design; only the role checks are reported.
        allowInsecureLocal: true,
      }),
  };
}

// Run only when this file is the entry point (the ops CLI is bundled in too).
const entryPoint = process.argv[1];
if (
  entryPoint !== undefined &&
  import.meta.url === pathToFileURL(entryPoint).href &&
  /^taxdesk\.[jt]s$/u.test(basename(entryPoint))
) {
  let built: InstallServices | undefined;
  process.exitCode = await runInstallCli(process.argv.slice(2), {
    env: process.env,
    stdout: (line) => {
      console.log(line);
    },
    stderr: (line) => {
      console.error(line);
    },
    services: () => (built ??= createInstallServices(process.env)),
  });
}
