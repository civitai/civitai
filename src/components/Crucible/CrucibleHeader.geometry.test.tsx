/**
 * Phones must see the crucible cover. The header draws the cover as a background layer behind the
 * info card; on a phone the card is the full width of the screen, so it sat on top of the whole
 * cover. These tests measure where the cover is actually drawn (its `object-fit` box, not its
 * element box) against the card, at a phone width and at a laptop width.
 */
import { afterEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { cleanup } from 'vitest-browser-react';
import { CrucibleStatus, MediaType } from '~/shared/utils/prisma/enums';
import { CrucibleHeader, type CrucibleHeaderData } from '~/components/Crucible/CrucibleHeader';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import {
  cascadeEvidence,
  nextLayout,
  observedViewport,
  PHONE_VIEWPORT,
} from '../../../test/geometry-setup';
import { installTrpcWire, renderWithTrpcWire } from '../../../test/trpcWireHarness';

// The cover's own aspect ratio. Its bytes come from the CDN, which a test cannot count on reaching,
// so where `object-contain` paints it is computed from these dimensions.
const COVER = { width: 1920, height: 1080 };
const COVER_URL = '79bc0307-74b9-4fd8-844c-92f7be102a98';

const LAPTOP_VIEWPORT = { width: 1280, height: 800 } as const;

const crucible: CrucibleHeaderData = {
  id: 527,
  name: 'Hidden World: FIBO 2.0 Edit Challenge',
  description:
    'Start from a famous landscape painting and reveal what has been secretly living in it all along. Keep the scene, add the secret.',
  status: CrucibleStatus.Pending,
  nsfwLevel: 1,
  entryFee: 0,
  seededPrizePool: 750000,
  buzzType: 'green',
  startAt: null,
  endAt: null,
  contentType: MediaType.image,
  user: { id: 1, username: 'host', deletedAt: null, image: null } as never,
  image: { id: 1, url: COVER_URL, name: null, nsfwLevel: 1, ...COVER },
  heroImage: null,
  _count: { entries: 0 },
  paidEntryCount: 0,
  entrantCount: 0,
};

type Rect = { top: number; right: number; bottom: number; left: number };

/** Where an `object-fit: contain | cover` image actually paints, clipped to its element box. */
function paintedRect(img: HTMLImageElement): Rect {
  const r = img.getBoundingClientRect();
  const fit = getComputedStyle(img).objectFit;
  const ratio = COVER.width / COVER.height;
  let width = r.width;
  let height = r.height;
  if (fit === 'contain') {
    if (r.width / r.height > ratio) width = r.height * ratio;
    else height = r.width / ratio;
  }
  const left = r.left + (r.width - width) / 2;
  const top = r.top + (r.height - height) / 2;
  return { left, top, right: left + width, bottom: top + height };
}

function overlapArea(a: Rect, b: Rect) {
  const w = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
  const h = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
  return w * h;
}

const area = (r: Rect) => (r.right - r.left) * (r.bottom - r.top);

/** Covers a viewer can see: drawn, not blurred, not near-transparent. */
function visibleCovers() {
  return Array.from(document.querySelectorAll<HTMLImageElement>(`img[src*="${COVER_URL}"]`)).filter(
    (img) => {
      const s = getComputedStyle(img);
      const r = img.getBoundingClientRect();
      return (
        s.display !== 'none' &&
        s.filter === 'none' &&
        Number(s.opacity) >= 0.6 &&
        r.width > 0 &&
        r.height > 0
      );
    }
  );
}

function card() {
  const title = document.querySelector('h1');
  if (!title) throw new Error('header title not rendered');
  return title.closest('.rounded-xl')!.getBoundingClientRect();
}

async function render(viewport: { width: number; height: number }) {
  await page.viewport(viewport.width, viewport.height);
  // The header's follow toggle and menus query in the background; none of them decide the layout.
  installTrpcWire({});
  renderWithTrpcWire(<CrucibleHeader crucible={crucible} />, {
    viewer: { id: 2, username: 'viewer' },
    flags: {},
  });
  await expect.element(page.getByRole('heading', { level: 1 })).toBeVisible();
  await nextLayout();
  expect(observedViewport()).toEqual(viewport);
  expect(cascadeEvidence().tailwindFlexUtilityResolves).toBe(true);
}

afterEach(() => cleanup());

describe('CrucibleHeader cover', () => {
  test('at 390px the cover is drawn full width and the card covers none of it', async () => {
    await render(PHONE_VIEWPORT);

    const covers = visibleCovers().map(paintedRect);
    expect(covers.length).toBeGreaterThan(0);
    const cardRect = card();
    const clear = covers.filter((r) => overlapArea(r, cardRect) === 0);

    expect(clear).toHaveLength(1);
    const [cover] = clear;
    expect(cover.right - cover.left).toBeGreaterThanOrEqual(PHONE_VIEWPORT.width - 1);
    // 16:9, uncropped.
    expect(Math.round(area(cover))).toBe(Math.round(PHONE_VIEWPORT.width ** 2 * (9 / 16)));
    // Above the card, so it is the first thing under the Back button.
    expect(cover.bottom).toBeLessThanOrEqual(cardRect.top);
  });

  test('at 1280px the header keeps the cover as the background behind the card', async () => {
    await render(LAPTOP_VIEWPORT);

    const covers = visibleCovers();
    expect(covers).toHaveLength(1);
    // The background layer: positioned, filling the hero.
    expect(getComputedStyle(covers[0]).position).toBe('absolute');
    expect(getComputedStyle(covers[0]).objectFit).toBe('contain');
  });
});
