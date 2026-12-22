import { UNTITLED_SONG } from '~/components/Music/song-card.constants';
import { songTitle } from '~/server/services/audio-scan/song-title';
import { getIsSafeBrowsingLevel } from '~/shared/constants/browsingLevel.constants';

type SongForMeta = {
  id: number;
  nsfwLevel: number;
  metadata: unknown;
  user: { username: string | null };
};

/**
 * The song's name as a link preview may show it: none for a mature song, since a link preview has
 * no rating gate. The page and its `/api/og` card both read it.
 */
export function songPreviewName(song: Pick<SongForMeta, 'nsfwLevel' | 'metadata'>) {
  return getIsSafeBrowsingLevel(song.nsfwLevel)
    ? songTitle(song.metadata) ?? UNTITLED_SONG
    : undefined;
}

/**
 * A song page's `<head>`: the song's title and creator, and the song card from `/api/og` as its
 * link preview image (the song row's own `url` is the audio file).
 */
export function songPageMeta(song: SongForMeta) {
  const creator = song.user.username;
  const name = songTitle(song.metadata) ?? UNTITLED_SONG;
  const byline = creator ? ` by ${creator}` : '';
  const previewName = songPreviewName(song);
  return {
    title: `${name}${byline} | Civitai Music`,
    description: `Listen to ${name}${byline} on Civitai Music.`,
    linkPreview: {
      title: `${previewName ?? 'Song'}${byline}`,
      description: `Listen to ${previewName ?? 'this song'}${byline} on Civitai Music.`,
    },
    ogEndpoint: `/api/og?type=song&id=${song.id}`,
  };
}
