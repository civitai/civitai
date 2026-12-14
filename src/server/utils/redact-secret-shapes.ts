/**
 * PATTERN redaction of credential-shaped text, for text an app produced (its preview errors, its
 * build log). Pure, so a module that must not load Redis or Prisma can use it.
 *
 * Moved here from `app-assistant/preview-errors.service.ts`, which re-exports both names, so the
 * preview-error store and the build-failure excerpt (`blocks/build-failure-reason.ts`) share one
 * rule rather than two copies.
 */

export const REDACTED = '[redacted]';

/**
 * Removes what looks like a credential from text an app reported: JWTs, `Bearer <token>`,
 * `sk-`-style API keys, and the value of a token-like query parameter (`?token=`, `?dev=`, …).
 * Shape-based, so it also catches a credential the app was never meant to hold.
 */
export function redactSecrets(text: string): string {
  return (
    text
      // A JWT: three base64url segments, the first a JSON header (`eyJ`).
      .replace(/\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*/g, REDACTED)
      // `Bearer <token>` in a header echoed into an error.
      .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${REDACTED}`)
      // `sk-…`, `sk_live_…`, `pk_test_…`, `rk-…` style API keys.
      .replace(/\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{16,}/g, REDACTED)
      // A credential in a URL's query: the dev tunnel's own entry token travels as `?dev=`.
      .replace(
        /([?&](?:token|access_token|id_token|refresh_token|api_key|apikey|key|secret|password|dev|auth)=)[^&#\s"'<>]+/gi,
        `$1${REDACTED}`
      )
  );
}
