import { Alert, Button, Group, Loader, SegmentedControl, Stack, Text, Title } from '@mantine/core';
import { IconPlus } from '@tabler/icons-react';
import { useQuery } from '@tanstack/react-query';
import { useRouter } from 'next/router';
import { openConfirm } from '~/components/Dialog/Common/ConfirmDialog';
import { openContentDialog } from '~/components/Dialog/Common/ContentDialog';
import { SpotlightCardsEditor } from '~/components/Moderation/Spotlight/SpotlightCardsEditor';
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
import { useSpotlightWrites } from '~/components/Moderation/Spotlight/useSpotlightWrites';

const LANDING_PATH: Record<SpotlightSurface, string> = { Models: '/models', Music: '/music' };

export function SpotlightEditor() {
  const router = useRouter();
  const surface: SpotlightSurface = router.query.surface === 'Music' ? 'Music' : 'Models';
  const cards = router.query.kind === 'cards';
  const {
    data: rows = [],
    isLoading,
    error,
    refetch,
  } = useQuery({
    queryKey: ['mod-landing-spotlight', surface],
    queryFn: () => listSpotlights(surface),
    enabled: !cards,
  });

  const { busy, pendingFor, writeRow, add } = useSpotlightWrites(refetch);

  const openAdd = () =>
    openContentDialog({
      title: `Add a ${surface} row`,
      size: 'lg',
      children: ({ close }) => (
        <SpotlightForm
          surface={surface}
          submitLabel="Add"
          onSubmit={async (values) => {
            const ok = await add(() => createSpotlight(surface, values));
            if (ok) close();
            return ok;
          }}
        />
      ),
    });

  const setQuery = (key: 'surface' | 'kind', value: string) =>
    router.replace({ query: { ...router.query, [key]: value } }, undefined, { shallow: true });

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
        {!cards && (
          <Button
            leftSection={<IconPlus size={16} />}
            onClick={openAdd}
            disabled={busy}
            className="shrink-0"
          >
            Add
          </Button>
        )}
      </Group>

      <Group gap="sm">
        <SegmentedControl
          value={surface}
          onChange={(value) => setQuery('surface', value)}
          data={[...SPOTLIGHT_SURFACES]}
        />
        <SegmentedControl
          value={cards ? 'cards' : 'rows'}
          onChange={(value) => setQuery('kind', value)}
          data={[
            { value: 'rows', label: 'Rows' },
            { value: 'cards', label: 'Cards (v2)' },
          ]}
        />
      </Group>

      {cards ? (
        <SpotlightCardsEditor surface={surface} />
      ) : isLoading ? (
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
              pending={pendingFor(row.id)}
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
