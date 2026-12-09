import { Alert, Button, Group, Loader, SegmentedControl, Stack, Text, Title } from '@mantine/core';
import { IconPlus } from '@tabler/icons-react';
import { useQuery } from '@tanstack/react-query';
import { useRouter } from 'next/router';
import { useState } from 'react';
import { openConfirm } from '~/components/Dialog/Common/ConfirmDialog';
import { openContentDialog } from '~/components/Dialog/Common/ContentDialog';
import { SpotlightForm } from '~/components/Moderation/Spotlight/SpotlightForm';
import type { SpotlightRowAction } from '~/components/Moderation/Spotlight/SpotlightRowCard';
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
  // The write in flight, if any: one at a time, so a reorder never races an edit.
  const [pending, setPending] = useState<{ rowId: number; action: SpotlightRowAction } | null>(
    null
  );
  const [adding, setAdding] = useState(false);

  const {
    data: rows = [],
    isLoading,
    error,
    refetch,
  } = useQuery({
    queryKey: ['mod-landing-spotlight', surface],
    queryFn: () => listSpotlights(surface),
  });

  const write = async (failure: string, action: () => Promise<unknown>) => {
    try {
      await action();
      return true;
    } catch (e) {
      showErrorNotification({ title: failure, error: e as Error });
      return false;
    } finally {
      await refetch();
    }
  };
  const writeRow = async (
    rowId: number,
    rowAction: SpotlightRowAction,
    action: () => Promise<unknown>
  ) => {
    setPending({ rowId, action: rowAction });
    try {
      return await write('Could not save the row', action);
    } finally {
      setPending(null);
    }
  };
  const add = async (values: Parameters<typeof createSpotlight>[1]) => {
    setAdding(true);
    try {
      return await write('Could not add the row', () => createSpotlight(surface, values));
    } finally {
      setAdding(false);
    }
  };
  const busy = !!pending || adding;

  const openAdd = () =>
    openContentDialog({
      title: `Add a ${surface} row`,
      size: 'lg',
      children: ({ close }) => (
        <SpotlightForm
          surface={surface}
          submitLabel="Add"
          onSubmit={async (values) => {
            const ok = await add(values);
            if (ok) close();
            return ok;
          }}
        />
      ),
    });

  const setSurface = (value: string) =>
    router.replace({ query: { ...router.query, surface: value } }, undefined, { shallow: true });

  return (
    <Stack gap="lg">
      <Group justify="space-between" align="flex-start" wrap="nowrap">
        <Stack gap={4}>
          <Title order={2}>Landing spotlight</Title>
          <Text c="dimmed" size="sm">
            The Featured hero of {LANDING_PATH[surface]}: the first 7 live rows that pass their
            checks, in this order. New and edited rows are off until you enable them.
          </Text>
        </Stack>
        <Button
          leftSection={<IconPlus size={16} />}
          onClick={openAdd}
          disabled={busy}
          className="shrink-0"
        >
          Add
        </Button>
      </Group>

      <SegmentedControl
        className="self-start"
        value={surface}
        onChange={setSurface}
        data={[...SPOTLIGHT_SURFACES]}
      />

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
              pending={pending?.rowId === row.id ? pending.action : null}
              onSave={(values) =>
                writeRow(row.id, 'save', () => updateSpotlight(row.id, surface, values))
              }
              onEnable={() => writeRow(row.id, 'enable', () => enableSpotlight(row))}
              onDisable={() => writeRow(row.id, 'disable', () => disableSpotlight(row.id))}
              onMove={(direction) =>
                writeRow(row.id, direction, () => moveSpotlight(surface, rows, row.id, direction))
              }
              onDelete={() =>
                openConfirm({
                  title: 'Delete this row?',
                  message: `"${row.title}" is removed from the ${surface} spotlight for good.`,
                  labels: { confirm: 'Delete' },
                  confirmProps: { color: 'red' },
                  onConfirm: () => writeRow(row.id, 'delete', () => deleteSpotlight(row.id)),
                })
              }
            />
          ))}
        </Stack>
      )}
    </Stack>
  );
}
