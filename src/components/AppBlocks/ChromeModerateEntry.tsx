import { IconShieldCog } from '@tabler/icons-react';

import { ChromeSurfaceItem } from './ChromeSurface';

/** Where "Moderate this app" leads: `/apps/review` → App content → By app, on this app. */
export function moderateAppHref(appBlockId: string): string {
  return `/apps/review?tab=storage-reports&view=app&app=${encodeURIComponent(appBlockId)}`;
}

/**
 * The platform-nav item "Moderate this app". Shortcut only: the destination's procedures are
 * `moderatorProcedure`, so caller gating is not the control. `appBlockId` is the `AppBlock.id`
 * row key.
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
