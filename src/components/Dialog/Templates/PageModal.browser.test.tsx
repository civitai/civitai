import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';

import '~/styles/globals.css';
import '@mantine/core/styles.layer.css';

import { DialogProvider, useDialogContext } from '~/components/Dialog/DialogProvider';
import { dialogStore } from '~/components/Dialog/dialogStore';
import { PageModal } from '~/components/Dialog/Templates/PageModal';
import { renderWithProviders } from '../../../../test/component-setup';

/** The review: a centred window over the page. */
function WindowModal() {
  const dialog = useDialogContext();
  return (
    <PageModal {...dialog} withCloseButton={false} centered size={600}>
      <div data-testid="window" style={{ height: 300 }}>
        <button onClick={dialog.onClose}>Close window</button>
      </div>
    </PageModal>
  );
}

/** The image viewer: fills the page column and is not portaled. */
function FullScreenModal() {
  const dialog = useDialogContext();
  return (
    <PageModal
      {...dialog}
      withCloseButton={false}
      withinPortal={false}
      withOverlay={false}
      lockScroll={false}
      fullScreen
    >
      <div data-testid="full-screen" style={{ height: 3000 }}>
        <button onClick={dialog.onClose}>Close full screen</button>
      </div>
    </PageModal>
  );
}

const inFront = () => {
  const el = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
  return el?.closest('[role="dialog"]')?.querySelector<HTMLElement>('[data-testid]')?.dataset
    .testid;
};

const renderPage = () =>
  renderWithProviders(
    <div id="main" style={{ position: 'relative', height: '100vh', containerType: 'inline-size' }}>
      <DialogProvider />
    </div>
  );

beforeEach(() => {
  // The app declares this order in _document; the harness has to.
  if (!document.getElementById('layer-order')) {
    const style = document.createElement('style');
    style.id = 'layer-order';
    style.textContent = '@layer tailwind-preflight, theme, mantine, modules;';
    document.head.prepend(style);
  }
  dialogStore.closeAll();
});

describe('page modals opened over each other', () => {
  test('the last one opened is in front, and closing it uncovers the one below', async () => {
    renderPage();
    dialogStore.trigger({ id: 'window', component: WindowModal });
    await vi.waitFor(() => expect(inFront()).toBe('window'));

    dialogStore.trigger({ id: 'full-screen', component: FullScreenModal });
    await vi.waitFor(() => expect(inFront()).toBe('full-screen'));

    await page.getByRole('button', { name: 'Close full screen' }).click();
    await vi.waitFor(() => expect(inFront()).toBe('window'));

    dialogStore.trigger({ id: 'full-screen', component: FullScreenModal });
    await vi.waitFor(() => expect(inFront()).toBe('full-screen'));
    await userEvent.keyboard('{Escape}');
    await vi.waitFor(() => expect(inFront()).toBe('window'));
  });

  test('a window opened over a full-screen one is in front', async () => {
    renderPage();
    dialogStore.trigger({ id: 'full-screen', component: FullScreenModal });
    await vi.waitFor(() => expect(inFront()).toBe('full-screen'));

    dialogStore.trigger({ id: 'window', component: WindowModal });
    await vi.waitFor(() => expect(inFront()).toBe('window'));
  });

  test('a click beside the page column, on the generator, reaches it and closes nothing', async () => {
    const onClick = vi.fn();
    renderWithProviders(
      <div style={{ display: 'flex', height: '100vh' }}>
        <button style={{ width: 100 }} onClick={onClick}>
          Generator
        </button>
        <div id="main" style={{ position: 'relative', flex: 1 }}>
          <DialogProvider />
        </div>
      </div>
    );
    dialogStore.trigger({ id: 'window', component: WindowModal });
    await vi.waitFor(() => expect(inFront()).toBe('window'));

    const sidebar = document.elementFromPoint(50, innerHeight / 2) as HTMLElement;
    sidebar.click();
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(inFront()).toBe('window');
  });

  test('the one below does not block scrolling in the one in front', async () => {
    renderPage();
    dialogStore.trigger({ id: 'window', component: WindowModal });
    await vi.waitFor(() => expect(inFront()).toBe('window'));
    dialogStore.trigger({ id: 'full-screen', component: FullScreenModal });
    await expect.element(page.getByTestId('full-screen')).toBeInTheDocument();
    // The scroll lock attaches its listeners in an effect after the modal shows.
    await new Promise((resolve) => setTimeout(resolve, 100));

    const wheel = new WheelEvent('wheel', { deltaY: 100, bubbles: true, cancelable: true });
    page.getByTestId('full-screen').element().dispatchEvent(wheel);
    expect(wheel.defaultPrevented).toBe(false);
  });
});
