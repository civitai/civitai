import {
  Accordion,
  Alert,
  Anchor,
  Badge,
  Button,
  Card,
  Group,
  Loader,
  SegmentedControl,
  SimpleGrid,
  Stack,
  Switch,
  Table,
  Text,
  VisuallyHidden,
} from '@mantine/core';
import { Tooltip } from '~/components/MantineOverlays';
import { keepPreviousData } from '@tanstack/react-query';
import type { ChartOptions } from 'chart.js';
import {
  CategoryScale,
  Chart as ChartJS,
  Filler,
  LinearScale,
  LineElement,
  PointElement,
  Tooltip as ChartTooltip,
} from 'chart.js';
import { IconInfoCircle } from '@tabler/icons-react';
import { useMemo, useRef, useState, type ReactNode } from 'react';
import { Line } from 'react-chartjs-2';
import { useComputedColorScheme, useMantineTheme } from '@mantine/core';
import dayjs from '~/shared/utils/dayjs';
import { AppsTableColgroup, APPS_CUSTOM_EVENTS_COLUMNS } from '~/components/Apps/appsWideLayout';
import {
  endpointBucketLabel,
  scopeBucketLabel,
} from '~/components/AppBlocks/analytics-bucket-labels';
import { BuzzAmount } from '~/components/AppBlocks/BuzzAmount';
import { AppRowCard } from '~/components/Apps/AppRowCard';
import type { AppLiveStatus } from '~/shared/utils/app-display';
import { trpc } from '~/utils/trpc';
import type { CustomEventPropertyBreakdown } from '~/server/services/blocks/app-custom-events.service';

ChartJS.register(CategoryScale, LinearScale, PointElement, LineElement, ChartTooltip, Filler);

type TimePoint = { bucket: string; value: number };

type AnalyticsData = {
  range: { from: string | Date; to: string | Date; granularity: 'day' | 'week' };
  notOwned: boolean;
  unavailable?: 'notEntitled' | 'notOwned';
  /**
   * Installs (`block_user_subscriptions`). `notApplicable` is a PER-SECTION
   * flag: a page app is STATELESS by decision, so an install row cannot exist
   * for it and the zeros are a category error, not "nobody installed me".
   *
   * DISTINCT from `views.unavailable` — that one means "we could not ask", this
   * one means "we asked and the question is meaningless here". Both render an
   * em dash rather than a number, but for different reasons, so they get
   * different copy.
   *
   * 🔴 A measured zero (a model-slot app with no installs YET) arrives with the
   * flag ABSENT and MUST still render `0` — hiding it behind "n/a" would be a
   * new fabricated-zero bug pointing the other way. The server is what makes
   * that distinction (it never sets the flag when a counter is non-zero, and
   * never sets it for an installable app); this renderer must not second-guess
   * it by inferring anything from the number itself.
   *
   * `installs` itself is REQUIRED (unlike `views`), so it is read directly — do
   * not "restore" optional chaining on it. Only `notApplicable` is optional,
   * for the same reason `views` is: tRPC output is not zod-validated on the
   * client, so a rolling deploy can hand this bundle an older pod's payload
   * with no `notApplicable` key. Absent → falsy → the measured branch, which is
   * exactly today's behaviour and therefore safe.
   */
  installs: { total: number; active: number; series: TimePoint[]; notApplicable?: boolean };
  runs: { count: number; buzzSpent: number; series: TimePoint[] };
  buzzPurchased: { count: number; buzzAmount: number; grossCents: number };
  engagement: {
    apiCalls: number;
    activeUsers: number;
    errorRate: number;
    topScopes: Array<{ scope: string; count: number }>;
    topEndpoints: Array<{ endpoint: string; count: number }>;
  };
  /**
   * Impressions (`blockRenders`). `unavailable` is a PER-SECTION flag, unlike
   * the payload-level one above: this is the only section read from ClickHouse,
   * which can be slow or down while every Postgres-derived number here is
   * measured. When it is set the counters are placeholders — render an em dash,
   * not a 0.
   *
   * OPTIONAL on purpose. tRPC output is not zod-validated on the client, so a
   * rolling deploy can hand a new bundle a payload from an old pod that has no
   * `views` key. That is a third state — absent — and it must render like
   * `unavailable`, never like a measured zero.
   */
  views?: {
    count: number;
    uniqueViewers: number;
    anonCount: number;
    unavailable?: boolean;
    /**
     * Loads per bucket — present only because the panel asks for it (`withLoadsSeries`), and
     * absent again when that read failed or an older API process ignored the input. Absent
     * renders as "not measured", never as an empty (zero) chart.
     */
    series?: TimePoint[];
  };
};

const MANIFEST_DOCS_URL = 'https://developer.civitai.com/apps/reference/manifest';

type MyApp = {
  id: string;
  appName: string | null;
  blockId: string;
  /** From `getMyApps`; optional so an older API process's rows still render. */
  displayName?: string;
  iconUrl?: string | null;
  liveStatus?: AppLiveStatus;
};

function MetricCard({
  label,
  value,
  sub,
  tooltip,
  testId,
}: {
  label: string;
  value: string;
  sub?: ReactNode;
  tooltip?: string;
  testId?: string;
}) {
  return (
    <Card padding="md" radius="md" withBorder data-testid={testId}>
      <Group gap="xs" wrap="nowrap">
        <Text size="xs" c="dimmed" fw={600} tt="uppercase">
          {label}
        </Text>
        {tooltip && (
          <Tooltip label={tooltip} position="top" multiline maw={280}>
            <IconInfoCircle size={14} style={{ opacity: 0.7 }} />
          </Tooltip>
        )}
      </Group>
      <Text fz={26} fw={700} lh={1.2} mt={4}>
        {value}
      </Text>
      {sub && (
        <Text size="xs" c="dimmed" component="div">
          {sub}
        </Text>
      )}
    </Card>
  );
}

function MiniLineChart({
  points,
  granularity,
  className = 'h-16 w-full',
}: {
  points: TimePoint[];
  granularity: 'day' | 'week';
  className?: string;
}) {
  const theme = useMantineTheme();
  const colorScheme = useComputedColorScheme('dark');
  const lineColor = theme.colors.blue[colorScheme === 'dark' ? 5 : 6];

  const data = useMemo(
    () => ({
      labels: points.map((p) => p.bucket),
      datasets: [
        {
          data: points.map((p) => p.value),
          borderColor: lineColor,
          backgroundColor: `${lineColor}1f`,
          borderWidth: 2,
          fill: true,
          tension: 0.3,
          pointRadius: 0,
          pointHoverRadius: 4,
          pointHoverBackgroundColor: lineColor,
        },
      ],
    }),
    [points, lineColor]
  );

  const options = useMemo<ChartOptions<'line'>>(
    () => ({
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      scales: {
        x: { display: false },
        y: { display: false, beginAtZero: true },
      },
      plugins: {
        legend: { display: false },
        title: { display: false },
        tooltip: {
          displayColors: false,
          callbacks: {
            title: (items) =>
              dayjs.utc(items[0]?.label).format(granularity === 'week' ? 'MMM D' : 'MMM D'),
            label: (item) => `${item.parsed.y}`,
          },
        },
      },
    }),
    [granularity]
  );

  if (!points.length) {
    return (
      <Text c="dimmed" size="xs" py="sm">
        No data in this range.
      </Text>
    );
  }

  return (
    <div className={className}>
      <Line data={data} options={options} />
    </div>
  );
}

function formatStat(n: number | null): string {
  return n === null ? '—' : n.toLocaleString(undefined, { maximumFractionDigits: 2 });
}

function propertyTotal(property: CustomEventPropertyBreakdown): number {
  if (property.type === 'enum') return property.values.reduce((sum, v) => sum + v.count, 0);
  if (property.type === 'number') return property.count;
  return property.trueCount + property.falseCount;
}

function PropertyBreakdown({ property }: { property: CustomEventPropertyBreakdown }) {
  const total = propertyTotal(property);
  return (
    <Stack gap={4}>
      <Group gap="xs">
        <Text size="sm" fw={600}>
          {property.name}
        </Text>
        <Badge variant="light" color="gray" size="xs">
          {property.type}
        </Badge>
      </Group>
      {total === 0 ? (
        <Text size="sm" c="dimmed">
          Not set on any event in this range.
        </Text>
      ) : property.type === 'enum' ? (
        <Table>
          <Table.Tbody>
            {property.values.map((v) => (
              <Table.Tr key={v.value}>
                <Table.Td>
                  <Text size="sm" lineClamp={1} title={v.value}>
                    {v.value}
                  </Text>
                </Table.Td>
                <Table.Td ta="right">{v.count.toLocaleString()}</Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      ) : property.type === 'number' ? (
        <Text size="sm">
          {`Set on ${property.count.toLocaleString()} event${
            property.count === 1 ? '' : 's'
          } · sum ${formatStat(property.sum)} · avg ${formatStat(
            property.avg
          )} · median ${formatStat(property.p50)} · p95 ${formatStat(property.p95)}`}
        </Text>
      ) : (
        <Text size="sm">
          {`true ${property.trueCount.toLocaleString()} · false ${property.falseCount.toLocaleString()}`}
        </Text>
      )}
    </Stack>
  );
}

/**
 * Reads `blocks.getMyAppCustomEvents`, its own procedure, so the toggle and event selection
 * re-run only these ClickHouse reads. 🔴 An unavailable section, or a failed request (including
 * an old pod without the procedure), must never render a count: "0 events" there is a
 * fabricated zero.
 */
function CustomEventsCard({ appBlockId }: { appBlockId: string | null }) {
  const [includeOwner, setIncludeOwner] = useState(false);
  const [selectedEvent, setSelectedEvent] = useState<string | null>(null);
  const {
    data: customEvents,
    isLoading,
    isPlaceholderData,
    error,
  } = trpc.blocks.getMyAppCustomEvents.useQuery(
    {
      appBlockId: appBlockId ?? '',
      includeOwner,
      ...(selectedEvent ? { event: selectedEvent } : {}),
    },
    { enabled: appBlockId != null, placeholderData: keepPreviousData }
  );
  const appSelected = appBlockId != null;
  const refreshing = !!isPlaceholderData;
  const granularity = customEvents?.range.granularity ?? 'day';
  const detailRef = useRef<HTMLDivElement>(null);
  const measured = !error && customEvents && !customEvents.unavailable ? customEvents : undefined;
  // During a refetch the previous payload is shown, and its selection may be another event's.
  const selected =
    measured?.selected && measured.selected.eventName === selectedEvent
      ? measured.selected
      : undefined;
  const nothingRecorded = measured ? measured.topEvents.every((e) => e.count === 0) : false;

  const selectEvent = (eventName: string | null) => {
    setSelectedEvent(eventName);
    // In one column (the modal) the detail sits below the whole table, often off-screen.
    const detail = detailRef.current;
    if (eventName && detail && detail.getBoundingClientRect().top > window.innerHeight - 80) {
      detail.scrollIntoView?.({ block: 'start' });
    }
  };

  return (
    <Stack gap={0} data-testid="analytics-custom-events">
      <Group justify="space-between" align="flex-start" gap="xs">
        <Group gap="xs">
          <Text size="sm" c="dimmed">
            Tracked with useBlockAnalytics()
          </Text>
          <Tooltip
            label="Events your app sends with useBlockAnalytics().track(), for the event names and properties its approved manifest declares."
            position="top"
            multiline
            maw={280}
          >
            <IconInfoCircle size={14} />
          </Tooltip>
          {refreshing && <Loader size="xs" role="status" aria-label="Refreshing custom events" />}
        </Group>
        {appSelected && (
          <Switch
            size="sm"
            label="Include team activity"
            description="Events sent while the app owner or an accepted collaborator was signed in."
            checked={includeOwner}
            onChange={(e) => setIncludeOwner(e.currentTarget.checked)}
            maw={340}
          />
        )}
      </Group>

      {!appSelected ? (
        <Text c="dimmed" size="sm" mt="sm">
          Choose an app to see its custom events.
        </Text>
      ) : isLoading ? (
        <Group justify="center" py="sm">
          <Loader size="sm" role="status" aria-label="Loading custom events" />
        </Group>
      ) : !measured ? (
        <Stack gap="xs" mt="sm" align="flex-start">
          <Text c="dimmed" size="sm">
            Couldn&apos;t load custom events right now. This is not a report of zero events; the
            other metrics on this page are unaffected.
          </Text>
          {selectedEvent && (
            <Button variant="subtle" size="compact-sm" onClick={() => setSelectedEvent(null)}>
              Clear the selected event
            </Button>
          )}
        </Stack>
      ) : (
        <Stack
          gap="sm"
          mt="sm"
          aria-busy={refreshing}
          style={refreshing ? { opacity: 0.6 } : undefined}
        >
          {measured.undeclaredDrops > 0 && (
            <Alert variant="light" color="yellow" icon={<IconInfoCircle size={16} />}>
              <Text size="sm">
                {measured.undeclaredDrops.toLocaleString()}{' '}
                {measured.undeclaredDrops === 1
                  ? 'event was sent in this range with a name'
                  : 'events were sent in this range with names'}{' '}
                your approved manifest doesn&apos;t declare, so{' '}
                {measured.undeclaredDrops === 1 ? 'it was' : 'they were'} not recorded by name.
                Declare an event in your manifest and resubmit to see it here.
              </Text>
            </Alert>
          )}

          {measured.declared.length === 0 ? (
            <Text size="sm">
              This app doesn&apos;t declare any custom events.{' '}
              <Anchor href={MANIFEST_DOCS_URL} target="_blank" rel="noopener noreferrer">
                Declare events in your manifest
              </Anchor>{' '}
              to see what people do inside your app.
            </Text>
          ) : (
            <>
              <SimpleGrid type="container" cols={{ base: 1, '62em': 2 }} spacing="md">
                <div>
                  {nothingRecorded && (
                    <Text c="dimmed" size="sm">
                      No declared events were recorded in this range.
                    </Text>
                  )}
                  <Table.ScrollContainer minWidth={420}>
                    <Table>
                      <AppsTableColgroup columns={APPS_CUSTOM_EVENTS_COLUMNS} />
                      <Table.Thead>
                        <Table.Tr>
                          <Table.Th>Event</Table.Th>
                          <Table.Th ta="right">Events</Table.Th>
                          <Table.Th ta="right">Signed-in viewers</Table.Th>
                          <Table.Th ta="right">Signed-out events</Table.Th>
                        </Table.Tr>
                      </Table.Thead>
                      <Table.Tbody>
                        {measured.topEvents.map((e) => {
                          const isSelected = e.eventName === selectedEvent;
                          return (
                            <Table.Tr
                              key={e.eventName}
                              bg={isSelected ? 'var(--mantine-color-blue-light)' : undefined}
                            >
                              <Table.Td>
                                <Anchor
                                  component="button"
                                  type="button"
                                  size="sm"
                                  title={e.eventName}
                                  aria-pressed={isSelected}
                                  onClick={() => selectEvent(isSelected ? null : e.eventName)}
                                >
                                  {e.eventName}
                                </Anchor>
                              </Table.Td>
                              <Table.Td ta="right">{e.count.toLocaleString()}</Table.Td>
                              <Table.Td ta="right">{e.signedInViewers.toLocaleString()}</Table.Td>
                              <Table.Td ta="right">{e.anonymousEvents.toLocaleString()}</Table.Td>
                            </Table.Tr>
                          );
                        })}
                      </Table.Tbody>
                    </Table>
                  </Table.ScrollContainer>
                </div>
                <div ref={detailRef}>
                  <VisuallyHidden aria-live="polite">
                    {selected
                      ? `Showing ${selected.eventName}`
                      : selectedEvent && !refreshing
                      ? `Details unavailable for ${selectedEvent}`
                      : ''}
                  </VisuallyHidden>
                  {selected ? (
                    <Stack gap="sm">
                      <Text size="sm" fw={600}>
                        {selected.eventName} over time
                      </Text>
                      <MiniLineChart points={selected.series} granularity={granularity} />
                      {selected.properties.length === 0 ? (
                        <Text c="dimmed" size="sm">
                          This event declares no properties.
                        </Text>
                      ) : (
                        selected.properties.map((p) => (
                          <PropertyBreakdown key={p.name} property={p} />
                        ))
                      )}
                    </Stack>
                  ) : selectedEvent ? (
                    refreshing ? (
                      <Group justify="center" py="sm">
                        <Loader size="sm" role="status" aria-label={`Loading ${selectedEvent}`} />
                      </Group>
                    ) : (
                      <Text c="dimmed" size="sm">
                        Couldn&apos;t load the details for {selectedEvent}.
                      </Text>
                    )
                  ) : (
                    <Text c="dimmed" size="sm">
                      Select an event to see it over time and its property breakdown.
                    </Text>
                  )}
                </div>
              </SimpleGrid>

              <Group gap={4}>
                <Text c="dimmed" size="xs">
                  Counts are lower bounds.
                </Text>
                <Tooltip
                  label="Apps stop sending events after a per-page limit, and those events are never recorded. Signed-in viewers counts each signed-in person once; signed-out activity is counted as events only."
                  position="top"
                  multiline
                  maw={280}
                >
                  <IconInfoCircle size={12} style={{ opacity: 0.7 }} />
                </Tooltip>
              </Group>
            </>
          )}
        </Stack>
      )}
    </Stack>
  );
}

type ChartMetric = 'installs' | 'runs' | 'loads';

const CHART_METRICS: Array<{ value: ChartMetric; label: string }> = [
  { value: 'installs', label: 'Installs' },
  { value: 'runs', label: 'Runs' },
  { value: 'loads', label: 'Loads' },
];

/**
 * The app picker: one compact card per app, plus "All apps". Replaces a `Select`, so a
 * creator sees each app's icon, name and live/draft state while choosing.
 */
function AppPicker({
  apps,
  value,
  onChange,
}: {
  apps: MyApp[];
  value: string | null;
  onChange: (appBlockId: string | null) => void;
}) {
  return (
    <SimpleGrid cols={{ base: 1, sm: 2, lg: 3 }} spacing="xs" data-testid="analytics-app-picker">
      <AppRowCard
        name="All apps"
        onSelect={() => onChange(null)}
        selected={value == null}
        testId="analytics-pick-all"
      />
      {apps.map((a) => (
        <AppRowCard
          key={a.id}
          name={a.displayName ?? a.appName ?? a.blockId ?? a.id}
          iconUrl={a.iconUrl}
          status={a.liveStatus}
          onSelect={() => onChange(a.id)}
          selected={value === a.id}
          testId={`analytics-pick-${a.id}`}
        />
      ))}
    </SimpleGrid>
  );
}

/**
 * The one chart, with a metric switch. Each metric keeps its own "not a zero" rule:
 *   - installs on a page app is NOT APPLICABLE (no install row can exist);
 *   - loads come from the impression store, which can be unreadable — or the series can be
 *     absent from an older API process — and either way that is "not measured", never an
 *     empty chart that reads as "nobody loaded it".
 */
function OverTimeChart({ analytics }: { analytics: AnalyticsData }) {
  const [metric, setMetric] = useState<ChartMetric>('runs');
  const granularity = analytics.range.granularity;
  let body: ReactNode;
  if (metric === 'installs' && analytics.installs.notApplicable) {
    body = (
      <Text c="dimmed" size="sm" py="lg" ta="center" data-testid="analytics-chart-not-applicable">
        Not applicable — page apps are not installed.
      </Text>
    );
  } else if (
    metric === 'loads' &&
    (!analytics.views || analytics.views.unavailable || !analytics.views.series)
  ) {
    body = (
      <Text c="dimmed" size="sm" py="lg" ta="center" data-testid="analytics-chart-unmeasured">
        Loads over time could not be measured right now.
      </Text>
    );
  } else {
    const points =
      metric === 'installs'
        ? analytics.installs.series
        : metric === 'runs'
        ? analytics.runs.series
        : analytics.views?.series ?? [];
    body = <MiniLineChart points={points} granularity={granularity} className="h-40 w-full" />;
  }
  return (
    <Card padding="md" radius="md" withBorder data-testid="analytics-chart">
      <Group justify="space-between" align="center" gap="xs" mb="xs">
        <Text fw={600} size="sm">
          Over time
        </Text>
        <SegmentedControl
          size="xs"
          value={metric}
          onChange={(v) => setMetric(v as ChartMetric)}
          data={CHART_METRICS}
          aria-label="Chart metric"
          data-testid="analytics-metric-switch"
        />
      </Group>
      {body}
    </Card>
  );
}

function TopList({
  rows,
  label,
  testId,
}: {
  rows: Array<{ key: string; label: string; count: number }>;
  label: string;
  testId: string;
}) {
  if (rows.length === 0) {
    return (
      <Text c="dimmed" size="sm" data-testid={`${testId}-empty`}>
        No scoped API calls in this range.
      </Text>
    );
  }
  return (
    <Table data-testid={testId} aria-label={label}>
      <Table.Tbody>
        {rows.map((r) => (
          <Table.Tr key={r.key}>
            <Table.Td>
              <Text size="sm" lineClamp={1}>
                {r.label}
              </Text>
            </Table.Td>
            <Table.Td ta="right">{r.count.toLocaleString()}</Table.Td>
          </Table.Tr>
        ))}
      </Table.Tbody>
    </Table>
  );
}

const ENGAGEMENT_COVERAGE_TOOLTIP =
  'Counted from authenticated, scope-gated API calls only, so an app with no scoped API surface shows none here. The App loads figure is measured on every load, including signed-out visitors.';

/**
 * @param scopedAppBlockId When supplied, the panel is locked to a single app
 *   (the per-app picker is hidden) — used when the panel is opened in a modal
 *   from a specific app's row. When omitted the panel shows the app picker
 *   (the /apps/revenue dashboard usage).
 */
export function AppAnalyticsPanel({ scopedAppBlockId }: { scopedAppBlockId?: string } = {}) {
  const scoped = scopedAppBlockId != null;
  const { data: appsRaw } = trpc.blocks.getMyApps.useQuery(undefined, {
    // No need to load the picker list when we're locked to one app.
    enabled: !scoped,
  });
  const apps = (appsRaw as MyApp[] | undefined) ?? [];
  const [pickedAppBlockId, setPickedAppBlockId] = useState<string | null>(null);
  const [openDetails, setOpenDetails] = useState<string[]>([]);
  const appBlockId = scoped ? scopedAppBlockId : pickedAppBlockId;
  const {
    data: analyticsRaw,
    isLoading: analyticsLoading,
    error,
  } = trpc.blocks.getMyAppAnalytics.useQuery({
    appBlockId: appBlockId ?? undefined,
    // The chart's Loads option. Only this panel asks; the per-row inline stat does not.
    withLoadsSeries: true,
  });
  const analytics = analyticsRaw as AnalyticsData | undefined;
  const unavailable = analytics?.unavailable;

  // Measured impressions, or undefined when unreadable OR absent (an older API process).
  const views = analytics?.views && !analytics.views.unavailable ? analytics.views : undefined;

  return (
    <Stack gap="md">
      {!scoped && apps.length > 0 && (
        <AppPicker apps={apps} value={pickedAppBlockId} onChange={setPickedAppBlockId} />
      )}
      {analytics && !unavailable && (
        <Text size="xs" c="dimmed" data-testid="analytics-range">
          {dayjs(analytics.range.from).format('MMM D, YYYY')} –{' '}
          {dayjs(analytics.range.to).format('MMM D, YYYY')}
        </Text>
      )}

      {analyticsLoading && (
        <Group justify="center" py="xl">
          <Loader />
        </Group>
      )}
      {error && (
        <Text c="red" size="sm">
          Failed to load analytics: {error.message}
        </Text>
      )}

      {unavailable && (
        <Alert
          variant="light"
          color="yellow"
          icon={<IconInfoCircle size={16} />}
          title="Analytics unavailable"
        >
          <Text size="sm">
            {unavailable === 'notEntitled'
              ? 'Your account does not have access to app analytics yet. No metrics were measured for this app — this is not a report of zero activity.'
              : 'You do not own this app, so its analytics are not available to you. No metrics were measured — this is not a report of zero activity.'}
          </Text>
        </Alert>
      )}

      {analytics && !unavailable && (
        <>
          {/*
            `type="container"` is load-bearing, not tidiness. This panel renders
            BOTH full-width (/apps/revenue) and inside AppAnalyticsInline's
            `Modal size="xl"` (≈780px). Mantine's default `media` breakpoints
            resolve against the VIEWPORT, so the modal would take the wide branch
            inside 780px. Container queries resolve against the panel's own width.

            🔴 The keys MUST be explicit lengths, not `sm`/`md`/`lg`. Mantine's
            container branch interpolates the key VERBATIM into the query
            (`simple-grid (min-width: ${key})`), so a named key emits
            `(min-width: sm)` — not a valid <length> — the query NEVER matches and
            every width silently falls back to `base`. `48em` is Mantine's own `sm`.
          */}
          <SimpleGrid type="container" cols={{ base: 2, '48em': 4 }} spacing="sm">
            {/*
              A page app CANNOT be installed — it is stateless by design, so no
              `block_user_subscriptions` row ever exists for it. Rendering "0"
              there is the fabricated-zero defect (#3557/#3581) with a different
              cause. 🔴 The em dash is driven ONLY by the server's `notApplicable`
              flag, never by `active === 0`: a model-slot app with no installs yet
              is a TRUTHFUL zero and must keep rendering `0`.
            */}
            <MetricCard
              label="Active installs"
              testId="analytics-tile-installs"
              value={
                analytics.installs.notApplicable ? '—' : analytics.installs.active.toLocaleString()
              }
              sub={
                analytics.installs.notApplicable
                  ? 'Not applicable to page apps'
                  : `${analytics.installs.total.toLocaleString()} total (all time)`
              }
              tooltip={
                analytics.installs.notApplicable
                  ? 'Page apps run standalone and are not installed onto a model, so there is nothing to count here — this is NOT a report of zero installs. Your runs, Buzz and App loads figures are unaffected.'
                  : 'Currently-enabled installs. Total counts every install ever created.'
              }
            />
            <MetricCard
              label="Runs (range)"
              testId="analytics-tile-runs"
              value={analytics.runs.count.toLocaleString()}
              sub={
                <Group gap={4} wrap="nowrap">
                  <BuzzAmount
                    amount={analytics.runs.buzzSpent}
                    size="xs"
                    fw={500}
                    testId="analytics-runs-buzz"
                  />
                  <span>spent</span>
                </Group>
              }
              tooltip="Generations run through your app by other people within the selected range, and the viewer Buzz burned doing so. Your own test runs on your own app are not counted."
            />
            {/*
              Impressions come from ClickHouse, which can be unconfigured, slow or
              down while every other figure here is fine. An unavailable read — or
              an ABSENT `views` key from an older API process (tRPC output is not
              zod-validated on the client) — renders an em dash, never a number.
            */}
            <MetricCard
              label="App loads (range)"
              testId="analytics-tile-loads"
              value={!views ? '—' : views.count.toLocaleString()}
              sub={
                !views
                  ? 'Not measured right now'
                  : `${views.uniqueViewers.toLocaleString()} unique viewer${
                      views.uniqueViewers === 1 ? '' : 's'
                    }${
                      views.anonCount > 0
                        ? ` · ${views.anonCount.toLocaleString()} signed-out load${
                            views.anonCount === 1 ? '' : 's'
                          }`
                        : ''
                    }`
              }
              tooltip={
                !views
                  ? 'The impression store could not be read, so this is NOT a report of zero loads. The other metrics on this page are unaffected.'
                  : 'Times your app was loaded within the range, including by signed-out visitors. A load that FAILED still counts — this measures attempts to open your app, not successful sessions. Unique viewers counts signed-in people once each and approximates signed-out ones by network address, so it is a reach indicator rather than an identity count.'
              }
            />
            <MetricCard
              label="Active users"
              testId="analytics-tile-users"
              value={analytics.engagement.activeUsers.toLocaleString()}
              sub={`${analytics.engagement.apiCalls.toLocaleString()} API calls`}
              tooltip={`Distinct signed-in people who made a scoped API call within the range. ${ENGAGEMENT_COVERAGE_TOOLTIP}`}
            />
          </SimpleGrid>

          <OverTimeChart analytics={analytics} />

          <Stack gap={6}>
            <Text fw={600} size="sm">
              Details
            </Text>
            <Accordion
              multiple
              variant="separated"
              value={openDetails}
              onChange={setOpenDetails}
              data-testid="analytics-details"
            >
              <Accordion.Item value="events">
                <Accordion.Control>Custom events</Accordion.Control>
                <Accordion.Panel>
                  {/* Mounted only while open: it is its own ClickHouse read, so a creator who
                      never opens it costs none. Keyed by app so a new app starts fresh: its
                      own toggle, no selection, and no previous app's numbers kept as
                      placeholder data. */}
                  {openDetails.includes('events') && (
                    <CustomEventsCard key={appBlockId ?? ''} appBlockId={appBlockId ?? null} />
                  )}
                </Accordion.Panel>
              </Accordion.Item>
              <Accordion.Item value="scopes">
                <Accordion.Control>Top scopes</Accordion.Control>
                <Accordion.Panel>
                  <Stack gap="xs">
                    <Group gap="xs">
                      <Badge variant="light" color="gray" size="sm">
                        {(analytics.engagement.errorRate * 100).toFixed(1)}% errors
                      </Badge>
                      <Tooltip label={ENGAGEMENT_COVERAGE_TOOLTIP} multiline maw={280}>
                        <IconInfoCircle size={14} style={{ opacity: 0.7 }} />
                      </Tooltip>
                    </Group>
                    {/* key stays the RAW scope — labels can collide, keys cannot. */}
                    <TopList
                      label="Top scopes"
                      testId="analytics-top-scopes"
                      rows={analytics.engagement.topScopes.map((s) => ({
                        key: s.scope,
                        label: scopeBucketLabel(s.scope),
                        count: s.count,
                      }))}
                    />
                  </Stack>
                </Accordion.Panel>
              </Accordion.Item>
              <Accordion.Item value="endpoints">
                <Accordion.Control>Top endpoints</Accordion.Control>
                <Accordion.Panel>
                  <TopList
                    label="Top endpoints"
                    testId="analytics-top-endpoints"
                    rows={analytics.engagement.topEndpoints.map((e) => ({
                      key: e.endpoint,
                      label: endpointBucketLabel(e.endpoint),
                      count: e.count,
                    }))}
                  />
                </Accordion.Panel>
              </Accordion.Item>
              <Accordion.Item value="purchases">
                <Accordion.Control>Buzz purchased</Accordion.Control>
                <Accordion.Panel>
                  <Group gap="xs" data-testid="analytics-buzz-purchased">
                    <BuzzAmount
                      amount={analytics.buzzPurchased.buzzAmount}
                      testId="analytics-buzz-purchased-amount"
                    />
                    <Text size="sm" c="dimmed">
                      {analytics.buzzPurchased.count.toLocaleString()} purchase
                      {analytics.buzzPurchased.count === 1 ? '' : 's'} · $
                      {(analytics.buzzPurchased.grossCents / 100).toFixed(2)} gross
                    </Text>
                    <Tooltip
                      label="Buzz bought by card from inside your app within the range."
                      multiline
                      maw={280}
                    >
                      <IconInfoCircle size={14} style={{ opacity: 0.7 }} />
                    </Tooltip>
                  </Group>
                </Accordion.Panel>
              </Accordion.Item>
            </Accordion>
          </Stack>
        </>
      )}
    </Stack>
  );
}
