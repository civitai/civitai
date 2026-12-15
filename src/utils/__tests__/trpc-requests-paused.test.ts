// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as MantineNotifications from '@mantine/notifications';
import { queryClient, setTrpcBatchingEnabled, trpcVanilla } from '~/utils/trpc';
import { showErrorNotification } from '~/utils/notifications';
import { REQUESTS_PAUSED_MESSAGE } from '~/utils/trpc-requests-paused';

const showNotification = vi.hoisted(() => vi.fn());
vi.mock('@mantine/notifications', async (importOriginal) => ({
  ...(await importOriginal<typeof MantineNotifications>()),
  showNotification,
}));

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  showNotification.mockClear();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  queryClient.clear();
});
afterEach(() => {
  // Close what was shown, as Mantine would, so the next test can show the notice again.
  for (const [notification] of showNotification.mock.calls) notification.onClose?.(notification);
  setTrpcBatchingEnabled(false);
  window.isAuthed = undefined;
  vi.unstubAllGlobals();
});

const htmlTooManyRequests = async () =>
  new Response('<html><body>Too many requests</body></html>', {
    status: 429,
    headers: { 'content-type': 'text/html' },
  });

/** Five queries at once, each toasting its error the way callers do unless `toast` is false. */
async function failFiveQueries(
  query: (n: number) => Promise<unknown> = (n) =>
    trpcVanilla.user.getCreator.query({ username: `u${n}` }),
  { toast = true } = {}
) {
  const results = await Promise.allSettled(
    [1, 2, 3, 4, 5].map((n) =>
      queryClient.fetchQuery({
        queryKey: ['paused-test', n],
        queryFn: () => query(n),
      })
    )
  );
  for (const result of results) {
    expect(result.status).toBe('rejected');
    const error = (result as PromiseRejectedResult).reason as Error;
    if (toast) showErrorNotification({ error: new Error(error.message) });
  }
}

describe('a 429 from the request limit in front of the site', () => {
  it('shows one notice for many failed calls and retries none of them', async () => {
    fetchMock.mockImplementation(htmlTooManyRequests);

    await failFiveQueries();

    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(showNotification).toHaveBeenCalledTimes(1);
    expect(showNotification.mock.calls[0][0].message).toBe(REQUESTS_PAUSED_MESSAGE);
  });

  it('shows the notice when no caller toasts the error', async () => {
    fetchMock.mockImplementation(htmlTooManyRequests);

    await failFiveQueries(undefined, { toast: false });

    expect(showNotification).toHaveBeenCalledTimes(1);
    expect(showNotification.mock.calls[0][0].message).toBe(REQUESTS_PAUSED_MESSAGE);
  });

  it('shows one notice when the calls went out batched', async () => {
    setTrpcBatchingEnabled(true);
    window.isAuthed = true;
    fetchMock.mockImplementation(htmlTooManyRequests);

    // A batchable procedure: `user.getCreator` is edge-cacheable, so it never batches.
    await failFiveQueries(() => trpcVanilla.user.getSettings.query());

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain('batch=1');
    expect(showNotification).toHaveBeenCalledTimes(1);
    expect(showNotification.mock.calls[0][0].message).toBe(REQUESTS_PAUSED_MESSAGE);
  });

  it("leaves the app's own JSON 429 with its own message", async () => {
    fetchMock.mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            error: {
              json: {
                message: 'Slow down there.',
                code: -32029,
                data: { code: 'TOO_MANY_REQUESTS', httpStatus: 429 },
              },
            },
          }),
          { status: 429, headers: { 'content-type': 'application/json' } }
        )
    );

    await failFiveQueries();

    expect(showNotification).toHaveBeenCalledTimes(5);
    expect(showNotification.mock.calls.map(([n]) => n.message)).toEqual(
      Array(5).fill('Slow down there.')
    );
  });
});
