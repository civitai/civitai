import '@mantine/core/styles.layer.css';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { useChatStore } from '~/components/Chat/ChatProvider';
import { useChatMessageReactionSignal } from '~/components/Chat/ChatSignals';
import { ExistingChat } from '~/components/Chat/ExistingChat';
import { FixedSessionProvider } from '~/components/CivitaiWrapped/CivitaiSessionProvider';
import { ContainerProvider } from '~/components/ContainerProvider/ContainerProvider';
import { SignalProvider } from '~/components/Signals/SignalsProvider';
import { BrowserSettingsProvider } from '~/providers/BrowserSettingsProvider';
import { FeatureFlagsProvider } from '~/providers/FeatureFlagsProvider';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../test/component-setup';
import { ScriptedTrpcNetwork, scriptedError } from '../../../test/scriptedTrpcNetwork';

/** Reactions in the real chat window. Only the network, the signals worker and the pointer are replaced. */

type SignalPort = {
  onmessage?: (event: { data: unknown }) => void;
  postMessage: () => void;
  close: () => void;
};
const h = vi.hoisted(() => ({ ports: [] as SignalPort[], hover: true }));

class FakeSharedWorker {
  port: SignalPort = { postMessage: () => undefined, close: () => undefined };
  constructor() {
    h.ports.push(this.port);
  }
}

const ME = 1;
const SAM = 2;
const ALEX = 3;
const BLOCKED = 4;
const CHAT_ID = 10;

const member = (userId: number, username: string) => ({
  id: userId,
  userId,
  status: 'Joined',
  filteredAt: null,
  pinnedAt: null,
  isOwner: false,
  isMuted: false,
  lastViewedMessageId: 100,
  user: { id: userId, username, image: null, isModerator: false, deletedAt: null },
});

const CHAT = {
  id: CHAT_ID,
  name: null,
  isGroup: true,
  ownerId: SAM,
  createdAt: new Date('2026-11-01T00:00:00Z'),
  messages: [],
  chatMembers: [
    member(ME, 'me'),
    member(SAM, 'sam'),
    member(ALEX, 'alex'),
    member(BLOCKED, 'blocky'),
  ],
};

type Reaction = { userId: number; reaction: string };
const message = (reactions?: Reaction[]) => ({
  id: 100,
  chatId: CHAT_ID,
  userId: SAM,
  content: 'the new model is up',
  contentType: 'Markdown',
  createdAt: new Date('2026-11-01T00:00:00Z'),
  editedAt: null,
  deletedAt: null,
  referenceMessageId: null,
  referenceMessage: null,
  reactions,
});

let sent: unknown[];

function SignalHooks() {
  useChatMessageReactionSignal();
  return null;
}

function renderChat({
  reactions,
  flag = true,
  answer = () => ({}),
}: {
  reactions?: Reaction[];
  flag?: boolean;
  answer?: () => unknown;
} = {}) {
  renderWithProviders(
    <ScriptedTrpcNetwork
      staleTime={Infinity}
      answer={(path, input) => {
        if (path === 'chat.getAllByUser') return [CHAT];
        if (path === 'chat.getUnreadCount') return [];
        if (path === 'chat.getUserSettings') return { muteSounds: true, replaceBadWords: false };
        if (path === 'chat.getInfiniteMessages') return { items: [message(reactions)] };
        if (path === 'hiddenPreferences.getHidden')
          return {
            hiddenTags: [],
            hiddenUsers: [],
            hiddenModels: [],
            hiddenModel3Ds: [],
            hiddenImages: [],
            blockedUsers: [{ id: BLOCKED, username: 'blocky', hidden: true }],
            blockedByUsers: [],
          };
        if (path === 'chat.setReaction') {
          sent.push(input);
          return answer();
        }
        return undefined;
      }}
    >
      <FeatureFlagsProvider
        flags={{ chat: true, chatRedesign: true, chatReactions: flag } as FeatureAccess}
      >
        <FixedSessionProvider user={{ id: ME, username: 'me' }}>
          <BrowserSettingsProvider>
            <SignalProvider>
              <SignalHooks />
              <ContainerProvider containerName="chat">
                <ExistingChat />
              </ContainerProvider>
            </SignalProvider>
          </BrowserSettingsProvider>
        </FixedSessionProvider>
      </FeatureFlagsProvider>
    </ScriptedTrpcNetwork>
  );
}

const live = (userId: number, reaction: string, active: boolean) =>
  h.ports.at(-1)!.onmessage!({
    data: {
      type: 'event:received',
      target: 'chat:message-reaction',
      payload: { chatId: CHAT_ID, messageId: 100, userId, reaction, active },
    },
  });
const chip = (reaction: string) => page.getByRole('button', { name: `${reaction} from` });
const text = () => page.getByText('the new model is up');

const realMatchMedia = window.matchMedia.bind(window);

beforeEach(() => {
  sent = [];
  h.ports.length = 0;
  vi.stubGlobal('SharedWorker', FakeSharedWorker);
  // A getter: the page caches this MediaQueryList, and tests change `h.hover` after it is built.
  vi.stubGlobal('matchMedia', (query: string) =>
    query.includes('hover: hover')
      ? {
          get matches() {
            return h.hover;
          },
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
        }
      : realMatchMedia(query)
  );
  h.hover = true;
  useChatStore.setState({ open: true, existingChatId: CHAT_ID });
});

describe('chat message reactions', () => {
  test('groups reactions, marks yours, and leaves out people you blocked', async () => {
    renderChat({
      reactions: [
        { userId: SAM, reaction: '🔥' },
        { userId: ME, reaction: '🔥' },
        { userId: BLOCKED, reaction: '🔥' },
        { userId: ALEX, reaction: '🎉' },
        { userId: BLOCKED, reaction: '👎' },
      ],
    });

    await expect.element(chip('🔥')).toHaveAccessibleName('🔥 from sam, You');
    await expect.element(chip('🔥')).toHaveAttribute('aria-pressed', 'true');
    await expect.element(chip('🎉')).toHaveAttribute('aria-pressed', 'false');
    expect(chip('👎').query()).toBeNull();
  });

  test('a click takes yours back, and another adds it again', async () => {
    renderChat({
      reactions: [
        { userId: SAM, reaction: '🔥' },
        { userId: ME, reaction: '🔥' },
      ],
    });
    await userEvent.click(chip('🔥'));
    await expect.element(chip('🔥')).toHaveAccessibleName('🔥 from sam');
    await userEvent.click(chip('🔥'));
    await expect.element(chip('🔥')).toHaveAttribute('aria-pressed', 'true');

    expect(sent).toEqual([
      { messageId: 100, reaction: '🔥', active: false },
      { messageId: 100, reaction: '🔥', active: true },
    ]);
  });

  test('a refused reaction goes away again', async () => {
    let refuse: (answer: unknown) => void = () => undefined;
    renderChat({
      reactions: [{ userId: SAM, reaction: '🔥' }],
      answer: () => new Promise((resolve) => (refuse = resolve)),
    });
    await userEvent.click(chip('🔥'));
    await expect.element(chip('🔥')).toHaveAttribute('aria-pressed', 'true');

    refuse(scriptedError('BAD_REQUEST', 'no'));
    await expect.element(chip('🔥')).toHaveAttribute('aria-pressed', 'false');
  });

  test('shows a live reaction once, however often it arrives, and drops it when taken back', async () => {
    renderChat();
    await expect.element(text()).toBeVisible();
    live(SAM, '🔥', true);
    live(SAM, '🔥', true);
    await expect.element(chip('🔥')).toHaveAccessibleName('🔥 from sam');

    live(SAM, '🔥', false);
    await expect.element(chip('🔥')).not.toBeInTheDocument();
  });

  test('without the flag, shows no reactions, live ones included, and no React button', async () => {
    renderChat({ flag: false, reactions: [{ userId: SAM, reaction: '🎉' }] });
    await expect.element(text()).toBeVisible();
    live(SAM, '🔥', true);
    await userEvent.hover(text());

    await expect.element(page.getByRole('button', { name: 'Reply' })).toBeVisible();
    expect(page.getByRole('button', { name: 'React' }).query()).toBeNull();
    expect(chip('🎉').query()).toBeNull();
    expect(chip('🔥').query()).toBeNull();
  });

  test('picks any emoji by name, beyond the composer picker, with the actions kept open', async () => {
    renderChat();
    await userEvent.hover(text());
    await userEvent.click(page.getByRole('button', { name: 'React' }));
    const search = page.getByPlaceholder('Search');
    await userEvent.fill(search, 'flamingo');
    await expect.element(page.getByRole('button', { name: 'React' })).toBeVisible();
    await userEvent.click(page.getByRole('button', { name: 'flamingo' }));

    await expect.element(chip('🦩')).toHaveAccessibleName('🦩 from You');
    expect(sent).toEqual([{ messageId: 100, reaction: '🦩', active: true }]);
  });

  test('on touch, a tap on the message shows its actions and a second tap hides them', async () => {
    h.hover = false;
    await page.viewport(390, 844);
    renderChat();
    await expect.element(text()).toBeVisible();
    // Dispatched, not clicked: a real pointer would also hover the row, which shows them by itself.
    const tap = () => (text().element() as HTMLElement).click();
    const react = page.getByRole('button', { name: 'React', includeHidden: true });
    await expect.element(react).not.toBeVisible();

    tap();
    await expect.element(react).toBeVisible();
    tap();
    await expect.element(react).not.toBeVisible();
  });
});
