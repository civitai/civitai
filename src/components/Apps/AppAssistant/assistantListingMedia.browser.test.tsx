import { describe, expect, test, vi } from 'vitest';
import type { ChatToolCall } from '@civitai/components-chat/civitai-chat';
import {
  CAPTURE_APP_SCREENSHOTS,
  ICON_CROP_PX,
  SET_APP_ICON,
  type AppCoverWorkflow,
  type CapturedScreenshot,
  type CoverListing,
  type PreviewCapture,
} from '@civitai/app-assistant';
import { createAssistantGate } from '~/components/Apps/AppAssistant/assistantGate';
import { cropCoverToIcon, screenshotFile } from '~/components/Apps/AppAssistant/listingMedia';

/**
 * The store screenshots and icon through the page's gate, as the chat runs them: the tool offers,
 * the card captures (or crops) and shows, and only the press uploads, as the user. And the crop
 * itself, on a real canvas: the square the card sets is the part of the cover `focus` names.
 */

const APP = 'tip-calc';
const LISTING_ID = 'apl_own_64';
const COVER_ID = 3307;
const ctx = { signal: new AbortController().signal, conversationId: 'c', files: [] };
const conv = { conversationId: 'c', reply: 1 };
// A 1×1 JPEG-ish payload: the card only shows it and hands it to the upload.
const IMG = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAEBAQ==';

/** A 1200×600 PNG: red on the left third, green in the middle, blue on the right. */
async function bandedCover(): Promise<string> {
  const canvas = document.createElement('canvas');
  canvas.width = 1200;
  canvas.height = 600;
  const g = canvas.getContext('2d')!;
  for (const [i, colour] of ['#ff0000', '#00ff00', '#0000ff'].entries()) {
    g.fillStyle = colour;
    g.fillRect(i * 400, 0, 400, 600);
  }
  const blob = await new Promise<Blob>((resolve) => canvas.toBlob((b) => resolve(b!), 'image/png'));
  return URL.createObjectURL(blob);
}

/** The colour at (x, y) of `file`, as `[r, g, b]`. */
async function pixel(file: File, x: number, y: number) {
  const bitmap = await createImageBitmap(file);
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const g = canvas.getContext('2d')!;
  g.drawImage(bitmap, 0, 0);
  const [r, gr, b] = g.getImageData(x, y, 1, 1).data;
  return { size: [bitmap.width, bitmap.height], rgb: [r, gr, b] };
}

describe('cropCoverToIcon', () => {
  test.each([
    [0, [255, 0, 0]],
    [0.5, [0, 255, 0]],
    [1, [0, 0, 255]],
  ] as const)('focus %s takes that part of the cover, as a square', async (focus, rgb) => {
    const url = await bandedCover();
    const file = await cropCoverToIcon(url, focus);
    const middle = await pixel(file, ICON_CROP_PX / 2, ICON_CROP_PX / 2);
    expect(middle.size).toEqual([ICON_CROP_PX, ICON_CROP_PX]);
    expect(middle.rgb).toEqual(rgb);
    expect(file.type).toBe('image/png');
    URL.revokeObjectURL(url);
  });

  test('a cover that cannot be read crops nothing, and says so', async () => {
    await expect(
      cropCoverToIcon('https://image.example/x', 0.5, async () => new Response('', { status: 404 }))
    ).rejects.toThrow('The cover could not be read to crop it.');
  });
});

describe('screenshotFile', () => {
  test('carries the capture’s bytes and type', async () => {
    const shot: CapturedScreenshot = {
      view: { path: '/', label: 'Home' },
      form: 'phone',
      data: IMG,
      mimeType: 'image/jpeg',
      width: 390,
      height: 844,
    };
    const file = screenshotFile(shot, 1);
    expect(file.name).toBe('screenshot-2-phone.jpg');
    expect(file.type).toBe('image/jpeg');
    expect(file.size).toBe(atob(IMG).length);
  });
});

function setup(listing: CoverListing) {
  const check = vi.fn(
    async (): Promise<PreviewCapture> => ({
      render: 'ok',
      image: { data: IMG, mimeType: 'image/jpeg', width: 1280, height: 800 },
      why: null,
    })
  );
  const uploadShot = vi.fn(async (_s: CapturedScreenshot, i: number) => 500 + i);
  const addScreenshot = vi.fn(async () => ({ status: 'attached' }));
  const uploadIcon = vi.fn(async (_f: File) => 610);
  const setIcon = vi.fn(async () => ({ scanPending: false }));
  const generate = vi.fn(async (_w: AppCoverWorkflow) => 'https://orchestration.example/i.jpeg');
  const cropCover = vi.fn(async () => new File(['png'], 'icon.png', { type: 'image/png' }));
  const gate = createAssistantGate({
    openApp: () => APP,
    listingMedia: {
      offer: {
        currentApp: () => APP,
        listing: async () => listing,
        price: async () => 31,
        devServerRunning: async () => true,
      },
      capture: { check, responsive: async () => false },
      screenshots: { listing: async () => listing, upload: uploadShot, addScreenshot },
      icon: {
        listing: async () => listing,
        upload: uploadIcon,
        setIcon,
        price: async () => 31,
        generate,
        attachGenerated: async () => ({ scanPending: false }),
      },
      cropCover,
    },
  });
  const run = async (name: string, input: Record<string, unknown>) => {
    await gate.beforeToolCall(name, input, conv);
    const output = await gate.tools[name]!.execute(input, ctx);
    gate.onToolResult({ name, input, output, isError: false });
    const card = gate.tools[name]!.render!({
      id: `call-${name}`,
      name,
      input,
      output,
      state: 'done',
    } as ChatToolCall) as HTMLElement;
    document.body.append(card);
    return card;
  };
  return { run, check, uploadShot, addScreenshot, uploadIcon, setIcon, generate, cropCover };
}

const LISTING: CoverListing = {
  listingId: LISTING_ID,
  blockedReason: null,
  status: 'draft',
  media: {
    icon: false,
    coverImageId: COVER_ID,
    // Never loaded: the crop is a fake here, and the card shows the crop's own object URL. It is
    // https only because an icon offer accepts nothing else.
    // eslint-disable-next-line local-rules/no-unloadable-image-fixture -- never rendered or fetched
    coverUrl: 'https://image.example/c.webp',
    screenshots: 0,
  },
};

describe('through the page’s gate', () => {
  test('screenshots: captured on the offer, uploaded only on the press, only the kept ones', async () => {
    const s = setup(LISTING);
    const card = await s.run(CAPTURE_APP_SCREENSHOTS, {
      views: [
        { path: '/', label: 'Home' },
        { path: '/#/history', label: 'History' },
      ],
    });
    await vi.waitFor(() => expect(card.querySelectorAll('img')).toHaveLength(2));
    expect(s.check).toHaveBeenCalledTimes(2);
    expect(s.uploadShot).not.toHaveBeenCalled();
    const second = card.querySelector(
      '[data-testid=app-assistant-screenshot-keep-1]'
    ) as HTMLInputElement;
    second.click();
    (card.querySelector('[data-testid=app-assistant-screenshots-add]') as HTMLElement).click();
    await vi.waitFor(() => expect(s.addScreenshot).toHaveBeenCalledTimes(1));
    expect(s.uploadShot.mock.calls.map(([shot]) => shot.view.label)).toEqual(['Home']);
    expect(s.addScreenshot).toHaveBeenCalledWith(LISTING_ID, 500);
    card.remove();
  });

  test('icon: the crop is shown, and set only on the press; nothing is generated', async () => {
    const s = setup(LISTING);
    const card = await s.run(SET_APP_ICON, {});
    await vi.waitFor(() =>
      expect(card.querySelector('[data-testid=app-assistant-icon-use]')).not.toBeNull()
    );
    expect(s.cropCover).toHaveBeenCalledWith(
      'https://image.example/c.webp',
      0.5,
      expect.anything()
    );
    expect(s.uploadIcon).not.toHaveBeenCalled();
    (card.querySelector('[data-testid=app-assistant-icon-use]') as HTMLElement).click();
    await vi.waitFor(() => expect(s.setIcon).toHaveBeenCalledWith(LISTING_ID, 610));
    expect(s.uploadIcon).toHaveBeenCalledTimes(1);
    expect(s.generate).not.toHaveBeenCalled();
    card.remove();
  });
});
