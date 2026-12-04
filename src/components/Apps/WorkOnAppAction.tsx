import { Button } from '@mantine/core';
import { IconCode } from '@tabler/icons-react';
import Link from 'next/link';

import type { BlockHostSurface } from '~/components/AppBlocks/blockInitFragmentGate';
import { Menu } from '~/components/MantineOverlays';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useOptionalFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { WORK_ACTION_LABEL, WORK_QUERY_PARAM } from '~/shared/constants/app-work.constants';
import { canAccessAppAssistant } from '~/shared/utils/app-blocks-access';
import { trpc } from '~/utils/trpc';

/**
 * "WORK ON THIS APP" — the button that opens an app's own code in App Assistant
 * (`/apps/build?work=<slug>`) for its owner and accepted editors, on My apps, the listing's ⋮
 * menu, the store page's action card (in place of Fork) and the running app's ⋮ menu.
 *
 * 🔴 THE GATES HERE DECIDE AN AFFORDANCE, NEVER AN ENTITLEMENT. Who is on the team, and which
 * version opens, is the server's (`appListings.getWorkTarget`, which answers `null` to everyone
 * else); the page re-reads it on arrival. Each gate here only ever HIDES.
 */

type WorkFlags = { appBlocks?: boolean; appAssistant?: boolean; appBlocksWorkOnApp?: boolean };

/** The viewer-side gate: signed in, with App Assistant and the `app-blocks-work-on-app` flag. */
export function canOfferWork(features: WorkFlags | null | undefined, signedIn: boolean): boolean {
  return signedIn && !!features && canAccessAppAssistant(features) && !!features.appBlocksWorkOnApp;
}

/** {@link canOfferWork} for the current viewer. */
export function useWorkGate(): boolean {
  const features = useOptionalFeatureFlags();
  const user = useCurrentUser();
  return canOfferWork(features, !!user);
}

/** The App Assistant URL that opens the app with "Work on this app". */
export function workAssistantHref(slug: string): string {
  return `/apps/build?${WORK_QUERY_PARAM}=${encodeURIComponent(slug)}`;
}

/**
 * Which app hosts offer "Work on this app" in the ⋮ menu. Unlike Fork, a private run (a delisted
 * or suspended app) still belongs to its team: the item asks the server by the app's slug, not
 * through the store's listing read, which a delisted app is not in. Not on the dev tunnel (the author is already
 * running their own code) nor the review preview (a moderator's view). A total `Record`, so a new
 * host surface is a compile error here until someone decides.
 */
export const WORK_HOST_SURFACES: Record<BlockHostSurface, boolean> = {
  'model-slot': true,
  'page-run': true,
  'private-run': true,
  'dev-tunnel': false,
  'review-preview': false,
};

/**
 * The viewer's work target for a listing, or `null`. Asked only once `enabled` (the gate passed,
 * and the surface wants it: a menu that is open, a card that is shown).
 */
export function useWorkTarget(
  listing: { listingId: string } | { slug: string } | null | undefined,
  enabled: boolean
) {
  const key = listing && ('listingId' in listing ? listing.listingId : listing.slug);
  const query = trpc.appListings.getWorkTarget.useQuery(listing ?? { listingId: '' }, {
    enabled: enabled && !!key,
    retry: false,
    staleTime: 60_000,
  });
  return enabled && key ? query.data ?? null : null;
}

/**
 * The menu item, for a ⋮ menu (Mantine mounts a dropdown's items only while it is open, so the
 * target is read only then). Renders nothing for a viewer the server gives no target.
 */
export function WorkOnAppMenuItem({ listingId, slug }: { listingId: string; slug: string }) {
  const offered = useWorkGate();
  if (!offered) return null;
  return <WorkOnAppMenuItemBody listingId={listingId} slug={slug} />;
}

function WorkOnAppMenuItemBody({ listingId, slug }: { listingId: string; slug: string }) {
  const target = useWorkTarget({ listingId }, true);
  if (!target) return null;
  return (
    <Menu.Item
      component={Link}
      href={workAssistantHref(slug)}
      leftSection={<IconCode size={14} stroke={1.5} />}
      data-testid="apps-listing-work-on-app"
    >
      {WORK_ACTION_LABEL}
    </Menu.Item>
  );
}

/** The store page's button, in the action card's Fork place. */
export function WorkOnAppButton({ slug }: { slug: string }) {
  return (
    <Button
      component={Link}
      href={workAssistantHref(slug)}
      variant="default"
      fullWidth
      mt="xs"
      leftSection={<IconCode size={16} />}
      data-testid="apps-listing-work-on-app-button"
    >
      {WORK_ACTION_LABEL}
    </Button>
  );
}
