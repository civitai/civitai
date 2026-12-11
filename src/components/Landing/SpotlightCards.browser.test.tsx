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
  color: 'indigo',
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

const tiles = () =>
  [...document.querySelectorAll<HTMLElement>('[data-testid="spotlight-tile"]')]
    .filter((tile) => tile.checkVisibility())
    .map((tile) => tile.querySelector('span.font-extrabold')?.textContent);
const counter = () => page.getByText(/^\d+ \/ \d+$/);
const panelColor = () =>
  document.querySelector<HTMLElement>('[data-panel-color].opacity-100')?.dataset.panelColor;
const five = () => [1, 2, 3, 4, 5].map((id) => card(id));

describe('SpotlightCards (the Stage)', () => {
  test('the stage shows the badges, title, hook and buttons, each to its own link', async () => {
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
    // The cover and the title link to the card; one card has no strip, arrows or tiles.
    const cardLinks = page.getByRole('link', { name: 'Card 1', exact: true }).elements();
    expect(cardLinks.map((link) => link.getAttribute('href'))).toEqual([
      '/challenges',
      '/challenges',
    ]);
    await expect
      .element(page.getByRole('button', { name: 'Next featured' }))
      .not.toBeInTheDocument();
    expect(tiles()).toEqual([]);
  });

  test('next brings the first tile on stage and sends the current card to the back; previous reverses it', async () => {
    await renderWithProviders(withSettings(<SpotlightCards items={five()} />));
    await expect.poll(heroTitle).toBe('Card 1');
    await expect.poll(tiles).toEqual(['Card 2', 'Card 3']);
    await expect.element(page.getByText('+2 more')).toBeVisible();
    await expect.element(counter()).toHaveTextContent('1 / 5');

    await page.getByRole('button', { name: 'Next featured' }).click();
    await expect.poll(heroTitle).toBe('Card 2');
    await expect.poll(tiles).toEqual(['Card 3', 'Card 4']);
    await expect.element(counter()).toHaveTextContent('2 / 5');

    await page.getByRole('button', { name: 'Previous featured' }).click();
    await page.getByRole('button', { name: 'Previous featured' }).click();
    await expect.poll(heroTitle).toBe('Card 5');
    // Card 1, sent to the back, comes round first.
    await expect.poll(tiles).toEqual(['Card 1', 'Card 2']);
  });

  test('a tile or a thumbnail jumps to its card', async () => {
    await renderWithProviders(withSettings(<SpotlightCards items={five()} />));

    await page.getByTestId('spotlight-tile').nth(1).click();
    await expect.poll(heroTitle).toBe('Card 3');
    await expect.poll(tiles).toEqual(['Card 4', 'Card 5']);

    await page.getByRole('button', { name: 'Show Card 2' }).click();
    await expect.poll(heroTitle).toBe('Card 2');
    await expect
      .element(page.getByRole('button', { name: 'Show Card 2' }))
      .toHaveAttribute('aria-pressed', 'true');
  });

  test('shows four tiles on a 2560 screen', async () => {
    await page.viewport(2560, 1300);
    await renderWithProviders(withSettings(<SpotlightCards items={[...five(), card(6)]} />));
    await expect.poll(tiles).toEqual(['Card 2', 'Card 3', 'Card 4', 'Card 5']);
    await expect.element(page.getByText('+1 more')).toBeVisible();
  });

  test("the panel takes the active card's colour, indigo by default", async () => {
    await renderWithProviders(
      withSettings(<SpotlightCards items={[card(1), card(2, { color: 'teal' })]} />)
    );
    await expect.poll(panelColor).toBe('indigo');

    await page.getByRole('button', { name: 'Next featured' }).click();
    await expect.poll(panelColor).toBe('teal');
  });

  test('on a phone the stage stacks, with no tiles or arrows, and the strip still jumps', async () => {
    await page.viewport(390, 844);
    await renderWithProviders(withSettings(<SpotlightCards items={five()} />));
    expect(tiles()).toEqual([]);
    expect(page.getByRole('button', { name: 'Next featured' }).query()).toBeNull();

    await page.getByRole('button', { name: 'Show Card 4' }).click();
    await expect.poll(heroTitle).toBe('Card 4');
    await expect.element(counter()).toHaveTextContent('4 / 5');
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
