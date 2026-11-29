import { describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';

// At phone width the collections list lives in a drawer. It had no Create action, so a phone user
// could not start a collection from the collections page.

const openDialog = vi.hoisted(() => vi.fn());

vi.mock('~/components/Dialog/openDialog', () => ({ openDialog }));
vi.mock('~/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ id: 1, username: 'author', isModerator: false }),
}));
vi.mock('~/hooks/useSubnavBottom', () => ({ SUBNAV_STICKY_GAP: 16, useSubnavBottom: () => 0 }));
vi.mock('~/components/ContainerProvider/useContainerSmallerThan', () => ({
  useContainerSmallerThan: () => true,
}));
vi.mock('~/components/Collections/CollectionCollaborators/CollectionInvitesButton', () => ({
  CollectionInvitesButton: () => null,
}));
vi.mock('~/components/Collections/MyCollections', () => ({
  MyCollections: ({ children }: { children: (slots: Record<string, unknown>) => unknown }) =>
    children({
      FilterBox: null,
      ListMenu: null,
      Filters: null,
      InviteList: null,
      Collections: <div>collection 0</div>,
      isLoading: false,
    }),
}));

import { renderWithProviders } from '../../../test/component-setup';
import { CollectionsLayout } from '~/components/Collections/CollectionsLayout';

describe('collections drawer at phone width', () => {
  test('offers Create, which opens the create collection dialog', async () => {
    renderWithProviders(<CollectionsLayout autoOpenDrawer>{null}</CollectionsLayout>);

    const drawer = page.getByRole('dialog');
    await expect.element(drawer.getByText('collection 0')).toBeVisible();
    await userEvent.click(drawer.getByRole('button', { name: 'Create' }));

    expect(openDialog).toHaveBeenCalledTimes(1);
    const loader = openDialog.mock.calls[0][0] as () => Promise<{ default: unknown }>;
    const { default: modal } = await loader();
    const { default: CollectionEditModal } = await import(
      '~/components/Collections/CollectionEditModal'
    );
    expect(modal).toBe(CollectionEditModal);
  });
});
