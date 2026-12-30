import { Button, Portal } from '@mantine/core';
import { IconBug, IconCat, IconHelp, IconMessageChatbot, IconX } from '@tabler/icons-react';
import { useState } from 'react';
import { AssistantChat } from '~/components/Assistant/AssistantChat';
import { SiteAssistantTools } from '~/components/Assistant/SiteAssistantTools';
import { useAssistantAvailable } from '~/components/Assistant/useAssistantAvailable';
import { IsClient } from '~/components/IsClient/IsClient';
import { Menu } from '~/components/MantineOverlays';
import { useAssistantItem, useReportBugItem } from '~/components/Support/useSupportMenuItems';
import { useAssistantDockStore, useAssistantPanelStore } from '~/store/assistant-panel.store';

// Both modes render through one portal, at one place in the tree, so switching between them moves
// the chat without remounting it (a reply in progress keeps going). A portal because the footer
// this menu sits in slides with a transform, which would pin `position: fixed` to the footer.
const POPUP =
  'fixed right-[calc(0.5rem+var(--safe-area-inset-right))] bottom-[calc(var(--app-footer-offset,0px)+3.5rem)] z-[200] h-[min(600px,calc(100dvh-var(--header-height)-6rem))] w-[min(400px,calc(100vw-1rem))]';
const DOCKED = 'fixed bottom-0 right-0 top-[var(--header-height)] z-[200] w-full sm:w-[440px]';

/**
 * The floating button in the footer's corner cluster, for everyone. It opens a menu with CivBot
 * (signed in, when the assistant is available) and "Report a problem"; while the CivBot chat is open it becomes the
 * chat's close button.
 *
 * "Report a problem" is `useReportBugItem`, the same entry as the Support menus: the in-product
 * report when the bug-report area is collecting for this user, the ticket portal otherwise (and
 * always for a signed-out visitor).
 */
export function FloatingHelpMenu() {
  const chatOpen = useAssistantPanelStore((state) => state.opened);
  const docked = useAssistantDockStore((state) => state.docked);
  const assistant = useAssistantAvailable();
  const [menuOpened, setMenuOpened] = useState(false);
  const reportBug = useReportBugItem({ opened: menuOpened });
  const assistantItem = useAssistantItem();

  const civchan = assistant?.personality === 'civchan';
  const TriggerIcon = !assistant ? IconHelp : civchan ? IconCat : IconMessageChatbot;
  const AssistantIcon = civchan ? IconCat : IconMessageChatbot;

  return (
    <IsClient>
      {assistant && <SiteAssistantTools />}
      {chatOpen && assistant && (
        // Inside #__next, where --app-footer-offset (the footer's current rise) is defined; the body
        // where there is none.
        <Portal target={document.getElementById('__next') ?? undefined}>
          <div className={docked ? DOCKED : POPUP}>
            <AssistantChat width="100%" height="100%" radius={docked ? 0 : 16} />
          </div>
        </Portal>
      )}
      {chatOpen && assistant && !docked ? (
        <Button
          px="xs"
          color="gray"
          aria-label={`Close ${civchan ? 'Civchan' : 'CivBot'}`}
          onClick={() => useAssistantPanelStore.setState({ opened: false })}
        >
          <IconX size={20} stroke={2.5} />
        </Button>
      ) : (
        <Menu opened={menuOpened} onChange={setMenuOpened} position="top-end" shadow="md">
          <Menu.Target>
            <Button px="xs" color={civchan ? 'pink' : 'blue'} aria-label="Help and feedback">
              <TriggerIcon size={20} stroke={2.5} />
            </Button>
          </Menu.Target>
          <Menu.Dropdown>
            {assistantItem && (
              <Menu.Item leftSection={<AssistantIcon size={16} />} onClick={assistantItem.onClick}>
                Ask {civchan ? 'Civchan' : 'CivBot'}
              </Menu.Item>
            )}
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
      )}
    </IsClient>
  );
}
