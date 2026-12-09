import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../../test/component-setup';

const { Model3DSearchItem } = await import('~/components/AutocompleteSearch/renderItems/model3d');

const PG = 1;
const R = 4;

const hit = ({ model, thumbnail }: { model: number; thumbnail: number }) =>
  ({
    id: 5,
    objectID: '5',
    name: 'Low Poly Dragon',
    nsfwLevel: model,
    user: { id: 7, username: 'sculptor' },
    thumbnailImage: {
      id: 50,
      url: 'thumb',
      name: 'thumb.png',
      type: 'image',
      hash: 'LEHV6nWB2yk8pyo0adR*.7kCMdnj',
      width: 512,
      height: 512,
      nsfwLevel: thumbnail,
    },
  } as never);

const renderRow = (levels: { model: number; thumbnail: number }) =>
  renderWithProviders(<Model3DSearchItem value="5" label="Low Poly Dragon" hit={hit(levels)} />);

// As the /3d-models card: the stricter of the model's and the thumbnail's level decides the blur.
describe('Model3DSearchItem', () => {
  test('blurs a mature thumbnail', async () => {
    renderRow({ model: PG, thumbnail: R });
    await expect.element(page.getByText('Low Poly Dragon')).toBeInTheDocument();
    expect(page.getByTestId('model3d-thumbnail-blurred').elements()).toHaveLength(1);
  });

  test('blurs a safe thumbnail on a mature model', async () => {
    renderRow({ model: R, thumbnail: PG });
    await expect.element(page.getByText('Low Poly Dragon')).toBeInTheDocument();
    expect(page.getByTestId('model3d-thumbnail-blurred').elements()).toHaveLength(1);
  });

  test('shows a safe model unblurred, with its creator', async () => {
    renderRow({ model: PG, thumbnail: PG });
    await expect.element(page.getByText('sculptor')).toBeInTheDocument();
    expect(page.getByTestId('model3d-thumbnail-blurred').elements()).toHaveLength(0);
  });
});
