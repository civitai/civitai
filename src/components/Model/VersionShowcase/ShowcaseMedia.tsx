import { Text } from '@mantine/core';
import clsx from 'clsx';
import type { ReactNode } from 'react';
import { SongCardArt } from '~/components/Cards/SongCardArt';
import { EdgeMedia2 } from '~/components/EdgeMedia/EdgeMedia';
import { ImageGuard2 } from '~/components/ImageGuard/ImageGuard2';
import { MediaHash } from '~/components/ImageHash/ImageHash';
import { FeedSongPlayButton } from '~/components/Music/FeedSongList';
import { SongCoverGuard } from '~/components/Music/SongCoverGuard';
import { songTextBright, songTextDimmed } from '~/components/Music/song-styles';
import type { SongImage } from '~/components/MusicPlayer/PostSong';
import { MediaType } from '~/shared/utils/prisma/enums';
import { formatPlaybackTime } from '~/utils/audio-player';
import { itemName, type Item } from './version-showcase.utils';

/** A song's cover, title, author and length. `song` gives it a play button. */
export function ShowcaseSong({ item, song }: { item: Item; song?: SongImage }) {
  const name = itemName(item);
  const { duration } = (item.metadata ?? {}) as { duration?: number };
  return (
    <SongCoverGuard songId={item.imageId} compact>
      {({ shown, blurredArt, toggle }) => (
        <>
          <div className="relative size-10 shrink-0 overflow-hidden rounded">
            <SongCardArt
              songId={item.imageId}
              showCover={shown}
              width={40}
              iconSize={18}
              className="size-10 rounded"
            />
            {blurredArt}
            {song && shown && (
              <FeedSongPlayButton
                song={song}
                title={name}
                size={40}
                iconSize={16}
                variant="bare"
                className="absolute inset-0"
              />
            )}
            {toggle && (
              <div className="absolute inset-0 flex items-center justify-center">{toggle}</div>
            )}
          </div>
          <div className="min-w-0 flex-1">
            <div className={clsx('truncate text-sm font-semibold', songTextBright)}>{name}</div>
            <div className={clsx('truncate text-xs', songTextDimmed)}>
              {item.author ?? 'Unknown creator'}
            </div>
          </div>
          <span className={clsx('shrink-0 text-xs tabular-nums', songTextDimmed)}>
            {formatPlaybackTime(duration ?? 0)}
          </span>
        </>
      )}
    </SongCoverGuard>
  );
}

/** A square thumbnail with its author under it; `children` go over the picture. */
export function ShowcaseTile({
  item,
  className,
  children,
}: {
  item: Item;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <div className={clsx('group min-w-0', className)}>
      <div className="relative aspect-square overflow-hidden rounded-md bg-gray-2 dark:bg-dark-5">
        <ImageGuard2
          image={{ id: item.imageId, nsfwLevel: item.nsfwLevel, type: item.type }}
          explain={false}
        >
          {(show) => (
            <>
              {show && item.url ? (
                <EdgeMedia2
                  src={item.url}
                  type={(item.type ?? MediaType.image) as MediaType}
                  metadata={item.metadata as never}
                  alt={itemName(item)}
                  width={320}
                  anim={false}
                  className="size-full object-cover"
                />
              ) : (
                <MediaHash id={item.imageId} hash={item.hash} width={32} height={32} />
              )}
              {children}
              {!show && (
                <div className="pointer-events-none absolute inset-0 flex items-center justify-center [&>*]:pointer-events-auto">
                  <ImageGuard2.BlurToggle radius="xl" h={24} />
                </div>
              )}
            </>
          )}
        </ImageGuard2>
      </div>
      <Text size="xs" c="dimmed" truncate mt={2}>
        {item.author ?? 'Unknown creator'}
      </Text>
    </div>
  );
}
