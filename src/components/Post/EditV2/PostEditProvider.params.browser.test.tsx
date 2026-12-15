import { describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../../test/component-setup';
import type * as TrpcMod from '~/utils/trpc';

/**
 * The editor's params come from the URL, and they change without a remount: the generator puts
 * `src` in the query of a create page that is already open, and the dropzone reads it from here.
 */

vi.mock('~/utils/trpc', async (importOriginal) => {
  const { makeTrpcProxy } = await import('../../../../test/trpcProxyStub');
  return { ...(await importOriginal<typeof TrpcMod>()), trpc: makeTrpcProxy() };
});

// eslint-disable-next-line import/first
import { PostEditProvider, usePostEditParams } from '~/components/Post/EditV2/PostEditProvider';

function Src() {
  const { src, continues } = usePostEditParams();
  return <p>{`src=${src ?? 'none'} continues=${continues ?? 'none'}`}</p>;
}

describe('PostEditProvider params', () => {
  test('a query change on the open page reaches usePostEditParams', async () => {
    const view = await renderWithProviders(
      <PostEditProvider params={{ continues: 29 }}>
        <Src />
      </PostEditProvider>
    );
    await expect.element(page.getByText('src=none continues=29')).toBeVisible();

    await view.rerender(
      <PostEditProvider params={{ continues: 29, src: 'generator' }}>
        <Src />
      </PostEditProvider>
    );
    await expect.element(page.getByText('src=generator continues=29')).toBeVisible();
  });
});
