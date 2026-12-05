import { useState } from 'react';
import { describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { renderWithProviders } from '../../../test/component-setup';
import { ContainerProvider } from '~/components/ContainerProvider/ContainerProvider';
import { NotificationsDrawerFrame } from './NotificationsDrawer';

/**
 * The notifications drawer, opened from the bell and closed by a click elsewhere on the page. Its
 * first child stands in for the real header, whose first button is Mark all as read.
 */

function Page({ markAll }: { markAll: () => void }) {
  const [opened, setOpened] = useState(false);
  const [toggle, setToggle] = useState<HTMLDivElement | null>(null);
  return (
    <>
      <div ref={setToggle}>
        <button onClick={() => setOpened((open) => !open)}>Bell</button>
      </div>
      <textarea aria-label="Comment" />
      <NotificationsDrawerFrame
        dialog={{ opened, onClose: () => setOpened(false), zIndex: 200 }}
        toggleNode={toggle}
      >
        <button onClick={markAll}>Mark all as read</button>
        <button>Settings</button>
      </NotificationsDrawerFrame>
    </>
  );
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

async function openDrawer(markAll = vi.fn()) {
  renderWithProviders(
    <ContainerProvider containerName="main">
      <Page markAll={markAll} />
    </ContainerProvider>,
    { user: { id: 1 } }
  );
  await userEvent.click(page.getByRole('button', { name: 'Bell' }));
  await expect.element(page.getByRole('button', { name: 'Mark all as read' })).toBeVisible();
  await settle();
  return markAll;
}

describe('the notifications drawer', () => {
  test('a click into a comment box after opening it keeps the box focused', async () => {
    await openDrawer();
    const comment = page.getByRole('textbox', { name: 'Comment' });
    await userEvent.click(comment);
    await settle();
    expect(document.activeElement).toBe(comment.element());
  });

  test('closing it with Escape still puts focus back on the bell', async () => {
    await openDrawer();
    await userEvent.keyboard('{Escape}');
    await settle();
    expect(document.activeElement).toBe(page.getByRole('button', { name: 'Bell' }).element());
  });

  test('opens with focus inside it but off its first button, so a stray Space or Enter presses nothing', async () => {
    const markAll = await openDrawer();
    expect(page.getByRole('dialog').element().contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(
      page.getByRole('button', { name: 'Mark all as read' }).element()
    );
    await userEvent.keyboard(' ');
    await userEvent.keyboard('{Enter}');
    expect(markAll).not.toHaveBeenCalled();
  });

  test('Shift+Tab from its initial focus wraps to the last button in the drawer', async () => {
    await openDrawer();
    await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
    expect(document.activeElement).toBe(page.getByRole('button', { name: 'Settings' }).element());
  });
});
