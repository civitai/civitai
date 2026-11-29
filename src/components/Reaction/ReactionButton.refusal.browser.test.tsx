import { Notifications, notifications } from '@mantine/notifications';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTRPCClient, TRPCClientError, type TRPCLink } from '@trpc/client';
import { createTRPCReact } from '@trpc/react-query';
import { observable } from '@trpc/server/observable';
import { useState, type ReactNode } from 'react';
import { afterEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { Reactions } from '~/components/Reaction/Reactions';
import { BrowserSettingsProvider } from '~/providers/BrowserSettingsProvider';
import { FeatureFlagsProvider } from '~/providers/FeatureFlagsProvider';
import type { AppRouter } from '~/server/routers';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../test/component-setup';

/**
 * A reaction the server refuses: the optimistic count goes back, and the viewer is told why
 * instead of watching the number spin back. Real reaction components and tRPC hooks; only the
 * network is replaced.
 */

const REFUSAL = 'You are reacting too quickly.';

const { Provider: TRPCProvider } = createTRPCReact<AppRouter>();

function Network({ children, refuse }: { children: ReactNode; refuse: boolean }) {
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } })
  );
  const [client] = useState(() => {
    const link: TRPCLink<AppRouter> =
      () =>
      ({ op }) =>
        observable((observer) => {
          // An unscripted procedure never answers rather than resolving empty.
          if (op.path !== 'reaction.toggleWithPoints') return;
          if (refuse) {
            observer.error(new TRPCClientError(REFUSAL));
            return;
          }
          observer.next({ result: { type: 'data', data: { result: 'created', eventPoints: [] } } });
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

function renderReactions(entityId: number, refuse: boolean) {
  renderWithProviders(
    <Network refuse={refuse}>
      <FeatureFlagsProvider flags={{} as FeatureAccess}>
        <BrowserSettingsProvider>
          <Notifications />
          <Reactions
            entityType="image"
            entityId={entityId}
            reactions={[]}
            metrics={{ likeCount: 12, heartCount: 0, laughCount: 0, cryCount: 0 }}
          />
        </BrowserSettingsProvider>
      </FeatureFlagsProvider>
    </Network>,
    { user: { id: 1, muted: false } }
  );
}

// The notifications store outlives a test's render.
afterEach(() => notifications.clean());

describe('a reaction', () => {
  test('the server refuses: the count goes back and the viewer is told why', async () => {
    renderReactions(9201, true);
    const like = page.getByRole('button', { name: 'Like reaction' });
    await expect.element(like).toHaveTextContent('12');

    await like.click();

    await expect.element(page.getByText(REFUSAL)).toBeVisible();
    await expect.element(page.getByText("Your reaction wasn't saved")).toBeVisible();
    await expect.element(like).toHaveTextContent('12');
  });

  test('control: an accepted reaction keeps its count and shows no notice', async () => {
    renderReactions(9202, false);
    const like = page.getByRole('button', { name: 'Like reaction' });
    await expect.element(like).toHaveTextContent('12');

    await like.click();

    await expect.element(like).toHaveTextContent('13');
    expect(document.body.textContent).not.toContain("Your reaction wasn't saved");
  });
});
