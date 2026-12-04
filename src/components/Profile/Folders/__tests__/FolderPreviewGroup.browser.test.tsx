import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../../../test/component-setup';
import { FolderPreviewGroup } from '~/components/Profile/Folders/FolderPreviewGroup';

const items = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

// 8 columns of the 240px/16px grid: 8 * 256 - 16.
function renderGroup({ loaded, count }: { loaded: number; count: number }) {
  return renderWithProviders(
    <div style={{ width: 2032 }}>
      <FolderPreviewGroup
        title="Images & videos"
        count={count}
        items={items(loaded)}
        loading={false}
        onSeeAll={() => undefined}
        render={(shown) =>
          shown.map((id) => (
            <div key={id} data-testid="card" style={{ height: 40 }}>
              {id}
            </div>
          ))
        }
      />
    </div>
  );
}

describe('FolderPreviewGroup', () => {
  test('a folder larger than the preview shows two full rows and See all', async () => {
    renderGroup({ loaded: 24, count: 51 });
    await expect.poll(() => page.getByTestId('card').all().length).toBe(16);
    const tops = new Set(
      page
        .getByTestId('card')
        .elements()
        .map((el) => el.getBoundingClientRect().top)
    );
    expect(tops.size).toBe(2);
    await expect.element(page.getByRole('button', { name: 'See all 51' })).toBeVisible();
  });

  test('a folder that fits shows every item and no See all', async () => {
    renderGroup({ loaded: 12, count: 12 });
    await expect.poll(() => page.getByTestId('card').all().length).toBe(12);
    expect(page.getByRole('button', { name: /See all/ }).elements()).toHaveLength(0);
  });
});
