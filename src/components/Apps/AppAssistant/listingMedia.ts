import {
  COVER_NOT_GENERATED,
  COVER_SUBMIT_UNCONFIRMED,
  ICON_CROP_PX,
  ICON_NOT_GENERATED,
  ICON_SUBMIT_UNCONFIRMED,
  coverErrorMessage,
  declaresResponsiveViewport,
  exitCodeOf,
  generateCover,
  iconMaybeNotAttached,
  iconNotAttached,
  priceCover,
  readCoverListing,
  squareCrop,
  type AppCoverWorkflow,
  type CaptureDeps,
  type CapturedScreenshot,
  type CoverListingApi,
  type IconPressDeps,
  type ListingMediaDeps,
  type PreviewCapture,
  type ScreenshotPressDeps,
} from '@civitai/app-assistant';
import { isRefusal, type PageCoverOrchestration } from '~/components/Apps/AppAssistant/coverArt';
import {
  callSandboxTool,
  fetchSandboxDevServerStatus,
  toolContentOf,
} from '~/components/Apps/AppAssistant/previewTunnelStatus';

// `capture_app_screenshots` and `set_app_icon` live in `@civitai/app-assistant` (`listing-media.ts`);
// this module is only how the page reaches the app's sandbox, the image CDN, civitai and
// orchestration as the signed-in user.

/** civitai's `MAX_LISTING_ICON_SIZE_BYTES` (`app-listing.schema.ts`); pinned equal in a test. */
export const ICON_MAX_BYTES = 1024 * 1024;
/** One `preview_check` starts a browser and waits for the app to settle (up to 6 s by default). */
export const CAPTURE_TIMEOUT_MS = 60_000;
/** Reading the app's `index.html`: one short shell loop. */
const RESPONSIVE_READ_TIMEOUT_MS = 10_000;

// Written for the user: the card shows them.
export const CAPTURE_APP_NOT_RUNNING =
  'Your app is not running right now. Ask App Assistant to start it, then ask for screenshots again.';
export const CAPTURE_NO_ANSWER = 'Your app did not answer in time.';
export const COVER_NOT_READABLE = 'The cover could not be read to crop it.';

/**
 * Prints each project's `index.html` (the directory with a `block.manifest.json`: the workspace
 * root, or a top-level directory), as `preview_check` picks its project: what decides whether the
 * app is responsive (`declaresResponsiveViewport`).
 */
export const RESPONSIVE_READ_COMMAND =
  'for d in . */; do [ -f "$d/block.manifest.json" ] && [ -f "$d/index.html" ] && head -c 20000 "$d/index.html"; done; exit 0';

/** A `preview_check` answer (with `screenshot: true`), as the card reads it. */
export function previewCaptureOf(body: string | null): PreviewCapture {
  if (body === null) throw new Error(CAPTURE_NO_ANSWER);
  const result = toolContentOf(body);
  if (!result) throw new Error(CAPTURE_NO_ANSWER);
  const text =
    (result.content.find((p) => p?.type === 'text' && typeof p.text === 'string')?.text as
      | string
      | undefined) ?? '';
  if (result.isError) throw new Error(text.split('\n')[0] || CAPTURE_NO_ANSWER);
  const render = text.match(/^render: *(\S+)/m)?.[1] ?? null;
  const shotLine = text.match(/^screenshot: *(.*)$/m)?.[1] ?? '';
  const size = shotLine.match(/^(\d+)x(\d+)\b/);
  const part = result.content.find(
    (p) =>
      p?.type === 'image' &&
      typeof p.data === 'string' &&
      p.data.length > 0 &&
      typeof p.mimeType === 'string' &&
      /^image\/(jpeg|png|webp)$/.test(p.mimeType)
  );
  const image =
    part && size
      ? {
          data: part.data as string,
          mimeType: part.mimeType as string,
          width: Number(size[1]),
          height: Number(size[2]),
        }
      : null;
  const why = image ? null : shotLine.replace(/^none\s*[—-]\s*/, '').trim() || null;
  return { render, image, why };
}

/** Captures through the open app's sandbox (its MCP endpoint, with the user's sandbox token). */
export function sandboxCapture({
  mcpUrl,
  getToken,
  fetchImpl,
}: {
  /** The open app's sandbox MCP endpoint now; null when it is not running. */
  mcpUrl: () => string | null;
  getToken: (opts?: { refresh?: boolean }) => Promise<string>;
  fetchImpl?: typeof fetch;
}): CaptureDeps {
  const url = () => {
    const current = mcpUrl();
    if (!current) throw new Error(CAPTURE_APP_NOT_RUNNING);
    return current;
  };
  return {
    async check({ path, viewport }) {
      const body = await callSandboxTool(
        url(),
        getToken,
        'preview_check',
        { path, viewport, screenshot: true },
        fetchImpl,
        false,
        CAPTURE_TIMEOUT_MS
      );
      return previewCaptureOf(body);
    },
    async responsive() {
      const body = await callSandboxTool(
        url(),
        getToken,
        'run_command',
        { command: RESPONSIVE_READ_COMMAND, timeout_ms: RESPONSIVE_READ_TIMEOUT_MS },
        fetchImpl,
        false,
        RESPONSIVE_READ_TIMEOUT_MS + 5_000
      );
      const result = body === null ? null : toolContentOf(body);
      const text = result?.content.find((p) => p?.type === 'text')?.text;
      if (!result || result.isError || typeof text !== 'string' || exitCodeOf(text) !== 0)
        return false;
      // `run_command` answers its exit code and status, then `---`, then what the command printed.
      const at = text.indexOf('\n---\n');
      return at >= 0 && declaresResponsiveViewport(text.slice(at + 5));
    },
  };
}

/** A capture as a file the listing editor's upload takes. */
export function screenshotFile(shot: CapturedScreenshot, index: number): File {
  const bytes = Uint8Array.from(atob(shot.data), (c) => c.charCodeAt(0));
  const ext =
    shot.mimeType === 'image/png' ? 'png' : shot.mimeType === 'image/webp' ? 'webp' : 'jpg';
  return new File([bytes], `screenshot-${index + 1}-${shot.form}.${ext}`, { type: shot.mimeType });
}

/**
 * The square icon cut from the cover at `url` (`squareCrop` at `focus`), drawn at
 * {@link ICON_CROP_PX} or less: PNG, or JPEG when a PNG would be over the icon's byte cap. The
 * image CDN answers cross-origin reads, so the page reads the pixels itself.
 */
export async function cropCoverToIcon(
  url: string,
  focus: number,
  fetchImpl: typeof fetch = (...a) => fetch(...a),
  signal?: AbortSignal
): Promise<File> {
  let blob: Blob;
  try {
    const res = await fetchImpl(url, { mode: 'cors', ...(signal ? { signal } : {}) });
    if (!res.ok) throw new Error(String(res.status));
    blob = await res.blob();
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error(COVER_NOT_READABLE);
  }
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(blob);
  } catch {
    throw new Error(COVER_NOT_READABLE);
  }
  const crop = squareCrop(bitmap.width, bitmap.height, focus);
  const canvas = document.createElement('canvas');
  canvas.width = crop.out;
  canvas.height = crop.out;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error(COVER_NOT_READABLE);
  ctx.drawImage(bitmap, crop.sx, crop.sy, crop.side, crop.side, 0, 0, crop.out, crop.out);
  bitmap.close?.();
  const encode = (type: string, quality?: number) =>
    new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, quality));
  let out = await encode('image/png');
  if (!out || out.size > ICON_MAX_BYTES) out = await encode('image/jpeg', 0.9);
  if (!out) throw new Error(COVER_NOT_READABLE);
  return new File([out], out.type === 'image/png' ? 'icon.png' : 'icon.jpg', { type: out.type });
}

/** The listing editor's upload: the image to the image store, then a scanned listing `Image`. */
export interface ListingUploadApi {
  uploadToCF(file: File): Promise<{ id: string; width: number; height: number }>;
  persistAssetImage(input: {
    url: string;
    name: string;
    width?: number;
    height?: number;
    mimeType?: string;
    sizeBytes?: number;
  }): Promise<{ imageId: number }>;
}

/** Uploads `file` exactly as the listing editor's own upload does; the new image's id. */
export async function uploadListingImage(api: ListingUploadApi, file: File): Promise<number> {
  const uploaded = await api.uploadToCF(file);
  const { imageId } = await api.persistAssetImage({
    url: uploaded.id,
    name: file.name,
    width: uploaded.width,
    height: uploaded.height,
    ...(file.type ? { mimeType: file.type } : {}),
    sizeBytes: file.size,
  });
  return imageId;
}

/** The listing editor's procedures the media cards go through, as the user. */
export interface ListingMediaApi extends Pick<CoverListingApi, 'getMyListingForApp'> {
  addScreenshot(input: { listingId: string; imageId: number }): Promise<unknown>;
  setIcon(input: {
    listingId: string;
    imageId: number;
  }): Promise<{ status: string; scanPending?: boolean }>;
  ingestAssetFromUrl(input: { url: string; kind: 'icon' }): Promise<{ imageId: number }>;
}

/**
 * The media tools' deps on the page: what the offers read (the listing editor's own read, and the
 * sandbox's dev server status) and what the cards' presses do (the editor's upload and attach, and
 * a generated icon on the user's chat token, as a cover is).
 */
export function createBrowserListingMediaDeps({
  currentApp,
  api,
  upload,
  orchestration,
  mcpUrl,
  sandboxToken,
  onAttached,
}: {
  currentApp: () => string | null;
  api: ListingMediaApi;
  upload: ListingUploadApi;
  orchestration: () => Promise<PageCoverOrchestration>;
  mcpUrl: () => string | null;
  sandboxToken: (opts?: { refresh?: boolean }) => Promise<string>;
  /** Told once an image is on the listing. */
  onAttached?: () => void;
}): {
  offer: Omit<ListingMediaDeps, 'nextId'>;
  capture: CaptureDeps;
  screenshots: ScreenshotPressDeps;
  icon: IconPressDeps<File>;
  /** The square icon cut from the cover at `url` (`cropCoverToIcon`). */
  cropCover(url: string, focus: number, signal?: AbortSignal): Promise<File>;
} {
  const listing = (app: string, signal?: AbortSignal) => readCoverListing(api, app, signal);
  const price = async (workflow: AppCoverWorkflow, signal?: AbortSignal) =>
    priceCover(await orchestration(), workflow, signal);
  return {
    offer: {
      currentApp,
      listing,
      price,
      async devServerRunning() {
        const url = mcpUrl();
        if (!url) return null;
        const status = await fetchSandboxDevServerStatus(url, sandboxToken);
        return status ? status.running : null;
      },
    },
    capture: sandboxCapture({ mcpUrl, getToken: sandboxToken }),
    cropCover: (url, focus, signal) => cropCoverToIcon(url, focus, undefined, signal),
    screenshots: {
      listing,
      upload: (shot, index) => uploadListingImage(upload, screenshotFile(shot, index)),
      async addScreenshot(listingId, imageId) {
        const added = await api.addScreenshot({ listingId, imageId });
        onAttached?.();
        return added;
      },
    },
    icon: {
      listing,
      price,
      upload: (file) => uploadListingImage(upload, file),
      async setIcon(listingId, imageId) {
        const set = await api.setIcon({ listingId, imageId });
        onAttached?.();
        // A `pending` answer is still being checked, as a scan that is.
        return { scanPending: set.status === 'pending' || !!set.scanPending };
      },
      async generate(workflow, signal) {
        try {
          return await generateCover(await orchestration(), workflow, signal);
        } catch (error) {
          // The cover's run, worded for an icon.
          const message = (error as Error | null)?.message;
          if (message === COVER_NOT_GENERATED) throw new Error(ICON_NOT_GENERATED);
          if (message === COVER_SUBMIT_UNCONFIRMED) throw new Error(ICON_SUBMIT_UNCONFIRMED);
          throw error;
        }
      },
      async attachGenerated(listingId, url) {
        let set: { status: string; scanPending?: boolean };
        try {
          const { imageId } = await api.ingestAssetFromUrl({ url, kind: 'icon' });
          set = await api.setIcon({ listingId, imageId });
        } catch (error) {
          // Only civitai's own refusal says for sure it is not on the listing; no answer may have.
          throw new Error(
            isRefusal(error)
              ? iconNotAttached(coverErrorMessage(error), url)
              : iconMaybeNotAttached(url)
          );
        }
        onAttached?.();
        return { scanPending: set.status === 'pending' || !!set.scanPending };
      },
    },
  };
}

export { ICON_CROP_PX };
