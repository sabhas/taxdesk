---
title: New-firm onboarding runbook
status: accepted
version: 1.0
owners: [operations, engineering]
last_reviewed: 2026-12-05
related:
  - ../adr/0018-self-hosted-distributable-deployment.md
  - ../adr/0019-per-install-backups.md
  - ./install-and-upgrade.md
  - ./backup-and-restore.md
  - ./fleet-inventory-template.md
---

# New-firm onboarding runbook

Each firm gets its own server, domain, backup bucket, Turnstile widget and image pull
token ([ADR 0018](../adr/0018-self-hosted-distributable-deployment.md),
[ADR 0019](../adr/0019-per-install-backups.md)). Prepare everything below, then follow
the [install and upgrade guide](install-and-upgrade.md). Record each item in the fleet
inventory ([template](fleet-inventory-template.md)). Put every secret only in the
operator's offline key store, never in a ticket, chat or email.

## Checklist

| # | Item | Done |
| --- | --- | --- |
| 1 | Server: Ubuntu 24.04 LTS, 2 vCPU, 4 GB RAM, 40 GB+ disk, daily provider snapshots on | ☐ |
| 2 | Domain: DNS record for the firm's hostname | ☐ |
| 3 | Edge mode chosen: `direct` or `cloudflare` | ☐ |
| 4 | Backup bucket with object lock or a 35-day retention rule, upload-only credential, separate read credential | ☐ |
| 5 | Turnstile widget for the hostname: site key and secret key | ☐ |
| 6 | Image pull token for this install (read-only, revocable) | ☐ |
| 7 | Entra redirect URI added: `https://<hostname>/settings/storage/callback` | ☐ |
| 8 | Alert channel: SMTP account or webhook URL | ☐ |
| 9 | First administrator: firm name, username, display name, how the first password is handed over | ☐ |
| 10 | Fleet inventory row and external `/health` uptime check | ☐ |

## 1. Server

- Ubuntu 24.04 LTS on a provider the firm accepts. One server per firm.
- Turn on the provider's **daily snapshots**. They are the second backup layer
  (ADR 0019 decision 5).
- Have the operator's SSH public key ready for `provision.sh` or `infra/cloud-init.yaml`.

## 2. Domain

Create an `A` (and `AAAA` if the server has IPv6) record for the firm's hostname, e.g.
`taxdesk.firm.example`, pointing at the server. In `direct` mode Caddy obtains the Let's
Encrypt certificate itself. Port 80 must be reachable for the HTTP challenge.

## 3. Edge mode

| | `direct` (default) | `cloudflare` |
| --- | --- | --- |
| DNS | Points at the server | Proxied (orange cloud) in the firm's or vendor's Cloudflare zone |
| TLS | Let's Encrypt on the server | Cloudflare SSL/TLS mode **Full (strict)**; the server still holds a Let's Encrypt certificate |
| Firewall | 80/443 open to everyone | 80/443 only from Cloudflare's published ranges (provision.sh applies this) |
| Client address | TCP peer | `CF-Connecting-IP`, trusted only from Cloudflare's ranges |

Choose `cloudflare` only when the zone is on Cloudflare and Full (strict) is set.
Re-run `provision.sh` with the other `--edge-mode` and change `EDGE_MODE` in the env file
to switch.

## 4. Backup bucket (S3-compatible)

Any S3-compatible service works: Cloudflare R2, Backblaze B2, Amazon S3, Wasabi. Create
**one bucket per firm**, for example `taxdesk-<firm>-backups`, in a region the firm
accepts.

1. **Retention of at least 35 days that the install cannot shorten.** Prefer object lock:
   - Amazon S3 / Wasabi / B2: create the bucket with Object Lock enabled (this turns on
     versioning) and set a default retention of **35 days, Compliance mode**.
   - Cloudflare R2: add a **bucket lock rule** (Settings → Bucket lock rules) retaining
     all objects for 35 days.

   If object lock is not available, set a lifecycle rule that deletes objects older than
   35 days, keep versioning on, and make sure the install's credential cannot change
   the lifecycle rule.
2. **Upload-only credential for the install** (`BACKUP_S3_ACCESS_KEY_ID`/`SECRET`). It
   needs only `PutObject` on the bucket's objects: no `DeleteObject`, no
   `DeleteObjectVersion`, no `PutBucket*`, no `PutObjectRetention`. Amazon S3 policy:

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       { "Effect": "Allow", "Action": ["s3:PutObject"], "Resource": ["arn:aws:s3:::<bucket>/*"] }
     ]
   }
   ```

   R2: an API token with **Object Read & Write** scoped to the one bucket. R2 tokens
   cannot be upload-only, so the bucket lock rule is what stops deletion. B2: an
   application key restricted to the bucket with `writeFiles` only.
3. **Read credential for restores** (`GetObject`, `ListBucket`), kept in the offline key
   store, never on the server. `taxdesk restore --object` and `taxdesk backups` ask for it.

**Why an upload-only credential cannot destroy or replace a backup.** Every backup is
written under a new folder `<prefix>/<environment>/<UTC time>-<random>/`, with
`If-None-Match: *`, so the install never writes the same key twice and nothing is
named "latest". On a versioned, object-locked bucket, a forced overwrite by an attacker
only adds a new version: the locked original stays readable until its retention ends.
`taxdesk install` ends with `taxdesk check-target`, which uploads a probe object and
checks that deleting it is refused. Run it again whenever the credential changes.

## 5. Turnstile widget

In the Cloudflare dashboard (Turnstile → Add widget) create a widget for the firm's
hostname, mode **Managed**. Record the site key and secret key. Each firm has its own
widget (ADR 0018 decision 12).

## 6. Image pull token

Images are private. Create a read-only, revocable token for this install only, as
described in [release.md](release.md) (pull tokens), and record which install holds it.
Revoke it when the firm leaves.

## 7. Entra redirect URI

Vendor-hosted firms use the vendor's multi-tenant Microsoft Entra app. In Entra ID →
App registrations → the TaxDesk app → Authentication, add the web redirect URI
`https://<hostname>/settings/storage/callback`. A self-hosting firm may register its own
app and give its client id and secret during install.

## 8. Alert channel

- **Email:** an SMTP submission account (port 587 with STARTTLS, or 465 with TLS) and
  the recipients (the vendor's on-call address and, if agreed, the firm's contact).
- **Webhook:** an https URL that accepts a JSON POST (for example a chat incoming
  webhook). Treat the URL as a secret.

After install run `sudo taxdesk alert-test` and confirm the message arrived.

## 9. First administrator

Agree with the firm who the first administrator is. The operator types their first
password during `taxdesk install`, without echo, and hands it over separately from the
printed invitation. On first sign-in the administrator sets up MFA and stores the
recovery codes. They then invite staff from **Users**: invitation links are shown in the
app, never emailed.

## 10. After install

- `sudo taxdesk doctor` shows no `FAIL`. Check in particular `APP_SECRETS` and
  `APP_DATABASE_ROLE` (TD-015): the app holds no backup, SMTP, webhook or registry
  secret and signs in as `taxdesk_app`, not as the owner. Do not let the firm store real
  data until both read `OK`.
- Copy `/opt/taxdesk/taxdesk.env` to the offline key store. It holds every key and all
  three database passwords (`POSTGRES_PASSWORD`, `APP_DATABASE_PASSWORD`,
  `BACKUP_DATABASE_PASSWORD`). Copy it again after any upgrade that says it added a
  setting.
- Add the fleet inventory row and the external uptime check for `https://<hostname>/health`.
- Record the backup bucket, the key-store entry for the env file, and the date of the
  first restore rehearsal (within the first month, then quarterly;
  [backup-and-restore.md](backup-and-restore.md)).
