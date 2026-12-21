# Shared by scripts/e2e-local-stack.sh, scripts/generate-secrets.sh and their
# test. Source it; do not run it.
#
# set_kv rewrites one KEY=value line in an env file (or appends it).
# fill_placeholder_secrets gives a local checkout the throwaway secrets CI
# uses (.github/workflows/e2e.yml) wherever the file still carries the
# template placeholder or no value at all; runtimeConfig.ts refuses the
# placeholders at boot. A real value already in the file is left alone.
#
# Both functions are safe under `set -euo pipefail`: a key that is absent
# from the file is the normal first-run case, not an error.

set_kv() {
    local file=$1 key=$2 value=$3
    if grep -q "^${key}=" "$file" 2>/dev/null; then
        awk -v k="$key" -v v="$value" \
            'index($0, k"=") == 1 { print k "=" v; next } { print }' \
            "$file" >"$file.tmp" && mv "$file.tmp" "$file"
    else
        echo "${key}=${value}" >>"$file"
    fi
}

# Last value of KEY in FILE, or empty when the key is missing. grep exits 1
# on no match; with pipefail that status would otherwise reach the caller's
# `set -e` and abort the script before the fallback is written. An optional
# `export` prefix and a single pair of surrounding quotes are stripped so a
# plainly quoted operator secret signs the same value Compose loads.
env_value() {
    local file=$1 key=$2 line value
    line=$({ grep -E "^[[:space:]]*(export[[:space:]]+)?${key}=" "$file" 2>/dev/null || true; } | tail -1)
    [ -n "$line" ] || return 0
    value=${line#*=}
    value=${value%$'\r'}
    if [[ "$value" =~ ^\"(.*)\"$ ]] || [[ "$value" =~ ^\'(.*)\'$ ]]; then
        value=${BASH_REMATCH[1]}
    fi
    printf '%s\n' "$value"
}

fill_placeholder_secrets() {
    local file=$1
    local pair key rest placeholder local_value current
    for pair in \
        "DOWNLOAD_SIGNING_SECRET=replace-with-a-random-32-byte-hex-string=ci-download-signing-secret-0123456789abcdef" \
        "USER_API_KEYS_ENCRYPTION_SECRET=your-long-random-secret=ci-user-api-keys-encryption-secret-0123456789abcdef"; do
        key=${pair%%=*}; rest=${pair#*=}; placeholder=${rest%%=*}; local_value=${rest#*=}
        current=$(env_value "$file" "$key")
        if [ -z "$current" ] || [ "$current" = "$placeholder" ]; then
            set_kv "$file" "$key" "$local_value"
        fi
    done
}

# The secrets the backend refuses to start without, each with the
# backend/.env.example placeholder it rejects.
REQUIRED_SECRET_PLACEHOLDERS=(
    "DOWNLOAD_SIGNING_SECRET=replace-with-a-random-32-byte-hex-string"
    "USER_API_KEYS_ENCRYPTION_SECRET=your-long-random-secret"
)

# Succeeds when the value of KEY in FILE is missing, empty or still PLACEHOLDER.
secret_unset() {
    local file=$1 key=$2 placeholder=$3 current
    current=$(env_value "$file" "$key")
    [ -z "$current" ] || [ "$current" = "$placeholder" ]
}

generate_secrets() {
    local file=$1
    local pair key value
    for pair in "${REQUIRED_SECRET_PLACEHOLDERS[@]}"; do
        key=${pair%%=*}
        if secret_unset "$file" "$key" "${pair#*=}"; then
            value=$(openssl rand -hex 32) || return 1
            set_kv "$file" "$key" "$value"
            echo "$key: generated"
        else
            echo "$key: already set, left alone"
        fi
    done
}

# The bundled Supabase's JWT secret and the two keys signed with it, which
# docker-compose.yml reads from the compose-root .env. Postgres, Auth and
# PostgREST accept any token signed with the secret, so each install needs
# its own: Supabase's published demo secret and the demo keys signed with it
# count as unset and are replaced. A key already set to anything else is left
# alone (docker/supabase-guard.mjs checks at start that the secret signed
# it). No secret is generated under keys that are already set, because
# they would stop working: the operator is told to supply the one that
# signed them. Keys are signed by supabase-keys.mjs with Node, which receives
# the secret in its environment, never on its command line.
SUPABASE_DEMO_JWT_SECRET=super-secret-jwt-token-with-at-least-32-characters-long
# KEY=role=the published demo key for that role.
SUPABASE_DEMO_KEYS=(
    "SUPABASE_PUBLISHABLE_KEY=anon=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0"
    "SUPABASE_SECRET_KEY=service_role=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU"
)
SUPABASE_KEYS_SCRIPT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/supabase-keys.mjs"

# Whether FILE assigns SUPABASE_JWT_SECRET so that Compose and env_value read
# the same value: on one line, unquoted or plainly quoted, of characters
# neither treats specially. Compose keeps a `#` with no blank before it,
# expands `$`, and decodes escapes in double quotes; a key signed with what
# this script reads would fail the guard.
supabase_secret_plain() {
    local file=$1 line re
    local safe='[A-Za-z0-9._~+/=:@%-]+'
    line=$(grep -E "^[[:space:]]*(export[[:space:]]+)?SUPABASE_JWT_SECRET=" "$file" 2>/dev/null | tail -1) || true
    [ -n "$line" ] || return 1
    line=${line%$'\r'}
    re="^[[:space:]]*(export[[:space:]]+)?SUPABASE_JWT_SECRET=('${safe}'|\"${safe}\"|${safe})[[:space:]]*\$"
    [[ $line =~ $re ]]
}

generate_supabase_keys() {
    local file=$1
    local entry key rest role demo secret value set_keys=""
    for entry in "${SUPABASE_DEMO_KEYS[@]}"; do
        key=${entry%%=*}
        rest=${entry#*=}
        secret_unset "$file" "$key" "${rest#*=}" || set_keys="$set_keys $key"
    done
    if secret_unset "$file" SUPABASE_JWT_SECRET "$SUPABASE_DEMO_JWT_SECRET"; then
        if [ -n "$set_keys" ]; then
            echo "SUPABASE_JWT_SECRET: not generated, because${set_keys} is already set and would stop working. Set SUPABASE_JWT_SECRET in $file to the secret that signed it (docs/deployment.md, \"The bundled Supabase's JWT secret\")." >&2
            return 1
        fi
        value=$(openssl rand -hex 32) || return 1
        set_kv "$file" SUPABASE_JWT_SECRET "$value"
        echo "SUPABASE_JWT_SECRET: generated"
    else
        echo "SUPABASE_JWT_SECRET: already set, left alone"
    fi
    secret=$(env_value "$file" SUPABASE_JWT_SECRET)
    for entry in "${SUPABASE_DEMO_KEYS[@]}"; do
        key=${entry%%=*}
        rest=${entry#*=}
        role=${rest%%=*}
        demo=${rest#*=}
        if ! secret_unset "$file" "$key" "$demo"; then
            echo "$key: already set, left alone"
            continue
        fi
        if ! command -v node >/dev/null 2>&1; then
            echo "Node.js is required to sign $key" >&2
            return 1
        fi
        if ! supabase_secret_plain "$file"; then
            echo "$key: not generated, because Compose may read SUPABASE_JWT_SECRET in $file differently from this script. Write it on one line as SUPABASE_JWT_SECRET=<value>, using only letters, digits and . _ ~ + / = : @ % - (openssl rand -hex 32 prints one), then run this again." >&2
            return 1
        fi
        value=$(SUPABASE_JWT_SECRET=$secret node "$SUPABASE_KEYS_SCRIPT" "$role") || return 1
        set_kv "$file" "$key" "$value"
        echo "$key: generated"
    done
}
