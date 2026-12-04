import { describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { ChatList } from '~/components/Chat/ChatList';
import { ChatListV1 } from '~/components/Chat/ChatListV1';
import { FixedSessionProvider } from '~/components/CivitaiWrapped/CivitaiSessionProvider';
import { ContainerProvider } from '~/components/ContainerProvider/ContainerProvider';
import { SignalProvider } from '~/components/Signals/SignalsProvider';
import { BrowserSettingsProvider } from '~/providers/BrowserSettingsProvider';
import { FeatureFlagsProvider } from '~/providers/FeatureFlagsProvider';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../test/scriptedTrpcNetwork';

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

function renderList(List: typeof ChatList, replaceBadWords: boolean) {
  renderWithProviders(
    <ScriptedTrpcNetwork
      answer={(path) =>
        path === 'chat.getAllByUser'
          ? [CHAT]
          : path === 'chat.getUnreadCount'
          ? []
          : path === 'chat.getUserSettings'
          ? { muteSounds: false, replaceBadWords }
          : undefined
      }
    >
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
    </ScriptedTrpcNetwork>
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

test('ChatListV1 on green offers the masking toggle in its tools menu', async () => {
  renderList(ChatListV1, false);
  await userEvent.click(page.getByRole('button').first());
  await expect
    .element(page.getByRole('menuitem', { name: 'Enable conversation moderation' }))
    .toBeVisible();
});
