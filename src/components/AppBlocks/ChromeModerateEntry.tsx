import { IconShieldCog } from '@tabler/icons-react';

import { ChromeSurfaceItem } from './ChromeSurface';

/** Where "Moderate this app" leads: `/apps/review` → App content → By app, on this app. */
export function moderateAppHref(appBlockId: string): string {
  return `/apps/review?tab=storage-reports&view=app&app=${encodeURIComponent(appBlockId)}`;
}

/**
 * The platform-nav item "Moderate this app" (in the ⋮ sheet on a phone). It replaces the
 * moderators' "Review" link when the chrome knows the running app. It takes the moderator to
 * that app's shared documents in `/apps/review`, where they can hide, delete or bulk-hide them.
 *
 * The CALLER gates it with the same `isAppReviewer` predicate as the "Review" link it replaces
 * and as the `/apps/review` server gate, so the item is never offered to a viewer the page would
 * 404. The caller also withholds it while the session is an impersonation. The destination's procedures are `moderatorProcedure`, so the link is a shortcut,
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
