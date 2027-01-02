import {
  COMMON_IMAGE_WIDTHS,
  edgeMediaOptions,
  getInferredMediaType,
  MAX_EDGE_WIDTH,
  resolveEdgeImageUrl,
  widthSrcSet,
} from '~/client-utils/edge-url';
import { isEdgeUrlPassthrough } from '~/shared/utils/edge-url-passthrough';
import { decideGatedState } from '~/components/Gated/gated-state';
import { imageDetailGateLevel } from '~/components/Image/DetailV2/image-detail-gate';
import { isImageGuardNsfw } from '~/components/ImageGuard/image-guard-level';
import type { MediaType } from '~/shared/utils/prisma/enums';

/**
 * The image page's main media, outside React: the `EdgeMedia` props the detail carousel renders it
 * with, the URL (and `srcset`/`sizes`) its `<img>` requests, and whether the page shows that `<img>` to a
 * viewer at all.
 *
 * It exists for the static shell of `/images/[imageId]`, whose page data
 * (`GET /api/page-data/images/[imageId]`) carries the URL, in a response header, so the shell's
 * inline head script can start the download before the app has loaded. A preload is only worth anything when it asks
 * for the exact bytes the `<img>` will — any other URL is a second download — so every piece here
 * is the one the page itself uses: the carousel spreads `imageDetailMediaProps`, `EdgeMedia` and
 * `EdgeImage` build their request with the `edge-url` functions called below, and the visibility
 * checks are the gate's (`decideGatedState`), the guard's (`isImageGuardNsfw`) and the POI rule
 * `ImageDetail2` applies (`isImageDetailPoiHidden`). Pure and React-free: a server module imports it.
 */

type MainMediaImage = {
  id: number;
  url: string | null;
  name: string | null;
  type: MediaType;
  /** The stored file's pixel size. Only read with `optimized`. */
  width?: number | null;
  height?: number | null;
  mimeType?: string | null;
};

/**
 * `optimized`: the `imageDetailOptimizedMain` flag. Off, the main image is the stored original;
 * on, it is one optimized variant (`imageDetailVariantWidth`) laid out at the original's size.
 */
export type ImageDetailMainMediaOptions = { optimized?: boolean };

/** Below this a source is already small: the original is kept rather than a near-equal variant. */
export const IMAGE_DETAIL_MIN_VARIANT_WIDTH = 450;

/**
 * The width of the optimized variant the main image is served at for a `sourceWidth` px source, or
 * `undefined` to keep the original: the widest `COMMON_IMAGE_WIDTHS` rung that is at most
 * `MAX_EDGE_WIDTH`, at most the source (the cacher upscales rather than refusing, so a wider rung
 * would bill bytes for interpolated pixels) and at least `IMAGE_DETAIL_MIN_VARIANT_WIDTH`.
 *
 * Only a rung, never `MAX_EDGE_WIDTH` itself: the cacher snaps an off-ladder width UP to the next
 * rung, so a request for 1800 is delivered 2200 px wide, and the `w` descriptor that keeps the
 * layout (`imageDetailMediaProps`) must name the delivered pixel width exactly.
 */
export function imageDetailVariantWidth(sourceWidth: number | null | undefined) {
  if (!sourceWidth || !(sourceWidth > 0)) return undefined;
  const ceiling = Math.min(sourceWidth, MAX_EDGE_WIDTH);
  for (let i = COMMON_IMAGE_WIDTHS.length - 1; i >= 0; i--) {
    const rung = COMMON_IMAGE_WIDTHS[i];
    if (rung < IMAGE_DETAIL_MIN_VARIANT_WIDTH) return undefined;
    if (rung <= ceiling) return rung;
  }
  return undefined;
}

/**
 * The variant width to serve `image` at under `optimized`, or `undefined` for the original: not
 * a video or audio (those keep their own paths), not a GIF (the one stored format known to be
 * animated from the row alone), not a URL the edge passes through unresized (its "variant" would
 * be the original file, mislabelled by the `w` descriptor), and only with a known width and height.
 */
function optimizedVariantWidth(
  image: MainMediaImage & { url: string },
  { optimized }: ImageDetailMainMediaOptions
) {
  if (!optimized || image.type !== 'image') return undefined;
  if (image.mimeType === 'image/gif') return undefined;
  if (isEdgeUrlPassthrough(image.url)) return undefined;
  if (!image.width || !image.height) return undefined;
  return imageDetailVariantWidth(image.width);
}

/**
 * The props `ImageDetailCarousel` gives the main media's `EdgeMedia`: the URL-shaping ones and,
 * under `optimized` when a variant applies, the ones that keep the layout.
 *
 * Off (or no variant): exactly the original's props. On: `width` asks for the variant (and, as
 * any width does, the optimized format); `imageProps` carries `srcSet="<that URL> <variantWidth>w"`
 * and `sizes="<image.width>px"` (`widthSrcSet`), so the `<img>` lays out at the source's width, as
 * with the original, and `max-w-full`/`max-h-full` cap it as before; `style.maxWidth: undefined`
 * cancels the inline `maxWidth` `EdgeImage` derives from a `width`, which would beat `max-w-full`
 * and clip the image. If the cacher cannot convert, it serves the original bytes at the variant
 * URL: the `<img>` is then wider than `sizes` (file width × `sizes` / `variantWidth`), still capped
 * by `max-w-full`/`max-h-full`.
 */
export function imageDetailMediaProps(
  image: MainMediaImage & { url: string },
  options: ImageDetailMainMediaOptions = {}
) {
  const isVideo = image.type === 'video';
  const props = {
    src: image.url,
    name: image.name ?? image.id.toString(),
    type: image.type,
    // `anim` and `original` feed the CDN URL — an inactive slide has to
    // request the same URL the active one will, or it warms nothing
    anim: true,
    original: isVideo ? true : undefined,
  };
  const variantWidth = optimizedVariantWidth(image, options);
  if (!variantWidth || !image.width) return props;

  const sized = { ...props, width: variantWidth };
  const { url } = resolveEdgeImageUrl(sized.src, edgeMediaOptions(sized));
  const sizing = widthSrcSet(url, variantWidth, image.width);
  if (!sizing) return props;
  return { ...sized, style: { maxWidth: undefined }, imageProps: sizing };
}

/**
 * The request the carousel's main `<img>` makes for `image` — its `src`, and its `srcSet` and
 * `sizes` when it has them — or `undefined` when its media is not an `<img>` (a video, or audio) or it has no URL.
 * `EdgeMedia` → `EdgeImage` → `useEdgeUrl`, step for step.
 */
export function imageDetailMainImage(
  image: MainMediaImage,
  options: ImageDetailMainMediaOptions = {}
): { url: string; srcSet?: string; sizes?: string } | undefined {
  if (!image.url) return undefined;
  const props = imageDetailMediaProps({ ...image, url: image.url }, options);
  if (getInferredMediaType(props.src, props) !== 'image') return undefined;
  // No `hiDpi`, as the carousel passes none: the only `srcSet` is the variant's own.
  const { url } = resolveEdgeImageUrl(props.src, edgeMediaOptions(props));
  return 'imageProps' in props ? { url, ...props.imageProps } : { url };
}

/** `imageDetailMainImage`'s `src` alone. */
export function imageDetailMainImageUrl(
  image: MainMediaImage,
  options: ImageDetailMainMediaOptions = {}
) {
  return imageDetailMainImage(image, options)?.url;
}

type Viewer = { id: number; isModerator?: boolean | null } | null | undefined;

/** `ImageDetail2` answers NotFound for a POI image to anyone but its owner and moderators. */
export function isImageDetailPoiHidden(
  image: { poi?: boolean | null; user: { id: number } },
  viewer: Viewer
) {
  return !!image.poi && image.user.id !== viewer?.id && !viewer?.isModerator;
}

/**
 * The request (`{ url, srcSet?, sizes? }`) a shell page may preload for its main image:
 * `imageDetailMainImage`, but only when the page will request it for this viewer on its first
 * render — the gate shows the page, the guard shows the media unblurred whatever the viewer's blur
 * settings, and it is not a hidden POI.
 * Otherwise `undefined`: a preload of media the page then hides would be a download nobody sees,
 * and of media the guard blurs, one it should not have made.
 *
 * `forcedBrowsingLevel` is the contest collection's, as the page reads it from the contest details
 * (`useImageContestCollectionDetails`); pass what the page's first render will have, i.e.
 * nothing when those are not in its cache.
 */
export function imageDetailPreloadUrl({
  image,
  viewer,
  forcedBrowsingLevel,
  canViewNsfw,
  optimized,
}: {
  image:
    | (MainMediaImage & { nsfwLevel: number; poi?: boolean | null; user: { id: number } })
    | null
    | undefined;
  viewer: Viewer;
  forcedBrowsingLevel?: number | null;
  canViewNsfw: boolean;
  /** The `imageDetailOptimizedMain` flag, as the page's carousel reads it for this viewer. */
  optimized?: boolean;
}) {
  if (!image) return undefined;
  if (isImageDetailPoiHidden(image, viewer)) return undefined;

  const isOwner = !!viewer && viewer.id === image.user.id;
  const { state } = decideGatedState({
    contentNsfwLevel: imageDetailGateLevel(image, forcedBrowsingLevel),
    bypassRating: isOwner || !!viewer?.isModerator,
    canViewNsfw,
    signedIn: !!viewer,
    // A shell renders the page only once its page data, session included, is adopted.
    sessionLoading: false,
    // Crawlers never get the shell; for one, `false` can only withhold a preload.
    verifiedBot: false,
  });
  if (state !== 'page') return undefined;
  // An NSFW rating leaves it to the viewer's blur settings, which are not known here.
  if (isImageGuardNsfw(image.nsfwLevel)) return undefined;

  return imageDetailMainImage(image, { optimized });
}
