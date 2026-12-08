import { Badge, Tabs } from '@mantine/core';
import { useLocalStorage } from '@mantine/hooks';
import type { ReactNode } from 'react';
import { CollapsibleCard } from '~/components/Image/DetailV2/CollapsibleCard';

export type CardTab = {
  value: string;
  label: string;
  count?: number;
  hidden?: boolean;
  content: ReactNode;
};

/**
 * A `CollapsibleCard` whose body is tabs. Hidden tabs are not rendered, and the whole card renders
 * nothing when every tab is hidden. The chosen tab is remembered per section (shared across images,
 * like the fold); a remembered tab that is hidden on this image falls back to `defaultTab`, then to
 * the first shown tab. Only the active tab's content mounts.
 */
export function TabbedCollapsibleCard({
  title,
  icon,
  actions,
  storageKey,
  defaultOpen,
  tabs,
  defaultTab,
  onToggle,
  onTabChange,
}: {
  title: string;
  icon?: ReactNode;
  actions?: ReactNode;
  storageKey: string;
  defaultOpen?: boolean;
  tabs: CardTab[];
  defaultTab?: string;
  onToggle?: (open: boolean) => void;
  onTabChange?: (tab: string) => void;
}) {
  const [storedTab, setStoredTab] = useLocalStorage<string | null>({
    key: `image-detail-tab:${storageKey}`,
    defaultValue: null,
  });

  const shown = tabs.filter((tab) => !tab.hidden);
  if (!shown.length) return null;

  const isShown = (value: string | null | undefined) =>
    !!value && shown.some((tab) => tab.value === value);
  const active = isShown(storedTab)
    ? (storedTab as string)
    : isShown(defaultTab)
    ? (defaultTab as string)
    : shown[0].value;

  return (
    <CollapsibleCard
      title={title}
      icon={icon}
      actions={actions}
      storageKey={storageKey}
      defaultOpen={defaultOpen}
      onToggle={onToggle}
    >
      <Tabs
        value={active}
        keepMounted={false}
        onChange={(value) => {
          if (!value) return;
          setStoredTab(value);
          onTabChange?.(value);
        }}
        classNames={{ list: 'flex-nowrap overflow-x-auto overflow-y-hidden' }}
      >
        <Tabs.List>
          {shown.map((tab) => (
            <Tabs.Tab
              key={tab.value}
              value={tab.value}
              className="shrink-0"
              rightSection={
                tab.count ? (
                  <Badge size="xs" variant="light" radius="xl">
                    {tab.count}
                  </Badge>
                ) : undefined
              }
            >
              {tab.label}
            </Tabs.Tab>
          ))}
        </Tabs.List>
        {shown.map((tab) => (
          <Tabs.Panel key={tab.value} value={tab.value} pt="sm" className="flex flex-col gap-3">
            {tab.content}
          </Tabs.Panel>
        ))}
      </Tabs>
    </CollapsibleCard>
  );
}
