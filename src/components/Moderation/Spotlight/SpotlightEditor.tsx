import { Alert, Button, Card, Loader, SegmentedControl, Stack, Text, Title } from '@mantine/core';
import { useQuery } from '@tanstack/react-query';
import { useRouter } from 'next/router';
import { useState } from 'react';
import { openConfirm } from '~/components/Dialog/Common/ConfirmDialog';
import { SpotlightForm } from '~/components/Moderation/Spotlight/SpotlightForm';
import { SpotlightRowCard } from '~/components/Moderation/Spotlight/SpotlightRowCard';
import type { SpotlightSurface } from '~/components/Moderation/Spotlight/spotlight.api';
import {
  SPOTLIGHT_SURFACES,
  createSpotlight,
  deleteSpotlight,
  disableSpotlight,
  enableSpotlight,
  listSpotlights,
  moveSpotlight,
  updateSpotlight,
} from '~/components/Moderation/Spotlight/spotlight.api';
import { showErrorNotification } from '~/utils/notifications';

const LANDING_PATH: Record<SpotlightSurface, string> = { Models: '/models', Music: '/music' };

export function SpotlightEditor() {
  const router = useRouter();
  const surface: SpotlightSurface = router.query.surface === 'Music' ? 'Music' : 'Models';
  const [busy, setBusy] = useState(false);

  const {
    data: rows = [],
    isLoading,
    error,
    refetch,
  } = useQuery({
    queryKey: ['mod-landing-spotlight', surface],
    queryFn: () => listSpotlights(surface),
  });

  const write = async (action: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await action();
      return true;
    } catch (e) {
      showErrorNotification({ title: 'The spotlight refused that', error: e as Error });
      return false;
    } finally {
      await refetch();
      setBusy(false);
    }
  };

  const setSurface = (value: string) =>
    router.replace({ query: { ...router.query, surface: value } }, undefined, { shallow: true });

  return (
    <Stack gap="lg">
      <Stack gap={4}>
        <Title order={2}>Landing spotlight</Title>
        <Text c="dimmed" size="sm">
          The Featured hero of {LANDING_PATH[surface]}: the first 7 live rows that pass their
          checks, in this order. New and edited rows are off until you enable them.
        </Text>
      </Stack>

      <SegmentedControl
        className="self-start"
        value={surface}
        onChange={setSurface}
        data={[...SPOTLIGHT_SURFACES]}
      />

      <Card withBorder padding="md">
        <Stack gap="sm">
          <Text fw={600}>Add a row</Text>
          <SpotlightForm
            key={surface}
            surface={surface}
            submitLabel="Add"
            onSubmit={(values) => write(() => createSpotlight(surface, values))}
          />
        </Stack>
      </Card>

      {isLoading ? (
        <Loader className="self-center" />
      ) : error ? (
        <Alert color="red" title="Could not load the rows">
          <Stack gap="xs" align="flex-start">
            <Text size="sm">{(error as Error).message}</Text>
            <Button size="xs" variant="default" onClick={() => refetch()}>
              Retry
            </Button>
          </Stack>
        </Alert>
      ) : rows.length === 0 ? (
        <Text c="dimmed">No rows yet.</Text>
      ) : (
        <Stack gap="sm">
          {rows.map((row, index) => (
            <SpotlightRowCard
              key={row.id}
              surface={surface}
              row={row}
              isFirst={index === 0}
              isLast={index === rows.length - 1}
              busy={busy}
              onSave={(values) => write(() => updateSpotlight(row.id, surface, values))}
              onEnable={() => write(() => enableSpotlight(row))}
              onDisable={() => write(() => disableSpotlight(row.id))}
              onMove={(direction) => write(() => moveSpotlight(surface, rows, row.id, direction))}
              onDelete={() =>
                openConfirm({
                  title: 'Delete this row?',
                  message: `"${row.title}" is removed from the ${surface} spotlight for good.`,
                  labels: { confirm: 'Delete' },
                  confirmProps: { color: 'red' },
                  onConfirm: () => write(() => deleteSpotlight(row.id)),
                })
              }
            />
          ))}
        </Stack>
      )}
    </Stack>
  );
}
