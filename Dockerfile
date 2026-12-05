# syntax=docker/dockerfile:1
#
# The TaxDesk image (ADR 0018, TD-009): one Node.js process serving the API, the
# built web app and the staff help, plus the migration runner and operator CLIs.
#
#   docker build --build-arg VERSION=1.2.3 -t taxdesk:1.2.3 .
#
# Releases are built for linux/amd64 and linux/arm64 (.github/workflows/release.yml).
#
# Layout inside the image:
#   /app/api/server.js            the server (CMD)
#   /app/api/cli/bootstrap.js     auth:bootstrap
#   /app/api/cli/recover.js       auth:recover
#   /app/web/                     built web app and staff help (WEB_DIST_DIR)
#   /app/database/migrate.js      node /app/database/migrate.js up|status|verify
#   /app/database/migrations/     SQL files and manifest.json
#   /app/platform/ops-cli.js      backup and recovery operations
#   /app/platform/taxdesk.js      in-image installer CLI (render-env, doctor,
#                                 backup, backup-service, restore; TD-010-012)
#   /var/lib/taxdesk/             backup service state volume (owned by node)
#
# Every script is a self-contained esbuild bundle, so the runtime stage has no
# node_modules.

ARG NODE_IMAGE=node:22-bookworm-slim

# ---------------------------------------------------------------------------
# The build stage runs on the builder's own platform. Its output is plain
# JavaScript and static files that run on any CPU, so a multi-platform release
# (linux/amd64 and linux/arm64) emulates only the small runtime stage.
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS build
WORKDIR /src
ENV CI=true
RUN corepack enable

# Dependencies first so they are cached until a manifest or the lockfile changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/api/package.json packages/api/
COPY packages/database/package.json packages/database/
COPY packages/onedrive-spike/package.json packages/onedrive-spike/
COPY packages/platform/package.json packages/platform/
COPY packages/shared/package.json packages/shared/
COPY packages/test-utils/package.json packages/test-utils/
COPY packages/web/package.json packages/web/
RUN pnpm install --frozen-lockfile

COPY . .

RUN pnpm --filter @taxdesk/web run build \
 && pnpm --filter @taxdesk/api run build:server \
 && pnpm --filter @taxdesk/api run build:cli \
 && pnpm --filter @taxdesk/platform run build:image \
 && pnpm --filter @taxdesk/api exec esbuild ../database/src/migrations/cli.ts \
      --bundle --format=esm --platform=node --target=node22 \
      --outfile=/src/out/database/migrate.js

RUN mkdir -p /out/api/cli /out/database /out/platform \
 && cp packages/api/dist/server.js /out/api/server.js \
 && cp packages/api/dist/cli/bootstrap.js packages/api/dist/cli/recover.js /out/api/cli/ \
 && cp -R packages/web/dist /out/web \
 && cp /src/out/database/migrate.js /out/database/migrate.js \
 && cp -R packages/database/migrations /out/database/migrations \
 && cp packages/platform/dist/image/ops-cli.js /out/platform/ops-cli.js \
 && cp packages/platform/dist/image/install/taxdesk.js /out/platform/taxdesk.js

# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime

ARG VERSION=0.0.0-dev
ARG PG_CLIENT_MAJOR=17

LABEL org.opencontainers.image.title="TaxDesk" \
      org.opencontainers.image.description="TaxDesk API, web app, migrations and operator CLIs" \
      org.opencontainers.image.version="${VERSION}"

# PostgreSQL client tools (pg_dump, pg_restore, psql) from the PGDG repository,
# matching the install's postgres:17 server.
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl; \
    install -d /usr/share/postgresql-common/pgdg; \
    curl -fsSL -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc \
      https://www.postgresql.org/media/keys/ACCC4CF8.asc; \
    echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" \
      > /etc/apt/sources.list.d/pgdg.list; \
    apt-get update; \
    apt-get install -y --no-install-recommends "postgresql-client-${PG_CLIENT_MAJOR}"; \
    apt-get purge -y --auto-remove curl; \
    rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    RELEASE_VERSION=${VERSION} \
    HOST=0.0.0.0 \
    PORT=8787 \
    WEB_DIST_DIR=/app/web \
    TAXDESK_MIGRATIONS_DIR=/app/database/migrations

WORKDIR /app
COPY --from=build --chown=root:root /out/ /app/

# The backup service's state volume (backup records, local copies, alert
# state). A new named volume copies this directory's owner and mode.
RUN install -d -o node -g node -m 700 /var/lib/taxdesk

# Code is owned by root and read-only to the process; it runs as `node`.
USER node
EXPOSE 8787
STOPSIGNAL SIGTERM

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 8787) + '/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

CMD ["node", "/app/api/server.js"]
