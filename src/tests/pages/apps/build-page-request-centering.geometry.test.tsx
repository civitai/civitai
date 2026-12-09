/**
 * `/apps/build` in `request` mode (a signed-in viewer the build gate refuses) — the pitch is
 * CENTRED in the body column and capped at the pitch measure, measured on real geometry.
 *
 * The defect: on a wide screen, a viewer with no store flag (so no rail beside the content)
 * saw the "Build" title and the 960px pitch flush against the left edge of the column, with
 * the rest of the row empty. `AppsBuildRequestLayout` (what the page's request branch renders)
 * passes the layout's own `measure` + `align="center"`, so the title and the pitch centre
 * together.
 *
 * In the `geometry` tier because the claim is about pixels: the real app cascade comes from
 * `test/geometry-setup.tsx`. No module is mocked: the component renders under the app's real
 * providers and tRPC client (`renderWithTrpcWire`); only the network is scripted.
 */
import { afterEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import {
  box,
  cascadeEvidence,
  nextLayout,
  observedViewport,
} from '../../../../test/geometry-setup';
import { installTrpcWire, renderWithTrpcWire } from '../../../../test/trpcWireHarness';
import { AppsBuildRequestLayout } from '~/components/Apps/AppsBuildRequestLayout';

/** The pitch's cap, as a literal: the contract, not a value read back from the code. */
const PITCH_MAX = 960;

/**
 * Two points, so "centred" is not a claim about one width: the operator's ~2256px screen
 * (no rail, ~1260px of surplus) and a common 1440 desktop (~450px of surplus).
 */
const VIEWPORTS = [
  { width: 2256, height: 1200 },
  { width: 1440, height: 900 },
] as const;

let wire: ReturnType<typeof installTrpcWire> | undefined;
afterEach(() => {
  wire?.restore();
  wire = undefined;
});

async function renderAndMeasure(viewport: (typeof VIEWPORTS)[number]) {
  await page.viewport(viewport.width, viewport.height);
  wire = installTrpcWire({
    // The panel asks for the viewer's own request; they have none yet.
    'appAccessRequest.getMine': () => null,
    // `AppProvider`'s own background query.
    'event.getNavBanners': () => [],
  });
  // A signed-in member with NO store flag: no rail, so nothing for the content to line up with.
  renderWithTrpcWire(<AppsBuildRequestLayout />, {
    viewer: { id: 12, username: 'member' },
    flags: {},
  });
  await expect.element(page.getByTestId('apps-build-pitch')).toBeInTheDocument();
  await nextLayout();

  const column = document.querySelector('[data-apps-chrome="body-column"]') as HTMLElement;
  const pitch = document.querySelector('[data-testid="apps-build-pitch"]') as HTMLElement;
  const title = page.getByRole('heading', { level: 2, name: 'Build' }).element();
  const c = box(column);
  const p = box(pitch);
  const t = box(title);
  return {
    observed: observedViewport(),
    // Positive control on the cascade: Tailwind's utilities resolve only when the real
    // stylesheet loaded, so a pass here cannot be a measurement of an unstyled tree.
    cascadeLoaded: cascadeEvidence().tailwindFlexUtilityResolves,
    hasRail: document.querySelector('[data-apps-chrome="rail"]') !== null,
    columnWidth: c.width,
    leftGap: p.left - c.left,
    rightGap: c.right - p.right,
    pitchWidth: p.width,
    pitchLeft: p.left,
    titleLeft: t.left,
  };
}

describe.each(VIEWPORTS)('/apps/build request mode @$width', (viewport) => {
  test('🔴 the pitch is centred in the body column and capped at the pitch measure', async () => {
    const g = await renderAndMeasure(viewport);
    expect(g.observed).toEqual({ width: viewport.width, height: viewport.height });
    expect(wire?.unscripted).toEqual([]);
    expect(g.cascadeLoaded, 'the app cascade did not load').toBe(true);
    // The case the operator reported: no rail beside the content.
    expect(g.hasRail).toBe(false);
    // Positive control: the column really has room to spare, so "centred" is a real claim
    // (a column no wider than the pitch would put both gaps at 0 whatever the alignment).
    expect(g.columnWidth).toBeGreaterThan(PITCH_MAX + 200);
    // Capped, and not collapsed to its content either.
    expect(g.pitchWidth).toBeLessThanOrEqual(PITCH_MAX);
    expect(g.pitchWidth).toBeGreaterThan(PITCH_MAX - 2);
    expect(
      Math.abs(g.leftGap - g.rightGap),
      `left gap ${g.leftGap}px vs right gap ${g.rightGap}px`
    ).toBeLessThanOrEqual(2);
  });

  test('the title starts at the pitch’s left edge (they centre together)', async () => {
    const g = await renderAndMeasure(viewport);
    expect(g.cascadeLoaded).toBe(true);
    expect(Math.abs(g.titleLeft - g.pitchLeft)).toBeLessThanOrEqual(1);
    // …and that edge is not the column's own left edge (which is where it sat before).
    expect(g.leftGap).toBeGreaterThan(100);
  });
});
