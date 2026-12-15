import { describe, expect, it } from "vitest";
import { FileHandlerEnvironment } from "../fileHandlerEnvironment";

describe("FileHandlerEnvironment", () => {
  it("drops the service-role key, the API-key encryption secret, and provider API keys", () => {
    const cleaned = FileHandlerEnvironment.withoutSecrets({
      PATH: "/usr/bin",
      HOME: "/tmp/scratch",
      SUPABASE_SECRET_KEY: "service-role",
      USER_API_KEYS_ENCRYPTION_SECRET: "encryption",
      ANTHROPIC_API_KEY: "provider",
      OPENAI_API_KEY: "provider",
      R2_SECRET_ACCESS_KEY: "storage",
      LANG: "C",
    });
    expect(cleaned).toEqual({ PATH: "/usr/bin", HOME: "/tmp/scratch", LANG: "C" });
    expect(JSON.stringify(cleaned)).not.toMatch(/service-role|encryption|provider|storage/);
  });
});
