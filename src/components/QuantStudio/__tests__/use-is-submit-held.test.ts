// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { submitQuants, useIsSubmitHeld } from '~/components/QuantStudio/my-quants';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => vi.unstubAllGlobals());

// A Retry or buy button already on screen must disable itself when a submit elsewhere starts paying.
it('re-renders a mounted caller when a hold starts and ends', async () => {
  let answer!: (r: Response) => void;
  vi.stubGlobal(
    'fetch',
    vi.fn(() => new Promise<Response>((resolve) => (answer = resolve)))
  );
  const seen: boolean[] = [];
  function Probe() {
    seen.push(useIsSubmitHeld()(9, 'fp8'));
    return null;
  }
  const root = createRoot(document.createElement('div'));
  await act(async () => root.render(createElement(Probe)));

  let pending!: Promise<unknown>;
  await act(async () => {
    pending = submitQuants(9, ['fp8']);
  });
  expect(seen.at(-1)).toBe(true);

  await act(async () => {
    answer(new Response(JSON.stringify({ message: 'Not enough Buzz' }), { status: 403 }));
    await pending;
  });
  expect(seen.at(-1)).toBe(false);
  act(() => root.unmount());
});
