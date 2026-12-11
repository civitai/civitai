import '@mantine/core/styles.layer.css';
import '~/styles/globals.css';
import { beforeEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import type { SpotlightCardItem } from '~/server/schema/landing-spotlight-card.schema';

import { renderWithProviders } from '../../../test/component-setup';
import { SpotlightCards, SpotlightCardsView } from '~/components/Landing/SpotlightCards';
import { Context, createContentSettingsStore } from '~/providers/BrowserSettingsProvider';

const card = (id: number, overrides: Partial<SpotlightCardItem> = {}): SpotlightCardItem => ({
  id,
  title: `Card ${id}`,
  hook: `Hook ${id}`,
  href: null,
  buttons: [],
  badges: [],
  cover: {
    id: 300 + id,
    url: `cover-${id}`,
    type: 'image',
    width: 512,
    height: 512,
    hash: null,
    metadata: null,
  },
  ...overrides,
});

const settings = createContentSettingsStore({ autoplayGifs: false } as Parameters<
  typeof createContentSettingsStore
>[0]);
const withSettings = (ui: React.ReactElement) => (
  <Context.Provider value={settings}>{ui}</Context.Provider>
);

const hero = () => document.querySelector('[data-testid="spotlight-hero"]') as HTMLElement;
const heroTitle = () => hero().querySelector('h3')?.textContent ?? null;

beforeEach(async () => {
  await page.viewport(1440, 900);
});

describe('SpotlightCards', () => {
  test('the hero shows the badges, title, hook and buttons, each to its own link', async () => {
    await renderWithProviders(
      withSettings(
        <SpotlightCards
          items={[
            card(1, {
              href: '/challenges',
              badges: [
                { label: 'New launch', color: 'green' },
                { label: 'Limited', color: 'red' },
              ],
              buttons: [
                { label: 'Enter now', href: '/challenges/12' },
                { label: 'Read the rules', href: 'https://education.civitai.com/rules' },
              ],
            }),
          ]}
        />
      )
    );

    await expect.element(page.getByRole('heading', { name: 'Card 1' })).toBeVisible();
    await expect.element(page.getByText('Hook 1')).toBeVisible();
    await expect.element(page.getByText('New launch')).toBeVisible();
    await expect.element(page.getByText('Limited')).toBeVisible();
    await expect
      .element(page.getByRole('link', { name: 'Enter now' }))
      .toHaveAttribute('href', '/challenges/12');
    // Off-site: the leaving-the-site page, never the destination itself.
    const external = page.getByRole('link', { name: 'Read the rules' }).element();
    expect(external.getAttribute('href')).toMatch(/^\/leaving\?/);
    expect(decodeURIComponent(external.getAttribute('href')!)).toContain(
      'https://education.civitai.com/rules'
    );
    // The whole card links too, without nesting the buttons inside that link.
    const cardLink = page.getByRole('link', { name: 'Card 1', exact: true }).element();
    expect(cardLink.getAttribute('href')).toBe('/challenges');
    expect(cardLink.querySelector('a')).toBeNull();
  });

  test('a small tile without a link brings its card into the hero, buttons and all', async () => {
    await renderWithProviders(
      withSettings(
        <SpotlightCards
          items={[
            card(1, { href: '/models/1' }),
            card(2, { buttons: [{ label: 'Try it', href: '/generate' }] }),
            card(3, { href: '/models/3' }),
          ]}
        />
      )
    );
    expect(heroTitle()).toBe('Card 1');
    await expect.element(page.getByRole('link', { name: 'Try it' })).not.toBeInTheDocument();
    // A tile with a link goes there.
    await expect
      .element(page.getByRole('link', { name: /Card 3/ }))
      .toHaveAttribute('href', '/models/3');

    await page.getByRole('button', { name: /Card 2/ }).click();

    expect(heroTitle()).toBe('Card 2');
    await expect
      .element(page.getByRole('link', { name: 'Try it' }))
      .toHaveAttribute('href', '/generate');
    // The previous hero is now a tile.
    await expect.element(page.getByRole('link', { name: /Card 1/ })).toBeVisible();
  });
});

describe('SpotlightCardsView', () => {
  const show = (cards: SpotlightCardItem[] | undefined) =>
    renderWithProviders(
      withSettings(
        <SpotlightCardsView cards={cards} frame={(node) => <div data-testid="frame">{node}</div>} />
      )
    );

  test('renders nothing while loading, when no card is live or when the read failed', async () => {
    const empty = await show([]);
    expect(document.querySelector('[data-testid="frame"]')).toBeNull();
    expect(document.querySelector('[data-testid="spotlight-hero"]')).toBeNull();
    await empty.unmount();
    await show(undefined);
    expect(document.querySelector('[data-testid="frame"]')).toBeNull();
    expect(document.querySelector('[data-testid="spotlight-hero"]')).toBeNull();
  });

  test('renders the live cards inside the frame', async () => {
    await show([card(1, { badges: [{ label: 'Fresh', color: 'teal' }] })]);
    await expect
      .element(page.getByTestId('frame').getByRole('heading', { name: 'Card 1' }))
      .toBeVisible();
    await expect.element(page.getByText('Fresh')).toBeVisible();
  });
});
