/**
 * Google OAuth client configuration accessors for interactive sign-in.
 *
 * Direct quota fetching against Google cloud endpoints (`cloudcode-pa.googleapis.com` / `v1internal:*`)
 * has been completely retired. Quota observation now exclusively uses running official local or SSH
 * `language_server` processes.
 */

export function getGoogleClientId(): string {
  return process.env.GRAVITYBOX_GOOGLE_CLIENT_ID || '';
}

export function getGoogleClientSecret(): string {
  return process.env.GRAVITYBOX_GOOGLE_CLIENT_SECRET || '';
}
