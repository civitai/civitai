import { afterEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../../test/scriptedTrpcNetwork';
import { DialogProvider } from '~/components/Dialog/DialogProvider';
import { dialogStore, useDialogStore } from '~/components/Dialog/dialogStore';
import ProfileHiddenTabsModal from '~/components/Profile/ProfileHiddenTabsModal';

const savedNavigation = { bar: ['home', 'models'], more: ['shop'], hidden: ['videos'] };

function openTabsWindow(answer: (path: string, input: unknown) => unknown) {
  renderWithProviders(
    <ScriptedTrpcNetwork answer={answer}>
      <DialogProvider />
    </ScriptedTrpcNetwork>,
    { user: { id: 7, username: 'maker' } }
  );
  dialogStore.trigger({
    component: ProfileHiddenTabsModal,
    props: { userId: 7, username: 'maker', privacySettings: null, tabs: [] },
  });
}

const keepLabels = () => page.getByRole('switch', { name: 'Keep profile tab labels' });

describe('Keep profile tab labels in the Profile tabs window', () => {
  afterEach(() => useDialogStore.getState().closeAll());

  test('stays off limits until the saved settings arrive', async () => {
    // `user.getSettings` never answers.
    openTabsWindow(() => undefined);
    await expect.element(keepLabels()).toBeDisabled();
  });

  test('saves the switch without moving the saved bar', async () => {
    const writes: unknown[] = [];
    openTabsWindow((path, input) => {
      if (path === 'user.getSettings') return { navigation: savedNavigation };
      if (path === 'user.setSettings') return writes.push(input) && {};
      if (path === 'userProfile.update') return {};
      return undefined;
    });
    await expect.element(keepLabels()).toBeEnabled();
    await keepLabels().click();
    await page.getByRole('button', { name: 'Save' }).click();

    await expect.poll(() => writes.length).toBe(1);
    const { navigation } = writes[0] as {
      navigation: typeof savedNavigation & { keepProfileLabels?: boolean };
    };
    expect(navigation.keepProfileLabels).toBe(true);
    // What the defaults would not have: the member's own hidden and moved items.
    expect(navigation.hidden).toContain('videos');
    expect(navigation.more).toContain('shop');
  });
});
