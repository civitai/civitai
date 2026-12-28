import { Prisma } from '@prisma/client';
import { imageRestrictionSelect } from '~/server/common/image-visibility';
import { simpleUserSelect, userWithCosmeticsSelect } from '~/server/selectors/user.selector';

export const crucibleListSelect = Prisma.validator<Prisma.CrucibleSelect>()({
  id: true,
  buzzType: true,
  contentType: true,
  userId: true,
  name: true,
  description: true,
  imageId: true,
  nsfwLevel: true,
  seededPrizePool: true,
  entryFee: true,
  entryLimit: true,
  maxTotalEntries: true,
  status: true,
  startAt: true,
  endAt: true,
  createdAt: true,
  user: { select: simpleUserSelect },
  image: {
    select: {
      id: true,
      name: true,
      url: true,
      type: true,
      metadata: true,
      nsfwLevel: true,
      width: true,
      height: true,
    },
  },
  _count: {
    select: {
      entries: true,
    },
  },
});

export const crucibleDetailSelect = Prisma.validator<Prisma.CrucibleSelect>()({
  id: true,
  buzzType: true,
  userId: true,
  name: true,
  description: true,
  imageId: true,
  bannerAbove: true,
  nsfwLevel: true,
  contentType: true,
  seededPrizePool: true,
  entryFee: true,
  entryLimit: true,
  freeEntriesPerUser: true,
  entryWarningPercent: true,
  entryCutoffPercent: true,
  maxTotalEntries: true,
  minViewSeconds: true,
  maxClipSeconds: true,
  prizePositions: true,
  allowedResources: true,
  allowedBaseModels: true,
  startingImageMode: true,
  duration: true,
  status: true,
  startAt: true,
  endAt: true,
  createdAt: true,
  updatedAt: true,
  ingestion: true,
  textNsfw: true,
  takenDownAt: true,
  takedownReason: true,
  user: { select: userWithCosmeticsSelect },
  image: {
    select: {
      id: true,
      name: true,
      url: true,
      type: true,
      metadata: true,
      width: true,
      height: true,
      ingestion: true,
      // Selected for the scan, review-hold and cover checks, not for the response.
      tosViolation: true,
      blockedFor: true,
      minor: true,
      acceptableMinor: true,
      poi: true,
      ...imageRestrictionSelect,
    },
  },
  heroImage: {
    select: {
      id: true,
      name: true,
      url: true,
      type: true,
      metadata: true,
      width: true,
      height: true,
      ingestion: true,
      // Selected for the cover checks, not for the response.
      tosViolation: true,
      blockedFor: true,
      minor: true,
      acceptableMinor: true,
      poi: true,
      ...imageRestrictionSelect,
    },
  },
  _count: {
    select: {
      entries: true,
    },
  },
});

export type CrucibleDetailRow = Prisma.CrucibleGetPayload<{ select: typeof crucibleDetailSelect }>;

export const crucibleEntrySelect = Prisma.validator<Prisma.CrucibleEntrySelect>()({
  id: true,
  userId: true,
  imageId: true,
  score: true,
  position: true,
  createdAt: true,
  user: { select: simpleUserSelect },
  image: {
    select: {
      id: true,
      name: true,
      url: true,
      type: true,
      metadata: true,
      nsfwLevel: true,
      width: true,
      height: true,
      hash: true,
    },
  },
});

type CrucibleEntryPayload = Prisma.CrucibleEntryGetPayload<{
  select: typeof crucibleEntrySelect;
}>;
export type CrucibleEntryRow = CrucibleEntryPayload & {
  imageId: number;
  image: NonNullable<CrucibleEntryPayload['image']>;
};

/** An entry whose image was deleted has nothing to show. */
export const hasEntryImage = (entry: CrucibleEntryPayload): entry is CrucibleEntryRow =>
  entry.image !== null;
