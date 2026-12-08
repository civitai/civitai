import clsx from 'clsx';
import type { ReactNode } from 'react';
import { useMemo } from 'react';
import { MasonryProvider, useMasonryContext } from '~/components/MasonryColumns/MasonryProvider';
import { constants } from '~/server/common/constants';
import { RoutedDialogLink } from '~/components/Dialog/RoutedDialogLink';
import { SpotlightLayout } from '~/components/Landing/SpotlightLayout';
import {
  FeedSongPlayButton,
  SongListProviders,
  useFeedSongCoverState,
} from '~/components/Music/FeedSongList';
import { useSongsInOrder } from '~/components/Music/MusicLandingSections';
import { SongArt, songCreatorHref } from '~/components/MusicPlayer/MusicPlayerParts';
import { NextLink } from '~/components/NextLink/NextLink';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import type { ImagesInfiniteModel } from '~/server/services/image.service';
import { useMusicPlayerStore } from '~/store/music-player.store';
import { trpc } from '~/utils/trpc';

const FEATURED = 'Featured';

type SongSpotlightTile = {
  id: number;
  title: string;
  hook: string | null;
  song: ImagesInfiniteModel;
};

/**
 * The /music Featured hero: the moderators' picks, laid out as the /models hero. The songs are read
 * through the image feed, so the viewer's own visibility and hidden preferences drop a pick.
 */
export function MusicSpotlight() {
  const features = useFeatureFlags();
  const enabled = !!features.music;
  const { data: rows = [] } = trpc.image.getSpotlightSongs.useQuery(undefined, { enabled });
  // A song picked twice shows once, with its first row's title.
  const rowBySong = useMemo(() => {
    const bySong = new Map<number, (typeof rows)[number]>();
    for (const row of rows) if (!bySong.has(row.songId)) bySong.set(row.songId, row);
    return bySong;
  }, [rows]);
  const ids = useMemo(() => [...rowBySong.keys()], [rowBySong]);
  const { songs } = useSongsInOrder({ ids, max: ids.length, enabled });
  const tiles = useMemo(
    () =>
      songs.flatMap((song): SongSpotlightTile[] => {
        const row = rowBySong.get(song.id);
        return row ? [{ id: song.id, title: row.title, hook: row.hook, song }] : [];
      }),
    [songs, rowBySong]
  );

  if (!tiles.length) return null;
  return (
    // Sized as the /models page sizes its hero (320px card columns), not by the narrower song
    // columns around it, so the tiles are the same size on both pages.
    <MasonryProvider columnWidth={constants.cardSizes.model} maxSingleColumnWidth={450}>
      <ModelsColumnsWidth>
        <SongListProviders name={FEATURED} songs={songs}>
          <SpotlightLayout
            items={tiles}
            hero={(tile) => <SongTile tile={tile} large />}
            tile={(tile) => <SongTile tile={tile} />}
            thumb={(tile) => <TileCover songId={tile.id} width={96} iconSize={16} />}
            preload={(tile) => <TileCover songId={tile.id} width={700} iconSize={64} />}
          />
        </SongListProviders>
      </ModelsColumnsWidth>
    </MasonryProvider>
  );
}

function TileCover({
  songId,
  width,
  iconSize,
}: {
  songId: number;
  width: number;
  iconSize: number;
}) {
  const { cover } = useFeedSongCoverState(songId);
  return (
    <SongArt url={cover?.url} width={width} iconSize={iconSize} className="size-full" gradient />
  );
}

function SongTile({ tile, large = false }: { tile: SongSpotlightTile; large?: boolean }) {
  const { song, title, hook } = tile;
  const playing = useMusicPlayerStore((s) => s.current?.id === song.id && s.playing);
  const Title = large ? 'h3' : 'span';
  return (
    <div className="group relative aspect-square overflow-hidden rounded-2xl">
      <RoutedDialogLink
        name="imageDetail"
        state={{ imageId: song.id }}
        className="absolute inset-0"
        aria-label={`Open ${title}`}
      >
        <TileCover songId={song.id} width={large ? 700 : 450} iconSize={large ? 64 : 32} />
      </RoutedDialogLink>
      <div
        className={clsx(
          'pointer-events-none absolute inset-x-0 bottom-0 flex flex-col bg-gradient-to-b from-transparent',
          large
            ? 'gap-2.5 to-black/90 px-6 pb-6 pt-24 max-md:gap-2 max-md:px-4 max-md:pb-4 max-md:pt-14'
            : 'gap-1 to-black/85 px-3.5 pb-3.5 pt-10'
        )}
      >
        <Title
          className={clsx(
            'line-clamp-2 font-bold text-white',
            large
              ? 'text-4xl font-extrabold leading-[1.1] max-md:text-[26px]'
              : 'text-[17px] leading-[1.2]'
          )}
        >
          {title}
        </Title>
        {hook && (
          <span
            className={clsx(
              large
                ? 'line-clamp-3 text-base leading-[1.45] text-white/85 max-md:line-clamp-1 max-md:text-sm max-md:leading-[1.4]'
                : 'line-clamp-2 text-[13px] leading-[1.35] text-white/75'
            )}
          >
            {hook}
          </span>
        )}
        {large && song.user.username && (
          <NextLink
            href={songCreatorHref(song.user.username)}
            className="pointer-events-auto w-fit truncate text-sm text-white/85 hover:underline"
          >
            {song.user.username}
          </NextLink>
        )}
      </div>
      <FeedSongPlayButton
        song={song}
        title={title}
        size={large ? 64 : 56}
        iconSize={large ? 26 : 22}
        variant="disc"
        className={clsx(
          'absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 hover:scale-105 focus-visible:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100',
          playing || large ? 'opacity-100' : 'opacity-0'
        )}
      />
    </div>
  );
}

/** As wide as the /models columns that fit here, left-aligned with the sections below. */
function ModelsColumnsWidth({ children }: { children: ReactNode }) {
  const { columnCount, combinedWidth } = useMasonryContext();
  return (
    <div style={{ width: columnCount > 1 && combinedWidth ? combinedWidth : undefined }}>
      {children}
    </div>
  );
}
