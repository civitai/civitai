import type { ModalProps } from '@mantine/core';
import { Modal } from '@mantine/core';
import { ScrollArea } from '~/components/ScrollArea/ScrollArea';

/** Above Mantine's modal default (200). Anything a page modal opens on top needs more. */
export const PAGE_MODAL_Z_INDEX = 250;

/**
 * Page modals share one z-index, so document order puts the last one opened in front. That needs
 * them to render in place (`withinPortal={false}`): a portaled one would cover every one that isn't.
 */
export function PageModal({ children, ...props }: ModalProps) {
  return (
    <Modal
      transitionProps={{ duration: 0 }}
      {...props}
      styles={{
        inner: { position: 'absolute' },
        // Over the page column only, so the generator beside it stays usable.
        overlay: { position: 'absolute' },
        // Full screen, Mantine makes the content 100dvh tall. Inside its target that runs past the
        // target's bottom: under the music player's bar, the last row of the page column. The
        // inner already spans the target, so the content takes its height instead.
        ...(props.fullScreen && { content: { height: '100%' } }),
        body: { height: '100%', width: '100%', display: 'flex', flexDirection: 'column' },
      }}
      zIndex={PAGE_MODAL_Z_INDEX}
      withinPortal={false}
      // The lock would also stop scrolling in a page modal opened over this one.
      lockScroll={false}
    >
      {/* a drag inside a modal should never reload the page underneath it */}
      <ScrollArea pb={0} withPullToRefresh={false}>
        {children}
      </ScrollArea>
    </Modal>
  );
}
