// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import {
  APP_ICON_SIZE,
  CAPTURE_APP_SCREENSHOTS,
  COVER_LISTING_CHANGED,
  ICON_CROP_PX,
  ICON_NO_COVER,
  ICON_NO_PROMPT,
  ICON_PRICE_UNCHECKED,
  IconPriceRoseError,
  LISTING_SCREENSHOT_CAP,
  MEDIA_LISTING_UNREADABLE,
  SCREENSHOTS_CAP_REACHED,
  SCREENSHOTS_NO_PREVIEW,
  SCREENSHOTS_NO_VIEWS,
  SCREENSHOTS_LEFT_NOTHING_ADDED,
  SCREENSHOTS_NONE_KEPT,
  SCREENSHOT_VIEWPORTS,
  SET_APP_ICON,
  addKeptScreenshots,
  appIconWorkflow,
  captureOfferedScreenshots,
  chooseIconSource,
  createListingMediaTools,
  declaresResponsiveViewport,
  iconOfferOf,
  iconSetMessage,
  iconWorkflowFor,
  listingMediaFrom,
  makeOfferedIcon,
  readCoverListing,
  screenshotOfferOf,
  screenshotsAddedMessage,
  screenshotsOverRoom,
  screenshotsPartlyAdded,
  setCroppedIcon,
  squareCrop,
  type AppCoverWorkflow,
  type CaptureOutcome,
  type CapturedScreenshot,
  type CoverListing,
  type IconOffer,
  type ListingMedia,
  type PreviewCapture,
  type ScreenshotOffer,
} from '@civitai/app-assistant';
import {
  addButtonText,
  createIconCards,
  createScreenshotCards,
  nothingCaptured,
  openAppToCapture,
  ICON_DECLINED,
  SCREENSHOTS_DECLINED,
  SCREENSHOTS_OFFER_NOT_LIVE,
} from '~/components/Apps/AppAssistant/assistantListingMedia';
import { createAssistantGate } from '~/components/Apps/AppAssistant/assistantGate';
import { ICON_MAX_BYTES, previewCaptureOf } from '~/components/Apps/AppAssistant/listingMedia';
import {
  MAX_LISTING_ICON_SIZE_BYTES,
  MAX_LISTING_SCREENSHOTS,
  validateListingImage,
} from '~/server/schema/blocks/app-listing.schema';

/**
 * `capture_app_screenshots` and `set_app_icon` only OFFER: the user's press on their card is the one
 * thing that uploads a screenshot, sets an icon or pays for a generated one. These pin the offers,
 * the crop, the cap, the no-preview answer, and that nothing leaves the page before the press.
 */

const APP = 'tip-calc';
// Pairwise distinct, and distinct from every constant asserted: no id equals a count or a price.
const LISTING_ID = 'apl_own_73';
const COVER_ID = 9041;
const COVER_URL = 'https://image.example/cover-9041.webp';
const PRICE = 29;
const SEED = 5113;

const media = (over: Partial<ListingMedia> = {}): ListingMedia => ({
  icon: false,
  coverImageId: COVER_ID,
  coverUrl: COVER_URL,
  screenshots: 2,
  ...over,
});
const listingWith = (over: Partial<ListingMedia> = {}, status = 'draft'): CoverListing => ({
  listingId: LISTING_ID,
  blockedReason: null,
  status,
  media: media(over),
});

function tools(listing: CoverListing | null, running: boolean | null = true) {
  let ids = 0;
  const price = vi.fn(async (_w: AppCoverWorkflow) => PRICE);
  const devServerRunning = vi.fn(async () => running);
  const listingRead = vi.fn(async () => listing);
  const set = createListingMediaTools({
    currentApp: () => APP,
    listing: listingRead,
    price,
    devServerRunning,
    nextId: () => `offer-${++ids}`,
    seed: () => SEED,
  });
  return { set, price, devServerRunning, listingRead };
}

describe('the bounds the media agree with civitai on', () => {
  it('the screenshot cap and the icon byte cap are civitai’s own', () => {
    expect(LISTING_SCREENSHOT_CAP).toBe(MAX_LISTING_SCREENSHOTS);
    expect(ICON_MAX_BYTES).toBe(MAX_LISTING_ICON_SIZE_BYTES);
  });

  it('both capture sizes are valid listing screenshots, and both icon sizes valid icons', () => {
    for (const { width, height } of Object.values(SCREENSHOT_VIEWPORTS))
      expect(validateListingImage({ type: 'image', width, height }, 'screenshot')).toEqual({
        ok: true,
      });
    for (const side of [ICON_CROP_PX, APP_ICON_SIZE])
      expect(validateListingImage({ type: 'image', width: side, height: side }, 'icon')).toEqual({
        ok: true,
      });
    expect(SCREENSHOT_VIEWPORTS.desktop).toMatchObject({ width: 1280, height: 800 });
  });
});

describe('squareCrop', () => {
  it('cuts the largest square, centred by default, drawn at 512', () => {
    expect(squareCrop(1200, 686)).toEqual({ sx: 257, sy: 0, side: 686, out: 512 });
  });

  it('moves along the long side with focus, and never leaves the image', () => {
    expect(squareCrop(1200, 686, 0)).toEqual({ sx: 0, sy: 0, side: 686, out: 512 });
    expect(squareCrop(1200, 686, 1)).toEqual({ sx: 514, sy: 0, side: 686, out: 512 });
    expect(squareCrop(1200, 686, 0.25)).toEqual({ sx: 0, sy: 0, side: 686, out: 512 });
    expect(squareCrop(1200, 686, 0.75)).toEqual({ sx: 514, sy: 0, side: 686, out: 512 });
    expect(squareCrop(1200, 686, 0.6)).toEqual({ sx: 377, sy: 0, side: 686, out: 512 });
    // Out of range and not a number: clamped, and the middle.
    expect(squareCrop(1200, 686, 7)).toEqual(squareCrop(1200, 686, 1));
    expect(squareCrop(1200, 686, Number.NaN)).toEqual(squareCrop(1200, 686, 0.5));
  });

  it('a tall image moves vertically, and a small one is drawn at its own size', () => {
    expect(squareCrop(300, 900, 0.5)).toEqual({ sx: 0, sy: 300, side: 300, out: 300 });
    expect(squareCrop(400, 300)).toEqual({ sx: 50, sy: 0, side: 300, out: 300 });
  });

  it('every crop of a cover civitai takes is an icon civitai takes', () => {
    // The narrowest and the widest cover civitai accepts at its smallest width (640).
    for (const [w, h] of [
      [640, 492],
      [640, 267],
      [1200, 686],
    ]) {
      const { out } = squareCrop(w, h);
      expect(validateListingImage({ type: 'image', width: out, height: out }, 'icon').ok).toBe(
        true
      );
    }
  });
});

describe('chooseIconSource', () => {
  it('crops the cover unless told otherwise, generates without one, and refuses a crop of none', () => {
    expect(chooseIconSource(undefined, true)).toBe('cover');
    expect(chooseIconSource(undefined, false)).toBe('generate');
    expect(chooseIconSource('generate', true)).toBe('generate');
    expect(chooseIconSource('cover', true)).toBe('cover');
    expect(chooseIconSource('cover', false)).toBeNull();
  });
});

describe('set_app_icon (the offer)', () => {
  it('offers a free crop of the cover when there is one: no price asked', async () => {
    const t = tools(listingWith());
    const offer = (await t.set[SET_APP_ICON]!.execute({ focus: 0.3 })) as IconOffer;
    expect(offer).toMatchObject({
      awaitsUser: true,
      iconOffer: 'offer-1',
      app: APP,
      listingId: LISTING_ID,
      listingStatus: 'draft',
      source: 'cover',
      coverImageId: COVER_ID,
      coverUrl: COVER_URL,
      focus: 0.3,
      buzz: 0,
    });
    expect(t.price).not.toHaveBeenCalled();
    expect(iconOfferOf({ name: SET_APP_ICON, input: {}, output: offer, isError: false })).toEqual(
      offer
    );
  });

  it('offers a priced generated icon when there is no cover', async () => {
    const t = tools(listingWith({ coverImageId: null, coverUrl: null }));
    const offer = (await t.set[SET_APP_ICON]!.execute({ prompt: '  a tip jar  ' })) as IconOffer;
    expect(offer).toMatchObject({
      source: 'generate',
      prompt: 'a tip jar',
      seed: SEED,
      buzz: PRICE,
    });
    expect(t.price).toHaveBeenCalledWith(appIconWorkflow('a tip jar', SEED), undefined);
    expect(iconOfferOf({ name: SET_APP_ICON, input: {}, output: offer, isError: false })).toEqual(
      offer
    );
  });

  it('a generated icon is square and as large as asked', () => {
    const input = appIconWorkflow('a jar', SEED).steps[0].input;
    expect([input.width, input.height]).toEqual([APP_ICON_SIZE, APP_ICON_SIZE]);
    expect(iconWorkflowFor({ iconOffer: 'o-7', prompt: 'a jar', seed: SEED }).externalId).toBe(
      'app-icon-o-7'
    );
  });

  it('refuses a crop with no cover, a generate with no prompt, and an unreadable listing', async () => {
    await expect(
      tools(listingWith({ coverImageId: null, coverUrl: null })).set[SET_APP_ICON]!.execute({
        source: 'cover',
      })
    ).rejects.toThrow(ICON_NO_COVER);
    await expect(
      tools(listingWith()).set[SET_APP_ICON]!.execute({ source: 'generate' })
    ).rejects.toThrow(ICON_NO_PROMPT);
    await expect(
      tools({ listingId: LISTING_ID, blockedReason: null, status: 'draft' }).set[
        SET_APP_ICON
      ]!.execute({})
    ).rejects.toThrow(MEDIA_LISTING_UNREADABLE);
  });
});

describe('capture_app_screenshots (the offer)', () => {
  const views = [
    { path: '/', label: 'Calculator' },
    { path: '/#/history', label: 'History' },
  ];

  it('offers the views with the listing’s room: nothing is captured or uploaded here', async () => {
    const t = tools(listingWith({ screenshots: 5 }));
    const offer = (await t.set[CAPTURE_APP_SCREENSHOTS]!.execute({ views })) as ScreenshotOffer;
    expect(offer).toMatchObject({
      awaitsUser: true,
      screenshotOffer: 'offer-1',
      app: APP,
      listingId: LISTING_ID,
      views,
      room: LISTING_SCREENSHOT_CAP - 5,
    });
    expect(
      screenshotOfferOf({ name: CAPTURE_APP_SCREENSHOTS, input: {}, output: offer, isError: false })
    ).toEqual(offer);
  });

  it('at the cap it refuses, and says so', async () => {
    const t = tools(listingWith({ screenshots: LISTING_SCREENSHOT_CAP }));
    await expect(t.set[CAPTURE_APP_SCREENSHOTS]!.execute({ views })).rejects.toThrow(
      SCREENSHOTS_CAP_REACHED
    );
    expect(t.devServerRunning).not.toHaveBeenCalled();
  });

  it('with no dev server running it offers nothing and says to offer starting it', async () => {
    const t = tools(listingWith(), false);
    const out = await t.set[CAPTURE_APP_SCREENSHOTS]!.execute({ views });
    expect(out).toEqual(SCREENSHOTS_NO_PREVIEW);
    expect(SCREENSHOTS_NO_PREVIEW.next_step).toMatch(/ask_choice.*sandbox__dev_server_start/);
    expect(
      screenshotOfferOf({ name: CAPTURE_APP_SCREENSHOTS, input: {}, output: out, isError: false })
    ).toBeNull();
  });

  it('an unknown dev server state still offers: the card says what it finds', async () => {
    const out = await tools(listingWith(), null).set[CAPTURE_APP_SCREENSHOTS]!.execute({ views });
    expect(out).toMatchObject({ awaitsUser: true });
  });

  it('refuses no views, too many, and a path that is not the app’s own', async () => {
    const t = tools(listingWith());
    for (const bad of [
      [],
      [...views, ...views],
      [{ path: 'https://elsewhere.example/', label: 'x' }],
      [{ path: '//elsewhere.example/', label: 'x' }],
      [{ path: '/ok', label: '  ' }],
      [{ path: '/a b', label: 'x' }],
    ])
      await expect(t.set[CAPTURE_APP_SCREENSHOTS]!.execute({ views: bad })).rejects.toThrow(
        SCREENSHOTS_NO_VIEWS
      );
  });
});

describe('the listing read carries the media', () => {
  it('from the editor read’s assets, and none without them', async () => {
    const read = (assets?: unknown) =>
      readCoverListing(
        {
          getMyListingForApp: async () => ({
            appListingId: LISTING_ID,
            status: 'approved',
            editBlockedReason: null,
            ...(assets === undefined ? {} : { assets }),
          }),
        },
        APP
      );
    expect(
      await read({
        icon: { imageId: 12, url: 'https://image.example/i.webp' },
        cover: { imageId: COVER_ID, url: COVER_URL },
        screenshots: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
      })
    ).toEqual({
      listingId: LISTING_ID,
      blockedReason: null,
      status: 'approved',
      media: { icon: true, coverImageId: COVER_ID, coverUrl: COVER_URL, screenshots: 3 },
    });
    expect((await read())?.media).toBeUndefined();
  });

  it('as the runner reads it back, every field checked', () => {
    expect(listingMediaFrom(media())).toEqual(media());
    expect(listingMediaFrom({ ...media(), screenshots: -1 })).toBeNull();
    expect(listingMediaFrom({ ...media(), icon: 'yes' })).toBeNull();
    expect(listingMediaFrom({ ...media(), coverUrl: 'http://image.example/x' })).toEqual(
      media({ coverUrl: null })
    );
  });
});

describe('declaresResponsiveViewport', () => {
  // Spelled in parts: the app's own one-viewport-meta guard (`viewport-fit-cover.test.ts`) scans
  // every source file for the attribute, and these are fixtures of another document.
  const VP = ['view', 'port'].join('');
  it('reads the viewport meta in any attribute order and quoting', () => {
    for (const html of [
      `<meta name="${VP}" content="width=device-width, initial-scale=1.0">`,
      "<META content='initial-scale=1, width=device-width' NAME='viewport' />",
      '<meta name=viewport content="width = device-width">',
    ])
      expect(declaresResponsiveViewport(html)).toBe(true);
    for (const html of [
      `<meta name="${VP}" content="width=1280">`,
      '<meta name="description" content="width=device-width">',
      '<html><head><title>x</title></head></html>',
    ])
      expect(declaresResponsiveViewport(html)).toBe(false);
  });
});

const IMG = 'iVBORw0KGgo=';
const shot = (label: string, form: 'desktop' | 'phone' = 'desktop'): CapturedScreenshot => ({
  view: { path: `/${label}`, label },
  form,
  data: IMG,
  mimeType: 'image/jpeg',
  ...(form === 'phone' ? { width: 390, height: 844 } : { width: 1280, height: 800 }),
});
const okCapture = (w: number, h: number): PreviewCapture => ({
  render: 'ok',
  image: { data: IMG, mimeType: 'image/jpeg', width: w, height: h },
  why: null,
});

describe('captureOfferedScreenshots', () => {
  const views = [
    { path: '/', label: 'Home' },
    { path: '/#/stats', label: 'Stats' },
  ];

  it('captures each view at desktop size, then the first at phone size when responsive', async () => {
    const check = vi.fn(async ({ viewport }: { viewport: string }) =>
      viewport === 'mobile' ? okCapture(390, 844) : okCapture(1280, 800)
    );
    const out = await captureOfferedScreenshots({ check, responsive: async () => true }, { views });
    expect(check.mock.calls.map(([a]) => a)).toEqual([
      { path: '/', viewport: 'desktop' },
      { path: '/#/stats', viewport: 'desktop' },
      { path: '/', viewport: 'mobile' },
    ]);
    expect(out.shots.map((s) => [s.view.label, s.form, s.width, s.height])).toEqual([
      ['Home', 'desktop', 1280, 800],
      ['Stats', 'desktop', 1280, 800],
      ['Home', 'phone', 390, 844],
    ]);
    expect(out.phone).toBe(true);
  });

  it('no phone capture for an app that is not responsive', async () => {
    const check = vi.fn(async () => okCapture(1280, 800));
    const out = await captureOfferedScreenshots(
      { check, responsive: async () => false },
      { views }
    );
    expect(check).toHaveBeenCalledTimes(2);
    expect(out.shots.every((s) => s.form === 'desktop')).toBe(true);
  });

  it('a view that does not render, or gives no image, is a failure and no screenshot', async () => {
    const answers: PreviewCapture[] = [
      { render: 'server_error', image: null, why: 'nothing rendered' },
      { render: 'ok', image: null, why: 'over 256 KiB' },
    ];
    const out = await captureOfferedScreenshots(
      { check: async () => answers.shift()!, responsive: async () => false },
      { views }
    );
    expect(out.shots).toEqual([]);
    expect(out.failures).toEqual([
      'Home: the app did not render (server_error).',
      'Stats: no image came back (over 256 KiB).',
    ]);
  });
});

describe('previewCaptureOf (the sandbox’s preview_check answer)', () => {
  const body = (content: unknown[], isError = false) =>
    JSON.stringify({ jsonrpc: '2.0', id: 'x', result: { content, isError } });

  it('reads the render verdict, the image and its size', () => {
    const text =
      'render: ok\npage_errors: 0\nscreenshot: 1280x800 jpeg q70 120.0 KiB (desktop, viewport) — attached as an image';
    expect(
      previewCaptureOf(
        body([
          { type: 'text', text },
          { type: 'image', data: IMG, mimeType: 'image/jpeg' },
        ])
      )
    ).toEqual({
      render: 'ok',
      image: { data: IMG, mimeType: 'image/jpeg', width: 1280, height: 800 },
      why: null,
    });
  });

  it('as a server-sent event too, and says why there is no image', () => {
    const sse = `event: message\ndata: ${body([
      { type: 'text', text: 'render: blank\nscreenshot: none — nothing rendered' },
    ])}\n\n`;
    expect(previewCaptureOf(sse)).toEqual({
      render: 'blank',
      image: null,
      why: 'nothing rendered',
    });
  });

  it('no answer is an error, not an empty capture', () => {
    expect(() => previewCaptureOf(null)).toThrow();
    expect(() => previewCaptureOf('not json')).toThrow();
  });
});

function offer(over: Partial<ScreenshotOffer> = {}): ScreenshotOffer {
  return {
    awaitsUser: true,
    screenshotOffer: 'offer-s1',
    app: APP,
    listingId: LISTING_ID,
    listingStatus: 'draft',
    views: [{ path: '/', label: 'Home' }],
    room: 3,
    note: '',
    ...over,
  };
}

describe('addKeptScreenshots (the press)', () => {
  function press(listing: CoverListing | null = listingWith()) {
    let next = 700;
    const order: string[] = [];
    const upload = vi.fn(async (s: CapturedScreenshot) => {
      order.push(`upload ${s.view.label}`);
      return next++;
    });
    const addScreenshot = vi.fn(async (_l: string, id: number) => {
      order.push(`add ${id}`);
      return { status: 'attached' };
    });
    return {
      deps: { listing: async () => listing, upload, addScreenshot },
      upload,
      addScreenshot,
      order,
    };
  }

  it('uploads and adds only the kept screenshots, in order', async () => {
    const p = press();
    const said = await addKeptScreenshots(p.deps, offer(), [shot('A'), shot('C', 'phone')]);
    expect(p.order).toEqual(['upload A', 'add 700', 'upload C', 'add 701']);
    expect(p.addScreenshot.mock.calls.map(([l]) => l)).toEqual([LISTING_ID, LISTING_ID]);
    expect(said).toBe(screenshotsAddedMessage('draft', 2));
  });

  it('none kept, too many for the room, or another listing: nothing is uploaded', async () => {
    const none = press();
    await expect(addKeptScreenshots(none.deps, offer(), [])).rejects.toThrow(SCREENSHOTS_NONE_KEPT);
    const full = press(listingWith({ screenshots: LISTING_SCREENSHOT_CAP - 1 }));
    await expect(addKeptScreenshots(full.deps, offer(), [shot('A'), shot('B')])).rejects.toThrow(
      screenshotsOverRoom(1)
    );
    const capped = press(listingWith({ screenshots: LISTING_SCREENSHOT_CAP }));
    await expect(addKeptScreenshots(capped.deps, offer(), [shot('A')])).rejects.toThrow(
      SCREENSHOTS_CAP_REACHED
    );
    const moved = press({ ...listingWith(), listingId: 'apl_other_88' });
    await expect(addKeptScreenshots(moved.deps, offer(), [shot('A')])).rejects.toThrow(
      COVER_LISTING_CHANGED
    );
    for (const p of [none, full, capped, moved]) expect(p.upload).not.toHaveBeenCalled();
  });

  it('leaving the page mid-press stops before the next upload, and says how many went', async () => {
    const p = press();
    const left = new AbortController();
    p.upload.mockImplementationOnce(async () => {
      left.abort();
      return 700;
    });
    await expect(
      addKeptScreenshots(p.deps, offer(), [shot('A'), shot('B'), shot('C')], left.signal)
    ).rejects.toThrow(screenshotsPartlyAdded(1, 3, 'you left the page'));
    expect(p.upload).toHaveBeenCalledTimes(1);
    expect(p.addScreenshot).toHaveBeenCalledTimes(1);
  });

  it('left before the first upload: nothing is uploaded', async () => {
    const p = press();
    const left = new AbortController();
    left.abort();
    await expect(addKeptScreenshots(p.deps, offer(), [shot('A')], left.signal)).rejects.toThrow(
      SCREENSHOTS_LEFT_NOTHING_ADDED
    );
    expect(p.upload).not.toHaveBeenCalled();
    expect(p.addScreenshot).not.toHaveBeenCalled();
  });

  it('a failure part way says exactly how many were added', async () => {
    const p = press();
    p.addScreenshot.mockResolvedValueOnce({ status: 'attached' });
    p.addScreenshot.mockRejectedValueOnce(new Error('screenshot is too large'));
    await expect(
      addKeptScreenshots(p.deps, offer(), [shot('A'), shot('B'), shot('C')])
    ).rejects.toThrow(screenshotsPartlyAdded(1, 3, 'screenshot is too large'));
    expect(p.upload).toHaveBeenCalledTimes(2);
  });
});

const cropOffer = (over: Partial<IconOffer> = {}) =>
  ({
    awaitsUser: true,
    iconOffer: 'offer-i1',
    app: APP,
    listingId: LISTING_ID,
    listingStatus: 'approved',
    note: '',
    source: 'cover',
    coverImageId: COVER_ID,
    coverUrl: COVER_URL,
    focus: 0.5,
    buzz: 0,
    ...over,
  } as IconOffer & { source: 'cover' });
const generateOffer = (over: Partial<IconOffer> = {}) =>
  ({
    awaitsUser: true,
    iconOffer: 'offer-i2',
    app: APP,
    listingId: LISTING_ID,
    listingStatus: 'pending',
    note: '',
    source: 'generate',
    prompt: 'a tip jar',
    seed: SEED,
    buzz: PRICE,
    ...over,
  } as IconOffer & { source: 'generate' });

function iconDeps(listing: CoverListing | null = listingWith(), now = PRICE) {
  return {
    listing: vi.fn(async () => listing),
    upload: vi.fn(async (_f: string) => 812),
    setIcon: vi.fn(async () => ({ scanPending: true })),
    price: vi.fn(async () => now),
    generate: vi.fn(async () => 'https://orchestration.example/icon.jpeg'),
    attachGenerated: vi.fn(async () => ({ scanPending: false })),
  };
}

describe('setCroppedIcon (the crop’s press)', () => {
  it('uploads exactly the shown crop and sets it', async () => {
    const d = iconDeps();
    expect(await setCroppedIcon(d, cropOffer(), 'the-crop')).toBe(iconSetMessage('draft', true));
    expect(d.upload).toHaveBeenCalledWith('the-crop');
    expect(d.setIcon).toHaveBeenCalledWith(LISTING_ID, 812);
    expect(d.generate).not.toHaveBeenCalled();
  });

  it('a cover changed since the offer: nothing is uploaded', async () => {
    const d = iconDeps(listingWith({ coverImageId: COVER_ID + 1 }));
    await expect(setCroppedIcon(d, cropOffer(), 'the-crop')).rejects.toThrow(COVER_LISTING_CHANGED);
    expect(d.upload).not.toHaveBeenCalled();
  });
});

describe('makeOfferedIcon (the generated icon’s press)', () => {
  it('generates exactly the offered recipe at no more than the offered price, then attaches', async () => {
    const d = iconDeps(listingWith({}, 'pending'));
    expect(await makeOfferedIcon(d, generateOffer())).toBe(iconSetMessage('pending', false));
    expect(d.generate).toHaveBeenCalledWith(
      iconWorkflowFor({ iconOffer: 'offer-i2', prompt: 'a tip jar', seed: SEED }),
      undefined
    );
    expect(d.attachGenerated).toHaveBeenCalledWith(
      LISTING_ID,
      'https://orchestration.example/icon.jpeg'
    );
  });

  it('a higher price, an unchecked one, or another listing: nothing is generated', async () => {
    const rose = iconDeps(listingWith(), PRICE + 6);
    await expect(makeOfferedIcon(rose, generateOffer())).rejects.toBeInstanceOf(IconPriceRoseError);
    const unchecked = iconDeps();
    unchecked.price.mockRejectedValueOnce(new Error('what-if down'));
    await expect(makeOfferedIcon(unchecked, generateOffer())).rejects.toThrow(ICON_PRICE_UNCHECKED);
    const moved = iconDeps({ ...listingWith(), listingId: 'apl_other_88' });
    await expect(makeOfferedIcon(moved, generateOffer())).rejects.toThrow(COVER_LISTING_CHANGED);
    for (const d of [rose, unchecked, moved]) expect(d.generate).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------------------------
// The cards: the press is the gate.

const live = (name: string, output: unknown) => ({ name, input: {}, output, isError: false });
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const call = (name: string, output: unknown) =>
  ({ id: 'c1', name, input: {}, output, state: 'done' } as never);

describe('the screenshots card', () => {
  function cards(app = APP) {
    const capture = vi.fn(
      async (): Promise<CaptureOutcome> => ({
        shots: [shot('A'), shot('B'), shot('C', 'phone')],
        failures: [],
        phone: true,
      })
    );
    const keep = vi.fn(
      async (_o: ScreenshotOffer, kept: CapturedScreenshot[]) => `kept ${kept.length}`
    );
    const c = createScreenshotCards({ capture, keep, currentApp: () => app });
    return { c, capture, keep };
  }
  const boxes = (el: HTMLElement) =>
    [...el.querySelectorAll('input[type=checkbox]')] as HTMLInputElement[];
  const add = (el: HTMLElement) =>
    el.querySelector('[data-testid=app-assistant-screenshots-add]') as HTMLButtonElement;

  it('captures a live offer, and uploads nothing until the press, then only the kept ones', async () => {
    const { c, capture, keep } = cards();
    const o = offer({ room: 3 });
    c.onToolResult(live(CAPTURE_APP_SCREENSHOTS, o));
    const el = c.render(call(CAPTURE_APP_SCREENSHOTS, o))!;
    await flush();
    expect(capture).toHaveBeenCalledTimes(1);
    expect(el.querySelectorAll('img')).toHaveLength(3);
    expect(keep).not.toHaveBeenCalled();
    // The user drops the second one.
    const [, second] = boxes(el);
    second!.checked = false;
    second!.dispatchEvent(new Event('change'));
    expect(add(el).textContent).toBe(addButtonText(2));
    expect(keep).not.toHaveBeenCalled();
    add(el).click();
    add(el)?.click();
    await flush();
    expect(keep).toHaveBeenCalledTimes(1);
    expect(keep.mock.calls[0]![1].map((s) => `${s.view.label}/${s.form}`)).toEqual([
      'A/desktop',
      'C/phone',
    ]);
    expect(el.textContent).toContain('kept 2');
  });

  it('never keeps more than the listing’s room: the extra tick does not hold', async () => {
    const { c, keep } = cards();
    const o = offer({ room: 1 });
    c.onToolResult(live(CAPTURE_APP_SCREENSHOTS, o));
    const el = c.render(call(CAPTURE_APP_SCREENSHOTS, o))!;
    await flush();
    const [first, second] = boxes(el);
    expect([first!.checked, second!.checked]).toEqual([true, false]);
    second!.checked = true;
    second!.dispatchEvent(new Event('change'));
    expect(second!.checked).toBe(false);
    add(el).click();
    await flush();
    expect(keep.mock.calls[0]![1]).toHaveLength(1);
  });

  it('Not now uploads nothing', async () => {
    const { c, keep } = cards();
    const o = offer();
    c.onToolResult(live(CAPTURE_APP_SCREENSHOTS, o));
    const el = c.render(call(CAPTURE_APP_SCREENSHOTS, o))!;
    await flush();
    (
      [...el.querySelectorAll('button')].find((b) => b.textContent === 'Not now') as HTMLElement
    ).click();
    add(el)?.click();
    await flush();
    expect(keep).not.toHaveBeenCalled();
    expect(el.textContent).toContain(SCREENSHOTS_DECLINED);
  });

  it('an offer from a saved chat captures nothing; another open app is not captured', async () => {
    const saved = cards();
    const el = saved.c.render(call(CAPTURE_APP_SCREENSHOTS, offer()))!;
    await flush();
    expect(saved.capture).not.toHaveBeenCalled();
    expect(el.textContent).toContain(SCREENSHOTS_OFFER_NOT_LIVE);

    const other = cards('another-app');
    other.c.onToolResult(live(CAPTURE_APP_SCREENSHOTS, offer()));
    const el2 = other.c.render(call(CAPTURE_APP_SCREENSHOTS, offer()))!;
    await flush();
    expect(other.capture).not.toHaveBeenCalled();
    expect(el2.textContent).toContain(openAppToCapture(APP));
  });

  it('nothing captured says why, and offers no button', async () => {
    const { c, capture, keep } = cards();
    capture.mockResolvedValueOnce({
      shots: [],
      failures: ['Home: the app did not render (blank).'],
      phone: false,
    });
    const o = offer();
    c.onToolResult(live(CAPTURE_APP_SCREENSHOTS, o));
    const el = c.render(call(CAPTURE_APP_SCREENSHOTS, o))!;
    await flush();
    expect(el.textContent).toContain(nothingCaptured(['Home: the app did not render (blank).']));
    expect(add(el)).toBeNull();
    expect(keep).not.toHaveBeenCalled();
  });
});

describe('the icon card', () => {
  function cards() {
    const crop = vi.fn(async () => ({ file: new File(['x'], 'icon.png'), url: 'blob:crop' }));
    const setCropped = vi.fn(async () => 'icon set');
    const make = vi.fn(async (_o: IconOffer & { source: 'generate' }) => 'icon made');
    return { c: createIconCards({ crop, setCropped, make }), crop, setCropped, make };
  }
  const button = (el: HTMLElement, id: string) =>
    el.querySelector(`[data-testid=${id}]`) as HTMLButtonElement | null;

  it('shows the crop, and sets it only on the press, once', async () => {
    const { c, crop, setCropped, make } = cards();
    c.onToolResult(live(SET_APP_ICON, cropOffer()));
    const el = c.render(call(SET_APP_ICON, cropOffer()))!;
    await flush();
    expect(crop).toHaveBeenCalledTimes(1);
    expect(el.querySelector('img')?.getAttribute('src')).toBe('blob:crop');
    expect(setCropped).not.toHaveBeenCalled();
    const use = button(el, 'app-assistant-icon-use')!;
    use.click();
    use.click();
    await flush();
    expect(setCropped).toHaveBeenCalledTimes(1);
    expect(make).not.toHaveBeenCalled();
    expect(el.textContent).toContain('icon set');
  });

  it('frees the crop’s preview URL once the card is done (Use or Not now), not before', async () => {
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    try {
      const used = cards();
      used.c.onToolResult(live(SET_APP_ICON, cropOffer()));
      const el = used.c.render(call(SET_APP_ICON, cropOffer()))!;
      await flush();
      expect(revoke).not.toHaveBeenCalled();
      button(el, 'app-assistant-icon-use')!.click();
      await flush();
      expect(revoke.mock.calls).toEqual([['blob:crop']]);

      revoke.mockClear();
      const declined = cards();
      declined.c.onToolResult(live(SET_APP_ICON, cropOffer({ iconOffer: 'offer-i9' })));
      const el2 = declined.c.render(call(SET_APP_ICON, cropOffer({ iconOffer: 'offer-i9' })))!;
      await flush();
      expect(revoke).not.toHaveBeenCalled();
      (
        [...el2.querySelectorAll('button')].find((b) => b.textContent === 'Not now') as HTMLElement
      ).click();
      expect(revoke.mock.calls).toEqual([['blob:crop']]);
    } finally {
      revoke.mockRestore();
    }
  });

  it('a generated icon is paid only on the press; Not now pays nothing', async () => {
    const paid = cards();
    paid.c.onToolResult(live(SET_APP_ICON, generateOffer()));
    const el = paid.c.render(call(SET_APP_ICON, generateOffer()))!;
    await flush();
    expect(paid.make).not.toHaveBeenCalled();
    expect(el.textContent).toContain(`~${PRICE} Buzz`);
    button(el, 'app-assistant-icon-generate')!.click();
    await flush();
    expect(paid.make).toHaveBeenCalledTimes(1);

    const declined = cards();
    declined.c.onToolResult(live(SET_APP_ICON, generateOffer()));
    const el2 = declined.c.render(call(SET_APP_ICON, generateOffer()))!;
    await flush();
    (
      [...el2.querySelectorAll('button')].find((b) => b.textContent === 'Not now') as HTMLElement
    ).click();
    button(el2, 'app-assistant-icon-generate')?.click();
    await flush();
    expect(declined.make).not.toHaveBeenCalled();
    expect(el2.textContent).toContain(ICON_DECLINED);
  });

  it('a higher price at the press asks again at that price', async () => {
    const { c, make } = cards();
    make.mockRejectedValueOnce(new IconPriceRoseError(PRICE + 6));
    c.onToolResult(live(SET_APP_ICON, generateOffer()));
    const el = c.render(call(SET_APP_ICON, generateOffer()))!;
    await flush();
    button(el, 'app-assistant-icon-generate')!.click();
    await flush();
    expect(button(el, 'app-assistant-icon-generate')!.textContent).toContain(`~${PRICE + 6} Buzz`);
    button(el, 'app-assistant-icon-generate')!.click();
    await flush();
    expect(make).toHaveBeenCalledTimes(2);
    expect(make.mock.calls[1]![0]).toMatchObject({ buzz: PRICE + 6 });
  });
});

describe('the screenshots offer through the page’s gate', () => {
  it('drops a capture once another app is open, and says why', async () => {
    let open = APP;
    const listing = listingWith();
    const check = vi.fn(async (): Promise<PreviewCapture> => {
      // The user opens another app while this view is captured.
      open = 'another-app';
      return okCapture(1280, 800);
    });
    const upload = vi.fn(async () => 1);
    const gate = createAssistantGate({
      openApp: () => open,
      listingMedia: {
        offer: {
          currentApp: () => APP,
          listing: async () => listing,
          price: async () => PRICE,
          devServerRunning: async () => true,
        },
        capture: { check, responsive: async () => false },
        screenshots: { listing: async () => listing, upload, addScreenshot: async () => ({}) },
        icon: {
          listing: async () => listing,
          upload: async () => 1,
          setIcon: async () => ({}),
          price: async () => PRICE,
          generate: async () => '',
          attachGenerated: async () => ({}),
        },
        cropCover: async () => new File(['x'], 'icon.png'),
      },
    });
    const input = {
      views: [
        { path: '/', label: 'Home' },
        { path: '/#/stats', label: 'Stats' },
      ],
    };
    const ctx = { signal: new AbortController().signal, conversationId: 'c', files: [] };
    const output = await gate.tools[CAPTURE_APP_SCREENSHOTS]!.execute(input, ctx);
    gate.onToolResult({ name: CAPTURE_APP_SCREENSHOTS, input, output, isError: false });
    const el = gate.tools[CAPTURE_APP_SCREENSHOTS]!.render!(
      call(CAPTURE_APP_SCREENSHOTS, output)
    ) as HTMLElement;
    await flush();
    await flush();
    expect(el.querySelectorAll('img')).toHaveLength(0);
    expect(el.textContent).toContain(
      nothingCaptured([`Home: ${openAppToCapture(APP)}`, `Stats: ${openAppToCapture(APP)}`])
    );
    // The second view was never captured: the switch was seen before it.
    expect(check).toHaveBeenCalledTimes(1);
    expect(upload).not.toHaveBeenCalled();
  });
});
