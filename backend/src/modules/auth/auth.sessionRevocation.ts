// Ending a session is a GoTrue call that auth-js reports two ways: a thrown
// exception, or `{ error }` with a resolved promise. Callers that only catch
// the throw tell the user every other session ended when Auth refused.

import type { SupabaseClient } from "@supabase/supabase-js";
import { AppError } from "../../lib/appError";
import { authErrorShape, isAuthUpstreamFailure } from "../../lib/authUpstream";
import { reportError } from "../../lib/observability/sentry";

export type SessionRevokeResult =
  | { accepted: true }
  | { accepted: false; sessionMissing: true }
  | { accepted: false; sessionMissing: false; failure: AppError };

/**
 * Asks Auth to end one session or every session, and reports a refusal once.
 * `accepted` is the only signal a route may treat as "the other sessions are
 * gone": a warning event is not a successful revoke.
 */
export class AuthSessionRevocation {
  static readonly NOT_REVOKED_DETAIL =
    "You are signed out on this device, but your other sessions could not be ended. Try again in a few minutes.";

  static readonly NO_SESSION_DETAIL =
    "Your session has expired. Sign in again to end your other sessions.";

  /** The GoTrue call. auth.service.signOut delegates here so there is one site. */
  static request(client: SupabaseClient, scope: "global" | "local") {
    return client.auth.signOut({ scope });
  }

  static async revoke(
    client: SupabaseClient,
    scope: "global" | "local",
    label: string,
  ): Promise<SessionRevokeResult> {
    // auth-js treats a missing session as a successful sign-out and never
    // calls GoTrue. A global request must not inherit that: clearing this
    // browser's cookies and retrying would otherwise be reported as every
    // other session having ended.
    if (scope === "global") {
      const gate = await this.globalAccess(client, label);
      if (gate) return gate;
    }
    let cause: unknown;
    try {
      cause = (await this.request(client, scope))?.error ?? null;
    } catch (error) {
      cause = error;
    }
    if (!cause) return { accepted: true };
    return {
      accepted: false,
      sessionMissing: false,
      failure: this.report(cause, label),
    };
  }

  /**
   * The access token a global revoke is authorized with. No token, or a
   * session Auth has already refused, cannot end any other session. An
   * unreachable Auth is reported; an absent session is not an outage.
   */
  private static async globalAccess(
    client: SupabaseClient,
    label: string,
  ): Promise<SessionRevokeResult | null> {
    let cause: unknown = null;
    let token = "";
    try {
      const result = await client.auth.getSession();
      cause = result?.error ?? null;
      const accessToken = result?.data?.session?.access_token;
      if (typeof accessToken === "string" && accessToken.length > 0) {
        token = accessToken;
      }
    } catch (error) {
      cause = error;
    }
    if (token) return null;
    if (cause && !this.isAbsentSession(cause)) {
      return {
        accepted: false,
        sessionMissing: false,
        failure: this.report(cause, label),
      };
    }
    return { accepted: false, sessionMissing: true };
  }

  /** A session Auth no longer has, as opposed to Auth being unreachable. */
  private static isAbsentSession(cause: unknown): boolean {
    if (isAuthUpstreamFailure(cause)) return false;
    const shape = authErrorShape(cause);
    if (!shape) return false;
    if (shape.name === "AuthSessionMissingError") return true;
    const status = shape.status ?? 0;
    return status >= 400 && status < 500;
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
      return {
        accepted: false,
        sessionMissing: false,
        failure: this.report(error, label),
      };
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
