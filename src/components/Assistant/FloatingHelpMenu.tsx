import { Button } from '@mantine/core';
import { IconBug, IconHelp } from '@tabler/icons-react';
import { useState } from 'react';
import { IsClient } from '~/components/IsClient/IsClient';
import { Menu } from '~/components/MantineOverlays';
import { useReportBugItem } from '~/components/Support/useSupportMenuItems';
import { useCurrentUser } from '~/hooks/useCurrentUser';

/**
 * The floating button in the footer's corner cluster. It opens a menu with "Report a problem":
 * `useReportBugItem`, the same entry as the Support menus, which is the in-product report when the
 * bug-report area is collecting for this user and the ticket portal otherwise.
 */
export function FloatingHelpMenu() {
  const currentUser = useCurrentUser();
  const [menuOpened, setMenuOpened] = useState(false);
  const reportBug = useReportBugItem({ opened: menuOpened });

  if (!currentUser) return null;

  return (
    <IsClient>
      <Menu opened={menuOpened} onChange={setMenuOpened} position="top-end" shadow="md">
        <Menu.Target>
          <Button px="xs" color="blue" aria-label="Help and feedback">
            <IconHelp size={20} stroke={2.5} />
          </Button>
        </Menu.Target>
        <Menu.Dropdown>
          {reportBug.href ? (
            <Menu.Item
              component="a"
              href={reportBug.href}
              target="_blank"
              rel="nofollow noreferrer"
              leftSection={<IconBug size={16} />}
            >
              Report a problem
            </Menu.Item>
          ) : (
            <Menu.Item leftSection={<IconBug size={16} />} onClick={reportBug.onClick}>
              Report a problem
            </Menu.Item>
          )}
        </Menu.Dropdown>
      </Menu>
    </IsClient>
  );
}
