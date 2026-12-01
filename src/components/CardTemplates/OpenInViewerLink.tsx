import { IconArrowsDiagonal } from '@tabler/icons-react';
import type { DialogKey, DialogState } from '~/components/Dialog/routed-dialog/registry';
import { RoutedDialogLink } from '~/components/Dialog/RoutedDialogLink';
import { Tooltip } from '~/components/MantineOverlays';

/** For media that plays where it sits, so its own clicks can't open the viewer. */
export function OpenInViewerLink<T extends DialogKey>({
  routedDialog,
  className,
}: {
  routedDialog: { name: T; state: DialogState<T> };
  className?: string;
}) {
  return (
    <Tooltip label="Open in viewer" position="left">
      <div className={className}>
        <RoutedDialogLink
          {...routedDialog}
          aria-label="Open in viewer"
          className="flex size-11 items-center justify-center rounded-lg bg-black/60 text-white hover:bg-black/80 sm:size-9"
        >
          <IconArrowsDiagonal size={18} aria-hidden />
        </RoutedDialogLink>
      </div>
    </Tooltip>
  );
}
