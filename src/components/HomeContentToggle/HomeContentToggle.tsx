import { Button, Group, Text } from '@mantine/core';
import { Menu, Tooltip } from '~/components/MantineOverlays';
import { useLocalStorage } from '@mantine/hooks';
import { IconCaretDown, IconPointFilled } from '@tabler/icons-react';
import clsx from 'clsx';
import { useRouter } from 'next/router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { NextLink as Link } from '~/components/NextLink/NextLink';
import { ShellLink } from '~/components/AppLayout/ShellDs/ShellDs';
import { navIcons } from '~/components/HomeContentToggle/nav-icons';
import { navRegistry, type NavRegistryEntry } from '~/components/HomeContentToggle/nav-registry';
import { resolveNavItems } from '~/components/HomeContentToggle/resolve-nav-items';
import { tabHrefKeepingSearch } from '~/components/Search/search-target';
import { useCurrentUserSettings } from '~/components/UserSettings/hooks';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { getDisplayName } from '~/utils/string-helpers';
import { trpc } from '~/utils/trpc';
import { isDefined } from '~/utils/type-guards';
import classes from './HomeContentToggle.module.css';

/**
 * The user's resolved sub nav. Placement comes from their saved config rather than the viewport —
 * the container queries that used to move `grouped` items in and out of the More menu by width
 * are gone, and `defaultPlacement` in the registry carries what they used to decide.
 */
export function useResolvedNav() {
  const features = useFeatureFlags();
  const currentUser = useCurrentUser();
  const settings = useCurrentUserSettings();

  return useMemo(
    () => resolveNavItems(navRegistry, { features, isAuthed: !!currentUser }, settings.navigation),
    [features, currentUser, settings.navigation]
  );
}

/** Which edges of a horizontal scroller have content past them. */
function useScrollEdges(ref: React.RefObject<HTMLElement | null>, content: unknown) {
  const [edges, setEdges] = useState({ start: false, end: false });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    // 1px of slack: Chromium's scroll offset can be fractional while the widths are rounded.
    const check = () => {
      const start = el.scrollLeft > 1;
      const end = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
      setEdges((prev) => (prev.start === start && prev.end === end ? prev : { start, end }));
    };
    check();
    el.addEventListener('scroll', check, { passive: true });
    const observer = new ResizeObserver(check);
    observer.observe(el);
    return () => {
      el.removeEventListener('scroll', check);
      observer.disconnect();
    };
    // `content`: the row's box keeps its size when tabs change, so the observer would miss it.
  }, [ref, content]);
  return edges;
}

/** A gradient into the sub-nav's background over one edge of the tab row, while tabs lie past it. */
function EdgeFade({ side }: { side: 'start' | 'end' }) {
  return (
    <div
      aria-hidden
      data-edge-fade={side}
      // Sticky inside the scroller, and a negative margin so it overlays the tabs instead of
      // taking a slot in the row.
      className={clsx(
        'pointer-events-none sticky z-10 h-8 w-12 shrink-0 from-gray-1 to-transparent dark:from-dark-6',
        side === 'start' ? 'left-0 -mr-12 bg-gradient-to-r' : 'right-0 -ml-12 bg-gradient-to-l'
      )}
    />
  );
}

export function HomeTabs() {
  const router = useRouter();
  const activePath = router.pathname.split('/')[1] || 'home';
  const { bar, more, showLabels } = useResolvedNav();
  const features = useFeatureFlags();
  const ds = !!features.shellDesignSystemMarkup;
  const hrefFor = (entry: NavRegistryEntry) =>
    tabHrefKeepingSearch(features, router.pathname, entry.url, router.query.query);

  const [moreOpened, setMoreOpened] = useState(false);
  const [lastSeenChangelog] = useLocalStorage<number>({
    key: 'last-seen-changelog',
    defaultValue: 0,
    getInitialValueInEffect: false,
  });
  const { data: latestChangelog } = trpc.changelog.getLatest.useQuery();

  const hasUnreadChangelog = (latestChangelog ?? 0) > lastSeenChangelog;
  const rowRef = useRef<HTMLDivElement>(null);
  const edges = useScrollEdges(rowRef, `${bar.length}:${showLabels}`);
  const isActive = (entry: NavRegistryEntry) =>
    entry.activeMatch
      ? router.pathname.startsWith(entry.activeMatch)
      : activePath === entry.key || (activePath === 'changelog' && entry.key === 'updates');

  const dot = (entry: NavRegistryEntry, className?: string) => {
    if (entry.key === 'updates' && hasUnreadChangelog)
      return <IconPointFilled color="green" size={10} className={className} />;
    if (entry.new && entry.new > new Date())
      return <IconPointFilled color="green" size={10} aria-label="New" className={className} />;
    return null;
  };

  return (
    // Horizontal padding only, and it is load-bearing: `overflow-x: auto` clips at the padding box,
    // and an outline contributes no scrollable overflow, so without it the first pill's focus ring
    // is cut on the left and the last control's on the right with no way to scroll them into view.
    // No VERTICAL padding — it would make the bar taller on every page, which Justin declined on
    // review, so the ring is clipped top and bottom.
    //
    // Not `px-1`: Mantine's ring is a `2px` outline at `calc(0.125rem * var(--mantine-scale))`
    // offset, so a pure-rem class matches the ink only at a 16px root with scale 1. 4px at
    // defaults.
    //
    // `flex-1` keeps `SubNav2`'s feed filters on this same line. That container wraps, and a
    // wrapping container places items at their flex BASIS before shrinking any of them, so at the
    // default `basis: auto` this row's ~1334px of content does not fit and the filters wrap to a
    // second line. `basis: 0` lets both share the line and this row absorb the shortfall by
    // scrolling. `shrink-0` on the More button below is the other half: the shrink then lands on
    // the children, and More is the one that collapses — to an empty 28px circle.
    // The fades are sticky children pinned to the row's visible edges, not a mask on the row:
    // a mask clips the More dropdown, which renders inside the row.
    <div
      className="flex flex-1 items-center gap-1 overflow-x-auto overflow-y-hidden px-[calc(0.125rem*var(--mantine-scale,1)+2px)] text-black dark:text-white"
      ref={rowRef}
    >
      {edges.start && <EdgeFade side="start" />}
      {bar.map((entry) => {
        const label = getDisplayName(entry.key);
        // Mantine's `disabled` only gates the Transition, not the portal — a disabled Tooltip
        // still appends a div to document.body per item and pays useFloating on every render of
        // a component that re-renders on every navigation. Nobody has a saved config on day one,
        // so `showLabels` is true for everyone: wrap only when the tooltip can actually open.
        const pillClassName = clsx('h-8 overflow-visible rounded-full border-none py-2', {
          ['pl-3 pr-4']: showLabels,
          ['px-3']: !showLabels,
          ['bg-gray-4 dark:bg-dark-4']: isActive(entry),
          [classes.tabHighlight]: entry.key === 'shop',
        });
        const button = ds ? (
          <ShellLink
            key={entry.key}
            variant="default"
            size="sm"
            href={hrefFor(entry)}
            aria-label={showLabels ? undefined : label}
            // Mantine's label slot carried `flex gap-2 items-center capitalize`; the design-system
            // button is already an `inline-flex` row with an 8px gap, so only `capitalize` moves.
            className={clsx(pillClassName, 'capitalize')}
          >
            {navIcons[entry.key]({ size: 16 })}
            {/* NO `text-base font-medium` here, unlike the Mantine branch: those never rendered
                there (see that branch's comment), and with no `.mantine-Button-label` ancestor
                they WOULD render here, as 16px/500 against the pill's 14px/600. */}
            {showLabels && <span>{label}</span>}
            {dot(entry, '-ml-1 -mr-2')}
          </ShellLink>
        ) : (
          <Button
            key={entry.key}
            variant="default"
            component={Link}
            href={hrefFor(entry)}
            // Icon-only tabs lose their accessible name with the text, so it moves to the label.
            aria-label={showLabels ? undefined : label}
            className={pillClassName}
            classNames={{ label: 'flex gap-2 items-center capitalize overflow-visible' }}
          >
            {navIcons[entry.key]({ size: 16 })}
            {/* These two do NOT render: `globals.css`'s `.mantine-Button-label *` sets `font-size`
                and `font-weight` to `inherit`, is unlayered, and sits after `@tailwind utilities`,
                so the span inherits Mantine's `size="sm"` 14px/600. Three reviewers have read this
                as 16px/500 in one day. Measured 2026-09-15. */}
            {showLabels && <span className="text-base font-medium capitalize">{label}</span>}
            {dot(entry, '-ml-1 -mr-2')}
          </Button>
        );

        return showLabels ? (
          button
        ) : (
          <Tooltip
            key={entry.key}
            // The SAME `capitalize` transform the pill's label uses, rather than a title-cased
            // copy of the string — a helper would be a second source of casing free to drift
            // from the CSS, which is what made the tooltip read "models" beside a pill reading
            // "Models".
            label={<span className="capitalize">{label}</span>}
            withinPortal
          >
            {button}
          </Tooltip>
        );
      })}
      {more.length > 0 && (
        <Menu position="bottom-end" onChange={setMoreOpened}>
          <Menu.Target>
            <Button
              radius="xl"
              size="sm"
              color="gray"
              variant="subtle"
              data-active={moreOpened}
              className={clsx('h-8 shrink-0', classes.moreButton)}
            >
              <Group gap={4} wrap="nowrap">
                More
                <IconCaretDown size={16} fill="currentColor" />
              </Group>
            </Button>
          </Menu.Target>
          <Menu.Dropdown>
            {more.map((entry) => (
              <Link legacyBehavior key={entry.key} href={hrefFor(entry)} passHref>
                <Menu.Item
                  component="a"
                  leftSection={navIcons[entry.key]({ size: 16 })}
                  className={clsx(
                    entry.classes
                      ?.map((c) =>
                        classes.hasOwnProperty(c) ? classes[c as keyof typeof classes] : null
                      )
                      .filter(isDefined)
                  )}
                >
                  <Group gap={4} wrap="nowrap">
                    <Text tt="capitalize">{getDisplayName(entry.key)}</Text>
                    {dot(entry)}
                  </Group>
                </Menu.Item>
              </Link>
            ))}
          </Menu.Dropdown>
        </Menu>
      )}
      {edges.end && <EdgeFade side="end" />}
    </div>
  );
}
