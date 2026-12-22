import {
  Alert,
  Button,
  Center,
  Container,
  Group,
  Loader,
  Stack,
  Text,
  ThemeIcon,
  Title,
} from '@mantine/core';
import { CosmeticSource } from '~/shared/utils/prisma/enums';
import { IconArrowLeft, IconCircleCheck, IconX } from '@tabler/icons-react';
import { useEffect, useState } from 'react';
import { NotFound } from '~/components/AppLayout/NotFound';
import { NavigateBack } from '~/components/BackButton/BackButton';
import { CosmeticSample } from '~/components/Shop/CosmeticSample';
import {
  refreshHeldCosmetics,
  useQueryCosmetic,
  useQueryUserCosmetics,
} from '~/components/Cosmetics/cosmetics.util';
import { heldCopy, openPlaceDecoration } from '~/components/Events/ScoredEvent/place-decoration';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import { PageLoader } from '~/components/PageLoader/PageLoader';
import { showErrorNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';
import animationClasses from '~/libs/animations.module.scss';

// The types CosmeticSample can preview. Event milestones (Tree Farm) link here for every rung.
const availableCosmeticTypes: string[] = [
  'Badge',
  'ContentDecoration',
  'NamePlate',
  'ProfileDecoration',
  'ProfileBackground',
];

export function canClaimCosmetic(cosmetic: { type: string; source: string }) {
  return availableCosmeticTypes.includes(cosmetic.type) && cosmetic.source === CosmeticSource.Claim;
}

type ClaimStatus = 'unavailable' | 'pending' | 'claimed' | 'equipped';

export function ClaimCosmetic({ id }: { id: number }) {
  const queryUtils = trpc.useUtils();
  const [status, setStatus] = useState<ClaimStatus | null>();
  const { cosmetic, isLoading: cosmeticLoading } = useQueryCosmetic({ id });
  const { data: cosmeticStatus, refetch } = trpc.user.cosmeticStatus.useQuery({ id });
  const heldDecorations = useQueryUserCosmetics().data?.contentDecorations;

  useEffect(() => {
    if (!cosmeticStatus) return;

    setStatus(
      !cosmeticStatus.available
        ? 'unavailable'
        : cosmeticStatus.equipped
        ? 'equipped'
        : cosmeticStatus.obtained
        ? 'claimed'
        : 'pending'
    );
  }, [cosmeticStatus]);

  const claimComesticMutation = trpc.user.claimCosmetic.useMutation({
    onSuccess: async () => {
      setStatus('claimed');
      await Promise.all([queryUtils.user.getById.invalidate(), refreshHeldCosmetics(queryUtils)]);
    },
    onError: (error) => {
      showErrorNotification({
        title: 'Unable to claim cosmetic',
        error: new Error(error.message),
      });
    },
  });
  const equipCosmeticMutation = trpc.user.equipCosmetic.useMutation({
    onSuccess: async () => {
      setStatus('equipped');
      setTimeout(() => refetch(), 2000);
    },
    onError: (error) => {
      showErrorNotification({
        title: 'Unable to equip cosmetic',
        error: new Error(error.message),
      });
    },
  });

  const handleClaim = () => {
    claimComesticMutation.mutate({ id });
  };

  const handleEquip = () => {
    equipCosmeticMutation.mutate({ id });
  };

  if (cosmeticLoading || !cosmetic) return <PageLoader />;
  if (!canClaimCosmetic(cosmetic)) {
    return <NotFound />;
  }

  const cosmeticAvailable =
    (!cosmetic.availableStart || cosmetic.availableStart < new Date()) &&
    (!cosmetic.availableEnd || cosmetic.availableEnd > new Date());

  // A content decoration is placed on one piece of content, never worn, so there is nothing to equip.
  // On content means a copy with a target, not `cosmeticStatus.equipped`: the old flow stamped
  // equippedAt with no target.
  const placed = heldDecorations?.find((h) => h.id === cosmetic.id && !!h.equippedToId);
  const held = placed ?? heldCopy(heldDecorations, cosmetic.id);
  const placeOnContent = (
    <Stack gap="sm" align="center">
      <Text size="lg" ta="center">
        {placed
          ? 'It is on your content. Move it any time.'
          : 'Claimed! Pick which of your images, models or articles wears it.'}
      </Text>
      <Button
        onClick={() => held && openPlaceDecoration(held, heldDecorations ?? [])}
        disabled={!held}
        color="green"
        size="lg"
        w={300}
      >
        {placed ? 'Move it' : 'Choose where it goes'}
      </Button>
    </Stack>
  );

  const actionStates: Record<ClaimStatus, React.ReactNode> = {
    unavailable: (
      <Alert radius="sm" color="red" className="z-10">
        <Group gap="xs" wrap="nowrap" justify="center">
          <ThemeIcon color="red" size="lg">
            <IconX strokeWidth={3} />
          </ThemeIcon>
          <Title order={2}>{`You haven't earned this cosmetic`}</Title>
        </Group>
      </Alert>
    ),
    pending: (
      <Center>
        <Button onClick={handleClaim} size="lg" w={300}>
          Claim
        </Button>
      </Center>
    ),
    claimed:
      cosmetic.type === 'ContentDecoration' ? (
        placeOnContent
      ) : (
        <Button
          onClick={handleEquip}
          loading={equipCosmeticMutation.isPending}
          color="green"
          size="lg"
          w={300}
        >
          Equip
        </Button>
      ),
    equipped:
      cosmetic.type === 'ContentDecoration' ? (
        placeOnContent
      ) : (
        <Alert radius="sm" color="green" className="z-10">
          <Group gap="xs" wrap="nowrap" justify="center">
            <ThemeIcon color="green" size="lg">
              <IconCircleCheck />
            </ThemeIcon>
            <Title order={2}>{`This cosmetic is equipped`}</Title>
          </Group>
        </Alert>
      ),
  };

  return (
    <Container size="xs" mb="lg">
      <Stack gap={0}>
        <NavigateBack url="/">
          {({ onClick }) => (
            <Button
              variant="subtle"
              color="gray"
              leftSection={<IconArrowLeft size={16} />}
              onClick={onClick}
              className="self-start"
              mb="xs"
            >
              Back
            </Button>
          )}
        </NavigateBack>
        {cosmeticAvailable && status !== 'unavailable' && (
          <Center>
            <Alert radius="sm" color="blue" className="z-10">
              <Group gap="xs" wrap="nowrap" justify="center">
                <Text size="md" fw={500}>{`🎉 You've received a cosmetic! 🎉`}</Text>
              </Group>
            </Alert>
          </Center>
        )}
        <Center className={animationClasses.jelloFall} h={144} my="lg">
          {cosmetic.type === 'Badge' && (
            <EdgeMedia
              src={(cosmetic.data as MixedObject).url}
              alt={cosmetic.name}
              width={144}
              style={{ height: 144, width: 144 }}
              optimized
            />
          )}
          {cosmetic.type !== 'Badge' && <CosmeticSample cosmetic={cosmetic as never} size="lg" />}
        </Center>
        <Title order={1} ta="center" mb={5}>
          {cosmetic.name}
        </Title>
        <Text size="lg" align="center">
          {cosmetic.description}
        </Text>

        <Center mt="xl">
          {!cosmeticAvailable ? (
            <Alert radius="sm" color="red" className="z-10">
              <Group gap="xs" wrap="nowrap" justify="center">
                <Text size="lg">🥲 This cosmetic is no longer available to claim</Text>
              </Group>
            </Alert>
          ) : status ? (
            actionStates[status]
          ) : (
            <Loader />
          )}
        </Center>
      </Stack>
    </Container>
  );
}
