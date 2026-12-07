import { useEffect, useMemo, useRef } from 'react';
import {
  isPurchaseAlreadyCompleted,
  withPurchaseIntentKey,
} from '~/components/CosmeticShop/purchase-intent-keys';
import { withPlaceholderData } from '~/hooks/trpcHelpers';
import { CosmeticType } from '~/shared/utils/prisma/enums';
import * as z from 'zod';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useZodRouteParams } from '~/hooks/useZodRouteParams';
import type { GetByIdInput } from '~/server/schema/base.schema';
import type {
  GetAllCosmeticShopSections,
  GetPaginatedCosmeticShopItemInput,
  GetShopInput,
  PurchaseCosmeticShopItemInput,
  ToggleWishlistShopItemInput,
  UpdateCosmeticShopSectionsOrderInput,
  UpsertCosmeticInput,
  UpsertCosmeticShopItemInput,
  UpsertCosmeticShopSectionInput,
} from '~/server/schema/cosmetic-shop.schema';
import { showErrorNotification } from '~/utils/notifications';
import { refreshHeldCosmetics } from '~/components/Cosmetics/cosmetics.util';
import { trpc } from '~/utils/trpc';
import { useMutateUserSettings } from '~/components/UserSettings/hooks';

export const useQueryCosmeticShopItemsPaged = (
  filters?: Partial<GetPaginatedCosmeticShopItemInput>,
  options?: { keepPreviousData?: boolean; enabled?: boolean }
) => {
  const currentUser = useCurrentUser();

  const { data, ...rest } = trpc.cosmeticShop.getShopItemsPaged.useQuery(
    {
      ...filters,
    },
    {
      ...withPlaceholderData(options),
      enabled: (options?.enabled ?? true) && currentUser?.isModerator,
    }
  );

  if (data) {
    const { items: cosmeticShopItems = [], ...pagination } = data;
    return { cosmeticShopItems, pagination, ...rest };
  }

  return { cosmeticShopItems: [], pagination: null, ...rest };
};

export const useQueryCosmeticShopItem = ({ id }: { id: number }) => {
  const currentUser = useCurrentUser();

  const { data, ...rest } = trpc.cosmeticShop.getShopItemById.useQuery(
    {
      id,
    },
    {
      enabled: currentUser?.isModerator,
    }
  );

  if (data) {
    return { cosmeticShopItem: data, ...rest };
  }

  return { cosmeticShopItem: null, ...rest };
};

export const useQueryCosmeticShopSections = (filters?: Partial<GetAllCosmeticShopSections>) => {
  const currentUser = useCurrentUser();

  const { data = [], ...rest } = trpc.cosmeticShop.getAllSections.useQuery(filters ?? {}, {
    enabled: currentUser?.isModerator,
  });

  if (data) {
    return { cosmeticShopSections: data, ...rest };
  }

  return { cosmeticShopSections: [], ...rest };
};

export const useQueryCosmeticShopSection = ({ id }: { id: number }) => {
  const currentUser = useCurrentUser();

  const { data, ...rest } = trpc.cosmeticShop.getSectionById.useQuery(
    {
      id,
    },
    {
      enabled: currentUser?.isModerator,
    }
  );

  if (data) {
    return { cosmeticShopSection: data, ...rest };
  }

  return { cosmeticShopSection: null, ...rest };
};

export const useMutateCosmeticShop = () => {
  const queryUtils = trpc.useUtils();
  const currentUser = useCurrentUser();

  const onError = (error: any, message = 'There was an error while performing your request') => {
    try {
      // If failed in the FE - TRPC error is a JSON string that contains an array of errors.
      const parsedError = JSON.parse(error.message);
      showErrorNotification({
        title: message,
        error: parsedError,
      });
    } catch (e) {
      // Report old error as is:
      showErrorNotification({
        title: message,
        error: new Error(error.message),
      });
    }
  };

  const upsertShopItemMutation = trpc.cosmeticShop.upsertShopItem.useMutation({
    async onSuccess() {
      await queryUtils.cosmeticShop.getShopItemsPaged.invalidate();
    },
    onError(error) {
      onError(error, 'Failed to update or create the cosmetic shop item');
    },
  });

  const upsertCosmeticMutation = trpc.cosmeticShop.upsertCosmetic.useMutation({
    async onSuccess() {
      await queryUtils.cosmetic.getPaged.invalidate();
    },
    onError(error) {
      onError(error, 'Failed to update or create the cosmetic');
    },
  });

  const upsertShopSectionMutation = trpc.cosmeticShop.upsertShopSection.useMutation({
    async onSuccess() {
      await queryUtils.cosmeticShop.getAllSections.invalidate();
    },
    onError(error) {
      onError(error, 'Failed to update or create the cosmetic shop section');
    },
  });

  const deleteShopItemMutation = trpc.cosmeticShop.deleteShopItem.useMutation({
    async onSuccess(input) {
      await queryUtils.cosmeticShop.getShopItemsPaged.invalidate();
    },
    onError(error) {
      onError(error, 'Failed to delete the cosmetic shop item');
    },
  });

  const deleteShopSectionMutation = trpc.cosmeticShop.deleteShopSection.useMutation({
    async onSuccess(input) {
      await queryUtils.cosmeticShop.getAllSections.invalidate();
    },
    onError(error) {
      onError(error, 'Failed to delete the cosmetic shop section');
    },
  });

  const updateShopSectionsOrderMutation = trpc.cosmeticShop.updateSectionsOrder.useMutation({
    async onSuccess(_, { sortedSectionIds }) {
      queryUtils.cosmeticShop.getAllSections.setData({}, (data) => {
        if (!data) return [];

        const updated = [...data].sort((a, b) => {
          const aPlacement = sortedSectionIds.indexOf(a.id);
          const bPlacement = sortedSectionIds.indexOf(b.id);

          return aPlacement - bPlacement;
        });

        return updated;
      });
    },
    onError(error) {
      onError(error, 'Failed to delete the cosmetic shop section');
    },
  });

  const refreshAfterPurchase = async (shopItemId: number) => {
    // A pack's amount due depends on what the buyer owns, so a purchase changes it.
    await queryUtils.creatorShop.getPack.invalidate();
    await queryUtils.userProfile.get.invalidate();
    await refreshHeldCosmetics(queryUtils);
    await queryUtils.cosmetic.getStickerBalances.invalidate();
    if (currentUser?.id) {
      await queryUtils.user.getCreator.invalidate({
        id: currentUser.id,
      });
    }

    queryUtils.cosmeticShop.getShop.setData({}, (data) => {
      if (!data) return [];

      const sections = data.map((section) => {
        const updatedItems = section.items.map((item) => {
          if (item.shopItem.id === shopItemId) {
            return {
              ...item,
              shopItem: {
                ...item.shopItem,
                meta: {
                  ...item.shopItem.meta,
                  purchases: (item.shopItem.meta.purchases ?? 0) + 1,
                },
              },
            };
          }

          return item;
        });

        return {
          ...section,
          items: updatedItems,
        };
      });

      return sections;
    });
  };

  const purchaseShopItemMutation = trpc.cosmeticShop.purchaseShopItem.useMutation({
    async onSuccess(_, { shopItemId }) {
      await refreshAfterPurchase(shopItemId);
    },
    onError(error) {
      // Not a failure: see handlePurchaseShopItemMutation.
      if (isPurchaseAlreadyCompleted(error)) return;
      // A refusal may be a price that moved; show the buyer the current one.
      void queryUtils.creatorShop.getPack.invalidate();
      onError(error, 'Failed to purchase cosmetic');
    },
  });

  const handleUpsertShopItem = (data: UpsertCosmeticShopItemInput) => {
    return upsertShopItemMutation.mutateAsync(data);
  };
  const handleUpsertShopSection = (data: UpsertCosmeticShopSectionInput) => {
    return upsertShopSectionMutation.mutateAsync(data);
  };
  const handleDeleteShopSection = (data: GetByIdInput) => {
    return deleteShopSectionMutation.mutateAsync(data);
  };
  const handleUpdateShopSectionsOrderMutation = (data: UpdateCosmeticShopSectionsOrderInput) => {
    return updateShopSectionsOrderMutation.mutateAsync(data);
  };
  const handleDeleteShopItemMutation = (data: GetByIdInput) => {
    return deleteShopItemMutation.mutateAsync(data);
  };
  // Every purchase carries a per-intent key (purchase-intent-keys.ts), so a
  // double press or a retry is charged once. A purchase the server already
  // completed under this key is the buyer's, not an error: refresh what they
  // hold and report it, so the caller never offers to sell it again.
  const handlePurchaseShopItemMutation = async (data: PurchaseCosmeticShopItemInput) => {
    try {
      return await withPurchaseIntentKey(
        data.shopItemId,
        data.idempotencyKey,
        (idempotencyKey) => purchaseShopItemMutation.mutateAsync({ ...data, idempotencyKey }),
        data.payWith
      );
    } catch (error) {
      if (!isPurchaseAlreadyCompleted(error)) throw error;
      await refreshAfterPurchase(data.shopItemId);
      return { alreadyCompleted: true as const };
    }
  };
  const handleUpsertCosmetic = (data: UpsertCosmeticInput) => {
    return upsertCosmeticMutation.mutateAsync(data);
  };

  return {
    upsertShopItem: handleUpsertShopItem,
    upsertingShopItem: upsertShopItemMutation.isPending,
    upsertShopSection: handleUpsertShopSection,
    upsertingShopSection: upsertShopSectionMutation.isPending,
    deleteShopSection: handleDeleteShopSection,
    deletingShopSection: deleteShopSectionMutation.isPending,
    updateShopSectionsOrder: handleUpdateShopSectionsOrderMutation,
    updatingShopSectionsOrder: updateShopSectionsOrderMutation.isPending,
    deleteShopItem: handleDeleteShopItemMutation,
    deletingShopItem: deleteShopItemMutation.isPending,
    purchaseShopItem: handlePurchaseShopItemMutation,
    purchasingShopItem: purchaseShopItemMutation.isPending,
    upsertCosmetic: handleUpsertCosmetic,
    upsertingCosmetic: upsertCosmeticMutation.isPending,
  };
};

export const useQueryShop = (
  filters?: Partial<GetShopInput>,
  options?: { keepPreviousData?: boolean; enabled?: boolean }
) => {
  const { data = [], ...rest } = trpc.cosmeticShop.getShop.useQuery(
    { ...filters },
    { ...withPlaceholderData(options), enabled: options?.enabled ?? true }
  );

  return { cosmeticShopSections: data, ...rest };
};

export const useQueryWishlistedShopItems = (options?: { enabled?: boolean }) => {
  const currentUser = useCurrentUser();

  const { data, ...rest } = trpc.cosmeticShop.getWishlistedShopItemIds.useQuery(undefined, {
    enabled: (options?.enabled ?? true) && !!currentUser,
  });

  const wishlistedIds = useMemo(() => new Set(data ?? []), [data]);

  return { wishlistedIds, ...rest };
};

export const useToggleWishlistShopItem = () => {
  const queryUtils = trpc.useUtils();

  const toggleMutation = trpc.cosmeticShop.toggleWishlistShopItem.useMutation({
    async onMutate({ shopItemId, wishlisted }) {
      await queryUtils.cosmeticShop.getWishlistedShopItemIds.cancel();
      const previous = queryUtils.cosmeticShop.getWishlistedShopItemIds.getData();

      queryUtils.cosmeticShop.getWishlistedShopItemIds.setData(undefined, (old) => {
        const ids = old ?? [];
        const shouldWishlist = wishlisted ?? !ids.includes(shopItemId);
        if (!shouldWishlist) return ids.filter((id) => id !== shopItemId);
        return ids.includes(shopItemId) ? ids : [shopItemId, ...ids];
      });

      return { previous };
    },
    onError(error, _payload, context) {
      queryUtils.cosmeticShop.getWishlistedShopItemIds.setData(undefined, context?.previous);
      showErrorNotification({
        title: 'Failed to update your wishlist',
        error: new Error(error.message),
      });
    },
    async onSettled() {
      await queryUtils.cosmeticShop.getWishlistedShopItemIds.invalidate();
    },
  });

  return {
    toggleWishlist: (data: ToggleWishlistShopItemInput) => toggleMutation.mutate(data),
    togglingWishlist: toggleMutation.isPending,
  };
};

// The settings cache moves `cosmeticStoreLastViewed` to "now" optimistically the moment the shop
// page records the visit, which would switch every NEW tag off during that same visit. The shop
// page pins the value it found for as long as it is mounted; the items read the pin.
let visitLastViewed: { value: Date | string | null | undefined } | null = null;

export const useShopLastViewed = ({ startsVisit = false }: { startsVisit?: boolean } = {}) => {
  const currentUser = useCurrentUser();
  const { data, isLoading, isFetched, ...rest } = trpc.user.getSettings.useQuery(undefined, {
    enabled: !!currentUser,
  });

  const { cosmeticStoreLastViewed: liveLastViewed } = data ?? {
    cosmeticStoreLastViewed: null,
  };

  const pinned = useRef<{ value: Date | string | null | undefined } | null>(null);
  if (startsVisit && !pinned.current && isFetched) {
    pinned.current = { value: liveLastViewed };
    visitLastViewed = pinned.current;
  }
  useEffect(() => {
    if (!startsVisit) return;
    // Strict mode runs the cleanup and then the effect again on the same instance.
    if (pinned.current) visitLastViewed = pinned.current;
    return () => {
      visitLastViewed = null;
    };
  }, [startsVisit]);

  const lastViewed = visitLastViewed ? visitLastViewed.value : liveLastViewed;

  const updateUserSettings = useMutateUserSettings({
    onError(_error, _payload, context) {
      // Simply ignore really. We don't want to show an error notification for this.
    },
  });

  const updateLastViewed = async () => {
    if (!currentUser || updateUserSettings.isPending || updateUserSettings.isSuccess) {
      return;
    }

    updateUserSettings.mutate({
      cosmeticStoreLastViewed: new Date(),
    });
  };

  return {
    lastViewed,
    isLoading,
    isFetched,
    updateLastViewed,
    updatedLastViewed: updateUserSettings.isSuccess,
  };
};

const cosmeticShopQueryParams = z
  .object({
    cosmeticTypes: z
      .preprocess((val) => (Array.isArray(val) ? val : [val]), z.enum(CosmeticType).array())
      .optional(),
  })
  .partial();
export const useCosmeticShopQueryParams = () => useZodRouteParams(cosmeticShopQueryParams);
export type CosmeticShopQueryParams = z.output<typeof cosmeticShopQueryParams>;
