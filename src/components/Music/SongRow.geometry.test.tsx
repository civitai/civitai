import type { ReactNode } from 'react';
import { describe, expect, test, vi } from 'vitest';
import { PHONE_VIEWPORT, renderAtViewport } from '../../../test/geometry-setup';
import { ScriptedTrpcNetwork } from '../../../test/scriptedTrpcNetwork';
import type * as RoutedDialogLinkModule from '~/components/Dialog/RoutedDialogLink';

vi.mock('~/components/MusicPlayer/useMusicPlayerCover', () => ({
  useMusicPlayerCovers: () => new Map(),
  useSongListCovers: () => ({ covers: new Map(), pending: new Set() }),
  useLooseSongCover: () => ({ cover: undefined, loading: false }),
}));
vi.mock('~/components/Music/useSongPlays', () => ({
  useSongListPlays: () => ({ 1: 12400 }),
}));
// The menu's items need the image's own reads; the row's real trigger stands in for the whole menu.
// The real menu needs the session and its own queries; this measures the row around a trigger of the same size.
vi.mock('~/components/Music/SongContextMenu', async () => {
  const { ActionIconDotsVertical } = await import(
    '~/components/Cards/components/ActionIconDotsVertical'
  );
  return {
    SongContextMenu: ({
      image: _image,
      leadingMenuItems: _items,
      ...props
    }: Record<string, unknown>) => <ActionIconDotsVertical aria-label="Song options" {...props} />,
  };
});
vi.mock('~/components/Dialog/RoutedDialogLink', async (importOriginal) => ({
  ...(await importOriginal<typeof RoutedDialogLinkModule>()),
  RoutedDialogLink: ({ children, className }: { children: ReactNode; className?: string }) => (
    <a href="#song" className={className}>
      {children}
    </a>
  ),
}));

import { SongRow } from '~/components/Music/SongRow';
import { FeatureFlagsProvider } from '~/providers/FeatureFlagsProvider';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import type { ImagesInfiniteModel } from '~/server/services/image.service';

const song = (username: string) =>
  ({
    id: 1,
    url: 'song-1.mp3',
    type: 'audio',
    metadata: { title: "Crate Digger's Crisis Level", duration: 185 },
    user: { id: 101, username },
    stats: { likeCountAllTime: 3, commentCountAllTime: 1 },
  } as unknown as ImagesInfiniteModel);

const renderRow = (username: string, viewport: { width: number; height: number }) =>
  renderAtViewport(
    <ScriptedTrpcNetwork answer={() => undefined}>
      <FeatureFlagsProvider flags={{ music: true } as FeatureAccess}>
        <div style={{ padding: '0 16px' }}>
          <SongRow data={song(username)} index={0} />
        </div>
      </FeatureFlagsProvider>
    </ScriptedTrpcNetwork>,
    viewport
  );

const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
const byText = (tag: string, text: string) =>
  [...document.querySelectorAll(tag)]
    .find((el) => el.textContent === text)!
    .getBoundingClientRect();

describe('the Song Row at phone width (Pencil `HGCfv`)', () => {
  test('puts the stats under the title, beside the creator, and leaves the title its room', async () => {
    await renderRow('CivitaiRadio', PHONE_VIEWPORT);
    await vi.waitFor(() =>
      expect(document.querySelector('[aria-label="12400 plays"]')).toBeTruthy()
    );
    const title = byText('a', "Crate Digger's Crisis Level");
    const plays = box('[aria-label="12400 plays"]');
    expect(plays.top).toBeGreaterThanOrEqual(title.bottom);
    expect(title.width).toBeGreaterThanOrEqual(200);
    const creator = [...document.querySelectorAll('a')]
      .find((el) => el.textContent === 'CivitaiRadio')!
      .getBoundingClientRect();
    expect(plays.left - creator.right).toBeLessThan(24);
    const cell = [...document.querySelectorAll('a')].find(
      (el) => el.textContent === 'CivitaiRadio'
    )!.parentElement!;
    expect(cell.scrollWidth).toBeLessThanOrEqual(cell.clientWidth);
  });

  test('a 25-character username gives way to the stats, which never reach the duration', async () => {
    const longName = 'xX_SynthwaveNightRider_Xx';
    await renderRow(longName, PHONE_VIEWPORT);
    await vi.waitFor(() =>
      expect(document.querySelector('[aria-label="1 comments"]')).toBeTruthy()
    );
    // The cell clips the name; the link inside it runs on under the stats, hidden.
    const creator = [...document.querySelectorAll('a')]
      .find((a) => a.textContent === longName)!
      .parentElement!.getBoundingClientRect();
    const plays = box('[aria-label="12400 plays"]');
    const comments = box('[aria-label="1 comments"]');
    const duration = byText('span', '3:05');
    expect(creator.right).toBeLessThanOrEqual(plays.left);
    expect(comments.right).toBeLessThanOrEqual(duration.left);
    expect(document.documentElement.scrollWidth).toBe(PHONE_VIEWPORT.width);
  });
});

test('on desktop the stats stay beside the title (Pencil `VQ3N0`)', async () => {
  await renderRow('CivitaiRadio', { width: 1440, height: 900 });
  await vi.waitFor(() => expect(document.querySelector('[aria-label="12400 plays"]')).toBeTruthy());
  const title = byText('a', "Crate Digger's Crisis Level");
  const plays = box('[aria-label="12400 plays"]');
  expect(plays.top).toBeLessThan(title.bottom);
  expect(plays.left).toBeGreaterThan(title.right);
  const cover = box('img, svg').right;
  const rank = [...document.querySelectorAll('span')].find(
    (el) => el.textContent === '1' && !el.closest('[aria-label]')
  )!;
  expect(rank.getBoundingClientRect().right).toBeLessThanOrEqual(title.left);
  expect(title.left).toBeGreaterThanOrEqual(cover);
  expect(title.width).toBeGreaterThan(300);
});
