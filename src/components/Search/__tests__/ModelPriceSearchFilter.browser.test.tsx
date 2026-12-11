import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { ModelPriceSearchFilter } from '~/components/Search/ModelPriceSearchFilter';
import type { PriceRange } from '~/shared/search/model-price-range-filter';
import { renderWithProviders } from '../../../../test/component-setup';

function Harness({ onChange }: { onChange: (value: PriceRange) => void }) {
  const [value, setValue] = useState<PriceRange>({});
  return (
    <>
      <ModelPriceSearchFilter
        value={value}
        onChange={(next) => {
          setValue(next);
          onChange(next);
        }}
      />
      <button onClick={() => setValue({})}>Hide paid</button>
    </>
  );
}

describe('ModelPriceSearchFilter', () => {
  it('searches once per pause in typing, with the whole number', async () => {
    const onChange = vi.fn();
    renderWithProviders(<Harness onChange={onChange} />);
    await userEvent.type(page.getByLabelText('Minimum price'), '500');
    await vi.waitFor(() => expect(onChange).toHaveBeenCalled());
    expect(onChange.mock.calls).toEqual([[{ priceMin: 500 }]]);
  });

  it('does not search an inverted range, and says why', async () => {
    const onChange = vi.fn();
    renderWithProviders(<Harness onChange={onChange} />);
    await userEvent.type(page.getByLabelText('Minimum price'), '100');
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    await userEvent.type(page.getByLabelText('Maximum price'), '50');
    await expect.element(page.getByText('Below the minimum')).toBeVisible();
    await new Promise((r) => setTimeout(r, 600));
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  // Ticking Hide Paid clears the range in the parent; the inputs must not keep showing it.
  it('empties its inputs when the parent clears the range', async () => {
    renderWithProviders(<Harness onChange={() => undefined} />);
    await userEvent.type(page.getByLabelText('Maximum price'), '0');
    await expect.element(page.getByLabelText('Maximum price')).toHaveValue('0');
    await new Promise((r) => setTimeout(r, 600));
    await userEvent.click(page.getByRole('button', { name: 'Hide paid' }));
    await expect.element(page.getByLabelText('Maximum price')).toHaveValue('');
  });
});
