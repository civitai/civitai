import { Button, Skeleton } from '@mantine/core';
import { IconChevronDown, IconHeadphones, IconPlayerPlayFilled } from '@tabler/icons-react';
import clsx from 'clsx';
import { useState } from 'react';
import { SongCardArt } from '~/components/Cards/SongCardArt';
import { RoutedDialogLink } from '~/components/Dialog/RoutedDialogLink';
import {
  FeedSongMenuItems,
  FeedSongPlayButton,
  SongListProviders,
  useFeedSongGenre,
  useFeedSongPlays,
} from '~/components/Music/FeedSongList';
import { UNTITLED_SONG } from '~/components/Music/song-card.constants';
import { songBylineFit, songTextBright, songTextDimmed } from '~/components/Music/song-styles';
import { SongStat } from '~/components/Music/SongCard';
import { SongContextMenu } from '~/components/Music/SongContextMenu';
import { SongCoverGuard } from '~/components/Music/SongCoverGuard';
import { SongLevelBadge } from '~/components/Music/SongLevelBadge';
import { Equalizer, songCreatorHref } from '~/components/MusicPlayer/MusicPlayerParts';
import { playSongFromList, songTrack } from '~/components/MusicPlayer/PostSong';
import { NextLink } from '~/components/NextLink/NextLink';
import { useTrackImpression } from '~/components/TrackView/useTrackImpression';
import { UserAvatar } from '~/components/UserAvatar/UserAvatar';
import type { ImagesInfiniteModel } from '~/server/services/image.service';
import { useMusicPlayerStore } from '~/store/music-player.store';
import { formatPlaybackTime } from '~/utils/audio-player';

/** Rows in view: the rest scroll on desktop and open with "View more" on phones. */
const ROWS_SHOWN = 5;

const cardClass =
  'rounded-lg border border-solid border-gray-3 bg-white p-3 @container dark:border-dark-4 dark:bg-dark-6 sm:p-4';

export function TrackShowcase({
  songs,
  modelName,
  versionName,
}: {
  songs: ImagesInfiniteModel[];
  modelName: string;
  versionName: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const currentId = useMusicPlayerStore((s) => s.current?.id);

  const listName = `${modelName} ${versionName}`;
  const current = songs.find((song) => song.id === currentId) ?? songs[0];
  const hasMore = songs.length > ROWS_SHOWN;

  return (
    <SongListProviders name={listName} songs={songs}>
      <section className={cardClass} aria-label={`Made with ${versionName}`}>
        <div className="mb-3 flex items-center justify-between gap-3">
          <h2 className={clsx('m-0 min-w-0 truncate text-lg font-bold', songTextBright)}>
            Made with {versionName}
          </h2>
          <Button
            variant="light"
            radius="xl"
            size="xs"
            className="shrink-0"
            leftSection={<IconPlayerPlayFilled size={12} />}
            onClick={() => playSongFromList(songs[0], { name: listName, songs })}
          >
            Play all
          </Button>
        </div>
        <div className="flex items-start gap-4">
          <CurrentTrackCover
            key={current.id}
            song={current}
            className={hasMore ? 'size-[286px]' : 'size-[260px]'}
          />
          <ol
            className={clsx(
              'm-0 flex min-w-0 flex-1 list-none flex-col p-0',
              // Five and a half rows: the cut row shows that the list scrolls.
              hasMore &&
                '@[600px]:max-h-[286px] @[600px]:overflow-y-auto @[600px]:overscroll-contain @[600px]:scrollbar-thin'
            )}
          >
            {songs.map((song, index) => (
              <TrackRow
                key={song.id}
                song={song}
                index={index}
                className={clsx(index >= ROWS_SHOWN && !expanded && '@max-[600px]:hidden')}
              />
            ))}
          </ol>
        </div>
        {hasMore && !expanded && (
          <Button
            variant="default"
            fullWidth
            size="sm"
            className="mt-3 border-0 bg-gray-1 @[600px]:hidden dark:bg-dark-5"
            rightSection={<IconChevronDown size={14} />}
            onClick={() => setExpanded(true)}
          >
            View more
          </Button>
        )}
      </section>
    </SongListProviders>
  );
}

/** The playing song's cover, or the first one's until a song of the list plays. */
function CurrentTrackCover({ song, className }: { song: ImagesInfiniteModel; className: string }) {
  const title = songTrack(song).title || UNTITLED_SONG;
  return (
    <div
      className={clsx(
        'relative shrink-0 overflow-hidden rounded-lg @max-[600px]:hidden',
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
                width={286}
                iconSize={64}
                className="size-full"
                gradient
              />
              {blurredArt}
            </RoutedDialogLink>
            <FeedSongPlayButton
              song={song}
              title={title}
              size={52}
              iconSize={22}
              variant="disc"
              className="absolute bottom-3 left-3"
            />
            {toggle && <div className="absolute left-2 top-2">{toggle}</div>}
          </>
        )}
      </SongCoverGuard>
    </div>
  );
}

function TrackRow({
  song,
  index,
  className,
}: {
  song: ImagesInfiniteModel;
  index: number;
  className?: string;
}) {
  const track = songTrack(song);
  const title = track.title || UNTITLED_SONG;
  const genre = useFeedSongGenre(song);
  const plays = useFeedSongPlays(song.id);
  const isCurrent = useMusicPlayerStore((s) => s.current?.id === song.id);
  const playing = useMusicPlayerStore((s) => s.current?.id === song.id && s.playing);
  const impressionRef = useTrackImpression([{ entityType: 'Image', entityId: song.id }]);

  return (
    <li ref={impressionRef} className={clsx('shrink-0', className)}>
      <SongCoverGuard songId={song.id} compact>
        {({ shown, blurredArt, toggle }) => (
          <div
            className={clsx(
              'group flex h-[52px] items-center gap-3 rounded-lg px-1 hover:bg-gray-1 @[600px]:px-2 dark:hover:bg-dark-5',
              isCurrent && 'bg-gray-1 dark:bg-dark-5'
            )}
          >
            <span
              className={clsx(
                'flex w-5 shrink-0 justify-center text-sm font-bold tabular-nums @max-[600px]:hidden',
                songTextDimmed
              )}
            >
              {isCurrent ? <Equalizer playing={playing} /> : index + 1}
            </span>
            <div className="relative size-10 shrink-0 overflow-hidden rounded">
              <SongCardArt
                songId={song.id}
                showCover={shown}
                width={40}
                iconSize={18}
                className="size-10 rounded"
              />
              {blurredArt}
              {isCurrent && shown && (
                <span className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/50 @[600px]:hidden">
                  <Equalizer playing={playing} />
                </span>
              )}
              {shown && (
                <FeedSongPlayButton
                  song={song}
                  title={title}
                  size={40}
                  iconSize={16}
                  variant="bare"
                  className="absolute inset-0 opacity-0 focus-visible:opacity-100 group-hover:opacity-100"
                />
              )}
              {toggle && (
                <div className="absolute inset-0 flex items-center justify-center">{toggle}</div>
              )}
            </div>
            <div className="flex min-w-0 flex-1 flex-col">
              <div className="flex min-w-0 items-center gap-1.5">
                <RoutedDialogLink
                  underline="never"
                  name="imageDetail"
                  state={{ imageId: song.id }}
                  className={clsx('truncate text-sm font-semibold', songTextBright)}
                >
                  {title}
                </RoutedDialogLink>
                <SongLevelBadge song={song} compact />
              </div>
              <span className="flex min-w-0 items-center text-xs">
                {song.user.username && (
                  <NextLink href={songCreatorHref(song.user.username)} className={songBylineFit}>
                    <UserAvatar
                      user={song.user}
                      size="xs"
                      avatarSize={16}
                      withUsername
                      badgeSize={14}
                    />
                  </NextLink>
                )}
                {genre && (
                  <span className={clsx('shrink-0 whitespace-pre', songTextDimmed)}>
                    {` · ${genre}`}
                  </span>
                )}
              </span>
            </div>
            <span
              className={clsx(
                'flex shrink-0 items-center gap-3 text-xs tabular-nums @[600px]:gap-4',
                songTextDimmed
              )}
            >
              {plays !== undefined && (
                <SongStat icon={<IconHeadphones size={12} />} count={plays} label="plays" />
              )}
              <span className="min-w-7 text-right">{formatPlaybackTime(track.durationSec)}</span>
            </span>
            <SongContextMenu
              image={song}
              leadingMenuItems={<FeedSongMenuItems song={song} />}
              className="@[600px]:hidden [&_svg]:size-4 [&_svg]:stroke-current [&_svg]:text-black [&_svg]:![filter:none] dark:[&_svg]:text-white"
            />
          </div>
        )}
      </SongCoverGuard>
    </li>
  );
}

export function TrackShowcaseSkeleton() {
  return (
    <div className={cardClass} aria-busy>
      <Skeleton height={30} width="50%" mb={12} />
      <div className="flex gap-4">
        <Skeleton height={260} width={260} radius={8} className="shrink-0 @max-[600px]:hidden" />
        <div className="flex flex-1 flex-col">
          {Array.from({ length: ROWS_SHOWN }, (_, index) => (
            <div key={index} className="flex h-[52px] items-center">
              <Skeleton height={40} />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
