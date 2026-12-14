import type { ReactNode } from 'react';
import { IconGitFork } from '@tabler/icons-react';

import { FORK_HOST_SURFACES, useForkGate, useStartFork } from '~/components/Apps/ForkAppAction';
import { useWorkGate, useWorkTarget } from '~/components/Apps/WorkOnAppAction';
import { FORK_ACTION_LABEL } from '~/shared/constants/app-fork.constants';
import { useOptionalFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { canAccessAppAssistant } from '~/shared/utils/app-blocks-access';
import type { BlockHostSurface } from './blockInitFragmentGate';
import { ChromeSurfaceItem } from './ChromeSurface';
import { useChromeListingDetail } from './useChromeListingDetail';

/**
 * FORKABLE APPS — "Fork" in the running app's ⋮ menu.
 *
 * Same lazy shape as `ChromeReviewMenuItem`: the cheap synchronous gates (a slug, a host surface
 * that offers Fork, App Assistant and the rollout flag) decide whether the query-bearing half
 * mounts at all, and that half reads the listing through the chrome's ONE listing read
 * (`useChromeListingDetail`), which Mantine only mounts while the menu is open. Hidden on the dev
 * tunnel and the review preview (`FORK_HOST_SURFACES`).
 */
export function ChromeForkMenuItem({
  slug,
  hostSurface,
}: {
  /** The app's STORE slug. Omitted → no entry point. */
  slug: string | undefined;
  hostSurface: BlockHostSurface | undefined;
}) {
  const features = useOptionalFeatureFlags();
  if (
    !slug ||
    !hostSurface ||
    !FORK_HOST_SURFACES[hostSurface] ||
    !features ||
    !canAccessAppAssistant(features) ||
    !features.appBlocksFork
  )
    return null;
  return <ChromeForkMenuItemBody slug={slug} />;
}

function ChromeForkMenuItemBody({ slug }: { slug: string }) {
  const { detail } = useChromeListingDetail(slug);
  const offered = useForkGate(detail);
  const workOffered = useWorkGate();
  if (!detail || !offered) return null;
  const action = <ChromeForkMenuItemAction listingId={detail.id} />;
  // The app's team gets "Work on this app" instead (`ChromeWorkMenuItem`): the same target read,
  // shared by the query cache, and asked only for a viewer the work gate admits.
  return workOffered ? <ForkUnlessTeam slug={slug}>{action}</ForkUnlessTeam> : action;
}

function ForkUnlessTeam({ slug, children }: { slug: string; children: ReactNode }) {
  const workTarget = useWorkTarget({ slug }, true);
  return workTarget ? null : <>{children}</>;
}

function ChromeForkMenuItemAction({ listingId }: { listingId: string }) {
  const fork = useStartFork();
  return (
    <ChromeSurfaceItem
      leftSection={<IconGitFork size={14} stroke={1.5} />}
      onClick={() => {
        if (!fork.isPending) fork.start(listingId);
      }}
      data-testid="app-block-fork-menu-item"
    >
      {FORK_ACTION_LABEL}
    </ChromeSurfaceItem>
  );
}
