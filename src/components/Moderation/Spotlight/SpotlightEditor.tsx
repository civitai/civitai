import { SegmentedControl, Stack, Text, Title } from '@mantine/core';
import { useRouter } from 'next/router';
import { SpotlightCardsEditor } from '~/components/Moderation/Spotlight/SpotlightCardsEditor';
import type { SpotlightSurface } from '~/components/Moderation/Spotlight/spotlight-card.api';
import { SPOTLIGHT_SURFACES } from '~/components/Moderation/Spotlight/spotlight-card.api';

const LANDING_PATH: Record<SpotlightSurface, string> = { Models: '/models', Music: '/music' };

export function SpotlightEditor() {
  const router = useRouter();
  const surface: SpotlightSurface = router.query.surface === 'Music' ? 'Music' : 'Models';

  return (
    <Stack gap="lg">
      <Stack gap={4}>
        <Title order={2}>Landing spotlight</Title>
        <Text c="dimmed" size="sm">
          The Featured hero of {LANDING_PATH[surface]}: the first 7 live cards that pass their
          checks, in this order.
        </Text>
      </Stack>

      <SegmentedControl
        className="self-start"
        value={surface}
        onChange={(value) =>
          router.replace({ query: { ...router.query, surface: value } }, undefined, {
            shallow: true,
          })
        }
        data={[...SPOTLIGHT_SURFACES]}
      />

      <SpotlightCardsEditor surface={surface} />
    </Stack>
  );
}
