import { REQUESTS_PAUSED_MESSAGE, showRequestsPausedNotification } from '~/utils/notifications';

type Fetch = (input: RequestInfo | URL | string, init?: RequestInit) => Promise<Response>;

/**
 * A 429 whose body is not our JSON comes from the request limit in front of the site, not from
 * the app. tRPC would fail parsing that body and drop the status, so the fetch throws this
 * instead, which `isRequestsPaused` can recognise through tRPC's `cause`. Its message is the
 * notice's, so a caller that toasts `error.message` lands on the same single notice.
 */
export class RequestsPausedError extends Error {
  constructor() {
    super(REQUESTS_PAUSED_MESSAGE);
    this.name = 'RequestsPausedError';
  }
}

export function isRequestsPaused(error: unknown): boolean {
  return (
    error instanceof RequestsPausedError ||
    (error instanceof Error && error.cause instanceof RequestsPausedError)
  );
}

/** `fetch` for a tRPC link: a non-JSON 429 shows the paused notice and fails the call. */
export function withRequestsPausedCheck(
  fetchImpl: Fetch = (input, init) => globalThis.fetch(input, init)
): Fetch {
  return async (input, init) => {
    const response = await fetchImpl(input, init);
    if (response.status === 429 && !response.headers.get('content-type')?.includes('json')) {
      if (typeof window !== 'undefined') showRequestsPausedNotification();
      throw new RequestsPausedError();
    }
    return response;
  };
}
