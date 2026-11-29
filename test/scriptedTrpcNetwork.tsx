import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTRPCClient, type TRPCLink } from '@trpc/client';
import { createTRPCReact } from '@trpc/react-query';
import { observable } from '@trpc/server/observable';
import { useState, type ReactNode } from 'react';
import type { AppRouter } from '~/server/routers';

/**
 * The answer to one tRPC operation by procedure path, read when the operation is sent.
 * `undefined` leaves it unanswered: an unscripted procedure never resolves rather than resolving
 * empty, so a background query cannot pass for an answered one.
 */
export type ScriptedAnswer = (path: string, input: unknown) => unknown;

const { Provider: TRPCProvider } = createTRPCReact<AppRouter>();

/**
 * Real `~/utils/trpc` hooks and cache over a link that answers from `answer`; only the network is
 * replaced. A fresh client and query cache per mount.
 */
export function ScriptedTrpcNetwork({
  answer,
  children,
}: {
  answer: ScriptedAnswer;
  children: ReactNode;
}) {
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } })
  );
  const [client] = useState(() => {
    const link: TRPCLink<AppRouter> =
      () =>
      ({ op }) =>
        observable((observer) => {
          const data = answer(op.path, op.input);
          if (data === undefined) return;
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
