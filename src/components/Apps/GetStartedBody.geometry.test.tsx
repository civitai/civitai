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
 * THE POINTS: 360x780 (`NARROW_PHONE_VIEWPORT`), 390x844 (`PHONE_VIEWPORT`) and 1280x800 (a
 * laptop), named in the titles. The button's width switches at Mantine's `sm` breakpoint, which
 * the points sit well either side of; the breakpoint itself is not probed.
 *
 * THE CARD: the request area sits in `AppAccessRequestCard` (a bordered card, like "What you
 * get"), so on a phone the button fills the card's CONTENT box, not the slot. At 360 the card must
 * not overflow, and the page must not scroll sideways.
 *
 * ⚠️ WHAT THIS DOES NOT MEASURE: the site header and the page's own "Build" title sit above
 * the pitch in production and are not in this fixture. The fold assertions therefore leave a
 * fixed budget for them (`CHROME_BUDGET_PX`) rather than claiming the whole viewport.
 *
 * Built from the REAL `GetStartedBody`, `AppAccessRequestCard` and `RequestAccessCta` (all
 * props-only), so no module is mocked. ⚠️ The open form is not rendered here (it needs tRPC);
 * its text box is `w="100%"` of the same card.
 */
import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import {
  AppAccessRequestCard,
  RequestAccessCta,
} from '~/components/Apps/AppAccessRequest/AppAccessRequestPanel';
import { GetStartedBody } from '~/components/Apps/GetStartedBody';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import {
  box,
  longhand,
  NARROW_PHONE_VIEWPORT,
  PHONE_VIEWPORT,
  renderAtViewport,
} from '../../../test/geometry-setup';

const LAPTOP_VIEWPORT = { width: 1280, height: 800 } as const;

/** Room left above the pitch for the site header and the page title, which are not rendered here. */
const CHROME_BUDGET_PX = 240;

const WRAPPER = 'cta-wrapper';

function render(viewport: { readonly width: number; readonly height: number }) {
  return renderAtViewport(
    <GetStartedBody
      cta={
        <div data-testid={WRAPPER} style={{ width: '100%' }}>
          <AppAccessRequestCard>
            <RequestAccessCta />
          </AppAccessRequestCard>
        </div>
      }
    />,
    viewport
  );
}

const cta = () => page.getByTestId('app-access-request-button');
const whatYouGet = () => page.getByRole('heading', { name: 'What you get' });
const card = () => page.getByTestId('app-access-request-card').element() as HTMLElement;

/** The card's content box (inside its padding): what a full-width child fills. */
function cardContent() {
  const el = card();
  const r = el.getBoundingClientRect();
  const s = getComputedStyle(el);
  const left = r.left + el.clientLeft + parseFloat(s.paddingLeft);
  const width = el.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight);
  return { left, width };
}

describe('the pitch call to action', () => {
  test('🔴 at 390x844 (phone): full width, big, above the fold, before "What you get"', async () => {
    const { observed } = await render(PHONE_VIEWPORT);
    expect(observed).toEqual({ width: 390, height: 844 });
    await expect.element(cta()).toBeVisible();

    const button = box(cta().element());
    expect(button.width).toBeCloseTo(cardContent().width, 0);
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

  test('🔴 at 360x780 (narrow phone): the card fits, nothing scrolls sideways, the button fills the card', async () => {
    const { observed } = await render(NARROW_PHONE_VIEWPORT);
    expect(observed).toEqual({ width: 360, height: 780 });
    await expect.element(cta()).toBeVisible();

    const el = card();
    // Positive control for the overflow reads: the card has a real, non-zero width to compare.
    expect(el.clientWidth).toBeGreaterThan(200);
    expect(el.scrollWidth).toBeLessThanOrEqual(el.clientWidth);
    expect(box(el).right).toBeLessThanOrEqual(NARROW_PHONE_VIEWPORT.width);
    const doc = document.documentElement;
    expect(doc.scrollWidth).toBeLessThanOrEqual(doc.clientWidth);

    const button = box(cta().element());
    const content = cardContent();
    expect(button.width).toBeCloseTo(content.width, 0);
    expect(button.left).toBeCloseTo(content.left, 0);
  });

  /**
   * "Styled like the 'What you get' card": the request card's border, corner radius and padding
   * resolve to the SAME values as that card's. A relation, not literals, so restyling both
   * together stays green; a padded box without the border, or another radius, goes red.
   */
  test('🔴 the request card is styled like the "What you get" card (border, radius, padding)', async () => {
    const { observed } = await render(LAPTOP_VIEWPORT);
    expect(observed).toEqual({ width: 1280, height: 800 });
    await expect.element(cta()).toBeVisible();

    const reference = page.getByTestId('get-started-assistant-feature').element();
    const PROPERTIES = [
      'border-top-width',
      'border-right-width',
      'border-bottom-width',
      'border-left-width',
      'border-top-style',
      'border-top-color',
      'border-top-left-radius',
      'border-top-right-radius',
      'border-bottom-right-radius',
      'border-bottom-left-radius',
      'padding-top',
      'padding-right',
      'padding-bottom',
      'padding-left',
    ];
    const read = (el: Element) => Object.fromEntries(PROPERTIES.map((p) => [p, longhand(el, p)]));
    // The reference really has a border, radius and padding, so equality is not two zeros.
    expect(parseFloat(longhand(reference, 'border-top-width'))).toBeGreaterThan(0);
    expect(longhand(reference, 'border-top-style')).toBe('solid');
    expect(parseFloat(longhand(reference, 'border-top-left-radius'))).toBeGreaterThan(0);
    expect(parseFloat(longhand(reference, 'padding-top'))).toBeGreaterThan(0);
    expect(read(card())).toEqual(read(reference));
  });
});
