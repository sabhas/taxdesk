---
title: Local staging on a UTM virtual machine
status: draft
version: 0.1
owners: [engineering, operations]
last_reviewed: 2026-12-05
related:
  - ./install-and-upgrade.md
  - ./new-firm-onboarding.md
  - ./release.md
  - ./backup-and-restore.md
  - ../training/operators/staging.html
---

# Local staging on a UTM virtual machine

Until the vendor has a staging server, vendor staging runs as an Ubuntu 24.04 virtual
machine in [UTM](https://mac.getutm.app/) on an Apple Silicon Mac, at
`staging.taxmate.pk`. It is an ordinary install: the same signed release, bundle,
`provision.sh` and `taxdesk` commands as a firm's server
([install-and-upgrade.md](install-and-upgrade.md)). Only the machine is different.

Record evidence from this machine as **local staging (UTM)**, never as vendor staging on
a server. Whether a local rehearsal satisfies a story's staging criterion is the Product
Owner's decision ([what it cannot prove](#what-local-staging-cannot-prove)).

Synthetic data only, as on any staging. Never a real client's name, CNIC, NTN or
document.

## Before you start

| Item | Notes |
| --- | --- |
| Mac | Apple Silicon, 8 GB+ free RAM, 50 GB free disk, UTM installed. |
| Release | `v0.1.0-rc.1` or later. Releases are built for `linux/arm64`, so the image runs natively in the VM. |
| Domain | `taxmate.pk` in Cloudflare. You add one DNS record. |
| Router | Admin access, to reserve the VM's address and forward ports 80 and 443. |
| Image pull token | A read-only token for `ghcr.io/sabhas/taxdesk`, as in [release.md](release.md) (pull tokens). |
| Backup bucket | A real S3-compatible bucket and credential, set up as in [new-firm-onboarding.md](new-firm-onboarding.md#4-backup-bucket-s3-compatible). Cloudflare R2 with a bucket lock rule is simplest because the domain is already in Cloudflare. |
| Turnstile | A widget for `staging.taxmate.pk` (Cloudflare dashboard → Turnstile). |
| Alerts | An SMTP account or an https webhook you own (for example a private Slack or Discord channel). |
| OneDrive (optional at first) | A Microsoft app registration with the redirect URI `https://staging.taxmate.pk/settings/storage/callback` ([OneDrive guide](../training/operators/onedrive.html)). |

## 1. Check the home connection can be reached

Let's Encrypt must reach the VM on port 80 to issue the certificate, in both edge
modes. Do this check first: if it fails, the rest of this runbook cannot work as
written.

1. Open the router's admin page and note its **WAN (internet) address**.
2. Open <https://whatismyip.com> on the same network and note the address it shows.

| Result | Meaning |
| --- | --- |
| The two match | The router has its own public address. Continue. |
| They differ, or the WAN address starts with `10.`, `100.64`–`100.127`, `172.16`–`172.31` or `192.168.` | The ISP shares one address between customers (CGNAT). Port forwarding cannot work. Stop and decide how the VM gets a certificate instead (a Cloudflare Tunnel edge mode or a DNS-01 certificate). Both need a code change and an ADR. |

Some ISPs also block inbound port 80 even with a public address. Step 6 shows whether
yours does.

A home address can change when the router restarts. If the site stops answering, compare
the address again and update the DNS record.

## 2. Create the virtual machine

1. Download the **Ubuntu Server 24.04 LTS ARM64** ISO
   (`ubuntu-24.04.x-live-server-arm64.iso`) from <https://ubuntu.com/download/server/arm>.
2. In UTM: **Create a New Virtual Machine → Virtualize → Linux**. Leave **Use Apple
   Virtualization** off (the QEMU backend). Choose the ISO as the boot image.
3. Hardware: **4096 MB** memory, **4** CPU cores. Storage: **40 GB**. No shared
   directory. Name it `taxdesk-staging`.
4. Before the first boot, open the VM's settings → **Network** → Network Mode **Bridged
   (Advanced)**, interface `en0` (your Wi-Fi or Ethernet). The VM then gets its own
   address on your home network, so your phone can reach it too.
5. Boot and install Ubuntu Server:
   - choose **Ubuntu Server** (not minimized);
   - your name: `admin`. Do **not** use `taxdesk`; `provision.sh` creates that user;
   - tick **Install OpenSSH server**; skip the featured snaps (Docker comes later from
     Docker's own repository).
6. When the installer finishes, shut down, clear the CD/DVD drive in the VM's settings,
   and start it again.
7. In the VM console, note its address: `ip -4 addr show` (for example `192.168.1.50`).
8. In the router, **reserve that address** for the VM (DHCP reservation by its MAC
   address), so the port forward keeps pointing at it.

**Checkpoints.** UTM has no snapshot button. Shut the VM down and use **Clone** (right-
click the VM) to keep a copy before each risky step: after this section, after the
install, and before each upgrade or rollback drill. To go back, delete the VM and start
the clone. Clones take the full disk size, so delete old ones.

**Keep the Mac awake.** The VM stops when the Mac sleeps, so the daily backup (02:00) and
the sales tax job (00:05) do not run then. While staging should run on schedule, keep the
Mac on power and run `caffeinate -s` in a terminal.

## 3. Point the hostname at your home

In the Cloudflare dashboard for `taxmate.pk` → **DNS → Records**, add:

| Type | Name | Content | Proxy status |
| --- | --- | --- | --- |
| `A` | `staging` | your public address from step 1 | **DNS only** (grey cloud) for `direct`, or **Proxied** (orange) for `cloudflare` |

Start with `direct` and **DNS only**: it has the fewest moving parts. Try the
`cloudflare` edge mode later, as a separate install or by reprovisioning.

In the router, forward **TCP 80 and TCP 443** to the VM's reserved address. Never forward
22: you reach SSH only from your own network.

**Reaching it from inside your home.** Many home routers do not route a request for their
own public address back inside ("NAT loopback"). If `https://staging.taxmate.pk` times out
from the Mac but works from a phone on mobile data, add this line to `/etc/hosts` on the
Mac (`sudo nano /etc/hosts`):

```text
192.168.1.50  staging.taxmate.pk
```

Use the VM's address. The certificate is still the real one, so the browser shows no
warning. A phone on home Wi-Fi has no hosts file, so test the phone on mobile data.

## 4. Get the release bundle

On the Mac:

```bash
mkdir -p ~/taxdesk-staging && cd ~/taxdesk-staging
gh release download v0.1.0-rc.1 -R sabhas/taxdesk
shasum -a 256 -c taxdesk-0.1.0-rc.1-bundle.tar.gz.sha256
ssh-keygen -t ed25519 -f ~/.ssh/taxdesk-staging -C "operator@taxmate-staging"
scp taxdesk-0.1.0-rc.1-bundle.tar.gz ~/.ssh/taxdesk-staging.pub admin@192.168.1.50:/tmp/
```

The `shasum` line must print `OK`.

## 5. Provision

```bash
ssh admin@192.168.1.50
sudo -i
mkdir -p /root/taxdesk-bundle && tar -xzf /tmp/taxdesk-0.1.0-rc.1-bundle.tar.gz -C /root/taxdesk-bundle
cd /root/taxdesk-bundle/taxdesk-0.1.0-rc.1
./infra/provision.sh --edge-mode direct --deploy-user taxdesk --ssh-key-file /tmp/taxdesk-staging.pub
```

The script must accept the OS without `--allow-other-os`, and each step prints `ok` or
`changed`. Then:

1. **Run it again.** The summary must read `0 changed`. Record both runs.
2. From the Mac, log in as the deploy user: `ssh -i ~/.ssh/taxdesk-staging taxdesk@192.168.1.50`.
   Use this login from now on.
3. Check SSH is locked down, from the Mac: `ssh admin@192.168.1.50` with a password and
   `ssh root@192.168.1.50` must both be refused.
4. On the VM: `sudo ufw status verbose` shows 22, 80 and 443 only, and
   `docker --version`, `docker compose version` and `cosign version` all work.

Clone the VM now (checkpoint).

## 6. Install

On the VM, as `taxdesk`:

```bash
sudo taxdesk install
```

Answer as in [install-and-upgrade.md § 2](install-and-upgrade.md#2-install), with these
staging values:

| Prompt | Value |
| --- | --- |
| Repository | `sabhas/taxdesk` |
| Image repository | `ghcr.io/sabhas/taxdesk` (the default) |
| Version | `0.1.0-rc.1` (the default, from the bundle) |
| Environment | `staging` |
| Registry user / token | your GitHub user name and the read-only pull token |
| Hostname | `staging.taxmate.pk` |
| Edge mode | `direct` |
| Let's Encrypt email | an address you read |
| Backup target | the bucket and credential from [Before you start](#before-you-start) |
| OneDrive | the app registration, or leave blank and connect later |
| Turnstile | the widget's site key and secret key |
| Alerts | your SMTP account or webhook |
| First administrator | a synthetic firm name and an administrator username |

**Copy `/opt/taxdesk/taxdesk.env` to an offline place you control** (an encrypted disk
image or a password manager) before going further. Without its keys, staging's backups
cannot be restored.

If it stops at the certificate, check that ports 80 and 443 reach the VM:
`sudo taxdesk logs` shows Caddy's ACME errors. A timeout on port 80 from Let's Encrypt
means the ISP blocks it or the forward is wrong (see step 1).

## 7. Check it

1. `sudo taxdesk doctor`: every line `OK`, including `CERTIFICATE` and the `APP_*`
   lines. Save the output.
2. `sudo taxdesk alert-test`: the alert arrives.
3. `sudo taxdesk check-target`: the credential can upload but cannot delete (on R2 the
   bucket lock rule is what refuses deletion).
4. Open `https://staging.taxmate.pk` and sign in as the first administrator with the
   invitation the install printed. Enrol MFA and keep the recovery codes in the
   password manager.
5. From the repository on the Mac:

   ```bash
   pnpm ci:staging-smoke --url https://staging.taxmate.pk --release 0.1.0-rc.1
   ```

   Every check must pass.

Clone the VM now (checkpoint).

## 8. What to run on it

Once `doctor` and the smoke check are green, local staging serves the open staging items
in [status.md](../product/status.md):

- **Each epic's staging demonstration:** follow the epic's PRD and the UAT scenarios in
  the training guide, with synthetic data
  ([Build a training environment](../training/testing/training-data.html)).
- **Real-browser accessibility passes**, in Safari and Chrome on the Mac and on a phone.
- **OneDrive:** connect a dedicated staging Microsoft account, as in the
  [OneDrive guide](../training/operators/onedrive.html).
- **Upgrade and rollback drill:** when a later release candidate exists, clone first, then
  follow [install-and-upgrade.md § 4–5](install-and-upgrade.md#4-upgrade): upgrade, run the
  smoke check, then `sudo taxdesk rollback` and check `doctor` again.
- **Restore rehearsal:** [backup-and-restore.md](backup-and-restore.md), timed against the
  four-hour recovery target.
- **TD-015:** check `doctor`'s `APP_SECRETS` and `APP_DATABASE_ROLE` lines read `OK`.

For each, record in the evidence file: the date, `local staging (UTM)`, the release
version from `/health`, the commands and their output, and any defect found.

## What local staging cannot prove

| Item | Why | Where it must happen |
| --- | --- | --- |
| A server provider's behaviour (snapshots, its firewall, its network) | The VM is not on a provider | The first real server |
| The firewall seen from the whole internet over time | A home router sits in front, and the VM is off when the Mac sleeps | The first real server |
| Uptime and scheduled jobs running every day | The Mac sleeps, restarts and travels | The first real server |
| `amd64` behaviour | The VM is `arm64`; the release also has an `amd64` image | An `amd64` server |

These stay on the list in [status.md](../product/status.md) until a real server runs
them.

## Removing local staging

Shut the VM down and delete it and its clones in UTM. Delete the `staging` DNS record and
the router's port forwards. Revoke the image pull token, the bucket credential and the
Turnstile widget if nothing else uses them. Keep the env file copy only as long as you
keep the bucket's backups.
