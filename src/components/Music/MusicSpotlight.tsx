import { IconSparkles, IconUserCircle } from '@tabler/icons-react';
import { useMemo } from 'react';
import { RoutedDialogLink } from '~/components/Dialog/RoutedDialogLink';
import { SpotlightLayout } from '~/components/Landing/SpotlightLayout';
import {
  FeedSongPlayButton,
  SongListProviders,
  useFeedSongCover,
} from '~/components/Music/FeedSongList';
import { useSongsInOrder } from '~/components/Music/MusicLandingSections';
import { SongArt, songCreatorHref } from '~/components/MusicPlayer/MusicPlayerParts';
import { NextLink } from '~/components/NextLink/NextLink';
import { useIsMobile } from '~/hooks/useIsMobile';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import type { ImagesInfiniteModel } from '~/server/services/image.service';
import { trpc } from '~/utils/trpc';

const FEATURED = 'Featured';

type SongSpotlightTile = {
  id: number;
  title: string;
  hook: string | null;
  song: ImagesInfiniteModel;
};

/**
 * The /music Featured hero: the moderators' picks, one at a time over a thumbnail strip. The songs are read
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
    <SongListProviders name={FEATURED} songs={songs}>
      <SpotlightLayout
        items={tiles}
        strip
        hero={(tile) => <SongTile tile={tile} />}
        thumb={(tile) => <TileCover songId={tile.id} width={96} iconSize={16} />}
        preload={(tile) => <TileCover songId={tile.id} width={700} iconSize={64} />}
      />
    </SongListProviders>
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
  const cover = useFeedSongCover(songId);
  return (
    <SongArt url={cover?.url} width={width} iconSize={iconSize} className="size-full" gradient />
  );
}

/** The hero tile (designs/civitai-audio.pen `e3AQc0`, phone `xdo7O`): wide from `md`, square below. */
function SongTile({ tile }: { tile: SongSpotlightTile }) {
  const { song, title, hook } = tile;
  const isMobile = useIsMobile({ type: 'media', breakpoint: 'md' });
  return (
    <div className="group relative aspect-square overflow-hidden rounded-2xl md:aspect-[1360/560] md:rounded-[20px]">
      <RoutedDialogLink
        name="imageDetail"
        state={{ imageId: song.id }}
        className="absolute inset-0"
        aria-label={`Open ${title}`}
      >
        <TileCover songId={song.id} width={isMobile ? 700 : 1400} iconSize={64} />
      </RoutedDialogLink>
      <span className="pointer-events-none absolute left-3.5 top-3.5 flex items-center gap-1 rounded-full bg-black/65 px-3 py-1.5 text-xs font-medium text-white md:left-5 md:top-5">
        <IconSparkles size={14} />
        {FEATURED}
      </span>
      <div className="pointer-events-none absolute inset-x-0 bottom-0 flex flex-col gap-2 bg-gradient-to-b from-transparent to-black/90 px-4 pb-4 pt-14 md:px-8 md:pb-8 md:pt-24">
        <h3 className="line-clamp-2 text-[26px] font-extrabold leading-[1.1] text-white md:text-4xl">
          {title}
        </h3>
        {hook && (
          <span className="line-clamp-1 text-sm leading-[1.4] text-white/85 md:line-clamp-2 md:max-w-[640px] md:text-base md:leading-[1.45]">
            {hook}
          </span>
        )}
        {song.user.username && (
          <NextLink
            href={songCreatorHref(song.user.username)}
            className="pointer-events-auto flex w-fit items-center gap-1.5 truncate text-[13px] font-semibold text-white/85 hover:underline md:text-sm"
          >
            <IconUserCircle size={14} />
            {song.user.username}
          </NextLink>
        )}
      </div>
      <FeedSongPlayButton
        song={song}
        title={title}
        size={isMobile ? 56 : 72}
        iconSize={isMobile ? 22 : 28}
        variant="disc"
        className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 hover:scale-105"
      />
    </div>
  );
}
