import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTRPCClient, TRPCClientError, type TRPCLink } from '@trpc/client';
import { createTRPCReact } from '@trpc/react-query';
import { observable } from '@trpc/server/observable';
import { useState, type ReactNode } from 'react';
import type { AppRouter } from '~/server/routers';

/**
 * The answer to one tRPC operation by procedure path, read when the operation is sent.
 * `undefined` leaves it unanswered: an unscripted procedure never resolves rather than resolving
 * empty, so a background query cannot pass for an answered one. An `Error` fails the call.
 * A `Promise` holds the answer until it settles with one of the above, which lets a test choose
 * the order two responses land in.
 */
export type ScriptedAnswer = (path: string, input: unknown) => unknown;

const SCRIPTED_ERROR = Symbol('scripted tRPC error');

/** An answer that fails the operation the way the server would, with this tRPC error code. */
export function scriptedError(code: string, message = code, httpStatus = 0) {
  return {
    [SCRIPTED_ERROR]: true,
    error: { message, code: -32000, data: { code, httpStatus, path: '' } },
  };
}

const { Provider: TRPCProvider } = createTRPCReact<AppRouter>();

/**
 * Real `~/utils/trpc` hooks and cache over a link that answers from `answer`; only the network is
 * replaced. A fresh client and query cache per mount.
 *
 * `staleTime` defaults to React Query's own 0. Pass the app's global value (`Infinity`, in
 * `~/utils/trpc`) when a test counts requests: at 0 every newly mounted observer refetches,
 * which the app never does.
 */
export function ScriptedTrpcNetwork({
  answer,
  children,
  staleTime,
}: {
  answer: ScriptedAnswer;
  children: ReactNode;
  staleTime?: number;
}) {
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false, staleTime } } })
  );
  const [client] = useState(() => {
    const link: TRPCLink<AppRouter> =
      () =>
      ({ op }) =>
        observable((observer) => {
          const settle = (data: unknown) => {
            if (data === undefined) return;
            if (data instanceof Error) return observer.error(TRPCClientError.from(data));
            if (typeof data === 'object' && data !== null && SCRIPTED_ERROR in data) {
              observer.error(TRPCClientError.from(data as ReturnType<typeof scriptedError>));
              return;
            }
            observer.next({ result: { type: 'data', data } });
            observer.complete();
          };
          const data = answer(op.path, op.input);
          if (!(data instanceof Promise)) return settle(data);
          let live = true;
          void data.then((later) => live && settle(later));
          return () => {
            live = false;
          };
        });
    return createTRPCClient<AppRouter>({ links: [link] });
  });
  return (
    <TRPCProvider client={client} queryClient={queryClient}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </TRPCProvider>
  );
}
