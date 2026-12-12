import { Button, Text } from '@mantine/core';
import { IconFilterOff } from '@tabler/icons-react';
import type { ReactNode } from 'react';

/** A strip above a feed naming a filter in effect that its toolbar may not show, with the way out. */
export function FeedFilterNotice({
  children,
  onShowAll,
  action,
}: {
  children: ReactNode;
  onShowAll: () => void;
  /** Shown before Show all. */
  action?: ReactNode;
}) {
  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md bg-gray-1 px-3 py-2 dark:bg-dark-6"
    >
      <IconFilterOff size={16} className="shrink-0" aria-hidden />
      <Text size="sm" className="min-w-0 flex-1">
        {children}
      </Text>
      {action}
      <Button size="compact-sm" variant="light" onClick={onShowAll}>
        Show all
      </Button>
    </div>
  );
}
