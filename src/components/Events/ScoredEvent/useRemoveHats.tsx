import { Text } from '@mantine/core';
import { useEquipContentDecoration } from '~/components/Cosmetics/cosmetics.util';
import { openConfirm } from '~/components/Dialog/Common/ConfirmDialog';
import { ENTITY_NOUN, type MyHat } from '~/components/Events/ScoredEvent/MyHatCard';
import type { CosmeticEntity } from '~/shared/utils/prisma/enums';
import { showErrorNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';

/** Confirms, then takes one hat, or every hat of the event, off the caller's content. */
export function useRemoveHats(event: string) {
  const utils = trpc.useUtils();
  const { unequip } = useEquipContentDecoration();
  const removeAll = trpc.event.removeMyHats.useMutation({
    onError: (error) =>
      showErrorNotification({
        title: "Couldn't remove your hats",
        error: new Error(error.message),
      }),
  });

  const refreshHats = () =>
    Promise.all([
      utils.event.getMyHats.invalidate({ event }),
      utils.event.getMyHatPlacementStats.invalidate({ event }),
    ]);

  const confirmRemove = (hat: MyHat) => {
    const placedOn = hat.placedOn;
    if (!placedOn) return;
    openConfirm({
      title: `Remove ${hat.name}?`,
      message: (
        <Text size="sm">
          It comes off this {ENTITY_NOUN[placedOn.entityType] ?? 'post'}. Points it already earned
          stay; it earns nothing more until you place it again.
        </Text>
      ),
      labels: { confirm: 'Remove' },
      confirmProps: { color: 'red' },
      onConfirm: async () => {
        await unequip({
          cosmeticId: hat.cosmeticId,
          claimKey: hat.claimKey,
          equippedToType: placedOn.entityType as CosmeticEntity,
          equippedToId: placedOn.entityId,
        });
        await refreshHats();
      },
    });
  };

  const confirmRemoveAll = (count: number) =>
    openConfirm({
      title: `Remove all ${count} ${count === 1 ? 'hat' : 'hats'}?`,
      message: (
        <Text size="sm">
          Every hat you have on your content comes off. Points they already earned stay; they earn
          nothing more until you place them again.
        </Text>
      ),
      labels: { confirm: 'Remove all' },
      confirmProps: { color: 'red' },
      onConfirm: async () => {
        await removeAll.mutateAsync({ event });
        await Promise.all([
          refreshHats(),
          utils.user.getCosmetics.invalidate(),
          utils.image.getInfinite.invalidate(),
          utils.model.getAll.invalidate(),
          utils.article.getInfinite.invalidate(),
        ]);
      },
    });

  return { confirmRemove, confirmRemoveAll };
}
