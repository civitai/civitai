import { useEffect, useMemo, useRef, useState } from 'react';
import { createDeferredSend } from '~/components/CreatorShop/Review/deferred-send';

/** `createDeferredSend` for a component: what it holds is state, and leaving sends it. */
export function useDeferredSend<T>(send: (payload: T) => void, delayMs: number) {
  const sendRef = useRef(send);
  sendRef.current = send;
  const [pending, setPending] = useState<T | null>(null);

  const controller = useMemo(
    () =>
      createDeferredSend<T>((payload) => {
        setPending(null);
        sendRef.current(payload);
      }, delayMs),
    [delayMs]
  );

  // Navigating away inside the app is not an undo.
  useEffect(() => () => controller.flush(), [controller]);

  useEffect(() => {
    if (pending === null) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [pending]);

  return {
    pending,
    schedule(payload: T) {
      controller.schedule(payload);
      setPending(payload);
    },
    cancel() {
      const payload = controller.cancel();
      setPending(null);
      return payload;
    },
  };
}
