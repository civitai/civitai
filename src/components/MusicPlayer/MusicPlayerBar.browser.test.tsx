// The real cascade, so the bar lays out (and the waveform has a width to seek across) as it does on
// the site.
import '../../../test/cascade-layer-order.css';
import '@mantine/core/styles.layer.css';
import '~/styles/globals.css';
import { DEFAULT_THEME, Modal } from '@mantine/core';
import { encode } from 'blurhash';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { LOADABLE_IMAGE_DATA_URI, renderWithProviders } from '../../../test/component-setup';
import { recordImageLoadErrors } from '../../../test/image-load-errors';
import type * as BrowsingLevelProvider from '~/components/BrowsingLevel/BrowsingLevelProvider';
import type * as MusicPlayerAudioModule from '~/components/MusicPlayer/MusicPlayerAudio';
import type * as ToursProvider from '~/components/Tours/ToursProvider';
import type { PlayerSongCover } from '~/server/services/post.service';
import type { MusicTrack } from '~/store/music-player.store';
import type * as Trpc from '~/utils/trpc';

const mocks = vi.hoisted(() => ({
  browsingLevel: 1,
  openAddToCollectionModal: vi.fn(),
  seekMusicPlayer: vi.fn(),
}));

vi.mock('~/utils/trpc', async (importOriginal) => {
  const actual = await importOriginal<typeof Trpc>();
  const { withSongCoversStub } = await import('./__tests__/song-covers-trpc-stub');
  return { ...actual, trpc: withSongCoversStub(actual.trpc) };
});
vi.mock('~/components/BrowsingLevel/BrowsingLevelProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof BrowsingLevelProvider>()),
  useBrowsingLevelDebounced: () => mocks.browsingLevel,
}));
vi.mock('~/components/Dialog/triggers/add-to-collection', () => ({
  openAddToCollectionModal: mocks.openAddToCollectionModal,
}));
vi.mock('~/components/Tours/ToursProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof ToursProvider>()),
  useTourContext: () => ({ running: false, pauseTour: vi.fn(), activeTour: null }),
}));
vi.mock('~/components/MusicPlayer/MusicPlayerAudio', async (importOriginal) => ({
  ...(await importOriginal<typeof MusicPlayerAudioModule>()),
  seekMusicPlayer: mocks.seekMusicPlayer,
}));

import {
  savedSongs,
  songCovers,
  songDetails,
  timedComments,
} from '~/components/MusicPlayer/__tests__/song-covers-trpc-stub';
import { SignedOutSessionProvider } from '~/components/CivitaiWrapped/CivitaiSessionProvider';
import { BrowsingModeOverrideCtx } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { DialogProvider, useDialogContext } from '~/components/Dialog/DialogProvider';
import { dialogStore } from '~/components/Dialog/dialogStore';
import {
  ACCENT_FILL,
  ACCENT_TEXT,
  PRIMARY_FILL,
  PRIMARY_TEXT,
} from '~/components/MusicPlayer/music-accent';
import { MusicPlayerBar } from '~/components/MusicPlayer/MusicPlayerBar';
import { MusicPlayerMinimized } from '~/components/MusicPlayer/MusicPlayerMinimized';
import { songTrack } from '~/components/MusicPlayer/PostSong';
import {
  allBrowsingLevelsFlag,
  nsfwBrowsingLevelsFlag,
} from '~/shared/constants/browsingLevel.constants';
import { useMusicPlayerStore, useMusicPlayheadStore } from '~/store/music-player.store';

// A cover's <img> that rendered, recorded when its load fails (see the helper).
const failedCovers = recordImageLoadErrors();

const SONG_ID = 1;
const song: MusicTrack = {
  id: SONG_ID,
  url: 'song-key',
  title: 'Midnight Arcade',
  durationSec: 212,
  creator: { id: 2, username: 'neonwave' },
};

function flatHash(r: number, g: number, b: number) {
  const pixels = new Uint8ClampedArray(16 * 4);
  for (let i = 0; i < 16; i++) pixels.set([r, g, b, 255], i * 4);
  return encode(pixels, 4, 4, 4, 3);
}
const coverRated = (nsfwLevel: number): PlayerSongCover => ({
  songId: SONG_ID,
  id: 50,
  url: LOADABLE_IMAGE_DATA_URI,
  hash: flatHash(0xe6, 0x49, 0x80),
  nsfwLevel,
});

/** The song as a feed lists it, its creator wearing a badge and an avatar decoration. */
const dressedSong = () =>
  songTrack({
    id: SONG_ID,
    url: 'song-key',
    metadata: { title: 'Midnight Arcade', duration: 212 },
    user: {
      id: 2,
      username: 'neonwave',
      cosmetics: [
        { cosmetic: { id: 5, type: 'Badge', name: 'Gold badge', data: { url: 'badge.png' } } },
        { cosmetic: { id: 6, type: 'ProfileDecoration', name: 'Halo', data: { url: 'halo.png' } } },
      ],
    } as never,
  });
const expectDressedCreator = async () => {
  await expect.element(page.getByRole('img', { name: 'Gold badge' })).toBeInTheDocument();
  expect(document.querySelector('img[src*="halo.png"]')).not.toBeNull();
};

const player = () => useMusicPlayerStore.getState();
/** The element a pointer at the middle of `el` lands on. */
const hitAt = (el: Element) => {
  const { left, top, width, height } = el.getBoundingClientRect();
  return document.elementFromPoint(left + width / 2, top + height / 2);
};
const bar = () => document.querySelector('[data-music-player-bar]') as HTMLElement;
const button = (name: string) => page.getByRole('button', { name, exact: true });

beforeEach(async () => {
  // The desktop width the bar is drawn for; the phone layout has its own test.
  await page.viewport(1440, 800);
  vi.clearAllMocks();
  songCovers.reset();
  savedSongs.reset();
  mocks.browsingLevel = 1;
  window.isAuthed = true;
  player().close();
  player().playTrack(song);
  useMusicPlayheadStore.setState({ currentTime: 84, duration: 212 });
});

describe('the global player bar', () => {
  test('shows every control by name, the song, and the time as m:ss', async () => {
    await renderWithProviders(<MusicPlayerBar />);

    for (const name of [
      'Minimize player',
      'Shuffle',
      'Previous',
      'Pause',
      'Next',
      'Repeat',
      'Save',
      'Up next',
      'Mute',
      'Close player',
    ])
      await expect.element(button(name)).toBeInTheDocument();
    await expect.element(page.getByText('Midnight Arcade')).toBeInTheDocument();
    await expect.element(page.getByText('neonwave')).toBeInTheDocument();
    await expect.element(page.getByText('1:24')).toBeInTheDocument();
    await expect.element(page.getByText('3:32')).toBeInTheDocument();
  });

  test("the cover and title open the song's detail; the creator opens their music tab", async () => {
    await renderWithProviders(<MusicPlayerBar />);
    const region = page.getByRole('region', { name: 'Music player' });
    const detailLinks = region
      .getByRole('link')
      .elements()
      .filter((el) => el.getAttribute('href')?.includes(`/images/${SONG_ID}`));
    // The cover, and the title.
    expect(detailLinks).toHaveLength(2);
    expect(detailLinks[1].textContent).toBe('Midnight Arcade');
    await expect
      .element(region.getByRole('link', { name: 'neonwave' }))
      .toHaveAttribute('href', '/user/neonwave/music');
  });

  test('the creator shows with their avatar decoration and badge, still linking to their music', async () => {
    player().playTrack(dressedSong());
    await renderWithProviders(<MusicPlayerBar />);
    await expectDressedCreator();
    await expect
      .element(
        page.getByRole('region', { name: 'Music player' }).getByRole('link', { name: /neonwave/ })
      )
      .toHaveAttribute('href', '/user/neonwave/music');
  });

  test('shows no playing animation beside the song name', async () => {
    await renderWithProviders(<MusicPlayerBar />);
    const title = page.getByRole('link', { name: 'Midnight Arcade' }).last();
    await expect.element(title).toBeInTheDocument();
    expect(player().playing).toBe(true);
    expect(title.element().parentElement!.querySelector('[aria-hidden]')).toBeNull();
  });

  for (const scheme of ['light', 'dark'])
    test(`its times read at WCAG AA in ${scheme} mode`, async () => {
      await renderWithProviders(<MusicPlayerBar />);
      await expect.element(page.getByText('3:32')).toBeInTheDocument();
      // After the render: the provider sets the scheme on mount.
      document.documentElement.setAttribute('data-mantine-color-scheme', scheme);
      try {
        const rgb = (css: string) =>
          css
            .match(/[\d.]+/g)!
            .slice(0, 3)
            .map(Number);
        const lum = (c: number[]) =>
          c
            .map((v) => v / 255)
            .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
            .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
        const surface = lum(rgb(getComputedStyle(bar()).backgroundColor));
        for (const time of ['1:24', '3:32']) {
          const text = lum(rgb(getComputedStyle(page.getByText(time).element()).color));
          const ratio = (Math.max(text, surface) + 0.05) / (Math.min(text, surface) + 0.05);
          expect(ratio, time).toBeGreaterThanOrEqual(4.5);
        }
      } finally {
        document.documentElement.removeAttribute('data-mantine-color-scheme');
      }
    });

  for (const scheme of ['light', 'dark'] as const)
    for (const withCover of [true, false])
      test(`its accent toggles read at WCAG AA in ${scheme} mode, ${
        withCover ? "in a cover's accent" : 'in the primary'
      }`, async () => {
        songCovers.served = withCover ? [coverRated(1)] : [];
        useMusicPlayerStore.setState({ shuffle: true, repeat: 'all' });
        // The end colours at once, without the toggles' fade.
        const noFade = document.head.appendChild(document.createElement('style'));
        try {
          noFade.textContent = '* { transition: none !important; }';
          await renderWithProviders(<MusicPlayerBar />);
          await expect.element(button('Pause')).toBeInTheDocument();
          if (withCover)
            await expect
              .poll(() => bar().style.getPropertyValue('--music-accent'))
              .toMatch(/^#[0-9a-f]{6}$/);
          useMusicPlayerStore.setState({ showTimedComments: true });
          await button('Up next').click();
          await expect.element(page.getByRole('region', { name: 'Up next' })).toBeInTheDocument();
          await expect
            .element(button('Hide timed comments'))
            .toHaveAttribute('aria-pressed', 'true');
          // After the render: the provider sets the scheme on mount.
          document.documentElement.setAttribute('data-mantine-color-scheme', scheme);

          /** `[r, g, b, alpha]` (0..255, 0..1) of a computed `rgb()`, `rgba()` or `color(srgb …)`. */
          const parse = (css: string) => {
            const [r, g, b, a = 1] = css.match(/[\d.]+/g)!.map(Number);
            return css.startsWith('color(')
              ? [r * 255, g * 255, b * 255, a]
              : [r, g, b, css.startsWith('rgba') ? a : 1];
          };
          /** `top` (with its alpha) laid over the opaque `under`. */
          const over = ([r, g, b, a]: number[], under: number[]) =>
            [r, g, b].map((c, i) => c * a + under[i] * (1 - a));
          const lum = (c: number[]) =>
            c
              .slice(0, 3)
              .map((v) => v / 255)
              .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
              .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);

          const surface = parse(getComputedStyle(bar()).backgroundColor);
          // The scheme took effect: the bar is dark-6 in dark, gray-0 in light.
          if (scheme === 'dark') expect(lum(surface)).toBeLessThan(0.05);
          else expect(lum(surface)).toBeGreaterThan(0.8);

          // Fills without a cover are Mantine's primary in this scheme, what the text is computed from.
          if (!withCover)
            expect(parse(getComputedStyle(button('Pause').element()).backgroundColor)).toEqual([
              ...parse(
                `rgb(${[1, 3, 5].map((i) => parseInt(PRIMARY_FILL[scheme].slice(i, i + 2), 16))})`
              ),
            ]);

          // The cover's wash behind the bar's left side: its colour at `x`, as the gradient's
          // premultiplied interpolation gives it.
          const wash = bar().querySelector<HTMLElement>(':scope > [class~="-z-10"]');
          expect(!!wash, 'the wash is drawn').toBe(withCover);
          const washAt = (x: number) => {
            if (!wash) return [0, 0, 0, 0];
            const rect = wash.getBoundingClientRect();
            const at = Math.max(0, Math.min(100, ((x - rect.left) / rect.width) * 100));
            const stops = [
              ...getComputedStyle(wash).backgroundImage.matchAll(/(rgba?\([^)]*\))\s+([\d.]+)%/g),
            ].map(([, colour, pos]) => ({ colour: parse(colour), pos: Number(pos) }));
            const i = stops.findIndex((stop) => stop.pos >= at);
            const [from, to] = i <= 0 ? [stops[0], stops[0]] : [stops[i - 1], stops[i]];
            const t = to.pos === from.pos ? 0 : (at - from.pos) / (to.pos - from.pos);
            const alpha = from.colour[3] * (1 - t) + to.colour[3] * t;
            const rgb = [0, 1, 2].map(
              (c) =>
                (from.colour[c] * from.colour[3] * (1 - t) + to.colour[c] * to.colour[3] * t) /
                (alpha || 1)
            );
            return [...rgb, alpha];
          };

          for (const name of ['Shuffle', 'Repeat', 'Hide timed comments', 'Up next']) {
            const toggle = page
              .getByRole('region', { name: 'Music player' })
              .getByRole('button', { name, exact: true })
              .element();
            const { left, width } = toggle.getBoundingClientRect();
            const ground = over(parse(getComputedStyle(toggle).backgroundColor), [
              ...over(washAt(left + width / 2), surface),
            ]);
            const text = lum(parse(getComputedStyle(toggle).color));
            const ratio =
              (Math.max(text, lum(ground)) + 0.05) / (Math.min(text, lum(ground)) + 0.05);
            expect(ratio, name).toBeGreaterThanOrEqual(4.5);
          }

          // The now-playing row's creator in Up next, on the row's tint at its strongest (left) edge.
          const upNext = page.getByRole('region', { name: 'Up next' });
          const panel = upNext.element() as HTMLElement;
          const creator = upNext
            .getByText(song.creator.username)
            .elements()
            .find((el) => el.closest('[style*="linear-gradient"]'))!;
          const row = creator.closest<HTMLElement>('[style*="linear-gradient"]')!;
          const tint = getComputedStyle(row).backgroundImage.match(
            /rgba?\([^)]*\)|color\([^)]*\)/
          )![0];
          const rowGround = lum(over(parse(tint), parse(getComputedStyle(panel).backgroundColor)));
          const creatorText = lum(parse(getComputedStyle(creator).color));
          expect(
            (Math.max(creatorText, rowGround) + 0.05) / (Math.min(creatorText, rowGround) + 0.05),
            'the now-playing creator'
          ).toBeGreaterThanOrEqual(4.5);

          // No element picks a colour of its own: text in the accent's hue is the surface's
          // ACCENT_TEXT, and blue text its PRIMARY_TEXT.
          const probe = (root: HTMLElement, colour: string) => {
            const el = root.appendChild(document.createElement('span'));
            el.style.color = colour;
            const computed = getComputedStyle(el).color;
            el.remove();
            return computed;
          };
          const roots = [bar(), panel];
          const allowed = new Set(
            roots.flatMap((root) => [probe(root, ACCENT_TEXT), probe(root, PRIMARY_TEXT)])
          );
          const picked = [
            ACCENT_FILL,
            'var(--music-accent-2, var(--mantine-primary-color-filled))',
            ...DEFAULT_THEME.colors.blue,
          ]
            .map((colour) => probe(bar(), colour))
            .filter((colour) => !allowed.has(colour));
          // What paints in `color`: an icon, or an element with text of its own.
          const paints = (el: Element) =>
            el instanceof SVGSVGElement ||
            [...el.childNodes].some(
              (node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim()
            );
          const offenders = roots
            .flatMap((root) => [...root.querySelectorAll('*')])
            .filter((el) => paints(el) && picked.includes(getComputedStyle(el).color))
            .map((el) => el.outerHTML.slice(0, 300));
          expect(offenders).toEqual([]);
        } finally {
          document.documentElement.removeAttribute('data-mantine-color-scheme');
          noFade.remove();
          useMusicPlayerStore.setState({ shuffle: false, repeat: 'off' });
        }
      });

  test.each([1280, 1100, 1000, 900, 770])(
    'at %ipx every control is inside the bar, none overlaps another, and the waveform has room',
    async (width) => {
      await page.viewport(width, 800);
      await renderWithProviders(<MusicPlayerBar />);
      await expect.element(page.getByText('Midnight Arcade')).toBeInTheDocument();
      const edge = bar().getBoundingClientRect();
      const controls = [
        ...bar().querySelectorAll<HTMLElement>('button, a, [role="slider"]'),
      ].filter((el) => el.getClientRects().length > 0);
      const boxes = controls.map((el) => ({
        name: el.getAttribute('aria-label') ?? el.textContent,
        box: el.getBoundingClientRect(),
      }));
      for (const { name, box } of boxes) {
        expect(box.left, `${name} starts inside`).toBeGreaterThanOrEqual(edge.left);
        expect(box.right, `${name} ends inside`).toBeLessThanOrEqual(edge.right);
      }
      // The cover and title links share the song; the waveform spans the row between the controls.
      const row = boxes.filter(({ name }) => name !== 'Song progress');
      for (let i = 0; i < row.length; i++)
        for (let j = i + 1; j < row.length; j++) {
          const [a, b] = [row[i].box, row[j].box];
          const apart =
            a.right <= b.left + 0.5 ||
            b.right <= a.left + 0.5 ||
            a.bottom <= b.top + 0.5 ||
            b.bottom <= a.top + 0.5;
          expect(apart, `${row[i].name} / ${row[j].name}`).toBe(true);
        }
      const waveform = page.getByRole('slider', { name: 'Song progress' }).element();
      expect(waveform.getBoundingClientRect().width).toBeGreaterThanOrEqual(120);
      for (const name of ['Minimize player', 'Previous', 'Pause', 'Next', 'Save', 'Up next'])
        await expect.element(button(name)).toBeVisible();
      for (const name of ['Mute', 'Close player']) await expect.element(button(name)).toBeVisible();
      await expect
        .element(button('Show timed comments').or(button('Hide timed comments')))
        .toBeVisible();
      // What makes room on a narrower bar: the volume slider below 1024px; shuffle, repeat and
      // the times below 900px (shuffle and repeat stay in Up next).
      const shown = (el: Element | null) => !!el && el.getClientRects().length > 0;
      expect(shown(page.getByRole('slider', { name: 'Volume' }).query())).toBe(width >= 1024);
      for (const name of ['Shuffle', 'Repeat'])
        expect(shown(button(name).query()), name).toBe(width >= 900);
      for (const time of ['1:24', '3:32'])
        expect(shown(page.getByText(time, { exact: true }).query()), time).toBe(width >= 900);
      // The times inside the bar sit within it, the elapsed one left of the waveform.
      if (width >= 900) {
        const elapsed = page.getByText('1:24', { exact: true }).element().getBoundingClientRect();
        expect(elapsed.right).toBeLessThanOrEqual(waveform.getBoundingClientRect().left);
      }
    }
  );

  test('is slim: 72px tall on desktop', async () => {
    await renderWithProviders(<MusicPlayerBar />);
    await expect.element(page.getByText('Midnight Arcade')).toBeInTheDocument();
    expect(bar().getBoundingClientRect().height).toBe(72);
  });

  test('seeks from the waveform by keyboard and by pointer', async () => {
    // The desktop width the bar is drawn for, so the waveform has room to seek across.
    await page.viewport(1440, 800);
    await renderWithProviders(<MusicPlayerBar />);
    const slider = page.getByRole('slider', { name: 'Song progress' });
    await expect.element(slider).toHaveAttribute('aria-valuetext', '1:24 of 3:32');

    (slider.element() as HTMLElement).focus();
    await userEvent.keyboard('{ArrowRight}');
    expect(mocks.seekMusicPlayer).toHaveBeenLastCalledWith(89);
    await userEvent.keyboard('{ArrowLeft}');
    expect(mocks.seekMusicPlayer).toHaveBeenLastCalledWith(79);

    const { width, height } = slider.element().getBoundingClientRect();
    await userEvent.click(slider, { position: { x: width / 2, y: height / 2 } });
    const seekedTo = mocks.seekMusicPlayer.mock.lastCall?.[0] as number;
    expect(seekedTo).toBeGreaterThan(212 * 0.45);
    expect(seekedTo).toBeLessThan(212 * 0.55);
  });

  test('pauses and plays, swapping the glyph', async () => {
    await renderWithProviders(<MusicPlayerBar />);

    await button('Pause').click();
    expect(player().playing).toBe(false);
    await expect.element(button('Play')).toBeInTheDocument();

    await button('Play').click();
    expect(player().playing).toBe(true);
    await expect.element(button('Pause')).toBeInTheDocument();
  });

  test('the small icon buttons light up on hover like the 36px ones', async () => {
    // The end colour at once, without the fade.
    const noFade = document.head.appendChild(document.createElement('style'));
    noFade.textContent = '* { transition: none !important; }';
    try {
      await renderWithProviders(<MusicPlayerBar />);
      const background = (el: Element) => getComputedStyle(el).backgroundColor;

      await userEvent.hover(button('Save'));
      const hovered = background(button('Save').element());
      expect(hovered).not.toBe('rgba(0, 0, 0, 0)');

      for (const name of ['Shuffle', 'Previous', 'Next', 'Repeat', 'Mute']) {
        expect(background(button(name).element())).toBe('rgba(0, 0, 0, 0)');
        await userEvent.hover(button(name));
        expect(background(button(name).element())).toBe(hovered);
      }
    } finally {
      noFade.remove();
    }
  });

  test('play/pause names itself in a tooltip shown over the bar', async () => {
    await renderWithProviders(<MusicPlayerBar />);

    await userEvent.hover(button('Pause'));
    const tooltip = page.getByRole('tooltip', { name: 'Pause' });
    await expect.element(tooltip).toBeVisible();
    // Tooltips let the pointer through; take it for the hit test, to see what is on top.
    (tooltip.element() as HTMLElement).style.pointerEvents = 'auto';
    expect(tooltip.element().contains(hitAt(tooltip.element()))).toBe(true);
  });

  test('mutes and unmutes from the volume icon', async () => {
    await renderWithProviders(<MusicPlayerBar />);

    await button('Mute').click();
    expect(player().muted).toBe(true);
    await button('Unmute').click();
    expect(player().muted).toBe(false);
  });

  test('takes its accent from a shown cover and carries none without one', async () => {
    songCovers.served = [coverRated(1)];
    const { rerender } = await renderWithProviders(<MusicPlayerBar />);
    await expect.element(button('Pause')).toBeInTheDocument();
    expect(bar().style.getPropertyValue('--music-accent')).toMatch(/^#[0-9a-f]{6}$/);

    songCovers.served = [];
    await rerender(<MusicPlayerBar />);
    expect(bar().style.getPropertyValue('--music-accent')).toBe('');
  });

  test('shows the placeholder and no accent for a cover above the browsing level', async () => {
    songCovers.served = [coverRated(2)];
    mocks.browsingLevel = 1;
    const { rerender } = await renderWithProviders(<MusicPlayerBar />);
    await expect.element(page.getByTestId('music-cover-placeholder')).toBeInTheDocument();
    expect(bar().querySelector('img')).toBeNull();
    expect(bar().style.getPropertyValue('--music-accent')).toBe('');

    mocks.browsingLevel = 1 | 2;
    failedCovers.length = 0;
    await rerender(<MusicPlayerBar />);
    await expect
      .poll(() => failedCovers.some((src) => src.startsWith(LOADABLE_IMAGE_DATA_URI)))
      .toBe(true);
  });

  test('stays above an open dialog: never dimmed, and its controls and Up next still work', async () => {
    function Lightbox() {
      const dialog = useDialogContext();
      return (
        <Modal {...dialog} title="Lightbox">
          Image
        </Modal>
      );
    }
    dialogStore.closeAll();
    await renderWithProviders(
      <div className="flex h-screen flex-col">
        <main className="flex-1">Page</main>
        <MusicPlayerBar />
        <DialogProvider />
      </div>
    );
    dialogStore.trigger({ component: Lightbox });
    await expect.element(page.getByRole('dialog', { name: 'Lightbox' })).toBeVisible();

    const pause = button('Pause').element();
    expect(pause.contains(hitAt(pause))).toBe(true);
    await button('Pause').click();
    expect(player().playing).toBe(false);

    await button('Up next').click();
    const upNext = page.getByRole('region', { name: 'Up next' }).element();
    expect(upNext.contains(hitAt(upNext))).toBe(true);
    dialogStore.closeAll();
  });

  describe('the waveform download', () => {
    // A song no other test decoded: decoded peaks are cached per song for the page's lifetime.
    let songUrl = '';
    let run = 0;
    const songRequests = (fetch: ReturnType<typeof vi.spyOn>) =>
      fetch.mock.calls.filter(([input]: unknown[]) => String(input).includes(songUrl));
    const listen = (listenedSec: number) =>
      act(() =>
        useMusicPlayerStore.setState((s) => ({
          playback: s.playback && { ...s.playback, listenedSec },
        }))
      );
    let fetch: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      songUrl = `waveform-song-${++run}`;
      player().playTrack({ ...song, url: songUrl });
      // Never answers on its own; rejects when aborted.
      fetch = vi
        .spyOn(window, 'fetch')
        .mockImplementation(
          (_, init) =>
            new Promise((_, reject) =>
              init?.signal?.addEventListener('abort', () =>
                reject(new DOMException('Aborted', 'AbortError'))
              )
            )
        );
    });
    afterEach(() => fetch.mockRestore());

    test('starts only after the song has played a second, and stops when the song changes', async () => {
      await renderWithProviders(<MusicPlayerBar />);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(songRequests(fetch)).toHaveLength(0);

      listen(1.2);
      await expect.poll(() => songRequests(fetch)).toHaveLength(1);
      const signal = (songRequests(fetch)[0][1] as RequestInit).signal as AbortSignal;
      expect(signal.aborted).toBe(false);

      act(() => player().playTrack({ ...song, id: 7, url: 'other-song' }));
      expect(signal.aborted).toBe(true);
    });

    test('starts again when the bar mounts again over a song already listened to', async () => {
      const first = await renderWithProviders(<MusicPlayerBar />);
      listen(1.2);
      await expect.poll(() => songRequests(fetch)).toHaveLength(1);
      await first.unmount();
      await renderWithProviders(<MusicPlayerBar />);
      await expect.poll(() => songRequests(fetch)).toHaveLength(2);
    });

    // After a page load the last song comes back paused where it was, with nothing played yet in
    // this page: it was listened to before, so its waveform is drawn, not a flat line (S18).
    test('starts for a song restored after a page load, while it is still paused', async () => {
      act(() => player().close());
      act(() => player().restore({ track: { ...song, url: songUrl }, positionSec: 84 }));
      expect(player().playing).toBe(false);
      expect(player().playback?.listenedSec).toBe(0);
      await renderWithProviders(<MusicPlayerBar />);
      await expect.poll(() => songRequests(fetch)).toHaveLength(1);
    });

    test('never starts on the phone bar', async () => {
      await page.viewport(390, 800);
      await renderWithProviders(<MusicPlayerBar />);
      listen(30);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(songRequests(fetch)).toHaveLength(0);
    });
  });

  test('saves the playing song to a playlist', async () => {
    await renderWithProviders(<MusicPlayerBar />);

    await button('Save').click();
    expect(mocks.openAddToCollectionModal).toHaveBeenCalledWith({
      props: { imageId: SONG_ID, type: 'Music' },
    });
  });

  test('closes the player', async () => {
    await renderWithProviders(<MusicPlayerBar />);

    await button('Close player').click();
    expect(player().current).toBeNull();
    expect(bar()).toBeNull();
  });

  test('a song that failed to load with nothing to skip to stays on the bar, not playing', async () => {
    act(() => player().markError());
    player().addToUpNext({ ...song, id: 3, title: 'Palm Static' });
    await renderWithProviders(<MusicPlayerBar />);
    await expect.element(page.getByText('Midnight Arcade')).toBeInTheDocument();
    await expect.element(button('Play')).toBeInTheDocument();

    await button('Next').click();
    expect(player().current?.title).toBe('Palm Static');
  });
});

describe('on a phone', () => {
  // The app's session wraps the player; the sheet reads it for the like.
  const renderPhone = () =>
    renderWithProviders(
      <SignedOutSessionProvider>
        <MusicPlayerBar />
      </SignedOutSessionProvider>
    );
  const sheet = () => page.getByRole('dialog', { name: 'Now playing' });
  const inSheet = (name: string) => sheet().getByRole('button', { name, exact: true });
  const openSheet = async () => {
    await button('Open now playing').click();
    await expect.element(sheet()).toBeVisible();
  };
  const timedComment = {
    id: 9,
    timestampSec: 82,
    text: 'that bass drop',
    user: { id: 109, username: 'mira', image: null, profilePicture: null },
  };

  beforeEach(async () => {
    await page.viewport(390, 800);
    timedComments.reset();
    songDetails.reset();
  });

  test('the mini bar shows the cover, song, comments and play/pause, and no timed comments', async () => {
    timedComments.served = { [SONG_ID]: [timedComment] };
    await renderPhone();
    await expect.element(page.getByText('Midnight Arcade')).toBeInTheDocument();
    await expect.element(page.getByText('neonwave')).toBeInTheDocument();
    await expect.element(page.getByTestId('music-cover-placeholder')).toBeInTheDocument();
    const region = page.getByRole('region', { name: 'Music player' });
    const names = region
      .getByRole('button')
      .elements()
      .map((el) => el.getAttribute('aria-label'));
    expect(names).toEqual(['Open now playing', 'Pause']);
    // It opens the song's detail on its Discussion.
    await expect
      .element(region.getByRole('link', { name: 'Comments' }))
      .toHaveAttribute('href', `/images/${SONG_ID}?comments=1`);
    expect(page.getByRole('slider').elements()).toHaveLength(0);
    expect(document.querySelector('[data-testid="timed-comment-strip"]')).toBeNull();
    expect(document.querySelector('[data-testid="timed-comment-label"]')).toBeNull();
    expect(bar().getBoundingClientRect().height).toBe(62);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
  });

  test("the mini bar and the sheet show the creator's avatar decoration and badge", async () => {
    player().playTrack(dressedSong());
    await renderPhone();
    await expectDressedCreator();
    await openSheet();
    await expect.element(sheet().getByRole('img', { name: 'Gold badge' })).toBeInTheDocument();
    await expect
      .element(sheet().getByRole('link', { name: /neonwave/ }))
      .toHaveAttribute('href', '/user/neonwave/music');
    expect(bar().getBoundingClientRect().height).toBe(62);
  });

  test('tapping the song opens the now-playing sheet; play/pause and comments do not', async () => {
    await renderPhone();
    await button('Pause').click();
    expect(player().playing).toBe(false);
    // The comments link would navigate; only whether the tap reaches the bar matters here.
    const comments = page
      .getByRole('region', { name: 'Music player' })
      .getByRole('link', { name: 'Comments' })
      .element();
    comments.addEventListener('click', (e) => e.preventDefault(), { once: true });
    await page
      .getByRole('region', { name: 'Music player' })
      .getByRole('link', { name: 'Comments' })
      .click();
    // Long enough for a sheet the taps had opened to start showing.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(page.getByRole('dialog').elements()).toHaveLength(0);

    await openSheet();
    // It covers the window, mini bar included.
    const box = sheet().element().getBoundingClientRect();
    expect(box.height).toBeCloseTo(800, 0);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
  });

  test('the sheet shows the song, the list it plays from, and a transport that drives the player', async () => {
    const palm = { ...song, id: 3, title: 'Palm Static' };
    player().playTrack(song, { list: { name: 'Synthwave mix', tracks: [song, palm] } });
    await renderPhone();
    await openSheet();

    await expect.element(sheet().getByText('Playing from Synthwave mix')).toBeVisible();
    await expect.element(sheet().getByRole('heading', { name: 'Midnight Arcade' })).toBeVisible();
    await expect
      .element(sheet().getByRole('link', { name: 'neonwave' }))
      .toHaveAttribute('href', '/user/neonwave/music');
    await expect
      .element(sheet().getByRole('slider', { name: 'Song progress' }))
      .toHaveAttribute('aria-valuetext', '1:24 of 3:32');

    await inSheet('Shuffle').click();
    expect(player().shuffle).toBe(true);
    await inSheet('Shuffle').click();
    await inSheet('Repeat').click();
    expect(player().repeat).toBe('all');
    await inSheet('Repeat').click();
    expect(player().repeat).toBe('one');
    await inSheet('Repeat').click();
    expect(player().repeat).toBe('off');
    await inSheet('Pause').click();
    expect(player().playing).toBe(false);
    await inSheet('Next').click();
    expect(player().current?.title).toBe('Palm Static');
    await expect.element(sheet().getByRole('heading', { name: 'Palm Static' })).toBeVisible();
  });

  test('closes by its chevron, Escape and a downward swipe, leaving the song playing', async () => {
    await renderPhone();

    await openSheet();
    await inSheet('Collapse').click();
    await expect.element(sheet()).not.toBeInTheDocument();

    await openSheet();
    await userEvent.keyboard('{Escape}');
    await expect.element(sheet()).not.toBeInTheDocument();

    await openSheet();
    const grab = sheet().getByTestId('now-playing-grab').element();
    const { left, top } = grab.getBoundingClientRect();
    const pointer = (type: string, y: number) =>
      grab.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          pointerId: 1,
          pointerType: 'touch',
          isPrimary: true,
          clientX: left + 20,
          clientY: y,
        })
      );
    pointer('pointerdown', top + 4);
    pointer('pointermove', top + 60);
    pointer('pointermove', top + 160);
    pointer('pointerup', top + 160);
    await expect.element(sheet()).not.toBeInTheDocument();

    expect(player().current?.id).toBe(SONG_ID);
    expect(player().playing).toBe(true);
  });

  test('a short drag does not close it', async () => {
    await renderPhone();
    await openSheet();
    const grab = sheet().getByTestId('now-playing-grab').element();
    const { left, top } = grab.getBoundingClientRect();
    for (const [type, y] of [
      ['pointerdown', top + 4],
      ['pointermove', top + 30],
      ['pointerup', top + 30],
    ] as const)
      grab.dispatchEvent(
        new PointerEvent(type, { bubbles: true, pointerId: 1, clientX: left + 20, clientY: y })
      );
    await new Promise((resolve) => setTimeout(resolve, 300));
    await expect.element(sheet()).toBeVisible();
  });

  test('closes the player from the sheet', async () => {
    await renderPhone();
    await openSheet();
    await inSheet('Close player').click();
    expect(player().current).toBeNull();
    await expect.element(sheet()).not.toBeInTheDocument();
    expect(bar()).toBeNull();
  });

  test('the sheet shows the lines around the playhead, the current one set apart', async () => {
    songDetails.lyrics = {
      [SONG_ID]: [
        { t: null, text: '[Verse 1]' },
        { t: 60_000, text: 'Every high score' },
        { t: 80_000, text: 'Joystick heartbeat' },
        { t: 90_000, text: 'Player two' },
        { t: 100_000, text: 'Game over' },
      ],
    };
    await renderPhone();
    await openSheet();

    const lyrics = sheet().getByTestId('now-playing-lyrics');
    await expect.element(lyrics).toBeVisible();
    const lines = [...lyrics.element().querySelectorAll('p')];
    expect(lines.map((p) => p.textContent)).toEqual([
      'Every high score',
      'Joystick heartbeat',
      'Player two',
    ]);
    const [past, current, next] = lines.map((p) => getComputedStyle(p));
    expect(lines[1].getAttribute('aria-current')).toBe('true');
    expect(current.color).not.toBe(past.color);
    expect(current.color).not.toBe(next.color);
    expect(parseFloat(current.fontSize)).toBeGreaterThan(parseFloat(next.fontSize));
  });

  test('the sheet shows no lyrics block for a song without timed lyrics', async () => {
    songDetails.lyrics = { [SONG_ID]: [{ t: null, text: 'Plain words' }] };
    await renderPhone();
    await openSheet();
    expect(document.querySelector('[data-testid="now-playing-lyrics"]')).toBeNull();
  });

  test('the bottom row counts the song’s comments, which open the song, beside Up next', async () => {
    songDetails.images = {
      [SONG_ID]: {
        id: SONG_ID,
        url: 'song-key',
        type: 'audio',
        nsfwLevel: 1,
        // Nothing to remix: the Remix menu's own tests cover it.
        hasMeta: false,
        stats: { commentCountAllTime: 56 },
        reactions: [],
        user: { id: 2, username: 'neonwave' },
      },
    };
    await renderPhone();
    await openSheet();
    await expect
      .element(sheet().getByRole('link', { name: '56 comments' }))
      .toHaveAttribute('href', expect.stringContaining(`/images/${SONG_ID}`));
    await expect.element(inSheet('Up next')).toBeVisible();
    // Signed out: nothing to save songs to.
    await expect.element(inSheet('Add to Liked Songs')).not.toBeInTheDocument();
    await expect.element(inSheet('Remix this')).not.toBeInTheDocument();
  });

  test('spare height around the cover splits above and below it, not pooled under it', async () => {
    await page.viewport(390, 844);
    await renderPhone();
    await openSheet();
    const art = sheet().getByTestId('music-cover-placeholder').element().getBoundingClientRect();
    const grab = sheet().getByTestId('now-playing-grab').element().getBoundingClientRect();
    const title = sheet()
      .getByRole('heading', { name: 'Midnight Arcade' })
      .element()
      .getBoundingClientRect();
    const above = art.top - grab.bottom;
    const below = title.top - art.bottom;
    expect(Math.abs(below - above)).toBeLessThanOrEqual(4);
  });
});

describe('the Liked Songs heart', () => {
  const listener = { user: { id: 5, username: 'listener' } };
  const heart = (name: string) =>
    page.getByRole('region', { name: 'Music player' }).getByRole('button', { name, exact: true });
  const precedes = (a: Element, b: Element) =>
    !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

  test('on the bar, after the song and before the transport, it shows and flips the saved state', async () => {
    savedSongs.set([SONG_ID]);
    await renderWithProviders(<MusicPlayerBar />, listener);

    const saved = heart('Remove from Liked Songs');
    await expect.element(saved).toHaveAttribute('aria-pressed', 'true');
    expect(precedes(page.getByText('neonwave').element(), saved.element())).toBe(true);
    expect(precedes(saved.element(), button('Shuffle').element())).toBe(true);

    await saved.click();
    await expect.element(heart('Add to Liked Songs')).toHaveAttribute('aria-pressed', 'false');
    expect(savedSongs.toggles).toEqual([SONG_ID]);
  });

  test('ignores a click before the saved list arrives, so a saved song is not removed', async () => {
    await renderWithProviders(<MusicPlayerBar />, listener);
    await heart('Add to Liked Songs').click();
    expect(savedSongs.toggles).toEqual([]);

    savedSongs.set([SONG_ID]);
    await expect.element(heart('Remove from Liked Songs')).toHaveAttribute('aria-pressed', 'true');
  });

  test('is not offered signed out', async () => {
    savedSongs.set([]);
    await renderWithProviders(<MusicPlayerBar />);
    await expect.element(button('Save')).toBeInTheDocument();
    await expect.element(heart('Add to Liked Songs')).not.toBeInTheDocument();
  });

  test('on the phone bar it sits between the comments and play', async () => {
    await page.viewport(390, 800);
    savedSongs.set([]);
    await renderWithProviders(<MusicPlayerBar />, listener);
    await expect.element(heart('Add to Liked Songs')).toBeInTheDocument();
    const controls = [
      ...bar().querySelectorAll<HTMLElement>('button[aria-label], a[aria-label]'),
    ].map((el) => el.getAttribute('aria-label'));
    expect(controls).toEqual(['Open now playing', 'Comments', 'Add to Liked Songs', 'Pause']);

    await heart('Add to Liked Songs').click();
    await expect.element(heart('Remove from Liked Songs')).toHaveAttribute('aria-pressed', 'true');
    expect(savedSongs.toggles).toEqual([SONG_ID]);
  });

  test('the now-playing sheet has the heart in place of a reaction', async () => {
    await page.viewport(390, 800);
    savedSongs.set([SONG_ID]);
    await renderWithProviders(<MusicPlayerBar />, listener);
    await button('Open now playing').click();
    const sheet = page.getByRole('dialog', { name: 'Now playing' });
    await expect
      .element(sheet.getByRole('button', { name: 'Remove from Liked Songs', exact: true }))
      .toHaveAttribute('aria-pressed', 'true');
    await expect
      .element(sheet.getByRole('button', { name: 'Like', exact: true }))
      .not.toBeInTheDocument();
  });
});

describe('a cover the viewer blurs', () => {
  const R = 4;
  // Ids per test: the guard's reveal store outlives a test.
  let coverId = 9500;
  const renderPlayer = async (blurLevels = nsfwBrowsingLevelsFlag) => {
    mocks.browsingLevel = allBrowsingLevelsFlag;
    songCovers.served = [{ ...coverRated(R), id: coverId++ }];
    await renderWithProviders(
      <BrowsingModeOverrideCtx.Provider
        value={{ userBrowsingLevel: allBrowsingLevelsFlag, blurLevels }}
      >
        <MusicPlayerBar />
        <MusicPlayerMinimized />
      </BrowsingModeOverrideCtx.Provider>
    );
  };
  const blurred = () => page.getByTestId('song-cover-blurred').elements().length;

  test('minimized, it is blurred with no toggle', async () => {
    await renderPlayer();
    await expect.poll(blurred).toBe(1);
    await button('Minimize player').click();
    await expect.element(button('Minimize player')).not.toBeInTheDocument();
    await expect.poll(blurred).toBe(1);
    await expect.element(button('Show cover')).not.toBeInTheDocument();
    await expect.element(button('Show')).not.toBeInTheDocument();
    expect(failedCovers).toEqual([]);
  });

  test("the bar's eye shows it without opening the song, then goes", async () => {
    await renderPlayer();
    const pushState = vi.spyOn(window.history, 'pushState');
    await button('Show cover').click();
    await expect.poll(blurred).toBe(0);
    await expect.poll(() => failedCovers.length).toBeGreaterThan(0);
    await expect.element(page.getByRole('button', { name: /cover$/ })).not.toBeInTheDocument();
    expect(pushState).not.toHaveBeenCalled();
    pushState.mockRestore();
  });

  test("a queued song's eye shows its cover without playing it or closing Up next", async () => {
    await renderPlayer();
    songCovers.served = [...songCovers.served, { ...coverRated(R), songId: 2, id: coverId++ }];
    player().addToUpNext({ ...song, id: 2, title: 'Palm Static' });
    await button('Up next').click();
    // The playing song on the bar and in the panel, and the queued one.
    await expect.poll(blurred).toBe(3);
    const upNext = page.getByRole('region', { name: 'Up next' });
    await upNext.getByRole('button', { name: 'Show cover' }).nth(1).click();
    await expect.poll(blurred).toBe(2);
    expect(player().current?.id).toBe(SONG_ID);
    await expect.element(upNext).toBeInTheDocument();
    // The playing song's eye is the same cover as the bar's.
    await upNext.getByRole('button', { name: 'Show cover' }).click();
    await expect.poll(blurred).toBe(0);
  });

  test("on a phone, the bar's eye shows it without opening the player", async () => {
    await page.viewport(390, 800);
    await renderPlayer();
    await button('Show cover').click();
    await expect.poll(blurred).toBe(0);
    await expect.element(button('Open now playing')).toHaveAttribute('aria-expanded', 'false');
  });

  test('on a phone, Show in the open player shows it on the bar too', async () => {
    await page.viewport(390, 800);
    await renderPlayer();
    await expect.poll(blurred).toBe(1);
    await button('Open now playing').click();
    const sheet = page.getByRole('dialog', { name: 'Now playing' });
    await expect.element(sheet.getByText(/Cover.rated/)).toBeVisible();
    await expect.poll(blurred).toBe(2);
    expect(failedCovers).toEqual([]);

    await sheet.getByRole('button', { name: 'Show', exact: true }).click();
    await expect.poll(blurred).toBe(0);
    await expect.poll(() => failedCovers.length).toBeGreaterThan(0);
  });

  test('shows when the viewer turned blurring off', async () => {
    await renderPlayer(0);
    await expect.poll(() => failedCovers.length).toBeGreaterThan(0);
    expect(blurred()).toBe(0);
  });
});
