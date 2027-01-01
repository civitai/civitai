import {
  edgeMediaOptions,
  getInferredMediaType,
  resolveEdgeImageUrl,
} from '~/client-utils/edge-url';
import { shouldAnimateByDefault } from '~/components/EdgeMedia/EdgeMedia.util';
import { isImageGuardNsfw } from '~/components/ImageGuard/image-guard-level';
import { retractedMediaUrl } from '~/components/RetractedMedia/retracted-media';
import type { MediaType } from '~/shared/utils/prisma/enums';

/**
 * The model page's carousel slides, outside React: the `edgeImageProps` `ModelCarousel` gives each
 * slide's `ImagePreview`, and the request the first slide's `<img>` makes.
 *
 * It exists for the static shell of `/models/[id]/[[...slug]]`, whose page data
 * (`GET /api/page-data/models/[id]/[[...slug]]`) names that request in response headers so the
 * shell's inline head script can start the download before the app has loaded. A preload is only
 * worth anything when it asks for the exact bytes the `<img>` will — any other URL is a second
 * download — so every piece here is the one the carousel itself uses: `ModelCarousel` spreads
 * `modelCarouselEdgeImageProps`, and `ImagePreview` → `EdgeMedia2` → `EdgeMedia` → `EdgeImage`
 * build their request with the functions called below. Pure: a server module imports it.
 */

/** The width every carousel slide asks the image CDN for, on every layout (phone, tablet, desktop). */
export const MODEL_CAROUSEL_IMAGE_WIDTH = 800;

/** The `edgeImageProps` `ModelCarousel` gives the `ImagePreview` of the slide at `index`. */
export function modelCarouselEdgeImageProps(
  image: { width?: number | null },
  index: number,
  hiDpi: boolean | undefined
) {
  return {
    width: MODEL_CAROUSEL_IMAGE_WIDTH,
    hiDpi,
    sourceWidth: image.width,
    // The first slide is on screen at first paint and is the model page's most common LCP element:
    // fetch it eagerly and ahead of the page's other images. Only the first — every priority image
    // competes for the same bandwidth.
    priority: index === 0,
  };
}

export type ModelCarouselImage = {
  id: number;
  url: string | null;
  name: string | null;
  type: MediaType;
  width: number | null;
  height: number | null;
  nsfwLevel: number;
  metadata?: MixedObject | null;
  ingestion?: string | null;
};

/** The `src` and `srcset` of an `<img>`: what a preload of it has to name to be the same request. */
export type ImageRequest = { url: string; srcSet: string | undefined };

/**
 * The `src` and `srcset` of the `<img>` the carousel renders for `image` as its FIRST slide, for a
 * viewer whose `autoplayGifs` setting is `autoplayGifs`; `undefined` when that slide renders no
 * CDN `<img>`: no URL or no size (`ImagePreview` renders nothing), a video or audio, or a
 * moderator's retracted-media tile.
 */
export function modelCarouselImageRequest({
  image,
  hiDpi,
  autoplayGifs,
  retractedMediaViewer,
}: {
  image: ModelCarouselImage;
  /** `features.hiDpiPreviews`. */
  hiDpi: boolean | undefined;
  autoplayGifs: boolean;
  /** `ImagePreview`'s `useRetractedMedia` viewer: the viewer under `modRetractedMedia`, else null. */
  retractedMediaViewer: { isModerator?: boolean } | null | undefined;
}): ImageRequest | undefined {
  if (!image.url || !image.width || !image.height) return undefined;
  if (retractedMediaUrl(image, retractedMediaViewer)) return undefined;
  const edgeImageProps = modelCarouselEdgeImageProps(image, 0, hiDpi);
  const name = image.name ?? image.id.toString();
  // `EdgeMedia2`.
  const anim = shouldAnimateByDefault({
    type: image.type,
    metadata: image.metadata,
    forceDisabled: !autoplayGifs,
  });
  // `EdgeMedia`.
  if (getInferredMediaType(image.url, { name, type: image.type }) !== 'image') return undefined;
  const options = edgeMediaOptions({
    name,
    width: edgeImageProps.width,
    sourceWidth: edgeImageProps.sourceWidth,
    type: image.type,
    anim,
  });
  // `EdgeImage`.
  const { url, srcSet } = resolveEdgeImageUrl(image.url, options, edgeImageProps.hiDpi);
  return { url, srcSet };
}

/**
 * Why a shell preloads the carousel's first slide, or does not: `sent` with its request, else the
 * reason there is none. A fixed set, so it can label a metric.
 */
export type ModelCarouselPreload =
  | { outcome: 'sent'; request: ImageRequest }
  | { outcome: 'no_image' | 'nsfw' | 'animated' | 'not_img' };

/**
 * The request a shell page may preload for the carousel's first slide: `modelCarouselImageRequest`,
 * but only when it is the same for every value of what the server cannot know about the viewer —
 * their blur settings (an NSFW rating leaves the guard's answer to them: the slide may be a blurred
 * hash with no `<img>` at all: `nsfw`) and their `autoplayGifs` setting (it changes an animated
 * image's URL: `animated`). Otherwise no request: a preload of a request the page then does not
 * make is a download nobody sees. `not_img`: the slide renders no CDN `<img>`.
 */
export function modelCarouselPreloadRequest({
  image,
  hiDpi,
  retractedMediaViewer,
}: {
  image: ModelCarouselImage | undefined;
  hiDpi: boolean | undefined;
  retractedMediaViewer: { isModerator?: boolean } | null | undefined;
}): ModelCarouselPreload {
  if (!image) return { outcome: 'no_image' };
  if (isImageGuardNsfw(image.nsfwLevel)) return { outcome: 'nsfw' };
  const animated = modelCarouselImageRequest({
    image,
    hiDpi,
    autoplayGifs: true,
    retractedMediaViewer,
  });
  const still = modelCarouselImageRequest({
    image,
    hiDpi,
    autoplayGifs: false,
    retractedMediaViewer,
  });
  if (!animated || !still) return { outcome: 'not_img' };
  if (animated.url !== still.url || animated.srcSet !== still.srcSet) {
    return { outcome: 'animated' };
  }
  return { outcome: 'sent', request: animated };
}
