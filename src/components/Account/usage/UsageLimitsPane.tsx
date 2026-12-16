import { Alert, Button, Code, Collapse, Loader, Paper, Stack, Text } from '@mantine/core';
import { IconAlertTriangle } from '@tabler/icons-react';
import { useMemo, useState, type ReactNode } from 'react';
import { AppStorageCard } from '~/components/Account/AppStorageCard';
import { UsageLimitCard } from '~/components/Account/usage/UsageLimitCard';
import { memberLimitNote } from '~/components/Account/usage/usage-limit-tiers';
import { formatWhen, type UsageLimitRow } from '@civitai/shared/usage-limit-view';
import { NextLink as Link } from '~/components/NextLink/NextLink';
import { useNowTick } from '~/components/Apps/reviewRelativeTime';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { capitalize } from '~/utils/string-helpers';
import { trpc } from '~/utils/trpc';

const STALE_MS = 30_000;

/** Re-renders every 30 s so "+1 at …" turns into "available now" without a refetch. */
export function UsageLimitsPane() {
  const now = useNowTick(STALE_MS).getTime();
  const currentUser = useCurrentUser();
  const limits = trpc.user.getUsageLimits.useQuery(undefined, { staleTime: STALE_MS });
  const active = trpc.user.getActiveLimits.useQuery(undefined, { staleTime: STALE_MS });
  const limitTiers = trpc.user.getUsageLimitTiers.useQuery(undefined, { staleTime: 5 * 60_000 });
  const memberNotes = useMemo(() => {
    const notes: Record<string, string> = {};
    for (const entry of limitTiers.data ?? []) {
      const note = memberLimitNote(entry, currentUser?.tier);
      if (note) notes[entry.id] = note;
    }
    return notes;
  }, [limitTiers.data, currentUser?.tier]);
  const appBuzz = trpc.user.getAppBuzzUsage.useQuery(undefined, {
    staleTime: STALE_MS,
    retry: false,
  });
  const freeUsage = trpc.user.getOrchestrationFreeUsage.useQuery(undefined, {
    staleTime: STALE_MS,
    retry: false,
  });

  return (
    <UsageLimitsView
      now={now}
      plan={
        currentUser
          ? { tier: currentUser.tier, creatorScore: currentUser.meta?.scores?.total }
          : undefined
      }
      limits={limits.data?.limits}
      status={limits.isLoading ? 'loading' : limits.isError ? 'error' : 'ready'}
      active={active.data ?? []}
      memberNotes={memberNotes}
      appBuzz={appBuzz.data ?? undefined}
      appStorage={<AppStorageCard flat />}
      freeUsage={freeUsage.data ?? undefined}
    />
  );
}

export type UsageLimitsViewProps = {
  now: number;
  timeZone?: string;
  plan?: { tier?: string; creatorScore?: number };
  limits?: UsageLimitRow[];
  status: 'loading' | 'error' | 'ready';
  active: { area: string; retryAt: string }[];
  /** Buzz spent through apps today; absent where apps are off or it failed to load. */
  appBuzz?: UsageLimitRow;
  /** The per-app storage card, which loads and gates itself. */
  appStorage?: ReactNode;
  /** Per limit id, what membership raises it to (free accounts only). */
  memberNotes?: Record<string, string>;
  /** Free generation allowance per model; absent when it failed to load or no token is issued. */
  freeUsage?: UsageLimitRow[];
};

export function UsageLimitsView({
  now,
  timeZone,
  plan,
  limits,
  status,
  active,
  appBuzz,
  appStorage,
  memberNotes,
  freeUsage,
}: UsageLimitsViewProps) {
  const [shown, more] = useMemo(() => {
    const byArea = (rows: UsageLimitRow[]) => {
      const areas = new Map<string, UsageLimitRow[]>();
      for (const row of rows) areas.set(row.area, [...(areas.get(row.area) ?? []), row]);
      return [...areas];
    };
    const rows = limits ?? [];
    return [
      byArea(rows.filter((row) => row.display !== 'more')),
      byArea(rows.filter((row) => row.display === 'more')),
    ];
  }, [limits]);
  const [moreOpen, setMoreOpen] = useState(false);
  const areaCard = ([area, rows]: [string, UsageLimitRow[]]) => (
    <UsageLimitCard
      key={area}
      area={area}
      rows={rows}
      now={now}
      timeZone={timeZone}
      notes={memberNotes}
    />
  );

  return (
    <Stack gap="md">
      <Text size="sm" c="dimmed">
        What you can do per day or hour on your plan, how much you&apos;ve used, and when it frees
        up. Times are in your time zone.
      </Text>
      {plan && <UsagePlanBanner {...plan} />}
      {active.map(({ area, retryAt }) => (
        <Alert key={area} color="orange" icon={<IconAlertTriangle size={18} />} p="sm">
          <Text size="sm">
            <b>You&apos;ve hit a temporary limit on {area}.</b> You can try again at{' '}
            {formatWhen(Date.parse(retryAt), now, timeZone)}.
          </Text>
        </Alert>
      ))}
      {status === 'loading' ? (
        <Loader size="sm" className="mx-auto" />
      ) : status === 'error' ? (
        <Text size="sm" c="red">
          Couldn&apos;t load your usage limits. Try again in a moment.
        </Text>
      ) : shown.length === 0 && more.length === 0 && !appBuzz && !freeUsage?.length ? (
        <Text size="sm" c="dimmed">
          No limits apply to you right now.
        </Text>
      ) : (
        shown.map(areaCard)
      )}
      {appBuzz && <UsageLimitCard area="apps" rows={[appBuzz]} now={now} timeZone={timeZone} />}
      {appStorage}
      {freeUsage && freeUsage.length > 0 && (
        <UsageLimitCard area="generation" rows={freeUsage} now={now} timeZone={timeZone} />
      )}
      {status === 'ready' && more.length > 0 && (
        <div>
          <Button variant="subtle" size="compact-sm" onClick={() => setMoreOpen((o) => !o)}>
            {moreOpen ? 'Fewer limits' : 'More limits'}
          </Button>
          <Collapse in={moreOpen}>
            <Stack gap="md" mt="sm">
              {more.map(areaCard)}
            </Stack>
          </Collapse>
        </div>
      )}
      <Paper withBorder radius="md" p="sm" className="bg-gray-0 dark:bg-dark-7">
        <Text size="xs" c="dimmed">
          For scripts: <Code>GET /api/v1/me/limits</Code> returns this as JSON. A limit error is
          HTTP 429; a single call refused by a limit that frees up also gets a{' '}
          <Code>Retry-After</Code> header.
        </Text>
      </Paper>
    </Stack>
  );
}

function UsagePlanBanner({ tier, creatorScore }: { tier?: string; creatorScore?: number }) {
  const paid = tier && tier !== 'free' ? tier : undefined;
  return (
    <Paper
      radius="md"
      p="sm"
      className="flex flex-col items-start gap-3 bg-blue-0 sm:flex-row sm:items-center sm:justify-between dark:bg-blue-9/20"
    >
      <div>
        <Text size="sm">
          Your plan:{' '}
          <Text span fw={700} c="blue">
            {paid ? `${capitalize(paid)} member` : 'Free'}
          </Text>
          {creatorScore !== undefined && (
            <> · Creator Score {Math.round(creatorScore).toLocaleString('en-US')}</>
          )}
        </Text>
        <Text size="xs" c="dimmed">
          Posting and comment limits rise with Creator Score, and posting also with membership.
        </Text>
      </div>
      <Button component={Link} href="/pricing" size="xs">
        Compare plans
      </Button>
    </Paper>
  );
}
