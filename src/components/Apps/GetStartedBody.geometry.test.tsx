/**
 * THE `/apps/build` PITCH'S CALL TO ACTION, MEASURED AT A PHONE AND A LAPTOP.
 *
 * THE DEFECT THIS PINS: the Request access button sat at the very bottom of the pitch, under
 * a full-width banner image and the whole feature list, so a visitor never saw it without
 * scrolling — at any width. The pitch is now a text-only hero whose call to action is a big
 * button straight under the one-line pitch.
 *
 * WHY THE `geometry` PROJECT: the claims are pixels (above the fold, full width on a phone,
 * natural width on a laptop), which need the real Mantine cascade and an explicit viewport;
 * the `component` tier has neither (see `test/geometry-setup.tsx`).
 *
 * THE TWO POINTS: 390x844 (`PHONE_VIEWPORT`) and 1280x800 (a laptop), named in the titles.
 * The button's width switches at Mantine's `sm` breakpoint, which both points sit well either
 * side of; the breakpoint itself is not probed.
 *
 * ⚠️ WHAT THIS DOES NOT MEASURE: the site header and the page's own "Build" title sit above
 * the pitch in production and are not in this fixture. The fold assertions therefore leave a
 * fixed budget for them (`CHROME_BUDGET_PX`) rather than claiming the whole viewport.
 *
 * Built from the REAL `GetStartedBody` and the REAL `RequestAccessCta` (both props-only), so
 * no module is mocked.
 */
import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { RequestAccessCta } from '~/components/Apps/AppAccessRequest/AppAccessRequestPanel';
import { GetStartedBody } from '~/components/Apps/GetStartedBody';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { box, PHONE_VIEWPORT, renderAtViewport } from '../../../test/geometry-setup';

const LAPTOP_VIEWPORT = { width: 1280, height: 800 } as const;

/** Room left above the pitch for the site header and the page title, which are not rendered here. */
const CHROME_BUDGET_PX = 240;

const WRAPPER = 'cta-wrapper';

function render(viewport: { readonly width: number; readonly height: number }) {
  return renderAtViewport(
    <GetStartedBody
      cta={
        <div data-testid={WRAPPER} style={{ width: '100%' }}>
          <RequestAccessCta />
        </div>
      }
    />,
    viewport
  );
}

const cta = () => page.getByTestId('app-access-request-button');
const whatYouGet = () => page.getByRole('heading', { name: 'What you get' });

describe('the pitch call to action', () => {
  test('🔴 at 390x844 (phone): full width, big, above the fold, before "What you get"', async () => {
    const { observed } = await render(PHONE_VIEWPORT);
    expect(observed).toEqual({ width: 390, height: 844 });
    await expect.element(cta()).toBeVisible();

    const button = box(cta().element());
    const wrapper = box(page.getByTestId(WRAPPER).element());
    expect(button.width).toBeCloseTo(wrapper.width, 0);
    // Mantine `xl` is a 60px button; the old one was the 36px default.
    expect(button.height).toBeGreaterThanOrEqual(54);
    expect(button.bottom).toBeLessThanOrEqual(PHONE_VIEWPORT.height - CHROME_BUDGET_PX);
    expect(button.bottom).toBeLessThanOrEqual(box(whatYouGet().element()).top);
  });

  test('🔴 at 1280x800 (laptop): natural width, big, above the fold', async () => {
    const { observed } = await render(LAPTOP_VIEWPORT);
    expect(observed).toEqual({ width: 1280, height: 800 });
    await expect.element(cta()).toBeVisible();

    const button = box(cta().element());
    const wrapper = box(page.getByTestId(WRAPPER).element());
    // Not stretched across a laptop screen.
    expect(button.width).toBeLessThan(wrapper.width / 2);
    expect(button.height).toBeGreaterThanOrEqual(54);
    expect(button.bottom).toBeLessThanOrEqual(LAPTOP_VIEWPORT.height - CHROME_BUDGET_PX);
    expect(button.bottom).toBeLessThanOrEqual(box(whatYouGet().element()).top);
  });
});
