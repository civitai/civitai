import { Button } from '@mantine/core';
import { IconCode } from '@tabler/icons-react';
import Link from 'next/link';

import { Menu } from '~/components/MantineOverlays';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useOptionalFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { WORK_ACTION_LABEL } from '~/shared/constants/app-work.constants';
import { canOfferWork, workAssistantHref } from '~/components/Apps/workOnAppGate';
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

/** {@link canOfferWork} for the current viewer. */
export function useWorkGate(): boolean {
  const features = useOptionalFeatureFlags();
  const user = useCurrentUser();
  return canOfferWork(features, !!user);
}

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
