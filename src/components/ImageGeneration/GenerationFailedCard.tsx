import { Text } from '@mantine/core';
import { IconAlertTriangle } from '@tabler/icons-react';
import { TwCard } from '~/components/TwCard/TwCard';

/** Stands in for an output a generation step failed to produce. */
export function GenerationFailedCard({ aspectRatio }: { aspectRatio?: number }) {
  return (
    <TwCard
      className="flex flex-col items-center justify-center gap-2 border border-red-5 p-3"
      style={{ aspectRatio }}
    >
      <IconAlertTriangle size={28} className="text-red-5" />
      <Text c="red" fw="bold" align="center" size="sm">
        Generation failed
      </Text>
      <Text c="dimmed" align="center" size="xs">
        {`We couldn't complete your request at the moment, try again later`}
      </Text>
    </TwCard>
  );
}
