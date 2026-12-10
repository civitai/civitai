import type { Prisma } from '@prisma/client';
import {
  PurchasableRewardModeratorViewMode,
  PurchasableRewardViewMode,
} from '~/server/common/enums';
import { dbRead, dbWrite } from '~/server/db/client';
import { dbReadFallbackCounter } from '~/server/prom/client';
import type { GetByIdInput } from '~/server/schema/base.schema';
import { TransactionType, type BuzzSpendType } from '~/shared/constants/buzz.constants';
import type { ImageMetaProps } from '~/server/schema/image.schema';
import { moderatorEditorCover, type EditorViewer } from '~/server/common/image-visibility';
import { strangerCoverPicker } from '~/server/services/collection-cover-visibility';
import type {
  GetPaginatedPurchasableRewardsModeratorSchema,
  GetPaginatedPurchasableRewardsSchema,
  PurchasableRewardPurchase,
  PurchasableRewardUpsert,
} from '~/server/schema/purchasable-reward.schema';
import {
  purchasableRewardDetails,
  purchasableRewardDetailsModerator,
} from '~/server/selectors/purchasableReward.selector';
import { createMultiAccountBuzzTransaction } from '~/server/services/buzz.service';
import {
  checkEntityImageKeys,
  copyEntityImageUploads,
  createEntityImages,
  enqueueImageIngestion,
} from '~/server/services/image.service';
import { throwBadRequestError } from '~/server/utils/errorHandling';
import { DEFAULT_PAGE_SIZE, getPagination, getPagingData } from '~/server/utils/pagination-helpers';
import { PurchasableRewardUsage } from '~/shared/utils/prisma/enums';

export const getPaginatedPurchasableRewards = async (
  input: GetPaginatedPurchasableRewardsSchema & { userId?: number }
) => {
  const { limit = DEFAULT_PAGE_SIZE, page } = input || {};
  const { take, skip } = getPagination(limit, page);

  const where: Prisma.PurchasableRewardFindManyArgs['where'] = {};
  if (input.mode === PurchasableRewardViewMode.Available) {
    // Only show active rewards:
    where.archived = false;
    where.OR = [
      {
        availableFrom: null,
        availableTo: null,
      },
      {
        availableFrom: { lte: new Date() },
        availableTo: { gte: new Date() },
      },
    ];
    where.codes = { isEmpty: false };
  }

  if (input.mode === PurchasableRewardViewMode.Purchased) {
    if (!input.userId) throw throwBadRequestError('You must be logged in to view this mode.');

    where.purchases = {
      some: {
        userId: input.userId,
      },
    };
  }

  const items = await dbRead.purchasableReward.findMany({
    where,
    take,
    skip,
    select: purchasableRewardDetails,
    orderBy: { createdAt: 'desc' },
  });

  const count = await dbRead.purchasableReward.count({ where });
  const strangerCover = await strangerCoverPicker(items.map((item) => item.coverImage));
  const itemsWithImageMeta = items.map((item) => ({
    ...item,
    coverImage: item.coverImage
      ? strangerCover({
          ...item.coverImage,
          meta: item.coverImage.meta as ImageMetaProps,
          metadata: item.coverImage.metadata as MixedObject,
        })
      : null,
  }));

  return getPagingData({ items: itemsWithImageMeta, count: (count as number) ?? 0 }, limit, page);
};

export const getPaginatedPurchasableRewardsModerator = async (
  input: GetPaginatedPurchasableRewardsModeratorSchema,
  viewer: EditorViewer
) => {
  const { limit = DEFAULT_PAGE_SIZE, page } = input || {};
  const { take, skip } = getPagination(limit, page);

  const where: Prisma.PurchasableRewardFindManyArgs['where'] = {};

  if (input.mode === PurchasableRewardModeratorViewMode.Available) {
    // Only show active rewards:
    where.archived = false;
    where.OR = [
      {
        availableFrom: null,
        availableTo: null,
      },
      {
        // For moderators, something in the future is still active to be clear.
        availableTo: { gte: new Date() },
      },
    ];
    where.codes = { isEmpty: false };
  }

  if (input.mode === PurchasableRewardModeratorViewMode.History) {
    where.OR = [
      {
        archived: true,
      },
      {
        availableTo: { lt: new Date() },
      },
      {
        codes: {
          isEmpty: true,
        },
      },
    ];
  }

  if (input.mode === PurchasableRewardModeratorViewMode.Purchased) {
    where.purchases = {
      some: {},
    };
  }

  if (input.archived !== undefined) where.archived = input.archived;

  const items = await dbRead.purchasableReward.findMany({
    where,
    take,
    skip,
    select: purchasableRewardDetailsModerator,
    orderBy: { createdAt: 'desc' },
  });

  const count = await dbRead.purchasableReward.count({ where });
  const shown = items.map((item) => ({
    ...item,
    coverImage: moderatorEditorCover(item.coverImage, viewer),
  }));

  return getPagingData({ items: shown, count: (count as number) ?? 0 }, limit, page);
};

export const purchasableRewardUpsert = async ({
  userId,
  coverImage,
  ...input
}: PurchasableRewardUpsert & {
  userId: number;
}) => {
  const shouldCreateImage = coverImage && !coverImage.id;
  const [imageRecord] = shouldCreateImage
    ? await (async () => {
        // Copied before the insert, which is not in a transaction here either.
        const images = [coverImage];
        const keysCheckedFor = await checkEntityImageKeys({ images, userId });
        const copies = await copyEntityImageUploads({ urls: keysCheckedFor, userId, slice: 'a' });
        return createEntityImages({ userId, images, keysCheckedFor, copies });
      })()
    : [];

  enqueueImageIngestion({
    images: imageRecord ? [imageRecord] : [],
    name: 'purchasable-reward-image-ingest',
    userId,
  });

  if (!input.id) {
    // Create:
    // Check that it has codes:
    if (!input.codes || input.codes.length === 0)
      throw throwBadRequestError('No codes/links provided. Please provide at least one code/link.');

    // Check that it has available count:
    if (input.availableCount !== undefined && (input.availableCount ?? 0) <= 0)
      throw throwBadRequestError('Please provide a positive available count or leave it blank.');

    // Create item:
    const record = await dbWrite.purchasableReward.create({
      data: {
        ...input,
        addedById: userId,
        coverImageId:
          coverImage === null
            ? null
            : coverImage === undefined
            ? undefined
            : coverImage?.id ?? imageRecord?.id,
      },
    });

    return record;
  } else {
    const purchasableRewardFindArgs = {
      where: { id: input.id },
      select: {
        id: true,
        unitPrice: true,
        _count: {
          select: {
            purchases: true,
          },
        },
      },
    } as const;
    const purchasableReward = await dbRead.purchasableReward
      .findUniqueOrThrow(purchasableRewardFindArgs)
      .catch(() => {
        dbReadFallbackCounter.inc({
          entity: 'purchasableReward',
          caller: 'upsertPurchasableReward',
        });
        return dbWrite.purchasableReward.findUniqueOrThrow(purchasableRewardFindArgs);
      });

    if (input.unitPrice !== purchasableReward.unitPrice && purchasableReward._count.purchases > 0) {
      throw throwBadRequestError('Cannot change the price of a reward that has been purchased.');
    }

    if (
      input.availableCount !== undefined &&
      input.availableCount !== null &&
      (input.availableCount ?? 0) < purchasableReward._count.purchases
    ) {
      throw throwBadRequestError(
        'Cannot reduce the available count below the number of purchases.'
      );
    }

    // Update the record:
    const record = await dbWrite.purchasableReward.update({
      where: { id: input.id },
      data: {
        ...input,
        coverImageId:
          coverImage === null
            ? null
            : coverImage === undefined
            ? undefined
            : coverImage?.id ?? imageRecord?.id,
      },
    });

    return record;
  }
};

export const purchasableRewardPurchase = async ({
  userId,
  purchasableRewardId,
  buzzType,
}: PurchasableRewardPurchase & { userId: number; buzzType: BuzzSpendType }) => {
  if (buzzType === 'blue') {
    throw throwBadRequestError('You cannot use Blue Buzz to purchase rewards.');
  }

  // Check if user has already purchased this reward:
  const hasPurchasedReward = await dbRead.userPurchasedRewards.findFirst({
    where: {
      userId,
      purchasableRewardId,
    },
  });

  if (hasPurchasedReward) {
    throw throwBadRequestError('You have already purchased this reward.');
  }

  // Using dbWrite to avoid replication lag in case of codes.
  const reward = await dbWrite.purchasableReward.findUniqueOrThrow({
    where: { id: purchasableRewardId },
    select: {
      ...purchasableRewardDetails,
      codes: true,
      coverImageId: true,
    },
  });

  // Cover all our error cases:
  if (!!reward.availableCount && reward._count.purchases >= reward.availableCount) {
    throw throwBadRequestError('This reward is out of stock.');
  }

  if (reward.availableFrom && reward.availableFrom > new Date()) {
    throw throwBadRequestError('This reward is not yet available.');
  }

  if (reward.availableTo && reward.availableTo < new Date()) {
    throw throwBadRequestError('This reward is no longer available.');
  }

  if (reward.archived) {
    throw throwBadRequestError('This reward is no longer available.');
  }

  const code = (reward.codes ?? [])[0];

  if (!code) {
    // Safeguard in case we can't get a code
    throw throwBadRequestError('This reward is out of stock.');
  }

  // Pay for reward:
  const prefix = `purchasable-reward-purchase-${userId}-${purchasableRewardId}`;
  const data = await createMultiAccountBuzzTransaction({
    fromAccountId: userId, // bank
    fromAccountTypes: [buzzType],
    toAccountId: 0,
    amount: reward.unitPrice,
    type: TransactionType.Purchase,
    description: 'Purchase of reward',
    // Safeguard in case the above check fails :shrug:
    externalTransactionIdPrefix: prefix,
  });
  if (!data.transactionCount || data.transactionCount === 0) {
    throw throwBadRequestError('Failed to create transaction');
  }

  // Create record:
  const record = await dbWrite.userPurchasedRewards.create({
    data: {
      userId,
      purchasableRewardId,
      buzzTransactionId: prefix,
      code,
      meta: {
        // Store core data for safekeeping in case the reward is ever deleted:
        usage: reward.usage,
        unitPrice: reward.unitPrice,
        title: reward.title,
        termsOfUse: reward.termsOfUse,
        about: reward.about,
        redeemDetails: reward.redeemDetails,
        coverImageId: reward.coverImageId,
      },
    },
    select: { code: true, meta: true, purchasableReward: { select: purchasableRewardDetails } },
  });

  if (reward.usage === PurchasableRewardUsage.SingleUse) {
    // update with new codes:
    await dbWrite.purchasableReward.update({
      where: { id: purchasableRewardId },
      data: {
        codes: reward.codes.slice(1),
      },
    });
  }

  const purchased = record.purchasableReward;
  // The buyer is charged and the code issued: a failed cover read sends no cover, not an error.
  const coverImage = await strangerCoverPicker([purchased?.coverImage])
    .then((pick) => pick(purchased?.coverImage))
    .catch(() => null);
  return {
    ...record,
    purchasableReward: purchased && { ...purchased, coverImage },
  };
};

export const getPurchasableReward = async ({ id }: GetByIdInput, viewer: EditorViewer) => {
  const rewardDetailFindArgs = {
    where: { id },
    select: {
      ...purchasableRewardDetails,
      codes: true,
    },
  } as const;
  const data = await dbRead.purchasableReward.findUniqueOrThrow(rewardDetailFindArgs).catch(() => {
    dbReadFallbackCounter.inc({ entity: 'purchasableReward', caller: 'getPurchasableReward' });
    return dbWrite.purchasableReward.findUniqueOrThrow(rewardDetailFindArgs);
  });

  const coverImage = moderatorEditorCover(data.coverImage, viewer);
  return {
    ...data,
    coverImage: coverImage
      ? {
          ...coverImage,
          meta: coverImage.meta as ImageMetaProps,
          metadata: coverImage.metadata as MixedObject,
        }
      : coverImage,
  };
};
