import '@mantine/core/styles.layer.css';
import '~/styles/globals.css';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cdp, page } from 'vitest/browser';
import type { SpotlightCardItem } from '~/server/schema/landing-spotlight-card.schema';

import { renderWithProviders } from '../../../test/component-setup';
import { SpotlightCards, SpotlightCardsView } from '~/components/Landing/SpotlightCards';
import { SPOTLIGHT_ADVANCE_MS } from '~/components/Landing/SpotlightLayout';
import { Context, createContentSettingsStore } from '~/providers/BrowserSettingsProvider';

const card = (id: number, overrides: Partial<SpotlightCardItem> = {}): SpotlightCardItem => ({
  id,
  title: `Card ${id}`,
  hook: `Hook ${id}`,
  href: null,
  buttons: [],
  badges: [],
  color: 'indigo',
  songId: null,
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

type Cdp = { send: (method: string, params?: object) => Promise<unknown> };
const client = () => cdp() as unknown as Cdp;
const tick = (ms = SPOTLIGHT_ADVANCE_MS) =>
  act(async () => {
    vi.advanceTimersByTime(ms);
  });

beforeEach(async () => {
  await page.viewport(1440, 900);
  // The stage holds while a pointer is over it, and a pointer another test left where it renders would
  // hold it. Park it in a corner the stage misses.
  await client().send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 899 });
});

afterEach(async () => {
  vi.useRealTimers();
  await client().send('Emulation.setEmulatedMedia', { features: [] });
});

const counter = () => page.getByText(/^\d+ \/ \d+$/);
const tiles = () =>
  [...document.querySelectorAll('[data-testid="spotlight-tile"]')].map(
    (tile) => tile.getAttribute('aria-label')?.replace(/^Show /, '') ?? ''
  );
const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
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
    // The cover and the title link to the card; one card has no strip or arrows.
    const cardLinks = page.getByRole('link', { name: 'Card 1', exact: true }).elements();
    expect(cardLinks.map((link) => link.getAttribute('href'))).toEqual([
      '/challenges',
      '/challenges',
    ]);
    await expect
      .element(page.getByRole('button', { name: 'Next featured' }))
      .not.toBeInTheDocument();
  });

  test('next and previous step through the cards, wrapping round the ends', async () => {
    await renderWithProviders(withSettings(<SpotlightCards items={five()} />));
    await expect.poll(heroTitle).toBe('Card 1');
    await expect.element(counter()).toHaveTextContent('1 / 5');

    await page.getByRole('button', { name: 'Next featured' }).click();
    await expect.poll(heroTitle).toBe('Card 2');
    await expect.element(counter()).toHaveTextContent('2 / 5');

    await page.getByRole('button', { name: 'Previous featured' }).click();
    await page.getByRole('button', { name: 'Previous featured' }).click();
    await expect.poll(heroTitle).toBe('Card 5');
    await expect.element(counter()).toHaveTextContent('5 / 5');

    await page.getByRole('button', { name: 'Next featured' }).click();
    await expect.poll(heroTitle).toBe('Card 1');
  });

  test('where no upcoming card fits, a thumbnail strip jumps to its card', async () => {
    await page.viewport(820, 900);
    await renderWithProviders(withSettings(<SpotlightCards items={five()} />));
    // The upcoming cards are decided after the section is measured: let that land first.
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    expect(tiles()).toEqual([]);

    await page.getByRole('button', { name: 'Show Card 3' }).click();
    await expect.poll(heroTitle).toBe('Card 3');
    await expect
      .element(page.getByRole('button', { name: 'Show Card 3' }))
      .toHaveAttribute('aria-pressed', 'true');
    await expect.element(counter()).toHaveTextContent('3 / 5');
  });

  test('the upcoming cards stand to the right, as many as fit, and next rotates them', async () => {
    await renderWithProviders(withSettings(<SpotlightCards items={five()} />));
    await expect.poll(tiles).toEqual(['Card 2', 'Card 3', 'Card 4']);
    // With the cards there, the strip is not shown.
    expect(page.getByRole('button', { name: 'Show Card 1' }).query()).toBeNull();

    await page.getByRole('button', { name: 'Next featured' }).click();
    await expect.poll(heroTitle).toBe('Card 2');
    await expect.poll(tiles).toEqual(['Card 3', 'Card 4', 'Card 5']);

    await page.getByRole('button', { name: 'Next featured' }).click();
    await page.getByRole('button', { name: 'Next featured' }).click();
    await expect.poll(tiles).toEqual(['Card 5', 'Card 1', 'Card 2']);
  });

  test('an upcoming card jumps to itself', async () => {
    await renderWithProviders(withSettings(<SpotlightCards items={five()} />));
    await page.getByRole('button', { name: 'Show Card 3' }).click();
    await expect.poll(heroTitle).toBe('Card 3');
    await expect.element(counter()).toHaveTextContent('3 / 5');
    await expect.poll(tiles).toEqual(['Card 4', 'Card 5', 'Card 1']);
  });

  test('a wide screen shows at most four upcoming cards, leaving the rest to the words', async () => {
    await page.viewport(2560, 1200);
    await renderWithProviders(
      withSettings(<SpotlightCards items={[...five(), card(6), card(7)]} />)
    );
    await expect.poll(tiles).toEqual(['Card 2', 'Card 3', 'Card 4', 'Card 5']);
  });

  test('with two cards, a landscape upcoming card stays smaller than the active cover', async () => {
    const landscape = card(2);
    landscape.cover = { ...landscape.cover, width: 1920, height: 1080 };
    await renderWithProviders(withSettings(<SpotlightCards items={[card(1), landscape]} />));
    await expect.poll(tiles).toEqual(['Card 2']);
    const cover = box('[data-testid="spotlight-cover"]');
    const tile = box('[data-testid="spotlight-tile"]');
    expect(tile.width).toBeLessThan(cover.width);
    expect(tile.height).toBeLessThan(cover.height);
  });

  test('the buttons sit at the bottom of the words', async () => {
    await renderWithProviders(
      withSettings(
        <SpotlightCards
          items={[card(1, { buttons: [{ label: 'Enter now', href: '/challenges' }] }), card(2)]}
        />
      )
    );
    const button = page.getByRole('link', { name: 'Enter now' });
    await expect.element(button).toBeVisible();
    await expect.poll(tiles).toEqual(['Card 2']);
    const words = hero().getBoundingClientRect();
    const bottom = button.element().getBoundingClientRect().bottom;
    expect(words.bottom - bottom).toBeLessThan(12);
    expect(bottom - words.top).toBeGreaterThan(words.height / 2);
  });

  test("the panel takes the active card's colour, indigo by default", async () => {
    await renderWithProviders(
      withSettings(<SpotlightCards items={[card(1), card(2, { color: 'teal' })]} />)
    );
    await expect.poll(panelColor).toBe('indigo');

    await page.getByRole('button', { name: 'Next featured' }).click();
    await expect.poll(panelColor).toBe('teal');
  });

  test.each([
    ['on desktop', 1440, 900, 'Next featured'],
    ['on a phone', 390, 844, 'Show Card 3'],
  ])(
    '%s the stage advances on the timer, wraps, and stops once a control is used',
    async (_, width, height, control) => {
      await page.viewport(width, height);
      await client().send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: 1,
        y: height - 1,
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      await renderWithProviders(
        withSettings(<SpotlightCards items={[card(1), card(2), card(3)]} />)
      );
      await act(async () => undefined);
      expect(heroTitle()).toBe('Card 1');

      await tick();
      expect(heroTitle()).toBe('Card 2');
      await tick();
      expect(heroTitle()).toBe('Card 3');
      await tick();
      expect(heroTitle()).toBe('Card 1');

      const button = document.querySelector<HTMLButtonElement>(`button[aria-label="${control}"]`);
      await act(async () => button?.click());
      const chosen = heroTitle();
      expect(chosen).not.toBe('Card 1');

      await tick(SPOTLIGHT_ADVANCE_MS * 3);
      expect(heroTitle()).toBe(chosen);
    }
  );

  test('hover and focus hold the stage only while they last, and a touch does not stop it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await renderWithProviders(withSettings(<SpotlightCards items={[card(1), card(2), card(3)]} />));
    await act(async () => undefined);
    const stage = document.querySelector<HTMLElement>('section[aria-roledescription="carousel"]')!;
    const rect = stage.getBoundingClientRect();

    await client().send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: Math.round(rect.left + rect.width / 2),
      y: Math.round(rect.top + rect.height / 2),
    });
    await tick(SPOTLIGHT_ADVANCE_MS * 2);
    expect(heroTitle()).toBe('Card 1');

    await client().send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 899 });
    await tick();
    expect(heroTitle()).toBe('Card 2');

    await act(async () => {
      // React builds onPointerEnter from pointerover; a finger never sends the pointerout a mouse would.
      stage.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'touch' }));
    });
    await tick();
    expect(heroTitle()).toBe('Card 3');

    const outside = document.createElement('button');
    document.body.append(outside);
    await act(async () =>
      document.querySelector<HTMLElement>('button[aria-label="Next featured"]')?.focus()
    );
    await tick(SPOTLIGHT_ADVANCE_MS * 2);
    expect(heroTitle()).toBe('Card 3');
    await act(async () => outside.focus());
    await tick();
    expect(heroTitle()).toBe('Card 1');
    outside.remove();
  });

  test('does not advance under prefers-reduced-motion', async () => {
    await client().send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await renderWithProviders(withSettings(<SpotlightCards items={[card(1), card(2)]} />));
    await act(async () => undefined);

    await tick(SPOTLIGHT_ADVANCE_MS * 2);
    expect(heroTitle()).toBe('Card 1');
  });

  test('titles and hooks render as text, never HTML', async () => {
    await renderWithProviders(
      withSettings(
        <SpotlightCards
          items={[card(1, { title: '<b>Bold</b>', hook: '<img src=x onerror=alert(1)>' })]}
        />
      )
    );
    await expect.poll(heroTitle).toBe('<b>Bold</b>');
    expect(hero().querySelector('b')).toBeNull();
    expect(hero().textContent).toContain('<img src=x onerror=alert(1)>');
  });

  test('a video cover fills the cover frame', async () => {
    const video = card(1, {
      cover: {
        ...card(1).cover,
        type: 'video',
        width: 1920,
        height: 1080,
        metadata: { duration: 5 },
      },
    });
    await renderWithProviders(withSettings(<SpotlightCards items={[video, card(2)]} />));
    await expect.poll(() => document.querySelector('section video')).not.toBeNull();

    const element = document.querySelector<HTMLVideoElement>('section video')!;
    const frame = element.closest<HTMLElement>('.aspect-square')!.getBoundingClientRect();
    const box = element.getBoundingClientRect();
    expect(Math.round(box.width)).toBe(Math.round(frame.width));
    expect(Math.round(box.height)).toBe(Math.round(frame.height));
    expect(getComputedStyle(element).objectFit).toBe('cover');
  });

  test('on a phone the stage stacks, with no arrows, and the strip still jumps', async () => {
    await page.viewport(390, 844);
    await renderWithProviders(withSettings(<SpotlightCards items={five()} />));
    expect(page.getByRole('button', { name: 'Next featured' }).query()).toBeNull();

    await page.getByRole('button', { name: 'Show Card 4' }).click();
    await expect.poll(heroTitle).toBe('Card 4');
    await expect.element(counter()).toHaveTextContent('4 / 5');
  });
});

describe('SpotlightCardsView', () => {
  const show = (cards: SpotlightCardItem[] | undefined) =>
    renderWithProviders(withSettings(<SpotlightCardsView cards={cards} />));

  test('renders nothing while loading, when no card is live or when the read failed', async () => {
    const empty = await show([]);
    expect(document.querySelector('[data-testid="spotlight-hero"]')).toBeNull();
    await empty.unmount();
    await show(undefined);
    expect(document.querySelector('[data-testid="spotlight-hero"]')).toBeNull();
  });

  test('renders the live cards', async () => {
    await show([card(1, { badges: [{ label: 'Fresh', color: 'teal' }] })]);
    await expect.element(page.getByRole('heading', { name: 'Card 1' })).toBeVisible();
    await expect.element(page.getByText('Fresh')).toBeVisible();
  });
});
