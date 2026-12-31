import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { BrowsingModeOverrideCtx } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { renderWithProviders } from '../../../../test/component-setup';

const { SongsSearchItem } = await import('~/components/AutocompleteSearch/renderItems/songs');

const PG = 1;
const R = 4;

const hit = (cover?: { nsfwLevel: number }) =>
  ({
    id: 5,
    objectID: '5',
    title: 'Night Drive',
    user: { id: 7, username: 'composer' },
    duration: 185,
    nsfwLevel: PG,
    tagIds: [],
    cover: cover && {
      id: 50,
      url: 'cover',
      hash: 'LEHV6nWB2yk8pyo0adR*.7kCMdnj',
      nsfwLevel: cover.nsfwLevel,
    },
  } as never);

const renderRow = (cover?: { nsfwLevel: number }) =>
  renderWithProviders(<SongsSearchItem value="5" label="Night Drive" hit={hit(cover)} />);

// A cover the viewer blurs (R or higher by default) shows only as its blur hash.
describe('SongsSearchItem', () => {
  test('blurs a mature cover, and shows a safe one', async () => {
    renderRow({ nsfwLevel: R });
    await expect.element(page.getByText('Night Drive')).toBeInTheDocument();
    expect(page.getByTestId('song-cover-blurred').elements()).toHaveLength(1);
  });

  test('leaves a safe cover unblurred, and shows the creator and length', async () => {
    renderRow({ nsfwLevel: PG });
    await expect.element(page.getByText('composer · 3:05')).toBeInTheDocument();
    expect(page.getByTestId('song-cover-blurred').elements()).toHaveLength(0);
  });

  test('shows a mature cover to a viewer who turned blurring off', async () => {
    renderWithProviders(
      <BrowsingModeOverrideCtx.Provider value={{ userBrowsingLevel: PG | R, blurLevels: 0 }}>
        <SongsSearchItem value="5" label="Night Drive" hit={hit({ nsfwLevel: R })} />
      </BrowsingModeOverrideCtx.Provider>
    );
    await expect.element(page.getByText('Night Drive')).toBeInTheDocument();
    expect(page.getByTestId('song-cover-blurred').elements()).toHaveLength(0);
  });

  test('a song without a cover gets the gradient tile', async () => {
    renderRow();
    await expect.element(page.getByTestId('music-cover-placeholder')).toBeInTheDocument();
    expect(page.getByTestId('song-cover-blurred').elements()).toHaveLength(0);
  });
});
