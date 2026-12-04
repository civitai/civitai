// @vitest-environment happy-dom
import { MantineProvider } from '@mantine/core';
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

const act = (React as unknown as { act: (fn: () => unknown) => Promise<void> }).act;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { StarterPickerView } = await import('../TreeFarmOrnamentsSection');

const starter = (id: number, shape: string, color: string) => ({
  id,
  name: `${color} ${shape}`,
  type: 'Sticker',
  data: { shape, color, url: `${shape}-${color}.png` },
});
const starters = [
  starter(1, 'teardrop', 'red'),
  starter(2, 'teardrop', 'green'),
  starter(3, 'egg', 'red'),
  starter(4, 'egg', 'green'),
];

let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
});

async function render(onClaim = vi.fn()) {
  const el = document.createElement('div');
  document.body.append(el);
  root = createRoot(el);
  await act(async () => {
    root!.render(
      React.createElement(
        MantineProvider,
        null,
        React.createElement(StarterPickerView, { starters, pending: false, canPlay: true, onClaim })
      )
    );
  });
  return { el, onClaim };
}

describe('the starter picker', () => {
  it('claims the shape and color that are selected, under the button "Claim ornament"', async () => {
    const { el, onClaim } = await render();
    const click = (sel: string) =>
      act(() => {
        (el.querySelector(sel) as HTMLElement).click();
      });
    await click('[role=radio][aria-label=egg]');
    await click('[role=radio][aria-label=green]');
    const claim = [...el.querySelectorAll('button')].find(
      (b) => b.textContent === 'Claim ornament'
    );
    expect(claim).toBeTruthy();
    await act(async () => claim!.click());
    expect(onClaim).toHaveBeenCalledTimes(1);
    expect(onClaim).toHaveBeenCalledWith(4);
  });
});
