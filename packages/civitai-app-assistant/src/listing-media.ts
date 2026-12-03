import { isAppBlockId } from './app-key';
import {
  APP_COVER_MODEL,
  APP_COVER_PROMPT_MAX,
  COVER_LISTING_CHANGED,
  COVER_NO_APP,
  COVER_NO_LISTING,
  type AppCoverWorkflow,
  type CoverListing,
} from './cover';
export { listingMediaFrom, listingMediaOf, type ListingMedia } from './listing-media-read';
import type { AssistantTool, ToolResult } from './tool';

/**
 * `capture_app_screenshots` and `set_app_icon`: the open app's store screenshots and icon, one
 * implementation for the page (`src/components/Apps/AppAssistant/assistantListingMedia.ts`) and the
 * server runner (`apps/assistant-runner/src/app-assistant/listing-media.ts`).
 *
 * THE RULE, as for `generate_app_cover` (`cover.ts`): the assistant never changes the listing and
 * never spends. Each tool only reads the listing (and, for a generated icon, prices it) and returns
 * an OFFER. The page shows the offer as a card, whichever side ran the reply, and only the user's
 * press on that card puts an image on their listing, as them, through the listing editor's own
 * upload and attach procedures (so every image is scanned like an editor upload). Screenshots are
 * captured by the card from the app's running dev server and only the ones the user keeps are
 * uploaded; an icon is a free square crop of the listing's cover, or a generated one paid on the
 * press exactly like a cover.
 */
export const CAPTURE_APP_SCREENSHOTS = 'capture_app_screenshots';
export const SET_APP_ICON = 'set_app_icon';

/** civitai's `MAX_LISTING_SCREENSHOTS` (its `app-listing.schema.ts`); pinned equal in a test. */
export const LISTING_SCREENSHOT_CAP = 8;
/** The most views one offer captures: each is one desktop screenshot. */
export const MAX_SCREENSHOT_VIEWS = 3;
export const SCREENSHOT_LABEL_MAX = 60;
export const SCREENSHOT_PATH_MAX = 512;

/**
 * The sizes a screenshot is captured at: the sandbox's own `preview_check` presets (`desktop` and
 * `mobile`), which it renders at device scale 1, so a capture's pixels are exactly these.
 */
export const SCREENSHOT_VIEWPORTS = {
  desktop: { width: 1280, height: 800, viewport: 'desktop' },
  phone: { width: 390, height: 844, viewport: 'mobile' },
} as const;
export type ScreenshotForm = keyof typeof SCREENSHOT_VIEWPORTS;

/** The side of an icon cropped from the cover (smaller when the cover is): inside civitai's bounds. */
export const ICON_CROP_PX = 512;
/** A generated icon: square, the cover's model, JPEG (well under the icon's byte cap). */
export const APP_ICON_SIZE = 1024;
const APP_ICON_NEGATIVE_PROMPT =
  'text, words, letters, watermark, signature, blurry, lowres, photo frame, border';

/** One view of the app the assistant chose: a path of the running app and what it shows. */
export interface ScreenshotView {
  path: string;
  label: string;
}

/** What a `capture_app_screenshots` call that passed returns: the page captures and shows it. */
export interface ScreenshotOffer {
  awaitsUser: true;
  screenshotOffer: string;
  app: string;
  listingId: string;
  listingStatus: string;
  views: ScreenshotView[];
  /** How many more screenshots the listing takes now: the user keeps at most this many. */
  room: number;
  note: string;
}

/** A crop of the listing's cover (free), or a generated icon (priced: paid on the press). */
export type IconOffer = {
  awaitsUser: true;
  iconOffer: string;
  app: string;
  listingId: string;
  listingStatus: string;
  note: string;
} & (
  | {
      source: 'cover';
      coverImageId: number;
      coverUrl: string;
      /** Where the square sits across the cover: 0 its left edge, 0.5 the middle, 1 its right. */
      focus: number;
      buzz: 0;
    }
  | { source: 'generate'; prompt: string; seed: number; buzz: number }
);

// The chat shows the user every thrown error, so these are written for them: no tool names or ids.
export const MEDIA_LISTING_UNREADABLE = 'Your app’s store listing could not be read right now.';
export const SCREENSHOTS_CAP_REACHED = `Your listing already has ${LISTING_SCREENSHOT_CAP} screenshots, the most it can show. Remove one in the listing's Media tab first.`;
export const SCREENSHOTS_NO_VIEWS = `Name 1 to ${MAX_SCREENSHOT_VIEWS} views of the app to capture, each a path that starts with "/" and a short label.`;
export const ICON_NO_COVER =
  'Your listing has no cover to crop an icon from. Offer to generate an icon instead, or a cover first.';
export const ICON_NO_PROMPT = 'Describe what the icon should show.';
export const SCREENSHOTS_NONE_KEPT = 'Pick at least one screenshot to add.';
export const SCREENSHOTS_LEFT_NOTHING_ADDED = 'You left the page, so nothing was added.';
export const screenshotsOverRoom = (room: number) =>
  room <= 0
    ? SCREENSHOTS_CAP_REACHED
    : `Your listing has room for ${room} more screenshot${
        room === 1 ? '' : 's'
      }: keep at most ${room}.`;
export const ICON_NOT_GENERATED = 'The icon could not be generated, so nothing was attached.';
export const ICON_SUBMIT_UNCONFIRMED =
  'Civitai could not confirm whether your icon was started, so you may have been charged for it. Check your Buzz transactions before you try again; nothing was put on your listing.';
export const ICON_PRICE_UNREADABLE =
  'The icon’s price could not be checked right now, so nothing was offered. Try again in a moment.';
export const ICON_PRICE_UNCHECKED =
  'The icon’s price could not be checked just now, so nothing was generated. Try again in a moment.';
export const iconPriceRose = (buzz: number) =>
  `The icon now costs about ${buzz} Buzz, more than when it was offered, so nothing was generated. Press again to make it at the new price.`;

/** The press found a higher price than the user last saw: nothing was generated. */
export class IconPriceRoseError extends Error {
  override name = 'IconPriceRoseError';
  constructor(readonly buzz: number) {
    super(iconPriceRose(buzz));
  }
}
// Carries the image's URL: it is already paid for, so the user need not generate it again.
export const iconNotAttached = (reason: string, url: string) =>
  `The icon was generated but could not be put on your listing: ${reason.replace(/\.?$/, '.')} ` +
  `The image is at ${url} — upload it as the icon from the listing editor rather than making a new one.`;
export const iconMaybeNotAttached = (url: string) =>
  `The icon was generated but may not have been put on your listing: Civitai did not confirm it. ` +
  `Check your listing's Media tab before trying again. The image is at ${url}.`;

/** Where an image added to the listing shows: its draft (or revision), or once the review approves. */
const where = (status: string, what: string, verb: 'is' | 'are') =>
  status === 'pending'
    ? `The ${what} ${verb} on your listing, which is under review: it shows in the store once the listing is approved.`
    : `The ${what} ${verb} on your listing draft. Send the listing for review to publish ${
        verb === 'is' ? 'it' : 'them'
      } in the store.`;
export const ICON_SCAN_PENDING = 'The image is still being checked.';
export const iconSetMessage = (status: string, scanPending: boolean) =>
  `${where(status, 'icon', 'is')}${scanPending ? ` ${ICON_SCAN_PENDING}` : ''}`;
export const screenshotsAddedMessage = (status: string, count: number) =>
  `Added ${count} screenshot${count === 1 ? '' : 's'}. ${where(
    status,
    count === 1 ? 'screenshot' : 'screenshots',
    count === 1 ? 'is' : 'are'
  )}`;
/** Some were added before one failed: the user knows exactly which are on the listing. */
export const screenshotsPartlyAdded = (added: number, kept: number, reason: string) =>
  `Added ${added} of ${kept} screenshots; the next could not be added: ${reason.replace(
    /\.?$/,
    '.'
  )} Check your listing's Media tab before adding them again.`;

/**
 * The views the assistant asked for, or null when they are not 1 to {@link MAX_SCREENSHOT_VIEWS}
 * paths of the app. A path is what the sandbox's `preview_check` loads on the dev server's own
 * origin: it starts with one "/", and carries no whitespace or control characters.
 */
export function screenshotViewsOf(raw: unknown): ScreenshotView[] | null {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_SCREENSHOT_VIEWS) return null;
  const views: ScreenshotView[] = [];
  for (const item of raw) {
    const v = item as { path?: unknown; label?: unknown } | null;
    const path = typeof v?.path === 'string' ? v.path.trim() : '';
    const label = typeof v?.label === 'string' ? v.label.trim() : '';
    if (!path.startsWith('/') || path.startsWith('//') || path.length > SCREENSHOT_PATH_MAX)
      return null;
    // eslint-disable-next-line no-control-regex
    if (/[\s\u0000-\u001f\u007f\\]/.test(path)) return null;
    if (!label) return null;
    views.push({ path, label: label.slice(0, SCREENSHOT_LABEL_MAX) });
  }
  return views;
}

/**
 * Which icon to offer: the one asked for, else a crop of the cover when the listing has one, else a
 * generated one. A crop asked for without a cover is no choice at all (null: say so).
 */
export function chooseIconSource(
  requested: unknown,
  hasCover: boolean
): 'cover' | 'generate' | null {
  if (requested === 'generate') return 'generate';
  if (requested === 'cover') return hasCover ? 'cover' : null;
  return hasCover ? 'cover' : 'generate';
}

/** The square cut from a `width`×`height` image at `focus`, and the side it is drawn at. */
export interface SquareCrop {
  sx: number;
  sy: number;
  side: number;
  /** The icon's side: {@link ICON_CROP_PX}, or the square's own when the image is smaller. */
  out: number;
}

/**
 * The largest square in a `width`×`height` image, centred on `focus` along its long side (0 its
 * start, 1 its end, 0.5 the middle) and kept inside the image; drawn at {@link ICON_CROP_PX} or less.
 */
export function squareCrop(width: number, height: number, focus = 0.5): SquareCrop {
  const w = Math.floor(width);
  const h = Math.floor(height);
  if (!(w > 0) || !(h > 0)) throw new Error('The cover has no size to crop.');
  const f = Number.isFinite(focus) ? Math.min(1, Math.max(0, focus)) : 0.5;
  const side = Math.min(w, h);
  const along = (length: number) =>
    Math.min(length - side, Math.max(0, Math.round(f * length - side / 2)));
  return {
    sx: w > h ? along(w) : 0,
    sy: h > w ? along(h) : 0,
    side,
    out: Math.min(side, ICON_CROP_PX),
  };
}

/** The recipe a generated icon runs: the cover's model, square, JPEG. */
export function appIconWorkflow(prompt: string, seed: number): AppCoverWorkflow {
  return {
    steps: [
      {
        $type: 'textToImage',
        input: {
          model: APP_COVER_MODEL,
          prompt: `app icon, a single centered symbol on a plain background, flat, bold, simple: ${prompt}`,
          negativePrompt: APP_ICON_NEGATIVE_PROMPT,
          width: APP_ICON_SIZE,
          height: APP_ICON_SIZE,
          steps: 25,
          cfgScale: 7,
          seed,
          quantity: 1,
          outputFormat: 'jpeg',
        },
      },
    ],
  };
}

/** The workflow a press on a generated-icon offer runs, one id per offer. */
export function iconWorkflowFor(offer: { iconOffer: string; prompt: string; seed: number }) {
  return {
    ...appIconWorkflow(offer.prompt, offer.seed),
    externalId: `app-icon-${offer.iconOffer}`,
  };
}

const offerBase = ({ isError, refused, stopped, subagent }: ToolResult) =>
  !isError && refused === undefined && !stopped && subagent === undefined;

/** The screenshot offer a finished call made, or null: refused, failed, a subagent's, another tool. */
export function screenshotOfferOf(result: ToolResult): ScreenshotOffer | null {
  if (result.name !== CAPTURE_APP_SCREENSHOTS || !offerBase(result)) return null;
  const offer = result.output as Partial<ScreenshotOffer> | null | undefined;
  if (offer?.awaitsUser !== true || typeof offer.screenshotOffer !== 'string') return null;
  if (!offer.screenshotOffer) return null;
  if (typeof offer.app !== 'string' || !isAppBlockId(offer.app)) return null;
  if (typeof offer.listingId !== 'string' || !offer.listingId) return null;
  if (typeof offer.listingStatus !== 'string') return null;
  const views = screenshotViewsOf(offer.views);
  if (!views) return null;
  if (!Number.isSafeInteger(offer.room) || (offer.room as number) < 1) return null;
  return { ...(offer as ScreenshotOffer), views };
}

/** The icon offer a finished call made, or null. */
export function iconOfferOf(result: ToolResult): IconOffer | null {
  if (result.name !== SET_APP_ICON || !offerBase(result)) return null;
  const offer = result.output as Partial<Record<string, unknown>> | null | undefined;
  if (offer?.awaitsUser !== true || typeof offer.iconOffer !== 'string' || !offer.iconOffer)
    return null;
  if (typeof offer.app !== 'string' || !isAppBlockId(offer.app)) return null;
  if (typeof offer.listingId !== 'string' || !offer.listingId) return null;
  if (typeof offer.listingStatus !== 'string') return null;
  if (offer.source === 'cover') {
    if (!Number.isSafeInteger(offer.coverImageId)) return null;
    if (typeof offer.coverUrl !== 'string' || !/^https:\/\//.test(offer.coverUrl)) return null;
    if (typeof offer.focus !== 'number' || !(offer.focus >= 0 && offer.focus <= 1)) return null;
    if (offer.buzz !== 0) return null;
    return offer as unknown as IconOffer;
  }
  if (offer.source === 'generate') {
    if (typeof offer.prompt !== 'string' || !offer.prompt.trim()) return null;
    if (offer.prompt.length > APP_COVER_PROMPT_MAX) return null;
    if (!Number.isSafeInteger(offer.seed) || (offer.seed as number) < 0) return null;
    if (typeof offer.buzz !== 'number' || !Number.isFinite(offer.buzz) || offer.buzz < 0)
      return null;
    return offer as unknown as IconOffer;
  }
  return null;
}

/** What the tools read before they offer anything. */
export interface ListingMediaDeps {
  /** The open app's key, or null. */
  currentApp(): string | null;
  /** The user's own listing for `app` (with its media); null when they have none. */
  listing(app: string, signal?: AbortSignal): Promise<CoverListing | null>;
  /** What `workflow` would cost in Buzz (orchestration's what-if); spends nothing. */
  price(workflow: AppCoverWorkflow, signal?: AbortSignal): Promise<number>;
  /**
   * Whether the open app's dev server runs now (the sandbox's `dev_server_status`); null when that
   * could not be told, which is not "stopped": the card then says what it finds.
   */
  devServerRunning(signal?: AbortSignal): Promise<boolean | null>;
  nextId(): string;
  seed?(): number;
}

/** What the assistant reads when there is no running app to capture (not an error: a next step). */
export const SCREENSHOTS_NO_PREVIEW = {
  captured: false,
  reason: 'dev_server_not_running',
  next_step:
    'The app’s dev server is not running, so there is nothing to capture. Offer with ask_choice to start it; if the user agrees, call sandbox__dev_server_start, check it with sandbox__preview_check, then call capture_app_screenshots again.',
} as const;

/** `capture_app_screenshots` and `set_app_icon`: offers only. */
export function createListingMediaTools(deps: ListingMediaDeps): Record<string, AssistantTool> {
  const seed = deps.seed ?? (() => Math.floor(Math.random() * 2 ** 31));

  /** The open app's listing, editable, with its media read; throws a message for the user. */
  const editable = async (signal?: AbortSignal) => {
    const app = deps.currentApp();
    if (!app || !isAppBlockId(app)) throw new Error(COVER_NO_APP);
    const listing = await deps.listing(app, signal);
    if (!listing) throw new Error(COVER_NO_LISTING);
    if (listing.blockedReason) throw new Error(listing.blockedReason);
    if (!listing.media) throw new Error(MEDIA_LISTING_UNREADABLE);
    return { app, listing, media: listing.media };
  };

  const capture_app_screenshots: AssistantTool = {
    description: `Offer the user screenshots of the open app for its store listing. It changes nothing itself: the user's page captures each view you name from the running dev server at desktop size (${SCREENSHOT_VIEWPORTS.desktop.width}×${SCREENSHOT_VIEWPORTS.desktop.height}), plus one phone-size capture of the first view when the app declares a responsive viewport, and shows them in a card; only the ones the user keeps are added to the listing, when they press its button. Free. Needs the dev server running.`,
    activity: 'Getting ready to capture your app…',
    inputSchema: {
      properties: {
        views: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_SCREENSHOT_VIEWS,
          description: `1 to ${MAX_SCREENSHOT_VIEWS} views that show the app at its best: the main screen first. Look at each with sandbox__preview_check (screenshot: true) before you name it.`,
          items: {
            type: 'object',
            properties: {
              path: {
                type: 'string',
                description:
                  'The URL path the view loads on the dev server, starting with "/" (a query or #hash route included, for example "/#/history").',
              },
              label: {
                type: 'string',
                description: `What the view shows, in a few words (at most ${SCREENSHOT_LABEL_MAX} characters).`,
              },
            },
            required: ['path', 'label'],
          },
        },
      },
      required: ['views'],
    },
    async execute(input, context?: { signal?: AbortSignal }) {
      const signal = context?.signal;
      const views = screenshotViewsOf(input.views);
      if (!views) throw new Error(SCREENSHOTS_NO_VIEWS);
      const { app, listing, media } = await editable(signal);
      const room = LISTING_SCREENSHOT_CAP - media.screenshots;
      if (room <= 0) throw new Error(SCREENSHOTS_CAP_REACHED);
      // A dev server that is surely down has nothing to capture: the next step is to start it.
      if ((await deps.devServerRunning(signal)) === false) return SCREENSHOTS_NO_PREVIEW;
      const offer: ScreenshotOffer = {
        awaitsUser: true,
        screenshotOffer: deps.nextId(),
        app,
        listingId: listing.listingId,
        listingStatus: listing.status,
        views,
        room,
        note: `The user now sees a card capturing these views of the app, then picks which to keep (at most ${room}); nothing is added until they press its button. Tell them that in one short sentence; your reply ends here.`,
      };
      return offer;
    },
  };

  const set_app_icon: AssistantTool = {
    description:
      "Offer the user an icon for the open app's store listing. With source: cover (the default when the listing has a cover) it offers a free square crop of the cover; focus moves the square across it. With source: generate and a prompt it offers a generated icon at the price it checks. It changes and spends nothing itself: the user sees a card with the icon or the price and a button, and only their press sets it (and, for a generated one, pays for it on their Buzz).",
    activity: 'Preparing your icon…',
    inputSchema: {
      properties: {
        source: {
          type: 'string',
          enum: ['cover', 'generate'],
          description:
            'cover: a square crop of the listing’s cover (free). generate: a new image (priced). Leave it out to crop the cover when there is one.',
        },
        focus: {
          type: 'number',
          minimum: 0,
          maximum: 1,
          description:
            'For a cover crop: where the square sits across the cover, 0 the left edge, 0.5 the middle (default), 1 the right edge.',
        },
        prompt: {
          type: 'string',
          description: `For a generated icon: what it shows, one simple subject in plain words, no text (at most ${APP_COVER_PROMPT_MAX} characters).`,
        },
      },
    },
    async execute(input, context?: { signal?: AbortSignal }) {
      const signal = context?.signal;
      const { app, listing, media } = await editable(signal);
      const source = chooseIconSource(input.source, media.coverUrl !== null);
      if (source === null) throw new Error(ICON_NO_COVER);
      const base = {
        awaitsUser: true as const,
        iconOffer: '',
        app,
        listingId: listing.listingId,
        listingStatus: listing.status,
      };
      if (source === 'cover') {
        const focus =
          typeof input.focus === 'number' && Number.isFinite(input.focus)
            ? Math.min(1, Math.max(0, input.focus))
            : 0.5;
        const offer: IconOffer = {
          ...base,
          iconOffer: deps.nextId(),
          source: 'cover',
          coverImageId: media.coverImageId as number,
          coverUrl: media.coverUrl as string,
          focus,
          buzz: 0,
          note: 'The user now sees a card with a square crop of the listing’s cover as the icon, with a button. Nothing changes until they press it; it is free. Tell them that in one short sentence; your reply ends here.',
        };
        return offer;
      }
      const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
      if (!prompt) throw new Error(ICON_NO_PROMPT);
      const capped = prompt.slice(0, APP_COVER_PROMPT_MAX);
      const chosenSeed = seed();
      let buzz: number;
      try {
        buzz = await deps.price(appIconWorkflow(capped, chosenSeed), signal);
      } catch (error) {
        if (signal?.aborted) throw error;
        throw new Error(ICON_PRICE_UNREADABLE);
      }
      if (!Number.isFinite(buzz) || buzz < 0) throw new Error(ICON_PRICE_UNREADABLE);
      const offer: IconOffer = {
        ...base,
        iconOffer: deps.nextId(),
        source: 'generate',
        prompt: capped,
        seed: chosenSeed,
        buzz,
        note: `The user now sees a card offering this icon for about ${buzz} Buzz, with a button. Nothing is generated or spent until they press it. Tell them that in one short sentence; your reply ends here.`,
      };
      return offer;
    },
  };

  return {
    [CAPTURE_APP_SCREENSHOTS]: capture_app_screenshots,
    [SET_APP_ICON]: set_app_icon,
  };
}

/** One screenshot the user's page captured, as the card shows it. */
export interface CapturedScreenshot {
  view: ScreenshotView;
  form: ScreenshotForm;
  /** The image, base64 (no `data:` prefix). */
  data: string;
  mimeType: string;
  width: number;
  height: number;
}

/** One `preview_check` with a screenshot, as the page's sandbox call answered it. */
export interface PreviewCapture {
  /** `render:` from the report's first line; `ok` means the app rendered. */
  render: string | null;
  image: { data: string; mimeType: string; width: number; height: number } | null;
  /** Why no image came back, in the report's words, when none did. */
  why: string | null;
}

/** How the page captures: the sandbox's `preview_check`, and whether the app is responsive. */
export interface CaptureDeps {
  check(
    args: { path: string; viewport: 'desktop' | 'mobile' },
    signal?: AbortSignal
  ): Promise<PreviewCapture>;
  /** Whether the app declares a responsive viewport (see `declaresResponsiveViewport`). */
  responsive(signal?: AbortSignal): Promise<boolean>;
}

/** What a capture of an offer gave: the screenshots, and a line for each view that gave none. */
export interface CaptureOutcome {
  shots: CapturedScreenshot[];
  failures: string[];
  /** Whether a phone-size capture was asked for (the app declares a responsive viewport). */
  phone: boolean;
}

/**
 * Captures `offer`'s views one after another (each `preview_check` starts its own browser), at
 * desktop size, then the first view at phone size when the app is responsive. A view that does not
 * render, or gives no image, is a failure line and no screenshot.
 */
export async function captureOfferedScreenshots(
  deps: CaptureDeps,
  offer: Pick<ScreenshotOffer, 'views'>,
  signal?: AbortSignal
): Promise<CaptureOutcome> {
  const shots: CapturedScreenshot[] = [];
  const failures: string[] = [];
  const phone = await deps.responsive(signal).catch(() => false);
  const plan: { view: ScreenshotView; form: ScreenshotForm }[] = offer.views.map((view) => ({
    view,
    form: 'desktop',
  }));
  if (phone && offer.views[0]) plan.push({ view: offer.views[0], form: 'phone' });
  for (const { view, form } of plan) {
    signal?.throwIfAborted();
    const size = SCREENSHOT_VIEWPORTS[form];
    const name = `${view.label}${form === 'phone' ? ' (phone)' : ''}`;
    let got: PreviewCapture;
    try {
      got = await deps.check({ path: view.path, viewport: size.viewport }, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      failures.push(
        `${name}: ${error instanceof Error ? error.message : 'it could not be captured'}`
      );
      continue;
    }
    if (got.render !== 'ok') {
      failures.push(`${name}: the app did not render (${got.render ?? 'no answer'}).`);
      continue;
    }
    if (!got.image) {
      failures.push(`${name}: no image came back${got.why ? ` (${got.why})` : ''}.`);
      continue;
    }
    shots.push({ view, form, ...got.image });
  }
  return { shots, failures, phone };
}

/**
 * Whether `html` (the app's `index.html`) declares a responsive viewport: a
 * `<meta name="viewport">` whose content sets `width=device-width`. Such a page lays itself out to
 * the device's width, so a phone-size capture shows the app as a phone shows it; without it a phone
 * shows the desktop layout scaled down, which is no screenshot to keep.
 */
export function declaresResponsiveViewport(html: string): boolean {
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    const attr = (name: string) =>
      tag.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
    const nameMatch = attr('name');
    const value = nameMatch?.[1] ?? nameMatch?.[2] ?? nameMatch?.[3] ?? '';
    if (value.trim().toLowerCase() !== 'viewport') continue;
    const content = attr('content');
    const text = (content?.[1] ?? content?.[2] ?? content?.[3] ?? '').toLowerCase();
    if (/(^|[,;\s])width\s*=\s*device-width\b/.test(text)) return true;
  }
  return false;
}

/** What a press on the screenshots card does, as the user. */
export interface ScreenshotPressDeps {
  listing(app: string, signal?: AbortSignal): Promise<CoverListing | null>;
  /** Uploads one capture through the listing editor's upload; its new image's id. */
  upload(shot: CapturedScreenshot, index: number): Promise<number>;
  /** `appListings.addScreenshot`: its own checks on size, type, scan and the cap. */
  addScreenshot(listingId: string, imageId: number): Promise<unknown>;
}

/**
 * The press: the listing is read again and must still be the offered one, editable and with room
 * for every kept screenshot, or nothing is uploaded. Then each kept one is uploaded and added in
 * order, and only those: a capture the user did not keep never leaves the page.
 */
export async function addKeptScreenshots(
  deps: ScreenshotPressDeps,
  offer: ScreenshotOffer,
  kept: readonly CapturedScreenshot[],
  signal?: AbortSignal
): Promise<string> {
  if (kept.length === 0) throw new Error(SCREENSHOTS_NONE_KEPT);
  const listing = await deps.listing(offer.app, signal);
  if (!listing || listing.listingId !== offer.listingId) throw new Error(COVER_LISTING_CHANGED);
  if (listing.blockedReason) throw new Error(listing.blockedReason);
  if (!listing.media) throw new Error(MEDIA_LISTING_UNREADABLE);
  const room = LISTING_SCREENSHOT_CAP - listing.media.screenshots;
  if (kept.length > room) throw new Error(screenshotsOverRoom(room));
  let added = 0;
  for (const [index, shot] of kept.entries()) {
    // Left mid-press (the page hid): nothing more is uploaded.
    if (signal?.aborted)
      throw new Error(
        added > 0
          ? screenshotsPartlyAdded(added, kept.length, 'you left the page')
          : SCREENSHOTS_LEFT_NOTHING_ADDED
      );
    try {
      const imageId = await deps.upload(shot, index);
      await deps.addScreenshot(listing.listingId, imageId);
    } catch (error) {
      const reason = error instanceof Error && error.message ? error.message : 'try again';
      throw new Error(added > 0 ? screenshotsPartlyAdded(added, kept.length, reason) : reason);
    }
    added++;
  }
  return screenshotsAddedMessage(listing.status, added);
}

/** What a press on an icon card does, as the user. */
export interface IconPressDeps<Image> {
  listing(app: string, signal?: AbortSignal): Promise<CoverListing | null>;
  /** Uploads the cropped icon through the listing editor's upload; its new image's id. */
  upload(image: Image): Promise<number>;
  /** `appListings.setIcon`: its own checks on size, aspect, type and scan. */
  setIcon(listingId: string, imageId: number): Promise<{ scanPending?: boolean }>;
  /** What `workflow` would cost now, in Buzz. */
  price(workflow: AppCoverWorkflow, signal?: AbortSignal): Promise<number>;
  /** Runs `workflow` on the user's Buzz; its image's URL. */
  generate(workflow: AppCoverWorkflow, signal?: AbortSignal): Promise<string>;
  /** Ingests the generated image at `url` and sets it as the icon; throws a message naming it. */
  attachGenerated(listingId: string, url: string): Promise<{ scanPending?: boolean }>;
}

/** The listing as offered, still editable; throws a message for the user otherwise. */
async function sameListing(
  deps: Pick<IconPressDeps<unknown>, 'listing'>,
  offer: IconOffer,
  signal?: AbortSignal
): Promise<CoverListing> {
  const listing = await deps.listing(offer.app, signal);
  if (!listing || listing.listingId !== offer.listingId) throw new Error(COVER_LISTING_CHANGED);
  if (listing.blockedReason) throw new Error(listing.blockedReason);
  return listing;
}

/**
 * The press on a crop offer: free. The listing must still be the offered one with the same cover,
 * or nothing is uploaded; then exactly the crop the card showed (`image`) is uploaded and set.
 */
export async function setCroppedIcon<Image>(
  deps: Pick<IconPressDeps<Image>, 'listing' | 'upload' | 'setIcon'>,
  offer: IconOffer & { source: 'cover' },
  image: Image,
  signal?: AbortSignal
): Promise<string> {
  const listing = await sameListing(deps, offer, signal);
  if (listing.media?.coverImageId !== offer.coverImageId) throw new Error(COVER_LISTING_CHANGED);
  signal?.throwIfAborted();
  const imageId = await deps.upload(image);
  const set = await deps.setIcon(listing.listingId, imageId);
  return iconSetMessage(listing.status, !!set.scanPending);
}

/**
 * The press on a generate offer: as a cover's (`makeOfferedCover`). The listing must still be the
 * offered one and the price no more than offered, or nothing is spent; then exactly the offered
 * recipe is generated, ingested and set.
 */
export async function makeOfferedIcon<Image>(
  deps: Pick<IconPressDeps<Image>, 'listing' | 'price' | 'generate' | 'attachGenerated'>,
  offer: IconOffer & { source: 'generate' },
  signal?: AbortSignal
): Promise<string> {
  const listing = await sameListing(deps, offer, signal);
  let now: number;
  try {
    now = await deps.price(appIconWorkflow(offer.prompt, offer.seed), signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error(ICON_PRICE_UNCHECKED);
  }
  if (!Number.isFinite(now) || now < 0) throw new Error(ICON_PRICE_UNCHECKED);
  // Never more than the user last saw: the card offers it again at the new price.
  if (now > offer.buzz) throw new IconPriceRoseError(now);
  signal?.throwIfAborted();
  const url = await deps.generate(iconWorkflowFor(offer), signal);
  const set = await deps.attachGenerated(listing.listingId, url);
  return iconSetMessage(listing.status, !!set.scanPending);
}
