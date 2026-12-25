import clsx from 'clsx';
import type { ReactNode } from 'react';
import { AdSideTall } from '~/components/Ads/AdPlacements';
import { useContainerProviderStore } from '~/components/ContainerProvider/ContainerProvider';
import { breakpoints } from '~/utils/tailwind';
import classes from './AdRail.module.scss';

// Must match the `@container main` rule in AdRail.module.scss.
const RAIL_MIN_WIDTH = parseInt(breakpoints.xl, 10);

/** The sticky tall ad itself, shown only when the page area is wide. Place it in a layout's own row. */
export function AdRailSlot({ className }: { className?: string }) {
  // A boolean, so a resize re-renders the slot only when it crosses the threshold.
  const canShowRail = useContainerProviderStore(
    (state) => (state.main?.inlineSize ?? 0) >= RAIL_MIN_WIDTH
  );
  return <div className={clsx(classes.rail, className)}>{canShowRail && <AdSideTall />}</div>;
}

/**
 * Puts the rail beside `children` when the page area is wide. `show` reserves the rail's column, so set it
 * from what the server knows (not whether ads end up loading), or the content shifts.
 */
export function AdRail({
  show,
  className,
  children,
}: {
  show: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={clsx(classes.region, show && classes.withRail, className)}>
      {children}
      {show && <AdRailSlot />}
    </div>
  );
}
