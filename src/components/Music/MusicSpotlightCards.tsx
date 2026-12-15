import { useMemo } from 'react';
import { SpotlightCardsView } from '~/components/Landing/SpotlightCards';
import { FeedSongPlayButton, SongListProviders } from '~/components/Music/FeedSongList';
import { useSongsInOrder } from '~/components/Music/MusicLandingSections';
import { trpc } from '~/utils/trpc';

const FEATURED = 'Featured';

/**
 * The /music Featured hero: the Music cards, with a play button on each card that names a song. The
 * songs load through the image feed, so a song the viewer may not see shows no button.
 */
export function MusicSpotlightCards() {
  const { data: cards } = trpc.landingSpotlight.getCards.useQuery({ surface: 'Music' });
  const ids = useMemo(
    () => [...new Set(cards?.flatMap((card) => card.songId ?? []) ?? [])],
    [cards]
  );
  const { songs } = useSongsInOrder({ ids, max: ids.length, enabled: ids.length > 0 });
  const songById = useMemo(() => new Map(songs.map((song) => [song.id, song])), [songs]);

  return (
    <SongListProviders name={FEATURED} songs={songs}>
      <SpotlightCardsView
        cards={cards}
        play={(card) => {
          const song = card.songId ? songById.get(card.songId) : undefined;
          if (!song) return null;
          return (
            <FeedSongPlayButton
              song={song}
              title={card.title}
              size={56}
              iconSize={26}
              variant="disc"
              className="shadow-lg"
            />
          );
        }}
      />
    </SongListProviders>
  );
}
