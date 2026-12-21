#!/usr/bin/env bash
# Regression test for scripts/lib/local-secrets.sh and
# scripts/generate-secrets.sh. No Docker needed; where `docker compose` is
# installed, the Supabase checks also compare against what Compose loads.
#
#   bash scripts/local-secrets.test.sh
#
# The e2e setup script runs under `set -euo pipefail`. Filling the throwaway
# secrets must not abort when an existing backend/.env lacks one of the keys
# (grep exits 1 on no match), must replace the template placeholders, and
# must keep a real value.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=lib/local-secrets.sh
. "$ROOT/scripts/lib/local-secrets.sh"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/local-secrets-test.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }
value_of() { env_value "$WORK/.env" "$1"; }

# 1. An existing .env without either key: the script must survive and fill both.
printf 'SUPABASE_URL=http://127.0.0.1:54321\n' >"$WORK/.env"
fill_placeholder_secrets "$WORK/.env"
[ "$(value_of DOWNLOAD_SIGNING_SECRET)" = "ci-download-signing-secret-0123456789abcdef" ] \
    || fail "missing DOWNLOAD_SIGNING_SECRET was not filled"
[ "$(value_of USER_API_KEYS_ENCRYPTION_SECRET)" = "ci-user-api-keys-encryption-secret-0123456789abcdef" ] \
    || fail "missing USER_API_KEYS_ENCRYPTION_SECRET was not filled"
[ "$(value_of SUPABASE_URL)" = "http://127.0.0.1:54321" ] || fail "unrelated line was changed"

# 2. The template placeholders are replaced in place.
printf 'DOWNLOAD_SIGNING_SECRET=replace-with-a-random-32-byte-hex-string\nUSER_API_KEYS_ENCRYPTION_SECRET=your-long-random-secret\n' >"$WORK/.env"
fill_placeholder_secrets "$WORK/.env"
[ "$(value_of DOWNLOAD_SIGNING_SECRET)" = "ci-download-signing-secret-0123456789abcdef" ] \
    || fail "placeholder DOWNLOAD_SIGNING_SECRET was not replaced"
[ "$(grep -c '^DOWNLOAD_SIGNING_SECRET=' "$WORK/.env")" = "1" ] || fail "placeholder was appended instead of replaced"

# 3. A real value is kept, and an empty assignment counts as missing.
printf 'DOWNLOAD_SIGNING_SECRET=operator-set-value-left-alone\nUSER_API_KEYS_ENCRYPTION_SECRET=\n' >"$WORK/.env"
fill_placeholder_secrets "$WORK/.env"
[ "$(value_of DOWNLOAD_SIGNING_SECRET)" = "operator-set-value-left-alone" ] \
    || fail "a real DOWNLOAD_SIGNING_SECRET was overwritten"
[ "$(value_of USER_API_KEYS_ENCRYPTION_SECRET)" = "ci-user-api-keys-encryption-secret-0123456789abcdef" ] \
    || fail "empty USER_API_KEYS_ENCRYPTION_SECRET was not filled"

# 4. generate-secrets.sh fills missing backend secrets and leaves a real one.
KEEP=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
printf 'DOWNLOAD_SIGNING_SECRET=%s\nUSER_API_KEYS_ENCRYPTION_SECRET=your-long-random-secret\n' "$KEEP" >"$WORK/backend.env"
bash "$ROOT/scripts/generate-secrets.sh" "$WORK/backend.env" >/dev/null
[ "$(env_value "$WORK/backend.env" DOWNLOAD_SIGNING_SECRET)" = "$KEEP" ] \
    || fail "generate-secrets.sh replaced an operator DOWNLOAD_SIGNING_SECRET"
generated=$(env_value "$WORK/backend.env" USER_API_KEYS_ENCRYPTION_SECRET)
[[ "$generated" =~ ^[0-9a-f]{64}$ ]] || fail "generate-secrets.sh did not replace the placeholder encryption secret"

# 5. The compose-root .env gets the bundled Supabase's own JWT secret and
#    two keys signed with it, which docker/supabase-guard.mjs accepts. The
#    published demo values count as unset, a second run keeps everything,
#    and keys that are already set are never stranded under a new secret.
#    Signing needs Node, like `npm run setup:secrets` itself.
guard_accepts() {
    SUPABASE_JWT_SECRET=$(value_of SUPABASE_JWT_SECRET) \
        SUPABASE_SECRET_KEY=$(value_of SUPABASE_SECRET_KEY) \
        SUPABASE_PUBLISHABLE_KEY=$(value_of SUPABASE_PUBLISHABLE_KEY) \
        node "$ROOT/docker/supabase-guard.mjs" 2>"$WORK/guard.err"
}
# The same, with the values Compose itself loads from the file and hands the
# guard, where `docker compose` is installed (it needs no daemon for this).
compose_guard_accepts() {
    [ "$HAVE_COMPOSE" = 1 ] || return 0
    docker compose -p local-secrets-test -f "$ROOT/docker-compose.yml" --env-file "$WORK/.env" \
        config --format json >"$WORK/compose.json" 2>"$WORK/guard.err" || return 1
    node -e '
        const { readFileSync } = require("node:fs");
        const { spawnSync } = require("node:child_process");
        const config = JSON.parse(readFileSync(process.argv[1], "utf8"));
        const env = { PATH: process.env.PATH, ...config.services["supabase-guard"].environment };
        const run = spawnSync(process.execPath, [process.argv[2]], { env, stdio: ["ignore", "ignore", "inherit"] });
        process.exit(run.status ?? 1);
    ' "$WORK/compose.json" "$ROOT/docker/supabase-guard.mjs" 2>"$WORK/guard.err"
}
HAVE_COMPOSE=0
if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
    HAVE_COMPOSE=1
else
    echo "local-secrets: SKIP comparison with what Compose loads (docker compose not found)"
fi
if command -v node >/dev/null 2>&1; then
    cp "$ROOT/.env.example" "$WORK/.env"
    out=$(generate_supabase_keys "$WORK/.env")
    jwt_secret=$(value_of SUPABASE_JWT_SECRET)
    service_key=$(value_of SUPABASE_SECRET_KEY)
    anon_key=$(value_of SUPABASE_PUBLISHABLE_KEY)
    [[ "$jwt_secret" =~ ^[0-9a-f]{64}$ ]] || fail "SUPABASE_JWT_SECRET was not generated"
    { [ -n "$service_key" ] && [ -n "$anon_key" ] && [ "$service_key" != "$anon_key" ]; } \
        || fail "the Supabase keys were not signed"
    case "$out" in *"$jwt_secret"*|*"$service_key"*|*"$anon_key"*) fail "a Supabase secret or key was printed" ;; esac
    for key in SUPABASE_JWT_SECRET SUPABASE_SECRET_KEY SUPABASE_PUBLISHABLE_KEY; do
        [ "$(grep -c "^$key=" "$WORK/.env")" = "1" ] || fail "$key was appended instead of filled in place"
    done
    guard_accepts || fail "supabase-guard refused the generated keys: $(cat "$WORK/guard.err")"
    compose_guard_accepts || fail "supabase-guard refused what Compose loads: $(cat "$WORK/guard.err")"
    generate_supabase_keys "$WORK/.env" >/dev/null
    { [ "$(value_of SUPABASE_JWT_SECRET)" = "$jwt_secret" ] && [ "$(value_of SUPABASE_SECRET_KEY)" = "$service_key" ] \
        && [ "$(value_of SUPABASE_PUBLISHABLE_KEY)" = "$anon_key" ]; } \
        || fail "the Supabase secret or keys were regenerated"

    # The published demo secret and keys, pasted in, are all replaced.
    printf 'SUPABASE_JWT_SECRET=%s\n' "$SUPABASE_DEMO_JWT_SECRET" >"$WORK/.env"
    for entry in "${SUPABASE_DEMO_KEYS[@]}"; do
        printf '%s=%s\n' "${entry%%=*}" "${entry#*=*=}" >>"$WORK/.env"
    done
    generate_supabase_keys "$WORK/.env" >/dev/null
    [ "$(value_of SUPABASE_JWT_SECRET)" != "$SUPABASE_DEMO_JWT_SECRET" ] || fail "the demo JWT secret was kept"
    guard_accepts || fail "supabase-guard refused the keys that replaced the demo ones: $(cat "$WORK/guard.err")"
    compose_guard_accepts || fail "Compose loads a secret that did not sign the replacement keys: $(cat "$WORK/guard.err")"

    # An operator's own secret signs the missing keys and is kept.
    printf 'SUPABASE_JWT_SECRET=%s\nSUPABASE_SECRET_KEY=\n' "$KEEP" >"$WORK/.env"
    generate_supabase_keys "$WORK/.env" >/dev/null
    [ "$(value_of SUPABASE_JWT_SECRET)" = "$KEEP" ] || fail "an operator's SUPABASE_JWT_SECRET was replaced"
    guard_accepts || fail "keys signed with an operator's secret were refused: $(cat "$WORK/guard.err")"
    compose_guard_accepts || fail "Compose loads an operator's secret that did not sign the keys: $(cat "$WORK/guard.err")"

    # Quoted plainly, the operator's secret reads the same to both.
    for quote in "'" '"'; do
        printf 'export SUPABASE_JWT_SECRET=%s%s%s\n' "$quote" "$KEEP" "$quote" >"$WORK/.env"
        generate_supabase_keys "$WORK/.env" >/dev/null || fail "a $quote-quoted operator secret was refused"
        guard_accepts || fail "keys signed with a $quote-quoted secret were refused: $(cat "$WORK/guard.err")"
        compose_guard_accepts || fail "Compose loads a $quote-quoted secret that did not sign the keys: $(cat "$WORK/guard.err")"
    done

    # A secret this script would read differently from Compose signs nothing
    # and leaves the file alone: Compose keeps a `#` with no blank before it,
    # expands `$`, and decodes escapes in double quotes.
    for line in "SUPABASE_JWT_SECRET=$KEEP#tail" "SUPABASE_JWT_SECRET=$KEEP\$HOME" \
        "SUPABASE_JWT_SECRET=\"$KEEP\\n\""; do
        printf '%s\n' "$line" >"$WORK/.env"
        before=$(cat "$WORK/.env")
        if generate_supabase_keys "$WORK/.env" >/dev/null 2>"$WORK/err"; then
            fail "keys were signed with a secret Compose reads differently: $line"
        fi
        [ "$(cat "$WORK/.env")" = "$before" ] || fail "the env file changed under a secret Compose reads differently: $line"
        grep -q "Compose may read SUPABASE_JWT_SECRET" "$WORK/err" || fail "the refusal did not say why: $line"
    done

    # Keys without the secret that signed them: nothing is generated, the
    # file is untouched, and the operator is told what to set.
    printf 'SUPABASE_SECRET_KEY=operator-service-role-key\n' >"$WORK/.env"
    before=$(cat "$WORK/.env")
    if generate_supabase_keys "$WORK/.env" >/dev/null 2>"$WORK/err"; then
        fail "a JWT secret was generated under keys that are already set"
    fi
    [ "$(cat "$WORK/.env")" = "$before" ] || fail "the env file changed under keys that are already set"
    grep -q "SUPABASE_JWT_SECRET: not generated" "$WORK/err" || fail "the refusal did not say what to set"
else
    echo "local-secrets: SKIP Supabase key checks (node not found)"
fi

echo "local-secrets: all checks passed"
