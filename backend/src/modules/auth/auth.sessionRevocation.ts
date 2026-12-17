// Ending a session is a GoTrue call that auth-js reports two ways: a thrown
// exception, or `{ error }` with a resolved promise. Callers that only catch
// the throw tell the user every other session ended when Auth refused.

import type { SupabaseClient } from "@supabase/supabase-js";
import { AppError } from "../../lib/appError";
import { reportError } from "../../lib/observability/sentry";

export type SessionRevokeResult =
  | { accepted: true }
  | { accepted: false; failure: AppError };

/**
 * Asks Auth to end one session or every session, and reports a refusal once.
 * `accepted` is the only signal a route may treat as "the other sessions are
 * gone": a warning event is not a successful revoke.
 */
export class AuthSessionRevocation {
  static readonly NOT_REVOKED_DETAIL =
    "You are signed out on this device, but your other sessions could not be ended. Try again in a few minutes.";

  /** The GoTrue call. auth.service.signOut delegates here so there is one site. */
  static request(client: SupabaseClient, scope: "global" | "local") {
    return client.auth.signOut({ scope });
  }

  static async revoke(
    client: SupabaseClient,
    scope: "global" | "local",
    label: string,
  ): Promise<SessionRevokeResult> {
    let cause: unknown;
    try {
      cause = (await this.request(client, scope))?.error ?? null;
    } catch (error) {
      cause = error;
    }
    if (!cause) return { accepted: true };
    return { accepted: false, failure: this.report(cause, label) };
  }

  /**
   * Opens the request's Auth client, then revokes. Failing to open the client
   * is the same outcome as Auth refusing the revoke: this browser can still
   * drop its cookies, and a global request must not claim the others ended.
   */
  static async revokeOpened(
    openClient: () => SupabaseClient,
    scope: "global" | "local",
    label: string,
  ): Promise<SessionRevokeResult> {
    try {
      return await this.revoke(openClient(), scope, label);
    } catch (error) {
      return { accepted: false, failure: this.report(error, label) };
    }
  }

  /** Drops the browser session even when Auth refuses the revoke. */
  static async complete(
    pending: Promise<SessionRevokeResult>,
    clearLocalSession: () => void,
  ): Promise<SessionRevokeResult> {
    try {
      return await pending;
    } finally {
      clearLocalSession();
    }
  }

  private static report(cause: unknown, label: string): AppError {
    const failure = new AppError(
      "auth.supabase_unavailable",
      "upstream sign-out failed",
      { cause },
    );
    reportError(failure, { level: "warning", tags: { component: "http" } });
    // The logged object is the event already sent, so the console bridge
    // does not file it a second time.
    console.error(`${label} upstream sign-out failed`, failure);
    return failure;
  }
}
