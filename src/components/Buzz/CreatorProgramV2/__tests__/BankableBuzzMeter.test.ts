// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as React from 'react';
import type { act as actType } from 'react-dom/test-utils';
import { createRoot, type Root } from 'react-dom/client';
import { MantineProvider } from '@mantine/core';
import { BankableBuzzMeter } from '~/components/Buzz/CreatorProgramV2/BankableBuzzMeter';

const act = (React as unknown as { act: typeof actType }).act;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLDivElement | undefined;

function render(props: Partial<React.ComponentProps<typeof BankableBuzzMeter>>) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      React.createElement(
        MantineProvider,
        null,
        React.createElement(BankableBuzzMeter, {
          balance: 0,
          bankableRemaining: 0,
          capRemaining: 0,
          onOpenInfo: () => undefined,
          ...props,
        })
      )
    );
  });
  return container;
}

function text(el: Element) {
  const clone = el.cloneNode(true) as Element;
  clone.querySelectorAll('style').forEach((node) => node.remove());
  return (clone.textContent ?? '').replace(/\s+/g, ' ').trim();
}

function bankableNow(el: Element) {
  const amount = el.querySelector('[aria-label="Bankable now"]');
  return amount ? text(amount) : null;
}

function legend(el: Element) {
  return [...el.querySelectorAll('li')].map((li) => text(li));
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
});

describe('BankableBuzzMeter', () => {
  it('splits the balance three ways and names the cap-limited amount', () => {
    const el = render({ balance: 250_000, bankableRemaining: 180_000, capRemaining: 100_000 });

    expect(el.querySelector('.mantine-Progress-root')).not.toBeNull();
    expect(legend(el)).toEqual(['Bankable 100,000', 'Over cap 80,000', 'Not bankable 70,000']);
    expect(bankableNow(el)).toBe('100,000');
    expect(text(el)).toContain('Up to what is left of your cap this month.');
  });

  it('leaves out segments with nothing in them', () => {
    const el = render({ balance: 90_000, bankableRemaining: 300_000, capRemaining: 400_000 });

    expect(legend(el)).toEqual(['Bankable 90,000']);
    expect(text(el)).toContain('All of your bankable Buzz, within your cap.');
  });

  it('shows no bar when the creator holds no Yellow or Green Buzz', () => {
    const el = render({ balance: 0, bankableRemaining: 50_000, capRemaining: 100_000 });

    expect(el.querySelector('.mantine-Progress-root')).toBeNull();
    expect(legend(el)).toEqual([]);
    expect(text(el)).toContain('You have no Yellow or Green Buzz to bank.');
  });

  it('says the cap is used up when bankable Buzz is held but the cap is not', () => {
    const el = render({ balance: 50_000, bankableRemaining: 50_000, capRemaining: 0 });

    expect(text(el)).toContain('You have reached your cap for this month.');
  });

  it('says nothing is bankable when the held Buzz is all non-bankable', () => {
    const el = render({ balance: 50_000, bankableRemaining: 0, capRemaining: 100_000 });

    expect(text(el)).toContain('None of your Buzz is bankable right now.');
  });

  it('asks for a membership, and splits by bankable only, when there is no cap', () => {
    const el = render({ balance: 100_000, bankableRemaining: 60_000, capRemaining: null });

    expect(legend(el)).toEqual(['Bankable 60,000', 'Not bankable 40,000']);
    expect(el.querySelector('[aria-label="Bankable now"]')).toBeNull();
    expect(text(el)).toContain('An active membership is required to bank Buzz.');
    expect(text(el)).not.toContain('You can bank up to');
  });

  function sumRows(el: Element) {
    return [...el.querySelectorAll('dl > div')].map((row) => text(row));
  }

  const sum = {
    snapshot: 40_000,
    earned: 20_000,
    bought: 50_000,
    paid: 60_000,
    banked: 0,
    shortfall: 0,
  };

  it('shows the sum behind the bankable amount, with bought Buzz only once it is bankable', () => {
    const off = render({ balance: 100_000, bankableRemaining: 0, capRemaining: 100_000, sum });
    expect(sumRows(off)).toEqual([
      'Held on Nov 140,000',
      '+Earned20,000',
      '−Paid to other users60,000',
      '−Banked, net of extractions0',
      'Bankable before your cap0',
    ]);
    act(() => root?.unmount());
    off.remove();

    const on = render({
      balance: 100_000,
      bankableRemaining: 50_000,
      capRemaining: 100_000,
      boughtBankable: true,
      sum,
    });
    expect(sumRows(on)).toContain('+Bought50,000');
    expect(sumRows(on).at(-1)).toBe('Bankable before your cap50,000');
  });

  it('shows a shortfall as a catch-up ahead of Not bankable, which keeps its full value', () => {
    const el = render({
      balance: 15,
      bankableRemaining: 0,
      capRemaining: 100_000,
      boughtBankable: true,
      sum: { snapshot: 0, earned: 50_000, bought: 0, paid: 110, banked: 50_000, shortfall: 110 },
    });

    expect(bankableNow(el)).toBe('0');
    expect(legend(el)).toEqual(['Catch-up −110', 'Not bankable 125']);
    expect(text(el)).toContain('Your next 110 bankable Buzz goes to catch-up.');
    expect(sumRows(el).at(-1)).toBe('Catch-up110');
    expect(text(el)).toMatch(/Your next 110 of bankable earnings go to catch-up/);
  });

  it('shows no sum when the ledger is unavailable', () => {
    const el = render({ balance: 100_000, bankableRemaining: 20_000, capRemaining: 100_000 });

    expect(el.querySelector('dl')).toBeNull();
  });

  it('opens the explanation from the info button', () => {
    const onOpenInfo = vi.fn();
    const el = render({
      balance: 10_000,
      bankableRemaining: 10_000,
      capRemaining: 10_000,
      onOpenInfo,
    });

    act(() => {
      el.querySelector<HTMLButtonElement>('[aria-label="What counts as bankable"]')?.click();
    });

    expect(onOpenInfo).toHaveBeenCalledTimes(1);
  });
});
