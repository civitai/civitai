import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { GetStartedBody } from '~/components/Apps/GetStartedBody';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../test/component-setup';

// GetStartedBody is the PUBLIC "App builders" landing body — what a viewer WITHOUT builder
// access sees. Pure presentational (no tRPC / no network) so it renders in isolation; its one
// prop is the call-to-action slot, which `AppsBuildBody` fills with the Request access panel.
//
// NOTE: this env does not load `@mantine/core/styles.css`, so we assert
// presence / hrefs / accessible names / text — never computed styles.

// Literal on purpose: these are the contract the page's other suites and the stories share,
// and importing them from the component would let a rename pass unnoticed.
const AGENT_CARD = 'apps-agent-onboarding';
const MANUAL_TOGGLE = 'apps-manual-setup-toggle';
const MANUAL_REGION = 'apps-manual-setup';
const HEADLINE = 'Build your own AI app, no code needed';
const CTA = 'test-cta';
const Cta = () => <button data-testid={CTA}>Request access</button>;

/** True when `b` comes after `a` in document order. */
const follows = (a: Element, b: Element) =>
  Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

describe('GetStartedBody (public App builders landing)', () => {
  test('renders the hero headline, which leads with the assistant', async () => {
    renderWithProviders(<GetStartedBody />);
    await expect
      .element(page.getByRole('heading', { name: HEADLINE, level: 1 }))
      .toBeInTheDocument();
  });

  test('renders the "What you get" heading and NOT publish', async () => {
    renderWithProviders(<GetStartedBody />);
    await expect.element(page.getByRole('heading', { name: 'What you get' })).toBeInTheDocument();
    // Publishing was removed from this page entirely.
    expect(page.getByRole('heading', { name: 'Publish' }).elements()).toHaveLength(0);
  });

  /**
   * 🔴 THE CALL TO ACTION SITS IN THE HERO, ABOVE "WHAT YOU GET", AND NOTHING IS BETWEEN THE
   * HEADLINE AND IT BUT THE PITCH. It used to sit at the very bottom, under a full-width banner
   * image and the whole feature list, so it was below the fold on every screen.
   */
  test('🔴 the order is headline, call to action, "What you get"', async () => {
    await renderWithProviders(<GetStartedBody cta={<Cta />} />);
    const located = [
      page.getByRole('heading', { name: HEADLINE, level: 1 }),
      page.getByTestId(CTA),
      page.getByRole('heading', { name: 'What you get' }),
    ];
    for (const locator of located) await expect.element(locator).toBeInTheDocument();

    const order = located.map((locator) => locator.element());
    for (let i = 1; i < order.length; i++) {
      expect(follows(order[i - 1], order[i]), `element ${i} must follow element ${i - 1}`).toBe(
        true
      );
    }
  });

  test('🔴 the hero is text-only: no image anywhere in the body', async () => {
    await renderWithProviders(<GetStartedBody cta={<Cta />} />);
    // Render barrier: an absence assertion before the commit would read an empty container.
    await expect.element(page.getByRole('heading', { name: 'What you get' })).toBeInTheDocument();
    expect(document.querySelectorAll('img')).toHaveLength(0);
  });

  /**
   * 🔴 NO BUILD ROUTE BEFORE ACCESS. This body is the pitch a viewer without builder access
   * sees; the agent prompt and the CLI steps both need access, so neither is offered here.
   *
   * Asserted on PRESENCE in the DOM, not visibility: Mantine's `Collapse` keeps its children
   * mounted while closed, so a collapsed manual setup would still be in the tree and a
   * visibility check would miss it. `Copy command: …` is `CopyableCommand`'s `aria-label`
   * contract, so it catches the CLI steps in ANY wrapper, not just the old collapse's test ids
   * — queried on the raw DOM because `getByRole` skips what a closed `Collapse` hides.
   */
  test('🔴 renders NO agent card and NO manual CLI setup', async () => {
    await renderWithProviders(<GetStartedBody />);
    // Render barrier: an absence assertion before the commit would read an empty container.
    await expect.element(page.getByRole('heading', { name: 'What you get' })).toBeInTheDocument();

    expect(page.getByTestId(AGENT_CARD).elements()).toHaveLength(0);
    expect(page.getByTestId(MANUAL_TOGGLE).elements()).toHaveLength(0);
    expect(page.getByTestId(MANUAL_REGION).elements()).toHaveLength(0);
    expect(document.querySelectorAll('[aria-label^="Copy command: "]')).toHaveLength(0);
  });

  test('🔴 "What you get" features the AI app builder assistant first, then three points', async () => {
    await renderWithProviders(<GetStartedBody />);
    const feature = page.getByTestId('get-started-assistant-feature');
    await expect
      .element(feature.getByRole('heading', { name: 'An AI-powered app builder assistant' }))
      .toBeInTheDocument();
    await expect.element(feature).toHaveTextContent(/Describe your app in chat/);

    const points = [
      // Exact: the hero pitch also says "Civitai's models".
      page.getByText("Civitai's models", { exact: true }),
      page.getByText('Hosting handled', { exact: true }),
      page.getByText('Sign-in and storage built in', { exact: true }),
    ];
    for (const point of points) await expect.element(point).toBeInTheDocument();
    // The featured card leads the section.
    for (const point of points) {
      expect(follows(feature.element(), point.element())).toBe(true);
    }
  });

  /**
   * 🔴 THE DEVELOPER TOOLKIT IS GONE. The pitch is for people who may not be developers: no
   * CLI / npm package links, and no developer jargon in the feature list.
   */
  test('🔴 no developer toolkit: no links at all, no jargon', async () => {
    await renderWithProviders(<GetStartedBody />);
    await expect.element(page.getByRole('heading', { name: 'What you get' })).toBeInTheDocument();
    expect(page.getByRole('link').elements()).toHaveLength(0);
    const text = document.body.textContent ?? '';
    for (const gone of ['Your toolkit', 'Civitai CLI', '@civitai/', 'key-value', 'UI kit']) {
      expect(text, `"${gone}" must not be on the pitch`).not.toContain(gone);
    }
  });
});
