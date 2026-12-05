/* TaxDesk UAT scenario catalogue.
   Each case: [title, role, kind, preconditions, steps[], expected].
   role: admin | manager | consultant | billing | readonly | operator | any
   kind: pos (happy path) | neg (must be refused or handled safely)
   Case IDs are generated as UAT-<story>-<nn> in list order, so append new cases at the
   end of a story to keep existing IDs (and saved results) stable. */
window.TAXDESK_UAT = [
  {
    epic: '0',
    title: 'Foundation and platform',
    stories: [
      {
        id: 'TD-001',
        title: 'Workspace and quality baseline',
        cases: [
          ['Full quality gate passes on a clean checkout', 'operator', 'pos', 'Fresh clone, Node 22+, pnpm 10', ['Run pnpm install --frozen-lockfile', 'Run pnpm verify'], 'Every gate passes: typecheck, lint, format, tests, migrate verify, secrets, workflows, config posture, self-test, build'],
        ],
      },
      {
        id: 'TD-002',
        title: 'Isolated environments',
        cases: [
          ['Health endpoint reports only safe fields', 'operator', 'pos', 'Vendor staging installed', ['curl https://<staging-host>/health'], 'Exactly environment, releaseVersion, requestId; environment is "staging"; Cache-Control: no-store'],
          ['Health endpoint leaks nothing', 'operator', 'neg', 'Vendor staging installed', ['Inspect the /health body and headers for database names, hosts, or secrets'], 'No connection details, database names, hosts, or secrets appear'],
        ],
      },
      {
        id: 'TD-003',
        title: 'Migration discipline',
        cases: [
          ['Clean database migrates fully', 'operator', 'pos', 'Empty database', ['pnpm db:migrate', 'pnpm db:migrate:status --check'], 'Every migration in packages/database/migrations applied, none pending; status check exits 0'],
          ['Edited migration is rejected', 'operator', 'neg', 'Local branch', ['Change one character in an applied migration file', 'Run pnpm db:migrate:verify', 'Revert the change'], 'Verification fails with a checksum mismatch'],
        ],
      },
      {
        id: 'TD-004',
        title: 'API and web walking skeleton',
        cases: [
          ['Errors carry a request ID', 'operator', 'pos', 'Any environment', ['Call GET /api/v1/clients without signing in'], '401 Problem Details JSON with code and requestId; X-Request-Id header matches'],
          ['Friendly message when the API is down', 'any', 'neg', 'Local; stop pnpm dev:api', ['Reload the web app'], '"TaxDesk is temporarily unavailable" with a Try again button; no raw error'],
        ],
      },
      {
        id: 'TD-005',
        title: 'OneDrive feasibility spike',
        cases: [
          ['Spike evidence is recorded', 'operator', 'pos', '—', ['Open docs/product/evidence/td-005-onedrive-spike-report.json'], 'Consent, refresh, upload, download, interrupted upload, and revoked consent all passed (2026-10-31)'],
        ],
      },
      {
        id: 'TD-006',
        title: 'CI quality gates',
        cases: [
          ['A merge to main runs CI and deploys nothing', 'operator', 'pos', 'Branch protection on', ['Merge a passing PR', 'Watch the CI workflow'], 'Quality gates, Clean database migrations, and Secret history scan pass; no workflow deploys or connects to a server'],
          ['A failing check blocks delivery', 'operator', 'neg', 'Test PR', ['Open a PR with a deliberate lint error'], 'Quality gates fails and the merge is blocked'],
          ['PR builds cannot read secrets', 'operator', 'neg', '—', ['Run pnpm ci:workflows', 'Review a PR run log'], 'Policy passes; PR jobs use no environment and no secrets'],
        ],
      },
      {
        id: 'TD-007',
        title: 'Web UI foundation',
        cases: [
          ['Deep links survive sign-in', 'consultant', 'pos', 'Signed out', ['Open /cases/<id> directly', 'Sign in and complete MFA'], 'The case page opens, not the dashboard'],
          ['Back and forward work', 'any', 'pos', 'Signed in', ['Open Clients, a client, then a case', 'Use browser Back twice and Forward once'], 'Each step shows the matching page'],
          ['Works on a phone', 'any', 'pos', 'Phone width (375px)', ['Open the app', 'Use Open navigation to reach Cases'], 'No sideways scrolling; menu opens and closes; text readable'],
          ['Revoking access needs confirmation', 'admin', 'neg', 'A test user exists', ['Users → Deactivate', 'Cancel the dialog'], 'Nothing changes until the confirmation button is pressed'],
        ],
      },
      {
        id: 'TD-009',
        title: 'Container image and install stack',
        cases: [
          ['The install stack starts and serves /health', 'operator', 'pos', 'Server with Docker; /opt/taxdesk bundle and env file in place', ['docker compose --env-file /opt/taxdesk/taxdesk.env -f compose.yml up -d postgres', 'docker compose … run --rm migrate node /app/database/migrate.js up', 'Apply database-roles.sql (or run sudo taxdesk install, which does both)', 'docker compose … up -d', 'curl -i https://<domain>/health'], '200 with environment and the image release version; Content-Security-Policy, X-Frame-Options DENY, X-Content-Type-Options nosniff and Referrer-Policy no-referrer present; no Server header'],
          ['PostgreSQL is not reachable from outside', 'operator', 'neg', 'Install stack running', ['From another machine, try to connect to port 5432 on the server', 'Run docker compose … port postgres 5432'], 'The connection is refused and no port is published; the data is in the postgres-data volume'],
          ['A forged client address does not reach the app', 'operator', 'neg', 'Install stack running', ['Send 16 failed sign-ins with a different username and a different forged X-Forwarded-For and X-TaxDesk-Client-IP each time'], 'The network throttle still applies (a Turnstile check is required) because Caddy replaces the forged values with the real address'],
          ['The app runs as a non-root user', 'operator', 'pos', 'Install stack running', ['docker compose … exec app id -u'], 'Prints 1000 (the node user), not 0'],
        ],
      },
      {
        id: 'TD-010',
        title: 'Provisioning and taxdesk install',
        cases: [
          ['Provisioning twice changes nothing', 'operator', 'pos', 'Fresh Ubuntu 24.04 server, release bundle unpacked', ['sudo ./infra/provision.sh --edge-mode direct --ssh-key "<key>"', 'Run the same command again'], 'The second run ends with "0 changed"; password and root SSH sign-in are refused; ufw allows SSH and 80/443; docker and cosign are installed'],
          ['Cloudflare mode closes 80/443 to everyone else', 'operator', 'neg', 'Server provisioned with --edge-mode cloudflare', ['From a machine outside Cloudflare, open https://<server IP>/'], 'The connection times out or is refused; the site works through the Cloudflare-proxied hostname'],
          ['Install never shows a secret', 'operator', 'pos', 'Provisioned server, onboarding checklist complete', ['sudo taxdesk install', 'Type each answer; watch the screen while typing the pull token, S3 secret, Turnstile secret and SMTP password'], 'Secret answers are not echoed and never printed; /opt/taxdesk/taxdesk.env is owned by root with mode 600 and holds generated keys'],
          ['Install prints the first administrator invitation', 'operator', 'pos', 'taxdesk install running', ['Finish the first administrator questions'], 'The stack starts, migrations and auth:bootstrap run, the first backup uploads, and an invitation with the address and username (no password) is printed'],
          ['The first administrator signs in and sets up MFA', 'admin', 'pos', 'Invitation received', ['Open the address, sign in with the username and first password', 'Scan the QR code and enter a code'], 'MFA is set up, recovery codes are shown once, and the dashboard opens'],
          ['Doctor reports problems and exits non-zero', 'operator', 'neg', 'Installed server', ['sudo docker stop <project>-backup-1', 'sudo taxdesk doctor; echo $?'], 'SERVICE_BACKUP shows FAIL and the exit code is 1; no secret appears in the output'],
        ],
      },
      {
        id: 'TD-011',
        title: 'taxdesk upgrade and rollback',
        cases: [
          ['An unsigned image is refused', 'operator', 'neg', 'Installed server', ['sudo taxdesk upgrade <a version not published by the release workflow>'], '"the signature … did not verify. Nothing was changed."; the app keeps running'],
          ['A failed pre-upgrade backup stops the upgrade', 'operator', 'neg', 'Backup target unreachable (e.g. wrong endpoint in a test install)', ['sudo taxdesk upgrade <next version>'], 'The upgrade stops before any migration and the current release is running again'],
          ['An upgrade backs up, migrates and waits for /health', 'operator', 'pos', 'Vendor staging on the previous candidate', ['sudo taxdesk upgrade <candidate>', 'curl https://<host>/health'], 'The pre-upgrade backup id is printed, migrations run, and /health reports the new release'],
          ['A failed migration leaves the app stopped', 'operator', 'neg', 'A test release with a failing migration', ['sudo taxdesk upgrade <test release>', 'sudo taxdesk doctor'], 'The upgrade stops with "Run: taxdesk rollback"; doctor shows UPGRADE and MIGRATIONS failing'],
          ['Rollback needs the domain typed', 'operator', 'neg', 'An upgrade stopped at migration-failed', ['sudo taxdesk rollback', 'Type yes'], '"not confirmed; nothing was changed."'],
          ['Rollback restores the data and verifies it', 'operator', 'pos', 'An upgrade stopped at migration-failed', ['sudo taxdesk rollback', 'Type the domain'], 'restore-verify passes (counts, totals, schema), the previous release is healthy, and the administrator can sign in with MFA'],
        ],
      },
      {
        id: 'TD-012',
        title: 'Per-install backups and alerts',
        cases: [
          ['A backup lands in the firm bucket', 'operator', 'pos', 'Installed server', ['sudo taxdesk backup'], 'Prints ok true and three object keys under <prefix>/<environment>/<id>/; the objects are in the bucket'],
          ['The install credential cannot delete or replace a backup', 'operator', 'neg', 'Bucket with object lock or 35-day retention', ['sudo taxdesk check-target', 'With the install credential, try to delete a backup object in the bucket tool'], 'check-target passes; the delete is refused; an overwrite only adds a version and the original stays locked'],
          ['A failed backup raises one alert, then a recovery notice', 'operator', 'neg', 'Alert channel configured', ['Make the backup target unreachable', 'sudo taxdesk backup', 'Wait up to an hour (or restart the backup container)', 'Fix the target and run sudo taxdesk backup'], 'One LAST_BACKUP problem alert arrives (no repeats within 24 hours), then one recovered notice'],
          ['Test alert reaches the channel', 'operator', 'pos', 'Installed server', ['sudo taxdesk alert-test'], 'The email or webhook message arrives'],
          ['A restore from the bucket passes restore-verify', 'operator', 'pos', 'A disposable install with the same env file', ['sudo taxdesk backups (read credential)', 'sudo taxdesk restore --object <newest manifest key>'], 'restore-verify passes and the administrator can sign in with MFA on the restored install'],
        ],
      },
      {
        id: 'TD-013',
        title: 'Release pipeline and vendor staging',
        cases: [
          ['A release candidate is published signed', 'operator', 'pos', 'CHANGELOG.md has an Unreleased section', ['Push tag vX.Y.Z-rc.1', 'Watch the Release workflow', 'cosign verify the image with the release.yml identity'], 'A GitHub prerelease with taxdesk-X.Y.Z-rc.1-bundle.tar.gz, its .sha256 and the notes; the image verifies'],
          ['A malformed tag publishes nothing', 'operator', 'neg', '—', ['Push tag vX.Y.Z-beta.1 (then delete it)'], 'The Release workflow fails at Validate the release tag; no image or release appears'],
          ['A final release needs its changelog section', 'operator', 'neg', 'No ## [X.Y.Z] section in CHANGELOG.md', ['pnpm ci:release-tag --tag vX.Y.Z --tags-at-commit vX.Y.Z-rc.1'], 'Fails with CHANGELOG_NOTES; nothing is published'],
          ['A final release needs a candidate on its commit', 'operator', 'neg', 'No vX.Y.Z-rc.N tag on the commit', ['pnpm ci:release-tag --tag vX.Y.Z --tags-at-commit "$(git tag --points-at HEAD)"'], 'Fails with PROMOTION_CANDIDATE: "No vX.Y.Z-rc.N tag points at this commit"; nothing is published'],
          ['A final release ships the tested candidate image', 'operator', 'pos', 'vX.Y.Z-rc.N passed vendor staging', ['Tag vX.Y.Z on the candidate\'s commit and push it', 'Compare the digests of :X.Y.Z-rc.N and :X.Y.Z', 'cosign verify :X.Y.Z with identity release.yml@refs/tags/vX.Y.Z'], 'Nothing is rebuilt; both tags have the same digest; the final identity verifies; the release notes name the promoted candidate'],
          ['No workflow can reach a server', 'operator', 'neg', 'A branch with a workflow step that runs ssh', ['pnpm ci:workflows'], 'Fails with SERVER_ACCESS_FORBIDDEN'],
          ['Vendor staging passes the smoke check', 'operator', 'pos', 'Vendor staging upgraded to the candidate', ['taxdesk upgrade X.Y.Z-rc.1', 'pnpm ci:staging-smoke --url https://<staging-host> --release X.Y.Z-rc.1'], 'Every check passes, including the web shell, security headers and the help redirect'],
          ['Testers use the new staging URL', 'any', 'pos', 'Testers given the vendor staging URL', ['Sign in and complete MFA', 'Connect OneDrive on Settings → Storage'], 'Sign-in, the Turnstile widget, and the OneDrive redirect work at the new hostname'],
        ],
      },
      {
        id: 'TD-014',
        title: 'Remove Cloudflare hosting',
        cases: [
          ['Install config is checked in CI', 'operator', 'pos', '—', ['pnpm ci:config-posture'], 'Every check passes: PostgreSQL unpublished and internal, hardened app containers, pinned images, env example documented and placeholder-only, one client-IP header'],
          ['A published database port fails CI', 'operator', 'neg', 'A branch that adds ports: [5432:5432] to postgres in deploy/compose.yml', ['pnpm ci:config-posture'], 'Fails with POSTGRES_NO_PUBLISHED_PORT'],
          ['No Cloudflare hosting is left', 'operator', 'pos', '—', ['git ls-files | grep -E "wrangler|functions/|_headers"', 'ls .github/workflows'], 'Nothing matches; only ci.yml and release.yml remain'],
        ],
      },
      {
        id: 'TD-015',
        title: 'Least privilege on installs',
        cases: [
          ['The app holds only its own secrets', 'operator', 'pos', 'Installed server', ['sudo docker compose -p taxdesk --env-file /opt/taxdesk/taxdesk.env -f /opt/taxdesk/compose.yml exec app env | cut -d= -f1 | sort'], 'Only names: no BACKUP_*, SMTP_*, ALERT_*, TAXDESK_REGISTRY_* or POSTGRES_PASSWORD; no value is printed'],
          ['Doctor checks the app role and secrets', 'operator', 'pos', 'Installed server', ['sudo taxdesk doctor'], 'APP_CONFIGURATION, APP_SECRETS and APP_DATABASE_ROLE read OK'],
          ['The app cannot switch off a protection trigger', 'operator', 'neg', 'Installed server', ['sudo docker compose … exec postgres psql -U taxdesk_app -h 127.0.0.1 -d taxdesk (password APP_DATABASE_PASSWORD from the env file)', 'ALTER TABLE audit_events DISABLE TRIGGER audit_events_append_only;', 'TRUNCATE audit_events;'], '"must be owner of table audit_events" and "permission denied"; nothing changes'],
          ['An app given another service\'s secret fails CI', 'operator', 'neg', 'A branch that adds SMTP_PASSWORD: ${SMTP_PASSWORD:-} to the app service in deploy/compose.yml', ['pnpm ci:config-posture'], 'Fails with SERVICE_SECRETS_SCOPED naming app: SMTP_PASSWORD'],
          ['An install made before TD-015 is upgraded in place', 'operator', 'pos', 'An install on a release before TD-015; the new bundle provisioned', ['sudo taxdesk doctor', 'sudo taxdesk upgrade <version>', 'sudo taxdesk doctor'], 'The first doctor asks for the upgrade; the upgrade adds APP_DATABASE_PASSWORD and BACKUP_DATABASE_PASSWORD (no other value changes) and finishes healthy; the second doctor is green'],
          ['Rolling back the TD-015 upgrade keeps the app on its own role', 'operator', 'neg', 'A disposable install just upgraded from a release before TD-015', ['sudo taxdesk rollback', 'Type the domain', 'sudo taxdesk doctor'], 'The rollback ends with a warning that the release predates TD-015; the app is healthy and still signs in as taxdesk_app; doctor shows CONFIGURATION and APP_CHECKS failing with that explanation, and a CONFIGURATION alert arrives; upgrading again turns doctor green'],
          ['A restore keeps the app on its own role', 'operator', 'pos', 'A disposable install with a backup', ['sudo taxdesk restore --backup <id>', 'sudo taxdesk doctor'], 'restore-verify passes, the app starts, and APP_DATABASE_ROLE reads OK'],
        ],
      },
    ],
  },
  {
    epic: '1',
    title: 'Identity, MFA, and authorization',
    stories: [
      {
        id: 'TD-101',
        title: 'Firm and identity schema',
        cases: [
          ['Five built-in roles exist', 'admin', 'pos', 'Bootstrapped firm', ['Users → Invite a user → open the Role list'], 'Administrator, Manager, Consultant, Billing, Read-only; no others'],
        ],
      },
      {
        id: 'TD-102',
        title: 'Initial administrator bootstrap',
        cases: [
          ['Bootstrap creates the first administrator', 'operator', 'pos', 'Migrated, empty database', ['pnpm auth:bootstrap and answer the prompts', 'Sign in'], 'Forced to MFA enrolment; audit history shows firm.bootstrapped'],
          ['Bootstrap cannot run twice', 'operator', 'neg', 'Already bootstrapped', ['Run pnpm auth:bootstrap again'], 'Refused; no second administrator created'],
        ],
      },
      {
        id: 'TD-103',
        title: 'Password and session protection',
        cases: [
          ['Idle session expires', 'any', 'neg', 'Signed in', ['Leave the app idle for 31 minutes', 'Click any link'], '"Your session expired. Sign in again to continue."'],
          ['Session cookie is protected', 'operator', 'pos', 'Signed in, browser dev tools', ['Inspect cookies'], 'Session cookie name starts with __Host-, is Secure, HttpOnly, SameSite=Strict'],
          ['Short password refused', 'consultant', 'neg', 'Fresh activation link', ['Enter an 11-character password'], 'Refused: at least 12 characters'],
        ],
      },
      {
        id: 'TD-104',
        title: 'Sign in and out',
        cases: [
          ['Sign in with username, password, and MFA', 'consultant', 'pos', 'Active account with MFA', ['Enter username and password', 'Enter the authenticator code'], 'Dashboard shows "Welcome, <name>"'],
          ['Wrong password gives a generic message', 'consultant', 'neg', '—', ['Enter a valid username and a wrong password'], 'Generic failure that does not say whether the username or the password was wrong'],
          ['Email address is not a username', 'consultant', 'neg', '—', ['Try to sign in with an email address'], 'Sign-in fails generically'],
          ['Sign out ends the session', 'consultant', 'pos', 'Signed in', ['Select Sign out', 'Press browser Back'], 'Sign-in page; no firm data shown'],
        ],
      },
      {
        id: 'TD-105',
        title: 'Current-user context',
        cases: [
          ['Menu matches the role', 'billing', 'pos', 'Sign in as each role in turn', ['Compare the side menu with the Roles page table'], 'Each role sees exactly its items (for example Billing: no Services, Users, Data import)'],
          ['Hidden page still protected', 'readonly', 'neg', 'Signed in as read-only', ['Type /users into the address bar'], 'No user list is shown; the API refuses the data'],
        ],
      },
      {
        id: 'TD-106',
        title: 'Authorization middleware',
        cases: [
          ['Guessing a case ID reveals nothing', 'consultant', 'neg', 'Know the ID of a case not assigned to you', ['Open /cases/<that id>'], 'Access denied, the same as for an ID that does not exist; no case details'],
          ['Changes without a session are refused', 'operator', 'neg', '—', ['POST /api/v1/clients with no cookie'], '401 Problem Details'],
        ],
      },
      {
        id: 'TD-107',
        title: 'TOTP MFA and recovery codes',
        cases: [
          ['Enrol MFA on first sign-in', 'consultant', 'pos', 'Just activated', ['Scan the QR code', 'Enter the code → Enable MFA', 'I have saved these codes'], '10 recovery codes shown once; app opens'],
          ['MFA cannot be skipped', 'consultant', 'neg', 'Activated, not enrolled', ['After password, try to open /clients'], 'Enrolment screen is forced; no firm data'],
          ['Recovery code works once', 'consultant', 'neg', 'Enrolled; a saved code', ['Sign in using the recovery code', 'Sign out; sign in with the same code'], 'First succeeds; second is refused'],
          ['Regenerate recovery codes', 'consultant', 'pos', 'Signed in', ['Security → password + code → Regenerate codes'], 'New codes shown; old codes stop working; other sessions signed out'],
          ['Disable and re-enrol MFA', 'consultant', 'pos', 'Signed in', ['Security → password + code → tick the box → Disable MFA'], 'Forced back to MFA enrolment'],
          ['Expired MFA challenge', 'consultant', 'neg', '—', ['Enter the password, wait over 5 minutes, then enter a code'], 'Challenge refused; Start over required'],
        ],
      },
      {
        id: 'TD-108',
        title: 'Administrator user lifecycle',
        cases: [
          ['Invite shows a one-time link', 'admin', 'pos', '—', ['Users → Invite a user → Send invitation'], 'One-time link card with expiry; status Invited; no email sent'],
          ['Activation link works only once', 'consultant', 'neg', 'A used activation link', ['Open the link again'], 'Refused; must ask for a new link'],
          ['Activation link expires after 30 minutes', 'consultant', 'neg', 'Link older than 30 minutes', ['Open the link and submit a password'], 'Refused as expired'],
          ['Role change takes effect and signs the user out', 'admin', 'pos', 't.readonly signed in elsewhere', ['Change t.readonly to Billing'], 'Their other session ends; next sign-in shows the Billing menu'],
          ['Deactivation ends sessions immediately', 'admin', 'neg', 't.billing signed in elsewhere', ['Deactivate t.billing', 'In their window, click any link'], 'Their session is gone and sign-in fails; their audit history remains'],
          ['Reset link lets a user set a new password', 'admin', 'pos', '—', ['Reset link on a user', 'User opens it and sets a password'], 'Old password stops working; new one works'],
        ],
      },
      {
        id: 'TD-109',
        title: 'Permission enforcement',
        cases: [
          ['Consultant only updates assigned cases', 'consultant', 'neg', 'A case assigned to someone else', ['Try to move its status (via a direct link or the API)'], 'Refused with 403'],
          ['Read-only cannot change anything', 'readonly', 'neg', '—', ['Open a client, case, and invoice'], 'No Edit, Archive, status, Record payment, or Upload buttons; direct API calls return 403'],
        ],
      },
      {
        id: 'TD-110',
        title: 'Authentication defences',
        cases: [
          ['Turnstile after repeated failures', 'any', 'neg', 'Turnstile keys configured', ['Fail sign-in 5 times for one account'], 'A Turnstile check appears before more attempts'],
          ['Sign-in paused after too many failures', 'any', 'neg', '—', ['Keep failing (10 for one account)'], '"Too many sign-in attempts. Wait a few minutes and try again."'],
          ['Security headers present', 'operator', 'pos', 'Staging', ['curl -I https://<staging-host>/'], 'Content-Security-Policy, X-Frame-Options, X-Content-Type-Options, Referrer-Policy, Permissions-Policy and Cross-Origin-Opener-Policy are present (the app sends them)'],
        ],
      },
      {
        id: 'TD-111',
        title: 'Account recovery',
        cases: [
          ['Offline MFA reset for a locked-out admin', 'operator', 'pos', 'Admin has no phone and no codes', ['pnpm auth:recover → username → disable-mfa → retype username', 'Admin signs in'], 'JSON line status completed; admin forced to re-enrol; user.recovery_* audit event with no actor'],
          ['Recovery requires confirmation', 'operator', 'neg', '—', ['Run auth:recover and type a different username at the confirmation'], 'No change is made'],
        ],
      },
    ],
  },
  {
    epic: '2',
    title: 'Client management',
    stories: [
      {
        id: 'TD-201',
        title: 'Client schema and validation',
        cases: [
          ['Individual needs a CNIC', 'manager', 'neg', '—', ['New client → Individual → leave CNIC empty → create'], 'Field error on CNIC; nothing saved'],
          ['AOP and company need an NTN', 'manager', 'neg', '—', ['New client → AOP (Association of Persons) → leave NTN empty → create', 'Repeat with Company'], 'Field error on NTN each time; no CNIC field is shown'],
          ['Only one primary contact', 'manager', 'neg', '—', ['Add two contacts and mark both primary'], 'Refused; exactly one primary required'],
        ],
      },
      {
        id: 'TD-202',
        title: 'Create and view clients',
        cases: [
          ['Create an individual client', 'manager', 'pos', '—', ['New client with CNIC, a contact, and a manager', 'Check and create client'], 'Client page opens with a CL-xxxxx code and a masked CNIC'],
          ['Consultant sees only managed clients', 'consultant', 'neg', 't.consultant manages 5 clients', ['Open Clients'], 'Exactly those 5 clients; note "You see the clients assigned to you as manager."'],
          ['Billing cannot create clients', 'billing', 'neg', '—', ['Open Clients'], 'No New client button; /clients/new is refused'],
        ],
      },
      {
        id: 'TD-203',
        title: 'Update and concurrent edits',
        cases: [
          ['Edit conflict is detected', 'manager', 'neg', 'Two windows (manager and admin) editing the same client', ['Admin saves a change', 'Manager saves a different change'], '"Someone else saved this client" with both versions; nothing overwritten'],
          ['Resolve by saving over the latest', 'manager', 'pos', 'Conflict screen showing', ['Save my changes over the latest'], 'Saved; activity shows both edits'],
        ],
      },
      {
        id: 'TD-204',
        title: 'Search, filter, and pagination',
        cases: [
          ['Name search ignores punctuation and suffixes', 'any', 'pos', 'Client "Khan Traders (Pvt.) Ltd."', ['Search "khan traders"'], 'The client is found'],
          ['Exact CNIC search', 'manager', 'pos', 'Known synthetic CNIC', ['Search the full 13-digit CNIC'], 'Exactly that client; identifier still masked'],
          ['No-results state', 'any', 'pos', '—', ['Search "zzzz-none"'], 'A clear no-results message'],
          ['Load more pages', 'any', 'pos', 'More than one page of clients', ['Load more clients'], 'Next page appended; no duplicates'],
        ],
      },
      {
        id: 'TD-205',
        title: 'Duplicate detection',
        cases: [
          ['Same CNIC is blocked, even when closed', 'manager', 'neg', 'A closed client with CNIC X', ['Create a new client with CNIC X'], '"This client already exists" with a link; cannot continue'],
          ['Similar name warns; override needs a reason', 'manager', 'pos', 'Client "Basil Stone" exists', ['Create another "Basil Stone" with a different CNIC', 'Enter a reason → Create anyway'], 'Created; the reason appears in activity'],
        ],
      },
      {
        id: 'TD-206',
        title: 'Archive and activity history',
        cases: [
          ['Close and reopen', 'manager', 'pos', 'Active client with no open cases', ['Close client → enter closing remarks → Close client', 'Filter Status = Closed', 'Reopen → enter a remark → Reopen client'], 'Hidden by default when closed; editable again after reopening'],
          ['Closed client is read-only', 'manager', 'neg', 'Closed client', ['Open it'], 'No Edit; changes refused'],
          ['Activity masks sensitive values', 'admin', 'pos', 'Client whose NTN was changed', ['Open its Activity'], 'Shows that the NTN changed, never the value'],
        ],
      },
      {
        id: 'TD-207',
        title: 'Client groups',
        cases: [
          ['Link a member to a group head', 'manager', 'pos', 'Company client A and individual client B', ['Edit B → Parent client = A → Save changes'], 'B shows "Part of A"; A shows B under Group members; Clients list Group column shows "Group head · 1 member" on A'],
          ['Create a client inside a group', 'manager', 'pos', 'Group head A', ['New client → Parent client = A → Check and create client'], 'New client page shows "Part of A"'],
          ['Groups are one level deep', 'manager', 'neg', 'A heads a group with member B; client C', ['Edit C → Parent client: B is not offered', 'Edit A → Parent client is switched off'], 'B cannot be a parent; A cannot be given a parent; nothing saved'],
          ['Closing keeps the link', 'manager', 'pos', 'A heads a group with member B', ['Close A', 'Open B', 'Edit C → look for A under Parent client'], 'B still shows "Part of A" (Closed); A is not offered as a new parent'],
          ['Group filters', 'manager', 'pos', 'A heads a group with member B; each has a case and a finalized invoice', ['Clients → Group = A', 'Cases → Group = A', 'Invoices → Group = A'], 'Each list shows only A and B records; queue counts follow the filter'],
          ['Group billing totals', 'billing', 'pos', 'A and B have finalized invoices, one part-paid, and a draft', ['Invoices → Group = A'], 'Invoiced, Paid, and Outstanding match the finalized invoices; the draft is not counted'],
          ['Consultant sees only visible members', 'consultant', 'neg', 't.consultant manages A and B but not member D', ['Open A', 'Clients → Group = A', 'Move a managed client from A to a group the consultant cannot see; open its Activity'], 'Group members lists only B; D is not named or counted; the move to the hidden group is not shown in Activity'],
          ['Only managers set a parent', 'billing', 'neg', '—', ['Try to edit a client'], 'No Edit or New client; direct PATCH with parentClientId returns 403'],
          ['Group change is audited by code', 'admin', 'pos', 'B moved from group A to group E', ['Audit → action client.group_changed'], 'Event shows B, A, and E client codes only; B activity shows "Changed the parent client"'],
        ],
      },
      {
        id: 'TD-208',
        title: 'Client types and AOP membership',
        cases: [
          ['Three client types', 'manager', 'pos', '—', ['New client → open Client type', 'Clients → open the Type filter'], 'Both offer Individual, AOP (Association of Persons), and Company; lists show "AOP"'],
          ['Add AOP members with shares', 'manager', 'pos', 'AOP P and individual clients X and Y', ['Edit P → Members → search X → Add X → Share 60', 'Add Y with no share → Save changes'], 'P shows X (60%) and Y under Members; X and Y each show P under AOPs'],
          ['Shares not totalling 100% warn but save', 'manager', 'pos', 'AOP P with members', ['Edit P → set shares 40, 40, 10 → Save changes'], 'Warning "add up to 90%, not 100%" shows; the save succeeds'],
          ['One person in several AOPs', 'manager', 'pos', 'AOPs P and Q, individual X who is also in a client group', ['Add X to P and to Q'], 'X lists both P and Q under AOPs and still shows "Part of" its group head'],
          ['Only active individuals can be added', 'manager', 'neg', 'A company, another AOP, and a closed individual', ['Edit P → search for each'], 'None is offered; a direct PATCH naming one returns 409 CLIENT_AOP_MEMBERS_INVALID'],
          ['Invalid share is refused', 'manager', 'neg', 'AOP P with member X', ['Edit P → Share (%) for X = 12.345 → Save changes'], 'Field error on the share; nothing saved'],
          ['Closing keeps the membership', 'manager', 'pos', 'AOP P with member X', ['Close X', 'Open P', 'Reopen X'], 'P lists X with a Closed badge, then as active again; the share is unchanged'],
          ['Consultant sees only visible members', 'consultant', 'neg', 't.consultant manages P and two of its three members', ['Open P', 'Open a managed member'], 'Members lists only the two managed people with no count of the third; their AOPs list leaves out AOPs the consultant cannot see'],
          ['Only managers change members', 'billing', 'neg', '—', ['Open P'], 'No Edit; direct PATCH with members returns 403'],
          ['Member change is audited by code', 'admin', 'pos', 'P members changed', ['Audit → action client.aop_members_changed', 'Open P → Activity'], 'Event shows client codes and shares only, never names; P activity shows "Changed the AOP members"'],
          ['Import rejects the old business type', 'admin', 'neg', 'Clients CSV with a client_type of business', ['Imports → Clients → dry run'], 'Row error client_type: INVALID_CHOICE; aop and company rows are accepted'],
        ],
      },
      {
        id: 'TD-209',
        title: 'Client onboarding details and closing a client',
        cases: [
          ['Onboarding date defaults to today', 'manager', 'pos', '—', ['New client → look at Onboarding'], 'Onboarding date shows today; Onboarding remarks is empty and optional'],
          ['Backdate the onboarding date and add remarks', 'manager', 'pos', '—', ['New client → Onboarding date = a date last year', 'Onboarding remarks = "Referred by a partner."', 'Check and create client'], 'The client page shows Onboarded on that date and the remarks; the Clients list Onboarded column matches'],
          ['A future onboarding date is refused', 'manager', 'neg', '—', ['New client → Onboarding date = tomorrow → Check and create client'], 'Error under Onboarding date; nothing created'],
          ['Edit onboarding details', 'manager', 'pos', 'Client with onboarding remarks', ['Edit → change Onboarding date and remarks → Save changes', 'Open Activity'], 'Saved; Activity says "Changed: Onboarding date, Onboarding remarks" and never shows the remarks text'],
          ['Close a client', 'manager', 'pos', 'Active client with no open cases', ['Close client', 'Closing date = today, Closing remarks = "Client moved abroad."', 'Close client'], '"Client closed."; badge Closed; notice shows the date and remarks; Edit is gone; Activity shows the closing date and remarks'],
          ['Closing remarks are required', 'manager', 'neg', 'Active client', ['Close client → leave remarks empty or under 5 characters → Close client'], 'Error under Closing remarks; the client stays active'],
          ['Closing date rules', 'manager', 'neg', 'Client onboarded on 1 March', ['Close client → Closing date before 1 March', 'Try a date in the future'], 'Refused with a message under Closing date; nothing saved'],
          ['Open cases block closing', 'manager', 'neg', 'Client with an open case', ['Close client → fill the form → Close client'], '"This client has 1 open case. Complete, cancel, or archive it before closing the client."; the client stays active'],
          ['Closing after the case is finished', 'manager', 'pos', 'The same client; its case is completed or cancelled', ['Close client → fill the form → Close client'], 'The client closes'],
          ['Unpaid invoices warn but do not block', 'manager', 'pos', 'Client with an unpaid finalized invoice; user can read billing', ['Close client'], 'The dialog warns about unpaid invoices; closing succeeds; a payment can still be recorded on the invoice'],
          ['Closed clients leave daily work', 'manager', 'pos', 'A closed client', ['Search Clients with the default filter', 'Set Status = Closed', 'Open Cases → New case and look for the client', 'Run the monthly job (Run now) for a GST-registered closed client'], 'Hidden by default; listed under Closed with the closing date; not offered for a new case; the job skips and lists it'],
          ['Reopen a client', 'manager', 'pos', 'A closed client', ['Reopen → enter a remark under 5 characters → Reopen client', 'Enter "Client returned." → Reopen client'], 'Short remark refused; then the client is active and editable; the closing notice is gone; Onboarded on is unchanged; Activity keeps the closing and reopening entries'],
          ['Only managers close and reopen', 'billing', 'neg', 'Active and closed clients', ['Open each client'], 'No Close client or Reopen button; a direct POST to archive or restore returns 403'],
          ['Clients closed before this feature', 'admin', 'pos', 'A client archived before migration 0019', ['Open it'], 'Shows Closed with Closed on and Closing remarks "Not recorded"; Onboarded on is its creation date'],
        ],
      },
    ],
  },
  {
    epic: '3',
    title: 'Tax-case workflow',
    stories: [
      {
        id: 'TD-301',
        title: 'Service types',
        cases: [
          ['Create a service', 'manager', 'pos', 'A published workflow', ['Services → New service with category, fee, deadline, policy, workflow'], 'Listed under its category and selectable for new cases'],
          ['Fee change does not touch open cases', 'manager', 'pos', 'An open case for the service', ['Change the service fee', 'Open the existing case'], 'The case keeps its original fee'],
          ['Consultant cannot manage services', 'consultant', 'neg', '—', ['Open /services'], 'Not in the menu; refused'],
        ],
      },
      {
        id: 'TD-302',
        title: 'Workflow template versions',
        cases: [
          ['Publish a version', 'manager', 'pos', 'New template', ['Save draft → Publish version 1'], '"Version 1 published. New cases can use it now."'],
          ['Invalid workflow cannot be published', 'manager', 'neg', 'Draft', ['Add a status nothing can reach (or make two initial statuses)'], 'Problem flagged; Publish disabled'],
          ['Published version is frozen', 'manager', 'neg', 'Published version', ['Try to edit it'], 'Not editable; Start new draft required'],
        ],
      },
      {
        id: 'TD-303',
        title: 'Checklist templates',
        cases: [
          ['New version does not change old cases', 'manager', 'pos', 'Case on version 1', ['Publish version 2 with an extra checklist item', 'Open the old case'], 'Old case still shows the version 1 checklist'],
        ],
      },
      {
        id: 'TD-304',
        title: 'Create a tax case',
        cases: [
          ['Open a case from a client', 'consultant', 'pos', 'Client managed by t.consultant', ['Client page → Open case → fill in → Open case'], 'TC-xxxxx code; initial status; due date pre-filled; no workflow to choose'],
          ['Duplicate warning needs a reason', 'manager', 'neg', 'Open case for the same client, service (Warn), and year', ['Open another'], '"Possible duplicate case"; needs a reason; Open case anyway'],
          ['Duplicate blocked by policy', 'manager', 'neg', 'Service with Block policy and an open case', ['Open another for the same client and year'], 'Refused'],
          ['Consultant cannot assign someone else', 'consultant', 'neg', '—', ['New case; try a different primary consultant'], 'Only themselves allowed'],
          ['Reviewer must differ from consultant', 'manager', 'neg', '—', ['Pick the same person for both'], 'Refused'],
        ],
      },
      {
        id: 'TD-305',
        title: 'Case details and draft editing',
        cases: [
          ['Edit details', 'manager', 'pos', 'Open case', ['Edit details → change due date → Save changes'], 'Saved; shown in Activity'],
          ['Stale edit refused', 'manager', 'neg', 'Two windows on the same case', ['Save in window A, then save in window B'], 'Window B explains the conflict and reloads the latest version'],
        ],
      },
      {
        id: 'TD-306',
        title: 'Server-validated status transitions',
        cases: [
          ['Allowed move succeeds', 'consultant', 'pos', 'Case in Intake', ['Select Collecting documents'], 'Status changes; history row with actor and time'],
          ['Disallowed move is not offered', 'consultant', 'neg', 'Case in Intake', ['Look for Filed'], 'No Filed button'],
          ['Checklist gate shows the reason', 'consultant', 'neg', 'In review with required items incomplete', ['Look at the Filed button'], 'Disabled with the reason shown underneath'],
        ],
      },
      {
        id: 'TD-307',
        title: 'Checklist completion and review',
        cases: [
          ['Preparer completes, reviewer verifies', 'consultant', 'pos', 'Item needs review', ['t.consultant: Complete', 't.reviewer: Verify'], 'Verified by t.reviewer; counts update'],
          ['No verifying your own work', 'manager', 'neg', 'Manager completed an item', ['Same manager: Verify'], 'Refused'],
          ['Return needs a comment', 'consultant', 'neg', 'Completed item; signed in as reviewer', ['Return with an empty comment'], 'Refused until a comment is entered'],
          ['Checklist locks after filing', 'consultant', 'neg', 'Filed case', ['Try to reopen an item'], 'Refused: the checklist is locked'],
        ],
      },
      {
        id: 'TD-308',
        title: 'Assignment and workload queues',
        cases: [
          ['Queue counts match lists', 'manager', 'pos', 'Training data', ['Compare each queue count with its rows'], 'Counts equal row totals'],
          ['Overdue uses the firm calendar', 'manager', 'pos', 'Case due yesterday (Asia/Karachi)', ['Open Overdue'], 'The case is listed'],
          ['Unassigned queue', 'manager', 'pos', 'Case with no consultant', ['Open Unassigned; assign a consultant'], 'It leaves Unassigned and appears in their My work'],
        ],
      },
      {
        id: 'TD-309',
        title: 'Case history and safe archive',
        cases: [
          ['Archive a completed case', 'manager', 'pos', 'Completed case', ['Archive → Archive case'], 'Listed under Archived; read-only; history kept'],
          ['Open cases cannot be archived', 'manager', 'neg', 'Case In preparation', ['Look for Archive'], 'Not allowed'],
        ],
      },
      {
        id: 'TD-310',
        title: 'Concurrency',
        cases: [
          ['Two people move the status at once', 'manager', 'neg', 'Same case in two windows', ['Move the status in both, one after the other, without reloading'], 'Second is refused with a conflict; only one move in history'],
        ],
      },
      {
        id: 'TD-311',
        title: 'Service categories and service-owned workflows',
        cases: [
          ['Seeded categories are listed', 'manager', 'pos', 'Fresh database', ['Services → Categories section'], 'Income Tax, Sales Tax, Sales Tax on Services, Agri. Income Tax, in that order'],
          ['Default services are pre-loaded', 'manager', 'pos', 'Fresh database after migration 0016', ['Services', 'Workflows'], '38 services: 16 Income Tax, 14 Sales Tax, 5 Sales Tax on Services, 3 Agri. Income Tax, each named "<category> - <service>"; 11 "Default - ..." workflows, each listing the services that use it'],
          ['Add and reorder a category', 'manager', 'pos', '—', ['New category "Corporate Tax", display order 5 → Create category'], 'Listed first in Categories and in the service form'],
          ['Service needs a category and a workflow', 'manager', 'neg', '—', ['New service; leave Category and Workflow empty → Create service'], '"Choose a category." and "Choose a workflow."; nothing saved'],
          ['Unpublished workflow is not offered', 'manager', 'neg', 'A template with only a draft', ['New service → open the Workflow list'], 'The draft-only template is not listed'],
          ['Open a case without choosing a workflow', 'consultant', 'pos', 'Service "Income tax return" in Income Tax using "Annual return" v1', ['New case → choose the service under Income Tax'], 'Form shows "Workflow: Annual return v1"; case opens on version 1'],
          ['New version applies to new cases only', 'manager', 'pos', 'Open case on version 1', ['Publish version 2 of the workflow', 'Open another case for the service'], 'New case uses version 2; the old case still shows version 1'],
          ['Change a service\'s workflow', 'manager', 'pos', 'Open case for the service', ['Edit the service → choose another workflow → Save service', 'Open a new case'], 'New case follows the new workflow; the old case keeps its workflow; Audit shows service_type.updated'],
          ['Category with services cannot be archived', 'manager', 'neg', 'Income Tax has an active service', ['Categories → Archive Income Tax'], '"This category has 1 active service. Move them to another category or archive them first."'],
          ['One workflow, many services', 'manager', 'pos', 'Two services use "Annual return"', ['Workflows'], 'Used by lists both services'],
          ['Filter cases by category', 'manager', 'pos', 'Cases in Income Tax and Sales Tax services', ['Cases → Category: Sales Tax', 'Reports → Category: Sales Tax'], 'Only Sales Tax cases; counts match the list'],
          ['Consultant cannot manage categories', 'consultant', 'neg', '—', ['Open /services'], 'Not in the menu; refused'],
        ],
      },
    ],
  },
  {
    epic: '4',
    title: 'Document storage',
    stories: [
      {
        id: 'TD-401',
        title: 'Storage provider port',
        cases: [
          ['Boundary test passes', 'operator', 'pos', '—', ['pnpm --filter @taxdesk/api test -- src/storage/boundary.test.ts'], 'Passes; business code never imports the OneDrive adapter'],
        ],
      },
      {
        id: 'TD-402',
        title: 'Connection data and token encryption',
        cases: [
          ['Tokens never reach the browser', 'admin', 'neg', 'Storage connected; dev tools open', ['Open Document storage; inspect network responses'], 'No access or refresh token in any response'],
        ],
      },
      {
        id: 'TD-403',
        title: 'OneDrive administrator connection',
        cases: [
          ['Connect storage', 'admin', 'pos', 'ONEDRIVE_CLIENT_ID set', ['Document storage → Connect storage → consent'], 'Status Connected with who and when'],
          ['Only administrators connect', 'manager', 'neg', '—', ['Open the storage settings path'], 'Not in the menu; refused'],
          ['Disconnect asks for confirmation', 'admin', 'pos', 'Connected', ['Disconnect → confirm'], 'Not connected; audited'],
        ],
      },
      {
        id: 'TD-404',
        title: 'Token refresh and health',
        cases: [
          ['Revoked consent stops document actions', 'admin', 'neg', 'Connected', ['Revoke the TaxDesk app in the Microsoft account', 'Check now; try an upload'], 'Reconnect required; upload stops with a clear message; admins see Reconnect storage'],
          ['Reconnect restores access', 'admin', 'pos', 'Reconnect required', ['Reconnect storage with the same account'], 'Connected; earlier documents open again'],
        ],
      },
      {
        id: 'TD-405',
        title: 'Stable storage layout',
        cases: [
          ['Unsupported type refused before upload', 'consultant', 'neg', '—', ['Upload a .exe or .zip'], 'Refused before any bytes are sent'],
          ['Renaming a client keeps documents', 'manager', 'pos', 'Client with documents', ['Change the legal name', 'Open a document'], 'It still opens'],
        ],
      },
      {
        id: 'TD-406',
        title: 'Resumable upload',
        cases: [
          ['Large file uploads in pieces', 'consultant', 'pos', 'File over 10 MiB', ['Upload document'], 'Progress bar advances; document appears Awaiting review'],
          ['Pause and resume', 'consultant', 'pos', 'Large upload running', ['Pause, wait, Resume'], 'Completes; one document'],
          ['Interrupted connection resumes', 'consultant', 'neg', 'Large upload running', ['Turn off the network briefly, then on', 'Retry'], 'Continues from where it stopped; one document only'],
          ['Over the size limit', 'consultant', 'neg', 'Firm limit set to 1 MiB', ['Upload a 2 MiB file'], 'Refused with the limit shown'],
        ],
      },
      {
        id: 'TD-407',
        title: 'Protected document access',
        cases: [
          ['Open a document', 'readonly', 'pos', 'Case with a document', ['Open'], 'File downloads; open recorded in Activity'],
          ['Billing cannot open documents', 'billing', 'neg', '—', ['Open a case page'], 'No Documents panel and no access'],
          ['Access re-checked after reassignment', 'consultant', 'neg', 'Consultant removed from the case', ['Open the old document link'], 'Refused'],
        ],
      },
      {
        id: 'TD-408',
        title: 'Metadata and checklist links',
        cases: [
          ['Verified document unlocks the item', 'consultant', 'pos', 'Required item needing a CNIC copy', ['Reviewer verifies the linked document', 'Preparer completes the item'], 'Completed'],
          ['Item needs a verified document', 'consultant', 'neg', 'Linked document still Awaiting review', ['Complete'], '"Link and verify a CNIC copy document before completing this item."'],
          ['Rejecting the document reopens the item', 'consultant', 'neg', 'Completed item backed by one document', ['Reviewer rejects the document with a reason'], 'Item reopens automatically; change logged'],
          ['Preparer cannot verify documents', 'consultant', 'neg', 'Own case, not reviewer', ['Look for Verify on a document'], 'Not available; refused by the API'],
        ],
      },
      {
        id: 'TD-409',
        title: 'Soft delete and restore',
        cases: [
          ['Delete hides the document', 'consultant', 'pos', 'Document on an assigned case', ['Delete → Delete document'], 'Hidden; visible with Show deleted documents'],
          ['Manager restores', 'manager', 'pos', 'Deleted document still in the OneDrive recycle bin', ['Show deleted documents → Restore'], 'Back to normal'],
          ['Consultant cannot restore', 'consultant', 'neg', 'Deleted document', ['Look for Restore'], 'Not available'],
        ],
      },
      {
        id: 'TD-410',
        title: 'Provider reconciliation',
        cases: [
          ['Reconciliation flags missing files', 'admin', 'neg', 'Delete one TaxDesk file directly in OneDrive (staging only)', ['Run reconciliation'], 'Missing count 1; document shows Missing in storage; nothing deleted'],
        ],
      },
      {
        id: 'TD-411',
        title: 'Browsable OneDrive folder layout',
        cases: [
          ['Case file lands in a readable folder', 'consultant', 'pos', 'Case TC-xxxxx for client CL-xxxxx; app folder shared view-only with the tester', ['Upload a document on the case', 'Open the shared folder in OneDrive'], 'File is at clients → client code → tax year → case code, with no ID folders'],
          ['Client-level file goes to general', 'manager', 'pos', 'Client with no case', ['Upload a document on the client page', 'Look in OneDrive'], 'File is at clients → client code → general'],
          ['Same name twice keeps both', 'consultant', 'pos', 'Case already has bank-statement.pdf', ['Upload another bank-statement.pdf to the same case', 'Open both in TaxDesk'], 'Both upload; OneDrive shows bank-statement 1.pdf; TaxDesk shows bank-statement.pdf for both and each opens its own file'],
          ['Invoice PDF sits with its case', 'billing', 'pos', 'Invoice drafted from a case', ['Finalize the invoice', 'Look in OneDrive'], 'INV number PDF is in the case folder; a combined group invoice is in the group head\'s general folder'],
          ['Share cannot change files', 'readonly', 'neg', 'App folder shared view-only', ['Try to rename or delete a file in OneDrive'], 'OneDrive refuses; TaxDesk records are unchanged'],
        ],
      },
    ],
  },
  {
    epic: '5',
    title: 'Billing and payments',
    stories: [
      {
        id: 'TD-501',
        title: 'Invoice money rules',
        cases: [
          ['Negative total refused', 'billing', 'neg', 'Draft with 1,000 of lines', ['Discount 5,000 → Save draft'], 'Refused'],
          ['Server recomputes totals', 'billing', 'pos', 'Draft', ['Two lines and a discount → Save draft'], 'Saved totals equal lines minus discount'],
        ],
      },
      {
        id: 'TD-502',
        title: 'Draft creation and editing',
        cases: [
          ['Draft from a case', 'billing', 'pos', 'Case for "Income tax return"', ['Create invoice'], 'First line is the service name and fee'],
          ['Draft from a client', 'billing', 'pos', '—', ['Client page → Create invoice'], 'Empty draft'],
          ['Manager cannot draft', 'manager', 'neg', '—', ['Open a case'], 'No Create invoice'],
          ['Invoice never changes the case status', 'billing', 'pos', 'Case In preparation', ['Create, finalize, and pay an invoice'], 'Case still In preparation'],
        ],
      },
      {
        id: 'TD-503',
        title: 'Finalize an invoice',
        cases: [
          ['Finalize assigns the next number', 'billing', 'pos', 'Saved draft', ['Finalize… → Finalize invoice'], 'INV-xxxxx with no gap; lines frozen'],
          ['Double finalize gives one number', 'billing', 'neg', 'Saved draft', ['Double-click Finalize invoice (or retry after a timeout)'], 'One number used; the next invoice gets the next number'],
          ['Finalized invoice cannot be edited', 'billing', 'neg', 'Finalized invoice', ['Look for Save draft'], 'Not editable'],
        ],
      },
      {
        id: 'TD-504',
        title: 'Invoice PDF',
        cases: [
          ['PDF matches the invoice', 'billing', 'pos', 'Finalized invoice', ['Download PDF'], 'Number, client, total, and currency match the screen'],
          ['Storage down: invoice still saved', 'billing', 'neg', 'Storage disconnected', ['Finalize', 'Reconnect storage', 'Generate PDF again'], '"PDF could not be stored" first; PDF available after retry'],
          ['Invoice PDFs stay out of document lists', 'manager', 'pos', 'Finalized invoice on a case', ['Open the case Documents panel'], 'The invoice PDF is not listed'],
        ],
      },
      {
        id: 'TD-505',
        title: 'Invoice list and detail',
        cases: [
          ['Filter by payment state', 'readonly', 'pos', 'Mixed invoices', ['Invoices → Payment filter = Unpaid'], 'Only unpaid invoices'],
          ['Consultant has no invoices', 'consultant', 'neg', '—', ['Type /invoices'], 'Not in the menu; refused'],
        ],
      },
      {
        id: 'TD-506',
        title: 'Record payments',
        cases: [
          ['Partial then full payment', 'billing', 'pos', 'Finalized 28,000 invoice', ['Record 10,000 Cash', 'Record 18,000 Bank transfer'], 'Partly paid, then Paid; outstanding 0'],
          ['Overpayment refused', 'billing', 'neg', 'Outstanding 18,000', ['Record 20,000'], 'Refused'],
          ['Zero or negative refused', 'billing', 'neg', '—', ['Record 0'], 'Refused'],
          ['Duplicate submit records once', 'billing', 'neg', '—', ['Double-click save in Record a payment'], 'One payment and one receipt'],
          ['Concurrent overpayment', 'billing', 'neg', 'Two Billing windows, outstanding 10,000', ['Record 8,000 in both at the same moment'], 'Only one succeeds'],
        ],
      },
      {
        id: 'TD-507',
        title: 'Payment receipts',
        cases: [
          ['Receipt per payment', 'billing', 'pos', 'A payment recorded', ['Receipt on the payment row'], 'RCP-xxxxx PDF with the payment and invoice; invoice PDF unchanged'],
        ],
      },
      {
        id: 'TD-508',
        title: 'Reverse a payment',
        cases: [
          ['Manager reverses with a reason', 'manager', 'pos', 'Paid invoice', ['Reverse → amount and reason'], 'Linked reversal; original payment still listed; balance back'],
          ['Billing cannot reverse', 'billing', 'neg', '—', ['Look for Reverse'], 'Not available; API returns 403'],
          ['Cannot reverse more than paid', 'manager', 'neg', 'Payment 10,000', ['Reverse 12,000'], 'Refused'],
        ],
      },
      {
        id: 'TD-509',
        title: 'Void an unpaid invoice',
        cases: [
          ['Void an unpaid invoice', 'billing', 'pos', 'Finalized, no payments', ['Void invoice → reason → confirm'], 'Status Void; number and history kept'],
          ['Void blocked with net payments', 'billing', 'neg', 'Partly paid invoice', ['Void invoice'], 'Refused until payments are reversed'],
        ],
      },
      {
        id: 'TD-510',
        title: 'Financial integrity',
        cases: [
          ['Case → invoice → partial → settled', 'billing', 'pos', 'Filed case', ['Follow end-to-end walkthrough steps 7–8'], 'Every figure reconciles; audit shows billing.* events'],
        ],
      },
      {
        id: 'TD-511',
        title: 'Combined group invoices',
        cases: [
          ['Create a combined invoice', 'billing', 'pos', 'Group head A with members B and C; B has a case', ['Open A → Create combined invoice'], 'Draft addressed to A, no case, no lines; page says "A combined invoice to A"'],
          ['Only offered on a group head', 'billing', 'neg', 'Member B; client D with no members', ['Open B', 'Open D'], 'No Create combined invoice on either page'],
          ['Bill a member case at the service fee', 'billing', 'pos', 'Combined draft for A', ['Add line → Billed for = B → Case = B\'s case', 'Add line for A and one for C → Save draft'], 'Case line filled with service, tax year, and fee; preview shows a subtotal for A, B, and C; total is the sum'],
          ['Duplicate billing warns only', 'billing', 'pos', 'B\'s case already on a finalized invoice', ['Choose that case on a combined line → Save draft'], 'Warning names the other invoice; the draft still saves'],
          ['Finalize rechecks the group', 'billing', 'neg', 'Saved combined draft with a line for C', ['Manager removes C from the group', 'Finalize'], 'Refused: "… is no longer in this group"; dialog closes and C\'s Billed for field is marked; still a draft with no number'],
          ['Finalized invoice is frozen', 'billing', 'pos', 'Finalized combined invoice', ['Rename B and move it out of the group', 'Reopen the invoice and download the PDF'], 'Lines still show B\'s old name; PDF groups lines under A, B, C with subtotals, names only, no CNIC/NTN'],
          ['Pay and reverse as a whole', 'billing', 'pos', 'Finalized combined invoice', ['Record a partial payment', 'Manager reverses it', 'Void the invoice'], 'Balance, receipt, reversal, and void behave as for any invoice'],
          ['Counted against the group head', 'billing', 'pos', 'Finalized combined invoice', ['Invoices → Group = A', 'Open B → Invoices'], 'Group totals include it; B\'s own invoice list does not'],
          ['Hidden from users who cannot see every client', 'consultant', 'neg', 'Combined invoice for A', ['Open the invoice link'], 'Access refused'],
        ],
      },
      {
        id: 'TD-512',
        title: 'Firm logo on invoices and receipts',
        cases: [
          ['Upload a logo', 'admin', 'pos', 'No logo set; a PNG logo under 512 KiB', ['Firm settings → Firm logo → Logo image → choose the PNG → Upload logo'], 'Preview shows the logo; "Logo saved. New invoice and receipt PDFs will show it."; audit has firm.logo_updated'],
          ['New PDFs carry the logo', 'billing', 'pos', 'Logo uploaded', ['Finalize an invoice → Download PDF', 'Record a payment → download the receipt'], 'Logo top left above the firm name on both; totals and text unchanged'],
          ['Earlier PDFs are unchanged', 'billing', 'pos', 'An invoice finalized before the upload', ['Open it → Download PDF'], 'No logo; the PDF is the same file as before'],
          ['Wrong file refused', 'admin', 'neg', 'A GIF renamed to .png; a 2 MB photo', ['Choose each file'], '"Use a PNG or JPEG image." / "Use a logo of at most 512 KiB."; nothing uploaded'],
          ['Replace and remove', 'admin', 'pos', 'Logo set', ['Choose a JPEG → Replace logo', 'Remove logo → confirm'], 'Preview changes, then "No logo uploaded."; new PDFs have no logo; both changes audited'],
          ['Non-admin view only', 'manager', 'neg', 'Logo set', ['Open Firm settings'], 'Logo visible; no upload or remove controls; "Your role can view but not change the firm logo."'],
          ['Keyboard and screen reader', 'admin', 'pos', 'No mouse', ['Tab to Logo image, choose a file, Upload logo; Tab to Remove logo and confirm'], 'All reachable; errors announced against the file field; the preview has the name "Current firm logo"'],
        ],
      },
      {
        id: 'TD-513',
        title: 'Share an invoice from the app',
        cases: [
          ['Share from a phone', 'billing', 'pos', 'Finalized invoice with PDF ready; open TaxDesk on a phone', ['Open the invoice → Share → Share PDF… → WhatsApp → pick a test chat → send'], 'Chat receives the PDF; page says "Invoice … shared."; audit has billing.invoice_shared with channel share_sheet'],
          ['Send on WhatsApp from a desktop', 'billing', 'pos', 'Client with a primary contact phone; desktop browser without file sharing', ['Share → Send on WhatsApp', 'Attach the downloaded PDF in WhatsApp and send'], 'PDF downloads; WhatsApp opens a chat with that number and the message filled in; page tells you to attach the file; audit channel whatsapp'],
          ['Client without a phone', 'billing', 'pos', 'Client with no contact phone', ['Share → Send on WhatsApp'], 'WhatsApp opens with the message and no recipient; dialog said "no phone on file"'],
          ['Message content', 'billing', 'pos', 'Partly paid invoice with a due date', ['Share → read the message'], 'Invoice number, total, outstanding, due date, and firm name; no CNIC or NTN'],
          ['Cancel the share sheet', 'billing', 'neg', 'Phone', ['Share → Share PDF… → dismiss the sheet'], '"Sharing was cancelled. Nothing was sent."; no audit event'],
          ['Cannot share drafts, void, or PDF-less invoices', 'billing', 'neg', 'A draft; a void invoice; an invoice whose PDF failed', ['Open each'], 'No Share button; each page says why'],
          ['Read-only staff can share', 'read_only', 'pos', 'Finalized invoice', ['Open it → Share'], 'Share works and is audited; consultants cannot open the invoice at all'],
          ['Keyboard and screen reader', 'any', 'pos', 'No mouse', ['Tab to Share; Enter; Tab through the dialog'], 'Dialog announced as "Share invoice …"; the message is readable; Close returns focus'],
        ],
      },
    ],
  },
  {
    epic: '6',
    title: 'Dashboard and operations',
    stories: [
      {
        id: 'TD-601',
        title: 'Role-aware dashboard',
        cases: [
          ['Consultant sees own work only', 'consultant', 'pos', 'Training data', ['Open Dashboard'], 'Cases that need attention only; no Team workload or Billing'],
          ['Figures link to matching rows', 'manager', 'pos', '—', ['Click the Overdue number'], 'The list shows exactly that many cases'],
          ['Billing figures', 'billing', 'pos', 'Paid and unpaid invoices', ['Open Dashboard'], 'Unpaid, Overdue, and Collected this month match Reports'],
        ],
      },
      {
        id: 'TD-602',
        title: 'Case and workload reports',
        cases: [
          ['Filter and export', 'manager', 'pos', '—', ['Reports → Cases → tax year 2026 → Export CSV'], 'CSV matches the screen; export appears in audit'],
          ['Consultant has no reports', 'consultant', 'neg', '—', ['Type /reports'], 'Refused'],
        ],
      },
      {
        id: 'TD-603',
        title: 'Billing reports',
        cases: [
          ['Totals match invoices', 'billing', 'pos', 'This month\'s invoices', ['Reports → Billing → this month'], 'Invoiced, received, reversed, net, outstanding, and overdue agree with invoice pages'],
          ['Zero-result range', 'billing', 'pos', '—', ['Pick a range with no activity'], 'Clear empty state, zero totals'],
        ],
      },
      {
        id: 'TD-604',
        title: 'Audit explorer',
        cases: [
          ['Wildcard action search', 'admin', 'pos', 'Billing activity exists', ['Audit history → Action billing.* → Search'], 'Only billing events'],
          ['Find by request ID', 'admin', 'pos', 'A request ID from an error message', ['Search Request ID'], 'The matching event(s)'],
          ['Non-admins denied', 'manager', 'neg', '—', ['Type /audit'], 'Refused'],
          ['Identifiers masked', 'admin', 'pos', 'Client events', ['Open a client.created event'], 'No full CNIC/NTN anywhere'],
        ],
      },
      {
        id: 'TD-605',
        title: 'Firm settings and accessibility',
        cases: [
          ['Change the invoice prefix', 'admin', 'pos', '—', ['Prefix INV → TAX → Save settings', 'Finalize a new invoice'], 'New invoice uses TAX-; older ones keep INV-; audited with old and new values'],
          ['Invalid prefix refused', 'admin', 'neg', '—', ['Prefix "inv1"'], 'Refused: 2–6 capital letters'],
          ['Non-admin view only', 'manager', 'neg', '—', ['Open Firm settings'], '"Your role can view but not change firm settings."'],
          ['Keyboard-only use', 'any', 'pos', 'No mouse', ['Tab through Dashboard and Reports; use filters and links'], 'Visible focus everywhere; everything reachable'],
        ],
      },
    ],
  },
  {
    epic: '7',
    title: 'Migration, security, and recovery',
    stories: [
      {
        id: 'TD-701',
        title: 'Versioned CSV templates',
        cases: [
          ['Download templates', 'admin', 'pos', '—', ['Data import → Templates'], 'clients, cases, opening balances; synthetic examples only'],
        ],
      },
      {
        id: 'TD-702',
        title: 'Import batch and dry run',
        cases: [
          ['Dry run writes nothing', 'admin', 'pos', 'Sample clients file', ['Run dry run', 'Check the Clients count'], 'Plan shows creates; client count unchanged'],
          ['Errors block commit', 'admin', 'neg', 'File made with --with-exceptions', ['Run dry run'], 'Errors listed by row and column; Commit unavailable'],
          ['Wrong header rejects the file', 'admin', 'neg', 'Rename one column', ['Run dry run'], 'IMPORT_FILE_INVALID; nothing stored'],
        ],
      },
      {
        id: 'TD-703',
        title: 'Retry-safe import commit',
        cases: [
          ['Commit and reconcile', 'admin', 'pos', 'Clean dry run', ['Choose the same file → Commit import'], 'Committed; Reconciled; counts match source-totals.json'],
          ['Interrupted commit resumes', 'admin', 'neg', 'Large file', ['Commit; drop the network mid-way', 'Choose the same file → Resume commit'], 'Finishes; no row written twice'],
          ['Different file refused at commit', 'admin', 'neg', 'Clean dry run', ['Choose another file → Commit'], 'IMPORT_SOURCE_MISMATCH'],
        ],
      },
      {
        id: 'TD-704',
        title: 'Import review and correction',
        cases: [
          ['Duplicate decision needs a reason', 'admin', 'neg', 'Possible duplicate row', ['Decide → Create a new client anyway → reason "ok"'], 'Refused: at least 10 characters'],
          ['Exports never contain cell values', 'admin', 'pos', 'Batch with exceptions', ['Download Exceptions CSV'], 'Row numbers, refs, and fixed messages only; import.exceptions_exported in audit'],
        ],
      },
      {
        id: 'TD-705',
        title: 'Import security',
        cases: [
          ['Non-admins cannot import', 'manager', 'neg', '—', ['Type /imports'], 'Refused (403)'],
          ['Oversized file refused', 'admin', 'neg', 'CSV over 2 MiB or 5,000 rows', ['Run dry run'], 'Refused; nothing stored'],
        ],
      },
      {
        id: 'TD-706',
        title: 'Migration rehearsal',
        cases: [
          ['Rehearsal reconciles and is signed', 'admin', 'pos', 'Staging; 800-client sample', ['Follow docs/guides/migration-rehearsal.md'], 'All 10 checks match; Product Owner and engineering lead sign'],
        ],
      },
      {
        id: 'TD-707',
        title: 'Backup automation and monitoring',
        cases: [
          ['Daily export succeeds', 'operator', 'pos', 'Install with its backup bucket configured', ['Run taxdesk backup on the server'], 'Encrypted dump and manifest in the install\'s bucket; taxdesk doctor shows the new last backup'],
          ['Failure raises an alert', 'operator', 'neg', 'Test install with a wrong bucket', ['Run taxdesk backup'], 'The backup fails, the install\'s alert channel is notified, and taxdesk doctor exits non-zero'],
        ],
      },
      {
        id: 'TD-708',
        title: 'Restore rehearsal',
        cases: [
          ['Restore within four hours', 'operator', 'pos', 'Isolated target database', ['Follow the restore procedure', 'ops:restore-verify'], 'Evidence ok, elapsed under 4 hours, functional checks pass'],
        ],
      },
      {
        id: 'TD-709',
        title: 'Security review',
        cases: [
          ['No open critical or high findings', 'operator', 'pos', '—', ['Review docs/product/security-review-2026-11.md', 'Run gitleaks and dependency audit'], 'Zero open critical/high; signed'],
        ],
      },
      {
        id: 'TD-710',
        title: 'Production readiness review',
        cases: [
          ['Go/no-go recorded', 'admin', 'pos', 'All above done', ['Complete docs/product/production-readiness-review.md'], 'Decision, release SHA, rollback owner, and trigger recorded'],
        ],
      },
    ],
  },
  {
    epic: '9',
    title: 'Basic bookkeeping',
    stories: [
      {
        id: 'TD-901',
        title: 'Bookkeeping contracts, permissions, and schema',
        cases: [
          ['Books menu follows the role', 'any', 'pos', '—', ['Sign in as Administrator, Manager, Billing, Consultant, Read-only in turn'], 'Books is in the menu for the first three only; Consultant and Read-only are refused at /books'],
          ['Posted entry cannot be changed in the database', 'operator', 'neg', 'Test database, posted entry', ['Try to UPDATE or DELETE the posted row with SQL'], 'The trigger refuses both'],
        ],
      },
      {
        id: 'TD-902',
        title: 'Category list',
        cases: [
          ['Starter categories exist', 'billing', 'pos', 'Fresh database', ['Books → Categories'], 'Expense and other-income starter categories are listed'],
          ['Create and rename a category', 'billing', 'pos', '—', ['New category → Courier', 'Rename it'], 'Listed and renamed; audit shows both'],
          ['Duplicate name refused', 'billing', 'neg', 'Category Rent exists', ['New category → Rent (same kind, any case)'], 'Refused beside the Name field'],
          ['Archive keeps old entries', 'billing', 'pos', 'Posted entry in category Rent', ['Archive Rent', 'Open the entry'], 'Entry still shows Rent; Rent cannot be chosen on a new entry; Restore works'],
          ['Manager cannot manage categories', 'manager', 'neg', '—', ['Open Categories'], 'No New category, Rename, or Archive; API returns 403'],
        ],
      },
      {
        id: 'TD-903',
        title: 'Expense drafts and posting',
        cases: [
          ['Draft then post an expense', 'billing', 'pos', '—', ['Expenses → New expense → fill → Save draft', 'Post → Post entry'], 'Status Posted; appears in the profit and loss'],
          ['Posted entry cannot be edited or deleted', 'billing', 'neg', 'Posted entry', ['Look for Edit and Delete draft'], 'Neither is offered; direct API calls are refused'],
          ['Zero amount refused', 'billing', 'neg', '—', ['Save a draft with amount 0'], 'Refused with a message'],
          ['Double post records once', 'billing', 'neg', 'Draft', ['Double-click Post entry (or retry after a timeout)'], 'One posting; the report counts it once'],
          ['Changed draft is not overwritten', 'billing', 'neg', 'Same draft open in two windows', ['Edit and save in one window', 'Post in the other'], 'Second window is told to refresh and review'],
          ['Vendor suggestions', 'billing', 'pos', 'Earlier entries from a vendor', ['New expense → type the first letters of the vendor'], 'Previous vendor names are suggested'],
          ['Reimbursable cost linked to a client', 'billing', 'pos', '—', ['New expense, tick Reimbursable, choose client and case', 'Post'], 'Appears in Unbilled reimbursable costs'],
        ],
      },
      {
        id: 'TD-904',
        title: 'Receipt attachments',
        cases: [
          ['Attach and download a receipt', 'billing', 'pos', 'Entry; storage connected', ['Attach a receipt (PDF)', 'Download it'], 'File matches; download is audited'],
          ['Receipt on a posted entry', 'billing', 'pos', 'Posted expense', ['Attach a receipt'], 'Allowed; the entry itself is unchanged'],
          ['Wrong file type refused', 'billing', 'neg', '—', ['Attach a renamed .exe as .pdf'], 'Refused: type is checked from the contents'],
          ['Storage disconnected', 'billing', 'neg', 'Storage disconnected', ['Attach a receipt'], 'Clear message to reconnect storage; entry unchanged'],
        ],
      },
      {
        id: 'TD-905',
        title: 'Other income',
        cases: [
          ['Record other income', 'billing', 'pos', '—', ['Other income → New other income → Save draft → Post'], 'Counted under other income in the profit and loss'],
          ['No double counting of invoices', 'billing', 'pos', 'Invoice payment received', ['Compare Other income with Reports'], 'The payment is in the report once, and not in the Other income list; the form says so'],
        ],
      },
      {
        id: 'TD-906',
        title: 'Reverse a posted entry',
        cases: [
          ['Manager reverses with a reason', 'manager', 'pos', 'Posted expense', ['Open entry → Reverse → reason → Reverse entry'], 'Linked reversal dated today; original stays; net effect zero'],
          ['Billing cannot reverse', 'billing', 'neg', 'Posted entry', ['Look for Reverse'], 'Not available; API returns 403'],
          ['Reverse once only', 'manager', 'neg', 'Already reversed entry', ['Try to reverse the entry, then the reversal'], 'Both refused'],
        ],
      },
      {
        id: 'TD-907',
        title: 'Fiscal year and period lock',
        cases: [
          ['Locked period refuses posting', 'admin', 'neg', 'Locked through 31 May', ['Post a draft dated 20 May'], 'Refused naming the lock date; the draft is kept'],
          ['Only administrators set the lock', 'manager', 'neg', '—', ['Books → Reports'], 'No lock controls; API returns 403'],
          ['Fiscal year start moves quick ranges', 'admin', 'pos', '—', ['Set the fiscal year to start in January', 'Reports → This fiscal year'], 'The range starts on 1 January'],
        ],
      },
      {
        id: 'TD-908',
        title: 'Reports',
        cases: [
          ['Profit and loss reconciles', 'manager', 'pos', 'Invoice payments, other income, expenses in one month', ['Reports → This month'], 'Income less expenses equals Net result; invoice payments match the billing report'],
          ['Reversal counts when posted', 'manager', 'pos', 'Expense reversed in a later month', ['Compare the two months'], 'Original in its month; the reversal in the later month'],
          ['Drafts excluded', 'manager', 'pos', 'A draft expense', ['Reports'], 'The draft is in no total'],
        ],
      },
      {
        id: 'TD-909',
        title: 'CSV export',
        cases: [
          ['CSV matches the screen', 'manager', 'pos', 'Report shown', ['Export profit and loss CSV'], 'Same figures and period as the screen; export audited'],
          ['Spreadsheet formulas are neutralised', 'billing', 'neg', 'Vendor named =1+1', ['Export the unbilled CSV'], 'The cell is text, not a formula'],
        ],
      },
      {
        id: 'TD-910',
        title: 'Books area and help',
        cases: [
          ['Keyboard and screen reader use', 'any', 'pos', '—', ['Do the draft, post, and reverse flow with the keyboard only'], 'Every control reachable; errors announced'],
          ['Failure shows a reference', 'billing', 'neg', 'API unavailable', ['Open Expenses'], 'Plain message with a reference ID and a way to retry'],
          ['Help link opens the Books guide', 'billing', 'pos', '—', ['Books → Help'], 'The Books guide page opens'],
        ],
      },
    ],
  },
  {
    epic: '10',
    title: 'Recurring sales tax returns',
    stories: [
      {
        id: 'TD-1001',
        title: 'Contracts and schema',
        cases: [
          ['Monthly services are seeded', 'manager', 'pos', 'Fresh database', ['Services → Sales Tax category'], 'STR Original, STR Revised, and PSTR show "Monthly, due day 18"'],
          ['Period rules hold in the database', 'operator', 'neg', 'Test database, a monthly case', ['Try to UPDATE its tax_period with SQL'], 'The trigger refuses it'],
        ],
      },
      {
        id: 'TD-1002',
        title: 'Service filing frequency and due day',
        cases: [
          ['Make a service monthly', 'manager', 'pos', 'A new service with no cases', ['Edit → Filing frequency: Monthly → Monthly due day 20 → Save service'], 'The list shows "Monthly, due day 20"'],
          ['Due day out of range', 'manager', 'neg', '—', ['Set Monthly due day to 31'], 'Refused beside the field (1 to 28)'],
          ['Frequency locked once used', 'manager', 'neg', 'A monthly service with a case', ['Change Filing frequency to Annual → Save service'], 'Refused with a message that the service has cases'],
          ['New due day only for new cases', 'manager', 'pos', 'A monthly case due on the 18th', ['Change the due day to 15', 'Open the existing case'], 'Existing case still due on the 18th'],
        ],
      },
      {
        id: 'TD-1003',
        title: 'Periods on manual case opening and the cases page',
        cases: [
          ['Open a monthly case', 'consultant', 'pos', 'Client; STR Original service', ['New case → choose STR Original', 'Check Tax period (month) and Due date'], 'Month starts at last month, the tax year is shown (Nov 2026 is 2027), and the due date is the 18th of the next month'],
          ['Duplicate month refused', 'consultant', 'neg', 'An STR Original case for Nov 2026', ['Open another STR Original case for Nov 2026'], 'Refused, naming the existing case and "Nov 2026"'],
          ['Revised return warns', 'consultant', 'pos', 'An STR Revised case for Nov 2026', ['Open another for Nov 2026'], 'Possible duplicate case: a reason lets you continue'],
          ['Filter by month', 'manager', 'pos', 'Cases for Oct and Nov 2026', ['Cases → Tax period (month) → Nov 2026'], 'Only the November monthly cases are listed, and the queue counts follow'],
          ['Annual services unchanged', 'consultant', 'pos', '—', ['New case → an Income Tax service'], 'Tax year box, as before'],
        ],
      },
      {
        id: 'TD-1004',
        title: 'Client sales tax registration',
        cases: [
          ['Register a client for GST', 'manager', 'pos', 'A client', ['Edit → tick Registered for GST → Save'], 'GST badge on the client page and list; activity shows the change'],
          ['Filter registered clients', 'manager', 'pos', 'GST and PST clients', ['Clients → Sales tax → Registered for PST'], 'Only PST-registered clients'],
          ['Unticking stops future cases', 'manager', 'pos', 'A GST client with an automatic case', ['Untick Registered for GST', 'Wait for (or run) the next month'], 'Existing case unchanged; no new case for the client'],
          ['Read-only cannot change it', 'read_only', 'neg', '—', ['Open a client'], 'No Edit button; the API refuses with 403'],
        ],
      },
      {
        id: 'TD-1005',
        title: 'Registration-to-service mapping',
        cases: [
          ['Seeded mapping', 'admin', 'pos', 'Fresh database', ['Firm settings → Monthly sales tax returns'], 'GST opens STR Original, PST opens PSTR, with no warning'],
          ['Only monthly services offered', 'admin', 'neg', '—', ['Open the GST service list'], 'Annual services are not listed'],
          ['Archived service warns', 'admin', 'neg', 'Archive the PSTR service', ['Open Firm settings'], 'A warning says no PST cases will be opened until another service is chosen'],
          ['Manager can only view', 'manager', 'neg', '—', ['Open Firm settings'], 'Mapping shown, controls disabled, no Save services or Run now'],
        ],
      },
      {
        id: 'TD-1006',
        title: 'Monthly case job',
        cases: [
          ['Cases open on the 1st', 'admin', 'pos', 'GST and PST clients registered last month; staging', ['After 00:05 on the 1st, open Cases → Tax period = last month'], 'One STR Original case per GST client and one PSTR case per PST client, marked Automatic, assigned to the client manager, due on the 18th'],
          ['First case is for the month ticked', 'manager', 'pos', 'Client ticked on 15 Nov', ['Check cases on 1 Dec and 1 Jan'], 'Nov case opened on 1 Dec; Dec case on 1 Jan; no October case'],
          ['Existing case is not duplicated', 'admin', 'neg', 'A hand-opened STR Original case for last month', ['Run now'], 'No second case; the run counts it as skipped'],
          ['Closed client skipped', 'admin', 'pos', 'A closed GST client', ['Run now'], 'Listed as "Client is closed" in Recent runs; no case'],
          ['No client data in logs', 'operator', 'neg', 'Vendor staging logs after a run', ['Search the app logs for the run (docker compose logs app)'], 'Only IDs and counts; no names, CNICs, or NTNs'],
        ],
      },
      {
        id: 'TD-1007',
        title: 'Job runs, run now, and health',
        cases: [
          ['Run now', 'admin', 'pos', '—', ['Firm settings → Run now'], 'A result message with opened/skipped/failed counts; the run is listed as "Run now by" you'],
          ['Run now twice is safe', 'admin', 'neg', '—', ['Press Run now twice quickly'], 'No duplicate cases'],
          ['Stale warning', 'admin', 'neg', 'No successful run for 48 hours', ['Open Firm settings'], 'A warning asks you to check the runs and use Run now'],
          ['Only administrators run it', 'manager', 'neg', '—', ['Open Firm settings'], 'No Run now button; the API refuses with 403'],
        ],
      },
      {
        id: 'TD-1008',
        title: 'Import formats',
        cases: [
          ['Import registration flags', 'admin', 'pos', 'clients.v2 file with registered_for_gst = yes', ['Dry run → Commit'], 'The client shows the GST badge'],
          ['Monthly case needs a month', 'admin', 'neg', 'cases.v2 row for STR Original without tax_period', ['Dry run'], 'Row error PERIOD_REQUIRED'],
          ['Wrong tax year for the month', 'admin', 'neg', 'cases.v2 row 2026 with tax_period 2026-11', ['Dry run'], 'Row error PERIOD_YEAR_MISMATCH'],
          ['Bad flag value', 'admin', 'neg', 'clients.v2 row with registered_for_pst = maybe', ['Dry run'], 'Row error on registered_for_pst'],
        ],
      },
      {
        id: 'TD-1009',
        title: 'Period on invoice lines',
        cases: [
          ['Invoice a monthly case', 'billing', 'pos', 'An STR Original case for Nov 2026', ['Create invoice from the case'], 'The first line reads "Sales Tax - STR Original — Nov 2026"'],
          ['Annual wording unchanged', 'billing', 'pos', 'An income tax case', ['Create invoice from the case'], 'The line still says "(tax year …)"'],
        ],
      },
      {
        id: 'TD-1010',
        title: 'Help, training, and UAT',
        cases: [
          ['Help matches the screens', 'any', 'pos', '—', ['Open Help from Clients, Cases, Services, and Firm settings'], 'Each guide describes the sales tax registration, month, and monthly job controls you see'],
        ],
      },
    ],
  },
];
