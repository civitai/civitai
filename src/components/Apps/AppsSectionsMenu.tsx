import { Title, UnstyledButton, VisuallyHidden } from '@mantine/core';
import { Popover } from '~/components/MantineOverlays';
import { IconChevronDown } from '@tabler/icons-react';
import { useEffect, useState, type ReactNode } from 'react';
import type { AppsSection } from '~/components/Apps/apps-sections';
import { AppsRailNavView } from '~/components/Apps/AppsRailNav';
import { APPS_RAIL_MIN_VIEWPORT } from '~/components/Apps/appsRailGeometry';

/** The trigger's accessible-name suffix; the menu's `<nav>` carries the same name. */
export const APPS_SECTIONS_LABEL = 'App sections';

/**
 * The `/apps/*` section switcher: a trigger that opens the section list in a popover.
 *
 * It replaced the narrow-screen "App sections" drawer button, which took a row of its own above the
 * page title on every apps page. Now the page TITLE is the trigger (`variant="title"`: "Build ▾"),
 * so the switcher costs no row, and it behaves the same at every width; the desktop rail stays
 * beside it. A page with no title gets a compact trigger named after the current section
 * (`variant="compact"`), which `AppsPageLayout` shows only where the rail is hidden.
 *
 * The list is the rail's own `AppsRailNavView`: the same `<nav aria-label="App sections">` of real
 * anchors (crawlable, middle-clickable), grouped and gated exactly as the rail is, because both
 * take the one `useAppsNavSections` list. The `<nav>` mounts only while the popover is open, as the
 * drawer's did, so a closed page still holds exactly one such landmark (the rail's).
 */
export function AppsSectionsMenu({
  sections,
  currentPath,
  label,
  variant,
  footer,
}: {
  sections: AppsSection[];
  currentPath: string;
  /** What the trigger shows: the page title, or the current section's name. */
  label: ReactNode;
  variant: 'title' | 'compact';
  /** Rendered under the list: the layout's `railFooter`, which the hidden rail cannot show. */
  footer?: ReactNode;
}) {
  const [opened, setOpened] = useState(false);

  /**
   * The compact trigger is hidden by CSS once the rail takes over, so an OPEN compact popover
   * would outlive its own trigger when the window widens (a rotated tablet, a dragged window) and
   * sit over a usable rail. Close it at the crossing. Effect-only and only while open: `matchMedia`
   * has no server answer, so it never decides what renders. The title variant shows at every
   * width and stays open.
   */
  useEffect(() => {
    if (!opened || variant !== 'compact' || typeof window === 'undefined' || !window.matchMedia)
      return;
    const mql = window.matchMedia(`(min-width: ${APPS_RAIL_MIN_VIEWPORT}px)`);
    if (mql.matches) {
      setOpened(false);
      return;
    }
    const onChange = (event: MediaQueryListEvent) => {
      if (event.matches) setOpened(false);
    };
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, [opened, variant]);

  const trigger = (
    <UnstyledButton
      onClick={() => setOpened((o) => !o)}
      className="inline-flex min-h-11 max-w-full items-center gap-1 rounded-md"
      // `UnstyledButton` sets its own font size; inside the heading it must take the heading's.
      style={variant === 'title' ? { font: 'inherit' } : undefined}
      data-apps-chrome="sections-trigger"
    >
      <span className="min-w-0 truncate">{label}</span>
      <VisuallyHidden> – {APPS_SECTIONS_LABEL}</VisuallyHidden>
      <IconChevronDown
        size={variant === 'title' ? 20 : 16}
        className="shrink-0 text-gray-6 dark:text-dark-2"
        aria-hidden
      />
    </UnstyledButton>
  );

  const menu = (
    <Popover
      opened={opened}
      onChange={setOpened}
      position="bottom-start"
      width={260}
      shadow="md"
      returnFocus
      // Portalled: the site theme defaults `withinPortal` to false, which would also put the
      // dropdown (and its `<nav>`) inside the page heading below.
      withinPortal
    >
      {/* The target is the BUTTON, so `aria-expanded`/`aria-controls` land on it, not the heading. */}
      <Popover.Target>{trigger}</Popover.Target>
      <Popover.Dropdown p={4}>
        <AppsRailNavView
          sections={sections}
          currentPath={currentPath}
          onNavigate={() => setOpened(false)}
        />
        {footer}
      </Popover.Dropdown>
    </Popover>
  );

  return variant === 'title' ? (
    <Title order={2} className="min-w-0">
      {menu}
    </Title>
  ) : (
    menu
  );
}
