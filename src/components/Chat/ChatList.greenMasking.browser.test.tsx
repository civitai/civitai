import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTRPCClient, type TRPCLink } from '@trpc/client';
import { createTRPCReact } from '@trpc/react-query';
import { observable } from '@trpc/server/observable';
import { useState, type ReactNode } from 'react';
import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { ChatList } from '~/components/Chat/ChatList';
import { ChatListV1 } from '~/components/Chat/ChatListV1';
import { FixedSessionProvider } from '~/components/CivitaiWrapped/CivitaiSessionProvider';
import { ContainerProvider } from '~/components/ContainerProvider/ContainerProvider';
import { SignalProvider } from '~/components/Signals/SignalsProvider';
import { BrowserSettingsProvider } from '~/providers/BrowserSettingsProvider';
import { FeatureFlagsProvider } from '~/providers/FeatureFlagsProvider';
import type { AppRouter } from '~/server/routers';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../test/component-setup';

/**
 * On the green domain a DM preview follows the viewer's own "Hide offensive words" setting; the
 * domain does not force masking on. Real list components; only the network is replaced.
 */

const ME = 1;

const member = (userId: number) => ({
  userId,
  status: 'Joined',
  filteredAt: null,
  pinnedAt: null,
  isOwner: false,
  user: { id: userId, username: `user${userId}`, image: null, isModerator: false },
});

const CHAT = {
  id: 10,
  name: 'Chat with Sam',
  createdAt: '2026-11-01T00:00:00Z',
  messages: [
    {
      id: 1,
      userId: 2,
      content: 'that is damn good',
      maskedContent: 'that is **** good',
      contentType: 'Markdown',
      createdAt: '2026-11-01T00:00:00Z',
    },
  ],
  chatMembers: [member(ME), member(2)],
};

const { Provider: TRPCProvider } = createTRPCReact<AppRouter>();

function Network({ children, replaceBadWords }: { children: ReactNode; replaceBadWords: boolean }) {
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } })
  );
  const [client] = useState(() => {
    const link: TRPCLink<AppRouter> =
      () =>
      ({ op }) =>
        observable((observer) => {
          const data =
            op.path === 'chat.getAllByUser'
              ? [CHAT]
              : op.path === 'chat.getUnreadCount'
              ? []
              : op.path === 'chat.getUserSettings'
              ? { muteSounds: false, replaceBadWords }
              : undefined;
          // An unscripted procedure never answers rather than resolving empty.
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

function renderList(List: typeof ChatList, replaceBadWords: boolean) {
  renderWithProviders(
    <Network replaceBadWords={replaceBadWords}>
      <FeatureFlagsProvider flags={{ isGreen: true } as FeatureAccess}>
        <FixedSessionProvider user={{ id: ME, username: 'me' }}>
          <BrowserSettingsProvider>
            <SignalProvider>
              <ContainerProvider containerName="chat">
                <List />
              </ContainerProvider>
            </SignalProvider>
          </BrowserSettingsProvider>
        </FixedSessionProvider>
      </FeatureFlagsProvider>
    </Network>
  );
}

describe.each([
  { name: 'ChatList', List: ChatList },
  { name: 'ChatListV1', List: ChatListV1 },
])('$name on green', ({ List }) => {
  test('shows the message as written when the viewer has masking off', async () => {
    renderList(List, false);
    await expect.element(page.getByText('that is damn good')).toBeVisible();
  });

  test('control: masks it when the viewer turned masking on', async () => {
    renderList(List, true);
    await expect.element(page.getByText('that is **** good')).toBeVisible();
  });
});
