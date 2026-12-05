#!/usr/bin/env bash
# Provisions an Ubuntu 24.04 LTS server for one TaxDesk install (ADR 0018
# decision 7, TD-010). Run as root, from the unpacked release bundle:
#
#   sudo ./infra/provision.sh --edge-mode direct --deploy-user taxdesk \
#     --ssh-key-file /root/operator.pub
#
# It is idempotent: every step checks the current state first and changes only
# what differs, so running it again on a provisioned server changes nothing
# (the summary then reads "0 changed"). --check reports what would change
# without changing anything.
#
# Steps:
#   1. base packages (curl, gnupg, ufw, unattended-upgrades)
#   2. non-root deploy user with the operator's SSH key and sudo
#   3. SSH by key only (no passwords, no root login)
#   4. automatic security updates
#   5. Docker Engine and the Compose plugin from Docker's official apt repository
#   6. cosign, pinned by version and SHA-256, for release signature checks
#   7. firewall for the edge mode: SSH, plus 80/443 from anywhere (direct) or
#      only from Cloudflare's published ranges (cloudflare), also enforced for
#      Docker-published ports through the DOCKER-USER chain
#   8. the install bundle in /opt/taxdesk and /usr/local/bin/taxdesk
#
# Options:
#   --edge-mode direct|cloudflare   required
#   --deploy-user <name>            default taxdesk
#   --ssh-key "<public key>" | --ssh-key-file <path>
#                                   the operator key for the deploy user (required
#                                   the first time; root login is disabled only
#                                   once the deploy user has a key)
#   --check                         report only; change nothing
#   --allow-other-os                run on a release other than Ubuntu 24.04

set -euo pipefail
umask 022

COSIGN_VERSION="v3.1.6"
COSIGN_SHA256_AMD64="318a99ade4156a0c4113aa983b46c0a0830fa7896a096c63121ee47b610a94c6"
COSIGN_SHA256_ARM64="bbb2ebc765f483cf9fac42da8763dddc2b55b350ee12ea0c44a520a6d6d52334"
# Docker's apt signing key (https://docs.docker.com/engine/install/ubuntu/).
DOCKER_KEY_FINGERPRINT="9DC858229FC7DD38854AE2D88D81803C0EBFCD88"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUNDLE_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
TAXDESK_HOME="/opt/taxdesk"
CLOUDFLARE_IPS_FILE="$BUNDLE_DIR/deploy/caddy/cloudflare-ips.caddy"

EDGE_MODE=""
DEPLOY_USER="taxdesk"
SSH_KEY=""
CHECK=0
ALLOW_OTHER_OS=0
CHANGED=0
UNCHANGED=0

say() { printf '%-9s %s\n' "$1" "$2"; }
ok() {
  UNCHANGED=$((UNCHANGED + 1))
  say "ok" "$1"
}
die() {
  printf 'ERROR: %s\n' "$*" >&2
  exit 1
}

# changed "<description>" <command...>: runs the command unless --check.
changed() {
  local description="$1"
  shift
  CHANGED=$((CHANGED + 1))
  if [ "$CHECK" = "1" ]; then
    say "would" "$description"
    return 0
  fi
  say "changed" "$description"
  "$@"
}

has_systemd() { [ -d /run/systemd/system ]; }

# write_file <path> <mode> <content>: replaces the file only when it differs.
write_file() {
  local path="$1" mode="$2" content="$3"
  if [ -f "$path" ] && [ "$(cat "$path")" = "$content" ] &&
    [ "$(stat -c '%a' "$path")" = "$mode" ]; then
    ok "$path"
    return 1
  fi
  changed "$path" install_content "$path" "$mode" "$content"
  return 0
}

install_content() {
  local path="$1" mode="$2" content="$3" tmp
  mkdir -p "$(dirname "$path")"
  tmp="$(mktemp "$path.XXXXXX")"
  printf '%s\n' "$content" >"$tmp"
  chmod "$mode" "$tmp"
  mv "$tmp" "$path"
}

parse_args() {
  while [ $# -gt 0 ]; do
    case "$1" in
      --edge-mode)
        EDGE_MODE="${2:-}"
        shift
        ;;
      --deploy-user)
        DEPLOY_USER="${2:-}"
        shift
        ;;
      --ssh-key)
        SSH_KEY="${2:-}"
        shift
        ;;
      --ssh-key-file)
        [ -f "${2:-}" ] || die "no such key file: ${2:-}"
        SSH_KEY="$(head -n 1 "$2")"
        shift
        ;;
      --check) CHECK=1 ;;
      --allow-other-os) ALLOW_OTHER_OS=1 ;;
      -h | --help)
        sed -n '2,38p' "$0" | sed 's/^# \{0,1\}//'
        exit 0
        ;;
      *) die "unknown option $1" ;;
    esac
    shift
  done
  case "$EDGE_MODE" in
    direct | cloudflare) ;;
    *) die "--edge-mode must be direct or cloudflare." ;;
  esac
  [[ "$DEPLOY_USER" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || die "--deploy-user is not a valid user name."
  if [ -n "$SSH_KEY" ]; then
    [[ "$SSH_KEY" =~ ^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)|sk-ssh-ed25519@openssh.com)\ [A-Za-z0-9+/=]+(\ .*)?$ ]] ||
      die "the SSH key does not look like an OpenSSH public key."
  fi
}

check_os() {
  [ "$(id -u)" -eq 0 ] || die "run as root."
  # shellcheck disable=SC1091
  . /etc/os-release
  if [ "${ID:-}" != "ubuntu" ] || [ "${VERSION_ID:-}" != "24.04" ]; then
    [ "$ALLOW_OTHER_OS" = "1" ] || die "this script supports Ubuntu 24.04 LTS (found ${PRETTY_NAME:-unknown})."
  fi
  ok "Ubuntu ${VERSION_ID:-?} as root"
}

apt_install() {
  local missing=() package
  for package in "$@"; do
    grep -q 'install ok installed' <<<"$(dpkg-query -W -f='${Status}' "$package" 2>/dev/null || true)" ||
      missing+=("$package")
  done
  if [ "${#missing[@]}" -eq 0 ]; then
    ok "packages: $*"
    return 0
  fi
  changed "install ${missing[*]}" apt_get_install "${missing[@]}"
}

apt_get_install() {
  DEBIAN_FRONTEND=noninteractive apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends "$@" >/dev/null
}

step_packages() {
  apt_install ca-certificates curl gnupg ufw unattended-upgrades openssh-server sudo iptables
}

step_deploy_user() {
  local home keys
  if id -u "$DEPLOY_USER" >/dev/null 2>&1; then
    ok "user $DEPLOY_USER"
  else
    changed "create user $DEPLOY_USER" useradd --create-home --shell /bin/bash "$DEPLOY_USER"
  fi
  # The deploy user runs `sudo taxdesk …`. Key-only SSH means it has no password,
  # so sudo does not ask for one; every command is still logged by sudo.
  write_file "/etc/sudoers.d/90-taxdesk-deploy" 440 "$DEPLOY_USER ALL=(ALL) NOPASSWD: ALL" &&
    { [ "$CHECK" = "1" ] || visudo -cf /etc/sudoers.d/90-taxdesk-deploy >/dev/null || die "sudoers check failed."; } || true
  home="$(getent passwd "$DEPLOY_USER" | cut -d: -f6 || true)"
  [ -n "$home" ] || home="/home/$DEPLOY_USER"
  keys="$home/.ssh/authorized_keys"
  if [ -z "$SSH_KEY" ]; then
    if [ -s "$keys" ]; then ok "$keys (existing keys kept)"; else say "skip" "no --ssh-key given; $keys is empty"; fi
    return 0
  fi
  if [ -f "$keys" ] && grep -qxF "$SSH_KEY" "$keys"; then
    ok "$keys has the operator key"
  else
    changed "add the operator key to $keys" add_key "$home" "$keys"
  fi
}

add_key() {
  local home="$1" keys="$2"
  install -d -m 700 -o "$DEPLOY_USER" -g "$DEPLOY_USER" "$home/.ssh"
  printf '%s\n' "$SSH_KEY" >>"$keys"
  chown "$DEPLOY_USER:$DEPLOY_USER" "$keys"
  chmod 600 "$keys"
}

deploy_user_has_key() {
  local home
  home="$(getent passwd "$DEPLOY_USER" | cut -d: -f6 || true)"
  [ -n "$home" ] && [ -s "$home/.ssh/authorized_keys" ]
}

step_ssh() {
  local config="# Managed by TaxDesk infra/provision.sh: SSH by key only.
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitEmptyPasswords no
PubkeyAuthentication yes
PermitRootLogin no"
  if ! deploy_user_has_key && [ "$CHECK" != "1" ]; then
    say "skip" "SSH hardening: $DEPLOY_USER has no authorized key yet (would lock you out); pass --ssh-key"
    return 0
  fi
  if write_file /etc/ssh/sshd_config.d/10-taxdesk.conf 644 "$config"; then
    [ "$CHECK" = "1" ] && return 0
    # Ubuntu 24.04 starts sshd by socket activation, so /run/sshd may not
    # exist yet; sshd -t needs it.
    install -d -m 755 /run/sshd
    if ! sshd -t; then
      # Remove the rejected file so the next run tests it again.
      rm -f /etc/ssh/sshd_config.d/10-taxdesk.conf
      die "sshd rejected the configuration; nothing was reloaded."
    fi
    if has_systemd; then systemctl reload ssh; else say "note" "no systemd: reload sshd yourself"; fi
  fi
}

step_updates() {
  write_file /etc/apt/apt.conf.d/20auto-upgrades 644 'APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
APT::Periodic::AutocleanInterval "7";' || true
  if has_systemd; then
    if systemctl is-enabled --quiet unattended-upgrades 2>/dev/null; then
      ok "unattended-upgrades service enabled"
    else
      changed "enable unattended-upgrades" systemctl enable --now unattended-upgrades
    fi
  fi
}

install_docker_repo() {
  local codename arch tmp
  # shellcheck disable=SC1091
  codename="$(. /etc/os-release && printf '%s' "${UBUNTU_CODENAME:-$VERSION_CODENAME}")"
  arch="$(dpkg --print-architecture)"
  install -m 0755 -d /etc/apt/keyrings
  tmp="$(mktemp)"
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o "$tmp"
  grep -q "^fpr:::::::::$DOCKER_KEY_FINGERPRINT:" <<<"$(gpg --show-keys --with-colons "$tmp" 2>/dev/null || true)" ||
    die "Docker's signing key did not match the pinned fingerprint."
  install -m 0644 "$tmp" /etc/apt/keyrings/docker.asc
  rm -f "$tmp"
  printf 'deb [arch=%s signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu %s stable\n' \
    "$arch" "$codename" >/etc/apt/sources.list.d/docker.list
}

step_docker() {
  if [ -f /etc/apt/sources.list.d/docker.list ] && [ -f /etc/apt/keyrings/docker.asc ]; then
    ok "Docker apt repository"
  else
    changed "add Docker's apt repository (key fingerprint $DOCKER_KEY_FINGERPRINT)" install_docker_repo
  fi
  apt_install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  # Bounded container logs so a noisy container cannot fill the disk.
  if write_file /etc/docker/daemon.json 644 '{
  "log-driver": "local",
  "log-opts": { "max-size": "20m", "max-file": "5" },
  "live-restore": true
}'; then
    [ "$CHECK" = "1" ] || ! has_systemd || systemctl restart docker
  fi
  if has_systemd; then
    if systemctl is-enabled --quiet docker 2>/dev/null; then
      ok "docker service enabled"
    else
      changed "enable docker" systemctl enable --now docker
    fi
  fi
}

install_cosign() {
  local arch expected tmp
  arch="$(dpkg --print-architecture)"
  case "$arch" in
    amd64) expected="$COSIGN_SHA256_AMD64" ;;
    arm64) expected="$COSIGN_SHA256_ARM64" ;;
    *) die "no pinned cosign build for $arch." ;;
  esac
  tmp="$(mktemp)"
  curl -fsSL -o "$tmp" "https://github.com/sigstore/cosign/releases/download/$COSIGN_VERSION/cosign-linux-$arch"
  printf '%s  %s\n' "$expected" "$tmp" | sha256sum --check --status ||
    {
      rm -f "$tmp"
      die "the cosign download did not match the pinned SHA-256."
    }
  install -m 0755 "$tmp" /usr/local/bin/cosign
  rm -f "$tmp"
}

step_cosign() {
  local arch expected
  arch="$(dpkg --print-architecture)"
  case "$arch" in
    amd64) expected="$COSIGN_SHA256_AMD64" ;;
    arm64) expected="$COSIGN_SHA256_ARM64" ;;
    *) die "no pinned cosign build for $arch." ;;
  esac
  if [ -x /usr/local/bin/cosign ] && printf '%s  %s\n' "$expected" /usr/local/bin/cosign | sha256sum --check --status; then
    ok "cosign $COSIGN_VERSION (sha256 verified)"
  else
    changed "install cosign $COSIGN_VERSION (pinned sha256)" install_cosign
  fi
}

cloudflare_ranges() {
  # The same list Caddy trusts (deploy/caddy/cloudflare-ips.caddy): one line,
  # after the `{args[:]}` placeholder.
  grep -v '^#' "$CLOUDFLARE_IPS_FILE" | grep -o '[0-9a-f:.]*/[0-9]*'
}

# The DOCKER-USER rules ufw loads after its own: Docker-published ports skip
# ufw's INPUT rules, so the edge restriction is repeated where Docker looks.
docker_user_rules() {
  local family="$1" range
  printf '%s\n' "# BEGIN TAXDESK EDGE ($EDGE_MODE)" '*filter' ':DOCKER-USER - [0:0]'
  if [ "$EDGE_MODE" = "cloudflare" ]; then
    printf '%s\n' '-A DOCKER-USER -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN'
    for range in $(cloudflare_ranges); do
      case "$range" in
        *:*) [ "$family" = 6 ] || continue ;;
        *) [ "$family" = 4 ] || continue ;;
      esac
      printf -- '-A DOCKER-USER -s %s -p tcp -m multiport --dports 80,443 -j RETURN\n' "$range"
      printf -- '-A DOCKER-USER -s %s -p udp --dport 443 -j RETURN\n' "$range"
    done
    # Container traffic (outbound calls, the backup service reading Caddy's
    # certificate) comes from private addresses and is never an edge request.
    if [ "$family" = 4 ]; then
      for range in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 127.0.0.0/8; do
        printf -- '-A DOCKER-USER -s %s -j RETURN\n' "$range"
      done
    else
      printf -- '-A DOCKER-USER -s %s -j RETURN\n' fc00::/7 fe80::/10 ::1/128
    fi
    printf '%s\n' \
      '-A DOCKER-USER -p tcp -m multiport --dports 80,443 -j DROP' \
      '-A DOCKER-USER -p udp --dport 443 -j DROP'
  fi
  printf '%s\n' '-A DOCKER-USER -j RETURN' 'COMMIT' '# END TAXDESK EDGE'
}

# Replaces the managed block in an ufw after-rules file.
apply_after_rules() {
  local file="$1" block="$2" tmp
  tmp="$(mktemp)"
  if [ -f "$file" ]; then
    awk '/^# BEGIN TAXDESK EDGE/{skip=1} !skip{print} /^# END TAXDESK EDGE/{skip=0}' "$file" >"$tmp"
  fi
  printf '%s\n' "$block" >>"$tmp"
  chmod 640 "$tmp"
  mv "$tmp" "$file"
}

current_block() {
  [ -f "$1" ] || return 0
  awk '/^# BEGIN TAXDESK EDGE/{on=1} on{print} /^# END TAXDESK EDGE/{on=0}' "$1"
}

desired_ufw_rules() {
  local range
  printf '%s\n' 'allow 22/tcp'
  if [ "$EDGE_MODE" = "direct" ]; then
    printf '%s\n' 'allow 80,443/tcp' 'allow 443/udp'
  else
    for range in $(cloudflare_ranges); do
      printf 'allow from %s to any port 80,443 proto tcp\n' "$range"
      printf 'allow from %s to any port 443 proto udp\n' "$range"
    done
  fi
}

# Rules ufw already has (`ufw show added` prints them as `ufw <rule>`).
added_ufw_rules() {
  ufw show added 2>/dev/null | sed -n 's/^ufw //p' | sed 's/ comment .*$//' || true
}

reconcile_ufw() {
  local rule
  ufw --force default deny incoming >/dev/null
  ufw --force default allow outgoing >/dev/null
  # Remove edge rules that belong to the other mode, then add what is missing.
  while IFS= read -r rule; do
    [ -n "$rule" ] || continue
    # shellcheck disable=SC2086 # a rule is several ufw arguments
    grep -qxF "$rule" <<<"$(desired_ufw_rules)" || ufw --force delete $rule >/dev/null
  done <<<"$(added_ufw_rules | grep -E 'port 80,443|port 443|^allow 80,443|^allow 443' || true)"
  while IFS= read -r rule; do
    # shellcheck disable=SC2086 # a rule is several ufw arguments
    ufw $rule comment 'taxdesk' >/dev/null
  done <<<"$(desired_ufw_rules)"
  ufw --force enable >/dev/null
}

step_firewall() {
  local desired_added missing extra block4 block6 rules_changed=0
  [ -f "$CLOUDFLARE_IPS_FILE" ] || die "missing $CLOUDFLARE_IPS_FILE (run from the unpacked bundle)."
  desired_added="$(desired_ufw_rules | sort)"
  missing="$(comm -23 <(printf '%s\n' "$desired_added") <(added_ufw_rules | sort))"
  extra="$(comm -13 <(printf '%s\n' "$desired_added") <(added_ufw_rules | grep -E 'port 80,443|port 443|^allow 80,443|^allow 443' | sort || true))"
  if [ -z "$missing" ] && [ -z "$extra" ] && grep -q '^Status: active' <<<"$(ufw status 2>/dev/null || true)"; then
    ok "ufw ($EDGE_MODE): SSH, 80/443 $([ "$EDGE_MODE" = direct ] && printf 'from anywhere' || printf 'from Cloudflare only')"
  else
    changed "ufw rules for edge mode $EDGE_MODE" reconcile_ufw
  fi
  block4="$(docker_user_rules 4)"
  block6="$(docker_user_rules 6)"
  if [ "$(current_block /etc/ufw/after.rules)" = "$block4" ] && [ "$(current_block /etc/ufw/after6.rules)" = "$block6" ]; then
    ok "DOCKER-USER edge rules ($EDGE_MODE)"
  else
    changed "DOCKER-USER edge rules ($EDGE_MODE) in /etc/ufw/after*.rules" apply_after_rules /etc/ufw/after.rules "$block4"
    [ "$CHECK" = "1" ] || apply_after_rules /etc/ufw/after6.rules "$block6"
    rules_changed=1
  fi
  if [ "$rules_changed" = "1" ] && [ "$CHECK" != "1" ]; then
    ufw reload >/dev/null
  fi
}

install_bundle_file() {
  local source="$1" target="$2" mode="$3"
  mkdir -p "$(dirname "$target")"
  install -m "$mode" "$source" "$target"
}

step_bundle() {
  local file relative
  [ -d "$BUNDLE_DIR/deploy" ] || {
    say "skip" "no deploy/ folder next to infra/; install the bundle by hand"
    return 0
  }
  if [ -d "$TAXDESK_HOME" ]; then ok "$TAXDESK_HOME"; else changed "create $TAXDESK_HOME" install -d -m 700 "$TAXDESK_HOME"; fi
  # Everything except the env file, which only `taxdesk install` writes.
  while IFS= read -r file; do
    relative="${file#"$BUNDLE_DIR/deploy/"}"
    if [ -f "$TAXDESK_HOME/$relative" ] && cmp -s "$file" "$TAXDESK_HOME/$relative"; then
      ok "$TAXDESK_HOME/$relative"
    else
      changed "$TAXDESK_HOME/$relative" install_bundle_file "$file" "$TAXDESK_HOME/$relative" "$([ "$relative" = taxdesk ] && printf 755 || printf 644)"
    fi
  done < <(find "$BUNDLE_DIR/deploy" -type f ! -name 'taxdesk.env' | sort)
  if [ -f "$BUNDLE_DIR/VERSION" ]; then
    if cmp -s "$BUNDLE_DIR/VERSION" "$TAXDESK_HOME/VERSION" 2>/dev/null; then ok "$TAXDESK_HOME/VERSION"; else changed "$TAXDESK_HOME/VERSION" install_bundle_file "$BUNDLE_DIR/VERSION" "$TAXDESK_HOME/VERSION" 644; fi
  fi
  if [ "$(readlink /usr/local/bin/taxdesk 2>/dev/null || true)" = "$TAXDESK_HOME/taxdesk" ]; then
    ok "/usr/local/bin/taxdesk"
  else
    changed "link /usr/local/bin/taxdesk" ln -sfn "$TAXDESK_HOME/taxdesk" /usr/local/bin/taxdesk
  fi
}

main() {
  parse_args "$@"
  check_os
  local mode_note=""
  [ "$CHECK" = 1 ] && mode_note=" (check only)"
  printf '\nProvisioning for edge mode %s%s\n\n' "$EDGE_MODE" "$mode_note"
  step_packages
  step_deploy_user
  step_ssh
  step_updates
  step_docker
  step_cosign
  step_firewall
  step_bundle
  printf '\n%s changed, %s already as required%s.\n' "$CHANGED" "$UNCHANGED" "$mode_note"
  if [ "$CHECK" != "1" ] && [ "$CHANGED" -gt 0 ]; then
    printf 'Next: sign in as %s with your key, then run: sudo taxdesk install\n' "$DEPLOY_USER"
  fi
}

main "$@"
