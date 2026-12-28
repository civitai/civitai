// The one JSON poster for this server's calls to the main app. Kept apart from `user-actions.service`
// so a module that needs to reach one main-app endpoint does not import every account action with it.
import { env } from '$env/dynamic/private';
import { getRequestEvent } from '$app/server';
import { tryCivitaiInternalUrl } from './civitai-url';
import { mainAppHostFetch } from './main-app-fetch';
import { restErrorReason } from './rest-error-reason';

export const INTERNAL_URL_UNSET =
  'The main app is unreachable from here: CIVITAI_INTERNAL_URL is not set.';

/**
 * A failure reports facts rather than a verdict, because only the caller knows whether its own
 * action was mutating and therefore what a lost response means.
 *
 * 🔴 `requestNeverSent` is deliberately NOT the negation of "we got an error". `fetch` rejects with
 * the same `TypeError: fetch failed` whether nothing was listening (`cause.code ECONNREFUSED`) or
 * the socket died mid-request after the server had already acted (`UND_ERR_SOCKET`) — name and
 * message are identical and only `cause.code` separates them. So after a send this is true ONLY for
 * the codes that prove the request never left, and false for everything else including an abort. Getting that
 * default backwards tells an operator a completed, irreversible action failed.
 *
 * `status` is the response status when the far side answered at all — an intermediary's 504 is a
 * lost response, not a refusal, and the caller needs to see it to say so.
 */
export type JsonResult =
  | { ok: true; body: Record<string, unknown> }
  | {
      ok: false;
      error: string;
      requestNeverSent?: boolean;
      /** No session to forward — no cookie, or no request in scope; the request was never sent. */
      noSession?: true;
      status?: number;
      /** The recovered text alone, without the action label, so a caller that overrides the message
       *  can still carry what the far side said. */
      reason?: string;
      /** A rate-limit refusal's `Retry-After`: the request was refused before the endpoint acted, so
       *  it is safe to send again once this has passed. */
      retryAfterSeconds?: number;
    };

/** The refusal an endpoint wrote for the operator. A rate limit also carries how long is left, which
 *  is the difference between "try later" and a moderator retrying immediately.
 *
 *  The body-shape rule lives in `./rest-error-reason` because the main app emits TWO envelopes and
 *  reading only one drops the reason — see that file. It is kept import-free so the main app's suite
 *  can drive the real emitter into this real reader in one process. */
async function readError(res: Response): Promise<string | null> {
  return restErrorReason(await res.json().catch(() => null), res.status);
}

/** The one JSON poster. Two auth schemes because the endpoint families disagree, not because the
 *  callers do — everything else about them was identical and drifted independently. */
export async function postJson(opts: {
  path: string;
  /** Sent as the JSON body, or as the query string when `method` is `GET`. */
  body: Record<string, unknown>;
  /** Always sent in the query string, for endpoints that read their input from it. */
  query?: Record<string, string>;
  method?: 'GET' | 'POST';
  label: string;
  auth: 'webhook' | 'session';
  timeoutMs: number;
  /** `'session'` only: forward this cookie instead of the current request's. */
  cookie?: string;
}): Promise<JsonResult> {
  const base = tryCivitaiInternalUrl();
  if (base === null) return { ok: false, error: INTERNAL_URL_UNSET, requestNeverSent: true };
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  let url = `${base}${opts.path}`;

  if (opts.auth === 'session') {
    // Throws when there is no request in scope (a job, a script). That is a programming error rather
    // than a runtime condition, but it must not surface to the operator as a bare 500.
    let cookie: string | null;
    if (opts.cookie !== undefined) cookie = opts.cookie;
    else
      try {
        cookie = getRequestEvent().request.headers.get('cookie');
      } catch {
        return {
          ok: false,
          error: `${opts.label} must be called while handling a request.`,
          requestNeverSent: true,
          noSession: true,
        };
      }
    if (!cookie)
      return {
        ok: false,
        error: `${opts.label} failed: no session to forward.`,
        requestNeverSent: true,
        noSession: true,
      };
    headers.cookie = cookie;
  } else {
    const token = env.WEBHOOK_TOKEN;
    if (!token)
      return { ok: false, error: 'WEBHOOK_TOKEN is not configured.', requestNeverSent: true };
    url += `?token=${encodeURIComponent(token)}`;
  }

  if (opts.query)
    url += `${url.includes('?') ? '&' : '?'}${new URLSearchParams(opts.query).toString()}`;

  const isGet = opts.method === 'GET';
  if (isGet) {
    const query = new URLSearchParams(
      Object.entries(opts.body)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => [k, String(v)])
    ).toString();
    if (query) url += `${url.includes('?') ? '&' : '?'}${query}`;
  }

  try {
    const res = await mainAppHostFetch(url, {
      method: isGet ? 'GET' : 'POST',
      headers,
      ...(isGet ? {} : { body: JSON.stringify(opts.body) }),
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
    if (!res.ok) {
      // The endpoint writes its refusal FOR a human — which permission is missing, how long the rate
      // limit has left. Reducing that to a status code is what makes a moderator retry the same
      // forbidden action, or re-login against a 403 that re-logging in cannot fix.
      const reason = await readError(res);
      const retryAfter = res.status === 429 ? Number(res.headers.get('retry-after')) : NaN;
      const retryAfterSeconds = retryAfter > 0 ? retryAfter : undefined;
      // Recovered = the body parsed as the envelope this app reads. It is NOT proof the app wrote it.
      if (reason)
        return {
          ok: false,
          error: `${opts.label}: ${reason}`,
          status: res.status,
          reason,
          retryAfterSeconds,
        };
      return {
        ok: false,
        error: `${opts.label} returned ${res.status}.`,
        status: res.status,
        retryAfterSeconds,
      };
    }
    return {
      ok: true,
      body: ((await res.json().catch(() => ({}))) ?? {}) as Record<string, unknown>,
    };
  } catch (e) {
    console.error(`[user-actions] ${opts.label} failed`, e);
    // Fails SAFE: anything not on this list is treated as possibly-delivered. An abort
    // (`TimeoutError`) and a mid-flight socket death both land here and both mean the far side may
    // have acted.
    const code = (e as { cause?: { code?: string } } | null)?.cause?.code;
    const requestNeverSent =
      code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EAI_AGAIN';
    return { ok: false, error: `${opts.label} failed.`, requestNeverSent };
  }
}

/**
 * Operator-facing error for a failed non-idempotent write. A lost response (5xx, 408, or no answer after
 * the request left) may have written, and a blind retry writes twice, so it gets `mayHaveCompleted`.
 */
export function writeFailureError(
  result: Extract<JsonResult, { ok: false }>,
  mayHaveCompleted: string
): string {
  return mayHaveWritten(result) ? mayHaveCompleted : result.error;
}

/** A failed write the far side may still have applied: a 5xx or 408, or no answer after it was sent. */
export function mayHaveWritten(result: Extract<JsonResult, { ok: false }>): boolean {
  if (result.status !== undefined) return result.status >= 500 || result.status === 408;
  return !result.requestNeverSent;
}
