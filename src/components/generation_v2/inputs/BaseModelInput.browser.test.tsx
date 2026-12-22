import { describe, expect, test, vi, beforeEach } from 'vitest';
import { page } from 'vitest/browser';
import type * as MantineHooks from '@mantine/hooks';
import { renderWithProviders } from '../../../../test/component-setup';

// Mock notes:
// - Which surface opens depends on media queries over the real viewport, so `@mantine/hooks` is
//   mocked via importActual with only useMediaQuery overridden. `setMobile(true)` makes every query
//   match; with no flag provider the mobile generator is off, so that is the legacy generator on a
//   narrow screen. Which surface opens where is PopoverOrSheet's own test.

vi.mock('@mantine/hooks', async (importOriginal) => ({
  ...(await importOriginal<typeof MantineHooks>()),
  useMediaQuery: vi.fn(() => false), // default: desktop; overridden per test
}));

import { BaseModelInput } from '~/components/generation_v2/inputs/BaseModelInput';
import { trackRecentSurface, useRecentSurfacesStore } from '~/store/recent-surfaces.store';
import { getSurfaces } from '@civitai/shared/basemodel2';
import { useMediaQuery } from '@mantine/hooks';

const useMediaQueryMock = vi.mocked(useMediaQuery);

const setMobile = (isMobile: boolean) => useMediaQueryMock.mockReturnValue(isMobile);

describe('BaseModelInput (public component — media-query)', () => {
  beforeEach(() => {
    useMediaQueryMock.mockReset();
    setMobile(false); // desktop by default
    useRecentSurfacesStore.setState({ recent: [] });
  });

  test('value=undefined renders the trigger with the "Select" placeholder', async () => {
    renderWithProviders(<BaseModelInput value={undefined} onChange={vi.fn()} />);

    const btn = page.getByRole('button', { name: /Select/ });
    await expect.element(btn).toBeInTheDocument();
    await expect.element(page.getByText('Select', { exact: true })).toBeInTheDocument();
  });

  test('a known surface value renders its name (not the raw key)', async () => {
    renderWithProviders(<BaseModelInput value="SD1" onChange={vi.fn()} />);

    await expect
      .element(page.getByText('Stable Diffusion 1.x', { exact: true }))
      .toBeInTheDocument();
    await expect.element(page.getByText('SD1', { exact: true })).not.toBeInTheDocument();
  });

  test('an unknown value falls back to rendering the raw value string', async () => {
    renderWithProviders(<BaseModelInput value="not-a-real-surface" onChange={vi.fn()} />);

    await expect.element(page.getByText('not-a-real-surface', { exact: true })).toBeInTheDocument();
  });

  test('disabled disables the trigger button', async () => {
    renderWithProviders(<BaseModelInput value="SD1" onChange={vi.fn()} disabled />);

    const btn = page.getByRole('button', { name: /Stable Diffusion 1\.x/ });
    await expect.element(btn).toBeDisabled();
  });

  test('picking a surface reports its key and closes the picker', async () => {
    const onChange = vi.fn();
    renderWithProviders(<BaseModelInput value="SD1" onChange={onChange} />);

    await page.getByRole('button', { name: /Stable Diffusion 1\.x/ }).click();
    await page.getByText('Stable Diffusion XL', { exact: true }).click();

    expect(onChange).toHaveBeenCalledWith('SDXL');
    await expect.element(page.getByPlaceholder('Search base models...')).not.toBeInTheDocument();
  });

  test('narrow screen: the trigger opens the full-screen picker, ready to search', async () => {
    setMobile(true); // the legacy generator under 768px
    renderWithProviders(<BaseModelInput value="SD1" onChange={vi.fn()} />);

    await page.getByRole('button', { name: /Stable Diffusion 1\.x/ }).click();

    await expect
      .element(page.getByRole('dialog', { name: 'Select Base Model' }))
      .toBeInTheDocument();
    await vi.waitFor(() =>
      expect(document.activeElement?.getAttribute('placeholder')).toBe('Search base models...')
    );
  });

  test("a surface tracked elsewhere (a submission) shows on the picker's Recent tab", async () => {
    const tracked = getSurfaces().find((s) => s.key !== 'SD1')!;
    renderWithProviders(<BaseModelInput value="SD1" onChange={vi.fn()} />);

    trackRecentSurface(tracked.key);
    await page.getByRole('button', { name: /Stable Diffusion 1.x/ }).click();
    await page.getByRole('button', { name: 'Recent', exact: true }).click();

    await expect.element(page.getByText(tracked.name, { exact: true }).first()).toBeVisible();
  });
});
