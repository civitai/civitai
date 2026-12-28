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
import { SongCoverGuard } from '~/components/Music/SongCoverGuard';
import { SongLevelBadge } from '~/components/Music/SongLevelBadge';
import { SongStat } from '~/components/Music/SongCard';
import { UNTITLED_SONG } from '~/components/Music/song-card.constants';
import { songFrame } from '~/components/Music/song-frame';
import { songBylineFit, songTextBright, songTextDimmed } from '~/components/Music/song-styles';
import { SongCardArt } from '~/components/Cards/SongCardArt';
import { Equalizer, songCreatorHref } from '~/components/MusicPlayer/MusicPlayerParts';
import { songTrack } from '~/components/MusicPlayer/PostSong';
import { NextLink } from '~/components/NextLink/NextLink';
import { TwCosmeticWrapper } from '~/components/TwCosmeticWrapper/TwCosmeticWrapper';
import { UserAvatar } from '~/components/UserAvatar/UserAvatar';
import { totalReactionCount } from '~/components/Reaction/image-reaction-metrics';
import { useTrackImpression } from '~/components/TrackView/useTrackImpression';
import type { ImagesInfiniteModel } from '~/server/services/image.service';
import { useMusicPlayerStore } from '~/store/music-player.store';
import { formatPlaybackTime } from '~/utils/audio-player';

/** A row's slot: the 68px row with 4px above and below, so a framed row clears its neighbours. */
export const SONG_ROW_HEIGHT = 76;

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
  const cosmetic = songFrame(data.cosmetic?.data, { row: true });
  return (
    <div ref={impressionRef} className="py-1" style={{ height: SONG_ROW_HEIGHT }}>
      {/* The content frame wraps the row as it does the Song Card. */}
      {/* Out by the frame's 6px, so a framed row's content lines up with the rows around it. */}
      <TwCosmeticWrapper cosmetic={cosmetic} className={clsx('h-full', cosmetic && '-mx-1.5')}>
        {/* Pencil `VQ3N0` (desktop), `HGCfv` (phone). */}
        <SongCoverGuard songId={data.id} compact>
          {({ shown, blurredArt, toggle }) => (
            <div
              className={clsx(
                'group grid h-full grid-cols-[48px_minmax(0,1fr)_auto_auto] grid-rows-[auto_auto] content-center items-center gap-x-2.5 gap-y-[3px] px-1 hover:bg-gray-1 sm:grid-cols-[20px_48px_minmax(0,1fr)_auto_auto_auto] sm:gap-x-3.5 sm:px-3 dark:hover:bg-dark-5',
                // A frame paints behind the row, so a framed row takes the card surface (`relative` keeps
                // a glowing frame under it).
                cosmetic ? 'relative rounded-md bg-gray-0 py-1 dark:bg-dark-6' : 'rounded-lg py-2'
              )}
            >
              <span
                className={clsx(
                  'col-start-1 row-span-2 row-start-1 flex w-5 justify-center text-base font-bold tabular-nums max-sm:hidden',
                  songTextDimmed
                )}
              >
                {isCurrent ? <Equalizer playing={playing} /> : index + 1}
              </span>
              <div className="relative col-start-1 row-span-2 row-start-1 size-12 overflow-hidden rounded sm:col-start-2">
                <SongCardArt
                  songId={data.id}
                  showCover={shown}
                  width={48}
                  iconSize={20}
                  className="size-12 rounded"
                />
                {blurredArt}
                {isCurrent && shown && (
                  <span className="pointer-events-none absolute inset-0 flex items-center justify-center rounded bg-black/50 text-white sm:hidden">
                    <Equalizer playing={playing} />
                  </span>
                )}
                {/* A blurred cover's eye takes the play button's place until the cover shows. */}
                {shown && (
                  <FeedSongPlayButton
                    song={data}
                    title={title}
                    size={48}
                    iconSize={18}
                    variant="bare"
                    className="absolute inset-0 opacity-0 focus-visible:opacity-100 group-hover:opacity-100"
                  />
                )}
                {toggle && (
                  <div
                    className={clsx(
                      'absolute flex',
                      shown ? 'right-0.5 top-0.5' : 'inset-0 items-center justify-center'
                    )}
                  >
                    {toggle}
                  </div>
                )}
              </div>
              <div className="col-start-2 row-start-1 flex min-w-0 items-center gap-1.5 sm:col-start-3">
                <RoutedDialogLink
                  underline="never"
                  name="imageDetail"
                  state={{ imageId: data.id }}
                  className={clsx('truncate text-sm font-semibold', songTextBright)}
                >
                  {title}
                </RoutedDialogLink>
                <SongLevelBadge song={data} compact />
              </div>
              {/* `sm:contents`: on desktop the creator and stats are cells of the row's grid. */}
              <div className="col-start-2 row-start-2 flex min-w-0 items-center gap-2 sm:contents">
                {/* The name in the theme's text colour, as on a Song Card; only the genre is dimmed. */}
                <span className="flex min-w-0 items-center text-xs sm:col-start-3 sm:row-start-2">
                  {data.user.username && (
                    <NextLink href={songCreatorHref(data.user.username)} className={songBylineFit}>
                      <UserAvatar
                        user={data.user}
                        size="xs"
                        avatarSize={20}
                        withUsername
                        badgeSize={14}
                      />
                    </NextLink>
                  )}
                  {genre && (
                    <span className={clsx('shrink-0 whitespace-pre max-sm:hidden', songTextDimmed)}>
                      {` · ${genre}`}
                    </span>
                  )}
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
                    <SongStat
                      icon={<IconHeadphones className={statIcon} />}
                      count={plays}
                      label="plays"
                    />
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
                  // On the row's surface, not over a cover: the theme's text colour, not shadowed white.
                  className="[&_svg]:stroke-current [&_svg]:text-black [&_svg]:![filter:none] max-sm:[&_svg]:size-4 dark:[&_svg]:text-white"
                />
              </div>
            </div>
          )}
        </SongCoverGuard>
      </TwCosmeticWrapper>
    </div>
  );
});
