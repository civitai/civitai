/**
 * The creator card's name row at a narrow card width, with the action buttons that creators with a
 * shop, tips and chat get.
 *
 * The name side used to be the only part of the row that shrank, so a card too narrow for the
 * actions left the name a few pixels ("V", "Jo"). The actions now wrap under the name when they do
 * not fit, and stay beside it when they do.
 *
 * `geometry` project: the wrapping comes from real flex layout, which the `component` tier (no
 * stylesheet) does not have. The actions are plain fixed-size boxes so the test does not depend on
 * Mantine button sizes, which differ with zoom and account settings.
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { cleanup } from 'vitest-browser-react';
import type * as BrowserSettings from '~/providers/BrowserSettingsProvider';
import type * as FeatureFlags from '~/providers/FeatureFlagsProvider';
import type * as Trpc from '~/utils/trpc';
import { box, renderAtViewport } from '../../../test/geometry-setup';

vi.mock('~/utils/trpc', async (importOriginal) => {
  const { makeTrpcProxy } = await import('../../../test/trpcProxyStub');
  return { ...(await importOriginal<typeof Trpc>()), trpc: makeTrpcProxy({}) };
});

vi.mock('~/providers/FeatureFlagsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof FeatureFlags>()),
  useFeatureFlags: () => ({}),
}));

// Avatar cosmetics and backgrounds read the viewer's Autoplay GIFs setting through this mock.
const browsingSettings: { autoplayGifs?: boolean } = {};
vi.mock('~/providers/BrowserSettingsProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof BrowserSettings>()),
  useBrowsingSettings: (selector: (s: object) => unknown) => selector(browsingSettings),
}));
vi.mock('~/hooks/useCurrentUser', () => ({ useCurrentUser: () => null }));

const { IntersectionObserverProvider } = await import(
  '~/components/IntersectionObserver/IntersectionObserverProvider'
);
const { CreatorCardSimple } = await import('~/components/CreatorCard/CreatorCardSimple');

// An absolute URL passes through getEdgeUrl untouched, so the real clip loads with no mock.
const clip = new URL('../../utils/metadata/__tests__/fixtures/video/core.webm', import.meta.url)
  .href;

const CARD_WIDTH = 320;
const NAME = 'AVeryLongCreatorNameThatFillsAnyRoom';
/** Below this the name reads as "V" / "Jo". */
const MIN_NAME_WIDTH = 100;

async function renderCard(buttonWidths: number[]) {
  await renderAtViewport(
    <IntersectionObserverProvider>
      <div style={{ width: CARD_WIDTH }}>
        <CreatorCardSimple
          user={{ id: 7, username: NAME }}
          actions={() => (
            <div data-testid="actions" style={{ display: 'flex', gap: 8, flexWrap: 'nowrap' }}>
              {buttonWidths.map((w, i) => (
                <button key={i} type="button" style={{ width: w, height: 32, flexShrink: 0 }} />
              ))}
            </div>
          )}
        />
      </div>
    </IntersectionObserverProvider>,
    { width: 390, height: 844 }
  );
  await vi.waitFor(() => expect(page.getByTestId('actions').element()).toBeTruthy());
  const name = page.getByText(NAME).element();
  const actions = page.getByTestId('actions').element();
  return { name: box(name), actions: box(actions) };
}

afterEach(() => cleanup());

describe('CreatorCardSimple name row at a 320px card', () => {
  test.each([
    ['shop, tip, chat and a 100px Unfollow at 32px', [32, 32, 32, 100]],
    ['the same four at 48px', [48, 48, 48, 100]],
  ])('keeps the name readable with %s', async (_label, widths) => {
    const { name, actions } = await renderCard(widths);
    expect(name.width).toBeGreaterThanOrEqual(MIN_NAME_WIDTH);
    // Wrapped actions sit below the name, in a row of their own.
    expect(actions.top).toBeGreaterThanOrEqual(name.bottom);
  });

  test('keeps two icon actions on the same row as the name', async () => {
    const { name, actions } = await renderCard([32, 32]);
    expect(name.width).toBeGreaterThanOrEqual(MIN_NAME_WIDTH);
    expect(actions.top).toBeLessThan(name.bottom);
  });
});

async function renderVideoBackgroundCard() {
  await renderAtViewport(
    <IntersectionObserverProvider>
      <div style={{ width: CARD_WIDTH }}>
        <CreatorCardSimple
          user={{ id: 7, username: NAME }}
          cosmeticOverwrites={[
            {
              id: 1,
              type: 'ProfileBackground',
              name: 'video bg',
              data: { url: clip, type: 'video' },
            } as never,
          ]}
        />
      </div>
    </IntersectionObserverProvider>,
    { width: 390, height: 844 }
  );
  await vi.waitFor(() => expect(document.querySelector('video')).toBeTruthy());
  const name = page.getByText(NAME).element();
  const { left, top, width, height } = name.getBoundingClientRect();
  return { name, x: left + width / 2, y: top + height / 2 };
}

describe('CreatorCardSimple with a video profile background', () => {
  test('the pointer lands on the username link, not the background video', async () => {
    const { name, x, y } = await renderVideoBackgroundCard();
    const hit = document.elementFromPoint(x, y);
    expect(hit?.tagName).not.toBe('VIDEO');
    expect(hit?.closest('a')).toBe(name.closest('a'));
  });

  // Firefox builds its context menu from more than the top hit (inferred, not reproduced in
  // Playwright): a <video> anywhere in the stack at the point wins the menu over the link.
  test('no video sits anywhere under the username', async () => {
    const { x, y } = await renderVideoBackgroundCard();
    const tags = document.elementsFromPoint(x, y).map((el) => el.tagName);
    expect(tags).not.toContain('VIDEO');
  });

  test('with Autoplay GIFs on, the background video still plays and loops', async () => {
    browsingSettings.autoplayGifs = true;
    await renderVideoBackgroundCard();
    const video = document.querySelector('video') as HTMLVideoElement;
    // Playback is driven by EdgeVideo (play() once in view), not the autoplay attribute.
    await vi.waitFor(() => expect(video.paused).toBe(false));
    expect(video.loop).toBe(true);
  });

  // Justin reversed the #11062 video carve-out: a page shows few cards, so video plays too.
  test('with Autoplay GIFs off, the background video still plays and loops', async () => {
    browsingSettings.autoplayGifs = false;
    await renderVideoBackgroundCard();
    const video = document.querySelector('video') as HTMLVideoElement;
    await vi.waitFor(() => expect(video.paused).toBe(false));
    expect(video.loop).toBe(true);
  });
});

// Policy from civitai/civitai#11062 (hq:creator_card_animated_kpj7): purchased animated cosmetics
// animate whatever Autoplay GIFs says, video backgrounds included.
describe('CreatorCardSimple with an animated image profile background', () => {
  // A GIF/WebP background has type 'image' and no video metadata, so EdgeMedia2 defaults it to
  // still when Autoplay GIFs is off; the card passes anim explicitly to keep it animated.
  async function renderImageBackgroundCard() {
    await renderAtViewport(
      <IntersectionObserverProvider>
        <div style={{ width: CARD_WIDTH }}>
          <CreatorCardSimple
            user={{ id: 7, username: NAME }}
            cosmeticOverwrites={[
              {
                id: 2,
                type: 'ProfileBackground',
                name: 'image bg',
                data: {
                  url: 'f24b5896-5c00-4401-afef-f34da573b46f',
                  type: 'image',
                  animated: true,
                },
              } as never,
            ]}
          />
        </div>
      </IntersectionObserverProvider>,
      { width: 390, height: 844 }
    );
    await vi.waitFor(() =>
      expect(
        document.querySelector('img[src*="f24b5896-5c00-4401-afef-f34da573b46f"]')
      ).toBeTruthy()
    );
    return (
      document.querySelector('img[src*="f24b5896-5c00-4401-afef-f34da573b46f"]') as HTMLImageElement
    ).getAttribute('src') as string;
  }

  test('with Autoplay GIFs on, the background is requested animated', async () => {
    browsingSettings.autoplayGifs = true;
    expect(await renderImageBackgroundCard()).not.toContain('anim=false');
  });

  test('with Autoplay GIFs off, the background is still requested animated', async () => {
    browsingSettings.autoplayGifs = false;
    expect(await renderImageBackgroundCard()).not.toContain('anim=false');
  });
});

// Avatar cosmetics bought in the shop (frame, animated badge) play whatever the Autoplay GIFs
// setting says (civitai/civitai#11062); only a caller's explicit autoplayAnimations={false} stills them.
describe('UserAvatarSimple animated cosmetics', () => {
  const FRAME = '11111111-1111-4111-8111-111111111111';
  const BADGE = '22222222-2222-4222-8222-222222222222';

  async function renderAvatar(autoplayGifs: boolean, autoplayAnimations?: boolean) {
    browsingSettings.autoplayGifs = autoplayGifs;
    const { UserAvatarSimple } = await import('~/components/UserAvatar/UserAvatarSimple');
    const cosmetics = [
      { cosmetic: { type: 'ProfileDecoration', name: 'frame', data: { url: FRAME } } },
      { cosmetic: { type: 'Badge', name: 'badge', data: { url: BADGE, animated: true } } },
    ];
    await renderAtViewport(
      <UserAvatarSimple
        id={7}
        username="tester"
        cosmetics={cosmetics as never}
        profilePicture={{ id: 1, url: 'x', nsfwLevel: 1, ingestion: 'Scanned' } as never}
        autoplayAnimations={autoplayAnimations}
        withHoverCard={false}
      />,
      { width: 390, height: 844 }
    );
    const src = (id: string) =>
      document.querySelector(`img[src*="${id}"]`)?.getAttribute('src') ?? '';
    await vi.waitFor(() => expect(src(FRAME) && src(BADGE)).toBeTruthy());
    return { frame: src(FRAME), badge: src(BADGE) };
  }

  test('animate with Autoplay GIFs off', async () => {
    const { frame, badge } = await renderAvatar(false);
    expect(frame).not.toContain('anim=false');
    expect(badge).not.toContain('anim=false');
  });

  test('animate with Autoplay GIFs on', async () => {
    const { frame, badge } = await renderAvatar(true);
    expect(frame).not.toContain('anim=false');
    expect(badge).not.toContain('anim=false');
  });

  test('stay still when the caller passes autoplayAnimations={false}', async () => {
    const { frame, badge } = await renderAvatar(true, false);
    expect(frame).toContain('anim=false');
    expect(badge).toContain('anim=false');
  });
});
