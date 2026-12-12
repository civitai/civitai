import { useRouter } from 'next/router';
import { NavCustomizeNotice } from '~/components/Alerts/NavCustomizeNotice';
import { HomeTabs } from '~/components/HomeContentToggle/HomeContentToggle';
import { useFeedControlsDocked } from '~/components/Landing/FeedControlsDock';
import { SubNavSettingsButton } from '~/components/HomeContentToggle/SubNavSettingsButton';
import type { SubNavPageOption } from '~/components/HomeContentToggle/SubNavSettingsButton';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useOptionalFeatureFlags } from '~/providers/FeatureFlagsProvider';
import clsx from 'clsx';

// The filter group is the wrapper's first child. It gives up its full-width rule to leave room for
// the gear: its gap closes, its buttons stop growing and may shrink with an ellipsis, and the
// trailing chevron goes. Signed in, the images feed's group (Everyone, sort, Filters) is the
// widest and only just fits at 390px, so these are all needed. Scoped here, not in
// `FeedFilters.module.scss`, because the same group renders full width inline elsewhere.
const PHONE_FILTER_ROW = [
  'contents @max-sm:flex @max-sm:w-full @max-sm:items-start @max-sm:gap-1',
  '@max-sm:[&>:first-child]:!gap-1 @max-sm:[&>:first-child]:w-auto @max-sm:[&>:first-child]:min-w-0 @max-sm:[&>:first-child]:flex-1',
  '@max-sm:[&>:first-child>*]:min-w-0 @max-sm:[&>:first-child>*]:grow-0',
  '@max-sm:[&>:first-child_button]:min-w-0 @max-sm:[&>:first-child_button]:max-w-full',
  '@max-sm:[&>:first-child_button>span]:min-w-0 @max-sm:[&>:first-child_button>span]:truncate',
  // Below 390px (the container's own width, as `@max-sm` is) the audience button keeps only its icon.
  '@max-[389px]:[&>:first-child_button[data-collapse-label]>span]:sr-only',
  '@max-sm:[&>:first-child_button>svg]:shrink-0 @max-sm:[&>:first-child_button>svg[data-chevron]]:hidden',
].join(' ');

/**
 * The site tabs and settings gear, plus the feed filters a page passes in through the `subNav` page
 * option. Filters stay out of this module so each bar ships only with its page.
 */
export function SubNav2({
  filters: pageFilters,
  dockFilters = false,
}: {
  filters?: React.ReactNode;
  /** The page also shows `filters` inline (`FeedControlsAnchor`): show them here only once those scroll past. */
  dockFilters?: boolean;
}) {
  const router = useRouter();
  const docked = useFeedControlsDocked();
  // Undocked, the docked copy still holds its row on phones, so the bar keeps its height as the
  // controls come and go; on wider screens it shares the tabs' row and takes no space. Signed out
  // there is no gear to fill that row, so it is not held: an empty strip is worse than the jump.
  const undocked = dockFilters && !docked;
  const holdsRow = !!useCurrentUser();
  const filters = undocked && !holdsRow ? undefined : pageFilters;
  // Optional: the sub-nav also renders outside the app's providers (a page's `subNav` option).
  const features = useOptionalFeatureFlags();
  const pageOption: SubNavPageOption | undefined =
    router.pathname === '/'
      ? 'home'
      : router.pathname === '/models' && features?.modelsLanding
      ? 'models'
      : router.pathname === '/music' && features?.music
      ? 'music'
      : undefined;

  return (
    // `items-start`, not `items-center`: `HomeTabs` is a horizontal scroller, and on platforms
    // that draw classic (space-consuming) scrollbars it is taller than its pills by the scrollbar's
    // height. Centring put the filters and the gear half a scrollbar below the tabs. Justin asked
    // for them level with the tabs (2026-09-15), which is the top edge.
    //
    // The scrollbar itself is deliberately NOT hidden. It is the only thing telling anyone the row
    // scrolls, and "it doesn't look like it scrolls" was the original report. `scrollbar-none` here
    // would take the 4px back and re-break that — the sibling row in `HomeStyleSegmentedControl`
    // styles its scrollbar rather than removing it, if a thinner one is ever wanted.
    <div
      className={clsx('flex items-start justify-between gap-2 px-2 py-1', {
        ['flex-wrap']: router.pathname !== '/',
      })}
    >
      <HomeTabs />
      <NavCustomizeNotice />
      {filters ? (
        // Below `sm` the feed filters and the gear share ONE row under the tabs, so the tabs row
        // keeps all its width to scroll in. `contents` leaves desktop as it was.
        <div
          className={clsx(
            PHONE_FILTER_ROW,
            undocked && '[&>:first-child]:invisible @sm:[&>:first-child]:hidden'
          )}
        >
          {filters}
          {/* Pushes the gear right when the group is hidden on phones (the hub pages). */}
          <SubNavSettingsButton
            pageOption={pageOption}
            className={undocked ? 'ml-auto' : '@max-sm:ml-auto'}
          />
        </div>
      ) : (
        <SubNavSettingsButton pageOption={pageOption} className="ml-auto" />
      )}
    </div>
  );
}
