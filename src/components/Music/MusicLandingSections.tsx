import { Title } from '@mantine/core';
import clsx from 'clsx';
import type { CSSProperties, ReactNode } from 'react';
import { useMemo, useState } from 'react';
import { RoutedDialogLink } from '~/components/Dialog/RoutedDialogLink';
import { useBrowsingLevelDebounced } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { FeedSongPlayButton, SongListProviders } from '~/components/Music/FeedSongList';
import { SongCard } from '~/components/Music/SongCard';
import { SongCoverGuard } from '~/components/Music/SongCoverGuard';
import { SongLevelBadge } from '~/components/Music/SongLevelBadge';
import { useSongList } from '~/components/Music/useSongList';
import { useMasonryContext } from '~/components/MasonryColumns/MasonryProvider';
import { ShelfRow } from '~/components/Model/Landing/LandingShelf';
import { songCardHeightForWidth, UNTITLED_SONG } from '~/components/Music/song-card.constants';
import { songBylineFit, songTextBright } from '~/components/Music/song-styles';
import { SongCardArt } from '~/components/Cards/SongCardArt';
import { songCreatorHref } from '~/components/MusicPlayer/MusicPlayerParts';
import { songTrack } from '~/components/MusicPlayer/PostSong';
import { NextLink } from '~/components/NextLink/NextLink';
import { UserAvatar } from '~/components/UserAvatar/UserAvatar';
import { ImageSort } from '~/server/common/enums';
import type { ImagesInfiniteModel } from '~/server/services/image.service';
import { MetricTimeframe } from '~/shared/utils/prisma/enums';
import { useMusicPlayerStore } from '~/store/music-player.store';
import { trpc } from '~/utils/trpc';

// Pencil `CnGl0`: one large tile and six.
const RISING_TILES = 7;
// Enough ranked ids to fill the tiles after the feed drops the ones the viewer may not see.
const RISING_READ = 25;

/** `ids` read through the image feed, which drops songs the viewer may not see; the rest keep the order of `ids`, at most `max`. */
export function useSongsInOrder({ ids, max }: { ids: number[]; max: number }) {
  const browsingLevel = useBrowsingLevelDebounced();
  const {
    songs: images,
    isLoading,
    isError,
  } = useSongList(
    {
      ids,
      period: MetricTimeframe.AllTime,
      sort: ImageSort.Newest,
      limit: ids.length,
      withMeta: false,
      browsingLevel,
    },
    { enabled: ids.length > 0 }
  );
  const songs = useMemo(() => {
    const byId = new Map(images.map((image) => [image.id, image]));
    return ids.flatMap((id) => byId.get(id) ?? []).slice(0, max) as ImagesInfiniteModel[];
  }, [ids, images, max]);
  return { songs, isLoading, isError };
}

/** A landing section: its heading, and its songs as the list they play from. */
function SongSection({
  title,
  songs,
  children,
}: {
  title: string;
  songs: ImagesInfiniteModel[];
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2.5 sm:gap-[18px]">
      <Title order={2} className={clsx('text-xl font-bold sm:text-3xl', songTextBright)}>
        {title}
      </Title>
      <SongListProviders name={title} songs={songs}>
        {children}
      </SongListProviders>
    </section>
  );
}

/** The viewer's last songs started in this browser, newest first. */
export function RecentlyPlayedSection() {
  const live = useMusicPlayerStore((s) => s.recentlyPlayed);
  // The order as the section first had it: a song played from here moves to the front of the
  // live list, which would reorder the row under the pointer. New plays show on the next visit.
  const [ids, setIds] = useState(live);
  if (!ids.length && live.length) setIds(live);
  const { songs } = useSongsInOrder({ ids, max: ids.length });
  if (!songs.length) return null;
  return (
    <SongSection title="Recently played" songs={songs}>
      {/* Pencil `sOs9H` */}
      <SongCardRow songs={songs} />
    </SongSection>
  );
}

/**
 * Song cards in one scrolling row, as a /models shelf, each as wide as a feed column so it lines up
 * with the feed.
 */
function SongCardRow({ songs, className }: { songs: ImagesInfiniteModel[]; className?: string }) {
  const { columnWidth } = useMasonryContext();
  return (
    <div className={className}>
      <ShelfRow>
        {songs.map((song) => (
          <div key={song.id} className="shrink-0" style={{ width: columnWidth }} role="listitem">
            <SongCard data={song} height={songCardHeightForWidth(columnWidth)} />
          </div>
        ))}
      </ShelfRow>
    </div>
  );
}

// Pencil `CnGl0` (1440): the large tile spans both rows. With fewer than six small tiles the
// columns and spans change so no cell is left empty.
const RISING_DESKTOP_COLUMNS: Record<number, string> = {
  0: '1fr',
  1: '440fr 900fr',
  2: '440fr 900fr',
  3: '440fr 450fr 450fr',
  4: '440fr 450fr 450fr',
  5: '440fr 210fr 150fr 210fr 270fr',
  6: '440fr 210fr 150fr 210fr 270fr',
};
/**
 * The desktop row height for `small` small tiles: the design's 210px, and past the design width
 * (large column − 20px gap) / 2, so two rows and the gap between them span the large column's
 * width. The large tile stays square, and a wide screen scales the mosaic up instead of stretching
 * each cover across a 210px-tall row.
 */
export function risingDesktopRow(small: number): string {
  const fractions = RISING_DESKTOP_COLUMNS[small].split(' ').map((column) => parseFloat(column));
  if (fractions.length < 2) return '210px';
  const share = fractions[0] / fractions.reduce((sum, fraction) => sum + fraction, 0);
  const gaps = (fractions.length - 1) * 20;
  return `max(210px, calc((100cqw - ${gaps}px) * ${share / 2} - 10px))`;
}
// By small-tile count, the wide (two-column) small tiles at desktop width.
const RISING_DESKTOP_WIDE: Record<number, number[]> = { 3: [2], 5: [0, 3, 4], 6: [0, 4] };
/** Each tile's grid placement for `count` songs, filling every cell. */
export function risingTilePlacement(count: number): string[] {
  const small = count - 1;
  return Array.from({ length: count }, (_, index) => {
    if (index === 0) return small === 0 ? 'row-span-2 w-[440px]' : 'row-span-2';
    const i = index - 1;
    return clsx(
      small === 1 && 'row-span-2',
      RISING_DESKTOP_WIDE[small]?.includes(i) && 'col-span-2'
    );
  });
}

/** The songs with the most plays this week. */
export function RisingSection() {
  const { data: rising = [] } = trpc.image.getRisingSongs.useQuery();
  const ids = useMemo(() => rising.slice(0, RISING_READ), [rising]);
  const { songs } = useSongsInOrder({ ids, max: RISING_TILES });
  const placement = risingTilePlacement(songs.length);
  if (!songs.length) return null;
  const lone = songs.length === 1;
  return (
    <SongSection title="Rising this week" songs={songs}>
      {/* A phone has no room for a mosaic that names its songs: it scrolls their cards instead. */}
      <SongCardRow songs={songs} className="md:hidden" />
      {/* `cqw` in the row height reads this wrapper's width. */}
      <div className="[container-type:inline-size] max-md:hidden">
        <div
          className={clsx(
            'grid gap-5 [grid-template-columns:var(--rising-columns)] [grid-template-rows:repeat(2,var(--rising-row))]',
            lone && 'w-fit'
          )}
          style={
            {
              '--rising-columns': RISING_DESKTOP_COLUMNS[songs.length - 1],
              '--rising-row': risingDesktopRow(songs.length - 1),
            } as CSSProperties
          }
        >
          {songs.map((song, index) => (
            <RisingTile
              key={song.id}
              song={song}
              large={index === 0}
              className={placement[index]}
            />
          ))}
        </div>
      </div>
    </SongSection>
  );
}

function RisingTile({
  song,
  large,
  className,
}: {
  song: ImagesInfiniteModel;
  large: boolean;
  className?: string;
}) {
  const track = songTrack(song);
  const title = track.title || UNTITLED_SONG;
  const playing = useMusicPlayerStore((s) => s.current?.id === song.id && s.playing);
  return (
    <div
      className={clsx(
        'group relative min-w-0 overflow-hidden @container',
        large ? 'rounded-[20px]' : 'rounded-2xl',
        className
      )}
    >
      <SongCoverGuard songId={song.id}>
        {({ shown, blurredArt, toggle }) => (
          <>
            <RoutedDialogLink
              underline="never"
              name="imageDetail"
              state={{ imageId: song.id }}
              className="absolute inset-0"
              aria-label={`Open ${title}`}
            >
              <SongCardArt
                songId={song.id}
                showCover={shown}
                width={large ? 440 : 380}
                iconSize={large ? 64 : 32}
                className="size-full"
                gradient
              />
              {blurredArt}
            </RoutedDialogLink>
            <div
              className={clsx(
                'pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-b from-transparent to-black/75',
                large ? 'h-1/2' : 'h-3/4'
              )}
            />
            {/* The play button over the title, as on a Song Card's cover. */}
            <div
              className={clsx(
                'pointer-events-none absolute inset-x-2 bottom-2 flex min-w-0 flex-col items-start',
                large ? 'bottom-4 gap-3' : 'gap-2'
              )}
            >
              <FeedSongPlayButton
                song={song}
                title={title}
                size={large ? 56 : 40}
                iconSize={large ? 22 : 18}
                variant="disc"
                className={clsx(
                  'pointer-events-auto focus-visible:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100',
                  playing ? 'opacity-100' : 'opacity-0',
                  // Under 180px the play button doesn't fit beside the blurred cover's Show button.
                  !shown && '@max-[180px]:hidden'
                )}
              />
              <div className={clsx('flex w-full min-w-0 flex-col', large ? 'gap-2' : 'gap-1')}>
                <span
                  className={clsx(
                    'truncate font-bold text-white',
                    large ? 'text-4xl leading-[43px]' : 'text-[17px] leading-5'
                  )}
                >
                  {title}
                </span>
                {song.user.username && (
                  <NextLink
                    href={songCreatorHref(song.user.username)}
                    className={clsx(songBylineFit, 'pointer-events-auto w-fit text-white')}
                  >
                    <UserAvatar
                      user={song.user}
                      size={large ? 'sm' : 'xs'}
                      avatarSize={large ? 28 : 20}
                      withUsername
                      badgeSize={large ? 18 : 14}
                    />
                  </NextLink>
                )}
              </div>
            </div>
            <div className="absolute left-2 top-2 flex items-center gap-1">
              <SongLevelBadge song={song} />
              {toggle}
            </div>
          </>
        )}
      </SongCoverGuard>
    </div>
  );
}
