---
title: Fleet inventory template
status: accepted
version: 1.0
owners: [operations]
last_reviewed: 2026-12-05
related:
  - ./new-firm-onboarding.md
  - ../adr/0018-self-hosted-distributable-deployment.md
---

# Fleet inventory template

Installs never phone home (ADR 0018 decision 13), so the vendor keeps this inventory
by hand. Keep the filled-in copy in the operations workspace, **not in this
repository**: it names firms. Update a row at onboarding, after every upgrade or
restore rehearsal, and when a credential is rotated. Never put a secret in it. Record
only where the secret is kept.

## Columns

| Column | Example | Notes |
| --- | --- | --- |
| Firm | Example Tax Associates | Legal or trading name |
| Install hostname | `taxdesk.example-firm.example` | |
| Environment | production | `production` or `staging` (vendor staging) |
| Hosting | vendor-hosted | vendor-hosted or self-hosted |
| Server provider and region | Hetzner, fsn1 | |
| Server id / IP | `srv-1234`, 203.0.113.10 | |
| Edge mode | direct | `direct` or `cloudflare` |
| Version | 1.4.0 | From `sudo taxdesk version` after each upgrade |
| Last upgrade | 2026-12-05 | Date and operator |
| Backup bucket | R2 `taxdesk-example-backups` | Provider and bucket |
| Bucket retention | Bucket lock 35 days | Object lock or rule, and its period |
| Alert channel | email ops@vendor.example | Email recipients or "webhook" |
| Uptime monitor | UptimeRobot "example-firm" | External `/health` check |
| Daily server snapshots | on | Provider snapshot setting |
| Pull token | `pull-example-firm` | Token name only; never the token |
| Key-store entry | Vault item "TaxDesk example-firm env" | Where the env file copy lives |
| Turnstile widget | `example-firm` | Widget name |
| Entra redirect URI added | yes | |
| Last restore rehearsal | 2026-12-20, passed | Date and `restore-verify` result |
| First administrator | `fadmin` | Username only |
| Notes | | |

## Blank table

| Firm | Hostname | Env | Hosting | Provider/region | Server | Edge | Version | Last upgrade | Bucket | Retention | Alerts | Uptime monitor | Snapshots | Pull token | Key-store entry | Turnstile | Entra URI | Last rehearsal | First admin | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| | | | | | | | | | | | | | | | | | | | | |
