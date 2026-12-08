import { describe, expect, test, vi } from 'vitest';
import { PUBLISH_APP_SOURCE, createSourcePublishTools } from '@civitai/app-assistant';
import type { ChatToolCall } from '@civitai/components-chat/civitai-chat';
import {
  SOURCE_FAILED_TEXT,
  SOURCE_OFFER_NOT_LIVE,
  createSourcePublishCards,
  sourceDoneText,
  sourceWhatText,
} from '~/components/Apps/AppAssistant/assistantSourcePublish';

/**
 * The "make the source public" card: the assistant's `publish_app_source` call only offers; the
 * user's press is what calls civitai, as them. A refusal (the secret scan's findings) is shown in
 * civitai's words and the button comes back.
 */

const tool = createSourcePublishTools({
  current: () => 'pixel-garden',
  nextId: () => 'offer-1',
  listingStatus: async () => 'approved',
})[PUBLISH_APP_SOURCE]!;

async function offerCall(makePublic: boolean) {
  const output = await tool.execute({ public: makePublic });
  const call = {
    id: 'call-1',
    name: PUBLISH_APP_SOURCE,
    input: { public: makePublic },
    output,
    state: 'done',
  } as unknown as ChatToolCall;
  return { call, result: { name: PUBLISH_APP_SOURCE, input: call.input, output, isError: false } };
}

const mount = (el: HTMLElement | undefined) => {
  expect(el).toBeDefined();
  document.body.replaceChildren(el!);
  return el!;
};
const button = (el: HTMLElement) => el.querySelector('button');

describe('publish_app_source card', () => {
  test('a live offer shows what publishing means, and only the press calls civitai', async () => {
    const setPublic = vi.fn(async () => ({
      public: true,
      url: 'https://git.example.test/civitai-apps-src/pixel-garden',
    }));
    const cards = createSourcePublishCards({ setPublic });
    const { call, result } = await offerCall(true);
    cards.onToolResult(result);
    const el = mount(cards.render(call));
    expect(el.textContent).toContain(sourceWhatText('pixel-garden', true));
    expect(setPublic).not.toHaveBeenCalled();
    button(el)!.click();
    await expect.poll(() => el.textContent).toContain('The source is public on Civitai');
    expect(setPublic).toHaveBeenCalledExactlyOnceWith({ app: 'pixel-garden', public: true });
    expect(el.textContent).toContain(
      sourceDoneText({
        public: true,
        url: 'https://git.example.test/civitai-apps-src/pixel-garden',
      })
    );
    expect(button(el)).toBeNull();
  });

  test('a refusal is shown in civitai’s words and the button comes back', async () => {
    const refusal = Object.assign(new Error('The source was not made public: … (path:env)'), {
      data: { code: 'PRECONDITION_FAILED' },
    });
    const setPublic = vi
      .fn()
      .mockRejectedValueOnce(refusal)
      .mockRejectedValueOnce(new Error('socket hang up'));
    const cards = createSourcePublishCards({ setPublic });
    const { call, result } = await offerCall(true);
    cards.onToolResult(result);
    const el = mount(cards.render(call));
    button(el)!.click();
    await expect.poll(() => el.textContent).toContain(refusal.message);
    button(el)!.click();
    await expect.poll(() => el.textContent).toContain(SOURCE_FAILED_TEXT);
    // Anything else is not civitai's word: the generic retry note, never the raw error.
    expect(el.textContent).toContain(SOURCE_FAILED_TEXT);
    expect(el.textContent).not.toContain('socket hang up');
    expect(button(el)).not.toBeNull();
  });

  test('an offer shown again from a saved chat has no button', async () => {
    const setPublic = vi.fn();
    const cards = createSourcePublishCards({ setPublic });
    const el = mount(cards.render((await offerCall(false)).call));
    expect(el.textContent).toContain(SOURCE_OFFER_NOT_LIVE);
    expect(button(el)).toBeNull();
  });
});
