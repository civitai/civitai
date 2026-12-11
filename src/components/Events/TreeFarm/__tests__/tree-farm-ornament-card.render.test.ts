// @vitest-environment happy-dom
import { MantineProvider } from '@mantine/core';
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const act = (React as unknown as { act: (cb: () => unknown) => Promise<void> }).act;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { TreeFarmOrnamentCard } from '../TreeFarmOrnamentCard';

const ornament = (hungToday: boolean, tier: string | null = null) => ({
  cosmeticId: 1,
  name: 'Red Bauble',
  url: null,
  shape: 'bauble',
  color: 'red',
  tier,
  hungToday,
});

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const render = async (props: React.ComponentProps<typeof TreeFarmOrnamentCard>) => {
  await act(async () =>
    root.render(
      React.createElement(MantineProvider, null, React.createElement(TreeFarmOrnamentCard, props))
    )
  );
};
const tierBorder = () =>
  container
    .querySelector<HTMLElement>('[data-testid="my-ornament"]')
    ?.style.getPropertyValue('--tier-border');
const status = () =>
  container.querySelector('[data-testid="my-ornament-status"]')?.getAttribute('aria-label');

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe('TreeFarmOrnamentCard', () => {
  it('marks a ready ornament Ready and offers no Hang button (hanging is on the line)', async () => {
    await render({ ornament: ornament(false), resetLabel: 'tomorrow' });
    expect(status()).toBe('Ready');
    expect(container.querySelector('button')).toBeNull();
  });

  it('marks a hung ornament Hung today', async () => {
    await render({ ornament: ornament(true), resetLabel: 'Dec 5' });
    expect(status()).toBe('Hung today');
  });

  it('shows the Civchan toggle only while her switch is on, pressed when she hangs it', async () => {
    const civ = () => container.querySelector('[data-testid="my-ornament-civchan"]');
    await render({ ornament: ornament(false), resetLabel: 'tomorrow' });
    expect(civ()).toBeNull();
    const onToggle = vi.fn();
    await render({
      ornament: ornament(false),
      resetLabel: 'tomorrow',
      civchan: { hangs: false, onToggle },
    });
    expect(civ()?.getAttribute('aria-pressed')).toBe('false');
    await act(async () => (civ() as HTMLButtonElement).click());
    expect(onToggle).toHaveBeenCalledTimes(1);
    await render({
      ornament: ornament(false),
      resetLabel: 'tomorrow',
      civchan: { hangs: true, onToggle },
    });
    expect(civ()?.getAttribute('aria-pressed')).toBe('true');
  });

  it('dresses an ornament by its tier, and leaves a tierless one plain', async () => {
    const borders: Record<string, string | undefined> = {};
    for (const tier of [null, 'uncommon', 'rare', 'Legendary']) {
      await render({ ornament: ornament(false, tier), resetLabel: 'tomorrow' });
      borders[String(tier)] = tierBorder();
    }
    expect(borders.null).toBe('');
    expect(borders.uncommon).not.toBe('');
    expect(borders.Legendary).not.toBe('');
    expect(borders.Legendary).not.toBe(borders.uncommon);
    // Rare and Legendary once shared one foil frame; they must stay apart.
    expect(borders.Legendary).not.toBe(borders.rare);
    expect(borders.rare).not.toBe(borders.uncommon);
  });
});
