import clsx from 'clsx';
import { useImagesContext } from '~/components/Image/Providers/ImagesProvider';
import { FeedSongListProvider } from '~/components/Music/FeedSongList';
import { SongCardCover, SongCardDetails } from '~/components/Music/SongCard';
import { SongCardByline, SongCardSurface } from '~/components/Music/SongCardParts';
import { songFrame } from '~/components/Music/song-frame';
import { SONG_CARD_TEXT_HEIGHT } from '~/components/Music/song-card.constants';
import { useTrackImpression } from '~/components/TrackView/useTrackImpression';
import type { EmbedImage } from '~/components/CivitaiEmbed/CivitaiEmbedProvider';

/**
 * A song in an article, as its Song Card. The whole song blurs by its own level, as the image cards
 * beside it do, so a blurred one has no play button.
 */
export function CivitaiEmbedSong({ data, full }: { data: EmbedImage; full?: boolean }) {
  const { getImages, ...context } = useImagesContext();
  const ref = useTrackImpression([{ entityType: 'Image', entityId: data.id }]);
  const getDetailState = () => ({ imageId: data.id, images: getImages(), ...context });

  return (
    // Only this song in its list: the article's other images include songs this viewer has blurred,
    // which would otherwise play from Up next.
    <FeedSongListProvider name="Article" images={[data]}>
      <div
        ref={ref}
        data-testid="civitai-embed-song"
        className={clsx('w-full', full && 'mx-auto')}
        // Full width, but no taller than the screen, as a full-width picture is.
        style={full ? { maxWidth: `calc(80vh - ${SONG_CARD_TEXT_HEIGHT}px)` } : undefined}
      >
        <SongCardSurface
          frame={songFrame(data.cosmetic?.data)}
          eventDecoration={data.eventDecoration?.data}
          eventDecorationOn={{ entityType: 'Image', entityId: data.id }}
        >
          <div className="flex aspect-square w-full flex-col">
            <SongCardCover data={data} guard={{}} getDetailState={getDetailState} />
          </div>
          <SongCardDetails data={data} getDetailState={getDetailState}>
            <SongCardByline user={data.user} link />
          </SongCardDetails>
        </SongCardSurface>
      </div>
    </FeedSongListProvider>
  );
}
