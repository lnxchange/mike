# Manual and production deployment

Use this path when connecting Mike to managed Supabase and S3-compatible
storage instead of the infrastructure bundled with Docker Compose.

## Prerequisites

- Node.js 22.19 or newer. The backend's HTTP client (undici 8) needs it;
  an older 22.x crashes at boot inside `undici/lib/interceptor/decompress.js`.
- npm and Git
- A Supabase project
- A Cloudflare R2, MinIO, or other S3-compatible bucket
- At least one supported model-provider API key, or an accessible Ollama server
- Optional: CourtListener bulk data for case-law tools without a token (each
  user can instead add their own CourtListener token in Settings > Connectors)
- Optional: an Exa API key (`EXA_API_KEY`) so official-source reads can pull
  page or PDF text when a host blocks Mike's own download
- LibreOffice when DOC/DOCX-to-PDF conversion is required

## Database setup

Every Mike database records the migrations it has applied in
`public.schema_migrations`, one row per file in `backend/migrations/`.
`backend/scripts/migrate.sh` reads that table and applies only the files it
does not list, in filename order, adding a row after each one succeeds. The
script needs bash and `psql`, and a `DATABASE_URL` for a role that owns the
`public` schema: on Supabase, the `postgres` direct or session-pooler
connection string (not the transaction pooler).

### Fresh install

Run the contents of `backend/schema.sql` in the Supabase SQL editor (or with
`psql`). It contains the complete current database shape and records every
migration it already includes, so there is nothing to apply afterwards.

### Upgrading an existing deployment

Do not run the complete schema over production data. Back up the database,
then check and apply what is pending:

```bash
export DATABASE_URL='postgresql://postgres:<password>@<host>:5432/postgres'
backend/scripts/migrate.sh status   # lists pending files; exits 2 if any
backend/scripts/migrate.sh up
```

`up` stops at the first migration that fails; that file and everything after
it stay pending, so fix the cause and run `up` again. Each file runs in a
transaction with its ledger row, so a failed one leaves nothing behind. The
exceptions are files that manage their own transaction, use `create index
concurrently`, or carry a `-- migrate:no-transaction` line (`up` prints "(no
transaction)" for them): a failure there can leave part of the file applied,
so restore the backup, or finish that file by hand and record it with `mark`
(below).

A wrapped file holds its table locks until it commits. On a busy database,
set a lock timeout so a migration that cannot get its locks fails and rolls
back instead of queueing application queries behind it, then retry:

```bash
PGOPTIONS='-c lock_timeout=10s' backend/scripts/migrate.sh up
```

The runner holds a PostgreSQL advisory lock while it writes, so a second run
against the same database (Compose's `db-init` and an operator, or two deploy
jobs) waits for the first, then skips what it applied. A waiting run names the
session holding the lock (its sessions show as `migrate.sh` in
`pg_stat_activity`) and gives up after `MIGRATE_LOCK_WAIT` seconds (default
900). The lock needs a session connection, which is why the transaction pooler
will not do; the runner refuses a URL on its port, 6543.

`status` and `up` also warn about two kinds of mismatch. A file that "has
changed since it was applied" was edited after you ran it. A file "recorded as
applied but not in backend/migrations" was usually renamed after you ran it,
so its new name now shows as pending: if it is the same migration, record the
new name with `mark` instead of running it a second time.

To apply a migration some other way, such as in the SQL editor, record it
afterwards so the runner skips it:

```bash
backend/scripts/migrate.sh mark <file>.sql
```

or, in the SQL editor, `insert into public.schema_migrations (filename) values
('<file>.sql');`. To see what a database has run:

```sql
select filename, applied_at, checksum is not null as run_by_migrate_sh
from public.schema_migrations
order by filename;
```

### Install is behind on migrations

A backend started against a database that is missing some of
`backend/migrations/` keeps running, but anything that needs a missing
function, table or column fails. Requests answer `503` with code
`schema_out_of_date` ("The server's database needs an update"), and the
backend logs `[schema-out-of-date]` warnings naming the PostgREST/SQLSTATE
code (`PGRST202` function, `PGRST203` function signature, `PGRST204` or
`42703` column, `PGRST205` table, `42P01` relation). With error reporting on,
Sentry shows an error with `schema_out_of_date` and the code in its title,
for example `Failure in maintenance.document_text / stale-sweep /
schema_out_of_date / PGRST202`; a request's event also names its method,
route and `503`. Each is sent once per process per request route or
background operation (sweeps, upload-session deadline extension), so its
event count does not measure how often it happens; while the failures go on,
the log repeats a `[schema-out-of-date] <key>: still failing` line at most
once an hour with the number of failures since the last line, and each
failed request also logs an `[http/schema-out-of-date]` line. Run
`backend/scripts/migrate.sh status` to list what is pending, apply it with
`backend/scripts/migrate.sh up`, reload the PostgREST schema cache (`notify
pgrst, 'reload schema';`), and restart the backend. If `migrate.sh status`
shows nothing pending, a `schema_out_of_date` event is a bug in Mike (a
query naming a column that does not exist, or a migration that left an old
function overload behind): report it.

### Supabase Auth (GoTrue) unreachable

When the backend cannot reach GoTrue (no answer, or a 502/503/504 from a
gateway in front of it), signed-in requests answer `503` with code
`upstream_unavailable` and `retry-after: 5` instead of signing anyone out;
the web app keeps the session and retries. A GoTrue `500` is GoTrue failing
on something of ours and stays a reported `500`. Sentry receives one
`upstream-unavailable` event per process per failure class (no answer, 502,
503, 504), again at most once per 15 minutes while that class keeps failing
or keeps coming back, and a class that returns after a quiet 15 minutes is
reported as a new outage. Every replica reports for itself, so the event
count is replicas × classes × 15-minute windows, not the number of failed
requests; the quiet repeats are counted in an `[upstream-unavailable] still
failing` log line at most once a minute.

### Before upgrading: secrets copied from the template

The backend refuses to start when `DOWNLOAD_SIGNING_SECRET` or
`USER_API_KEYS_ENCRYPTION_SECRET` still holds the `backend/.env.example`
placeholder, a whitespace-only value, or a value shorter than 32 characters
after trimming whitespace. A deployment that copied the template verbatim
was running with publicly known secrets: download and
blob tokens could be forged, and user-supplied provider API keys were
encrypted under a key derived from a public string. The startup error names
the variable; generate a real value for each and restart:

```bash
openssl rand -hex 32   # once per variable
```

Both variables may also be left unset: the download and API-key features then
fail on first use, as before. Plan for these effects when replacing existing
secrets; changing the environment does not re-encrypt stored credentials:

- Changing `USER_API_KEYS_ENCRYPTION_SECRET` makes stored personal and
  organization provider credentials unreadable. Users must re-enter their
  personal API keys, and organization admins must replace their organization's
  saved provider credentials.
- When `MCP_CONNECTORS_ENCRYPTION_SECRET` is unset or empty, MCP connectors
  also use `USER_API_KEYS_ENCRYPTION_SECRET`. Rotating it then makes stored
  connector authentication configurations and OAuth tokens unreadable.
  Re-enter connector authentication credentials and reconnect OAuth connectors
  to authorize them again. A separately configured, unchanged
  `MCP_CONNECTORS_ENCRYPTION_SECRET` keeps those connector credentials usable.
- Changing `DOWNLOAD_SIGNING_SECRET` invalidates existing download links and
  blob capability URLs signed with the old secret, including persistent links
  in chat history. Request fresh download links from the application and
  replace any previously shared links; restarting does not re-sign old URLs.

### Upgrade order and rollback

For the SQL/backend/web/Word performance changes in PR #749, upgrade an
existing installation in this order:

1. Back up the database and retain the currently deployed image tags or Git
   commit. Let active assistant turns finish before restarting their backend;
   their resumable stream buffers live in that process.
2. Apply the new checkout's pending migrations with `migrate.sh up` above,
   then run `migrate.sh status` and require no pending files. Do not substitute
   `schema.sql` for this upgrade. The new project-directory search requires
   `search_project_directory`, and paginated participation requires the new
   `get_projects_overview` argument. Starting the new backend before these
   migrations makes those requests fail.
3. Reload the PostgREST schema cache after the migrations (`notify pgrst,
   'reload schema';` in SQL), run the workflow sync release job described
   below, and deploy the backend and any separate workers.
4. Deploy the frontend and Word add-in. Check project-directory search,
   document conversion completion, and reopening an existing Word chat.

Compose's `db-init` and `workflow-sync` dependencies perform the database and
catalog steps before starting the backend. Manual or independently hosted
components need the same ordering. A new frontend can poll an older backend
using individual document reads when its batch endpoint is unavailable.
Older API clients can still request `/projects?include=documents` without
pagination; new clients should send `limit` and `offset` explicitly.

The migrations in this release retain the previous backend's project RPC
call shapes. A backend rollback leaves the migration ledger and schema in
place; do not delete ledger rows or replay old migrations to undo an
application deployment. Validate a rollback against a copy of the database
before using it on a deployment that has accepted new writes.

Word's released device-only database remains at IndexedDB version 4, so an
older pane can still save an answer after another pane loads the new code.
Existing v4 databases retain their history-listing path; fresh v4 databases
include the optional recency index. PR preview builds used version 5: the
new add-in can read those databases in place, but a rollback to a released
v4-only bundle cannot. Keep a compatible add-in build for those devices.
Do not clear browser/add-in storage to resolve a version error: device-only
chats have no durable server copy.

### Playbook review publication upgrade

`20261107_01_playbook_review_publication.sql` adds atomic publication of a
review's document version, tracked edits and saved findings. Before deploying
its backend, stop accepting new playbook reviews and let old in-flight reviews
finish. Apply the migration, reload the PostgREST schema cache, and replace
**all** API and worker processes before accepting reviews again. The old
publisher bypasses the new transaction, so a mixed-version rolling deployment
does not provide this guarantee. Backend rollback restores that older behavior.

The migration does not reconstruct edits orphaned by an older interrupted
review: those versions lack the provenance needed to recover the exact findings.
An upload the database answered as unpublished is deleted; one whose
publication outcome is unknown (a lost response or timeout) is kept and may
remain an unreferenced object. Never remove an object merely because a review
row is missing after a timeout: history can be deleted after a successful
publication while its document version stays.

### Adopting the ledger on an older deployment

Deployments upgraded before `20261009_03_schema_migrations.sql` have no
ledger yet, and the runner refuses to guess what they contain. Run `baseline`
once with the last migration you applied, taken from your deployment records,
then apply the rest:

```bash
backend/scripts/migrate.sh baseline <last applied file>.sql
backend/scripts/migrate.sh up
```

`baseline` creates the ledger table if needed and records that file and every
file that sorts before it as applied, without running them. Choose the file
carefully: a migration recorded but never applied is skipped from then on.
Migrations are written for an expected starting schema, so do not try to
reach the same result by replaying the whole directory: a successful fresh
install from `schema.sql` is not evidence that an older database has
completed every upgrade step. The repository's schema-drift CI checks that a
pinned historical baseline, upgraded with `migrate.sh`, converges with a
fresh install.

Docker Compose needs none of this: its `db-init` service runs
`migrate.sh up` on every start, and adopts a volume created before the ledger
automatically on its first start.

If `baseline` was given a file that the database had not actually reached,
the files in between are recorded but were never run, and nothing reports it
until a later migration needs what they created. A migration that depends on
an earlier one in that way checks for it first and stops with the name of
the missing file, before changing anything:

```text
ERROR:  This database is missing objects from 20260917_02_memory_followup.sql
HINT:   Apply that file by hand ..., then run `migrate.sh up` again
```

Apply the named file with `psql` as the hint shows, then run
`migrate.sh up` again. To look for other gaps of the same kind, compare the
output of `backend/scripts/schema-fingerprint.sql` on the deployment with the
same script run against a database freshly installed from `schema.sql` at the
same commit; any line that differs is an object the deployment is missing or
has in an older form.

### After the organization-access upgrade: `tabular_review_legacy_shares`

`20260904_02_migrate_legacy_sharing.sql` converts the old roleless
`shared_with` arrays into real access grants. One shape has nowhere to go: a
tabular review that lives INSIDE a project now inherits access from that
project, so a share on the review alone cannot be reproduced without handing
the recipient the whole matter. That migration dropped
`tabular_reviews.shared_with` without recording those recipients.

`20260917_01_organization_access_followup.sql` creates
`public.tabular_review_legacy_shares` as the place those `(review, project,
email)` triples belong, and backfills it only if the `shared_with` column
still exists when it runs. On a deployment that already applied
`20260904_02` the column is gone, so the table lands EMPTY: the recipients
are recoverable only from a pre-upgrade backup. To recover them, restore the
old `shared_with` values into a scratch column named `shared_with` on
`tabular_reviews`, re-run `20260917_01` (it is safe to re-run), then drop the
scratch column. Fresh installs create the table empty and nothing writes it
at runtime. The table carries no foreign keys, so the record survives the
review or project being deleted. It is `service_role`-only; read it with the
service key:

```sql
select l.email, l.project_id, l.tabular_review_id, l.archived_at
from public.tabular_review_legacy_shares l
order by l.archived_at desc;
```

Each row is a person who could see that review before the upgrade and cannot
now. For each one, decide deliberately: grant them access to the project (or
add them to the organization) if they should still have it, and otherwise do
nothing. The table is a record, not a queue — nothing reads it, and rows may
be deleted once every recipient has been dealt with.

Apply the workflow catalog migration before deploying the matching backend
release, then run the dedicated ingestion job from the built backend artifact:

```bash
cd backend
npm run sync:workflows
```

The job resolves `MIKE_WORKFLOWS_REF`, downloads and validates the raw
`Open-Legal-Products/mike-workflows` archive, uploads reference assets to the
configured S3-compatible storage, and transactionally replaces the active
`mike_workflows` catalog. Temporary archive and JSON files are deleted when the
job exits. Run this as a release job before directing traffic to the new
backend; backend startup itself only reads the database. Docker Compose runs
this sequence automatically for local/self-hosted deployments.

## Document parsing resources

Indexing, chat reads, tabular sources, and legacy text precomputation share one
parser process per calling thread. It stays warm between files and recycles
after 200 files or 60 seconds idle, matching #721's worker reuse. Failures and
timeouts also retire it. On POSIX, retirement kills the process group, including
LibreOffice descendants, and removes its temporary directory.

Background jobs share one source-loading slot and wait at most 60 seconds total
for admission and parsing capacity; longer waits defer to Postgres for 30 seconds
without spending retries. Parsing is capped at five minutes, below the ten-minute
claim lease. Inline indexing waits for capacity when the queue runner is disabled.
Interactive requests can download three sources concurrently, matching tabular
row concurrency, and take priority over queued background parses. Background I/O
does not occupy the parser or the interactive admission queue (eight waiters).
Only parsing is serial; its deadline starts when parsing starts, as in #721.
Source downloads from S3-compatible storage abort after
`STORAGE_DOWNLOAD_TIMEOUT_MS` (default 120000), so a stalled read releases its
admission slot instead of holding it indefinitely.
Generic job concurrency does not create more parser slots.

Linux requires `prlimit` (util-linux), installed by Docker and Nixpacks. Missing
`prlimit` fails extraction. Defaults:

| Limit | Setting |
| --- | --- |
| Parser time | `EXTRACTION_TIMEOUT_MS=180000`, capped at 300000 |
| Writable data, including native buffers | `EXTRACTION_MAX_MEMORY_MB=1024` MiB |
| Virtual address space | Data budget + 1024 MiB for runtime reservations |
| Source / returned text | 150 MiB / 16 MiB |

The JS heap keeps the configured memory budget (1024 MiB by default); glibc uses two malloc arenas to
avoid excessive virtual reservations. OS limits apply **per process**, including
conversion children, not to their aggregate usage. Set container/cgroup limits
for the whole service. macOS/Windows retain heap, input/output and time bounds,
but lack the Linux OS-memory guarantee. Decompression is covered by parser
memory/time limits; there is no separate ZIP preflight.

The deadline covers parsing, not storage/database I/O. No new migration is
needed beyond #721's `20261027_01_document_text_failed_jobs.sql`.
`EXTRACTION_ISOLATION=off` bypasses subprocess protection for tests/emergencies.

### The parser's own user, and LibreOffice

The parser and LibreOffice open files from users, the web and Google Drive.
On Linux a process can read the environment of any process running as the same
user from `/proc/<pid>/environ`. `EXTRACTION_USER_ID` names the numeric user
(and group) id the parser and LibreOffice run as instead. Only a backend
running as root can start a process as another user. Drive PDF and DOCX files
use this parser rather than a second child of their own.

This fork's backend image runs as the non-root `node` user (uid 1000). It
creates `mike-parser` (uid 10001) and builds `/opt/mike-soffice-jail`, and it
leaves `EXTRACTION_USER_ID` and `SOFFICE_JAIL_DIR` unset. Setting either on
that user makes extraction fail, or logs a startup warning, because the
process cannot switch user or call `chroot`. LibreOffice still starts with an
environment built from a short allowlist (no Supabase service-role key, no
API-key encryption secret, no provider API keys), a throwaway profile that
refuses linked content, macros and HTTP(S), and a scratch directory that is
removed afterwards. The parser child is built the same way. That copy never
replaces the backend process environment, so the filer, Microsoft, R2 and
Supabase variables stay available to the server. A file that is
not Word, PowerPoint or RTF is not given to LibreOffice.

The Railway service `mike` builds this Dockerfile with the repository root as
its build context, and it has no custom start command, so `USER node` and
`CMD` apply on deploy. `EXTRACTION_USER_ID` and `SOFFICE_JAIL_DIR` are unset
there. `backend/nixpacks.toml` is not the builder for that service.

To confine LibreOffice and run the parser as `mike-parser`, start the
container as root and set `EXTRACTION_USER_ID=10001` and
`SOFFICE_JAIL_DIR=/opt/mike-soffice-jail`. The host must permit `chroot`
(`CAP_SYS_CHROOT`, a Docker default). Without it the backend logs a warning
on the first conversion and runs LibreOffice unconfined, still without the
backend's credentials in its environment.

The backend and worker log a warning at startup when the parser would run as
root, when `EXTRACTION_USER_ID` is not a numeric id other than 0, and when it
is set but the backend is not root.

## Environment

Copy the maintained examples:

```bash
cp backend/.env.example backend/.env
cp frontend/.env.local.example frontend/.env.local
```

Edit both files with the credentials and URLs for your deployment. At runtime,
the frontend server needs only `API_BASE_URL`; browsers call the same-origin
`/api` gateway and receive no Supabase URL, key, or session token. The variable
is not needed while building the frontend.

Use:

- `NODE_ENV=production` so startup enforces HTTPS and secure-cookie invariants
  (the backend Docker image sets this by default; see
  [Running the backend image](#running-the-backend-image));
- the Supabase project URL for backend `SUPABASE_URL`;
- the anon/publishable key for backend `SUPABASE_PUBLISHABLE_KEY`;
- the service-role key for backend `SUPABASE_SECRET_KEY`; and
- the internal Mike backend origin for frontend `API_BASE_URL`.

The backend refuses Supabase's published demo keys in production, and also
outside production when `FRONTEND_URL` or `API_PUBLIC_URL` is not a loopback
address. A hosted Supabase project already has its own keys; use them. For
the bundled Compose Supabase, run `npm run setup:secrets` (see "The bundled
Supabase's JWT secret").

A Compose install that upgrades onto this change is affected as follows:

- `docker-compose.yml` no longer contains a JWT secret or keys. It reads
  `SUPABASE_JWT_SECRET`, `SUPABASE_PUBLISHABLE_KEY` and `SUPABASE_SECRET_KEY`
  from the compose-root `.env`. Until all three belong to this install, the
  `supabase-guard` job stops the database, Auth and the data API from
  starting. Before upgrading, run `npm run setup:secrets`. If you replaced
  the demo secret by editing `docker-compose.yml`, first copy that secret to
  `SUPABASE_JWT_SECRET` in `.env` (see "The bundled Supabase's JWT secret").
- The gateway's public listener (`GATEWAY_PORT`, default 54321) now binds
  `127.0.0.1` instead of every interface. A reverse proxy on the same host
  keeps working. If users open Auth's mailed links or the Google sign-in
  callback at `http://<host>:54321` directly, set
  `GATEWAY_BIND_ADDRESS=0.0.0.0` in the compose-root `.env`, after the step
  above.
- Outside production, the backend now also refuses the published demo keys
  when `FRONTEND_URL` or `API_PUBLIC_URL` is not a loopback address. The
  error is the same `<VARIABLE> is a published Supabase demo key`.
  Development on `localhost` and the Supabase CLI stack are unchanged.

Set backend `API_PUBLIC_URL` to the browser-reachable frontend gateway, including
its `/api` prefix (for example, `https://app.example.com/api`). OAuth providers,
including MCP connectors, must return through that public gateway; never use an
internal container hostname such as `http://backend:3001` for callbacks.

Never expose Supabase session tokens, the service-role key, model-provider
keys, or storage secrets in frontend JavaScript.

Production web auth cookies are `Secure`, `HttpOnly`, `SameSite=Lax`, path `/`,
and use the `__Host-` prefix. Word task-pane cookies additionally use
`SameSite=None` and `Partitioned` so an HTTPS pane embedded in Word on the web
can authenticate without exposing tokens to JavaScript. The add-in serves and
proxies `/api` from one origin; the backend still validates the original
`Origin` header. Terminate TLS at both public origins, and set `FRONTEND_URL`
plus `WORD_ADDIN_URL` to their exact values.

When `WORD_ADDIN_URL` is configured, also set a dedicated, high-entropy
`AUTH_HANDOFF_ENCRYPTION_SECRET`. Google OAuth transfers from its Office dialog
to the task pane using a request-bound, encrypted, single-use database ticket
that expires after two minutes. Apply
`20260825_01_auth_handoff_tickets.sql` before enabling this flow.

The first deployment intentionally signs out sessions created by older builds:
the web app deletes legacy Supabase local/session-storage entries and the Word
add-in deletes legacy OfficeRuntime access/refresh tokens. Users authenticate
once to establish the new cookie; tokens are not copied through JavaScript.

### Object-storage CORS for direct uploads

Mike's upload-session API gives an authenticated browser a short-lived signed
`PUT` URL for one specific staging object. The bucket must therefore allow
browser `PUT` requests from each deployed frontend origin. Configure the
equivalent of this CORS policy in Cloudflare R2, MinIO, RustFS, or the selected
S3-compatible provider:

```json
[
  {
    "AllowedOrigins": ["https://your-mike.example"],
    "AllowedMethods": ["PUT", "HEAD"],
    "AllowedHeaders": ["Content-Type", "x-amz-*"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3600
  }
]
```

List exact trusted origins; do not use `*` for a production deployment. The
signed URL authorizes only its generated object key and expires independently
of the CORS cache.

With Docker Compose, two settings in the compose-root `.env` decide whether
browser uploads work from anywhere other than the machine running the stack:

- `FRONTEND_URL`, `WORD_ADDIN_URL` and `ALLOWED_ORIGINS` decide which origins
  the bundled storage bucket allows: exactly the origins the backend's own
  CORS trusts. On every `docker compose up` the `storage-cors` job runs
  `docker/storage-cors.mjs` in the backend image, with the backend's
  `env_file`s and overrides, through the backend's own origin parser
  (`backend/src/lib/origins.ts`), and `createbucket` installs the result. So
  an extra trusted client listed in `ALLOWED_ORIGINS` (a second hostname, or a
  developer's `http://localhost:3000` against a public deployment) can upload
  as well as call the API, and changing any of them and re-running `up`
  updates the bucket. `FRONTEND_URL` and `WORD_ADDIN_URL` are reduced to their
  `scheme://host[:port]`. If either is not an absolute http(s) URL with a DNS
  or IP host (no scheme, or an underscore host such as `mike_app`), or the
  backend image predates `origins.ts`, the job does not stop the stack: it
  logs a `storage-cors:` line naming the value and installs a policy that
  allows only the loopback development origins (plus any valid ones), so
  uploads from that origin are refused until it is fixed. Read it with
  `docker compose logs storage-cors`.
  An `ALLOWED_ORIGINS` entry must be an exact origin such as
  `https://review.example.com` (no path, lower-case host), because the
  backend matches it byte for byte; any other entry is skipped with a warning
  in the job's log. Outside `NODE_ENV=production` the backend also trusts
  `http://localhost:3000` and `https://localhost:3200` when `FRONTEND_URL` or
  `WORD_ADDIN_URL` is unset, and so does the bucket.
- `R2_PUBLIC_ENDPOINT_URL` is the storage URL the backend signs for browsers.
  It defaults to `http://localhost:${STORAGE_PORT:-9000}`, which is correct
  only when the browser runs on the same machine. For any other host, set it
  to a URL that reaches the storage service from users' browsers: a
  dedicated https host such as `https://storage.mike.example` on the reverse
  proxy in front of Mike, forwarded to `storage:9000` with the `Host` header
  preserved (the signature covers it). Do not use a path on the app's host
  (`https://mike.example/storage`): the URL is signed path-style, so the
  prefix is part of the signature, and a proxy that strips it breaks the
  signature (403) while one that keeps it makes storage look for a bucket
  named `storage` (404). The storage port itself is bound to `127.0.0.1` because it carries the
  default admin credentials; do not publish it directly.

On boot the backend logs a `[storage]` warning when `FRONTEND_URL` is not a
loopback address but the public storage endpoint is loopback, a bare service
name such as `storage`, or `http` under an `https` front end. Each of those
makes every upload fail in the browser with a bare network error.

The backend still verifies the uploaded byte count and
copies accepted bytes to a non-signed, sealed key before queuing processing.
Each file is verified and queued as soon as its individual `PUT` completes;
the remaining files in the same session may continue uploading while the
worker creates documents or document versions from earlier files. Success and
definite transfer failure are both reported through the file's idempotent
completion endpoint. The client retries that control request and then polls the
session, whose status is derived from its file rows; there is no separate
session-wide completion request.

Upload sessions accept at most 50 supported files, 100 MB per file, and 2 GB
in total. Supported types are PDF, Word, Excel, PowerPoint, email messages
(`.eml`, `.msg`) and `.zip` archives. An email is stored as-is with a PDF
rendition for the viewer, and each attachment of a supported type is filed as
its own document beside it. A zip is not kept as a document: every supported
entry becomes a document, with the archive's directories recreated as folders
under the upload target. Both need LibreOffice on the worker for the email
rendition. Users may run multiple independent upload sessions concurrently and,
by default, may create at most 50 sessions per hour. Upload-session mutation,
polling, and hourly creation limits can be overridden with the
`RATE_LIMIT_UPLOAD_SESSION_*` environment variables documented in
`backend/.env.example`; missing or invalid values use the documented defaults.
Sessions that update the same mutable document version remain mutually
exclusive. Sessions
expire after 30 minutes, extended by a further 30 minutes each time a file
completes so a slow batch is not destroyed mid-upload, up to four hours from
creation; individual signed URLs expire after 15 minutes and can
be refreshed while the session is pending. These limits are enforced atomically
in PostgreSQL, not only in the browser.

The Express process also runs a durable upload-processing pool. By default,
each backend replica claims up to 8 jobs concurrently while PostgreSQL limits
each user to two active jobs across all replicas. Override these defaults with
`UPLOAD_PROCESSING_CONCURRENCY` (capped at 64) and
`UPLOAD_PROCESSING_MAX_RUNNING_PER_USER`; every claim loop polls the database,
so raising the pool raises idle query load in proportion. Workers claim jobs
with database leases, retry a failed file up to three times, and clean expired,
cancelled, and terminally failed temporary objects. A single document
conversion is killed after `UPLOAD_CONVERT_TIMEOUT_MS` (default 120000, clamped
to 10000-600000) and a worker stops renewing its lease after
`UPLOAD_JOB_WALL_CLOCK_MS` (default 900000, clamped to 60000-3600000) so a
wedged job is recovered by another worker instead of holding its slot. Terminal session metadata is retained
for seven days so clients can inspect outcomes, then deleted in bounded cleanup
batches.
Deployments must therefore run `backend/src/index.ts`
(the normal `npm start` entry point), rather than importing the Express app
without starting its worker.

Model-provider keys can be configured globally in `backend/.env` or per user
under **Settings > API Keys**. CourtListener tokens are never read from
`backend/.env`: each user saves their own under **Settings > Connectors**, or an
organization admin saves one for its members; see
[CourtListener](courtlistener.md). In a user's Personal workspace, a personal
key takes precedence over the matching globally configured key; removing the
personal key restores the global key as the fallback. Work in an organization
never uses personal keys: it runs on the organization's key for a provider,
and otherwise on the globally configured key. `EXA_API_KEY` is server-only
(there is no per-user Exa setting) and is used only as a fallback after an
official host blocks a direct download.

### The bundled Supabase's JWT secret

The Compose stack's Postgres, Auth and data API (PostgREST) trust every JWT
signed with `SUPABASE_JWT_SECRET`. The backend's two Supabase keys are such
JWTs:

- `SUPABASE_PUBLISHABLE_KEY` carries the `anon` role.
- `SUPABASE_SECRET_KEY` carries `service_role`, which bypasses row-level
  security and may use Auth's admin API.

Anyone who knows the secret can sign a `service_role` token. The gateway
passes `/rest/v1` and `/auth/v1` through to those services, so each install
needs a secret nobody else has. The only services given it are the
database, Auth, the data API and `supabase-guard`. No Mike service reads it.

`npm run setup:secrets` writes all three values to the compose-root `.env`:
a random 64-character secret, and both keys signed with it (HS256, valid for
ten years). As with the other secrets, it fills in only values that are
missing, empty, or one of Supabase's published demo values, and never
changes a secret that is already set. Two cases differ:

- If you set your own `SUPABASE_JWT_SECRET`, it signs any missing key with
  that secret. Write it on one line, unquoted or in plain quotes, using only
  letters, digits and `._~+/=:@%-`. Compose reads `#`, `$` and escapes
  differently from the script, so it refuses to sign with any other value.
- If a key is set to a non-demo value and there is no secret, it changes
  nothing and stops with a message naming `SUPABASE_JWT_SECRET`. Set it to
  the secret that signed the key, or delete both keys to start over.

Before the database, Auth or the data API starts, the `supabase-guard` job
checks four things:

- the secret is set;
- it is at least 32 characters long;
- it is not Supabase's published demo secret;
- it signed both keys, each with its own role.

If a check fails, `docker compose up` stops with `service "supabase-guard"
didn't complete successfully`, and `docker compose logs supabase-guard`
names the variable at fault, never its value. The job runs without network
access or `env_file`.

An install that previously put its own secret in `docker-compose.yml` and
the keys in the compose-root `.env` can upgrade without signing anyone out:

1. Copy the secret to `SUPABASE_JWT_SECRET` in that `.env`.
2. Discard the local edits with `git checkout docker-compose.yml`.
3. Update the checkout and run `docker compose up -d`.

The keys stay valid. An install still on the demo values needs
`npm run setup:secrets` and then `docker compose up -d`.

To rotate the secret, delete all three values, run `npm run setup:secrets`,
then run `docker compose up -d`. That recreates every service that reads
them. Access tokens signed with the old secret stop validating, so users may
have to sign in again. Stored data is unaffected.

The gateway's public listener binds `127.0.0.1` unless
`GATEWAY_BIND_ADDRESS` in the compose-root `.env` says otherwise. Browsers
reach it for Auth's mailed confirmation, email-change and password-reset
links and for the Google sign-in callback, which Auth builds from
`SUPABASE_PUBLIC_URL`. When users open Mike from other machines, either:

- point `SUPABASE_PUBLIC_URL` at an https host on your reverse proxy that
  forwards to `127.0.0.1:54321`; or
- set `GATEWAY_BIND_ADDRESS` to `0.0.0.0`, or to one interface's address, to
  publish the port itself.

Whichever you choose, the backend refuses the published demo keys whenever
`FRONTEND_URL` or `API_PUBLIC_URL` is not a loopback address.

### Error tracking

Error reports are sent to the Mike project's own Sentry by default, so the
maintainers can fix failures encountered by forks and self-hosted installs.
Before network transmission, every runtime rebuilds reports from an explicit
allowlist: code locations and line numbers, controlled operation labels,
HTTP method/status and normalized routes, validated correlation IDs, release,
and environment. Client document filenames, document text, raw error and
console messages, request URLs/queries/headers/bodies, user identities, and
breadcrumbs are excluded. Automatic sessions, replay, attachments, traces,
and other non-error payloads are blocked. The same boundary applies to
community and official installations. See the [observability guide](observability.md)
for the exact policy, source-map behavior, and limitations.
To opt out, set `SENTRY_DISABLED=true`
(`REACT_APP_SENTRY_DISABLED=true` for the add-in build). The web image's
`NEXT_PUBLIC_SENTRY_DISABLED` is a default for the server and browser tunnel;
an explicit runtime `SENTRY_DISABLED` overrides it. To use your own Sentry
instead, set the matching `*_SENTRY_DSN`.

For the compose stack that is `SENTRY_DISABLED=true` in the root `.env`
(the backend reads it through `env_file`; the Next server receives it from
compose and applies it to the browser's reports as well, which all pass
through it). It therefore works for the published images without a rebuild.
To report to your own Sentry instead, set `SENTRY_DSN` (backend) and
`FRONTEND_SENTRY_DSN` (web app; the Next server forwards browser reports
there at runtime). What is reported, what is scrubbed, and how to verify are
in [observability.md](observability.md).

Default reporting assumes an install runs built code. Run the built backend
(`node dist/index.js` or `npm start`) and the web app with `next start` under
`NODE_ENV=production`. A backend run from its TypeScript source (`tsx
src/index.ts`, `bun src/index.ts`, under pm2, systemd or anything else) is a
development build and does not report unless `SENTRY_DSN` is set or
`SENTRY_SOURCE_RUN_IS_INSTALL=true` declares it an install (it then reports
like the compiled image: Mike project by default, `environment=self-hosted`,
`build_mode=production`). `next start`
keeps an exported `NODE_ENV=development` (the root `.env.example` ships one),
and the web app then counts as a development build and turns its reporting
off. The web image sets `NODE_ENV=production`, so this only affects a
non-Docker frontend started from that env.

## Authentication email

Supabase Auth sends signup, invite, email-change, and password-recovery
messages. An organization invitation asks Auth to send its invite email when
the address does not already have a confirmed account. Configure production
SMTP in the Supabase dashboard; Mike does not require a Resend API key for
these messages.

In **Authentication > URL Configuration**, set the Site URL to the deployed
frontend origin and add that origin's `/auth/callback` URL to the redirect
allow list. For example:

```text
https://your-mike.example/auth/callback
```

Enable email confirmation for production signups. Keep secure email change
enabled so Supabase requires confirmation from both the current and proposed
addresses. Set the minimum password length to 10; this applies when passwords
are created or changed and does not invalidate existing shorter passwords. The
same callback handles signup confirmation, confirmed email
changes, and password-recovery links before sending the user to the appropriate
Mike page.

Review the Supabase email templates after changing the public Site URL, and
test every link against the deployed frontend before inviting users. Existing
deployments must also apply the latest migration so confirmed email changes are
mirrored into `user_profiles`.

## Google authentication

Create a **Web application** OAuth client in Google Auth Platform. Its
authorized redirect URI is the Supabase Auth callback shown on the Google
provider page, not Mike's frontend callback. For hosted Supabase it normally
has this form:

```text
https://<project-ref>.supabase.co/auth/v1/callback
```

Enable Google under **Supabase > Authentication > Providers**, then enter the
Google client ID and secret. In **Authentication > URL Configuration**, allow
both deployed Mike clients:

```text
https://your-mike.example/auth/callback
https://your-word-addin.example/oauth-dialog.html
```

The Word add-in completes authentication in an Office Dialog. The dialog gives
the task pane only an opaque, short-lived, single-use handoff ticket. The task
pane redeems it through the same-origin add-in proxy, and the backend writes its
HttpOnly cookie. No Supabase access or refresh token enters add-in JavaScript or
OfficeRuntime storage. The add-in also does not retain Google's provider access
token or request Google Drive or Gmail access.

## Microsoft login and Outlook drafts

Mike can use the Supabase Azure provider as a login type and, with
`Mail.ReadWrite`, stage review-only Outlook drafts in the signed-in user's
mailbox. This is separate from SAML SSO and from the Attune filer's app-only
Graph identity used for Zoho/SharePoint matter sync.

Register an Entra app (not the filer daemon). Request delegated
`openid`, `profile`, `email`, `offline_access`, `User.Read`, and
`Mail.ReadWrite`. Do not request `Mail.Send`. The redirect URI is the
Supabase Auth callback (`https://<project>.supabase.co/auth/v1/callback`).
Enable the Azure provider in the Supabase Auth dashboard with that client
id and secret, grant admin consent in the tenant that will use mail, and
turn on automatic identity linking on matching email so an existing
password or Google user is not given a second Mike account. Add every
production web origin's `/auth/callback` to the Auth redirect allow list
(the Vercel alias and the `*.vercel.app` project host). If GoTrue falls
back to the Site URL with `?code=`, the app now forwards that code to
`/auth/callback` instead of dropping it on the home redirect.

Backend environment:

```
MICROSOFT_OAUTH_ENABLED=true
MICROSOFT_OAUTH_CLIENT_ID=
MICROSOFT_OAUTH_CLIENT_SECRET=
```

`MICROSOFT_OAUTH_ENABLED` fails closed unless it is exactly `true`. The
client id and secret must match the Supabase Azure provider so Mike can
refresh Graph tokens after the Supabase session no longer carries
`provider_refresh_token`. Encrypted tokens live in `user_microsoft_tokens`
and are service-role only. Migration `20260921_06` is applied on Libris
Colleague (`gttnqqwqoirwbvalqfce`). The login button still needs the Azure
provider enabled in that project's Supabase Auth dashboard.

See [Microsoft login and Outlook draft staging](integrations/microsoft-outlook-drafts.md).

## Enterprise SSO (SAML)

Self-hosted Mike can use SAML providers registered in Supabase Auth (GoTrue),
including Okta, Microsoft Entra ID, and Google Workspace SAML. The login page
offers an SSO entry point; the backend permits the flow only when SSO is
enabled. The existing email/password and Google methods remain available; this
feature does not enforce SSO-only access.

### Configure GoTrue

For the Compose GoTrue service, uncomment the SAML environment entries in
`docker-compose.yml`. Set `GOTRUE_SAML_ENABLED=true`, provide
`GOTRUE_SAML_PRIVATE_KEY`, and set `GOTRUE_SAML_EXTERNAL_URL` to the public Auth
base URL, for example `https://auth.example.com/auth/v1`. The `/auth/v1` suffix
is required behind the Compose gateway: GoTrue appends `/sso/saml/acs` and
`/sso/saml/metadata` to this base. Keep `SUPABASE_PUBLIC_URL` as the gateway
origin. Configure these values in the root Compose `.env` or shell environment;
`backend/.env` is loaded by the backend service, not the Auth service.

The pinned GoTrue version expects a standard base64-encoded **PKCS#1 DER RSA
private key** (at least 2048 bits), not PEM or PKCS#8. With OpenSSL 3:

```bash
umask 077
openssl genrsa -traditional -out saml-private.pem 2048
openssl rsa -in saml-private.pem -traditional -outform DER -out saml-private.der
openssl base64 -A -in saml-private.der -out saml-private.base64
```

Put the base64 file's contents in `GOTRUE_SAML_PRIVATE_KEY` using your deployment
secret store. Keep the key stable across restarts and replicas; rotating it
requires updating the IdP's trust configuration. Keep all key files outside the
repository. Restart the Auth service after configuring SAML.

In GoTrue, set `GOTRUE_SITE_URL` to the deployed frontend origin and restrict
`GOTRUE_URI_ALLOW_LIST` to the frontend's `/auth/callback` URL (plus existing
required callbacks). Replace the permissive local Compose allowlist for a
public deployment. For hosted Supabase, use its SAML provider setup and URL
configuration instead of configuring GoTrue container variables.

### Register an identity provider

Import the service provider metadata from:

```text
https://auth.example.com/auth/v1/sso/saml/metadata
```

Use its entity ID/audience and assertion consumer service (ACS) URL in your
IdP. The ACS is `https://auth.example.com/auth/v1/sso/saml/acs`, not Mike's
frontend callback. Configure the IdP to supply an email attribute and assign
the intended users or groups to the application.

For example, create a SAML 2.0 application in Okta, set its Single sign-on URL
to the ACS and Audience URI to the metadata entity ID, and add an `email`
attribute containing the user's email. Obtain the IdP metadata URL. Entra ID
enterprise applications and Google Workspace custom SAML applications use the
same service provider metadata; export their IdP metadata XML if they do not
provide a publicly fetchable HTTPS metadata URL.

Register the provider through GoTrue's admin API from a trusted administrative
machine. Replace these placeholders; the bearer token must be an administrative
`service_role` JWT, never a browser credential:

```bash
curl --fail-with-body --request POST \
  'https://auth.example.com/auth/v1/admin/sso/providers' \
  --header 'Authorization: Bearer <SERVICE_ROLE_JWT>' \
  --header 'apikey: <SERVICE_ROLE_JWT>' \
  --header 'Content-Type: application/json' \
  --data '{
    "type": "saml",
    "metadata_url": "https://idp.example.com/app/metadata",
    "domains": ["example.com"],
    "attribute_mapping": {"keys": {"email": {"name": "email"}}}
  }'
```

Use `metadata_xml` instead of `metadata_url` when importing XML. Match the
attribute mapping to the IdP's actual attribute name. The `domains` field maps
an exact domain to this provider; add all domains your users will enter. List
providers with `GET /auth/v1/admin/sso/providers`; use
`PUT /auth/v1/admin/sso/providers/<provider-id>` to update an existing provider
instead of repeating creation. Keep admin access restricted.

### Enable Mike and verify sign-in

Set these in `backend/.env` (or the backend service environment), then restart
the backend. No frontend rebuild is needed:

```dotenv
SSO_ENABLED=true
SSO_ALLOWED_DOMAINS=example.com
```

`SSO_ENABLED` defaults to false and enables only with `true` (case-insensitive).
The SSO screen asks for a company email and uses its normalized domain to find
the matching provider; the email itself is not sent to GoTrue during provider
discovery. `SSO_ALLOWED_DOMAINS` is an optional comma-separated list of exact
domains. Use DNS names, or punycode for international domains, without URLs or
wildcards. Invalid domain settings fail closed. Omitting the allowlist permits
any domain registered in GoTrue.
The allowlist controls Mike's sign-in initiation, not account authorization or
direct access to GoTrue; enforce membership and access policy at the IdP and
Auth service.

Mike calls GoTrue's `/sso` API using the server-side Supabase SDK, which sends
`skip_http_redirect: true` and a PKCE challenge. After IdP authentication,
GoTrue redirects to Mike's existing `/auth/callback`; the backend exchanges
the code using its HttpOnly verifier cookie and establishes the normal session.
Start sign-in from Mike in the same browser; IdP-initiated flows are outside
this integration. The Word add-in's existing authentication remains unchanged.

Before inviting users, verify the metadata contains the public ACS URL, try
both an assigned and an unassigned IdP user, confirm return to onboarding or
the app, and confirm logout and an unapproved domain behave as expected. SAML
identities can be separate accounts from existing email/Google identities; do
not assume matching emails link accounts or transfer project access.

Cloudflare Access or IAP in front of Mike is complementary perimeter access
control. It does not establish Mike's Supabase session and is not a substitute
for this SAML integration. Ensure the IdP/browser can reach the required SAML
endpoints through any perimeter controls.

References: [Supabase signInWithSSO](https://supabase.com/docs/reference/javascript/auth-signinwithsso),
[GoTrue SSO API](https://github.com/supabase/auth/blob/v2.189.0/internal/api/sso.go),
[SAML configuration](https://github.com/supabase/auth/blob/v2.189.0/internal/conf/saml.go),
and [provider administration](https://github.com/supabase/auth/blob/v2.189.0/internal/api/ssoadmin.go).

## Install and run

### Running the published images

Every push to `main` and every `v*` tag builds the backend and web-app images
once in CI and publishes them to GitHub Container Registry
(`.github/workflows/publish-images.yml`):

| Image | Tags |
| --- | --- |
| `ghcr.io/open-legal-products/mike-backend` | `<version>`, `latest` (releases); `<version>-dev.<run>`, `main` (every commit on main) |
| `ghcr.io/open-legal-products/mike-frontend` | same |

Pin a version in the compose-root `.env` and pull instead of building. The
default tag is the version in `/VERSION` of the checkout you run compose from,
so images and the database migrations they apply always belong together:

```bash
MIKE_IMAGE_TAG=2.1.0
docker compose pull
docker compose up --no-build -d
```

What you get that a local build does not: Sentry source maps for exactly
these bundles, so browser errors are readable, and the release
`mike@<version>+<sha12>` on every event (see
[observability.md](observability.md#releases)). `latest` and `main` are
convenience tags for trying things out; production deployments pin a version,
and a published version is never rebuilt (a fix is a new patch version).
`docker compose up --build` still builds from the checkout for development and
for anyone who patches the code; those images report as `mike@0.0.0...` unless
you pass `MIKE_VERSION` and `GIT_SHA`. A local build reuses whatever
`node:22-slim` Docker has cached, and an old cached base can be older than
the Node 22.19 the images need; run `docker compose build --pull` before `up` to
refresh it. The backend image
refuses a too-old base at `npm ci` (`EBADENGINE` / `notsup`) rather than
building an image that crashes at boot. The Word add-in image is not published:
its production build bakes in the deployment's web-app URL, so build it as
described under [Building the Word add-in image](#building-the-word-add-in-image).

`db-init` (schema and migrations) runs from the backend image rather than from
files in the checkout, so pulling a newer image and running `docker compose up`
applies that image's migrations. Forks publish to their own namespace: set
`MIKE_IMAGE_REPO=ghcr.io/<owner>` to run a fork's images. Only `linux/amd64`
is published; other architectures build from source. Disconnected sites can
`docker pull` by digest on a connected machine, `docker save`/`docker load`,
and run with `SENTRY_DISABLED=true`.

Install dependencies:

```bash
npm install --prefix backend
npm install --prefix frontend
npm install --prefix word-addin
```

For development, start the packages in separate terminals:

```bash
npm run dev --prefix backend
```

```bash
npm run dev --prefix frontend
```

For production, build both packages and run their `start` scripts through your
process manager or deployment platform:

```bash
npm run build --prefix backend
npm run build --prefix frontend
```

If port 3001 (or `PORT`) is already taken, for example by the Docker Compose
backend, the backend reports the bind failure and exits instead of starting
without a listener.

### Running the backend image

The backend image sets `NODE_ENV=production`, so it refuses to start unless
`FRONTEND_URL` and `API_PUBLIC_URL` are set to `https` URLs (and
`WORD_ADDIN_URL`, when set, is too). That default is deliberate: an image
deployed without `NODE_ENV` must not quietly issue non-`Secure` cookies.
Docker Compose overrides it with `NODE_ENV=development` and local `http` URLs,
which is why `docker compose up` works without TLS.

The image contains no `.env` file. Pass the backend environment explicitly:

```bash
docker build -t mike-backend -f backend/Dockerfile .
docker run --rm -p 3001:3001 --env-file backend/.env \
  -e NODE_ENV=production \
  -e FRONTEND_URL=https://app.example.com \
  -e API_PUBLIC_URL=https://app.example.com/api \
  mike-backend
```

To try the image on your own machine over plain `http`, pass
`-e NODE_ENV=development` with `http://localhost` URLs instead. When required
settings are missing, the fatal startup message lists each variable and
repeats this choice.

### Building the Word add-in image

The repository includes Dockerfiles for the backend, frontend, and Word add-in.
The add-in image is not published (see "Running the published images"): its
production build bakes the deployment's public URLs into the static bundle, so
build it yourself, with its private backend origin supplied only at runtime.
Pass `MIKE_VERSION=$(cat VERSION)` and `GIT_SHA=$(git rev-parse HEAD)` as
build arguments too so its Sentry events carry the same release as the images
it runs beside ([observability.md](observability.md#releases)):

```bash
docker build -t mike-word-addin \
  --build-arg REACT_APP_WEB_APP_URL=https://app.example.com \
  --build-arg WORD_ADDIN_PUBLIC_URL=https://word.example.com \
  -f word-addin/Dockerfile .
docker run --rm -p 3200:3200 \
  -e WORD_ADDIN_BACKEND_ORIGIN=http://backend:3001 \
  mike-word-addin
```

Put an HTTPS ingress or reverse proxy in front of port 3200. The included host
serves `dist/` and streams `/api/*` to the backend while preserving cookies,
`Set-Cookie`, `Origin`, request bodies, and SSE responses.

## Background jobs and Redis

Mike runs durable background jobs (document conversion, tabular extraction,
audit recording, account deletion, storage cleanup, export builds) through one
of two interchangeable transports:

- **With Redis** (`REDIS_URL` set): jobs are delivered instantly through
  BullMQ, and tabular reviews stream live progress over Redis pub/sub. The
  bundled Docker Compose stack ships a Redis service and enables this by
  default for new installs.
- **Without Redis**: the same jobs run through a Postgres-backed queue
  (`db_jobs`, created by the schema/migrations) with a polling worker. No
  extra infrastructure is required — an existing deployment that upgrades in
  place keeps working with no configuration changes and no Redis. Progress
  streaming falls back to short database polls.

The transport is selected automatically; `QUEUE_DRIVER=postgres` forces the
database queue even when `REDIS_URL` is set.

By default, workers run in a worker thread inside the backend process, so no
extra process management is needed. To run them on separate hardware, start
`node dist/worker.js` (any number of instances — work is partitioned safely)
and set `WORKERS_MODE=none` on the API process. The compose file contains a
commented `worker` service demonstrating this.

### Document lifecycle migration

Apply `20260914_01_document_lifecycle.sql` before deploying the backend that uses
its version RPCs. Fresh installs include it in `backend/schema.sql`;
`backend/scripts/migrate.sh up` and Compose's `db-init` service apply it
during upgrades. Do not remove pending
`document.cleanup` jobs: they retain the object keys needed to finish erasure.
The migration makes both queue claim paths recover failed cleanup jobs, including
ones rejected by an older worker during rollout, and exhausted stale claims.
Keep failed cleanup rows as well as pending ones; upgraded workers reclaim them.

Backend and frontend Docker build contexts are now the repository root, so both
can compile against `packages/contracts`. For a manual backend image build use
`docker build -f backend/Dockerfile -t mike-backend .` from the root.

Each image reads only what its Dockerfile copies: the frontend image contains
`frontend/`, `packages/contracts`, `packages/ui` and `packages/client`; the
add-in image holds `word-addin/`, the same three packages and
`frontend/public/icons`, which its bundle includes. In the frontend image
`next build` type-checks `frontend/tsconfig.build.json`, which excludes test
files, so test fixtures and sibling applications never become build inputs. CI builds all three
images on every pull request (`.github/workflows/docker-images.yml`), so a
source change that reaches outside a build context fails before merge instead
of on the next fresh install.

## Deployment safety

- Generate unique, high-entropy signing and encryption secrets.
- Use production Supabase credentials rather than the local demo values.
- Keep backend secrets out of `NEXT_PUBLIC_*` variables.
- Configure spending limits for model-provider keys where supported.
- Confirm LibreOffice is available to the backend and worker if document
  conversion is enabled. The backend Docker image and `backend/nixpacks.toml`
  install it; elsewhere the backend looks on `PATH`, in the usual Linux
  locations, and in `/Applications/LibreOffice.app` on macOS. Set
  `SOFFICE_BINARY_PATH` to the `soffice` executable for any other location.
  Without it, Word and presentation uploads are kept without a PDF rendition
  and the worker logs `conversion_unavailable` once per upload.
- Confirm the backend can reach the object store with the configured `R2_*`
  credentials before accepting uploads. When it cannot, completing an upload
  answers 503 and the server log names the failing storage operation and the
  store's own error (for example `ECONNREFUSED`, `InvalidAccessKeyId`, or
  `NoSuchBucket`); clean-up deletes of temporary upload objects are reported
  once per upload as warnings.
- Review storage, logging, retention, and deletion behavior before processing
  confidential documents.

See [Safe local testing](safe-local-testing.md), the [security policy](../SECURITY.md),
and [Troubleshooting](troubleshooting.md) for related guidance.
