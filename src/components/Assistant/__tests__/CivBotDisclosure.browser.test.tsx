import { createRef } from 'react';
import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { CivBotDisclosure } from '~/components/Assistant/CivBotDisclosure';
import { renderWithProviders } from '../../../../test/component-setup';

const LINE = 'CivBot is an AI assistant, not a person. It can make mistakes.';

test('shows the AI line on a new chat, and hides it once there are messages', async () => {
  const chat = new EventTarget();
  const chatRef = createRef<EventTarget>();
  (chatRef as { current: EventTarget }).current = chat;
  const change = (saved: boolean) =>
    chat.dispatchEvent(new CustomEvent('chat-change', { detail: { chatId: 'c', saved } }));

  renderWithProviders(<CivBotDisclosure chatRef={chatRef} />);
  await expect.element(page.getByText(LINE)).toBeInTheDocument();

  chat.dispatchEvent(new Event('before-send'));
  await expect.element(page.getByText(LINE)).not.toBeInTheDocument();

  change(false);
  await expect.element(page.getByText(LINE)).toBeInTheDocument();

  change(true);
  await expect.element(page.getByText(LINE)).not.toBeInTheDocument();
});
