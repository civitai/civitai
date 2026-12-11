import { IconHeadphones, IconMessage, IconThumbUp } from '@tabler/icons-react';
import clsx from 'clsx';
import { memo } from 'react';
import { RoutedDialogLink } from '~/components/Dialog/RoutedDialogLink';
import { SongContextMenu } from '~/components/Music/SongContextMenu';
import {
  FeedSongMenuItems,
  FeedSongPlayButton,
  useFeedSongGenre,
  useFeedSongPlays,
} from '~/components/Music/FeedSongList';
import { SongStat } from '~/components/Music/SongCard';
import { UNTITLED_SONG } from '~/components/Music/song-card.constants';
import { songTextBright, songTextDimmed } from '~/components/Music/song-styles';
import { SongCardArt } from '~/components/Cards/SongCardArt';
import { Equalizer, songCreatorHref } from '~/components/MusicPlayer/MusicPlayerParts';
import { songTrack } from '~/components/MusicPlayer/PostSong';
import { NextLink } from '~/components/NextLink/NextLink';
import { totalReactionCount } from '~/components/Reaction/image-reaction-metrics';
import { useTrackImpression } from '~/components/TrackView/useTrackImpression';
import type { ImagesInfiniteModel } from '~/server/services/image.service';
import { useMusicPlayerStore } from '~/store/music-player.store';
import { formatPlaybackTime } from '~/utils/audio-player';

export const SONG_ROW_HEIGHT = 64;

export const SongRow = memo(function SongRow({
  data,
  index,
}: {
  data: ImagesInfiniteModel;
  index: number;
}) {
  const track = songTrack(data);
  const title = track.title || UNTITLED_SONG;
  const genre = useFeedSongGenre(data);
  const plays = useFeedSongPlays(data.id);
  const isCurrent = useMusicPlayerStore((s) => s.current?.id === data.id);
  const playing = useMusicPlayerStore((s) => s.current?.id === data.id && s.playing);
  const impressionRef = useTrackImpression([{ entityType: 'Image', entityId: data.id }]);
  const statIcon = 'size-3 sm:size-3.5';
  return (
    // Pencil `VQ3N0` (desktop), `HGCfv` (phone).
    <div
      ref={impressionRef}
      className="group grid h-16 grid-cols-[48px_minmax(0,1fr)_auto_auto] grid-rows-[auto_auto] content-center items-center gap-x-2.5 gap-y-[3px] rounded-lg px-1 py-2 hover:bg-gray-1 sm:grid-cols-[20px_48px_minmax(0,1fr)_auto_auto_auto] sm:gap-x-3.5 sm:px-3 dark:hover:bg-dark-5"
    >
      <span
        className={clsx(
          'col-start-1 row-span-2 row-start-1 flex w-5 justify-center text-base font-bold tabular-nums max-sm:hidden',
          songTextDimmed
        )}
      >
        {isCurrent ? <Equalizer playing={playing} /> : index + 1}
      </span>
      <div className="relative col-start-1 row-span-2 row-start-1 size-12 sm:col-start-2">
        <SongCardArt
          songId={data.id}
          showCover
          width={48}
          iconSize={20}
          className="size-12 rounded"
        />
        {isCurrent && (
          <span className="pointer-events-none absolute inset-0 flex items-center justify-center rounded bg-black/50 text-white sm:hidden">
            <Equalizer playing={playing} />
          </span>
        )}
        <FeedSongPlayButton
          song={data}
          title={title}
          size={48}
          iconSize={18}
          variant="bare"
          className="absolute inset-0 opacity-0 focus-visible:opacity-100 group-hover:opacity-100"
        />
      </div>
      <RoutedDialogLink
        name="imageDetail"
        state={{ imageId: data.id }}
        className={clsx(
          'col-start-2 row-start-1 truncate text-sm font-semibold sm:col-start-3',
          songTextBright
        )}
      >
        {title}
      </RoutedDialogLink>
      {/* `sm:contents`: on desktop the creator and stats are cells of the row's grid. */}
      <div className="col-start-2 row-start-2 flex min-w-0 items-center gap-2 sm:contents">
        <span
          className={clsx('min-w-0 truncate text-xs sm:col-start-3 sm:row-start-2', songTextDimmed)}
        >
          {data.user.username && (
            <NextLink href={songCreatorHref(data.user.username)} className="hover:underline">
              {data.user.username}
            </NextLink>
          )}
          {genre && <span className="max-sm:hidden">{` · ${genre}`}</span>}
        </span>
        <span
          className={clsx(
            'flex shrink-0 items-center gap-2 text-xs tabular-nums sm:col-start-4 sm:row-span-2 sm:row-start-1 sm:gap-3.5',
            songTextDimmed
          )}
        >
          <span className="sm:hidden" aria-hidden>
            ·
          </span>
          {plays !== undefined && (
            <SongStat icon={<IconHeadphones className={statIcon} />} count={plays} label="plays" />
          )}
          <SongStat
            icon={<IconThumbUp className={statIcon} />}
            count={totalReactionCount(data.stats)}
            label="reactions"
          />
          <SongStat
            icon={<IconMessage className={statIcon} />}
            count={data.stats?.commentCountAllTime ?? 0}
            label="comments"
          />
        </span>
      </div>
      <span
        className={clsx(
          'col-start-3 row-span-2 row-start-1 text-xs tabular-nums sm:col-start-5',
          songTextDimmed
        )}
      >
        {formatPlaybackTime(track.durationSec)}
      </span>
      <div className="col-start-4 row-span-2 row-start-1 sm:col-start-6">
        <SongContextMenu
          image={data}
          leadingMenuItems={<FeedSongMenuItems song={data} />}
          className="max-sm:[&_svg]:size-4"
        />
      </div>
    </div>
  );
});
