import {
  edgeMediaOptions,
  getInferredMediaType,
  resolveEdgeImageUrl,
} from '~/client-utils/edge-url';
import { shouldAnimateByDefault } from '~/components/EdgeMedia/EdgeMedia.util';
import { isBlurredLevel, isImageGuardNsfw } from '~/components/ImageGuard/image-guard-level';
import { retractedMediaUrl } from '~/components/RetractedMedia/retracted-media';
import type { MediaType } from '~/shared/utils/prisma/enums';

/**
 * The carousel's slide props and first-slide request, outside React, for the model page's shell
 * preload. Keep every piece on the functions `ModelCarousel`/`ImagePreview` use: a preload naming
 * any other URL is a second download. Pure: a server module imports it.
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
  const anim = shouldAnimateByDefault({
    type: image.type,
    metadata: image.metadata,
    forceDisabled: !autoplayGifs,
  });
  if (getInferredMediaType(image.url, { name, type: image.type }) !== 'image') return undefined;
  const options = edgeMediaOptions({
    name,
    width: edgeImageProps.width,
    sourceWidth: edgeImageProps.sourceWidth,
    type: image.type,
    anim,
  });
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
 * but only when the page is sure to make it. An NSFW rating leaves `ImageGuard2`'s answer to the
 * viewer's blur settings (the slide may be a blurred hash with no `<img>` at all), so it is sent
 * only when `blurLevels` — the viewer's, as the page's `BrowsingLevelProvider` computes them
 * (`signedInViewerBlurLevels`) — leave it unblurred; blurred, or `blurLevels` unknown: `nsfw`.
 * The guard's other input, `showUnprocessed`, only ever unblurs an unrated (`0`) image, which
 * `isBlurredLevel` counts as blurred for every `blurLevels`: withheld, never a wasted download.
 * Their `autoplayGifs` setting is not known either (it changes an animated image's URL:
 * `animated`). Otherwise no request: a preload of a request the page then does not make is a
 * download nobody sees. `not_img`: the slide renders no CDN `<img>`.
 */
export function modelCarouselPreloadRequest({
  image,
  hiDpi,
  retractedMediaViewer,
  blurLevels,
}: {
  image: ModelCarouselImage | undefined;
  hiDpi: boolean | undefined;
  retractedMediaViewer: { isModerator?: boolean } | null | undefined;
  /** The viewer's `ImageGuard2` `blurLevels`; `undefined` when they are not known. */
  blurLevels: number | undefined;
}): ModelCarouselPreload {
  if (!image) return { outcome: 'no_image' };
  const blurred =
    blurLevels === undefined
      ? isImageGuardNsfw(image.nsfwLevel)
      : isBlurredLevel(image.nsfwLevel, blurLevels);
  if (blurred) return { outcome: 'nsfw' };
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
