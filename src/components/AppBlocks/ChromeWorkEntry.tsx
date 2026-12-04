import { IconCode } from '@tabler/icons-react';

import { useWorkGate, useWorkTarget } from '~/components/Apps/WorkOnAppAction';
import { WORK_HOST_SURFACES, workAssistantHref } from '~/components/Apps/workOnAppGate';
import { WORK_ACTION_LABEL } from '~/shared/constants/app-work.constants';
import type { BlockHostSurface } from './blockInitFragmentGate';
import { ChromeSurfaceItem } from './ChromeSurface';

/**
 * "WORK ON THIS APP" in the running app's ⋮ menu, for the app's team.
 *
 * Same lazy shape as `ChromeForkMenuItem`: the cheap synchronous gates (a slug, a host surface
 * that offers it, App Assistant and the rollout flag) decide whether the query-bearing half
 * mounts at all; that half asks the server for the work target by the app's slug, only while
 * the menu is open. `WORK_HOST_SURFACES` says where.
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
  // By slug, not through the store's listing read: a delisted app (a private run) is not in the
  // store, and still its team's.
  const target = useWorkTarget({ slug }, true);
  if (!target) return null;
  return (
    <ChromeSurfaceItem
      href={workAssistantHref(slug)}
      leftSection={<IconCode size={14} stroke={1.5} />}
      data-testid="app-block-work-menu-item"
    >
      {WORK_ACTION_LABEL}
    </ChromeSurfaceItem>
  );
}
