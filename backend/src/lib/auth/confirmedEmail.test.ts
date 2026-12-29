import { describe, expect, it } from "vitest";
import { ConfirmedEmail } from "./confirmedEmail";

describe("ConfirmedEmail", () => {
  it("returns a confirmed address, normalized", () => {
    expect(
      ConfirmedEmail.of({
        email: "Person@Example.com",
        email_confirmed_at: "2026-01-01T00:00:00Z",
      }),
    ).toBe("person@example.com");
  });

  it("returns null until the account has confirmed the address", () => {
    expect(
      ConfirmedEmail.of({
        email: "victim@example.com",
        email_confirmed_at: null,
      }),
    ).toBeNull();
    expect(ConfirmedEmail.of({ email: "victim@example.com" })).toBeNull();
    expect(ConfirmedEmail.of({ email_confirmed_at: "2026-01-01T00:00:00Z" })).toBeNull();
    expect(ConfirmedEmail.of(null)).toBeNull();
  });
});
