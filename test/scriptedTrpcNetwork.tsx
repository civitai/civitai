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
 */
export type ScriptedAnswer = (path: string, input: unknown) => unknown;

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
          const data = answer(op.path, op.input);
          if (data === undefined) return;
          if (data instanceof Error) return observer.error(TRPCClientError.from(data));
          observer.next({ result: { type: 'data', data } });
          observer.complete();
        });
    return createTRPCClient<AppRouter>({ links: [link] });
  });
  return (
    <TRPCProvider client={client} queryClient={queryClient}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </TRPCProvider>
  );
}
