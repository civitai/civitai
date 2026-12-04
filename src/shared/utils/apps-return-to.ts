/**
 * The `returnTo` an `/apps` page hands to Request access, and that the Request access panel
 * navigates to after an instant approval. It arrives in a query string anyone can write, so it is
 * accepted only as a same-origin path under `/apps`; anything else is `null`, and the caller falls
 * back to staying on `/apps/build`.
 *
 * Rejected, not repaired:
 *   - anything that is not a string, is empty, or is longer than {@link MAX_RETURN_TO_LENGTH};
 *   - any character outside printable ASCII (URL parsing drops tabs and newlines, so `/\t/x` would
 *     otherwise read as `//x`), and any backslash (browsers read `\` as `/`);
 *   - anything not starting with `/apps` followed by `/`, `?`, `#` or the end (so no absolute URL,
 *     no `//host`, no `javascript:`, no `/appsfoo`);
 *   - an encoded `/`, `\`, `.` or NUL in the PATH (`%2f`, `%5c`, `%2e`, `%00`): no app route needs
 *     one, and each is a way to make a later decode see a different path than this check saw;
 *   - `//` anywhere in the path;
 *   - a path that leaves `/apps` once dot segments are resolved (`/apps/../login`).
 *
 * The value returned is the PARSED path, search and hash, so what the caller navigates to is what
 * was checked.
 */

export const MAX_RETURN_TO_LENGTH = 2048;

const CHECK_ORIGIN = 'https://return-to.invalid';

export function safeAppsReturnTo(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_RETURN_TO_LENGTH) return null;
  if (!/^[\x21-\x7e]+$/.test(raw) || raw.includes('\\')) return null;
  if (!/^\/apps(?:[/?#]|$)/.test(raw)) return null;

  const rawPath = raw.split(/[?#]/, 1)[0];
  if (/%(?:2f|5c|2e|00)/i.test(rawPath) || rawPath.includes('//')) return null;

  let url: URL;
  try {
    url = new URL(raw, CHECK_ORIGIN);
  } catch {
    return null;
  }
  if (url.origin !== CHECK_ORIGIN) return null;
  if (!/^\/apps(?:\/|$)/.test(url.pathname)) return null;
  return `${url.pathname}${url.search}${url.hash}`;
}
