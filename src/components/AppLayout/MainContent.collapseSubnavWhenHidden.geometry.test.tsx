/**
 * 🔴 `/apps/build` ON A PHONE: A HIDDEN SUBNAV LEFT A BLANK BAND ABOVE THE APP ASSISTANT.
 *
 * The subnav hides by translating itself away and keeps its layout box, which is right on a page
 * that scrolls: scrolling back up brings it back. The App Assistant is sized to fill the scroller,
 * so nothing there scrolls, and once a scroll inside it (the preview) hid the bar, its height and
 * margin stayed behind as an empty band between the header and the workspace for good. That page
 * opts in to `collapseSubnavWhenHidden`: hidden, the bar gives up its box and the workspace grows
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

const { MainContent } = await import('~/components/AppLayout/AppLayout');

const HEADER_HEIGHT = 60;
const ANNOUNCEMENT_HEIGHT = 44;
const TABS_HEIGHT = 40;
/** The subnav's `mb-3`. */
const SUBNAV_MARGIN = 12;
/** What the bar costs the page: its two rows and its margin. 96px on the live page. */
const SUBNAV_SPACE = ANNOUNCEMENT_HEIGHT + TABS_HEIGHT + SUBNAV_MARGIN;

/**
 * Reads `useSubnavBottom` as the apps rail does. A sibling of the workspace, not part of it: its
 * re-render must not re-render the workspace, or the fill would re-measure on that alone.
 */
function RailProbe() {
  return <div data-testid="rail" data-subnav-bottom={useSubnavBottom()} />;
}

function Workspace() {
  const ref = useFillScrollParent<HTMLDivElement>();
  return (
    <div
      ref={ref}
      data-testid="fill"
      style={{ height: 'var(--assistant-fill-height, 900px)', flexShrink: 0 }}
    >
      <div data-testid="preview" style={{ height: '100%', overflowY: 'auto' }}>
        <div style={{ height: 3000 }} />
      </div>
    </div>
  );
}

function Page({ collapse }: { collapse?: boolean }) {
  return (
    <div style={{ height: '100dvh', display: 'flex', flexDirection: 'column' }}>
      <div style={{ height: HEADER_HEIGHT, flexShrink: 0 }} />
      <div style={{ display: 'flex', flex: 1, overflow: 'hidden' }}>
        <MainContent
          subNav={<div style={{ height: TABS_HEIGHT }} />}
          footer={null}
          collapseSubnavWhenHidden={collapse}
        >
          <RailProbe />
          <Workspace />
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

describe('MainContent: collapseSubnavWhenHidden', () => {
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

  test('a page without the opt-in gets the bar back after one that collapsed it', async () => {
    const result = await mount(<Page collapse />);
    await scrollThePreview();
    expect(subnav().getBoundingClientRect().height).toBe(0);
    const bar = subnav();

    await result.rerender(<Page />);
    await nextLayout();

    // The same bar, as when the layout persists across pages: a remount would reset it anyway.
    expect(subnav()).toBe(bar);

    expect(subnav().style.cssText).toBe('');
    expect(subnav().getBoundingClientRect().height).toBe(ANNOUNCEMENT_HEIGHT + TABS_HEIGHT);
  });
});
