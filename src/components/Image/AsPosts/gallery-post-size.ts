import {
  SONG_CARD_TEXT_HEIGHT,
  SONG_COVER_RATIO,
  SONG_SLIDE_TEXT_HEIGHT,
} from '~/components/Music/song-card.constants';
import { songCardHeight } from '~/components/Music/song-masonry';
import { MediaType } from '~/shared/utils/prisma/enums';

type SizedPost = {
  user: { id: number };
  images: { type: string; width?: number | null; height?: number | null }[];
};

const POST_HEADER_HEIGHT = 58;
const CAROUSEL_INDICATORS_HEIGHT = 8;

const isSong = ({ type }: SizedPost['images'][number]) => type === MediaType.audio;

function tallestImage({ images }: SizedPost) {
  // Sorting in place puts a post's tallest image on its first slide. Songs have no size, so with
  // one the order would change on every layout: those posts keep the order they were posted in.
  return (images.some(isSong) ? images.filter((image) => !isSong(image)) : images).sort((a, b) => {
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

export function galleryPostDimensions(post: SizedPost) {
  const tallest = tallestImage(post);
  return { width: tallest?.width ?? 450, height: tallest?.height ?? 450 };
}

export function galleryPostHeight(
  args: { width: number; height: number },
  post: SizedPost,
  feedWidth: number
) {
  // A song slide's text sits under its cover, inside the slide.
  const songHeight = post.images.some(isSong)
    ? songCardHeight({ width: args.width, height: args.width * SONG_COVER_RATIO }, feedWidth) -
      SONG_CARD_TEXT_HEIGHT +
      SONG_SLIDE_TEXT_HEIGHT
    : 0;
  const mediaHeight = Math.max(args.height, songHeight);
  return (
    Math.min(mediaHeight, 600) +
    (post.user.id !== -1 ? POST_HEADER_HEIGHT : 0) +
    (post.images.length > 1 ? CAROUSEL_INDICATORS_HEIGHT : 0)
  );
}
