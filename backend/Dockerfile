# LibreOffice for document conversion, confined by backend/office/launcher.c
# and backend/office/as-parser.c. Debian 13: Debian 12's LibreOffice 7.4.7 has
# no fix for CVE-2026-63278. The compilers stay in the earlier stages.
FROM node:22-trixie-slim AS node-base

FROM node-base AS parser-helper
# Static, so the setuid helper never starts through the dynamic loader.
RUN apt-get update \
  && apt-get install -y --no-install-recommends gcc libc6-dev \
  && rm -rf /var/lib/apt/lists/*
COPY backend/office/as-parser.c /as-parser.c
RUN cc -static-pie -O2 -Wall -Wextra -Werror -o /mike-as-parser /as-parser.c

FROM node-base AS office-launcher
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev libseccomp-dev
COPY backend/office/launcher.c /launcher.c
RUN cc -O2 -Wall -Wextra -Werror -o /mike-soffice /launcher.c -lseccomp

FROM node-base

# src/lib/convert.ts runs soffice for document conversion. Debian's first
# trixie fix for CVE-2026-63278 is in DSA-6512-1: refuse an older package.
# postgresql-client: docker-compose.yml runs db-init from this image so the
# schema and migrations applied always belong to the same release as the code
# (scripts/migrate.sh needs psql).
#
# The same step builds the jail LibreOffice is confined to (chroot, see
# sofficeJail in src/lib/convert.ts): hard links to the system files it needs
# and nothing of the application's, so a document that makes it open a local
# file finds only what every copy of this image contains. Hard links made in
# the layer that installs the files cost no space. Its /var/tmp is where each
# conversion's scratch directory goes, and its /tmp holds only LibreOffice's
# IPC sockets; LibreOffice's user can write to both (it needs to) but cannot
# list them.
#
# LibreOffice needs /dev/null and /dev/urandom in the jail. Railway's runtime
# bounding set does not include CAP_MKNOD (measured on service mike), so the
# helper cannot make these nodes later. mknod here is required: a builder
# that cannot create them fails the image instead of shipping one that
# refuses every conversion.
RUN apt-get update \
  && apt-get install -y --no-install-recommends libreoffice fonts-liberation libseccomp2 util-linux postgresql-client ca-certificates \
  && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libreoffice-core)" ge '4:25.2.3-2+deb13u7' \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /opt/mike-soffice-jail/usr /opt/mike-soffice-jail/dev /opt/mike-soffice-jail/tmp \
       /opt/mike-soffice-jail/var/tmp /opt/mike-soffice-jail/var/cache \
  && for entry in bin lib lib64 share; do \
       if [ -e "/usr/$entry" ]; then cp -al "/usr/$entry" "/opt/mike-soffice-jail/usr/$entry"; fi; \
     done \
  && for link in bin lib lib64; do \
       if [ -L "/$link" ]; then cp -a "/$link" "/opt/mike-soffice-jail/$link"; fi; \
     done \
  && cp -a /etc /opt/mike-soffice-jail/etc \
  && cp -a /var/cache/fontconfig /opt/mike-soffice-jail/var/cache/fontconfig \
  && chmod 1733 /opt/mike-soffice-jail/tmp /opt/mike-soffice-jail/var/tmp \
  && mknod -m 666 /opt/mike-soffice-jail/dev/null c 1 3 \
  && mknod -m 444 /opt/mike-soffice-jail/dev/urandom c 1 9

# The backend runs as mike-backend and the document parser and LibreOffice
# as mike-parser, so a file that exploits a parser bug cannot read the
# backend's secrets from /proc/<pid>/environ or signal it
# (src/lib/extraction/parserUser.ts). mike-backend is also in mike-parser's
# group, to share each conversion's workspace with it. No home, no shell.
RUN groupadd --system --gid 10001 mike-parser \
  && useradd --system --uid 10001 --gid 10001 --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin mike-parser \
  && groupadd --system --gid 10002 mike-backend \
  && useradd --system --uid 10002 --gid 10002 --groups mike-parser --no-create-home --home-dir /var/tmp --shell /usr/sbin/nologin mike-backend

# A process that is not root cannot start another as mike-parser or chroot
# into the jail. This helper can, and nothing else (backend/office/as-parser.c):
# setuid root, and only mike-backend's group may run it.
COPY --from=parser-helper /mike-as-parser /usr/local/libexec/mike-as-parser
RUN chown root:mike-backend /usr/local/libexec/mike-as-parser \
  && chmod 4750 /usr/local/libexec/mike-as-parser

# Every conversion starts through this launcher (backend/office/launcher.c),
# inside the jail as well as outside it: Landlock limits what LibreOffice can
# read and write, and a seccomp filter denies it network sockets.
COPY --from=office-launcher /mike-soffice /usr/local/bin/mike-soffice
COPY --from=office-launcher /mike-soffice /opt/mike-soffice-jail/usr/local/bin/mike-soffice

WORKDIR /app
# .npmrc sets engine-strict: on a stale cached Node image older than the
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
# uid 10002, not root. Port 3001 is unprivileged. The setuid helper
# (MIKE_PARSER_HELPER) is what starts LibreOffice in the jail as mike-parser;
# this user cannot chroot or mknod itself. HOME is /var/tmp: the account has
# no home directory, and the image's scratch lives there.
ENV NODE_ENV=production NODE_OPTIONS=--enable-source-maps \
    HOME=/var/tmp \
    TMPDIR=/var/tmp \
    MIKE_OFFICE_LAUNCHER=/usr/local/bin/mike-soffice \
    SOFFICE_JAIL_DIR=/opt/mike-soffice-jail \
    MIKE_PARSER_HELPER=/usr/local/libexec/mike-as-parser \
    EXTRACTION_USER_ID=10001 \
    MIKE_VERSION=$MIKE_VERSION GIT_SHA=$GIT_SHA \
    MIKE_BUILD_SENTRY_DISABLED=$SENTRY_DISABLED MIKE_BUILD_SENTRY_DSN=$SENTRY_DSN
EXPOSE 3001
# Numeric user, and no group: the runtime applies mike-backend's groups from
# /etc/group, including mike-parser. An explicit "10002:10002" would drop that
# group and the helper could not share a conversion workspace.
USER 10002
CMD ["npm", "start"]
