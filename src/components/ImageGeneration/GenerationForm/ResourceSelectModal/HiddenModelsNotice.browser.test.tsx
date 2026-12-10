import { afterEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../../../test/component-setup';

const { region } = vi.hoisted(() => ({ region: { restricted: false } }));
vi.mock('~/hooks/useIsRegionRestricted', () => ({
  useIsRegionRestricted: () => ({ isRestricted: region.restricted, isPendingRestriction: false }),
}));

import { Context, createContentSettingsStore } from '~/providers/BrowserSettingsProvider';
import { HiddenModelsNotice } from './HiddenModelsNotice';

const store = createContentSettingsStore({
  showNsfw: true,
  blurNsfw: true,
  browsingLevel: 1,
  disableHidden: false,
  allowAds: false,
  autoplayGifs: true,
  showEventCosmetics: true,
  eventPointPops: 'off',
  domain: 'green',
} as never);

function Probe() {
  return (
    <Context.Provider value={store}>
      <HiddenModelsNotice hiddenByBrowsingLevel={3} hiddenByPreferences={0} />
    </Context.Provider>
  );
}

const countText = () => page.getByText('3 models hidden by your browsing level');
const changeLink = () => page.getByRole('button', { name: 'Change' });

describe('HiddenModelsNotice', () => {
  afterEach(() => {
    region.restricted = false;
  });

  test('a viewer who can raise their level sees the count and the Change control', async () => {
    renderWithProviders(<Probe />, { flags: { canViewNsfw: true } });
    await expect.element(countText()).toBeInTheDocument();
    await expect.element(changeLink()).toBeInTheDocument();
  });

  test('a viewer without canViewNsfw sees neither', async () => {
    renderWithProviders(
      <>
        <Probe />
        <span>rendered</span>
      </>,
      { flags: { canViewNsfw: false } }
    );
    await expect.element(page.getByText('rendered')).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('browsing level');
    expect(document.querySelectorAll('button')).toHaveLength(0);
  });

  test('a region-restricted viewer sees neither', async () => {
    region.restricted = true;
    renderWithProviders(
      <>
        <Probe />
        <span>rendered</span>
      </>,
      { flags: { canViewNsfw: true } }
    );
    await expect.element(page.getByText('rendered')).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('browsing level');
    expect(document.querySelectorAll('button')).toHaveLength(0);
  });
});
