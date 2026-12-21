// Print a key for the bundled Supabase: an HS256 JWT for ROLE (anon or
// service_role), signed with SUPABASE_JWT_SECRET and valid for ten years.
// scripts/lib/local-secrets.sh runs it for `npm run setup:secrets`;
// docker/supabase-guard.mjs checks what it signs before the stack starts.
//
//   SUPABASE_JWT_SECRET=... node scripts/lib/supabase-keys.mjs service_role
//
// The secret is read from the environment rather than an argument, so it
// never appears in a process list.

import { createHmac } from "node:crypto";

class SupabaseKeys {
  static ROLES = new Set(["anon", "service_role"]);
  static MIN_SECRET_LENGTH = 32;
  static LIFETIME_SECONDS = 10 * 365 * 86400;

  static encode(value) {
    return Buffer.from(JSON.stringify(value)).toString("base64url");
  }

  static sign(role, secret, now = Math.floor(Date.now() / 1000)) {
    const unsigned = `${SupabaseKeys.encode({ alg: "HS256", typ: "JWT" })}.${SupabaseKeys.encode({
      iss: "supabase",
      role,
      iat: now,
      exp: now + SupabaseKeys.LIFETIME_SECONDS,
    })}`;
    const signature = createHmac("sha256", secret).update(unsigned).digest("base64url");
    return `${unsigned}.${signature}`;
  }

  static run(argv = process.argv, env = process.env) {
    const role = argv[2];
    if (!SupabaseKeys.ROLES.has(role)) {
      console.error("usage: SUPABASE_JWT_SECRET=... node supabase-keys.mjs anon|service_role");
      return 2;
    }

    const secret = env.SUPABASE_JWT_SECRET ?? "";
    if (secret.length < SupabaseKeys.MIN_SECRET_LENGTH) {
      console.error("SUPABASE_JWT_SECRET must contain at least 32 characters");
      return 1;
    }

    process.stdout.write(`${SupabaseKeys.sign(role, secret)}\n`);
    return 0;
  }
}

process.exit(SupabaseKeys.run());
