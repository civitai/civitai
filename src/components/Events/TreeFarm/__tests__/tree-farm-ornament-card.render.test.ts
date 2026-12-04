// @vitest-environment happy-dom
import { MantineProvider } from '@mantine/core';
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import type { act as actType } from 'react-dom/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const act = (React as unknown as { act: typeof actType }).act;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('~/components/EdgeMedia/EdgeImage', () => ({
  EdgeImage: () => React.createElement('div', { 'data-testid': 'art' }),
}));

import { TreeFarmOrnamentCard } from '../TreeFarmOrnamentCard';

const ornament = (hungToday: boolean) => ({
  cosmeticId: 1,
  name: 'Red Bauble',
  url: 'a.png',
  shape: 'bauble',
  color: 'red',
  tier: null,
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
const button = () => container.querySelector('button');
const status = () => container.querySelector('[data-testid="my-ornament-status"]')?.textContent;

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
  it('a ready ornament says Ready and hangs on press', async () => {
    const onHang = vi.fn();
    await render({ ornament: ornament(false), canHang: true, resetLabel: 'tomorrow', onHang });
    expect(status()).toBe('Ready');
    await act(async () => button()?.click());
    expect(onHang).toHaveBeenCalledTimes(1);
  });

  it('a hung ornament says Hung today, offers no Hang and names when it is ready again', async () => {
    await render({
      ornament: ornament(true),
      canHang: true,
      resetLabel: 'Dec 5',
      onHang: vi.fn(),
    });
    expect(status()).toBe('Hung today');
    expect(button()).toBeNull();
    expect(container.textContent).toContain('Ready again Dec 5');
  });

  it('cannot hang when no tree is open', async () => {
    await render({ ornament: ornament(false), canHang: false, resetLabel: '', onHang: vi.fn() });
    expect(button()?.disabled).toBe(true);
  });
});
