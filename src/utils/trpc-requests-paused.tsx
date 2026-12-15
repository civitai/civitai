import { showNotification } from '@mantine/notifications';
import { IconAlertTriangle } from '@tabler/icons-react';

// Imports nothing of `~/utils/notifications`: test suites mock that module by hand, and
// `~/utils/trpc` loads this one.

export const REQUESTS_PAUSED_MESSAGE =
  'Requests from your connection are paused for now. This usually clears in about 5 minutes.';

let requestsPausedNotificationOpen = false;

/**
 * One notice however many calls the pause fails: each failed call reaches here, either from the
 * transport or from a caller's own error toast (which `showErrorNotification` routes here).
 */
export function showRequestsPausedNotification() {
  if (requestsPausedNotificationOpen) return;
  requestsPausedNotificationOpen = true;
  showNotification({
    id: 'requests-paused',
    icon: <IconAlertTriangle size={18} />,
    color: 'yellow',
    title: 'Requests paused',
    message: REQUESTS_PAUSED_MESSAGE,
    autoClose: 15_000,
    onClose: () => {
      requestsPausedNotificationOpen = false;
    },
  });
}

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
