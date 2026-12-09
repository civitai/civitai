import { Menu } from '~/components/MantineOverlays';
import { IconLayoutNavbar, IconLayoutGrid, IconSettings } from '@tabler/icons-react';
import { openDialog } from '~/components/Dialog/openDialog';
import { LegacyActionIcon } from '~/components/LegacyActionIcon/LegacyActionIcon';
import { useCurrentUser } from '~/hooks/useCurrentUser';

/**
 * Both modals are lazy. This button mounts on nearly every route now — the homepage gear it
 * replaces mounted on one — so a static import would put `@dnd-kit` in the app-shell chunk for
 * every visitor, anonymous included.
 */
const openSubNavSettings = () =>
  openDialog(() => import('~/components/HomeContentToggle/SubNavSettingsModal'));

/** The "customize this page" entry for routes whose own layout the viewer can change. */
const pageOptions = {
  home: {
    label: 'Customize homepage',
    open: () => openDialog(() => import('~/components/HomeBlocks/ManageHomeBlocksModal')),
  },
  models: {
    label: 'Customize this page',
    open: () => openDialog(() => import('~/components/Model/Landing/ModelsLandingSettingsModal')),
  },
  music: {
    label: 'Customize this page',
    open: () => openDialog(() => import('~/components/Music/MusicLandingSettingsModal')),
  },
};
export type SubNavPageOption = keyof typeof pageOptions;

/** With `pageOption` the gear opens a menu, so one icon never has to mean two different things. */
export function SubNavSettingsButton({
  pageOption,
  className,
}: {
  pageOption?: SubNavPageOption;
  className?: string;
}) {
  const currentUser = useCurrentUser();
  // Before anything else: there is nowhere to persist a layout for a signed-out visitor, and
  // keeping this branch first is what keeps the modal chunk off their page.
  if (!currentUser) return null;

  if (!pageOption)
    return (
      <LegacyActionIcon
        size={32}
        radius="xl"
        variant="subtle"
        // `bright`, not `LegacyActionIcon`'s grey. Measured 2026-09-15 in DARK: the grey put this
        // at rgb(222,226,230) beside the nav's other icons at rgb(254,254,254), which at a matched
        // 16px box reads as a smaller icon rather than a dimmer one. `bright` is the theme's
        // black/white pair, the same one the pills use, so it tracks them in both schemes.
        c="var(--mantine-color-bright)"
        className={className}
        aria-label="Customize navigation"
        onClick={() => openSubNavSettings()}
      >
        <IconSettings size={16} />
      </LegacyActionIcon>
    );

  return (
    <Menu position="bottom-end" withinPortal>
      <Menu.Target>
        <LegacyActionIcon
          size={32}
          radius="xl"
          variant="subtle"
          c="var(--mantine-color-bright)"
          className={className}
          aria-label="Customize page and navigation"
        >
          <IconSettings size={16} />
        </LegacyActionIcon>
      </Menu.Target>
      <Menu.Dropdown>
        <Menu.Item
          leftSection={<IconLayoutGrid size={16} />}
          onClick={pageOptions[pageOption].open}
        >
          {pageOptions[pageOption].label}
        </Menu.Item>
        <Menu.Item
          leftSection={<IconLayoutNavbar size={16} />}
          onClick={() => openSubNavSettings()}
        >
          Customize navigation
        </Menu.Item>
      </Menu.Dropdown>
    </Menu>
  );
}
