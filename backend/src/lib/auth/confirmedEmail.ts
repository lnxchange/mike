/**
 * The address to match against grants and invitations, which are made out to
 * one: null until the account has proved it owns it. Otherwise signing up as
 * someone else's address, before they do, inherits whatever was shared with it.
 */
export class ConfirmedEmail {
  static of(
    user:
      | { email?: string | null; email_confirmed_at?: string | null }
      | null
      | undefined,
  ): string | null {
    return user?.email && user.email_confirmed_at
      ? user.email.toLowerCase()
      : null;
  }
}
