import { IconHeadphones, IconMessage, IconThumbUp } from '@tabler/icons-react';
import { RoutedDialogLink } from '~/components/Dialog/RoutedDialogLink';
import { SongContextMenu } from '~/components/Music/SongContextMenu';
import {
  FeedSongMenuItems,
  FeedSongPlayButton,
  useFeedSongGenre,
  useFeedSongPlays,
} from '~/components/Music/FeedSongList';
import { songTextBright, songTextDimmed } from '~/components/Music/song-styles';
import { SONG_CARD_TITLE, SongCardByline, SongCardSurface } from '~/components/Music/SongCardParts';
import { SongCardArt } from '~/components/Cards/SongCardArt';
import { isOwnScanFailure, ScanFailedBadge } from '~/components/Image/Infinite/OwnScanFailures';
import { useOptionalCivitaiSessionContext } from '~/components/CivitaiWrapped/CivitaiSessionProvider';
import { songTrack } from '~/components/MusicPlayer/PostSong';
import { totalReactionCount } from '~/components/Reaction/image-reaction-metrics';
import type { ImagesInfiniteModel } from '~/server/services/image.service';
import { useMusicPlayerStore } from '~/store/music-player.store';
import { formatPlaybackTime } from '~/utils/audio-player';
import { abbreviateNumber } from '~/utils/number-helpers';
import clsx from 'clsx';

import { UNTITLED_SONG } from '~/components/Music/song-card.constants';
import { songFrame } from '~/components/Music/song-frame';

export { UNTITLED_SONG };

export function SongStat({
  icon,
  count,
  label,
}: {
  icon: React.ReactNode;
  count: number;
  label: string;
}) {
  return (
    <span className="flex items-center gap-1" aria-label={`${count} ${label}`}>
      {icon}
      {abbreviateNumber(count)}
    </span>
  );
}

export function SongCard({ data, height }: { data: ImagesInfiniteModel; height: number }) {
  const track = songTrack(data);
  const title = track.title || UNTITLED_SONG;
  const genre = useFeedSongGenre(data);
  const plays = useFeedSongPlays(data.id);
  const playing = useMusicPlayerStore((s) => s.current?.id === data.id && s.playing);
  // Optional: the card also renders where no session is mounted.
  const session = useOptionalCivitaiSessionContext();
  const scanFailed = isOwnScanFailure(data, session?.type === 'authed' ? session.id : undefined);
  const cosmetic = songFrame(data.cosmetic?.data);
  return (
    <SongCardSurface
      frame={cosmetic}
      eventDecoration={data.eventDecoration?.data}
      eventDecorationOn={{ entityType: 'Image', entityId: data.id }}
      height={height}
    >
      <div className="group relative min-h-0 w-full flex-1 overflow-hidden">
        <RoutedDialogLink
          underline="never"
          name="imageDetail"
          state={{ imageId: data.id }}
          className="absolute inset-0"
          aria-label={`Open ${title}`}
        >
          <SongCardArt
            songId={data.id}
            showCover
            width={320}
            iconSize={48}
            className="size-full"
            gradient
          />
        </RoutedDialogLink>
        <div className="pointer-events-none absolute inset-x-2 bottom-2 flex items-end justify-between">
          <FeedSongPlayButton
            song={data}
            title={title}
            size={40}
            iconSize={18}
            variant="disc"
            // Touch screens have no hover, so there it always shows.
            className={clsx(
              'pointer-events-auto',
              !playing &&
                '[@media(hover:hover)]:opacity-0 [@media(hover:hover)]:focus-visible:opacity-100 [@media(hover:hover)]:group-hover:opacity-100'
            )}
          />
          <span className="rounded-[10px] bg-black/60 px-2 py-[3px] text-[11px] font-semibold leading-[13px] text-white">
            {formatPlaybackTime(track.durationSec)}
          </span>
        </div>
        {/* Inset as the duration badge is, so the two share a right edge. */}
        <div className="absolute right-2 top-2 z-[4]">
          <SongContextMenu
            image={data}
            leadingMenuItems={<FeedSongMenuItems song={data} />}
            size={26}
            // A dark round under the white ⋯, so it reads on a light cover too; the shared trigger's
            // 26px icon would fill it, so the ⋯ is the 16px of the design's other menus.
            className="rounded-full bg-black/60 hover:bg-black/70 [&_svg]:size-4"
          />
        </div>
        {scanFailed && (
          <div className="absolute left-2 top-2 z-[4]">
            <ScanFailedBadge image={data} />
          </div>
        )}
      </div>
      <div className="flex shrink-0 flex-col gap-1.5 p-3">
        <RoutedDialogLink
          underline="never"
          name="imageDetail"
          state={{ imageId: data.id }}
          className={clsx('shrink-0', SONG_CARD_TITLE, songTextBright)}
        >
          {title}
        </RoutedDialogLink>
        <SongCardByline user={data.user} link />
        <div
          className={clsx(
            'flex shrink-0 items-center gap-2.5 text-xs leading-[15px]',
            songTextDimmed
          )}
        >
          {plays !== undefined && (
            <SongStat icon={<IconHeadphones size={12} />} count={plays} label="plays" />
          )}
          <SongStat
            icon={<IconThumbUp size={12} />}
            count={totalReactionCount(data.stats)}
            label="reactions"
          />
          <SongStat
            icon={<IconMessage size={12} />}
            count={data.stats?.commentCountAllTime ?? 0}
            label="comments"
          />
          {genre && <span className="ml-auto min-w-0 truncate italic">{genre}</span>}
        </div>
      </div>
    </SongCardSurface>
  );
}
