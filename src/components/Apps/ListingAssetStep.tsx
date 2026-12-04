import {
  Alert,
  Badge,
  Button,
  Card,
  FileInput,
  Group,
  Image,
  Loader,
  Stack,
  Text,
} from '@mantine/core';
import {
  IconAlertTriangle,
  IconCheck,
  IconInfoCircle,
  IconPhoto,
  IconRefresh,
  IconSparkles,
  IconTrash,
  IconUpload,
  IconX,
} from '@tabler/icons-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useCFImageUpload } from '~/hooks/useCFImageUpload';
import {
  classifyAttachResult,
  classifyScanStatus,
  nextPollDelay,
  shouldKeepPolling,
  type AssetScanBadge,
  type AttachOutcome,
} from '~/components/Apps/assetPolling';
import {
  appendScreenshotSlot,
  makeScreenshotSlotId,
  patchScreenshotSlot,
  type ScreenshotSlot,
} from '~/components/Apps/screenshotSlots';
import {
  AssetRatingBadge,
  ListingMediaRatingCallout,
  type ListingRatingStage,
} from '~/components/Apps/ListingRatingNotices';
import type { EditAsset, EditRedMedia, EditScreenshot } from '~/components/Apps/offsiteEditConfig';
import {
  listingAssetTooLargeReason,
  validateListingImage,
  type ListingAssetKind,
} from '~/server/schema/blocks/app-listing.schema';
import type { OffsiteContentRating } from '~/server/schema/blocks/offsite-listing.schema';
import { RED_SLOTS_UNAVAILABLE_MESSAGE } from '~/shared/constants/listing-media-split.constants';
import { ratingFloorAssets } from '~/shared/utils/listing-media-split';
import {
  MATURE_STORE_HOST,
  SFW_STORE_HOST,
  type ListingAssetLevels,
  type ListingRatingDisplayAsset,
} from '~/shared/utils/listing-rating-display';
import { showErrorNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';
import { sniffImageFormat } from '~/shared/utils/image-magic-bytes';

/**
 * App Store Listings (W13) — the reusable listing ASSET step (icon / cover / ≥1
 * screenshot), shared by the CREATE wizard (`ExternalSubmitForm`) and the EDIT
 * wizard (`ExternalListingEditForm`). It operates on ANY `listingId` the caller
 * owns — a fresh draft (create), the listing itself (draft/pending edit), or a
 * SHADOW revision (approved edit) — via the owner-gated P1 asset procs
 * (`persistAssetImage`/`ingestAssetFromUrl` + `setIcon`/`setCover`/`addScreenshot`/
 * `removeScreenshot`), with per-asset scan-status polling. Each asset mutates
 * IMMEDIATELY (eager), so the wizard's primary action only commits the scalar
 * patch (+ submits the revision for an approved edit).
 *
 * EDIT mode prefills `initial` assets (rendered as already-attached, with a
 * thumbnail, replaceable — and screenshots removable when `allowRemove`).
 */

/**
 * Server-suggested image URLs from the URL's page metadata (cover = og:image, icon =
 * favicon/apple-touch). `iconDataUri` is a DISTINCT channel: an inline `data:image/...`
 * favicon the https-only URL path can't fetch — accepted through a separate server
 * ingest that rasterizes it to PNG (never stores raw SVG). Preferred order for the icon
 * slot: an https `iconImageUrl` first, else the inline `iconDataUri`.
 */
export type MetaSuggestions = {
  coverImageUrl?: string;
  iconImageUrl?: string;
  iconDataUri?: string;
};

/**
 * ALIASED to the server's kind union rather than respelled, because this value is
 * now handed to the server's own per-kind validator (`uploadAndPersist`): if the
 * two ever diverge the compiler says so here, instead of a kind silently missing
 * its bounds at the picker.
 */
type AssetKind = ListingAssetKind;

/** Per-asset attach lifecycle (see the create wizard's doc for the full state map). */
export type AssetStatus = 'idle' | 'working' | 'scanning' | 'attached' | 'timeout' | 'error';
export type AssetState = {
  status: AssetStatus;
  imageId: number | null;
  message: string | null;
  /** An edge-resolved preview URL for an already-attached (prefilled) asset. */
  previewUrl?: string | null;
  /** `previewUrl` is a video (a video cover): the preview renders a playable `<video>`. */
  previewIsVideo?: boolean;
  /**
   * Per-asset SCAN badge, independent of `status`. The image is STORED
   * (`status: 'attached'`) immediately now — even mid-scan — so the submit floor
   * (icon+cover attached) is met right away; this drives a separate badge:
   * `scanning` → `scanned` / `blocked`. Undefined ⇒ no badge (prefilled asset).
   */
  scan?: AssetScanBadge | null;
};

export const emptyAsset: AssetState = { status: 'idle', imageId: null, message: null };

/**
 * The attach keys of the two civitai.red override slots. Each is uploaded and validated as the
 * asset it stands in for (an icon, a cover) through the same path as the regular slots; only the
 * attach call differs (`setRedMedia` instead of `setIcon` / `setCover`).
 */
const RED_SLOT_KEYS = { icon: 'red-icon', cover: 'red-cover' } as const;

/** Which override slot an attach key fills, or `null` for every other asset. */
function redSlotOfKey(key: string): 'icon' | 'cover' | null {
  if (key === RED_SLOT_KEYS.icon) return 'icon';
  if (key === RED_SLOT_KEYS.cover) return 'cover';
  return null;
}

/** What the civitai.red section tells the author about the two override slots. */
export const RED_MEDIA_NOTE = `These images show only on ${MATURE_STORE_HOST}, in place of the icon and cover above, and may be mature. ${SFW_STORE_HOST} always shows the regular icon and cover. Both are optional: an empty slot shows the regular image on ${MATURE_STORE_HOST} too.`;

function assetLevelsByImageId(view: ListingAssetLevels): Map<number, number | null> {
  const byId = new Map<number, number | null>();
  if (view.iconId != null) byId.set(view.iconId, view.iconNsfwLevel);
  if (view.coverId != null) byId.set(view.coverId, view.coverNsfwLevel);
  for (const s of view.screenshots) if (s.imageId != null) byId.set(s.imageId, s.nsfwLevel);
  if (view.redIconId != null) byId.set(view.redIconId, view.redIconNsfwLevel ?? null);
  if (view.redCoverId != null) byId.set(view.redCoverId, view.redCoverNsfwLevel ?? null);
  return byId;
}

/** Seed an icon/cover AssetState from an edit-prefill asset (attached iff it has an imageId). */
function assetFromInitial(a: EditAsset | undefined): AssetState {
  if (!a || a.imageId == null) return emptyAsset;
  // A prefilled asset was already scan-clean when the listing was saved — no badge.
  return {
    status: 'attached',
    imageId: a.imageId,
    message: null,
    previewUrl: a.videoUrl ?? a.url,
    previewIsVideo: !!a.videoUrl,
    scan: null,
  };
}

/**
 * Merge a next icon/cover AssetState onto the previous one, PRESERVING the live
 * preview thumbnail across lifecycle transitions. The lifecycle helpers (drive,
 * retryAttach) apply state objects that don't carry a `previewUrl`; without this
 * the freshly-uploaded thumbnail would vanish the instant the scan lands. A
 * `previewUrl` of `undefined` means "leave the preview alone"; an explicit value
 * (a string, or `null` to clear on cancel) replaces it.
 */
function mergePreview(prev: AssetState, next: AssetState): AssetState {
  if (next.previewUrl !== undefined) return next;
  return { ...next, previewUrl: prev.previewUrl, previewIsVideo: prev.previewIsVideo };
}

/**
 * Read the pixel dimensions of an image File as the BROWSER presents them (the
 * attach proc rejects zero/unknown).
 *
 * 🔴 "As the browser presents them" is not the same as the server's pair for every
 * container, and the prechecks in `uploadAndPersist` are split along exactly that
 * line. Measured on Chromium 149:
 *
 *   JPEG, PNG  the browser applies EXIF orientation, and so does the server
 *              (`probeStoredImage` transposes for orientations 5–8) — the two
 *              agree on BOTH AXES, not merely on `Math.max`.
 *   WEBP       the browser does NOT apply it. An EXIF-oriented WebP stored 640×1280
 *              reads 640×1280 here and 1280×640 on the server. The axes are
 *              transposed relative to each other, so any bound naming an axis (an
 *              aspect band, the cover's minimum width) gets the OPPOSITE verdict.
 *
 * `imageOrientation: 'from-image'` is the spec default and is passed explicitly to
 * state the intent, but it does NOT buy the agreement: in this Chromium the option
 * is inert for WebP — `'from-image'`, `'none'` and no options all return the stored
 * pair — which is why `uploadAndPersist` sniffs the container instead of trusting
 * it. WebP is offered by the file inputs' own `accept`, so this is a live path.
 */
async function readImageDimensions(file: File): Promise<{ width: number; height: number }> {
  const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  try {
    return { width: bitmap.width, height: bitmap.height };
  } finally {
    bitmap.close();
  }
}

/**
 * `video/mp4` / `video/webm` when the file's first bytes are that container's signature, else
 * null — via the shared `sniffImageFormat`, the check the server applies to the stored object.
 */
async function sniffVideoContainer(file: File): Promise<'video/mp4' | 'video/webm' | null> {
  const header = new Uint8Array(await file.slice(0, 256).arrayBuffer());
  const format = sniffImageFormat(header, {
    formats: ['mp4', 'webm'] as const,
    pngSignature: 'full',
  });
  return format === 'mp4' ? 'video/mp4' : format === 'webm' ? 'video/webm' : null;
}

/** `RIFF` at offset 0 and `WEBP` at offset 8 — the WebP container's signature. */
const WEBP_RIFF = [0x52, 0x49, 0x46, 0x46];
const WEBP_FORM = [0x57, 0x45, 0x42, 0x50];

/**
 * Is this file a WEBP, judged from its own first bytes?
 *
 * 🔴 Deliberately NOT `file.type`. That is derived from the file NAME, which is
 * precisely why the MIME check is left server-only a few lines below — and a
 * mislabelled file is the case this has to get right: reading `.png` off a WebP
 * would re-enable the axis-sensitive bounds on the one container whose axes this
 * side cannot trust, which is the over-strict failure being fixed. The bytes are
 * the thing the server's decoder will also go on.
 *
 * Reads the first 12 bytes only (`File.slice` is a view; nothing else is pulled
 * into memory). A file too short to hold a signature is not a WebP — and is not a
 * decodable image either, so `createImageBitmap` has already thrown for it.
 */
async function isWebpContainer(file: File): Promise<boolean> {
  const header = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  if (header.length < 12) return false;
  return (
    WEBP_RIFF.every((b, i) => header[i] === b) && WEBP_FORM.every((b, i) => header[8 + i] === b)
  );
}

export function ListingAssetStep({
  listingId,
  contentRating,
  suggestions,
  initial,
  header,
  footer,
  allowRemove = false,
  onAssetMutated,
  onScanSettled,
  onCompletenessChange,
  onRepull,
  repullLoading = false,
  rating,
  redMedia,
}: {
  listingId: string;
  contentRating: OffsiteContentRating;
  suggestions: MetaSuggestions;
  /** Prefill (EDIT mode): current icon/cover/screenshots shown as already-attached. */
  initial?: { icon: EditAsset; cover: EditAsset; screenshots: EditScreenshot[] };
  /** Optional content above the asset rows (create shows a "draft created" alert). */
  header?: ReactNode;
  /** Optional content below the completeness alert (create shows a "view submissions" cta). */
  footer?: ReactNode;
  /** Enable removing screenshots (edit mode) via the owner-gated removeScreenshot proc. */
  allowRemove?: boolean;
  /** Called after any successful asset mutation (attach / remove) — edit mode uses
   *  it to know a revision has diverged from the live listing. */
  onAssetMutated?: () => void;
  /** Called whenever the floor/completeness state changes so a caller can gate a
   *  submit button. `meetsFloor` = icon+cover attached (the publish floor);
   *  `complete` = also has ≥1 screenshot (advisory). */
  onCompletenessChange?: (state: { meetsFloor: boolean; complete: boolean }) => void;
  /** Re-pull the OG metadata from the app's URL (the shared autofill hook's `repull`).
   *  When provided, renders a step-level "Re-pull from site" button that refreshes the
   *  icon/cover suggestion tiles — the manual retry that replaces the removed URL-step
   *  button. Omit to hide it. */
  onRepull?: () => void;
  /** True while a `onRepull()` fetch is in flight (drives the button spinner). */
  repullLoading?: boolean;
  /** Called once when a freshly-attached asset's scan reaches a terminal state (scanned or blocked). */
  onScanSettled?: () => void;
  /**
   * Enables the per-asset rating badges and the "imagery raised your rating" callout.
   * `assets` is the `appListings.getAssets` read of THIS `listingId`; levels are matched
   * to the slots by image id, so a slot the read has not caught up with shows no badge.
   */
  rating?: {
    declaredRating: string | null;
    listingRating: string | null;
    stage: ListingRatingStage;
    assets: ListingAssetLevels;
    /**
     * A moderator split the live listing's media, so only its civitai.com-eligible images floor
     * the rating (`ratingFloorAssets`) — the civitai.red overrides among them never do.
     */
    mediaSplit?: boolean;
  } | null;
  /**
   * The civitai.red icon / cover override slots of THIS `listingId` (the editor's prefill read).
   * Omitted: no civitai.red section (the create wizard). `available: false`: the section shows
   * why the slots cannot be set here instead of a picker.
   *
   * 🔴 The previews are shown PLAINLY, like this step's screenshots and regular icon / cover:
   * this is the author's own editor, showing the author's own uploads, and none of those go
   * through the viewer's browsing-level guard here either.
   */
  redMedia?: EditRedMedia | null;
}) {
  const { uploadToCF } = useCFImageUpload();
  const [icon, setIcon] = useState<AssetState>(() => assetFromInitial(initial?.icon));
  const [cover, setCover] = useState<AssetState>(() => assetFromInitial(initial?.cover));
  const [redIcon, setRedIcon] = useState<AssetState>(() => assetFromInitial(redMedia?.icon));
  const [redCover, setRedCover] = useState<AssetState>(() => assetFromInitial(redMedia?.cover));
  const [screenshots, setScreenshots] = useState<ScreenshotSlot[]>(() =>
    (initial?.screenshots ?? [])
      .filter((s) => s.imageId != null)
      .map((s) => ({
        id: `pre_${s.id}`,
        status: 'attached' as const,
        imageId: s.imageId,
        message: null,
      }))
  );
  const screenshotIdRef = useRef(0);
  // Slot id → { rowId (AppListingScreenshot.id, for removal), previewUrl }. Kept
  // OUTSIDE the ScreenshotSlot (shared pure type) so the batch-slot helpers stay
  // narrow; seeded from the prefill and filled from addScreenshot's return.
  const [screenshotMeta, setScreenshotMeta] = useState<
    Record<string, { rowId: string | null; previewUrl: string | null }>
  >(() => {
    const seed: Record<string, { rowId: string | null; previewUrl: string | null }> = {};
    for (const s of initial?.screenshots ?? []) {
      if (s.imageId != null) seed[`pre_${s.id}`] = { rowId: s.id, previewUrl: s.url };
    }
    return seed;
  });

  const utils = trpc.useUtils();
  const persistMutation = trpc.appListings.persistAssetImage.useMutation();
  const ingestMutation = trpc.appListings.ingestAssetFromUrl.useMutation();
  const ingestDataUriMutation = trpc.appListings.ingestAssetFromDataUri.useMutation();
  const setIconMutation = trpc.appListings.setIcon.useMutation();
  const setCoverMutation = trpc.appListings.setCover.useMutation();
  const addScreenshotMutation = trpc.appListings.addScreenshot.useMutation();
  const removeScreenshotMutation = trpc.appListings.removeScreenshot.useMutation();
  const setRedMediaMutation = trpc.appListings.setRedMedia.useMutation();

  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  // SEPARATE timer map for the per-asset SCAN poll (distinct from the attach timer).
  // The attach commits in one call now (the id is stored even mid-scan), so this poll
  // only updates the scan badge and never re-attaches.
  const scanTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const epochsRef = useRef<Map<string, number>>(new Map());
  // Slot key → the AppListingScreenshot row id returned by addScreenshot (so a
  // freshly-added screenshot is also removable). Prefilled rows use screenshotMeta.
  const rowIdRef = useRef<Map<string, string>>(new Map());
  // Slot key → the LOCAL object URL (URL.createObjectURL) we minted so the user
  // sees the image they uploaded THROUGH the scan. ONLY object URLs live here
  // (prefill/suggestion URLs never do), so revoking any value here is always safe
  // and never touches a non-object URL. Revoked on replace/remove/cancel/unmount.
  const objectUrlsRef = useRef<Map<string, string>>(new Map());

  // Adopt a fresh object URL for a key, revoking any prior object URL it held (a
  // REPLACE must not leak the previous blob).
  function setObjectUrl(key: string, url: string) {
    const prev = objectUrlsRef.current.get(key);
    if (prev && prev !== url) URL.revokeObjectURL(prev);
    objectUrlsRef.current.set(key, url);
  }
  function revokeObjectUrl(key: string) {
    const prev = objectUrlsRef.current.get(key);
    if (prev) URL.revokeObjectURL(prev);
    objectUrlsRef.current.delete(key);
  }

  // Preserving appliers for icon/cover: keep the live preview thumbnail across the
  // working→scanning→attached transitions (see mergePreview).
  const applyIcon = (s: AssetState) => setIcon((prev) => mergePreview(prev, s));
  const applyCover = (s: AssetState) => setCover((prev) => mergePreview(prev, s));
  const applyRedIcon = (s: AssetState) => setRedIcon((prev) => mergePreview(prev, s));
  const applyRedCover = (s: AssetState) => setRedCover((prev) => mergePreview(prev, s));

  function clearTimer(key: string) {
    const t = timersRef.current.get(key);
    if (t !== undefined) {
      clearTimeout(t);
      timersRef.current.delete(key);
    }
    // A replace / cancel / attach-restart must also stop any in-flight SCAN poll for
    // this key so a stale poll can't flip the badge on the new upload.
    const st = scanTimersRef.current.get(key);
    if (st !== undefined) {
      clearTimeout(st);
      scanTimersRef.current.delete(key);
    }
  }
  function bumpEpoch(key: string): number {
    const next = (epochsRef.current.get(key) ?? 0) + 1;
    epochsRef.current.set(key, next);
    return next;
  }
  function isCurrentEpoch(key: string, epoch: number): boolean {
    return (epochsRef.current.get(key) ?? 0) === epoch;
  }

  useEffect(() => {
    const timers = timersRef.current;
    const scanTimers = scanTimersRef.current;
    const urls = objectUrlsRef.current;
    return () => {
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
      for (const t of scanTimers.values()) clearTimeout(t);
      scanTimers.clear();
      for (const u of urls.values()) URL.revokeObjectURL(u);
      urls.clear();
    };
  }, []);

  // Poll `getAssetScanStatuses` until a freshly-attached (but still-scanning) asset's
  // scan lands. Updates only the per-asset SCAN badge (`scanning` → `scanned` /
  // `blocked`); the asset is already `status: 'attached'` so the submit floor is
  // unaffected. Epoch-guarded so a replace/cancel mid-scan drops a resolving poll;
  // budget-bounded (reusing the attach backoff) — on budget-out the badge simply
  // stays `scanning` (a stuck scan is rare and the go-live gate is the real safety net).
  async function driveScan(
    key: string,
    imageId: number,
    attempt: number,
    epoch: number,
    applyScan: (scan: AssetScanBadge) => void
  ) {
    let badge: AssetScanBadge;
    try {
      const res = await utils.appListings.getAssetScanStatuses.fetch({ imageIds: [imageId] });
      badge = classifyScanStatus(res.statuses.find((s) => s.imageId === imageId)?.status);
    } catch {
      // A transient query failure is not terminal — keep polling.
      badge = 'scanning';
    }
    if (!isCurrentEpoch(key, epoch)) return;
    if (badge === 'scanned' || badge === 'blocked') {
      const st = scanTimersRef.current.get(key);
      if (st !== undefined) {
        clearTimeout(st);
        scanTimersRef.current.delete(key);
      }
      applyScan(badge);
      onScanSettled?.();
      return;
    }
    applyScan('scanning');
    const delayMs = nextPollDelay(attempt);
    if (delayMs === null) return; // budget exhausted — leave the "scanning" badge.
    const timer = setTimeout(() => {
      void driveScan(key, imageId, attempt + 1, epoch, applyScan);
    }, delayMs);
    scanTimersRef.current.set(key, timer);
  }

  async function uploadAndPersist(file: File, kind: AssetKind): Promise<number> {
    // A short MP4/WebM is accepted as the COVER only, judged from the file's own first bytes (the
    // same signature check the server applies to the stored object). The server measures the
    // container, size, running time and geometry; nothing is prechecked here.
    const video = await sniffVideoContainer(file);
    if (video) {
      if (kind !== 'cover')
        throw new Error(`Only the cover can be a video — upload a still image.`);
      const result = await uploadToCF(file);
      const { imageId } = await persistMutation.mutateAsync({
        url: result.id,
        name: file.name,
        mimeType: video,
        sizeBytes: file.size,
      });
      return imageId;
    }
    const { width, height } = await readImageDimensions(file);
    // Fail fast, BEFORE a byte leaves the browser. The dimensions are already in
    // hand here, but every rule expressed over them lives further down the wire, so
    // without this mirror the author waits out a full upload to be told something
    // that was knowable from the file picker.
    //
    // TWO checks, applied in the order the SERVER reaches them, so the author is
    // shown the message that would actually have landed:
    //   1. the kind-AGNOSTIC per-side ceiling, which `persistAssetImage` applies to
    //      the measured bytes as soon as the upload completes ("That image …");
    //   2. the per-KIND geometry rules (aspect + minimum sides + the icon's own,
    //      tighter, maximum), which the attach procs apply one step later via
    //      `validateListingImage` ("icon must be …").
    // An image failing (1) never reaches (2) — here or on the server — so the
    // ordering is what keeps the two messages from swapping places.
    //
    // 🔴 A UX MIRROR, NOT THE ENFORCEMENT POINT. The server re-derives the pair from
    // the STORED BYTES (`measureListingAssetUpload`) and re-applies both; anything
    // decided here is a client claim. Deleting either check costs a wasted upload,
    // never a bypass, and nothing downstream may become conditional on it running.
    //
    // Both predicates are IMPORTED, never restated: a vendored copy of a bound is
    // exactly what goes stale and starts refusing valid input (civitai/cli#270).
    //
    // 🔴 How much of (2) may be evaluated here depends on the CONTAINER, because
    // that decides whether this side and the server agree about which axis is which
    // — see `readImageDimensions` for the measurement. For JPEG and PNG both apply
    // EXIF orientation and agree on both axes, so every bound is fair game. For
    // WEBP the browser does not, so the pair arrives transposed relative to the
    // server's and any bound naming an axis would be evaluated against the wrong
    // one: an EXIF-rotated WebP cover the server stores happily (aspect 2.00) reads
    // as 0.50 here, i.e. EVERY such cover would be refused at the picker. So for
    // WebP the axis-sensitive bounds are skipped and left to the server, and only
    // the transposition-INVARIANT ones — which a quarter-turn cannot change — are
    // prechecked. Skipping restores a late rejection; refusing something the server
    // would accept is the failure that has no recovery.
    const tooLarge = listingAssetTooLargeReason('That image', width, height);
    if (tooLarge) throw new Error(`${tooLarge}.`);
    // `validateListingImage` is handed only what this side knows FAITHFULLY; it
    // skips `sizeBytes` / `mimeType` when absent, and both are omitted on purpose:
    //   • `mimeType` — `file.type` comes from the file NAME, while the server reads
    //     the DECODED container format. A mislabelled extension (or an empty
    //     `file.type`) would refuse an image the server accepts, and refusing valid
    //     input at the picker is worse than the wasted upload this is fixing.
    //   • `sizeBytes` — the byte caps are split across two server gates (a 4 MiB
    //     ceiling at persist, the per-kind cap at attach), so one verdict here would
    //     name the wrong gate for files above the ceiling. Left server-side whole.
    // `type` is not a claim: `createImageBitmap` has already thrown above for
    // anything that is not a decodable image.
    const perKind = validateListingImage({ type: 'image', width, height }, kind, {
      skipOrientationSensitive: await isWebpContainer(file),
    });
    // No trailing period — the attach proc surfaces `reason` verbatim, and this has
    // to read identically wherever the rejection lands.
    if (!perKind.ok) throw new Error(perKind.reason);
    const result = await uploadToCF(file);
    const { imageId } = await persistMutation.mutateAsync({
      url: result.id,
      name: file.name,
      width,
      height,
      mimeType: file.type || undefined,
      sizeBytes: file.size,
    });
    return imageId;
  }

  async function attachOnce(key: string, kind: AssetKind, imageId: number): Promise<AttachOutcome> {
    try {
      let res: { status: 'pending' | 'attached'; id?: string; scanPending?: boolean };
      const redSlot = redSlotOfKey(key);
      if (redSlot) {
        const red = await setRedMediaMutation.mutateAsync({ listingId, slot: redSlot, imageId });
        // Type narrowing only: a call with an image id never resolves `cleared`.
        if (red.status === 'cleared') throw new Error(`The ${redSlot} was not attached.`);
        res = red;
      } else if (kind === 'icon') {
        res = await setIconMutation.mutateAsync({ listingId, imageId });
      } else if (kind === 'cover') {
        res = await setCoverMutation.mutateAsync({ listingId, imageId });
      } else {
        res = await addScreenshotMutation.mutateAsync({ listingId, imageId });
        // Capture the row id so a freshly-added screenshot is also removable — only
        // present once the attach ACTUALLY happened (status 'attached'); a 'pending'
        // result has no row yet.
        if (res && res.status === 'attached' && typeof res.id === 'string') {
          rowIdRef.current.set(key, res.id);
        }
      }
      // Decide retriable-vs-terminal off the mutation's resolved `status`, NOT prose.
      // A 'pending' result → scanning (keep polling); 'attached' → done. (See
      // assetPolling.classifyAttachResult — pending is no longer an error.)
      return classifyAttachResult({ result: res });
    } catch (err) {
      // A THROWN error is terminal (not-found / blocked / bad-format). The message
      // is passed through for DISPLAY only.
      return classifyAttachResult({ error: { message: (err as Error).message } });
    }
  }

  async function drive(
    key: string,
    kind: AssetKind,
    imageId: number,
    attempt: number,
    epoch: number,
    apply: (s: AssetState) => void
  ) {
    const outcome = await attachOnce(key, kind, imageId);
    // 🔴 Sub-ms race: `attachOnce` has ALREADY committed the server row (e.g.
    // `addListingScreenshot`) by the time we reach here. If a cancel/replace bumped
    // the epoch during the await, we drop the outcome CLIENT-side (below) but the
    // server row persists — a benign orphan that simply RE-APPEARS on reload
    // (`getListingAssets` reads it) and is healed by mod curation / re-review. The
    // common case — cancel BEFORE attach commits — leaves only an unattached Image.
    if (!isCurrentEpoch(key, epoch)) return;
    if (outcome.kind === 'attached') {
      clearTimer(key);
      // The id is STORED now (even mid-scan). Mark it attached (so the submit floor
      // is met) and seed the scan badge: `scanning` while the scan is in-flight (then
      // poll it to `scanned` / `blocked`), else `scanned` immediately.
      const scan: AssetScanBadge = outcome.scanPending ? 'scanning' : 'scanned';
      apply({ status: 'attached', imageId, message: null, scan });
      // Promote a captured row id into screenshotMeta so the Remove button appears.
      const rowId = rowIdRef.current.get(key);
      if (rowId) {
        setScreenshotMeta((prev) => ({
          ...prev,
          [key]: { rowId, previewUrl: prev[key]?.previewUrl ?? null },
        }));
      }
      onAssetMutated?.();
      // Kick off the scan-status poll only while the scan is still in-flight. Updates
      // just the badge; never re-attaches. Epoch-guarded so a replace/cancel drops it.
      if (outcome.scanPending) {
        const applyScan = (s: AssetScanBadge) =>
          apply({ status: 'attached', imageId, message: null, scan: s });
        void driveScan(key, imageId, 0, epoch, applyScan);
      }
      return;
    }
    if (outcome.kind === 'error') {
      clearTimer(key);
      apply({ status: 'error', imageId, message: outcome.message });
      return;
    }
    const decision = shouldKeepPolling(outcome, attempt);
    if (!decision.keep) {
      clearTimer(key);
      apply({ status: 'timeout', imageId, message: 'Still scanning — Retry in a moment.' });
      return;
    }
    apply({ status: 'scanning', imageId, message: null });
    const timer = setTimeout(() => {
      void drive(key, kind, imageId, attempt + 1, epoch, apply);
    }, decision.delayMs);
    timersRef.current.set(key, timer);
  }

  async function startAttach(
    key: string,
    kind: AssetKind,
    file: File | null,
    apply: (s: AssetState) => void
  ) {
    if (!file) return;
    clearTimer(key);
    const epoch = bumpEpoch(key);
    // Seed a LOCAL preview immediately so the user SEES the image they uploaded
    // while it scans (whole working→scanning→attached lifecycle, not just attached).
    // setObjectUrl revokes any prior blob for this key (a replace mid-scan).
    const previewUrl = URL.createObjectURL(file);
    setObjectUrl(key, previewUrl);
    if (kind === 'screenshot') {
      setScreenshotMeta((prev) => ({
        ...prev,
        [key]: { rowId: prev[key]?.rowId ?? null, previewUrl },
      }));
      apply({ status: 'working', imageId: null, message: null });
    } else {
      apply({
        status: 'working',
        imageId: null,
        message: null,
        previewUrl,
        // Display only: the upload path decides from the file's bytes, not its type.
        previewIsVideo: file.type.startsWith('video/'),
      });
    }
    try {
      const imageId = await uploadAndPersist(file, kind);
      if (!isCurrentEpoch(key, epoch)) return;
      await drive(key, kind, imageId, 0, epoch, apply);
    } catch (err) {
      if (!isCurrentEpoch(key, epoch)) return;
      clearTimer(key);
      apply({ status: 'error', imageId: null, message: (err as Error).message });
      showErrorNotification({ title: `Could not add ${kind}`, error: err as Error });
    }
  }

  async function acceptSuggestion(
    key: string,
    kind: 'icon' | 'cover',
    url: string,
    apply: (s: AssetState) => void
  ) {
    clearTimer(key);
    const epoch = bumpEpoch(key);
    // The suggestion URL is itself a usable preview — show it through the scan.
    // It's NOT an object URL, so drop any prior blob for this key (never track it).
    revokeObjectUrl(key);
    apply({ status: 'working', imageId: null, message: null, previewUrl: url });
    try {
      const { imageId } = await ingestMutation.mutateAsync({ url, kind });
      if (!isCurrentEpoch(key, epoch)) return;
      await drive(key, kind, imageId, 0, epoch, apply);
    } catch (err) {
      if (!isCurrentEpoch(key, epoch)) return;
      clearTimer(key);
      apply({ status: 'error', imageId: null, message: (err as Error).message });
      showErrorNotification({ title: `Could not import ${kind}`, error: err as Error });
    }
  }

  /**
   * Accept an inline `data:image/...` icon suggestion (radio.civitai.com's favicon).
   * Distinct from `acceptSuggestion`: the server DECODES + RASTERIZES the data URI to
   * PNG (never storing raw SVG) via `ingestAssetFromDataUri`, then it flows through the
   * SAME attach + scan-poll path as any other icon. The data URI is itself a usable
   * preview (a browser renders it in an `<img>` — no HTML injection), shown through the
   * scan. Only ever an icon.
   */
  async function acceptDataUriSuggestion(
    key: string,
    dataUri: string,
    apply: (s: AssetState) => void
  ) {
    clearTimer(key);
    const epoch = bumpEpoch(key);
    // The data URI renders as a preview in an <img>; it's NOT an object URL, so drop
    // any prior blob for this key (never track it).
    revokeObjectUrl(key);
    apply({ status: 'working', imageId: null, message: null, previewUrl: dataUri });
    try {
      const { imageId } = await ingestDataUriMutation.mutateAsync({ dataUri, kind: 'icon' });
      if (!isCurrentEpoch(key, epoch)) return;
      await drive(key, 'icon', imageId, 0, epoch, apply);
    } catch (err) {
      if (!isCurrentEpoch(key, epoch)) return;
      clearTimer(key);
      apply({ status: 'error', imageId: null, message: (err as Error).message });
      showErrorNotification({ title: 'Could not import icon', error: err as Error });
    }
  }

  async function retryAttach(
    key: string,
    kind: AssetKind,
    imageId: number,
    apply: (s: AssetState) => void
  ) {
    clearTimer(key);
    const epoch = bumpEpoch(key);
    apply({ status: 'working', imageId, message: null });
    await drive(key, kind, imageId, 0, epoch, apply);
  }

  async function handleScreenshots(files: File[]) {
    for (const file of files) {
      const id = makeScreenshotSlotId(screenshotIdRef.current++);
      setScreenshots((prev) => appendScreenshotSlot(prev, id));
      await startAttach(id, 'screenshot', file, (s) =>
        setScreenshots((prev) => patchScreenshotSlot(prev, id, s))
      );
    }
  }

  function retryScreenshot(id: string) {
    const state = screenshots.find((s) => s.id === id);
    if (!state || state.imageId == null) return;
    void retryAttach(id, 'screenshot', state.imageId, (s) =>
      setScreenshots((prev) => patchScreenshotSlot(prev, id, s))
    );
  }

  function dropScreenshotSlot(id: string) {
    setScreenshots((prev) => prev.filter((s) => s.id !== id));
    setScreenshotMeta((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    rowIdRef.current.delete(id);
    revokeObjectUrl(id);
  }

  async function removeScreenshot(id: string) {
    const rowId = screenshotMeta[id]?.rowId ?? rowIdRef.current.get(id) ?? null;
    // Optimistically drop the slot; if the server delete fails, surface it and
    // restore is not needed (the row still exists — a reload re-shows it).
    clearTimer(id);
    if (rowId) {
      try {
        await removeScreenshotMutation.mutateAsync({ screenshotId: rowId });
      } catch (err) {
        showErrorNotification({ title: 'Could not remove screenshot', error: err as Error });
        return;
      }
    }
    dropScreenshotSlot(id);
    onAssetMutated?.();
  }

  /**
   * Cancel a screenshot that never attached (working/scanning/error/timeout — no
   * server row). Invalidate any in-flight poll (clearTimer + bumpEpoch so the
   * isCurrentEpoch guard drops a resolving drive), drop the slot, and revoke its
   * blob. NO server call in the common case: nothing was attached; a persisted-but-
   * unattached Image row is a harmless orphan. EXCEPTION — in the sub-ms window where
   * an attach committed the server SCREENSHOT row just before this epoch bump, that
   * row persists and re-appears on reload (still benign — see the race note in
   * `drive`). Always allowed — cancelling your own in-flight upload is never gated by
   * allowRemove.
   */
  function cancelScreenshot(id: string) {
    clearTimer(id);
    bumpEpoch(id);
    dropScreenshotSlot(id);
  }

  /**
   * Clear a civitai.red override slot on the server (`setRedMedia` with no image): the listing
   * then shows its regular icon / cover there too. Any in-flight upload into the slot is
   * dropped first, so a resolving attach cannot refill it.
   */
  async function clearRedSlot(slot: 'icon' | 'cover', apply: (s: AssetState) => void) {
    const key = RED_SLOT_KEYS[slot];
    clearTimer(key);
    bumpEpoch(key);
    try {
      await setRedMediaMutation.mutateAsync({ listingId, slot, imageId: null });
    } catch (err) {
      showErrorNotification({
        title: `Could not remove the ${MATURE_STORE_HOST} ${slot}`,
        error: err as Error,
      });
      return;
    }
    revokeObjectUrl(key);
    apply({ status: 'idle', imageId: null, message: null, previewUrl: null });
    onAssetMutated?.();
  }

  /** Reset an icon/cover row to idle (the wrong-upload escape hatch mid-scan). */
  function cancelAsset(key: string, apply: (s: AssetState) => void) {
    clearTimer(key);
    bumpEpoch(key);
    revokeObjectUrl(key);
    apply({ status: 'idle', imageId: null, message: null, previewUrl: null });
  }

  const attachedScreenshots = screenshots.filter((s) => s.status === 'attached').length;
  // Publish FLOOR = icon + cover attached (screenshots OPTIONAL). A listing can be
  // submitted + published at the floor; screenshots are advisory/recommended.
  const meetsFloor = icon.status === 'attached' && cover.status === 'attached';
  // FULL completeness additionally requires ≥1 screenshot — advisory only now.
  const complete = meetsFloor && attachedScreenshots >= 1;

  // Surface floor/completeness up to callers that gate a submit button (e.g. the
  // `/apps/[appBlockId]/listing` "Submit for review" button gates on `meetsFloor`).
  useEffect(() => {
    onCompletenessChange?.({ meetsFloor, complete });
  }, [meetsFloor, complete, onCompletenessChange]);

  const levelByImageId = rating ? assetLevelsByImageId(rating.assets) : null;
  const levelOf = (imageId: number | null) =>
    imageId != null ? levelByImageId?.get(imageId) ?? null : null;
  // Screenshots are numbered by SLOT, like the "Screenshot N" row labels above the callout.
  const ratingAssets: ListingRatingDisplayAsset[] = [
    ...(icon.status === 'attached'
      ? [{ kind: 'icon' as const, nsfwLevel: levelOf(icon.imageId) }]
      : []),
    ...(cover.status === 'attached'
      ? [{ kind: 'cover' as const, nsfwLevel: levelOf(cover.imageId) }]
      : []),
    ...screenshots.flatMap((s, i) =>
      s.status === 'attached'
        ? [{ kind: 'screenshot' as const, position: i + 1, nsfwLevel: levelOf(s.imageId) }]
        : []
    ),
    // The overrides floor the rating like any other image unless the listing is split
    // (`ratingFloorAssets` below), exactly as the server's floors read them.
    ...(redMedia?.available && redIcon.status === 'attached'
      ? [{ kind: 'red-icon' as const, nsfwLevel: levelOf(redIcon.imageId), redSlot: true }]
      : []),
    ...(redMedia?.available && redCover.status === 'attached'
      ? [{ kind: 'red-cover' as const, nsfwLevel: levelOf(redCover.imageId), redSlot: true }]
      : []),
  ];

  return (
    <Stack gap="md" data-testid="apps-offsite-submit-success">
      {header}

      {onRepull && (
        <Group gap="xs" align="center" data-testid="apps-offsite-assets-repull-row">
          <Button
            variant="light"
            color="grape"
            size="compact-sm"
            leftSection={<IconSparkles size={16} />}
            onClick={onRepull}
            loading={repullLoading}
            data-testid="apps-offsite-assets-repull"
          >
            Re-pull from site
          </Button>
          <Text size="xs" c="dimmed">
            Re-scan your link for an icon and cover — only refreshes the suggestions below.
          </Text>
        </Group>
      )}

      <AssetRow
        kind="icon"
        label="Icon"
        description="Square-ish, ≥128px, png/jpeg/webp."
        state={icon}
        nsfwLevel={levelOf(icon.imageId)}
        onFile={(f) => void startAttach('icon', 'icon', f, applyIcon)}
        onRetry={() => {
          if (icon.imageId != null) void retryAttach('icon', 'icon', icon.imageId, applyIcon);
        }}
        onCancel={() => cancelAsset('icon', applyIcon)}
        suggestionUrl={suggestions.iconImageUrl ?? suggestions.iconDataUri}
        onAcceptSuggestion={() => {
          // Prefer an https URL (re-fetched SSRF-safe); else the inline data-URI icon
          // (decoded + rasterized to PNG server-side — the radio.civitai.com case).
          if (suggestions.iconImageUrl)
            void acceptSuggestion('icon', 'icon', suggestions.iconImageUrl, applyIcon);
          else if (suggestions.iconDataUri)
            void acceptDataUriSuggestion('icon', suggestions.iconDataUri, applyIcon);
        }}
      />
      <AssetRow
        kind="cover"
        label="Cover"
        description="Landscape, ≥640px wide, png/jpeg/webp."
        state={cover}
        nsfwLevel={levelOf(cover.imageId)}
        onFile={(f) => void startAttach('cover', 'cover', f, applyCover)}
        onRetry={() => {
          if (cover.imageId != null) void retryAttach('cover', 'cover', cover.imageId, applyCover);
        }}
        onCancel={() => cancelAsset('cover', applyCover)}
        suggestionUrl={suggestions.coverImageUrl}
        onAcceptSuggestion={() => {
          if (suggestions.coverImageUrl)
            void acceptSuggestion('cover', 'cover', suggestions.coverImageUrl, applyCover);
        }}
      />

      <Card withBorder p="sm">
        <Stack gap="xs">
          <Group gap={6}>
            <IconPhoto size={16} />
            <Text size="sm" fw={600}>
              Screenshots
            </Text>
            <Badge size="xs" color={attachedScreenshots >= 1 ? 'green' : 'gray'}>
              {attachedScreenshots} attached
            </Badge>
          </Group>
          <FileInput
            label="Add screenshots"
            placeholder="Select one or more images"
            accept="image/png,image/jpeg,image/webp"
            multiple
            clearable
            leftSection={<IconUpload size={16} />}
            value={[]}
            onChange={(files: File[]) => void handleScreenshots(files)}
          />
          {screenshots.length > 0 && (
            <Stack gap={4}>
              {screenshots.map((s, i) => {
                const previewUrl = screenshotMeta[s.id]?.previewUrl ?? null;
                const rowId = screenshotMeta[s.id]?.rowId ?? rowIdRef.current.get(s.id) ?? null;
                // The id is stored immediately now (even mid-scan), so a freshly-added
                // screenshot is `attached` WITH a rowId while its scan is still in-flight.
                // Treat that scanning-but-committed row as still CANCELLABLE (a server
                // remove) — cancelling your own just-added upload is never gated by
                // allowRemove, mirroring the old mid-scan cancel. A SETTLED attached row
                // (scan landed: scanned/blocked) → the server-delete Remove, gated by
                // allowRemove (edit mode). An in-progress (working, no row) row → a LOCAL
                // cancel.
                const hasRow = rowId != null;
                const settled = s.status === 'attached' && hasRow && s.scan !== 'scanning';
                const showControl = settled ? allowRemove : true;
                return (
                  <Group key={s.id} gap={8} justify="space-between">
                    <Group gap={8}>
                      {previewUrl && (
                        <Image
                          src={previewUrl}
                          w={40}
                          h={28}
                          radius="sm"
                          fit="cover"
                          alt=""
                          data-testid={`apps-offsite-screenshot-preview-${i}`}
                        />
                      )}
                      <Text size="xs">Screenshot {i + 1}</Text>
                    </Group>
                    <Group gap={6}>
                      {s.status === 'attached' && (
                        <AssetRatingBadge
                          nsfwLevel={levelOf(s.imageId)}
                          testId={`apps-asset-rating-screenshot-${i}`}
                        />
                      )}
                      <AssetStatusBadge state={s} />
                      {(s.status === 'error' || s.status === 'timeout') && s.imageId != null && (
                        <Button
                          size="compact-xs"
                          variant="subtle"
                          leftSection={<IconRefresh size={12} />}
                          onClick={() => retryScreenshot(s.id)}
                        >
                          Retry
                        </Button>
                      )}
                      {showControl &&
                        (settled ? (
                          <Button
                            size="compact-xs"
                            variant="subtle"
                            color="red"
                            leftSection={<IconTrash size={12} />}
                            onClick={() => void removeScreenshot(s.id)}
                            data-testid={`apps-offsite-screenshot-remove-${i}`}
                          >
                            Remove
                          </Button>
                        ) : (
                          <Button
                            size="compact-xs"
                            variant="subtle"
                            color="red"
                            leftSection={<IconX size={12} />}
                            // A scanning-but-committed row (has a server row) must be
                            // removed on the server; a not-yet-committed (working) row is
                            // a local-only cancel.
                            onClick={() =>
                              hasRow ? void removeScreenshot(s.id) : cancelScreenshot(s.id)
                            }
                            data-testid={`apps-offsite-screenshot-cancel-${i}`}
                          >
                            Cancel
                          </Button>
                        ))}
                    </Group>
                  </Group>
                );
              })}
            </Stack>
          )}
        </Stack>
      </Card>

      {redMedia && (
        <Card withBorder p="sm" data-testid="apps-listing-red-media">
          <Stack gap="xs">
            <Group gap={6}>
              <IconPhoto size={16} />
              <Text size="sm" fw={600}>
                {MATURE_STORE_HOST} icon and cover
              </Text>
              <Badge size="xs" variant="light" color="gray">
                optional
              </Badge>
            </Group>
            {redMedia.available ? (
              <>
                <Text size="xs" c="dimmed" data-testid="apps-listing-red-media-note">
                  {RED_MEDIA_NOTE}
                </Text>
                <AssetRow
                  kind="icon"
                  idKey={RED_SLOT_KEYS.icon}
                  noun={`${MATURE_STORE_HOST} icon`}
                  label={`${MATURE_STORE_HOST} icon`}
                  description="Same rules as the icon: square-ish, ≥128px, png/jpeg/webp."
                  state={redIcon}
                  nsfwLevel={levelOf(redIcon.imageId)}
                  onFile={(f) => void startAttach(RED_SLOT_KEYS.icon, 'icon', f, applyRedIcon)}
                  onRetry={() => {
                    if (redIcon.imageId != null)
                      void retryAttach(RED_SLOT_KEYS.icon, 'icon', redIcon.imageId, applyRedIcon);
                  }}
                  onCancel={() => cancelAsset(RED_SLOT_KEYS.icon, applyRedIcon)}
                  onRemove={() => void clearRedSlot('icon', applyRedIcon)}
                />
                <AssetRow
                  kind="cover"
                  idKey={RED_SLOT_KEYS.cover}
                  noun={`${MATURE_STORE_HOST} cover`}
                  label={`${MATURE_STORE_HOST} cover`}
                  description="Same rules as the cover: landscape, ≥640px wide, png/jpeg/webp."
                  state={redCover}
                  nsfwLevel={levelOf(redCover.imageId)}
                  onFile={(f) => void startAttach(RED_SLOT_KEYS.cover, 'cover', f, applyRedCover)}
                  onRetry={() => {
                    if (redCover.imageId != null)
                      void retryAttach(
                        RED_SLOT_KEYS.cover,
                        'cover',
                        redCover.imageId,
                        applyRedCover
                      );
                  }}
                  onCancel={() => cancelAsset(RED_SLOT_KEYS.cover, applyRedCover)}
                  onRemove={() => void clearRedSlot('cover', applyRedCover)}
                />
              </>
            ) : (
              <Text size="xs" c="dimmed" data-testid="apps-listing-red-media-unavailable">
                {RED_SLOTS_UNAVAILABLE_MESSAGE}
              </Text>
            )}
          </Stack>
        </Card>
      )}

      {rating && (
        <ListingMediaRatingCallout
          declaredRating={rating.declaredRating}
          listingRating={rating.listingRating}
          stage={rating.stage}
          assets={ratingFloorAssets(ratingAssets, rating.mediaSplit === true)}
        />
      )}

      {/* Tri-state completeness advisory:
          (a) below floor (missing icon or cover) → warning, submit blocked;
          (b) floor met but no screenshots → neutral, submit ENABLED (optional);
          (c) fully complete → success. */}
      <Alert
        color={!meetsFloor ? 'red' : complete ? 'green' : 'blue'}
        variant="light"
        icon={
          !meetsFloor ? (
            <IconAlertTriangle size={16} />
          ) : complete ? (
            <IconCheck size={16} />
          ) : (
            <IconInfoCircle size={16} />
          )
        }
        data-testid="apps-listing-assets-completeness"
      >
        <Text size="sm">
          {!meetsFloor
            ? 'Add an icon and cover to publish.'
            : complete
            ? 'All set.'
            : 'Ready to publish. Screenshots are recommended but optional — you can add them later.'}
        </Text>
      </Alert>

      {footer}
    </Stack>
  );
}

function AssetRow({
  kind,
  idKey = kind,
  noun = kind,
  label,
  description,
  state,
  nsfwLevel,
  onFile,
  onRetry,
  onCancel,
  onRemove,
  suggestionUrl,
  onAcceptSuggestion,
}: {
  kind: AssetKind;
  /** The row's test-id key, for a row that is not the listing's own `kind` asset. */
  idKey?: string;
  /** What the upload control calls the asset ("Replace <noun>"). */
  noun?: string;
  label: string;
  description: string;
  state: AssetState;
  nsfwLevel: number | null;
  onFile: (file: File | null) => void;
  onRetry: () => void;
  onCancel?: () => void;
  /** Offered once the asset is attached: an optional slot can be emptied again. */
  onRemove?: () => void;
  suggestionUrl?: string;
  onAcceptSuggestion?: () => void;
}) {
  const showSuggestion = state.status === 'idle' && !!suggestionUrl && !!onAcceptSuggestion;
  // Show the preview thumbnail through the WHOLE upload lifecycle (working →
  // scanning → attached), not just once attached — so the user sees what they
  // uploaded while it scans.
  const showPreview = state.status !== 'idle' && !!state.previewUrl;
  // A wrong upload mustn't trap the user: offer Cancel while in-progress/errored.
  const showCancel =
    !!onCancel &&
    (state.status === 'working' ||
      state.status === 'scanning' ||
      state.status === 'error' ||
      state.status === 'timeout');
  return (
    <Card withBorder p="sm">
      <Stack gap="xs">
        <Group gap={6} justify="space-between">
          <Group gap={6}>
            <IconPhoto size={16} />
            <Text size="sm" fw={600}>
              {label}
            </Text>
          </Group>
          <Group gap={6}>
            {state.status === 'attached' && (
              <AssetRatingBadge nsfwLevel={nsfwLevel} testId={`apps-asset-rating-${idKey}`} />
            )}
            <AssetStatusBadge state={state} />
            {(state.status === 'error' || state.status === 'timeout') && state.imageId != null && (
              <Button
                size="compact-xs"
                variant="subtle"
                leftSection={<IconRefresh size={12} />}
                onClick={onRetry}
              >
                Retry
              </Button>
            )}
            {showCancel && (
              <Button
                size="compact-xs"
                variant="subtle"
                color="red"
                leftSection={<IconX size={12} />}
                onClick={onCancel}
                data-testid={`apps-offsite-cancel-${idKey}`}
              >
                Cancel
              </Button>
            )}
            {onRemove && state.status === 'attached' && (
              <Button
                size="compact-xs"
                variant="subtle"
                color="red"
                leftSection={<IconTrash size={12} />}
                onClick={onRemove}
                data-testid={`apps-offsite-remove-${idKey}`}
              >
                Remove
              </Button>
            )}
          </Group>
        </Group>
        {showPreview && state.previewIsVideo ? (
          // A video cover: playable here, muted, so the author sees the motion they are submitting.
          <video
            src={state.previewUrl ?? undefined}
            width={120}
            height={68}
            controls
            muted
            loop
            playsInline
            preload="metadata"
            aria-label={`current ${noun}`}
            data-testid={`apps-offsite-current-${idKey}-preview`}
            style={{ objectFit: 'contain', borderRadius: 'var(--mantine-radius-sm)' }}
          />
        ) : showPreview ? (
          <Image
            src={state.previewUrl ?? undefined}
            w={kind === 'icon' ? 48 : 120}
            h={kind === 'icon' ? 48 : 68}
            radius="sm"
            fit="contain"
            alt={`current ${noun}`}
            data-testid={`apps-offsite-current-${idKey}-preview`}
          />
        ) : null}
        {showSuggestion && (
          <Card withBorder p="xs" bg="var(--mantine-color-blue-light)">
            <Group gap="sm" wrap="nowrap">
              <Image
                src={suggestionUrl}
                w={48}
                h={48}
                radius="sm"
                fit="contain"
                alt={`suggested ${kind}`}
                data-testid={`apps-offsite-suggested-${kind}-preview`}
              />
              <Stack gap={2} style={{ flex: 1 }}>
                <Text size="xs" fw={600}>
                  Suggested from your link
                </Text>
                <Text size="xs" c="dimmed">
                  We&apos;ll re-scan it just like an upload.
                </Text>
              </Stack>
              <Button
                size="compact-xs"
                variant="light"
                leftSection={<IconCheck size={12} />}
                onClick={onAcceptSuggestion}
                data-testid={`apps-offsite-accept-${kind}`}
              >
                Use this
              </Button>
            </Group>
          </Card>
        )}
        <FileInput
          label={
            // "Replace" only once a committed asset is attached; while a preview is
            // merely scanning/errored the author is still on their FIRST upload.
            state.status === 'attached'
              ? `Replace ${noun}`
              : showSuggestion
              ? `Or upload your own ${noun}`
              : `Upload ${noun}`
          }
          description={description}
          placeholder={kind === 'cover' ? 'Select an image or a short video' : 'Select an image'}
          accept={
            kind === 'cover'
              ? 'image/png,image/jpeg,image/webp,video/mp4,video/webm'
              : 'image/png,image/jpeg,image/webp'
          }
          clearable
          leftSection={<IconUpload size={16} />}
          value={null}
          onChange={onFile}
        />
        {state.message && (
          <Text size="xs" c={state.status === 'error' ? 'red' : 'dimmed'}>
            {state.message}
          </Text>
        )}
      </Stack>
    </Card>
  );
}

type BadgeState = {
  status: ScreenshotSlot['status'];
  imageId: number | null;
  message: string | null;
  scan?: AssetScanBadge | null;
};
function AssetStatusBadge({ state }: { state: BadgeState }) {
  // Once ATTACHED (the id is stored even mid-scan), the SCAN sub-state drives the
  // badge: still scanning → yellow spinner; blocked → red "replace"; else attached.
  if (state.status === 'attached') {
    if (state.scan === 'scanning')
      return (
        <Badge
          size="xs"
          color="yellow"
          leftSection={<Loader size={10} color="yellow" />}
          data-testid="apps-asset-scan-scanning"
        >
          Scanning…
        </Badge>
      );
    if (state.scan === 'blocked')
      return (
        <Badge size="xs" color="red" data-testid="apps-asset-scan-blocked">
          Blocked — replace
        </Badge>
      );
    return (
      <Badge
        size="xs"
        color="green"
        leftSection={<IconCheck size={10} />}
        data-testid="apps-asset-scan-scanned"
      >
        {state.scan === 'scanned' ? 'Scanned' : 'attached'}
      </Badge>
    );
  }
  switch (state.status) {
    case 'working':
      return (
        <Badge size="xs" color="blue" leftSection={<Loader size={10} color="blue" />}>
          uploading…
        </Badge>
      );
    case 'scanning':
    case 'processing':
      return (
        <Badge size="xs" color="yellow" leftSection={<Loader size={10} color="yellow" />}>
          Scanning image…
        </Badge>
      );
    case 'timeout':
      return (
        <Badge size="xs" color="orange" leftSection={<IconAlertTriangle size={10} />}>
          still scanning
        </Badge>
      );
    case 'error':
      return (
        <Badge size="xs" color="red">
          error
        </Badge>
      );
    default:
      return (
        <Text size="xs" c="dimmed">
          none
        </Text>
      );
  }
}
