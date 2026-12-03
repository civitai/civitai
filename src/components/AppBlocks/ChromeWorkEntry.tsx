import { IconCode } from '@tabler/icons-react';

import {
  WORK_HOST_SURFACES,
  useWorkGate,
  useWorkTarget,
  workAssistantHref,
} from '~/components/Apps/WorkOnAppAction';
import { WORK_ACTION_LABEL } from '~/shared/constants/app-work.constants';
import type { BlockHostSurface } from './blockInitFragmentGate';
import { ChromeSurfaceItem } from './ChromeSurface';
import { useChromeListingDetail } from './useChromeListingDetail';

/**
 * "WORK ON THIS APP" in the running app's ⋮ menu, for the app's team.
 *
 * Same lazy shape as `ChromeForkMenuItem`: the cheap synchronous gates (a slug, a host surface
 * that offers it, App Assistant and the rollout flag) decide whether the query-bearing half
 * mounts at all; that half reads the listing through the chrome's one listing read and then the
 * server's work target, both only while the menu is open. `WORK_HOST_SURFACES` says where.
 */
export function ChromeWorkMenuItem({
  slug,
  hostSurface,
}: {
  /** The app's STORE slug. Omitted → no entry point. */
  slug: string | undefined;
  hostSurface: BlockHostSurface | undefined;
}) {
  const offered = useWorkGate();
  if (!slug || !hostSurface || !WORK_HOST_SURFACES[hostSurface] || !offered) return null;
  return <ChromeWorkMenuItemBody slug={slug} />;
}

function ChromeWorkMenuItemBody({ slug }: { slug: string }) {
  const { detail } = useChromeListingDetail(slug);
  const target = useWorkTarget(detail?.id, detail?.kind === 'onsite');
  if (!detail || !target) return null;
  return (
    <ChromeSurfaceItem
      href={workAssistantHref(detail.slug)}
      leftSection={<IconCode size={14} stroke={1.5} />}
      data-testid="app-block-work-menu-item"
    >
      {WORK_ACTION_LABEL}
    </ChromeSurfaceItem>
  );
}
