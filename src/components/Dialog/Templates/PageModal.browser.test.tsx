import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';

import { Modal } from '@mantine/core';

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
      padding={0}
      fullScreen
    >
      <div data-testid="full-screen" style={{ minHeight: 3000 }}>
        <button onClick={dialog.onClose}>Close full screen</button>
      </div>
    </PageModal>
  );
}

/** Not a page modal: Mantine's own, which locks scrolling outside itself. */
function LockingModal() {
  const { opened, onClose } = useDialogContext();
  return (
    <Modal opened={opened} onClose={onClose} transitionProps={{ duration: 0 }}>
      <div data-testid="locking" />
    </Modal>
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
  // _document declares the layer order (plus civitai.components); the harness needs the same
  // relative order.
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

    const wheelIsBlocked = () => {
      const wheel = new WheelEvent('wheel', { deltaY: 100, bubbles: true, cancelable: true });
      page.getByTestId('full-screen').element().dispatchEvent(wheel);
      return wheel.defaultPrevented;
    };

    // Control: a lock does block this wheel. Once this later one is active, a lock from the window
    // would be too, and would take over when this one closes.
    dialogStore.trigger({ id: 'locking', component: LockingModal });
    await vi.waitFor(() => expect(wheelIsBlocked()).toBe(true));
    dialogStore.closeById('locking');
    await vi.waitFor(() => expect(wheelIsBlocked()).toBe(false));
  });

  test('keeps its scroll position when a dialog opened over it closes', async () => {
    renderPage();
    dialogStore.trigger({ id: 'full-screen', component: FullScreenModal });
    await vi.waitFor(() => expect(inFront()).toBe('full-screen'));
    const scroller = () => {
      let el = page.getByTestId('full-screen').element().parentElement;
      while (el && el.scrollHeight <= el.clientHeight + 1) el = el.parentElement;
      return el as HTMLElement;
    };
    scroller().scrollTop = 700;
    expect(scroller().scrollTop).toBe(700);

    dialogStore.trigger({ id: 'locking', component: LockingModal });
    await expect.element(page.getByTestId('locking')).toBeInTheDocument();
    dialogStore.closeById('locking');
    await vi.waitFor(() => expect(document.querySelector('[data-testid="locking"]')).toBeNull());
    expect(scroller().scrollTop).toBe(700);
  });

  test('a full-screen one leaves the top safe area to the page around it', async () => {
    document.documentElement.style.setProperty('--safe-area-inset-top', '47px');
    try {
      renderWithProviders(
        <div id="__next" style={{ height: '100vh' }}>
          <div id="main" style={{ position: 'relative', height: '100%' }}>
            <DialogProvider />
          </div>
        </div>
      );
      dialogStore.trigger({ id: 'full-screen', component: FullScreenModal });
      await vi.waitFor(() => expect(inFront()).toBe('full-screen'));
      expect(page.getByTestId('full-screen').element().getBoundingClientRect().top).toBe(47);
    } finally {
      document.documentElement.style.removeProperty('--safe-area-inset-top');
    }
  });
});
