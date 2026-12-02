import * as z from 'zod';

/**
 * App Store Listings (W13) — P1 asset pipeline schemas + validation.
 *
 * The creator asset-management procs (`app-listings.router`) attach ALREADY-
 * ingested `Image` rows (uploaded through the site's standard media path) to an
 * `AppListing` as its icon / cover / ordered screenshots. Validation mirrors the
 * App Blocks E5 bundle-screenshot caps (count/size/type — see
 * `publish-request.schema.ts` MAX_SCREENSHOTS / MAX_SCREENSHOT_SIZE_BYTES /
 * SCREENSHOT_EXTENSIONS) and ADDS per-kind aspect + minimum-dimension caps a
 * store card/detail needs (square-ish icon, landscape cover).
 *
 * DARK / additive: nothing here is wired to a live read path or UI in P1. The
 * procs are owner/mod-gated behind the App Blocks flag.
 */

/** At most this many screenshots per listing (mirrors E5 MAX_SCREENSHOTS). */
export const MAX_LISTING_SCREENSHOTS = 8;

/** Per-asset byte caps. Screenshots mirror the E5 2 MiB cap; icon tighter, cover looser. */
export const MAX_LISTING_SCREENSHOT_SIZE_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MAX_LISTING_ICON_SIZE_BYTES = 1 * 1024 * 1024; // 1 MiB
export const MAX_LISTING_COVER_SIZE_BYTES = 4 * 1024 * 1024; // 4 MiB

/**
 * A COVER may instead be a short muted loop: an MP4 or WebM, stored and scanned as a
 * `video` Image (the scan pipeline extracts and checks its frames). Icons and
 * screenshots stay still images. Its own byte cap, and a running-time cap, both
 * checked on the stored object at upload and again at attach.
 */
export const LISTING_COVER_VIDEO_ALLOWED_MIME = ['video/mp4', 'video/webm'] as const;
export const MAX_LISTING_COVER_VIDEO_SIZE_BYTES = 8 * 1024 * 1024; // 8 MiB
export const MAX_LISTING_COVER_VIDEO_DURATION_SECONDS = 10;

/**
 * The loosest per-kind byte cap. Bytes above this satisfy NO asset kind, so an
 * upload-time path that does not yet know the kind can reject there — and bound
 * how much it reads back out of the store to measure an upload.
 */
export const MAX_LISTING_ASSET_SIZE_BYTES = Math.max(
  MAX_LISTING_ICON_SIZE_BYTES,
  MAX_LISTING_COVER_SIZE_BYTES,
  MAX_LISTING_SCREENSHOT_SIZE_BYTES
);

/**
 * Aspect (= width / height) + minimum-dimension caps per asset kind:
 *   - icon    — square-ish (a store avatar). Rejects wildly non-square images.
 *   - cover   — landscape hero (roughly 4:3 → 21:9).
 *   - screenshot — a real screen capture in either orientation, loosely bounded.
 */
export const LISTING_ICON_ASPECT_MIN = 0.9;
export const LISTING_ICON_ASPECT_MAX = 1.1;
export const LISTING_ICON_MIN_PX = 128;
export const LISTING_ICON_MAX_PX = 4096;

export const LISTING_COVER_ASPECT_MIN = 1.3; // ~4:3
export const LISTING_COVER_ASPECT_MAX = 2.4; // ~21:9
export const LISTING_COVER_MIN_WIDTH_PX = 640;

export const LISTING_SCREENSHOT_ASPECT_MIN = 0.4;
export const LISTING_SCREENSHOT_ASPECT_MAX = 2.6;
export const LISTING_SCREENSHOT_MIN_PX = 320;

/**
 * Absolute upper bound on EITHER SIDE of any listing asset. A ceiling (the
 * per-kind checks above only enforce MINIMUMS / aspect) that keeps an
 * absurdly-dimensioned image (e.g. 100000×100000) from being stored and rendered
 * as store media. 8192px is comfortably above any real store icon/cover/screenshot.
 *
 * 🔴 It bounds SHAPE, not AREA — do not cite it as the decompression-bomb defence.
 * 8192×8192 is 67 Mpx and passes this check; so does 8192×4000 (33 Mpx). The
 * inline-icon ingest path bounds decoded PIXEL COUNT separately
 * (`INLINE_ICON_MAX_INPUT_PIXELS`, 16.7 Mpx in `listing-meta.service.ts`), which is
 * the metric that threat actually calls for. Bounding area on the upload path is a
 * known gap, not something this constant covers.
 *
 * (8192 is retained because it is the value the OG-pull path already enforced, so
 * this makes the paths agree. It is ~2× a 4K width, not 4× — 4× is the AREA ratio
 * against 4096².)
 */
export const LISTING_ASSET_MAX_DIMENSION_PX = 8192;

/**
 * The ONE expression of the {@link LISTING_ASSET_MAX_DIMENSION_PX} ceiling:
 * returns the house-style rejection text naming the bound and the offending side,
 * or `null` when the image is within it. `subject` is what the message calls the
 * image ("cover", "That image", …).
 *
 * Single-sourced because the bound is applied at more than one layer, and an
 * open-coded copy at each would let them drift: the ingest paths reject early
 * (before the bytes reach `createImage` + the scan pipeline), while
 * {@link validateListingImage} re-applies it at attach, which catches rows the
 * measured ingest paths did not create.
 *
 * 🔴 SCOPE — the attach check is a BACKSTOP, not a chokepoint. Two things it does
 * not cover, so nobody builds on a guarantee that isn't here:
 *   1. The backfill route, in `app-listing-assets.service.ts`, never calls
 *      {@link validateListingImage} at all: `backfillListingAssets` writes the
 *      listing's own rows (`appListingScreenshot.createMany`, `appListing.update`
 *      of `coverId` / `iconId`) with direct `dbWrite` calls, and the
 *      `migrateBlockScreenshots` dep it uses creates the backing `Image` rows at
 *      whatever dimensions the decoder reports.
 *   2. At attach the dimensions are read off the `Image` row, and some creation
 *      paths accept width/height from the client — see
 *      `src/server/utils/stored-image-probe.ts`, which states it outright ("a
 *      CLIENT CLAIM about bytes the server never looked at"); the sibling note in
 *      `services/blocks/measure-uploaded-image.ts` draws the consequence. So for a row
 *      this feature did not measure, the bound is only as honest as the path that
 *      made it.
 */
export function listingAssetTooLargeReason(
  subject: string,
  width: number,
  height: number
): string | null {
  const maxSide = Math.max(width, height);
  if (maxSide <= LISTING_ASSET_MAX_DIMENSION_PX) return null;
  return `${subject} is too large (max ${LISTING_ASSET_MAX_DIMENSION_PX}px per side, got ${maxSide}px)`;
}

/** Only real raster image MIME types (mirrors E5 SCREENSHOT_EXTENSIONS). */
export const LISTING_ASSET_ALLOWED_MIME = ['image/png', 'image/jpeg', 'image/webp'] as const;

/**
 * A decoded container format (sharp's `metadata().format`) → the listing MIME it
 * is stored as, for ingest paths that read the MIME off the DECODED BYTES instead
 * of a client-declared content type. Doubles as the format allowlist for those
 * paths: a format absent here is rejected at ingest.
 */
export const LISTING_ASSET_FORMAT_TO_MIME: Partial<
  Record<string, (typeof LISTING_ASSET_ALLOWED_MIME)[number]>
> = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
};

/**
 * The refusal for an animated listing image (animated WebP / GIF, or an APNG). Every
 * surface that shows listing media renders a still frame, so motion would reach a
 * reviewer and a viewer only as whatever its first frame happens to be — refused at
 * every ingest that reads the bytes, and at attach: on a recorded animated reading,
 * or, for a row with no reading, on a measurement of its stored bytes.
 */
export const LISTING_ANIMATED_IMAGE_REASON =
  "animated images can't be used as listing media — upload a still PNG, JPEG or WebP, or an MP4 or WebM video for an animated cover";

/** Max caption length (a one-line gallery caption, not markdown). */
export const LISTING_SCREENSHOT_CAPTION_MAX = 280;

export type ListingAssetKind = 'icon' | 'cover' | 'screenshot';

/** The subset of an `Image` row the validator inspects (kept pure + DB-free). */
export type ListingImageMeta = {
  /** MediaType — must be `image` (a video/audio asset is rejected). */
  type: string;
  width: number | null | undefined;
  height: number | null | undefined;
  /** Byte size (from `Image.metadata.size`) when known; unbounded when absent. */
  sizeBytes?: number | null;
  /** MIME type (from `Image.mimeType`) when known; unconstrained when absent. */
  mimeType?: string | null;
  /**
   * A `video` row's running time in seconds (`Image.metadata.duration`). Required for
   * a video cover: a video whose length nothing measured is refused, not assumed short.
   */
  durationSeconds?: number | null;
  /**
   * A recorded measurement found more than one frame in the stored bytes. Only `true`
   * refuses HERE; this validator never reads bytes. The attach gate measures a row that
   * recorded no reading itself (`loadValidatedImage`), and refuses it if it cannot.
   */
  animated?: boolean | null;
};

export type ValidateListingImageResult = { ok: true } | { ok: false; reason: string };

export type ValidateListingImageOptions = {
  /**
   * Skip the bounds whose verdict is NOT invariant under transposing width and
   * height, keeping the ones that are. Defaults to `false`; the SERVER never
   * passes it, so enforcement is unchanged.
   *
   * 🔴 This exists for exactly one caller — a CLIENT-side precheck that has only
   * the browser's reading of the file — and it is a narrowing, never a widening:
   * every bound it skips is still applied by the server to the stored bytes, so
   * setting it can only move a rejection later, never let one through.
   *
   * Which bounds are which, and why the split falls where it does. Transposition
   * maps an aspect `a` to `1/a`, so a bound stated over `width / height` — or
   * over one NAMED axis — can flip its verdict, while one stated over
   * `Math.min` / `Math.max` of the pair cannot:
   *
   *   SENSITIVE (skipped)    icon/cover/screenshot aspect bands; the cover's
   *                          minimum WIDTH, which names an axis rather than the
   *                          shorter side.
   *   INVARIANT (kept)       the kind-agnostic per-side ceiling (`Math.max`),
   *                          the icon's minimum and maximum side (`Math.min` /
   *                          `Math.max`), the screenshot's minimum shorter side
   *                          (`Math.min`), and everything above the geometry
   *                          block — type, MIME, byte cap, non-positive dims.
   *
   * The caller needing this is `ListingAssetStep`: `createImageBitmap` in
   * Chromium does not apply EXIF orientation to WEBP, while the server's
   * `probeStoredImage` transposes for orientations 5–8, so for that one
   * container the two sides disagree about which axis is which and only the
   * invariant bounds can be honestly prechecked.
   */
  skipOrientationSensitive?: boolean;
};

/**
 * The per-kind byte-cap refusal, or `null` within the cap (or when the size is unknown). The one
 * statement of that rule and its wording: the validator and the attach gate's own measurement
 * both use it.
 */
export function listingAssetSizeReason(
  kind: ListingAssetKind,
  sizeBytes: number | null | undefined
): string | null {
  const cap = KIND_SIZE_CAP[kind];
  return sizeBytes != null && sizeBytes > cap ? `${kind} is ${sizeBytes} bytes (max ${cap})` : null;
}

const KIND_SIZE_CAP: Record<ListingAssetKind, number> = {
  icon: MAX_LISTING_ICON_SIZE_BYTES,
  cover: MAX_LISTING_COVER_SIZE_BYTES,
  screenshot: MAX_LISTING_SCREENSHOT_SIZE_BYTES,
};

/**
 * Pure per-asset validation: a candidate `Image` must be a raster image of an
 * accepted MIME type, within the byte cap, with known positive dimensions that
 * satisfy the per-kind aspect + minimum-dimension bounds. Returns a structured
 * result (the caller maps `!ok` → a 400) rather than throwing so it's trivially
 * unit-testable. Size/MIME checks are SKIPPED only when the field is absent
 * (an older Image row may not carry `metadata.size` / `mimeType`) — never faked.
 *
 * `opts.skipOrientationSensitive` narrows this to the transposition-invariant
 * subset for a caller that cannot trust which axis is which; see
 * {@link ValidateListingImageOptions}. The server passes no options.
 */
export function validateListingImage(
  meta: ListingImageMeta,
  kind: ListingAssetKind,
  opts?: ValidateListingImageOptions
): ValidateListingImageResult {
  if (meta.type === 'video' && kind === 'cover') {
    const videoReason = listingCoverVideoReason(meta);
    if (videoReason) return { ok: false, reason: videoReason };
    return validateListingGeometry(meta, kind, opts);
  }
  if (meta.type !== 'image') {
    return {
      ok: false,
      reason:
        meta.type === 'video'
          ? `${kind} must be an image — only the cover can be a video`
          : `asset must be an image (got type "${meta.type}")`,
    };
  }
  if (meta.mimeType != null && !LISTING_ASSET_ALLOWED_MIME.includes(meta.mimeType as never)) {
    return {
      ok: false,
      reason: `unsupported image type "${
        meta.mimeType
      }" (allowed: ${LISTING_ASSET_ALLOWED_MIME.join(', ')})`,
    };
  }
  if (meta.animated === true) return { ok: false, reason: LISTING_ANIMATED_IMAGE_REASON };
  const sizeReason = listingAssetSizeReason(kind, meta.sizeBytes);
  if (sizeReason) return { ok: false, reason: sizeReason };
  return validateListingGeometry(meta, kind, opts);
}

/**
 * Why a `video` row cannot be a cover, before its geometry is checked — or `null`.
 * Container, byte size and running time; the geometry rules are the image cover's.
 */
export function listingCoverVideoReason(meta: {
  mimeType?: string | null;
  sizeBytes?: number | null;
  durationSeconds?: number | null;
}): string | null {
  if (meta.mimeType != null && !LISTING_COVER_VIDEO_ALLOWED_MIME.includes(meta.mimeType as never)) {
    return `unsupported cover video type "${
      meta.mimeType
    }" (allowed: ${LISTING_COVER_VIDEO_ALLOWED_MIME.join(', ')})`;
  }
  if (meta.sizeBytes != null && meta.sizeBytes > MAX_LISTING_COVER_VIDEO_SIZE_BYTES) {
    return `cover video is ${meta.sizeBytes} bytes (max ${MAX_LISTING_COVER_VIDEO_SIZE_BYTES})`;
  }
  const duration = meta.durationSeconds;
  if (duration == null || !Number.isFinite(duration) || duration <= 0) {
    return "cover video's length could not be read — upload it again";
  }
  if (duration > MAX_LISTING_COVER_VIDEO_DURATION_SECONDS) {
    return `cover video is ${duration.toFixed(
      1
    )}s long (max ${MAX_LISTING_COVER_VIDEO_DURATION_SECONDS}s)`;
  }
  return null;
}

/** The dimension rules shared by every kind, and by an image or video cover alike. */
function validateListingGeometry(
  meta: ListingImageMeta,
  kind: ListingAssetKind,
  opts?: ValidateListingImageOptions
): ValidateListingImageResult {
  const { width, height } = meta;
  if (!width || !height || width <= 0 || height <= 0) {
    return { ok: false, reason: `${kind} has unknown or non-positive dimensions` };
  }
  // The ceiling applies to every kind validated here (the per-kind rules below are
  // minimums + aspect; only `icon` carries its own, tighter, maximum). Checked at
  // attach as well as at ingest so a row the measured ingest paths did not create
  // is still bounded — see the SCOPE note on `listingAssetTooLargeReason` for what
  // this does NOT cover.
  const tooLarge = listingAssetTooLargeReason(kind, width, height);
  if (tooLarge) return { ok: false, reason: tooLarge };
  const aspect = width / height;
  // See ValidateListingImageOptions: `true` drops exactly the bounds a
  // width/height transposition can flip, and nothing else.
  const axisAware = opts?.skipOrientationSensitive !== true;
  if (kind === 'icon') {
    const minSide = Math.min(width, height);
    const maxSide = Math.max(width, height);
    if (axisAware && (aspect < LISTING_ICON_ASPECT_MIN || aspect > LISTING_ICON_ASPECT_MAX)) {
      return {
        ok: false,
        reason: `icon must be square-ish (aspect ${aspect.toFixed(
          2
        )} outside ${LISTING_ICON_ASPECT_MIN}–${LISTING_ICON_ASPECT_MAX})`,
      };
    }
    if (minSide < LISTING_ICON_MIN_PX) {
      return {
        ok: false,
        reason: `icon must be at least ${LISTING_ICON_MIN_PX}px on its shorter side (got ${minSide}px)`,
      };
    }
    if (maxSide > LISTING_ICON_MAX_PX) {
      return {
        ok: false,
        reason: `icon must be at most ${LISTING_ICON_MAX_PX}px on its longer side (got ${maxSide}px)`,
      };
    }
  } else if (kind === 'cover') {
    if (axisAware && (aspect < LISTING_COVER_ASPECT_MIN || aspect > LISTING_COVER_ASPECT_MAX)) {
      return {
        ok: false,
        reason: `cover must be landscape (aspect ${aspect.toFixed(
          2
        )} outside ${LISTING_COVER_ASPECT_MIN}–${LISTING_COVER_ASPECT_MAX})`,
      };
    }
    // Stated over the WIDTH specifically, not the shorter side, so a transposed
    // reading can flip it either way — orientation-sensitive despite not being an
    // aspect band.
    if (axisAware && width < LISTING_COVER_MIN_WIDTH_PX) {
      return {
        ok: false,
        reason: `cover must be at least ${LISTING_COVER_MIN_WIDTH_PX}px wide (got ${width}px)`,
      };
    }
  } else {
    if (
      axisAware &&
      (aspect < LISTING_SCREENSHOT_ASPECT_MIN || aspect > LISTING_SCREENSHOT_ASPECT_MAX)
    ) {
      return {
        ok: false,
        reason: `screenshot aspect ${aspect.toFixed(
          2
        )} is outside ${LISTING_SCREENSHOT_ASPECT_MIN}–${LISTING_SCREENSHOT_ASPECT_MAX}`,
      };
    }
    if (Math.min(width, height) < LISTING_SCREENSHOT_MIN_PX) {
      return {
        ok: false,
        reason: `screenshot must be at least ${LISTING_SCREENSHOT_MIN_PX}px on its shorter side`,
      };
    }
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// tRPC input schemas (owner/mod-gated creator asset management).
// ---------------------------------------------------------------------------

const listingId = z.string().min(1).max(64);
const imageId = z.number().int().positive();
const caption = z.string().max(LISTING_SCREENSHOT_CAPTION_MAX).nullish();

export const listingAssetsQuerySchema = z.object({ listingId });
export type ListingAssetsQueryInput = z.infer<typeof listingAssetsQuerySchema>;

/** Poll the scan status of freshly-attached asset images (icon/cover/screenshots).
 *  Bounded to the icon + cover + the ≤8 screenshot cap. */
export const assetScanStatusesSchema = z.object({
  imageIds: z
    .array(imageId)
    .min(1)
    .max(MAX_LISTING_SCREENSHOTS + 2),
});
export type AssetScanStatusesInput = z.infer<typeof assetScanStatusesSchema>;

export const setListingIconSchema = z.object({ listingId, imageId });
export type SetListingIconInput = z.infer<typeof setListingIconSchema>;

export const setListingCoverSchema = z.object({ listingId, imageId });
export type SetListingCoverInput = z.infer<typeof setListingCoverSchema>;

/**
 * Set (`imageId`) or clear (`null`) the civitai.red-only icon or cover override. A separate proc
 * rather than a flag on `setIcon` / `setCover`, whose CLI-reachable input shapes stay unchanged.
 */
export const setListingRedMediaSchema = z.object({
  listingId,
  slot: z.enum(['icon', 'cover']),
  imageId: imageId.nullable(),
});
export type SetListingRedMediaInput = z.infer<typeof setListingRedMediaSchema>;

export const addListingScreenshotSchema = z.object({ listingId, imageId, caption });
export type AddListingScreenshotInput = z.infer<typeof addListingScreenshotSchema>;

export const reorderListingScreenshotsSchema = z.object({
  listingId,
  // The full set of the listing's screenshot ids in the desired order.
  orderedIds: z.array(z.string().min(1).max(64)).min(1).max(MAX_LISTING_SCREENSHOTS),
});
export type ReorderListingScreenshotsInput = z.infer<typeof reorderListingScreenshotsSchema>;

export const updateListingScreenshotCaptionSchema = z.object({
  screenshotId: z.string().min(1).max(64),
  caption,
});
export type UpdateListingScreenshotCaptionInput = z.infer<
  typeof updateListingScreenshotCaptionSchema
>;

export const removeListingScreenshotSchema = z.object({ screenshotId: z.string().min(1).max(64) });
export type RemoveListingScreenshotInput = z.infer<typeof removeListingScreenshotSchema>;

export const backfillListingAssetsSchema = z.object({
  // Cap at 50: a single mod tRPC mutation must not run for hours (autogen is
  // sequential with 45s verify-runner timeouts). Re-run the mutation to page.
  limit: z.number().int().min(1).max(50).optional(),
  dryRun: z.boolean().optional(),
});
export type BackfillListingAssetsInput = z.infer<typeof backfillListingAssetsSchema>;

/**
 * The single-listing AUTHORING-CONTEXT read (`appListings.getAuthoringContext`).
 *
 * 🔴 A NEW schema on a NEW proc — no pre-existing input schema is touched. The bounds
 * mirror the rest of the App Blocks surface (`min(1).max(64)`), matching
 * `app-collaborator.schema`'s `appListingId`, so a request-size guard is consistent
 * across routers.
 */
export const appListingAuthoringContextSchema = z.object({
  appListingId: z.string().min(1).max(64),
});
export type AppListingAuthoringContextInput = z.infer<typeof appListingAuthoringContextSchema>;

/** Make an on-site app's source repo public (linked as its listing's Source) or private again. */
export const setAppSourcePublicSchema = z.object({
  appListingId: z.string().min(1).max(64),
  public: z.boolean(),
  /** A moderator's reason for taking the source down (unpublishing an app not theirs). */
  reason: z.string().max(500).optional(),
});
export type SetAppSourcePublicInput = z.infer<typeof setAppSourcePublicSchema>;

/** An app's published source view: the tree, and one file with `path`. */
export const getPublishedSourceSchema = z.object({
  slug: z.string().min(1).max(64),
  path: z.string().min(1).max(1024).optional(),
});
