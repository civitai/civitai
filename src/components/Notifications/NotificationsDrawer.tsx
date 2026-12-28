import { Drawer, FocusTrap } from '@mantine/core';
import { useClickOutside } from '@mantine/hooks';

import type { CSSProperties, KeyboardEvent, ReactNode } from 'react';
import { useState } from 'react';
import { flushSync } from 'react-dom';
import { NotificationsComposed } from '~/components/Notifications/NotificationsComposed';
import { useMusicPlayerBarHeight } from '~/components/MusicPlayer/useMusicPlayerBarHeight';
import { useIsMobile } from '~/hooks/useIsMobile';
import { useDialogContext } from '~/components/Dialog/DialogProvider';
import classes from './NotificationsDrawer.module.scss';

export default function NotificationsDrawer({ toggleNode }: { toggleNode: HTMLDivElement | null }) {
  const dialog = useDialogContext();
  return (
    <NotificationsDrawerFrame dialog={dialog} toggleNode={toggleNode}>
      <NotificationsComposed onClose={dialog.onClose} />
    </NotificationsDrawerFrame>
  );
}

export function NotificationsDrawerFrame({
  dialog,
  toggleNode,
  children,
}: {
  dialog: ReturnType<typeof useDialogContext>;
  toggleNode: HTMLDivElement | null;
  children: ReactNode;
}) {
  const mobile = useIsMobile();
  const playerBarHeight = useMusicPlayerBarHeight();
  const [drawer, setDrawer] = useState<HTMLDivElement | null>(null);
  // A click elsewhere has just focused what was clicked; handing focus back to the bell would take
  // it from a comment box mid-type, and a typed Space on the bell reopens the drawer.
  const [returnFocus, setReturnFocus] = useState(true);
  useClickOutside(
    () => {
      flushSync(() => setReturnFocus(false));
      dialog.onClose();
    },
    null,
    [toggleNode, drawer]
  );

  return (
    <Drawer
      position={mobile ? 'bottom' : 'right'}
      size={mobile ? '100dvh' : '710px'}
      classNames={classes}
      shadow="lg"
      transitionProps={{ transition: mobile ? 'slide-up' : 'slide-left' }}
      closeOnClickOutside={false}
      withCloseButton={false}
      withOverlay={mobile}
      returnFocus={returnFocus}
      style={{ '--music-player-bar-height': `${playerBarHeight}px` } as CSSProperties}
      // The phone sheet is full height, so the player bar would cover its bottom.
      styles={mobile ? { body: { paddingBottom: playerBarHeight } } : undefined}
      {...dialog}
    >
      <div ref={setDrawer} className="flex size-full flex-col">
        {/* Otherwise the first focus is Mark all as read, which one stray Space or Enter fires. */}
        <FocusTrap.InitialFocus onKeyDown={wrapShiftTab} />
        {children}
      </div>
    </Drawer>
  );
}

/**
 * The focus trap wraps Shift+Tab only from the dialog or its first tab stop, and this hidden
 * target is neither, so the key would leave for the page behind. Focusing the dialog hands the
 * key to the trap, which listens on the document after this handler and wraps to the last stop.
 */
function wrapShiftTab(event: KeyboardEvent<HTMLElement>) {
  if (event.key !== 'Tab' || !event.shiftKey) return;
  event.currentTarget.closest<HTMLElement>('[role="dialog"]')?.focus();
}
