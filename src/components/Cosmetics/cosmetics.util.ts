import { withPlaceholderData } from '~/hooks/trpcHelpers';
import type { TRPCClientErrorBase } from '@trpc/client';
import type { TRPCDefaultErrorShape } from '@trpc/server';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import type { GetByIdInput } from '~/server/schema/base.schema';
import type {
  EquipCosmeticInput,
  GetPaginatedCosmeticsInput,
  UnequipCosmeticInput,
} from '~/server/schema/cosmetic.schema';
import { showErrorNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';

/**
 * The reads of what the viewer holds that every grant (bought, won from a box, claimed) refreshes.
 * An event that lists its own holdings adds its read here. The ended birthday event's hat lists are
 * left out on purpose; only a held hat box still refreshes them (useMysteryBoxOpen).
 */
export const refreshHeldCosmetics = (utils: {
  user: { getCosmetics: { invalidate: () => Promise<void> } };
  treeFarm: {
    getMine: { invalidate: () => Promise<void> };
    getMyShowcaseOrnaments: { invalidate: () => Promise<void> };
    getReadyCount: { invalidate: () => Promise<void> };
  };
}) =>
  Promise.all([
    utils.user.getCosmetics.invalidate(),
    utils.treeFarm.getMine.invalidate(),
    utils.treeFarm.getMyShowcaseOrnaments.invalidate(),
    utils.treeFarm.getReadyCount.invalidate(),
  ]);

export const useQueryCosmeticsPaged = (
  filters?: Partial<GetPaginatedCosmeticsInput>,
  options?: { keepPreviousData?: boolean; enabled?: boolean }
) => {
  const currentUser = useCurrentUser();

  const { data, ...rest } = trpc.cosmetic.getPaged.useQuery(
    {
      ...filters,
    },
    {
      ...withPlaceholderData(options),
      enabled: (options?.enabled ?? true) && currentUser?.isModerator,
    }
  );

  if (data) {
    const { items: cosmetics = [], ...pagination } = data;
    return { cosmetics, pagination, ...rest };
  }

  return { cosmetics: [], pagination: null, ...rest };
};

export const useQueryCosmetic = ({ id }: { id: number }) => {
  const { data: cosmetic, ...rest } = trpc.cosmetic.getById.useQuery(
    {
      id,
    },
    {
      enabled: !!id,
    }
  );

  if (cosmetic) {
    return { cosmetic, ...rest };
  }

  return { cosmetic: null, ...rest };
};

export const useQueryUserCosmetics = ({ enabled = true }: { enabled?: boolean } = {}) => {
  const currentUser = useCurrentUser();

  return trpc.user.getCosmetics.useQuery(undefined, { enabled: enabled && !!currentUser });
};

export const useQueryStickerBalances = ({ enabled = true } = {}) => {
  const currentUser = useCurrentUser();

  return trpc.cosmetic.getStickerBalances.useQuery(undefined, {
    enabled: enabled && !!currentUser,
  });
};

export const useEquipProfileDecoration = () => {
  const queryUtils = trpc.useUtils();
  const currentUser = useCurrentUser();

  const equipMutation = trpc.user.equipCosmetic.useMutation({
    async onSuccess() {
      await queryUtils.user.getCosmetics.invalidate();
      await queryUtils.userProfile.get.invalidate();
      if (currentUser?.id) {
        await queryUtils.user.getCreator.invalidate({
          id: currentUser.id,
        });
      }
    },
    onError(error: TRPCClientErrorBase<TRPCDefaultErrorShape>) {
      try {
        // If failed in the FE - TRPC error is a JSON string that contains an array of errors.
        const parsedError = JSON.parse(error.message);
        showErrorNotification({
          title: 'Failed to assign decoration',
          error: parsedError,
        });
      } catch (e) {
        // Report old error as is:
        showErrorNotification({
          title: 'Failed to assign decoration',
          error: new Error(error.message),
        });
      }
    },
  });

  const handleEquipMutation = (data: GetByIdInput) => {
    return equipMutation.mutateAsync(data);
  };

  return {
    equip: handleEquipMutation,
    isLoading: equipMutation.isPending,
  };
};

export const useEquipContentDecoration = () => {
  const queryUtils = trpc.useUtils();

  const sharedMutationOptions = {
    async onSuccess(_: { count: number }, payload: UnequipCosmeticInput) {
      const { equippedToType } = payload;

      await queryUtils.user.getCosmetics.invalidate();
      switch (equippedToType) {
        case 'Model':
          await queryUtils.model.getAll.invalidate();
          break;
        case 'Post':
          await queryUtils.post.getInfinite.invalidate();
          break;
        case 'Article':
          await Promise.all([
            queryUtils.article.getInfinite.invalidate(),
            // The article page's cover wears the hat too.
            queryUtils.article.getById.invalidate({ id: payload.equippedToId }),
          ]);
          break;
        case 'Image':
          await queryUtils.image.getInfinite.invalidate();
        default:
          break;
      }
    },
    onError(error: TRPCClientErrorBase<TRPCDefaultErrorShape>) {
      try {
        // If failed in the FE - TRPC error is a JSON string that contains an array of errors.
        const parsedError = JSON.parse(error.message);
        showErrorNotification({
          title: 'Failed to assign decoration',
          error: parsedError,
        });
      } catch (e) {
        // Report old error as is:
        showErrorNotification({
          title: 'Failed to assign decoration',
          error: new Error(error.message),
        });
      }
    },
  };

  const equipMutation = trpc.cosmetic.equipContentDecoration.useMutation(sharedMutationOptions);
  const unequipMutation = trpc.cosmetic.unequipCosmetic.useMutation(sharedMutationOptions);

  const handleEquipContentDecoration = (data: EquipCosmeticInput) => {
    return equipMutation.mutateAsync(data);
  };

  const handleUnequipContentDecoration = (data: UnequipCosmeticInput) => {
    return unequipMutation.mutateAsync(data);
  };

  return {
    equip: handleEquipContentDecoration,
    unequip: handleUnequipContentDecoration,
    isLoading: equipMutation.isPending || unequipMutation.isPending,
  };
};
