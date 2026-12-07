import { Group, Loader, Tabs } from '@mantine/core';
import type { ReactNode } from 'react';
import { useMyRevenueHasEarnings } from '~/components/AppBlocks/RevenuePanel';

/** The tab ids. Stable: `?tab=` links name them. */
export const APPS_DASHBOARD_TABS = ['revenue', 'analytics'] as const;
export type AppsDashboardTab = (typeof APPS_DASHBOARD_TABS)[number];

/** A `?tab=` query value, if it names a tab; anything else is ignored. */
export function parseAppsDashboardTab(value: unknown): AppsDashboardTab | undefined {
  return APPS_DASHBOARD_TABS.find((t) => t === value);
}

/**
 * The opening tab: an explicit `?tab=` wins; otherwise Analytics when the creator has
 * earned nothing, and Revenue in every other case, including when earnings could not be
 * read (`hasEarnings === undefined`).
 */
export function resolveAppsDashboardTab(
  requested: AppsDashboardTab | undefined,
  hasEarnings: boolean | undefined
): AppsDashboardTab {
  if (requested) return requested;
  return hasEarnings === false ? 'analytics' : 'revenue';
}

/**
 * The Revenue / Analytics tabs of `/apps/revenue` (the Apps Dashboard).
 *
 * Without a `?tab=`, the opening tab depends on the creator's earnings, so the tabs are not
 * rendered until that read answers: rendering Revenue first and switching to Analytics
 * would flash the wrong tab. The read is the same cached query the Revenue tab uses.
 *
 * The panels are passed in rather than imported so the page itself keeps rendering
 * `<RevenuePanel />`, which `revenue-panel-wiring.test.ts` pins.
 */
export function AppsDashboardTabs({
  requestedTab,
  revenue,
  analytics,
}: {
  requestedTab?: AppsDashboardTab;
  revenue: ReactNode;
  analytics: ReactNode;
}) {
  const { settled, hasEarnings } = useMyRevenueHasEarnings({ enabled: !requestedTab });

  if (!requestedTab && !settled) {
    return (
      <Group justify="center" py="xl" data-testid="apps-dashboard-tabs-loading">
        <Loader />
      </Group>
    );
  }

  return (
    <Tabs defaultValue={resolveAppsDashboardTab(requestedTab, hasEarnings)} keepMounted={false}>
      <Tabs.List mb="md">
        <Tabs.Tab value="revenue">Revenue</Tabs.Tab>
        <Tabs.Tab value="analytics">Analytics</Tabs.Tab>
      </Tabs.List>
      <Tabs.Panel value="revenue">{revenue}</Tabs.Panel>
      <Tabs.Panel value="analytics">{analytics}</Tabs.Panel>
    </Tabs>
  );
}
// CONTROL C3: touched to exercise the colocated-browser guard's cap.
