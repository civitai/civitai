/**
 * `/apps` "My apps" — the launcher grid's geometry and motion.
 *
 * What a viewer would notice: on a phone, names cut off under small icons three to a row (the
 * reason for the icon-only redesign), a sideways scroll, two apps stretched across a desktop
 * page; and motion that ignores `prefers-reduced-motion`. This renders the real `AppsHomeBody`
 * and measures boxes in the `geometry` project, which loads the real app cascade (the harness
 * asserts the cascade arrived first, so a missing stylesheet fails the run instead of
 * reproducing the defect's numbers).
 *
 * The page gutter is modelled as 16px of padding on each side, as the apps container has.
 */
import { describe, expect, test, vi } from 'vitest';
import { cdp } from 'vitest/browser';
import { cleanup } from 'vitest-browser-react';
import {
  NARROW_PHONE_VIEWPORT,
  PHONE_VIEWPORT,
  cascadeEvidence,
  renderAtViewport,
} from '../../../test/geometry-setup';
import { makeTrpcProxy } from '../../../test/trpcProxyStub';
import type * as TrpcMod from '~/utils/trpc';
import type { MyAppRow } from '~/server/services/blocks/my-apps.logic';

const mocks = vi.hoisted(() => ({ apps: [] as unknown[] }));

vi.mock('~/hooks/useCurrentUser', () => ({ useCurrentUser: () => ({ id: 41, username: 'v' }) }));
vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof TrpcMod>()),
  trpc: makeTrpcProxy(
    {
      'appListings.listMyApps': {
        useQuery: () => ({
          data: { apps: mocks.apps },
          isLoading: false,
          isError: false,
          refetch: vi.fn(),
        }),
      },
      'appListings.hideMyApp': { useMutation: () => ({ mutateAsync: vi.fn() }) },
      'appListings.unhideMyApp': { useMutation: () => ({ mutateAsync: vi.fn() }) },
    },
    { useUtils: () => ({ appListings: { listMyApps: { invalidate: vi.fn() } } }) }
  ),
}));
// `appListings` = store access, so the grid ends in the "Get apps" tile as it does for a viewer.
vi.mock('~/providers/FeatureFlagsProvider', () => ({
  useFeatureFlags: () => ({ appListings: true }),
  useOptionalFeatureFlags: () => ({ appListings: true }),
}));

const { AppsHomeBody } = await import('./AppsHomeBody');

const app = (n: number): MyAppRow => ({
  listingId: `apl_${n}`,
  slug: `app-${n}`,
  name: `App ${n}`,
  category: null,
  iconUrl: null,
  coverUrl: null,
  kind: 'page',
  launchHref: `/apps/run/app-${n}`,
  external: false,
  lastUsedAt: new Date(`2026-10-${10 + n}T00:00:00.000Z`),
});

const DESKTOP = { width: 1280, height: 900 } as const;

/** Wait out every running CSS animation (the staggered mount), so boxes are at rest. */
const settleAnimations = () => Promise.all(document.getAnimations().map((a) => a.finished));

async function tilesAt(viewport: { width: number; height: number }, count: number) {
  mocks.apps = Array.from({ length: count }, (_, i) => app(i + 1));
  await renderAtViewport(
    <div style={{ padding: '0 16px' }}>
      <AppsHomeBody />
    </div>,
    viewport
  );
  // The tiles scale in on mount, and a box measured mid-animation is the scaled one.
  await settleAnimations();
  const grid = document.querySelector('[data-testid="apps-home-grid"]') as HTMLElement;
  const tiles = [...document.querySelectorAll('[data-testid="apps-home-tile"]')].map((t) =>
    t.getBoundingClientRect()
  );
  const getApps = (
    document.querySelector('[data-testid="apps-home-get-apps-tile"]') as HTMLElement
  ).getBoundingClientRect();
  return {
    grid: grid.getBoundingClientRect(),
    gridEl: grid,
    tiles,
    getApps,
    doc: document.documentElement,
  };
}

/** How many tiles share the first row. */
const firstRow = (tiles: DOMRect[]) => tiles.filter((t) => t.top === tiles[0].top).length;

type Cdp = { send: (method: string, params?: object) => Promise<unknown> };
const client = () => cdp() as unknown as Cdp;

describe('My apps grid', () => {
  test('the harness is measuring the real cascade', async () => {
    await renderAtViewport(<div data-testid="probe" />, DESKTOP);
    const evidence = cascadeEvidence();
    expect(evidence.ruleCount).toBeGreaterThan(2000);
    expect(evidence.tailwindFlexUtilityResolves).toBe(true);
    cleanup();
  });

  test('two apps on a desktop sit side by side at the left, then "Get apps"', async () => {
    const { grid, tiles, getApps } = await tilesAt(DESKTOP, 2);
    expect(tiles).toHaveLength(2);
    expect(tiles[0].left).toBe(grid.left);
    expect(tiles[0].width).toBe(80);
    expect(tiles[1].left - tiles[0].right).toBe(28);
    expect(getApps.left - tiles[1].right).toBe(28);
    expect(getApps.top).toBe(tiles[0].top);
    cleanup();
  });

  test('🔴 a phone (360 and 390 wide) gets FOUR big icons per row, square, with no sideways scroll', async () => {
    for (const vp of [NARROW_PHONE_VIEWPORT, PHONE_VIEWPORT]) {
      const { tiles, gridEl, doc } = await tilesAt(vp, 9);
      expect(firstRow(tiles)).toBe(4);
      // Bigger than the old 60px icon, and the tile is the icon: no name row under it.
      expect(tiles[0].width).toBeGreaterThanOrEqual(64);
      expect(Math.abs(tiles[0].height - tiles[0].width)).toBeLessThanOrEqual(1);
      expect(tiles[1].left - tiles[0].right).toBeCloseTo(16, 0);
      expect(tiles[4].top - tiles[0].bottom).toBeCloseTo(20, 0);
      expect(gridEl.scrollWidth).toBeLessThanOrEqual(gridEl.clientWidth);
      expect(doc.scrollWidth).toBeLessThanOrEqual(vp.width);
      cleanup();
    }
  });

  test('columns grow with the width below sm, and lock to 80px tracks from sm', async () => {
    const below = await tilesAt({ width: 700, height: 900 }, 12);
    expect(firstRow(below.tiles)).toBeGreaterThan(4);
    expect(below.tiles[0].width).toBeGreaterThanOrEqual(64);
    expect(below.tiles[0].width).not.toBe(80);
    cleanup();
    const above = await tilesAt({ width: 800, height: 900 }, 2);
    expect(above.tiles[0].width).toBe(80);
    cleanup();
  });

  test('a long name changes nothing: the tile stays a square icon and its ⋮ stays in the tile', async () => {
    const LONG = 'Pixel Forge Ultra Deluxe Background Remover And Upscaler Studio';
    mocks.apps = [{ ...app(1), name: LONG }];
    await renderAtViewport(
      <div style={{ padding: '0 16px' }}>
        <AppsHomeBody />
      </div>,
      NARROW_PHONE_VIEWPORT
    );
    await settleAnimations();
    const tile = document.querySelector('[data-testid="apps-home-tile"]') as HTMLElement;
    const r = tile.getBoundingClientRect();
    expect(Math.abs(r.height - r.width)).toBeLessThanOrEqual(1);
    expect(tile.innerText.trim()).toBe('P');
    expect(document.querySelectorAll('[data-testid="apps-home-tile-menu"]')).toHaveLength(1);
    cleanup();
  });
});

describe('My apps motion', () => {
  /** The mount animation on a tile and the press/hover transition on its icon. */
  async function motionAt() {
    await tilesAt(PHONE_VIEWPORT, 2);
    const tile = document.querySelector('[data-testid="apps-home-tile"]') as HTMLElement;
    const icon = tile.querySelector('[data-testid="apps-home-tile-launch"] > span') as HTMLElement;
    const t = getComputedStyle(tile);
    const i = getComputedStyle(icon);
    const out = {
      animationName: t.animationName,
      animationDuration: t.animationDuration,
      transitionDurations: i.transitionDuration.split(',').map((d) => d.trim()),
    };
    cleanup();
    return out;
  }

  test('🔴 tiles fade/scale in and icons transition; under prefers-reduced-motion, neither', async () => {
    // Control: without the preference, the motion is there (so the reduced arm below is not
    // passing on a grid that never animated).
    const normal = await motionAt();
    expect(normal.animationName).not.toBe('none');
    expect(normal.animationDuration).toBe('0.2s');
    expect(normal.transitionDurations.some((d) => d !== '0s')).toBe(true);

    await client().send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    try {
      expect(matchMedia('(prefers-reduced-motion: reduce)').matches).toBe(true);
      const reduced = await motionAt();
      expect(reduced.animationName).toBe('none');
      expect(reduced.transitionDurations.every((d) => d === '0s')).toBe(true);
    } finally {
      await client().send('Emulation.setEmulatedMedia', { features: [] });
    }
  });
});
