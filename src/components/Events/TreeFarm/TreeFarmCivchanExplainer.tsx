import { Button, Modal, Stack, Text, ThemeIcon, Title } from '@mantine/core';
import { IconChristmasTree, IconClock, IconSparkles } from '@tabler/icons-react';
import { EdgeImage } from '~/components/EdgeMedia/EdgeImage';
import { TREE_FARM_ART } from './tree-farm.types';

const POINTS = [
  {
    icon: IconClock,
    text: "I don't hang them all at once. I spread them through the day and across different trees on the line.",
  },
  {
    icon: IconSparkles,
    text: "Want to hang one yourself? Tap the pink sparkles on that ornament and I'll leave it for you.",
  },
  {
    icon: IconChristmasTree,
    text: 'I only hang your own ornaments, and only on trees on the line, never on private trees.',
  },
];

/** Shown the first time a player turns Civchan on. */
export function TreeFarmCivchanExplainer({
  opened,
  onClose,
}: {
  opened: boolean;
  onClose: () => void;
}) {
  return (
    <Modal opened={opened} onClose={onClose} title={null} radius="lg" centered size="sm">
      <Stack gap="md" align="center" data-testid="civchan-explainer">
        <EdgeImage
          src={TREE_FARM_ART.civchan}
          alt="Civchan"
          options={{ width: 192, anim: false, optimized: true }}
          className="h-28 w-auto"
        />
        <Title order={3} ta="center">
          How I hang your ornaments
        </Title>
        <Stack gap="sm" w="100%">
          {POINTS.map(({ icon: Icon, text }) => (
            <div key={text} className="flex items-start gap-3">
              <ThemeIcon color="pink" radius="xl" size="md" className="flex-none">
                <Icon size={16} stroke={2.5} />
              </ThemeIcon>
              <Text size="sm">{text}</Text>
            </div>
          ))}
        </Stack>
        <Button color="pink" fullWidth onClick={onClose}>
          Got it
        </Button>
      </Stack>
    </Modal>
  );
}
