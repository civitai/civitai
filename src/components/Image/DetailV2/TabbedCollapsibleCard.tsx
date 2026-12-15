import { Badge, Tabs } from '@mantine/core';
import { useLocalStorage } from '@mantine/hooks';
import { useState, type ReactNode } from 'react';
import { CollapsibleCard } from '~/components/Image/DetailV2/CollapsibleCard';

export type CardTab = {
  value: string;
  label: string;
  count?: number;
  hidden?: boolean;
  /** Stays mounted while another tab is shown (a comment box keeps its draft). */
  keepMounted?: boolean;
  /** `false`: never remembered and never a fallback, so it opens only on a click. */
  remember?: boolean;
  /** Shown at the end of the tab row while this tab is open (e.g. a manage button). */
  actions?: ReactNode;
  content: ReactNode;
};

/**
 * A `CollapsibleCard` whose body is tabs. Hidden tabs are not rendered, and the whole card renders
 * nothing when every tab is hidden. The chosen tab is remembered per section (shared across images,
 * like the fold); a remembered tab that is hidden on this image falls back to `defaultTab`, then to
 * the first shown tab that may open unasked. With none, no panel is open until a click. Only the
 * active tab's content mounts, unless a tab sets `keepMounted`.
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
  expandFor,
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
  /** `CollapsibleCard`'s `expandFor`: opens a folded card for each new value. */
  expandFor?: number;
}) {
  const [storedTab, setStoredTab] = useLocalStorage<string | null>({
    key: `image-detail-tab:${storageKey}`,
    defaultValue: null,
  });
  // This page's pick, which a tab that is not remembered still needs. A link into the card
  // (`expandFor`) drops it, so the link gets the usual fallback (remembered tab, then default).
  const [picked, setPicked] = useState<{ tab: string; for?: number } | null>(null);

  const shown = tabs.filter((tab) => !tab.hidden);
  if (!shown.length) return null;

  const isShown = (value: string | null | undefined) =>
    !!value && shown.some((tab) => tab.value === value);
  const pickedTab = picked && picked.for === expandFor ? picked.tab : null;
  const active = isShown(pickedTab)
    ? (pickedTab as string)
    : isShown(storedTab)
    ? (storedTab as string)
    : isShown(defaultTab)
    ? (defaultTab as string)
    : // A tab that is never remembered opens only on a click, never as the fallback.
      shown.find((tab) => tab.remember !== false)?.value ?? null;

  return (
    <CollapsibleCard
      title={title}
      icon={icon}
      actions={actions}
      storageKey={storageKey}
      defaultOpen={defaultOpen}
      onToggle={onToggle}
      expandFor={expandFor}
    >
      <Tabs
        value={active}
        keepMounted={false}
        onChange={(value) => {
          if (!value) return;
          setPicked({ tab: value, for: expandFor });
          if (shown.find((tab) => tab.value === value)?.remember !== false) setStoredTab(value);
          onTabChange?.(value);
        }}
        classNames={{ list: 'flex-nowrap overflow-x-auto overflow-y-hidden' }}
      >
        <div className="flex items-center gap-2">
          <Tabs.List className="min-w-0 flex-1">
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
          {shown.find((tab) => tab.value === active)?.actions}
        </div>
        {shown.map((tab) => (
          <Tabs.Panel
            key={tab.value}
            value={tab.value}
            keepMounted={tab.keepMounted}
            pt="sm"
            className="flex flex-col gap-3"
          >
            {tab.content}
          </Tabs.Panel>
        ))}
      </Tabs>
    </CollapsibleCard>
  );
}
