---
title: TD-009 install stack evidence (and TD-008 local development check)
status: accepted
version: 1.0
owners: [engineering]
last_reviewed: 2026-12-05
related:
  - ../prd/epic-00-foundation-and-platform.md
  - ../../adr/0018-self-hosted-distributable-deployment.md
  - ../../technical/environments.md
---

# TD-009 install stack evidence

Recorded 2026-12-05 on a developer Mac (Apple silicon, Docker Desktop, Compose v5.1.2),
from the working tree that adds `Dockerfile`, `.dockerignore` and `deploy/`. All keys
were synthetic, generated for the run with `openssl rand`, and deleted with the stack.
No client data was used. Output is trimmed to the relevant lines; nothing is edited.

## 1. TD-008: local development on PostgreSQL 17

Port 5432 was taken by a local PostgreSQL, so the dev database used
`TAXDESK_DEV_DB_PORT=55432`. `DATABASE_URL` was set for the commands only; no `.env` file
was changed.

```text
$ TAXDESK_DEV_DB_PORT=55432 docker compose -f docker-compose.dev.yml up -d --wait
$ DATABASE_URL='postgres://taxdesk:taxdesk@localhost:55432/taxdesk_development?sslmode=disable' pnpm db:migrate
Applying migration 0001_initial_baseline.sql
…
Applying migration 0019_client_onboarding_and_closing.sql
Applied 19 migration(s).
$ DATABASE_URL=… pnpm db:migrate:status --check
19 applied, 0 pending migration(s).
$ docker exec taxdesk-postgres-1 psql -U taxdesk -d taxdesk_development -Atc 'select version()'
PostgreSQL 17.12 (Debian 17.12-1.pgdg13+1) on aarch64-unknown-linux-gnu, …

$ DATABASE_URL='postgres://taxdesk:taxdesk@localhost:55432/taxdesk_development' pnpm dev:api
{"level":"info","event":"server.listening","port":8787,"environment":"development"}
{"level":"info","event":"scheduler.started","nextRunAt":"2026-12-05T19:05:00.000Z"}

$ curl -sS -i http://127.0.0.1:8787/health
HTTP/1.1 200 OK
cache-control: no-store
content-security-policy: default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'
…
{"environment":"development","releaseVersion":"0.0.0-dev","requestId":"fe91abd0-…"}

# A database-backed request: the sign-in lookup reaches PostgreSQL 17.
$ curl -sS -X POST http://127.0.0.1:8787/api/v1/auth/login -H 'Content-Type: application/json' \
    -H 'Origin: http://localhost:5173' --data '{"username":"no-such-user","password":"…"}'
{"type":"https://taxdesk.app/problems/invalid-credentials",…,"code":"INVALID_CREDENTIALS",…}
$ docker exec taxdesk-postgres-1 psql … -Atc "select count(*) from pg_stat_activity where datname='taxdesk_development' and pid<>pg_backend_pid()"
1
```

`/health` does not query the database by design (environments.md, Health contract), so
the sign-in request and the open pool connection show the database is connected. The dev
server was then stopped.

## 2. Image build

```text
$ docker build --build-arg VERSION=0.9.0-td009 -t taxdesk:td009 .
… [build 14/15] RUN pnpm --filter @taxdesk/web run build && … build:server && … build:cli && … build:image && esbuild …migrate.js
#25 naming to docker.io/library/taxdesk:td009 done

$ docker image inspect taxdesk:td009 --format 'user={{.Config.User}} version={{index .Config.Labels "org.opencontainers.image.version"}} cmd={{.Config.Cmd}}'
user=node version=0.9.0-td009 cmd=[node /app/api/server.js]
$ docker image ls taxdesk:td009
taxdesk:td009 454MB
$ docker run --rm taxdesk:td009 sh -c 'id; pg_dump --version; node --version'
uid=1000(node) gid=1000(node) groups=1000(node)
pg_dump (PostgreSQL) 17.12 (Debian 17.12-1.pgdg12+1)
v22.23.5
$ docker run --rm taxdesk:td009 node /app/platform/taxdesk.js version
0.9.0-td009
$ docker run --rm taxdesk:td009 node /app/database/migrate.js verify
Verified 19 migration file(s) against manifest.json.
$ docker run --rm taxdesk:td009 node /app/platform/ops-cli.js
TaxDesk operations (Epic 7)
```

## 3. Compose stack on a clean project

The bundle (`deploy/`) was copied to a scratch folder, as it will be unpacked to
`/opt/taxdesk`. A local-only override (not shipped) published Caddy on
`127.0.0.1:8080/8443` instead of 80/443 and added a header-echo upstream behind two extra
Caddy containers that load the same bundle `Caddyfile` (one per edge mode).
`TAXDESK_DOMAIN=localhost`, so Caddy used its internal CA and no public certificate was
needed. `dc` is `docker compose -p taxdesk-td009 --env-file <test env> -f compose.yml -f compose.localtest.yml`.

```text
$ dc config --quiet
config-ok
$ dc up -d --wait postgres
 Volume taxdesk-td009_postgres-data Created
 Container taxdesk-td009-postgres-1 Healthy
$ dc run --rm app node /app/database/migrate.js up
Applying migration 0001_initial_baseline.sql
…
Applied 19 migration(s).
$ dc run --rm app node /app/database/migrate.js status --check
19 applied, 0 pending migration(s).
$ dc up -d --wait
 Container taxdesk-td009-app-1 Healthy
 Container taxdesk-td009-caddy-1 Healthy
$ dc ps
SERVICE    STATUS                        PORTS
app        Up 12 seconds (healthy)       8787/tcp
backup     Restarting (2) 1 second ago
caddy      Up 6 seconds                  443/udp, 2019/tcp, 127.0.0.1:8080->80/tcp, 127.0.0.1:8443->443/tcp
postgres   Up 27 seconds (healthy)       5432/tcp
```

`backup` restarts because its command (`taxdesk.js backup-service`) is a placeholder
until TD-012 adds it; the CLI prints its usage and exits 2.

### `/health` through Caddy

```text
$ curl -sk -i https://localhost:8443/health
HTTP/2 200
cache-control: no-store
content-security-policy: default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'
content-type: application/json
cross-origin-opener-policy: same-origin
cross-origin-resource-policy: same-origin
permissions-policy: camera=(), microphone=(), geolocation=(), payment=()
referrer-policy: no-referrer
strict-transport-security: max-age=31536000; includeSubDomains
x-content-type-options: nosniff
x-frame-options: DENY
x-request-id: 828f5295-656c-461b-9280-e2d021bfe435

{"environment":"staging","releaseVersion":"0.9.0-td009","requestId":"828f5295-656c-461b-9280-e2d021bfe435"}

$ curl -sk -o /dev/null -w '%{http_code} %{redirect_url}' https://localhost:8443/help/
303 https://localhost:8443/?returnTo=%2Fhelp%2F
$ curl -s -o /dev/null -w '%{http_code} %{redirect_url}' http://localhost:8080/health
308 https://localhost/health
```

(The first run also showed `via: 1.1 Caddy`; the Caddyfile now removes `Via` and
`Server`, and the comparison below was run after that change.)

### Security headers match the TD-008 middleware

A script imported `API_SECURITY_HEADERS` and `WEB_SECURITY_HEADERS` from
`packages/api/src/middleware/security.ts` (the values `security.test.ts` asserts) and
compared every header, plus HSTS, on responses fetched through Caddy:

```text
$ NODE_TLS_REJECT_UNAUTHORIZED=0 tsx compare-headers.mts https://localhost:8443
/health -> 200: 8 headers checked, 0 mismatched; proxy identity headers present: none
/api/v1/app-info -> 200: 8 headers checked, 0 mismatched; proxy identity headers present: none
/ -> 200: 7 headers checked, 0 mismatched; proxy identity headers present: none
/clients/some-client-route -> 200: 7 headers checked, 0 mismatched; proxy identity headers present: none
HEADERS MATCH
```

### Client IP: forged headers are replaced by Caddy's value

Headers the upstream receives (header-echo upstream, same bundle `Caddyfile`). The client
sent `X-Forwarded-For: 203.0.113.7`, `X-TaxDesk-Client-IP: 203.0.113.8`,
`X-Real-IP: 203.0.113.9`, `CF-Connecting-IP: 203.0.113.10`, `True-Client-IP: 203.0.113.11`.
`192.168.147.1` is the Docker Desktop gateway, the real TCP peer here.

```text
EDGE_MODE=direct:
{"x-taxdesk-client-ip": "192.168.147.1", "x-forwarded-for": "192.168.147.1", "x-real-ip": null, "cf-connecting-ip": null, "true-client-ip": null}
EDGE_MODE=cloudflare, peer not in Cloudflare's ranges:
{"x-taxdesk-client-ip": "192.168.147.1", "x-forwarded-for": "192.168.147.1", "x-real-ip": null, "cf-connecting-ip": null, "true-client-ip": null}
EDGE_MODE=cloudflare, simulated Cloudflare peer (a copy of cloudflare-ips.caddy that also lists 192.168.0.0/16),
client sent CF-Connecting-IP: 198.51.100.23 plus forged X-Forwarded-For / X-TaxDesk-Client-IP:
{"x-taxdesk-client-ip": "198.51.100.23", "x-forwarded-for": "203.0.113.7, 192.168.147.1", "cf-connecting-ip": null}
```

The app reads only `X-TaxDesk-Client-IP` (`CLIENT_IP_HEADER`) and ignores
`X-Forwarded-For`. End to end, through Caddy to the real app, the TD-008 forged-header
throttle case: 16 failed sign-ins, each with a new username and new forged
`X-Forwarded-For`, `X-TaxDesk-Client-IP` and `CF-Connecting-IP` values.

```text
attempt 1: HTTP 401 INVALID_CREDENTIALS
…
attempt 15: HTTP 401 INVALID_CREDENTIALS
attempt 16: HTTP 200 turnstile_required
$ dc exec postgres psql -U taxdesk -d taxdesk -c "select count(*) as failed_attempts, count(distinct network_key) as distinct_network_keys from auth_attempts"
 failed_attempts | distinct_network_keys
              16 |                     1
```

The network threshold (15) was reached because every attempt landed in the one bucket
Caddy assigned. Forging a header did not give a caller a new bucket.

### Stack posture

```text
$ dc exec app id
uid=1000(node) gid=1000(node) groups=1000(node)
$ docker inspect taxdesk-td009-postgres-1 --format '{{json .HostConfig.PortBindings}} {{json .NetworkSettings.Ports}}'
{} {"5432/tcp":null}
$ docker network inspect taxdesk-td009_backend --format 'internal={{.Internal}}'
internal=true
$ docker run --rm --network taxdesk-td009_edge postgres:17 pg_isready -h postgres -t 3
postgres:5432 - no response
$ docker volume ls --filter name=taxdesk-td009
taxdesk-td009_caddy-config
taxdesk-td009_caddy-data
taxdesk-td009_postgres-data
$ dc stop app && dc logs app | grep server.
{"level":"info","event":"server.listening","port":8787,"environment":"staging"}
{"level":"info","event":"server.signal","signal":"SIGTERM"}
{"level":"info","event":"server.shutting_down"}
{"level":"info","event":"server.stopped"}
$ dc down -v
 Volume taxdesk-td009_postgres-data Removed
 Network taxdesk-td009_backend Removed
```

## 4. Both edge modes parse

```text
$ docker run --rm -v $PWD/deploy/caddy:/etc/caddy:ro -e EDGE_MODE=direct -e TAXDESK_DOMAIN=taxdesk.example.com -e ACME_EMAIL=operator@example.com caddy:2.11 caddy validate --config /etc/caddy/Caddyfile
Valid configuration
$ docker run --rm -v $PWD/deploy/caddy:/etc/caddy:ro -e EDGE_MODE=cloudflare … caddy:2.11 caddy validate --config /etc/caddy/Caddyfile
Valid configuration
$ caddy adapt (cloudflare): server options
trusted_proxies ranges: 22 | client_ip_headers: ['CF-Connecting-IP'] | trusted_proxies_strict: 1
```

## Not shown here

- A real Let's Encrypt certificate (direct mode) and a real Cloudflare "Full (strict)"
  zone. Both need a public server and domain. They are exercised by the vendor staging
  install (TD-010, TD-013).
- Client-address preservation on a Linux host. Docker Desktop shows every caller as the
  gateway address. A Linux host with Docker's default iptables rules keeps the real
  source address.
