import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import type { MediaFiltersDropdown as Dropdown } from '~/components/Image/Filters/MediaFiltersDropdown';
import { MediaFiltersDropdown } from '~/components/Image/Filters/MediaFiltersDropdown';
import { FiltersProvider } from '~/providers/FiltersProvider';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../../test/component-setup';

vi.mock('~/providers/FeatureFlagsProvider', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useOptionalFeatureFlags: () => ({ music: true }),
}));
vi.mock('~/components/HatTurf/useHatTurfFeedPlayer', () => ({ useHatTurfFeedPlayer: () => null }));
vi.mock('~/hooks/useCurrentUser', () => ({ useCurrentUser: () => ({ id: 1 }) }));
vi.mock('~/hooks/useIsClient', () => ({ default: () => true }));
vi.mock('~/hooks/useDomainColor', () => ({ useDomainColor: () => 'blue' }));
vi.mock('~/components/Tool/ToolMultiSelect', () => ({ ToolMultiSelect: () => null }));
vi.mock('~/components/Technique/TechniqueMultiSelect', () => ({
  TechniqueMultiSelect: () => null,
}));
vi.mock('~/hooks/useIsMobile', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useIsMobile: () => false,
  isMobileDevice: () => false,
}));

type FilterType = Parameters<typeof Dropdown>[0]['filterType'];
const render = (filterType: FilterType) =>
  renderWithProviders(
    <FiltersProvider>
      <MediaFiltersDropdown filterType={filterType} query={{}} onChange={vi.fn()} hideMediaTypes />
    </FiltersProvider>
  );
const openFilters = () => page.getByRole('button', { name: 'Filters', exact: true }).click();
const heading = (name: string) => page.getByText(name, { exact: true });
const baseModelOptions = async () => {
  await page.getByPlaceholder('All Base Models').click();
  await expect.element(page.getByRole('option').first()).toBeInTheDocument();
  return page
    .getByRole('option')
    .elements()
    .map((option) => option.textContent?.trim());
};

beforeEach(() => localStorage.clear());

describe('the filters on a music feed', () => {
  test('offer no tools or techniques, which a song cannot have', async () => {
    render('music');
    await openFilters();
    await expect.element(heading('Base model')).toBeInTheDocument();
    expect(heading('Tools').query()).toBeNull();
    expect(heading('Techniques').query()).toBeNull();
  });

  test('offer only the music base models', async () => {
    render('music');
    await openFilters();
    const options = await baseModelOptions();
    expect(options).toEqual(expect.arrayContaining(['ACE Audio', 'MiniMax Music 3', 'Seed Audio']));
    expect(options).not.toContain('SDXL 1.0');
  });
});

describe('the filters on an image feed', () => {
  test('still offer tools, techniques and the image base models', async () => {
    render('images');
    await openFilters();
    await expect.element(heading('Tools')).toBeInTheDocument();
    await expect.element(heading('Techniques')).toBeInTheDocument();
    expect(await baseModelOptions()).toContain('SDXL 1.0');
  });
});
