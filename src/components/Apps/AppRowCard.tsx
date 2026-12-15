import { Avatar, Badge, Card, Group, Stack, Text } from '@mantine/core';
import { IconApps } from '@tabler/icons-react';
import Link from 'next/link';
import type { ReactNode } from 'react';
import type { AppLiveStatus } from '~/shared/utils/app-display';

/**
 * The compact ROW card for an app on the author dashboards: icon, display name, a
 * live/draft badge, and whatever figures the caller puts on the right.
 *
 * Built for lists, not grids — the revenue tab stacks one per app — so it stays one row tall
 * on a wide screen and lets the figures wrap BELOW the name on a phone instead of forcing
 * horizontal scroll. The analytics app picker draws the same identity (`AppIdentity` below)
 * inside its dropdown options rather than a grid of these cards.
 *
 * Three modes, decided by the props rather than a `variant`:
 *   - `href`     → the whole card is a link (revenue: open that app's revenue page);
 *   - `onSelect` → the whole card is a toggle button with `aria-pressed`;
 *   - neither    → a static card.
 */

const STATUS_BADGE: Record<AppLiveStatus, { label: string; color: string }> = {
  live: { label: 'Live', color: 'green' },
  draft: { label: 'Draft', color: 'gray' },
  unlisted: { label: 'Unlisted', color: 'orange' },
};

export type AppRowCardProps = {
  name: string;
  iconUrl?: string | null;
  /** Omit for a row that is not one app (the picker's "All apps"). */
  status?: AppLiveStatus;
  /** The figures, right-aligned on wide screens and wrapped below the name on narrow ones. */
  children?: ReactNode;
  href?: string;
  onSelect?: () => void;
  selected?: boolean;
  testId?: string;
};

/**
 * The app's identity as every dashboard surface draws it: icon (or the generic app glyph), the
 * display name on one clamped line, and the live/draft badge under it. Shared by the row card
 * and the analytics app picker's trigger and options, so the three cannot drift apart.
 *
 * `testId` suffixes: `-icon`, `-name`, `-status`.
 */
export function AppIdentity({
  name,
  iconUrl,
  status,
  testId,
  iconSize = 36,
}: {
  name: string;
  iconUrl?: string | null;
  status?: AppLiveStatus;
  testId?: string;
  iconSize?: number;
}) {
  const badge = status ? STATUS_BADGE[status] : null;
  return (
    <Group gap="sm" wrap="nowrap" miw={0} style={{ flex: '1 1 12rem' }}>
      <Avatar
        src={iconUrl ?? undefined}
        alt=""
        radius="md"
        size={iconSize}
        data-testid={testId ? `${testId}-icon` : undefined}
      >
        <IconApps size={Math.round(iconSize / 2)} />
      </Avatar>
      <Stack gap={2} miw={0}>
        <Text
          fw={600}
          size="sm"
          lineClamp={1}
          title={name}
          data-testid={testId ? `${testId}-name` : undefined}
        >
          {name}
        </Text>
        {badge && (
          <Badge
            size="xs"
            variant="light"
            color={badge.color}
            w="fit-content"
            data-testid={testId ? `${testId}-status` : undefined}
          >
            {badge.label}
          </Badge>
        )}
      </Stack>
    </Group>
  );
}

export function AppRowCard({
  name,
  iconUrl,
  status,
  children,
  href,
  onSelect,
  selected = false,
  testId,
}: AppRowCardProps) {
  const body = (
    <Group justify="space-between" align="center" gap="sm" wrap="wrap">
      <AppIdentity name={name} iconUrl={iconUrl} status={status} testId={testId} />
      {children && (
        <Group gap="md" wrap="nowrap" justify="flex-end" style={{ flex: '0 1 auto' }}>
          {children}
        </Group>
      )}
    </Group>
  );

  const cardProps = {
    withBorder: true,
    radius: 'md' as const,
    padding: 'sm' as const,
    'data-testid': testId,
  };

  if (href) {
    return (
      <Card
        {...cardProps}
        component={Link}
        href={href}
        className="hover:bg-gray-0 dark:hover:bg-dark-5"
      >
        {body}
      </Card>
    );
  }
  if (onSelect) {
    return (
      <Card
        {...cardProps}
        component="button"
        type="button"
        onClick={onSelect}
        aria-pressed={selected}
        w="100%"
        style={{
          textAlign: 'left',
          cursor: 'pointer',
          ...(selected
            ? {
                borderColor: 'var(--mantine-primary-color-filled)',
                boxShadow: '0 0 0 1px var(--mantine-primary-color-filled)',
              }
            : {}),
        }}
      >
        {body}
      </Card>
    );
  }
  return <Card {...cardProps}>{body}</Card>;
}
