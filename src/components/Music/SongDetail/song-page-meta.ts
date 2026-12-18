import { UNTITLED_SONG } from '~/components/Music/song-card.constants';
import { songTitle } from '~/server/services/audio-scan/song-title';
import { getIsSafeBrowsingLevel } from '~/shared/constants/browsingLevel.constants';

/**
 * A song page's `<head>`: the song's title and creator, and the song card from `/api/og` as its
 * link preview image (the song row's own `url` is the audio file). A link preview has no rating
 * gate, so a mature song's title stays off it, as it does off the card.
 */
export function songPageMeta(song: {
  id: number;
  nsfwLevel: number;
  metadata: unknown;
  user: { username: string | null };
}) {
  const creator = song.user.username;
  const name = songTitle(song.metadata) ?? UNTITLED_SONG;
  const byline = creator ? ` by ${creator}` : '';
  const previewName = getIsSafeBrowsingLevel(song.nsfwLevel) ? name : undefined;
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
