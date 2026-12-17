import { SongCardArt } from '~/components/Cards/SongCardArt';
import { SongCardByline, SongCardSurface, SongCardTitle } from '~/components/Music/SongCardParts';
import { MUSIC_FEED_COLUMN_WIDTH, UNTITLED_SONG } from '~/components/Music/song-card.constants';
import { songFrame } from '~/components/Music/song-frame';
import type { ImageProps } from '~/components/ImageViewer/ImageViewer';
import type { ContentDecorationCosmetic } from '~/server/selectors/cosmetic.selector';
import type { EventDecorationData } from '~/shared/constants/event-decoration.constants';

/**
 * A Song Card as the decoration pickers show it: the frame, cover, title and creator of the feed's
 * card, without the play button, menu and stats a picker has no use for.
 */
export function SongCardPreview({
  song,
  decoration,
  hat,
  width = MUSIC_FEED_COLUMN_WIDTH,
}: {
  song: Pick<ImageProps, 'id' | 'metadata' | 'user'>;
  decoration?: ContentDecorationCosmetic;
  hat?: EventDecorationData;
  width?: number;
}) {
  const title = (song.metadata as { title?: string } | null | undefined)?.title || UNTITLED_SONG;
  return (
    <div style={{ width }}>
      <SongCardSurface frame={songFrame(decoration?.data)} eventDecoration={hat} cardWidth={width}>
        <SongCardArt
          songId={song.id}
          showCover
          width={320}
          iconSize={48}
          className="aspect-square w-full"
          gradient
        />
        <div className="flex flex-col gap-1.5 p-3">
          <SongCardTitle title={title} />
          <SongCardByline user={song.user} />
        </div>
      </SongCardSurface>
    </div>
  );
}
