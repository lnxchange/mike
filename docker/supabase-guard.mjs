// Exit non-zero unless the bundled Supabase has a JWT secret of its own and
// the two keys the backend sends are signed with it. docker-compose.yml
// starts `db`, `auth` and `rest` only after this exits 0.
//
//   SUPABASE_JWT_SECRET       what Postgres, Auth and PostgREST verify tokens with
//   SUPABASE_SECRET_KEY       the service_role key the backend and workflow-sync send
//   SUPABASE_PUBLISHABLE_KEY  the anon key the backend sends
//
// PostgREST accepts any token signed with the secret. With Supabase's
// published demo secret, which this stack once hardcoded, anyone who can reach
// the gateway signs a service_role token for themselves and reads and writes
// every table, past row-level security. The key checks catch a key copied from
// another install, a demo key left beside a new secret, or the two keys
// swapped: the stack would otherwise start and then fail every request.
//
// `npm run setup:secrets` (scripts/lib/local-secrets.sh) writes all three to
// the compose-root .env. Self-contained on purpose, like storage-cors.mjs: a
// compose file from this checkout may run a published backend image from an
// earlier release. Never prints a value.

import { createHmac, timingSafeEqual } from "node:crypto";

class SupabaseGuard {
  // PostgREST and Auth refuse a shorter HS256 secret.
  static MIN_SECRET_LENGTH = 32;
  static DEMO_SECRET = "super-secret-jwt-token-with-at-least-32-characters-long";

  static secretProblem(secret) {
    if (!secret.trim()) return "SUPABASE_JWT_SECRET is not set";
    if (secret === SupabaseGuard.DEMO_SECRET) {
      return "SUPABASE_JWT_SECRET is Supabase's published demo secret, so anyone could sign a service_role token";
    }
    if (secret.length < SupabaseGuard.MIN_SECRET_LENGTH) {
      return `SUPABASE_JWT_SECRET must contain at least ${SupabaseGuard.MIN_SECRET_LENGTH} characters`;
    }
    return null;
  }

  static decode(part) {
    return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  }

  static keyProblem(name, role, secret, env) {
    const token = env[name]?.trim() ?? "";
    if (!token) return `${name} is not set`;
    const parts = token.split(".");
    if (parts.length !== 3) return `${name} is not a JWT`;
    let header;
    let payload;
    try {
      header = SupabaseGuard.decode(parts[0]);
      payload = SupabaseGuard.decode(parts[1]);
    } catch {
      return `${name} is not a JWT`;
    }
    if (header?.alg !== "HS256") return `${name} is not an HS256 JWT`;
    const expected = createHmac("sha256", secret)
      .update(`${parts[0]}.${parts[1]}`)
      .digest();
    const actual = Buffer.from(parts[2], "base64url");
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      return `${name} is not signed with SUPABASE_JWT_SECRET`;
    }
    if (payload?.role !== role) return `${name} is not a ${role} key`;
    if (typeof payload.exp === "number" && payload.exp * 1000 <= Date.now()) {
      return `${name} has expired`;
    }
    return null;
  }

  static problems(env = process.env) {
    const secret = env.SUPABASE_JWT_SECRET ?? "";
    const secretIssue = SupabaseGuard.secretProblem(secret);
    if (secretIssue) return [secretIssue];
    return [
      SupabaseGuard.keyProblem("SUPABASE_SECRET_KEY", "service_role", secret, env),
      SupabaseGuard.keyProblem("SUPABASE_PUBLISHABLE_KEY", "anon", secret, env),
    ].filter(Boolean);
  }

  static run(env = process.env) {
    const problems = SupabaseGuard.problems(env);
    if (problems.length === 0) return 0;
    console.error(
      `supabase-guard: ${problems.join("; ")}. Run npm run setup:secrets, ` +
        "which gives the bundled Supabase its own JWT secret and signs both " +
        "keys with it in the compose-root .env, then run docker compose up " +
        "again. See docs/deployment.md, \"The bundled Supabase's JWT secret\".",
    );
    return 1;
  }
}

process.exit(SupabaseGuard.run());
