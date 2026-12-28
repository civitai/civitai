/**
 * Holds one payload for `delayMs` before sending it, so it can still be taken back. A verdict's
 * side effects (notifications, unequips, refunds) fire the moment the server takes it, so the only
 * safe undo is not sending it yet.
 */
export function createDeferredSend<T>(send: (payload: T) => void, delayMs: number) {
  let pending: { payload: T; timer: ReturnType<typeof setTimeout> } | null = null;

  const take = () => {
    if (!pending) return null;
    clearTimeout(pending.timer);
    const { payload } = pending;
    pending = null;
    return payload;
  };

  const flush = () => {
    const payload = take();
    if (payload !== null) send(payload);
  };

  return {
    /** Sends whatever is still held first: only one verdict waits at a time. */
    schedule(payload: T) {
      flush();
      pending = { payload, timer: setTimeout(flush, delayMs) };
    },
    /** Drops the held payload unsent and returns it. */
    cancel: take,
    flush,
    get pending() {
      return pending?.payload ?? null;
    },
  };
}
