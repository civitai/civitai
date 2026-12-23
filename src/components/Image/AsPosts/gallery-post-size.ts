import {
  SONG_CARD_TEXT_HEIGHT,
  SONG_SLIDE_TEXT_HEIGHT,
} from '~/components/Music/song-card.constants';
import { SONG_CARD_COVER, songCardHeight } from '~/components/Music/song-masonry';
import { MediaType } from '~/shared/utils/prisma/enums';

type SizedPost = {
  user: { id: number };
  images: { type: string; width?: number | null; height?: number | null }[];
};

const POST_HEADER_HEIGHT = 58;
const CAROUSEL_INDICATORS_HEIGHT = 8;

export const isSinglePostSong = ({ images }: Pick<SizedPost, 'images'>) =>
  images.length === 1 && images[0].type === MediaType.audio;

function tallestImage({ images }: SizedPost) {
  return images.sort((a, b) => {
    const aHeight = a.height ?? 0;
    const bHeight = b.height ?? 0;
    const aAspectRatio = aHeight > 0 ? (a.width ?? 0) / aHeight : 0;
    const bAspectRatio = bHeight > 0 ? (b.width ?? 0) / bHeight : 0;
    if (aAspectRatio < 1 && bAspectRatio >= 1) return -1;
    if (bAspectRatio < 1 && aAspectRatio <= 1) return 1;
    if (aHeight === bHeight) return 0;
    return aHeight > bHeight ? -1 : 1;
  })[0];
}

/** Whether a song, not an image, sets the card's height: none of the post's images is taller than a cover. */
function sizedBySong(post: SizedPost) {
  if (!post.images.some((image) => image.type === MediaType.audio)) return false;
  return post.images.every((image) => (image.height ?? 0) <= (image.width ?? 0));
}

export function galleryPostDimensions(post: SizedPost) {
  const tallest = tallestImage(post);
  if (sizedBySong(post)) return SONG_CARD_COVER;
  return { width: tallest?.width ?? 450, height: tallest?.height ?? 450 };
}

export function galleryPostHeight(
  args: { width: number; height: number },
  post: SizedPost,
  feedWidth: number
) {
  if (isSinglePostSong(post)) return songCardHeight(args, feedWidth);
  // A song slide's text sits under its cover, inside the slide.
  const mediaHeight = sizedBySong(post)
    ? songCardHeight(args, feedWidth) - SONG_CARD_TEXT_HEIGHT + SONG_SLIDE_TEXT_HEIGHT
    : args.height;
  return (
    Math.min(mediaHeight, 600) +
    (post.user.id !== -1 ? POST_HEADER_HEIGHT : 0) +
    (post.images.length > 1 ? CAROUSEL_INDICATORS_HEIGHT : 0)
  );
}
