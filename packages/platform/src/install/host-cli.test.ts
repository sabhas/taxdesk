import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

/**
 * Tests of the host-side bash CLI (deploy/taxdesk) with fake `docker` and
 * `cosign` commands on PATH. The fakes log every call; each test scripts a
 * failure with an environment variable and checks what the CLI did next.
 */

const CLI = fileURLToPath(new URL('../../../../deploy/taxdesk', import.meta.url));
const DIGEST = 'a'.repeat(64);
const PREVIOUS = 'ghcr.io/vendor/taxdesk:1.0.0@sha256:' + 'b'.repeat(64);

const FAKE_DOCKER = `#!/usr/bin/env bash
printf '%s\\n' "$*" >>"$FAKE_LOG"
image="$(sed -n 's/^TAXDESK_IMAGE=//p' "$TAXDESK_HOME/taxdesk.env")"
case "$*" in
  "image inspect"*) exit 0 ;;
  login*|pull*) exit 0 ;;
  "inspect --format"*) printf '%s\\n' "\${FAKE_HEALTH:-healthy}"; exit 0 ;;
esac
[ "$1" = "compose" ] || exit 0
printf 'image-at-call=%s\\n' "$image" >>"$FAKE_LOG"
case "$*" in
  *"exec -T postgres psql"*)
    # database-roles.sql arrives on stdin, with the role passwords.
    cat >>"$FAKE_LOG.psql-input"
    [ "\${FAKE_ROLES_FAIL:-}" = 1 ] && exit 1
    exit 0 ;;
  # FAKE_OLD_IMAGE: a release made before TD-015, whose CLI has no app-check.
  *"taxdesk.js help"*)
    [ "\${FAKE_OLD_IMAGE:-}" = 1 ] || printf '  app-check  The app container checks its own settings.\\n'
    printf '  doctor     Checks.\\n'; exit 0 ;;
  *"app-check"*)
    [ "\${FAKE_OLD_IMAGE:-}" = 1 ] && { printf 'Unknown command: app-check\\n' >&2; exit 2; }
    [ "\${FAKE_APP_CHECK_FAIL:-}" = 1 ] && { printf 'FAIL  APP_DATABASE_ROLE\\n'; exit 1; }; exit 0 ;;
  *"ps -q app"*) printf 'cid1\\n' ;;
  *"stop app backup"*) [ "\${FAKE_STOP_FAIL:-}" = 1 ] && exit 1; exit 0 ;;
  *"taxdesk.js backup --reason pre-upgrade"*)
    if [ "\${FAKE_BACKUP_FAIL:-}" = 1 ]; then
      printf '{"check":"backup","ok":false,"failedStage":"upload"}\\n'; exit 1
    fi
    if [ "\${FAKE_BACKUP_NO_ID:-}" = 1 ]; then
      printf '{"check":"backup","ok":true}\\n'; exit 0
    fi
    printf '{"check":"backup","ok":true,"id":"20261205T210000Z-abc123"}\\n' ;;
  *"migrate.js verify"*) [ "\${FAKE_VERIFY_FAIL:-}" = 1 ] && exit 1; exit 0 ;;
  *"migrate.js status"*)
    # Simulates the operator pressing Ctrl-C (or a TERM) during the window.
    [ "\${FAKE_STATUS_TERM:-}" = 1 ] && { kill -TERM "$PPID"; exit 1; }
    exit 0 ;;
  *"migrate.js up"*) [ "\${FAKE_MIGRATE_FAIL:-}" = 1 ] && exit 1; exit 0 ;;
  *"taxdesk.js restore"*)
    [ "\${FAKE_RESTORE_FAIL:-}" = 1 ] && { printf '{"check":"restore","ok":false}\\n'; exit 1; }
    printf '{"check":"restore","ok":true}\\n' ;;
esac
exit 0
`;

const FAKE_COSIGN = `#!/usr/bin/env bash
printf 'cosign %s\\n' "$*" >>"$FAKE_LOG"
[ "\${FAKE_COSIGN_FAIL:-}" = 1 ] && { echo 'no matching signatures' >&2; exit 1; }
printf '[{"critical":{"identity":{"docker-reference":"ghcr.io/vendor/taxdesk"},"image":{"docker-manifest-digest":"sha256:${DIGEST}"},"type":"cosign container image signature"}}]\\n'
`;

const ENV_FILE = `TAXDESK_IMAGE=${PREVIOUS}
TAXDESK_IMAGE_REPOSITORY=ghcr.io/vendor/taxdesk
TAXDESK_RELEASE_REPO=vendor/taxdesk
TAXDESK_DOMAIN=taxdesk.firm.example
POSTGRES_PASSWORD=${'c'.repeat(64)}
`;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(): { home: string; bin: string; log: string } {
  const root = mkdtempSync(join(tmpdir(), 'taxdesk-cli-'));
  dirs.push(root);
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  mkdirSync(home);
  mkdirSync(bin);
  writeFileSync(join(home, 'compose.yml'), 'name: taxdesk\n');
  writeFileSync(join(home, 'database-roles.sql'), '-- roles file\nDO $ BEGIN END $;\n');
  writeFileSync(join(home, 'taxdesk.env'), ENV_FILE, { mode: 0o600 });
  writeFileSync(join(bin, 'docker'), FAKE_DOCKER);
  writeFileSync(join(bin, 'cosign'), FAKE_COSIGN);
  chmodSync(join(bin, 'docker'), 0o755);
  chmodSync(join(bin, 'cosign'), 0o755);
  return { home, bin, log: join(root, 'calls.log') };
}

function run(
  args: string[],
  env: Record<string, string> = {},
  input = '',
  envFile = ENV_FILE,
): {
  status: number;
  stdout: string;
  stderr: string;
  calls: string;
  psqlInput: string;
  envFile: string;
  state: string;
  home: string;
} {
  const { home, bin, log } = setup();
  writeFileSync(join(home, 'taxdesk.env'), envFile, { mode: 0o600 });
  const result = spawnSync('bash', [CLI, ...args], {
    input,
    encoding: 'utf8',
    env: {
      PATH: `${bin}:/usr/bin:/bin`,
      HOME: home,
      TAXDESK_HOME: home,
      TAXDESK_HEALTH_TIMEOUT: '4',
      FAKE_LOG: log,
      ...env,
    },
  });
  const read = (path: string): string => {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return '';
    }
  };
  return {
    status: result.status ?? -1,
    stdout: result.stdout,
    stderr: result.stderr,
    calls: read(log),
    psqlInput: read(`${log}.psql-input`),
    envFile: read(join(home, 'taxdesk.env')),
    state: read(join(home, 'state', 'upgrade.state')),
    home,
  };
}

const TARGET = `ghcr.io/vendor/taxdesk:1.1.0@sha256:${DIGEST}`;

describe('taxdesk upgrade (host CLI)', () => {
  it('refuses an image whose signature does not verify, and changes nothing', () => {
    const result = run(['upgrade', '1.1.0'], { FAKE_COSIGN_FAIL: '1' });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('did not verify. Nothing was changed.');
    expect(result.calls).toContain(
      'cosign verify --certificate-oidc-issuer https://token.actions.githubusercontent.com --certificate-identity https://github.com/vendor/taxdesk/.github/workflows/release.yml@refs/tags/v1.1.0 ghcr.io/vendor/taxdesk:1.1.0',
    );
    expect(result.calls).not.toContain('compose');
    expect(result.envFile).toBe(ENV_FILE);
  });

  it('refuses the test-only unsigned flag unless explicitly allowed', () => {
    const result = run(['upgrade', '1.1.0', '--unsigned-test-image']);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('TAXDESK_ALLOW_UNSIGNED_TEST_IMAGES=1');
    expect(result.calls).toBe('');
  });

  it('rejects a version that is not a release version', () => {
    const result = run(['upgrade', 'latest']);
    expect(result.status).not.toBe(0);
    expect(result.calls).toBe('');
  });

  it('stops when the pre-upgrade backup fails and restarts the previous release', () => {
    const result = run(['upgrade', '1.1.0'], { FAKE_BACKUP_FAIL: '1' });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('the pre-upgrade backup failed, so the upgrade stopped');
    expect(result.calls).not.toContain('migrate.js');
    expect(result.calls).toMatch(
      /up -d app backup\nimage-at-call=ghcr\.io\/vendor\/taxdesk:1\.0\.0/u,
    );
    expect(result.envFile).toContain(`TAXDESK_IMAGE=${PREVIOUS}`);
    expect(result.state).toContain('PHASE=backup-failed');
  });

  it('stops and restarts the previous release when the backup reports no id', () => {
    const result = run(['upgrade', '1.1.0'], { FAKE_BACKUP_NO_ID: '1' });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('the pre-upgrade backup failed');
    expect(result.stderr).toContain('so the upgrade stopped');
    expect(result.calls).not.toContain('migrate.js');
    expect(result.calls).toMatch(
      /up -d app backup\nimage-at-call=ghcr\.io\/vendor\/taxdesk:1\.0\.0/u,
    );
    expect(result.envFile).toContain(`TAXDESK_IMAGE=${PREVIOUS}`);
    expect(result.state).toContain('PHASE=backup-failed');
  });

  it('reverts to the previous release when interrupted before any migration', () => {
    const result = run(['upgrade', '1.1.0'], { FAKE_STATUS_TERM: '1' });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('interrupted or failed before any migration ran');
    expect(result.calls).not.toContain('migrate.js up');
    const afterStatus = result.calls.slice(result.calls.indexOf('migrate.js status'));
    expect(afterStatus).toMatch(
      /up -d app backup\nimage-at-call=ghcr\.io\/vendor\/taxdesk:1\.0\.0/u,
    );
    expect(result.envFile).toContain(`TAXDESK_IMAGE=${PREVIOUS}`);
    expect(result.state).toContain('PHASE=reverted');
  });

  it('reverts to the previous release when a command fails unexpectedly in the window', () => {
    const result = run(['upgrade', '1.1.0'], { FAKE_STOP_FAIL: '1' });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('interrupted or failed before any migration ran');
    expect(result.calls).not.toContain('migrate.js');
    expect(result.calls).toMatch(
      /up -d app backup\nimage-at-call=ghcr\.io\/vendor\/taxdesk:1\.0\.0/u,
    );
    expect(result.envFile).toContain(`TAXDESK_IMAGE=${PREVIOUS}`);
    expect(result.state).toContain('PHASE=reverted');
  });

  it('returns to the previous image automatically when it fails before any migration', () => {
    const result = run(['upgrade', '1.1.0'], { FAKE_VERIFY_FAIL: '1' });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('no migration has run');
    expect(result.calls).not.toContain('migrate.js up');
    expect(result.envFile).toContain(`TAXDESK_IMAGE=${PREVIOUS}`);
    expect(result.state).toContain('PHASE=reverted');
  });

  it('leaves the app stopped and points to rollback when a migration fails', () => {
    const result = run(['upgrade', '1.1.0'], { FAKE_MIGRATE_FAIL: '1' });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Run: taxdesk rollback');
    const afterMigrate = result.calls.slice(result.calls.indexOf('migrate.js up'));
    expect(afterMigrate).not.toContain('up -d');
    expect(result.state).toContain('PHASE=migration-failed');
    expect(result.state).toContain('BACKUP_ID=20261205T210000Z-abc123');
    expect(result.state).toContain(`PREVIOUS_IMAGE=${PREVIOUS}`);
  });

  it('backs up, migrates, replaces the app and waits for /health', () => {
    const result = run(['upgrade', 'v1.1.0']);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    const order = [
      'exec -T postgres psql',
      'stop app backup',
      'backup --reason pre-upgrade',
      'migrate.js verify',
      'migrate.js up',
      'up -d app backup',
      'ps -q app',
    ];
    let last = -1;
    for (const call of order) {
      const index = result.calls.indexOf(call, last + 1);
      expect(index, call).toBeGreaterThan(last);
      last = index;
    }
    expect(result.envFile).toContain(`TAXDESK_IMAGE=${TARGET}`);
    expect(result.state).toContain('PHASE=completed');
  });

  it('reports a release that does not pass /health without auto-reverting', () => {
    const result = run(['upgrade', '1.1.0'], {
      FAKE_HEALTH: 'starting',
      TAXDESK_HEALTH_TIMEOUT: '0',
    });
    expect(result.status).not.toBe(0);
    expect(result.state).toContain('PHASE=health-failed');
    expect(result.envFile).toContain(`TAXDESK_IMAGE=${TARGET}`);
  });
});

describe('taxdesk rollback (host CLI)', () => {
  const failedUpgrade = (home: string): void => {
    mkdirSync(join(home, 'state'), { recursive: true });
    writeFileSync(
      join(home, 'state', 'upgrade.state'),
      `TARGET_VERSION=1.1.0\nTARGET_IMAGE=${TARGET}\nPREVIOUS_IMAGE=${PREVIOUS}\nSTARTED_AT=2026-12-05T21:00:00Z\nBACKUP_ID=20261205T210000Z-abc123\nPHASE=migration-failed\n`,
    );
    writeFileSync(join(home, 'taxdesk.env'), ENV_FILE.replace(PREVIOUS, TARGET));
  };

  function rollback(args: string[], input: string, env: Record<string, string> = {}) {
    const { home, bin, log } = setup();
    failedUpgrade(home);
    const result = spawnSync('bash', [CLI, 'rollback', ...args], {
      input,
      encoding: 'utf8',
      env: {
        PATH: `${bin}:/usr/bin:/bin`,
        HOME: home,
        TAXDESK_HOME: home,
        TAXDESK_HEALTH_TIMEOUT: '4',
        FAKE_LOG: log,
        ...env,
      },
    });
    const read = (path: string): string => {
      try {
        return readFileSync(path, 'utf8');
      } catch {
        return '';
      }
    };
    return {
      status: result.status ?? -1,
      stdout: result.stdout,
      stderr: result.stderr,
      calls: read(log),
      envFile: read(join(home, 'taxdesk.env')),
      state: read(join(home, 'state', 'upgrade.state')),
    };
  }

  it('does nothing unless the operator types the domain', () => {
    const result = rollback([], 'yes\n');
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('not confirmed; nothing was changed.');
    expect(result.calls).toBe('');
    expect(result.envFile).toContain(`TAXDESK_IMAGE=${TARGET}`);
  });

  it('restores the pre-upgrade backup with the previous image after confirmation', () => {
    const result = rollback([], 'taxdesk.firm.example\n');
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(result.calls).toContain(
      'restore --backup 20261205T210000Z-abc123 --confirm-drop-database\nimage-at-call=ghcr.io/vendor/taxdesk:1.0.0',
    );
    expect(result.envFile).toContain(`TAXDESK_IMAGE=${PREVIOUS}`);
    expect(result.state).toContain('PHASE=rolled-back');
  });

  it('keeps the app stopped when restore-verify fails', () => {
    const result = rollback(['--confirm', 'taxdesk.firm.example'], '', { FAKE_RESTORE_FAIL: '1' });
    expect(result.status).not.toBe(0);
    expect(result.state).toContain('PHASE=rollback-failed');
    const afterRestore = result.calls.slice(result.calls.indexOf('taxdesk.js restore'));
    expect(afterRestore).not.toContain('up -d');
  });
  it('reapplies the database roles after the restore and before the previous release starts', () => {
    const result = rollback(['--confirm', 'taxdesk.firm.example'], '');
    expect(result.status).toBe(0);
    const restore = result.calls.indexOf('taxdesk.js restore');
    const roles = result.calls.indexOf('exec -T postgres psql', restore);
    expect(roles).toBeGreaterThan(restore);
    expect(result.calls.indexOf('up -d app backup', roles)).toBeGreaterThan(roles);
    // The rollback's own restore signs in as the owner, through the restore tool.
    expect(result.calls).toContain('run --rm -T restore node /app/platform/taxdesk.js restore');
  });

  it('warns after a rollback to a release made before TD-015, and not otherwise', () => {
    const old = rollback(['--confirm', 'taxdesk.firm.example'], '', { FAKE_OLD_IMAGE: '1' });
    expect(old.status).toBe(0);
    expect(old.state).toContain('PHASE=rolled-back');
    expect(old.stderr).toContain(
      `WARNING: ${PREVIOUS} predates least privilege on installs (TD-015)`,
    );
    expect(old.stderr).toContain(
      'CONFIGURATION fails and the backup service alerts on it once a day',
    );
    const current = rollback(['--confirm', 'taxdesk.firm.example'], '');
    expect(current.status).toBe(0);
    expect(current.stderr).not.toContain('predates least privilege');
  });

  it('keeps the app stopped when the roles cannot be applied after the restore', () => {
    const result = rollback(['--confirm', 'taxdesk.firm.example'], '', { FAKE_ROLES_FAIL: '1' });
    expect(result.status).not.toBe(0);
    expect(result.state).toContain('PHASE=rollback-failed');
    const afterRoles = result.calls.slice(result.calls.indexOf('exec -T postgres psql'));
    expect(afterRoles).not.toContain('up -d');
  });
});

describe('least privilege on installs (TD-015, host CLI)', () => {
  const SPLIT_ENV = `${ENV_FILE}APP_DATABASE_PASSWORD=${'d'.repeat(64)}\nBACKUP_DATABASE_PASSWORD=${'e'.repeat(64)}\n`;

  it('adds the role passwords to an older install on upgrade, changing no other value', () => {
    const result = run(['upgrade', '1.1.0']);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    const app = /^APP_DATABASE_PASSWORD=([0-9a-f]{64})$/mu.exec(result.envFile)?.[1];
    const backup = /^BACKUP_DATABASE_PASSWORD=([0-9a-f]{64})$/mu.exec(result.envFile)?.[1];
    expect(app).toBeDefined();
    expect(backup).toBeDefined();
    expect(app).not.toBe(backup);
    // Every earlier line is kept as it was (only the image is changed, by the upgrade).
    for (const line of ENV_FILE.trim().split('\n')) {
      if (!line.startsWith('TAXDESK_IMAGE=')) expect(result.envFile).toContain(line);
    }
    expect(result.stdout).toContain('Added the database role passwords');
    // The roles are applied before the app stops and the backup role is used.
    expect(result.calls.indexOf('exec -T postgres psql')).toBeLessThan(
      result.calls.indexOf('stop app backup'),
    );
    expect(result.psqlInput).toContain("SET LOCAL taxdesk.app_role = 'taxdesk_app';");
    expect(result.psqlInput).toContain(`SET LOCAL taxdesk.app_password = '${app ?? ''}';`);
    expect(result.psqlInput).toContain('-- roles file');
    // The passwords travel on standard input only, never as an argument.
    expect(result.calls).not.toContain(app);
    expect(result.calls).not.toContain(backup);
    expect(result.stdout + result.stderr).not.toContain(app);
  });

  it('keeps existing role passwords on a later upgrade', () => {
    const result = run(['upgrade', '1.1.0'], {}, '', SPLIT_ENV);
    expect(result.status).toBe(0);
    expect(result.envFile).toContain(`APP_DATABASE_PASSWORD=${'d'.repeat(64)}`);
    expect(result.envFile).toContain(`BACKUP_DATABASE_PASSWORD=${'e'.repeat(64)}`);
    expect(result.stdout).not.toContain('Added the database role passwords');
  });

  it('changes nothing when the roles cannot be applied before an upgrade', () => {
    const result = run(['upgrade', '1.1.0'], { FAKE_ROLES_FAIL: '1' }, '', SPLIT_ENV);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('could not apply the database roles. Nothing was changed.');
    expect(result.calls).not.toContain('stop app backup');
    expect(result.envFile).toContain(`TAXDESK_IMAGE=${PREVIOUS}`);
  });

  it('runs migrations in the owner-only migrate tool, never in the app container', () => {
    const result = run(['upgrade', '1.1.0'], {}, '', SPLIT_ENV);
    expect(result.calls).toContain('run --rm -T migrate node /app/database/migrate.js up');
    expect(result.calls).not.toMatch(/run --rm -T app node \/app\/database/u);
  });

  it('asks an older install to upgrade before doctor or backup', () => {
    for (const command of ['doctor', 'backup']) {
      const result = run([command]);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('predates separate database roles (TD-015)');
      expect(result.calls).toBe('');
      expect(result.envFile).toBe(ENV_FILE);
    }
  });

  it('keeps the env file root-only when the upgrade adds the role passwords', () => {
    const result = run(['upgrade', '1.1.0']);
    expect(result.status).toBe(0);
    expect(statSync(join(result.home, 'taxdesk.env')).mode & 0o777).toBe(0o600);
  });

  it('explains, instead of a bare error, when the installed release predates the app check', () => {
    const result = run(['doctor'], { FAKE_OLD_IMAGE: '1' }, '', SPLIT_ENV);
    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain('FAIL  APP_CHECKS');
    expect(result.stdout).toContain('predates least privilege on installs (TD-015)');
    expect(result.stdout).toContain('signs in as taxdesk_app');
    expect(result.stderr).not.toContain('Unknown command');
  });

  it('runs the app check in an app container and fails doctor when it fails', () => {
    const ok = run(['doctor'], {}, '', SPLIT_ENV);
    expect(ok.calls).toContain('run --rm -T --no-deps app node /app/platform/taxdesk.js app-check');
    const failing = run(['doctor'], { FAKE_APP_CHECK_FAIL: '1' }, '', SPLIT_ENV);
    expect(failing.status).not.toBe(0);
    expect(failing.stdout).toContain('FAIL  APP_DATABASE_ROLE');
  });

  it('restores as the owner, then reapplies the roles before starting the app', () => {
    const result = run(
      ['restore', '--backup', '20261205T210000Z-abc123', '--confirm', 'taxdesk.firm.example'],
      {},
      '',
      SPLIT_ENV,
    );
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    const restore = result.calls.indexOf('restore node /app/platform/taxdesk.js restore');
    const roles = result.calls.indexOf('exec -T postgres psql');
    const start = result.calls.lastIndexOf('up -d');
    expect(restore).toBeGreaterThan(-1);
    expect(roles).toBeGreaterThan(restore);
    expect(start).toBeGreaterThan(roles);
  });

  it('keeps the app stopped when the roles cannot be applied after a restore', () => {
    const result = run(
      ['restore', '--backup', '20261205T210000Z-abc123', '--confirm', 'taxdesk.firm.example'],
      { FAKE_ROLES_FAIL: '1' },
      '',
      SPLIT_ENV,
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('roles could not be applied; the app stays stopped');
    const afterRoles = result.calls.slice(result.calls.indexOf('exec -T postgres psql'));
    expect(afterRoles).not.toContain('up -d');
  });
});
