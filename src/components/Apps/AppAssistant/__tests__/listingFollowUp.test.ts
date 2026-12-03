// @vitest-environment happy-dom
import type { ChatToolCall, ChatToolResult } from '@civitai/components-chat/civitai-chat';
import { describe, expect, it, vi } from 'vitest';
import {
  LISTING_FOLLOW_UP_BUTTON,
  LISTING_FOLLOW_UP_MESSAGE,
  createSubmitCards,
  sendAsUser,
  type PreparedSubmit,
  type SubmitReceipt,
  type UserMessageChat,
} from '~/components/Apps/AppAssistant/assistantSubmit';

/**
 * The sent card's "Help me finish the listing" button, and what it waits on.
 *
 * 🔴 ONE PRESS, ONE MESSAGE — BUT ONLY ONE THAT WENT. The button used to disable itself the moment
 * it was pressed, before anything knew whether the message was sent, so a message the chat did not
 * send (a reply still running, the chat holding, the page keeping it back, a send that threw) left
 * the user with a dead button and no way to ask again. It now stays disabled while the message is
 * sent, comes back when it did not go, and stays disabled once it went.
 */

const OFFER = 'offer-1';
const SANDBOX = 'sandbox-1';

const prepared: PreparedSubmit = {
  bundle: new Blob(['zip']),
  manifest: { blockId: 'orbit', name: 'Orbit', version: '0.2.0' },
};
/** A sent submit whose listing still needs something App Assistant can help with. */
const receipt: SubmitReceipt = {
  publishRequestId: 'pubreq_1',
  slug: 'orbit',
  version: '0.2.0',
  listing: {
    approvalBlocked: true,
    nextStep: "Add a cover on your listing's Media tab before a moderator can approve it.",
    required: [],
    recommended: [],
    problems: [{ code: 'missing-cover', blocking: true }],
  },
};

type Deferred = { resolve(went: boolean): void; reject(error: unknown): void };

/** A sent card, with its help button, whose `followUp` resolves as each test says. */
async function sentCard(followUp: () => Promise<boolean>) {
  const cards = createSubmitCards({
    prepare: async () => prepared,
    send: async () => receipt,
    followUp,
  });
  const output = { awaitsUser: true, submit: OFFER };
  cards.onToolResult(
    { name: 'submit_for_review', output, isError: false } as unknown as ChatToolResult,
    SANDBOX
  );
  const card = cards.render({
    name: 'submit_for_review',
    input: {},
    output,
    state: 'done',
  } as unknown as ChatToolCall)!;
  const submit = () =>
    [...card.querySelectorAll('button')].find((b) => b.textContent === 'Submit for review');
  await vi.waitFor(() => expect(submit()).toBeTruthy());
  submit()!.click();
  const help = () =>
    card.querySelector<HTMLButtonElement>('[data-testid="app-assistant-submit-listing-follow-up"]');
  await vi.waitFor(() => expect(help()?.textContent).toBe(LISTING_FOLLOW_UP_BUTTON));
  return help()!;
}

/** A `followUp` the test settles by hand, recording each call. */
function controlledFollowUp() {
  const pending: Deferred[] = [];
  const followUp = vi.fn(
    () =>
      new Promise<boolean>((resolve, reject) => {
        pending.push({ resolve, reject });
      })
  );
  return { followUp, pending };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe('🔴 the "Help me finish the listing" button', () => {
  it('is disabled while the message is sent, and STAYS disabled once it went', async () => {
    const { followUp, pending } = controlledFollowUp();
    const help = await sentCard(followUp);
    expect(help.disabled).toBe(false);
    help.click();
    expect(followUp).toHaveBeenCalledTimes(1);
    expect(help.disabled).toBe(true);
    // A second press while it is sent asks nothing.
    help.click();
    expect(followUp).toHaveBeenCalledTimes(1);
    pending[0]!.resolve(true);
    await settle();
    expect(help.disabled).toBe(true);
  });

  it('🔴 comes back when the message did not go, so the user can ask again', async () => {
    const { followUp, pending } = controlledFollowUp();
    const help = await sentCard(followUp);
    help.click();
    expect(help.disabled).toBe(true);
    pending[0]!.resolve(false);
    await vi.waitFor(() => expect(help.disabled).toBe(false));
    // And the second press is a real second ask.
    help.click();
    expect(followUp).toHaveBeenCalledTimes(2);
    expect(help.disabled).toBe(true);
  });

  it('🔴 comes back when sending threw', async () => {
    const { followUp, pending } = controlledFollowUp();
    const help = await sentCard(followUp);
    help.click();
    pending[0]!.reject(new Error('chat gone'));
    await vi.waitFor(() => expect(help.disabled).toBe(false));
  });

  it('comes back when `followUp` throws before it returns a promise', async () => {
    const followUp = vi.fn((): Promise<boolean> => {
      throw new Error('no chat');
    });
    const help = await sentCard(followUp);
    help.click();
    await vi.waitFor(() => expect(help.disabled).toBe(false));
  });
});

/** A chat stand-in: `send()` dispatches `before-send` only when `dispatches` says it would. */
function fakeChat({
  dispatches = true,
  cancel = false,
  queue = false,
  sendError,
  otherText,
}: {
  dispatches?: boolean;
  /** The page's own `before-send` listener cancels it (registered before `sendAsUser`'s). */
  cancel?: boolean;
  /** The page's listener keeps it back to send later. */
  queue?: boolean;
  sendError?: Error;
  /** A `before-send` for some other message fires instead. */
  otherText?: string;
}) {
  const target = new EventTarget();
  target.addEventListener('before-send', (event) => {
    const detail = (event as CustomEvent<{ queue(): unknown }>).detail;
    if (cancel) event.preventDefault();
    if (queue) detail.queue();
  });
  const chat = {
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    async send(text: string) {
      if (sendError) throw sendError;
      if (!dispatches) return;
      target.dispatchEvent(
        new CustomEvent('before-send', {
          detail: { text: otherText ?? text, queue: () => ({}) },
          cancelable: true,
        })
      );
    },
  };
  return chat as unknown as UserMessageChat;
}

describe('🔴 sendAsUser: whether the message went', () => {
  it('true when the chat let it go', async () => {
    await expect(sendAsUser(fakeChat({}), LISTING_FOLLOW_UP_MESSAGE)).resolves.toBe(true);
  });

  it('true when the page keeps it back to send later (it waits to go)', async () => {
    await expect(sendAsUser(fakeChat({ queue: true }), LISTING_FOLLOW_UP_MESSAGE)).resolves.toBe(
      true
    );
  });

  it('🔴 false when the chat did not send it (a reply running, or holding): no before-send fired', async () => {
    await expect(
      sendAsUser(fakeChat({ dispatches: false }), LISTING_FOLLOW_UP_MESSAGE)
    ).resolves.toBe(false);
  });

  it('🔴 false when the page cancelled it', async () => {
    await expect(sendAsUser(fakeChat({ cancel: true }), LISTING_FOLLOW_UP_MESSAGE)).resolves.toBe(
      false
    );
  });

  it('false when the before-send that fired was for another message', async () => {
    await expect(
      sendAsUser(fakeChat({ otherText: 'something else' }), LISTING_FOLLOW_UP_MESSAGE)
    ).resolves.toBe(false);
  });

  it('false with no chat', async () => {
    await expect(sendAsUser(null, LISTING_FOLLOW_UP_MESSAGE)).resolves.toBe(false);
  });

  it('rejects when send() throws, and stops listening either way', async () => {
    const chat = fakeChat({ sendError: new Error('boom') });
    const remove = vi.spyOn(chat, 'removeEventListener');
    await expect(sendAsUser(chat, LISTING_FOLLOW_UP_MESSAGE)).rejects.toThrow('boom');
    expect(remove).toHaveBeenCalledWith('before-send', expect.any(Function));
  });
});
