import { IconShieldCog } from '@tabler/icons-react';

import { ChromeSurfaceItem } from './ChromeSurface';

/** Where "Moderate this app" leads: the App storage tab of `/apps/review`, opened on this app. */
export function moderateAppHref(appBlockId: string): string {
  return `/apps/review?tab=app-storage&app=${encodeURIComponent(appBlockId)}`;
}

/**
 * The ⋮ overflow item "Moderate this app": a moderator running an app jumps to that app's shared
 * documents in `/apps/review` (newest first, hidden ones included) to hide, delete or bulk-hide
 * them.
 *
 * The CALLER gates it, with the same `isAppReviewer` predicate as the platform nav's "Review"
 * link and the `/apps/review` server gate, so the item cannot be offered to a viewer the page
 * would 404. The destination's procedures are `moderatorProcedure`, so the link is a shortcut,
 * never the control. `appBlockId` is the `AppBlock.id` row key the moderator procedures take.
 */
export function ChromeModerateMenuItem({ appBlockId }: { appBlockId: string }) {
  return (
    <ChromeSurfaceItem
      href={moderateAppHref(appBlockId)}
      leftSection={<IconShieldCog size={14} stroke={1.5} />}
      data-testid="app-block-moderate-menu-item"
    >
      Moderate this app
    </ChromeSurfaceItem>
  );
}
