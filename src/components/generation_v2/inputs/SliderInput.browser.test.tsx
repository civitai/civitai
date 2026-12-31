import { useState } from 'react';
import { describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { renderWithProviders } from '../../../../test/component-setup';
import { SliderInput } from '~/components/generation_v2/inputs/SliderInput';

// The recommended range is painted on the track itself (turbo LoRAs supply one for CFG and steps);
// the band is the only element on the track with an inline position.
const bandOf = (slider: Element) => slider.querySelector<HTMLElement>('[style*="left"]');

describe('SliderInput', () => {
  test('paints the recommended range on the track', async () => {
    renderWithProviders(
      <SliderInput
        label="CFG Scale"
        value={5}
        min={1}
        max={15}
        step={0.5}
        recommended={{ min: 4, max: 7 }}
        onChange={vi.fn()}
      />
    );
    const slider = page.getByRole('slider', { name: 'CFG Scale' });
    await expect.element(slider).toBeInTheDocument();

    // 4–7 on a 1–15 track starts 3/14 of the way along and spans another 3/14.
    const band = bandOf(slider.element());
    expect(parseFloat(band?.style.left ?? '')).toBeCloseTo(21.43, 1);
    expect(parseFloat(band?.style.width ?? '')).toBeCloseTo(21.43, 1);
  });

  test('paints no range when none is recommended', async () => {
    renderWithProviders(
      <SliderInput label="Steps" value={25} min={10} max={50} step={1} onChange={vi.fn()} />
    );
    const slider = page.getByRole('slider', { name: 'Steps' });
    await expect.element(slider).toBeInTheDocument();
    expect(bandOf(slider.element())).toBeNull();
  });

  test('a Recommended preset shows whatever the value, sets the default and replaces the preset with its value', async () => {
    renderWithProviders(<RecommendedSteps />);
    const recommended = page.getByRole('button', { name: 'Recommended' });
    const input = page.getByRole('textbox', { name: 'Steps' });
    await expect.element(input).toHaveValue('30');
    await expect.element(recommended).not.toHaveClass('bg-blue-6');

    await recommended.click();
    await expect.element(input).toHaveValue('8');
    await expect.element(recommended).toHaveClass('bg-blue-6');
    await expect.element(page.getByRole('button', { name: 'Fast' })).not.toBeInTheDocument();
    await expect.element(page.getByRole('button', { name: 'Quality' })).toBeInTheDocument();
  });

  test('shows no Recommended preset without a recommended default', async () => {
    renderWithProviders(
      <SliderInput
        label="Steps"
        value={25}
        min={1}
        max={50}
        step={1}
        recommended={{ min: 4, max: 12 }}
        presets={[{ label: 'Quality', value: 40 }]}
        onChange={vi.fn()}
      />
    );
    await expect.element(page.getByRole('button', { name: 'Quality' })).toBeInTheDocument();
    await expect.element(page.getByRole('button', { name: 'Recommended' })).not.toBeInTheDocument();
  });

  test('commits a key press as one step', async () => {
    const onChange = vi.fn();
    renderWithProviders(
      <SliderInput label="CFG Scale" value={5} min={1} max={15} step={0.5} onChange={onChange} />
    );
    const slider = page.getByRole('slider', { name: 'CFG Scale' });
    await expect.element(slider).toBeInTheDocument();
    (slider.element() as HTMLElement).focus();
    await userEvent.keyboard('{ArrowRight}');
    expect(onChange).toHaveBeenCalledWith(5.5);
  });

  // Regression: committing each keystroke to a clamping parent turned "25" into 10, then 105.
  test('keeps a typed number whose first digit is below min', async () => {
    const onChange = vi.fn();
    renderWithProviders(<ClampingSteps onChange={onChange} />);
    const input = page.getByRole('textbox', { name: 'Steps' });
    await userEvent.tripleClick(input);
    await userEvent.keyboard('25');
    await userEvent.tab();
    await expect.element(input).toHaveValue('25');
    expect(onChange).toHaveBeenLastCalledWith(25);
    expect(onChange).not.toHaveBeenCalledWith(2);
  });

  test('snaps a value typed out of range into it on Enter', async () => {
    const onChange = vi.fn();
    renderWithProviders(<ClampingSteps onChange={onChange} />);
    const input = page.getByRole('textbox', { name: 'Steps' });
    await userEvent.tripleClick(input);
    await userEvent.keyboard('5{Enter}');
    await expect.element(input).toHaveValue('10');
    expect(onChange).toHaveBeenCalledExactlyOnceWith(10);
  });
});

function ClampingSteps({ onChange }: { onChange: (value: number) => void }) {
  const [value, setValue] = useState(30);
  return (
    <SliderInput
      label="Steps"
      value={value}
      min={10}
      max={50}
      step={1}
      onChange={(next) => {
        onChange(next);
        setValue(Math.min(50, Math.max(10, next)));
      }}
    />
  );
}

function RecommendedSteps() {
  const [value, setValue] = useState(30);
  return (
    <SliderInput
      label="Steps"
      value={value}
      min={1}
      max={50}
      step={1}
      recommended={{ min: 4, max: 12, default: 8 }}
      presets={[
        { label: 'Fast', value: 8 },
        { label: 'Quality', value: 40 },
      ]}
      onChange={setValue}
    />
  );
}
