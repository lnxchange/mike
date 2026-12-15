# ponytail: single stage. LibreOffice dwarfs everything, multi-stage saves little.
FROM node:22-slim

# src/lib/convert.ts runs soffice for document conversion.
# postgresql-client: docker-compose.yml runs db-init from this image so the
# schema and migrations applied always belong to the same release as the code
# (scripts/migrate.sh needs psql).
#
# The same step builds the jail LibreOffice is confined to (chroot, see
# sofficeJail in src/lib/convert.ts): hard links to the system files it needs
# and nothing of the application's, so a document that makes it open a local
# file finds only what every copy of this image contains. Hard links made in
# the layer that installs the files cost no space. Its /tmp is where each
# conversion's scratch directory goes; LibreOffice's user can write there
# (it needs to) but cannot list it. The jail is used only when the process
# is root and EXTRACTION_USER_ID is set. This image runs as the non-root
# `node` user, so the jail stays unused unless an operator starts the
# container as root and sets that variable.
RUN apt-get update \
  && apt-get install -y --no-install-recommends libreoffice fonts-liberation util-linux postgresql-client \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /opt/mike-soffice-jail/usr /opt/mike-soffice-jail/dev /opt/mike-soffice-jail/tmp \
  && for entry in bin lib lib64 share; do \
       if [ -e "/usr/$entry" ]; then cp -al "/usr/$entry" "/opt/mike-soffice-jail/usr/$entry"; fi; \
     done \
  && for link in bin lib lib64; do \
       if [ -L "/$link" ]; then cp -a "/$link" "/opt/mike-soffice-jail/$link"; fi; \
     done \
  && cp -a /etc /opt/mike-soffice-jail/etc \
  && mknod -m 666 /opt/mike-soffice-jail/dev/null c 1 3 \
  && mknod -m 444 /opt/mike-soffice-jail/dev/urandom c 1 9 \
  && chmod 1733 /opt/mike-soffice-jail/tmp

# The document parser can run as this user instead of the backend user, so a
# file that exploits a parser bug cannot read the backend's secrets from
# /proc/<pid>/environ (src/lib/extraction/isolated.ts). Switching user needs
# a root backend. This image does not run as root, so EXTRACTION_USER_ID is
# left unset and the parser shares the backend user. No home, no shell.
RUN groupadd --system --gid 10001 mike-parser \
  && useradd --system --uid 10001 --gid 10001 --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin mike-parser

WORKDIR /app
# .npmrc sets engine-strict: on a stale cached node:22-slim older than the
# engines floor, `npm ci` fails here with "notsup" instead of building an
# image that crashes at boot (MIKE-BACKEND-3R). `docker compose build --pull`
# refreshes the base.
COPY backend/package*.json backend/.npmrc ./
RUN npm ci
COPY backend/ ./
COPY packages/contracts /packages/contracts
# The compose db-init step (schema.sql, migrations/, scripts/migrate.sh are
# already here) also needs the ledger-adoption script for pre-ledger volumes.
COPY docker/db-init/adopt-ledger.sh ./docker/db-init/adopt-ledger.sh
RUN npm run build

# --enable-source-maps: every entrypoint in this image (API, worker,
# sync:workflows) reports stack frames as src/*.ts lines, not dist/*.js.
# Release identity: the product version and the commit this image was built
# from (docs/observability.md); Sentry tags events mike@<version>+<sha12>
# unless SENTRY_RELEASE is set. A build without them is mike@0.0.0.
ARG MIKE_VERSION=
ARG GIT_SHA=
# Reporting defaults a fork's published image can bake in (both stay
# overridable at runtime): SENTRY_DISABLED=true for a fork without its own
# Sentry, or the fork's own backend DSN. Keep these separate from runtime
# variables so empty Compose env_file values cannot erase the baked defaults.
ARG SENTRY_DISABLED=
ARG SENTRY_DSN=
# The official node image already has uid 1000 (`node`). Run the API, the
# worker and db-init as that user. Port 3001 is unprivileged. LibreOffice
# and the parser get an allowlisted environment with no application
# credentials (FileHandlerEnvironment). Do not set EXTRACTION_USER_ID or
# SOFFICE_JAIL_DIR here: only root can switch user or chroot, and setting
# either on this user makes extraction fail or logs a startup warning.
ENV NODE_ENV=production NODE_OPTIONS=--enable-source-maps \
    HOME=/home/node \
    MIKE_VERSION=$MIKE_VERSION GIT_SHA=$GIT_SHA \
    MIKE_BUILD_SENTRY_DISABLED=$SENTRY_DISABLED MIKE_BUILD_SENTRY_DSN=$SENTRY_DSN
EXPOSE 3001
USER node
CMD ["npm", "start"]
