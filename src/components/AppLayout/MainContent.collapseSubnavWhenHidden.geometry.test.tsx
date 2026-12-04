/**
 * 🔴 `/apps/build` ON A PHONE: A HIDDEN SUBNAV LEFT A BLANK BAND ABOVE THE APP ASSISTANT.
 *
 * The subnav hides by translating itself away and keeps its layout box, which is right on a page
 * that scrolls: scrolling back up brings it back. The App Assistant is sized to fill the scroller,
 * so nothing there scrolls, and once a scroll inside it (the preview) hid the bar, its height and
 * margin stayed behind as an empty band between the header and the workspace for good. That page
 * opts in with `useCollapseSubnavWhenHidden`: hidden, the bar gives up its box and the workspace grows
 * into it. Every other page keeps the reserved space, pinned by the control below.
 *
 * Renders the real `MainContent` (the real `ScrollArea` and `SubNav`) under a site-shaped shell, at
 * the narrow phone viewport the band was measured on. Stand-ins, named so the scope is plain: the
 * header is an empty 60px box, the announcement slot an empty 44px box and the site tabs an empty
 * 40px box (the live heights), and the workspace a `useFillScrollParent` element holding a
 * scrolling preview.
 */
import type { ReactElement } from 'react';
import { describe, expect, test, vi } from 'vitest';
import {
  cascadeEvidence,
  NARROW_PHONE_VIEWPORT,
  nextLayout,
  renderAtViewport,
} from '../../../test/geometry-setup';
import { useFillScrollParent } from '~/components/Apps/AppAssistant/useFillScrollParent';
import { useSubnavBottom } from '~/hooks/useSubnavBottom';

vi.mock('~/components/User/VerifyEmailBanner', () => ({ VerifyEmailBanner: () => null }));
vi.mock('~/components/AppLayout/NavAnnouncementSlot/NavAnnouncementSlot', () => ({
  // ANNOUNCEMENT_HEIGHT, as a literal: the factory is hoisted above the constant.
  NavAnnouncementSlot: () => <div style={{ height: 44 }} />,
}));

const { MainContent, useCollapseSubnavWhenHidden } = await import(
  '~/components/AppLayout/AppLayout'
);

const HEADER_HEIGHT = 60;
const ANNOUNCEMENT_HEIGHT = 44;
const TABS_HEIGHT = 40;
/** The subnav's `mb-3`. */
const SUBNAV_MARGIN = 12;
/** What the bar costs the page: its two rows and its margin. 96px on the live page. */
const SUBNAV_SPACE = ANNOUNCEMENT_HEIGHT + TABS_HEIGHT + SUBNAV_MARGIN;
/** The workspace's height with the bar shown: the screen less the header and the bar. */
const FILL_BEFORE = 780 - HEADER_HEIGHT - SUBNAV_SPACE;

/**
 * Reads `useSubnavBottom` as the apps rail does. A sibling of the workspace, not part of it: its
 * re-render must not re-render the workspace, or the fill would re-measure on that alone.
 */
function RailProbe() {
  return <div data-testid="rail" data-subnav-bottom={useSubnavBottom()} />;
}

/** A page that opts in, as `/apps/build` does while its workspace is on screen. */
function OptIn() {
  useCollapseSubnavWhenHidden(true);
  return null;
}

/** `overflow` is how far the preview's content runs past the preview, before the bar collapses. */
function Workspace({ overflow }: { overflow?: number }) {
  const ref = useFillScrollParent<HTMLDivElement>();
  const content = overflow == null ? 3000 : FILL_BEFORE + overflow;
  return (
    <div
      ref={ref}
      data-testid="fill"
      style={{ height: 'var(--assistant-fill-height, 900px)', flexShrink: 0 }}
    >
      <div data-testid="preview" style={{ height: '100%', overflowY: 'auto' }}>
        <div style={{ height: content }} />
      </div>
    </div>
  );
}

function Page({ collapse, overflow }: { collapse?: boolean; overflow?: number }) {
  return (
    <div style={{ height: '100dvh', display: 'flex', flexDirection: 'column' }}>
      <div style={{ height: HEADER_HEIGHT, flexShrink: 0 }} />
      <div style={{ display: 'flex', flex: 1, overflow: 'hidden' }}>
        <MainContent subNav={<div style={{ height: TABS_HEIGHT }} />} footer={null}>
          {collapse && <OptIn />}
          <RailProbe />
          <Workspace overflow={overflow} />
        </MainContent>
      </div>
    </div>
  );
}

const q = (selector: string) => document.querySelector<HTMLElement>(selector)!;
const fill = () => q('[data-testid="fill"]').getBoundingClientRect();
const subnav = () => q('[data-subnav]');

async function mount(ui: ReactElement) {
  const { result, observed } = await renderAtViewport(ui, NARROW_PHONE_VIEWPORT);
  expect(observed).toEqual(NARROW_PHONE_VIEWPORT);
  expect(cascadeEvidence().tailwindFlexUtilityResolves, 'the real cascade did not load').toBe(true);
  await nextLayout();
  // The control every case starts from: the bar is shown and the workspace sits a bar below the
  // header, filling the rest of the screen.
  expect(fill().top).toBe(HEADER_HEIGHT + SUBNAV_SPACE);
  expect(fill().height).toBe(NARROW_PHONE_VIEWPORT.height - HEADER_HEIGHT - SUBNAV_SPACE);
  expect(fill().height).toBe(FILL_BEFORE);
  return result;
}

/** A scroll the bar hides on: down past `topZone` and further than `distance` (both 100). */
async function scrollThePreview() {
  const preview = q('[data-testid="preview"]');
  expect(preview.scrollHeight).toBeGreaterThan(preview.clientHeight);
  preview.scrollTop = 400;
  preview.dispatchEvent(new Event('scroll'));
  await vi.waitFor(() => expect(subnav().style.length).toBeGreaterThan(0));
  await nextLayout();
  await nextLayout();
}

describe('MainContent: useCollapseSubnavWhenHidden', () => {
  test('a hidden subnav gives its space to the workspace, which grows into it', async () => {
    await mount(<Page collapse />);
    const before = fill().height;

    await scrollThePreview();

    expect(subnav().getBoundingClientRect().height).toBe(0);
    // (a) No band: the workspace starts where the header ends.
    expect(Math.abs(fill().top - HEADER_HEIGHT)).toBeLessThanOrEqual(1);
    // (b) It grew by exactly what the bar cost, so the screen is filled again.
    expect(fill().height).toBe(before + SUBNAV_SPACE);
    expect(fill().height).toBe(NARROW_PHONE_VIEWPORT.height - HEADER_HEIGHT);
    // Anything pinned below the subnav (the apps rail) follows it to the top.
    await vi.waitFor(() => expect(q('[data-testid="rail"]').dataset.subnavBottom).toBe('0'));
  });

  test('without the opt-in the same scroll keeps the space reserved, as on every other page', async () => {
    await mount(<Page />);
    const before = fill().height;

    await scrollThePreview();

    expect(subnav().style.transform).toBe('translateY(-200%)');
    expect(subnav().getBoundingClientRect().height).toBe(ANNOUNCEMENT_HEIGHT + TABS_HEIGHT);
    expect(fill().top).toBe(HEADER_HEIGHT + SUBNAV_SPACE);
    expect(fill().height).toBe(before);
  });

  /**
   * 🔴 Collapsing grows the workspace, so the scroller that hid the bar can no longer be scrolled as
   * far: here it overflows by 150px, is scrolled to 150 (past both thresholds), and after growing
   * by 96 can only be scrolled to 54, so the browser clamps it under `topZone`. That scroll must not
   * bring the bar back for a one-time 96px jump; only leaving the page does.
   */
  test('stays collapsed when the growth clamps the scroller that hid it under topZone', async () => {
    await mount(<Page collapse overflow={150} />);
    const preview = q('[data-testid="preview"]');
    expect(preview.scrollHeight - preview.clientHeight).toBe(150);
    // Every change of the bar's style: 'collapsed' or 'shown'.
    const changes: string[] = [];
    const seen = new MutationObserver(() => {
      changes.push(subnav().style.display === 'none' ? 'collapsed' : 'shown');
    });
    seen.observe(subnav(), { attributes: true, attributeFilter: ['style'] });

    preview.scrollTop = 150;
    preview.dispatchEvent(new Event('scroll'));
    await vi.waitFor(() => expect(changes).toContain('collapsed'));
    // Frames for the growth, the clamp and the clamp's scroll event to land.
    for (let i = 0; i < 5; i++) await nextLayout();
    seen.disconnect();

    expect(changes).toEqual(['collapsed']);
    expect(subnav().getBoundingClientRect().height).toBe(0);
    expect(fill().height).toBe(FILL_BEFORE + SUBNAV_SPACE);
    // The control: the growth did clamp the preview under `topZone`, so its scroll was dispatched.
    expect(preview.scrollTop).toBe(150 - SUBNAV_SPACE);
  });

  /**
   * Leaving the page: the page that opted in unmounts while the layout stays mounted, as it does on
   * a client navigation (`getLayout` returns `AppLayout` itself, the type `_app` renders for a
   * default page, pinned in `build-page-views.browser.test.tsx`).
   */
  test('the bar comes back, on the same layout, once the page that opted in unmounts', async () => {
    const result = await mount(<Page collapse />);
    await scrollThePreview();
    expect(subnav().getBoundingClientRect().height).toBe(0);
    const bar = subnav();

    await result.rerender(<Page />);
    await nextLayout();

    // The same bar: a remount would show it again on its own.
    expect(subnav()).toBe(bar);

    expect(subnav().style.cssText).toBe('');
    expect(subnav().getBoundingClientRect().height).toBe(ANNOUNCEMENT_HEIGHT + TABS_HEIGHT);
  });
});
