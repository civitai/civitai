/**
 * `/models/[id]`'s `ssrModelShellHero` shell (`ssrSignedInSkipPrefetch`'s `skip` arm), measured as
 * a page load: the real model page under the app cascade and `_app`'s providers
 * (`model-page-shell-hero.harness.tsx`; the network is scripted), its server HTML painted,
 * hydrated until the full page has mounted, and then the queries the `skip` arm leaves to the
 * client answered.
 *
 * The claim: the first carousel picture (the page's most common largest paint) is in the server
 * HTML, and its box does not move or change size from the shell to the full page with every query
 * answered — it is the same `<img>` node throughout — and the browser scores no layout shift.
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import type { Viewport } from '../../../../test/geometry-setup';
import {
  box,
  cascadeEvidence,
  nextLayout,
  observedViewport,
} from '../../../../test/geometry-setup';
import type { LoadedPage, PageProps } from './model-page-shell-hero.harness';
import { HERO_URL, loadModelPage, pictures } from './model-page-shell-hero.harness';
import * as F from './model-page-fixture';

// The page module's getServerSideProps graph (server-only; Next strips it from client builds).
vi.mock('~/server/utils/server-side-helpers', () => ({
  createServerSideProps: () => async () => ({ props: {} }),
}));
vi.mock('~/server/page-data/model-detail', () => ({ resolveModelDetailPageData: vi.fn() }));
// The App Router's hooks have no router outside Next; the page's path and query are what they return.
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  usePathname: () => '/models/4201/lantern-glow-portrait-lora',
  useSearchParams: () => new URLSearchParams('modelVersionId=9301'),
}));

const DESKTOPS: Viewport[] = [
  { width: 1366, height: 768 },
  // At and above 1440 the ad rail's column is reserved beside the content.
  { width: 1920, height: 1080 },
];
const PHONE: Viewport = { width: 390, height: 844 };
/** The first picture's shape (`IMAGES[0]` in the harness), as a literal. */
const HERO_ASPECT = 1600 / 900;

let loaded: LoadedPage | undefined;
afterEach(() => {
  loaded?.unmount();
  loaded = undefined;
});

/**
 * The box the first carousel picture fills: its slide's aspect-ratio frame. The `<img>` itself has
 * no height until the picture loads, and nothing loads here (the CDN is not reachable).
 */
const frame = (img: HTMLImageElement) => {
  let el: HTMLElement | null = img;
  while (el && !el.style.aspectRatio) el = el.parentElement;
  if (!el) throw new Error('the first carousel picture has no aspect-ratio frame');
  return el;
};
/**
 * Where the picture is: its frame's whole box, and the `<img>`'s place and width (its height is the
 * broken-image placeholder's until a load that never comes, and changes when the load fails).
 */
const measure = (img: HTMLImageElement | undefined) => {
  if (!img) return null;
  const { top, left, width } = box(img);
  return { img: { top, left, width }, frame: box(frame(img)) };
};
const hero = (root: ParentNode) =>
  pictures(root).find((img) => img.getAttribute('src')?.includes(HERO_URL));

/**
 * The server HTML painted, hydrated until the full page has mounted, then the client's queries
 * answered. Returns the first carousel picture's box at each point, whether it stayed the same node,
 * and the layout shift the browser scored from the moment the server HTML was on screen.
 */
async function loadPage(viewport: Viewport, props: PageProps) {
  await page.viewport(viewport.width, viewport.height);
  // The resize can land after `page.viewport` resolves; the server render must see the same width
  // as hydration.
  await expect.poll(observedViewport).toEqual(viewport);
  await nextLayout();

  let serverImg: HTMLImageElement | undefined;
  let server: ReturnType<typeof measure> = null;
  const shifts: { value: number; hadRecentInput: boolean }[] = [];
  const observer = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) shifts.push(e as unknown as (typeof shifts)[number]);
  });
  loaded = await loadModelPage(props, async (host) => {
    await nextLayout();
    serverImg = hero(host);
    server = measure(serverImg);
    observer.observe({ type: 'layout-shift' });
  });
  for (let i = 0; i < 5; i++) await nextLayout();
  const mountedImg = hero(loaded.host);
  const mounted = measure(mountedImg);

  // The queries the `skip` arm left to the client, answered.
  await expect.poll(() => loaded!.wire.callsTo('user.getCreator').length).toBeGreaterThan(0);
  for (let i = 0; i < 10; i++) await nextLayout();
  const landedImg = hero(loaded.host);
  const landed = measure(landedImg);

  for (const e of observer.takeRecords()) shifts.push(e as unknown as (typeof shifts)[number]);
  observer.disconnect();

  return {
    observed: observedViewport(),
    cascadeLoaded: cascadeEvidence().tailwindFlexUtilityResolves,
    /** The server HTML is a shell: the model's description (under the carousel) is not in it. */
    shell: !loaded.html.includes(F.MODEL_DESCRIPTION_MARKER),
    hydrationErrors: loaded.hydrationErrors,
    server: server as ReturnType<typeof measure>,
    mounted,
    landed,
    sameNode: !!serverImg && serverImg === mountedImg && mountedImg === landedImg,
    cls: shifts.filter((s) => !s.hadRecentInput).reduce((sum, s) => sum + s.value, 0),
  };
}

function expectNoMove(g: Awaited<ReturnType<typeof loadPage>>) {
  expect(g.server, 'the first carousel picture is not in the server HTML').not.toBeNull();
  // A real box, so "unchanged" is a claim about a picture on screen, in its own shape.
  expect(g.server!.frame.width).toBeGreaterThan(100);
  expect(Math.abs(g.server!.frame.width / g.server!.frame.height - HERO_ASPECT)).toBeLessThan(0.01);
  expect(g.mounted).toEqual(g.server);
  expect(g.landed).toEqual(g.server);
  expect(g.sameNode, 'the <img> was replaced, not kept').toBe(true);
  expect(g.cls, 'layout shift scored from the server HTML to the landed page').toBeLessThan(0.01);
}

describe.each(DESKTOPS)('/models shell with the hero → full page @$width (desktop)', (viewport) => {
  test('the first carousel picture is in the server HTML, and it does not move', async () => {
    const g = await loadPage(viewport, {
      deferredSsr: true,
      shellHero: true,
      initialMobile: false,
    });
    expect(g.observed).toEqual(viewport);
    expect(g.cascadeLoaded, 'the app cascade did not load').toBe(true);
    expect(g.shell, 'the server HTML was not the shell').toBe(true);
    expect(g.hydrationErrors).toEqual([]);
    expectNoMove(g);
  });
});

describe('/models shell with the hero → full page (phone)', () => {
  test('the first carousel picture is in the server HTML, and it does not move', async () => {
    const g = await loadPage(PHONE, { deferredSsr: true, shellHero: true, initialMobile: true });
    expect(g.observed).toEqual(PHONE);
    expect(g.shell).toBe(true);
    expect(g.hydrationErrors).toEqual([]);
    expectNoMove(g);
  });
});

test('control: the full server render (no shell) at 1366 — the same picture, unmoved', async () => {
  const g = await loadPage(DESKTOPS[0], { deferredSsr: false, initialMobile: false });
  expect(g.shell).toBe(false);
  expect(g.hydrationErrors).toEqual([]);
  expectNoMove(g);
});

test('control: the loader shell (ssrModelShellHero off) has no picture in its server HTML', async () => {
  const g = await loadPage(DESKTOPS[0], { deferredSsr: true, initialMobile: false });
  expect(g.shell).toBe(true);
  expect(g.hydrationErrors).toEqual([]);
  expect(g.server).toBeNull();
  // Positive control for `hero`: the picture is on the page once it has mounted.
  expect(g.mounted).not.toBeNull();
});

/**
 * The model description's clamp (`useClampToElement`, its Spoiler region): its collapsed height and
 * the box it draws. The shell renders no description, so the hook has nothing to measure on mount;
 * the full page that mounts after it in the same `ModelVersionDetails` must measure it then.
 */
const descriptionClamp = (root: ParentNode) => {
  const marker = [...root.querySelectorAll('p')].find(
    (p) => p.textContent === F.MODEL_DESCRIPTION_MARKER
  );
  const region = marker?.closest<HTMLElement>('[role="region"]');
  if (!region) return null;
  return { maxHeight: region.style.maxHeight, height: Math.round(box(region).height) };
};

/** The page loaded as `loadPage` does, then the description clamp once its transition has run. */
async function landedClamp(viewport: Viewport, props: PageProps) {
  await loadPage(viewport, props);
  // The Spoiler animates max-height; read it after the transition.
  await new Promise((r) => setTimeout(r, 400));
  await nextLayout();
  const clamp = descriptionClamp(loaded!.host);
  loaded!.unmount();
  loaded = undefined;
  return clamp;
}

/** `useClampToElement`'s floor (`ModelVersionDetails`'s `minHeight`), as a literal. */
const CLAMP_FLOOR = '460px';

describe.each(DESKTOPS)(
  '/models shell with the hero → full page @$width: description',
  (viewport) => {
    test("the description's clamp is the full render's, not the floor", async () => {
      const full = await landedClamp(viewport, { deferredSsr: false, initialMobile: false });
      const shell = await landedClamp(viewport, {
        deferredSsr: true,
        shellHero: true,
        initialMobile: false,
      });

      // Control: the full render's clamp follows the sidebar (the fixture's long description and
      // tall sidebar put it above the floor), so "equal" is not two floors agreeing.
      expect(full, 'no description clamp on the full render').not.toBeNull();
      expect(full!.maxHeight).not.toBe(CLAMP_FLOOR);
      expect(shell, 'no description clamp after the hero shell').not.toBeNull();
      expect(shell).toEqual(full);
    });
  }
);
