// The real cascade: what shows below the stage's `md` container width is decided in CSS.
import '../../../../test/cascade-layer-order.css';
import '@mantine/core/styles.layer.css';
import '~/styles/globals.css';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../../test/component-setup';
import type * as MusicPlayerAudio from '~/components/MusicPlayer/MusicPlayerAudio';
import type * as MoreFromCreator from '~/components/Music/SongDetail/useMoreFromCreator';
import type { LyricLine } from '~/server/schema/media.schema';
import type * as Trpc from '~/utils/trpc';

const lyrics = vi.hoisted(() => ({
  lines: null as LyricLine[] | null,
  status: 'success' as 'success' | 'loading' | 'error',
  queried: [] as { id: number; enabled?: boolean }[],
}));
const moreFrom = vi.hoisted(() => ({ songs: [] as unknown[] }));
const seek = vi.hoisted(() => vi.fn());
/** The song current in the player at each seek, so a seek that lands on the old song shows. */
const seekedSongs = vi.hoisted(() => [] as (number | undefined)[]);

vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof Trpc>()),
  trpc: (await import('../../../../test/trpcProxyStub')).makeTrpcProxy({
    'image.getSongLyrics': {
      useQuery: (input: { id: number }, options?: { enabled?: boolean }) => {
        lyrics.queried.push({ id: input.id, enabled: options?.enabled });
        if (options?.enabled === false) return { data: undefined, isLoading: false };
        if (lyrics.status === 'loading') return { data: undefined, isLoading: true };
        if (lyrics.status === 'error') return { data: undefined, isLoading: false, isError: true };
        return { data: lyrics.lines, isLoading: false, isError: false };
      },
    },
  }),
}));
vi.mock('~/components/Music/SongDetail/useMoreFromCreator', async (importOriginal) => ({
  ...(await importOriginal<typeof MoreFromCreator>()),
  useMoreFromCreator: () => ({
    songs: moreFrom.songs,
    name: 'More from neonwave',
    isLoading: false,
  }),
}));
vi.mock('~/components/MusicPlayer/MusicPlayerAudio', async (importOriginal) => ({
  ...(await importOriginal<typeof MusicPlayerAudio>()),
  seekMusicPlayer: seek,
}));

import { SongDetailStage } from '~/components/Music/SongDetail/SongDetailStage';
import { SongMoreFromCard } from '~/components/Music/SongDetail/SongMoreFromCard';
import { useMusicPlayerStore, useMusicPlayheadStore } from '~/store/music-player.store';

const song = (id: number, title: string, duration = 178) => ({
  id,
  url: `song-${id}.mp3`,
  metadata: { title, duration },
  user: { id: 7, username: 'neonwave' },
});
const midnight = song(1, 'Midnight Arcade');
const palm = song(2, 'Palm Static');

const TIMED: LyricLine[] = [
  { t: null, text: '[Verse 1]' },
  { t: 1000, text: 'Coins in the slot' },
  { t: 5000, text: 'Every high score' },
  { t: null, text: 'hums in blue' },
  { t: 9000, text: 'Joystick heartbeat' },
];

const player = () => useMusicPlayerStore.getState();
const line = (name: string) => page.getByRole('button', { name, exact: true });
const lyricsBox = () => page.getByTestId('song-lyrics');

/** The stage in a container as wide as the detail view's stage column: desktop unless `width`. */
function render(revealed = true, width = 1200) {
  return renderWithProviders(
    <div className="@container" style={{ width, height: 800 }}>
      <SongDetailStage image={midnight} revealed={revealed} />
    </div>
  );
}
const toggle = (name: 'Cover' | 'Lyrics') => page.getByRole('radio', { name });
// The radio itself is visually hidden behind its label.
const choose = (name: 'Cover' | 'Lyrics') => page.getByText(name, { exact: true }).click();
const cover = () => page.getByTestId('music-cover-placeholder');
const heading = () => page.getByRole('heading', { name: 'Midnight Arcade' });

beforeEach(async () => {
  await page.viewport(1440, 900);
  player().close();
  useMusicPlayheadStore.setState({ currentTime: 0, duration: 0 });
  lyrics.lines = TIMED;
  lyrics.status = 'success';
  lyrics.queried = [];
  moreFrom.songs = [palm];
  seekedSongs.length = 0;
  seek.mockReset().mockImplementation(() => {
    seekedSongs.push(useMusicPlayerStore.getState().current?.id);
  });
});

describe('the song stage', () => {
  test("shows the song's title, creator and length, and opening it plays nothing", async () => {
    await render();
    await expect
      .element(page.getByRole('heading', { name: 'Midnight Arcade' }))
      .toBeInTheDocument();
    await expect
      .element(page.getByRole('link', { name: 'neonwave' }))
      .toHaveAttribute('href', '/user/neonwave/music');
    await expect.element(page.getByText('· 2:58')).toBeInTheDocument();
    expect(player().current).toBeNull();
  });

  test('plays through the global player, with the creator’s other songs as Up next', async () => {
    await render();
    await page.getByRole('button', { name: 'Play Midnight Arcade' }).click();

    expect(player().current?.id).toBe(1);
    expect(player().playing).toBe(true);
    // Up next shows "Next from neonwave"; "More from" is the card's title.
    expect(player().listName).toBe('neonwave');
    expect(player().list.map((t) => t.id)).toEqual([2]);
  });

  test('reflects the player, and toggles it rather than restarting when the song is current', async () => {
    await render();
    await page.getByRole('button', { name: 'Play Midnight Arcade' }).click();
    const playbackId = player().playback?.playbackId;
    await expect.element(page.getByText(/^Playing /)).toBeInTheDocument();

    await page.getByRole('button', { name: 'Pause Midnight Arcade' }).click();
    expect(player().playing).toBe(false);
    await expect.element(page.getByText('Paused')).toBeInTheDocument();

    await page.getByRole('button', { name: 'Play Midnight Arcade' }).click();
    expect(player().playing).toBe(true);
    expect(player().playback?.playbackId).toBe(playbackId);
  });

  test('shows the placeholder cover and no play button or lyrics until the guard reveals it', async () => {
    await render(false);
    await expect
      .element(page.getByRole('heading', { name: 'Midnight Arcade' }))
      .toBeInTheDocument();
    await expect.element(page.getByTestId('music-cover-placeholder')).toBeInTheDocument();
    await expect
      .element(page.getByRole('button', { name: 'Play Midnight Arcade' }))
      .not.toBeInTheDocument();
    await expect.element(lyricsBox()).not.toBeInTheDocument();
    expect(lyrics.queried.every((q) => q.enabled === false)).toBe(true);
  });
});

describe('synced lyrics', () => {
  test('highlight the line the playhead has reached while this song plays', async () => {
    await render();
    await expect.element(line('Coins in the slot')).not.toHaveAttribute('aria-current');

    await page.getByRole('button', { name: 'Play Midnight Arcade' }).click();
    useMusicPlayheadStore.setState({ currentTime: 5.5 });
    await expect.element(line('Every high score')).toHaveAttribute('aria-current', 'true');
    await expect.element(line('Coins in the slot')).not.toHaveAttribute('aria-current');

    useMusicPlayheadStore.setState({ currentTime: 9 });
    await expect.element(line('Joystick heartbeat')).toHaveAttribute('aria-current', 'true');
    await expect.element(line('Every high score')).not.toHaveAttribute('aria-current');
  });

  test('do not follow the playhead of another song', async () => {
    player().playTrack({
      id: 99,
      url: 'other',
      title: 'Other',
      durationSec: 100,
      creator: { id: 1, username: 'x' },
    });
    useMusicPlayheadStore.setState({ currentTime: 6 });
    await render();
    await expect.element(line('Every high score')).toBeInTheDocument();
    expect(document.querySelector('[aria-current]')).toBeNull();
  });

  test('a click on a line seeks the current song there and keeps it playing', async () => {
    await render();
    await page.getByRole('button', { name: 'Play Midnight Arcade' }).click();
    player().pause();

    await line('Joystick heartbeat').click();
    expect(seek).toHaveBeenCalledWith(9);
    expect(seekedSongs).toEqual([1]);
    expect(player().playing).toBe(true);
    expect(player().current?.id).toBe(1);
  });

  test('a click on a line while another song plays starts this one at the line, never seeking the other', async () => {
    player().playTrack({
      id: 99,
      url: 'other',
      title: 'Other',
      durationSec: 100,
      creator: { id: 1, username: 'x' },
    });
    await render();

    await line('Every high score').click();
    expect(player().current?.id).toBe(1);
    expect(player().playing).toBe(true);
    expect(player().playback?.startAtSec).toBe(5);
    expect(player().list.map((t) => t.id)).toEqual([2]);
    expect(seekedSongs.filter((id) => id !== 1)).toEqual([]);
  });

  test('a line without a time renders as text: no button, no seek', async () => {
    await render();
    await expect.element(lyricsBox().getByText('hums in blue')).toBeInTheDocument();
    await expect.element(line('hums in blue')).not.toBeInTheDocument();
    // The section label is a label, not a line.
    await expect.element(lyricsBox().getByText('[Verse 1]')).toBeInTheDocument();
    await expect.element(line('[Verse 1]')).not.toBeInTheDocument();
  });

  // The stage beside the 450px sidebar, at the 1024, 1280 and 1440px windows the lyrics were
  // reported clipped at, and with the sidebar folded at 1024.
  const LONG_LINES: LyricLine[] = [
    // Long ordinary words, as in the reported song; a single word wider than the column is the
    // next test's.
    {
      t: 1000,
      text: "Let's talk about sex, beads and glory holes underneath the overpass tonight",
    },
    { t: 5000, text: 'Everybody remembers the electricity of the unforgettable afternoon' },
    { t: 9000, text: 'Every high score' },
  ];

  /** Words of a lyric line laid out across more than one line box: broken mid-word. */
  function splitWords(element: Element) {
    const split: string[] = [];
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.textContent ?? '';
      for (const match of text.matchAll(/\S+/g)) {
        const range = document.createRange();
        range.setStart(node, match.index);
        range.setEnd(node, match.index + match[0].length);
        const tops = new Set([...range.getClientRects()].map((r) => Math.round(r.top)));
        if (tops.size > 1) split.push(match[0]);
      }
    }
    return split;
  }

  /**
   * The stage as the detail view lays it out: inside the detail's container (the whole window),
   * the 450px sidebar beside it when open.
   */
  function renderInDetail(windowWidth: number, sidebar: boolean) {
    return renderWithProviders(
      <div className="flex @container" style={{ width: windowWidth, height: 800 }}>
        <div style={{ width: sidebar ? windowWidth - 450 : windowWidth, height: 800 }}>
          <SongDetailStage image={midnight} revealed />
        </div>
      </div>
    );
  }

  test.each([
    ['1024px, sidebar open', 1024, true],
    ['1280px, sidebar open', 1280, true],
    ['1440px, sidebar open', 1440, true],
    ['1024px, sidebar folded', 1024, false],
  ] as const)('at %s no lyric line is clipped or broken mid-word', async (_, width, sidebar) => {
    lyrics.lines = LONG_LINES;
    await page.viewport(1440, 900);
    await renderInDetail(width, sidebar);
    // Stacked under the cover when the stage is narrow: the lyrics are one tap away.
    if (toggle('Lyrics').query()) await choose('Lyrics');
    await expect.element(line('Every high score')).toBeVisible();
    const column = lyricsBox().element().closest('[data-lyrics-scroll]')!;
    const { left, right, width: columnWidth } = column.getBoundingClientRect();
    const stage = page.getByTestId('song-detail-stage').element().getBoundingClientRect();
    // Beside the cover only with room for the lines; otherwise in the cover's place.
    if (left > stage.left + 360) expect(columnWidth).toBeGreaterThanOrEqual(240);
    expect(column.scrollWidth).toBeLessThanOrEqual(column.clientWidth);
    for (const text of lyricsBox().element().querySelectorAll('button span:last-child')) {
      const box = text.getBoundingClientRect();
      expect(Math.round(box.left)).toBeGreaterThanOrEqual(Math.floor(left));
      expect(Math.round(box.right)).toBeLessThanOrEqual(Math.round(right));
      expect(splitWords(text), text.textContent ?? '').toEqual([]);
    }
  });

  test('a single word wider than the column breaks rather than running past its edge', async () => {
    lyrics.lines = [
      { t: 1000, text: 'Supercalifragilisticexpialidociouslyunbreakableanthemoftheneonarcade' },
      { t: 9000, text: 'Every high score' },
    ];
    await page.viewport(1440, 900);
    await renderInDetail(1280, true);
    await expect.element(line('Every high score')).toBeVisible();
    const column = lyricsBox().element().closest('[data-lyrics-scroll]')!;
    expect(column.scrollWidth).toBeLessThanOrEqual(column.clientWidth);
  });
});

describe('lyrics without times', () => {
  test('show as plain text: nothing to click and no highlight', async () => {
    lyrics.lines = [
      { t: null, text: 'Umbrellas bloom across the crossing' },
      { t: null, text: 'Neon melts in every puddle' },
    ];
    await render();
    await page.getByRole('button', { name: 'Play Midnight Arcade' }).click();
    useMusicPlayheadStore.setState({ currentTime: 30 });

    await expect.element(lyricsBox().getByText('Neon melts in every puddle')).toBeInTheDocument();
    expect(lyricsBox().element().querySelectorAll('button')).toHaveLength(0);
    expect(document.querySelector('[aria-current]')).toBeNull();
  });
});

test('a song with no lyrics shows the instrumental stage', async () => {
  lyrics.lines = null;
  await render();
  await expect.element(page.getByText('No lyrics on this one.')).toBeInTheDocument();
  await expect.element(lyricsBox()).not.toBeInTheDocument();
});

test('lyrics that are only bracketed directions show the instrumental stage', async () => {
  lyrics.lines = [
    { t: null, text: '[Instrumental Intro]' },
    { t: null, text: '[Acoustic guitar, bass, and percussion enter]' },
  ];
  await render();
  await expect.element(page.getByText('No lyrics on this one.')).toBeInTheDocument();
  await expect.element(lyricsBox()).not.toBeInTheDocument();
});

test('lyrics still loading show placeholder lines, not the instrumental card', async () => {
  lyrics.status = 'loading';
  await render();
  await expect.element(page.getByRole('status', { name: 'Loading lyrics' })).toBeInTheDocument();
  await expect.element(page.getByText('No lyrics on this one.')).not.toBeInTheDocument();
});

test('lyrics that failed to load say so, and do not claim the song is instrumental', async () => {
  lyrics.status = 'error';
  await render();
  await expect.element(page.getByText("Lyrics couldn't load.")).toBeInTheDocument();
  await expect.element(page.getByText('No lyrics on this one.')).not.toBeInTheDocument();
  await expect.element(lyricsBox()).not.toBeInTheDocument();
});

describe('the song stage below md', () => {
  test('shows the cover, and a toggle swaps the lyrics into its spot', async () => {
    await render(true, 390);
    await expect.element(cover()).toBeVisible();
    const art = cover().element().parentElement!.getBoundingClientRect();
    await expect.element(lyricsBox()).not.toBeVisible();
    await expect.element(toggle('Cover')).toBeChecked();

    await choose('Lyrics');
    await expect.element(lyricsBox()).toBeVisible();
    await expect.element(cover()).not.toBeVisible();
    // At the cover's size.
    const box = lyricsBox().element().closest('[data-lyrics-scroll]')!.getBoundingClientRect();
    expect([box.width, box.height]).toEqual([art.width, art.height]);
    // In the cover's spot: above the title, not below it.
    expect(lyricsBox().element().getBoundingClientRect().top).toBeLessThan(
      heading().element().getBoundingClientRect().top
    );

    await choose('Cover');
    await expect.element(cover()).toBeVisible();
    await expect.element(lyricsBox()).not.toBeVisible();
  });

  test('shows the cover square, like album art', async () => {
    await render(true, 390);
    await expect.element(cover()).toBeVisible();
    const art = cover().element().parentElement!.getBoundingClientRect();
    expect(art.width).toBeGreaterThan(0);
    expect(art.height).toBe(art.width);
  });

  test('in the lyrics view a play button is still there, and plays the song', async () => {
    await render(true, 390);
    await choose('Lyrics');
    const play = page.getByRole('button', { name: 'Play Midnight Arcade' });
    await expect.element(play).toBeVisible();
    await play.click();
    expect(player().current?.id).toBe(1);
    expect(player().playing).toBe(true);
    await expect.element(page.getByRole('button', { name: 'Pause Midnight Arcade' })).toBeVisible();
  });

  test('the toggle is translucent chrome over the stage in light mode, not a white pill', async () => {
    document.documentElement.setAttribute('data-mantine-color-scheme', 'light');
    try {
      await render(true, 390);
      const root = toggle('Cover').element().closest('.mantine-SegmentedControl-root')!;
      const [r, g, b, a = 1] = getComputedStyle(root)
        .backgroundColor.match(/[\d.]+/g)!
        .map(Number);
      // Not an opaque light surface.
      expect(a < 0.5 || r + g + b < 300).toBe(true);
      const label = page.getByText('Lyrics', { exact: true }).element();
      const [lr, lg, lb] = getComputedStyle(label)
        .color.match(/[\d.]+/g)!
        .map(Number);
      expect(lr + lg + lb).toBeGreaterThan(600);
    } finally {
      document.documentElement.removeAttribute('data-mantine-color-scheme');
    }
  });

  test('a song without lyrics shows no toggle', async () => {
    lyrics.lines = null;
    await render(true, 390);
    await expect.element(page.getByText('No lyrics on this one.')).toBeVisible();
    await expect.element(toggle('Lyrics')).not.toBeInTheDocument();
  });

  // The stage is the cover's tinted surface in both schemes, so the lines' tones do not change with it.
  test('the current line stands apart from the others', async () => {
    await render(true, 390);
    await page.getByRole('button', { name: 'Play Midnight Arcade' }).click();
    await choose('Lyrics');
    useMusicPlayheadStore.setState({ currentTime: 5.5 });
    const line = (name: string) => page.getByRole('button', { name, exact: true });
    await expect.element(line('Every high score')).toHaveAttribute('aria-current', 'true');

    // The end colours at once, without the fade.
    const noFade = document.head.appendChild(document.createElement('style'));
    noFade.textContent = '* { transition: none !important; }';
    try {
      const colour = (name: string) =>
        getComputedStyle(line(name).element().querySelector('span:last-child')!).color;
      // Opaque, and the others at most 70%: not a shade apart, as 100% against 80% was.
      const alpha = (name: string) => Number(colour(name).match(/rgba\(.*, ([\d.]+)\)/)?.[1] ?? 1);
      expect(alpha('Every high score')).toBe(1);
      expect(alpha('Coins in the slot')).toBeLessThanOrEqual(0.7);
      expect(alpha('Joystick heartbeat')).toBeLessThanOrEqual(0.7);
      const marker = line('Every high score').element().querySelector('span[aria-hidden]')!;
      expect(marker.getBoundingClientRect().width).toBeGreaterThan(0);
    } finally {
      noFade.remove();
    }
  });
});

test('from md up the cover is square too', async () => {
  await render();
  await expect.element(cover()).toBeVisible();
  const art = cover().element().parentElement!.getBoundingClientRect();
  expect(art.height).toBe(art.width);
});

test('from md up the cover and lyrics show side by side, with no toggle', async () => {
  await render();
  await expect.element(cover()).toBeVisible();
  await expect.element(lyricsBox()).toBeVisible();
  // Hidden from the accessibility tree along with the screen.
  expect(toggle('Lyrics').query()).toBeNull();
});

describe('the More from card', () => {
  test('keeps every song a third of the row, a short row centred rather than stretched', async () => {
    moreFrom.songs = [2, 3, 4, 5, 6].map((id) => song(id, `Song ${id}`));
    await renderWithProviders(
      <div style={{ width: 340 }}>
        <SongMoreFromCard song={midnight} />
      </div>
    );
    await expect.element(page.getByText('Song 6')).toBeVisible();
    const items = [...document.querySelectorAll('li')].map((li) => li.getBoundingClientRect());
    // Five split 3 + 2.
    expect(new Set(items.map((b) => Math.round(b.width))).size).toBe(1);
    const list = document
      .querySelector('li')!
      .closest('ul')!
      .parentElement!.getBoundingClientRect();
    const [, , , fourth, fifth] = items;
    expect(Math.round(fourth.left - list.left)).toBe(Math.round(list.right - fifth.right));
  });

  test("leaves room above a song's art", async () => {
    moreFrom.songs = [palm];
    await renderWithProviders(
      <div style={{ width: 340 }}>
        <SongMoreFromCard song={midnight} />
      </div>
    );
    await expect.element(page.getByText('Palm Static')).toBeVisible();
    const link = document.querySelector('li a')!;
    const art = link.firstElementChild!.getBoundingClientRect();
    expect(art.top - link.getBoundingClientRect().top).toBeGreaterThanOrEqual(8);
  });
});

describe('a short stage', () => {
  // A 1080p window at 125% scale with the player bar open leaves the stage about 430px tall.
  test.each([
    ['1086 x 429 (1536px window, sidebar open)', 1086, 429],
    ['1280 x 389', 1280, 389],
    ['830 x 389', 830, 389],
  ] as const)(
    'at %s keeps the whole cover and title inside the stage',
    async (_, width, height) => {
      await renderWithProviders(
        <div className="@container" style={{ width, height }}>
          <SongDetailStage image={midnight} revealed />
        </div>
      );
      await expect.element(heading()).toBeVisible();
      const stage = page.getByTestId('song-detail-stage').element().getBoundingClientRect();
      const art = cover().element().getBoundingClientRect();
      const title = heading().element().getBoundingClientRect();
      expect(Math.round(art.top)).toBeGreaterThanOrEqual(Math.floor(stage.top));
      expect(Math.round(title.bottom)).toBeLessThanOrEqual(Math.round(stage.bottom));
    }
  );
});
