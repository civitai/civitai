import '@mantine/core/styles.layer.css';
import '~/styles/globals.css';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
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
const stage = () =>
  document.querySelector('section[aria-roledescription="carousel"]') as HTMLElement;
const bar = () => document.querySelector<HTMLElement>('[data-testid="spotlight-progress"]');
const barState = () => (bar() ? getComputedStyle(bar()!).animationPlayState : null);
/** Plays the progress bar to its end, as the 6 s would. */
const fillBar = () =>
  act(async () => {
    const [animation] = bar()!.getAnimations();
    expect((animation.effect?.getTiming().duration as number) ?? 0).toBe(SPOTLIGHT_ADVANCE_MS);
    animation.finish();
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
const parkPointer = (height: number) =>
  client().send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: height - 1 });
const swipeCover = (dx: number, dy = 0) =>
  act(async () => {
    const cover = document.querySelector('[data-testid="spotlight-cover"]') as HTMLElement;
    const r = cover.getBoundingClientRect();
    const y = r.top + r.height / 2;
    const x = r.left + r.width / 2;
    const at = (clientX: number, clientY = y) =>
      new Touch({ identifier: 1, target: cover, clientX, clientY });
    cover.dispatchEvent(
      new TouchEvent('touchstart', {
        bubbles: true,
        touches: [at(x)],
        targetTouches: [at(x)],
        changedTouches: [at(x)],
      })
    );
    cover.dispatchEvent(
      new TouchEvent('touchend', {
        bubbles: true,
        touches: [],
        targetTouches: [],
        changedTouches: [at(x + dx, y + dy)],
      })
    );
  });

beforeEach(async () => {
  await page.viewport(1440, 900);
  // The stage holds while a pointer is over it, and a pointer another test left where it renders would
  // hold it. Park it in a corner the stage misses.
  await parkPointer(900);
});

afterEach(async () => {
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
    await expect.poll(tiles).toEqual(['Card 2', 'Card 3']);
    // With the cards there, the strip is not shown.
    expect(page.getByRole('button', { name: 'Show Card 1' }).query()).toBeNull();

    await page.getByRole('button', { name: 'Next featured' }).click();
    await expect.poll(heroTitle).toBe('Card 2');
    await expect.poll(tiles).toEqual(['Card 3', 'Card 4']);

    await page.getByRole('button', { name: 'Next featured' }).click();
    await page.getByRole('button', { name: 'Next featured' }).click();
    await expect.poll(tiles).toEqual(['Card 5', 'Card 1']);
  });

  test('an upcoming card jumps to itself', async () => {
    await renderWithProviders(withSettings(<SpotlightCards items={five()} />));
    await page.getByRole('button', { name: 'Show Card 3' }).click();
    await expect.poll(heroTitle).toBe('Card 3');
    await expect.element(counter()).toHaveTextContent('3 / 5');
    await expect.poll(tiles).toEqual(['Card 4', 'Card 5']);
  });

  test('a wide screen shows at most three upcoming cards, leaving the rest to the words', async () => {
    await page.viewport(2560, 1200);
    await renderWithProviders(
      withSettings(<SpotlightCards items={[...five(), card(6), card(7)]} />)
    );
    await expect.poll(tiles).toEqual(['Card 2', 'Card 3', 'Card 4']);
  });

  test('an upcoming card is square, whatever its cover, and smaller than the active cover', async () => {
    const landscape = card(2);
    landscape.cover = { ...landscape.cover, width: 1920, height: 1080 };
    await renderWithProviders(withSettings(<SpotlightCards items={[card(1), landscape]} />));
    await expect.poll(tiles).toEqual(['Card 2']);
    const cover = box('[data-testid="spotlight-cover"]');
    const tile = box('[data-testid="spotlight-tile"]');
    // Layout can land a subpixel apart (266.0001 vs 266); square within half a pixel.
    expect(Math.abs(tile.width - tile.height)).toBeLessThan(0.5);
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
    '%s the stage advances when its progress bar fills, wraps, and a control restarts the bar',
    async (_, width, height, control) => {
      await page.viewport(width, height);
      await parkPointer(height);
      await renderWithProviders(
        withSettings(<SpotlightCards items={[card(1), card(2), card(3)]} />)
      );
      await expect.poll(heroTitle).toBe('Card 1');
      expect(barState()).toBe('running');

      await fillBar();
      await expect.poll(heroTitle).toBe('Card 2');
      await fillBar();
      await expect.poll(heroTitle).toBe('Card 3');
      await fillBar();
      await expect.poll(heroTitle).toBe('Card 1');

      const before = bar();
      await act(async () =>
        document.querySelector<HTMLButtonElement>(`button[aria-label="${control}"]`)?.click()
      );
      const chosen = heroTitle();
      expect(chosen).not.toBe('Card 1');
      // A new bar, from empty: choosing a card does not stop the rotation.
      expect(bar()).not.toBe(before);
      expect(barState()).toBe('running');
      await fillBar();
      await expect.poll(heroTitle).not.toBe(chosen);
    }
  );

  test('a mouse over the stage, or keyboard focus in it, pauses the bar only while it lasts', async () => {
    await renderWithProviders(withSettings(<SpotlightCards items={[card(1), card(2), card(3)]} />));
    await expect.poll(barState).toBe('running');
    const rect = stage().getBoundingClientRect();

    await client().send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: Math.round(rect.left + rect.width / 2),
      y: Math.round(rect.top + rect.height / 2),
    });
    await expect.poll(barState).toBe('paused');
    await parkPointer(900);
    await expect.poll(barState).toBe('running');

    // React builds onPointerEnter from pointerover; a finger never sends the pointerout a mouse would.
    await act(async () => {
      stage().dispatchEvent(
        new PointerEvent('pointerover', { bubbles: true, pointerType: 'touch' })
      );
    });
    expect(barState()).toBe('running');

    await userEvent.keyboard('{Shift}');
    await act(async () =>
      document.querySelector<HTMLElement>('button[aria-label="Next featured"]')?.focus()
    );
    await expect.poll(barState).toBe('paused');
    const outside = document.createElement('button');
    document.body.append(outside);
    await act(async () => outside.focus());
    await expect.poll(barState).toBe('running');
    outside.remove();
  });

  // The pause rules below are the Stage's, in docs/features/models-landing.md.
  test('a click inside the stage does not keep it paused once the mouse has left', async () => {
    await renderWithProviders(withSettings(<SpotlightCards items={[card(1), card(2), card(3)]} />));
    await page.getByText('Hook 1').click();
    await parkPointer(900);
    await expect.poll(barState).toBe('running');
  });

  test('on a phone-width stage a resting mouse does not pause it', async () => {
    await page.viewport(390, 844);
    await renderWithProviders(withSettings(<SpotlightCards items={[card(1), card(2), card(3)]} />));
    const rect = stage().getBoundingClientRect();
    await client().send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: Math.round(rect.left + rect.width / 2),
      y: Math.round(rect.top + 40),
    });
    await expect.poll(() => stage().matches(':hover')).toBe(true);
    expect(barState()).toBe('running');
  });

  test.each([
    ['on desktop', 1440, 900],
    ['on a phone', 390, 844],
  ])(
    '%s the pause button stops the rotation until it is pressed again',
    async (_, width, height) => {
      await page.viewport(width, height);
      await parkPointer(height);
      await renderWithProviders(
        withSettings(<SpotlightCards items={[card(1), card(2), card(3)]} />)
      );
      const pause = page.getByRole('button', { name: 'Pause featured rotation' });
      await expect.element(pause).toBeVisible();
      await pause.click();
      await parkPointer(height);
      await expect.poll(barState).toBe('paused');

      // Choosing a card keeps it paused.
      await act(async () => stage().focus());
      await userEvent.keyboard('{ArrowRight}');
      await expect.poll(heroTitle).toBe('Card 2');
      await act(async () => (document.activeElement as HTMLElement).blur());
      expect(barState()).toBe('paused');

      await page.getByRole('button', { name: 'Play featured rotation' }).click();
      await parkPointer(height);
      await act(async () => (document.activeElement as HTMLElement).blur());
      await expect.poll(barState).toBe('running');
    }
  );

  test('has no progress bar and does not rotate under prefers-reduced-motion', async () => {
    await client().send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    await renderWithProviders(withSettings(<SpotlightCards items={[card(1), card(2)]} />));
    await expect.poll(heroTitle).toBe('Card 1');
    expect(bar()).toBeNull();
  });

  test('a single card has no progress bar', async () => {
    await renderWithProviders(withSettings(<SpotlightCards items={[card(1)]} />));
    await expect.poll(heroTitle).toBe('Card 1');
    expect(bar()).toBeNull();
  });

  test('once focused, the left and right keys step through the cards', async () => {
    await renderWithProviders(withSettings(<SpotlightCards items={[card(1), card(2), card(3)]} />));
    await act(async () => stage().focus());
    await userEvent.keyboard('{ArrowRight}');
    await expect.poll(heroTitle).toBe('Card 2');
    await userEvent.keyboard('{ArrowLeft}');
    await userEvent.keyboard('{ArrowLeft}');
    await expect.poll(heroTitle).toBe('Card 3');
  });

  test("the keys keep working from a card's own button, which leaves with the card", async () => {
    const withButton = (id: number) =>
      card(id, { buttons: [{ label: `Open ${id}`, href: `/models/${id}` }] });
    await renderWithProviders(
      withSettings(<SpotlightCards items={[withButton(1), withButton(2), withButton(3)]} />)
    );
    await act(async () => page.getByRole('link', { name: 'Open 1' }).element().focus());
    await userEvent.keyboard('{ArrowRight}');
    await expect.poll(heroTitle).toBe('Card 2');
    await userEvent.keyboard('{ArrowRight}');
    await expect.poll(heroTitle).toBe('Card 3');
    expect(stage().contains(document.activeElement)).toBe(true);
  });

  test('choosing an upcoming card from the keyboard keeps focus, and the pause, in the stage', async () => {
    await renderWithProviders(withSettings(<SpotlightCards items={five()} />));
    await expect.poll(tiles).toEqual(['Card 2', 'Card 3']);
    await userEvent.keyboard('{Shift}');
    await act(async () =>
      document.querySelector<HTMLElement>('button[aria-label="Show Card 2"]')!.focus()
    );
    await userEvent.keyboard('{Enter}');
    await expect.poll(heroTitle).toBe('Card 2');
    expect(stage().contains(document.activeElement)).toBe(true);
    await expect.poll(barState).toBe('paused');
  });

  test('keyboard focus on the stage shows a ring; a mouse click does not', async () => {
    await renderWithProviders(withSettings(<SpotlightCards items={[card(1), card(2)]} />));
    const ring = () => getComputedStyle(stage()).boxShadow;
    await page.getByText('Hook 1').click();
    expect(ring()).toBe('none');
    await userEvent.keyboard('{Shift}');
    await act(async () => stage().focus());
    await expect.poll(ring).not.toBe('none');
  });

  test('an upcoming card past the end of the queue still slides in as next', async () => {
    await renderWithProviders(withSettings(<SpotlightCards items={five()} />));
    await act(async () =>
      document.querySelector<HTMLElement>('section[aria-roledescription]')!.focus()
    );
    for (let i = 0; i < 3; i++) await userEvent.keyboard('{ArrowRight}');
    await expect.poll(heroTitle).toBe('Card 4');
    await expect.poll(tiles).toEqual(['Card 5', 'Card 1']);
    await page.getByRole('button', { name: 'Show Card 1' }).click();
    await expect.poll(heroTitle).toBe('Card 1');
    expect(hero().querySelector<HTMLElement>('[data-dir]')?.dataset.dir).toBe('next');
  });

  test('on a phone, swiping the cover goes to the next or previous card; a short drag does not', async () => {
    await page.viewport(390, 844);
    await renderWithProviders(withSettings(<SpotlightCards items={[card(1), card(2), card(3)]} />));
    await expect.poll(heroTitle).toBe('Card 1');

    await swipeCover(-80);
    await expect.poll(heroTitle).toBe('Card 2');
    await swipeCover(80);
    await swipeCover(80);
    await expect.poll(heroTitle).toBe('Card 3');
    await swipeCover(-20);
    expect(heroTitle()).toBe('Card 3');
    // A page scroll that starts on the cover.
    await swipeCover(-80, 200);
    expect(heroTitle()).toBe('Card 3');
  });

  test('on a phone, the strip keeps the active thumbnail in view and fades the end that has more', async () => {
    await page.viewport(360, 800);
    const many = Array.from({ length: 12 }, (_, i) => card(i + 1));
    await renderWithProviders(withSettings(<SpotlightCards items={many} />));
    const strip = () =>
      document.querySelector('button[aria-label="Show Card 1"]')!.parentElement as HTMLElement;
    await expect.poll(() => strip().scrollWidth > strip().clientWidth).toBe(true);
    expect(strip().style.maskImage).toMatch(
      /^linear-gradient\(to right, rgb\(0, 0, 0\).*transparent 100%\)$/
    );

    await act(async () =>
      document.querySelector<HTMLButtonElement>('button[aria-label="Show Card 12"]')?.click()
    );
    await expect
      .poll(() => {
        const thumb = document.querySelector('button[aria-label="Show Card 12"]')!;
        const box = thumb.getBoundingClientRect();
        const view = strip().getBoundingClientRect();
        return box.left >= view.left - 1 && box.right <= view.right + 1;
      })
      .toBe(true);
    await expect
      .poll(() => strip().style.maskImage)
      .toMatch(/^linear-gradient\(to right, transparent 0px.*rgb\(0, 0, 0\) 100%\)$/);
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
