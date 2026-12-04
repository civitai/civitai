import type { Prisma } from '@prisma/client';
import { ImageConnectionType, NsfwLevel } from '~/server/common/enums';
import { dbRead, dbWrite } from '~/server/db/client';
import { imageNotRestrictedWhere } from '~/server/common/image-visibility';
import { connectionImageExists, enteredImageWhere } from '~/server/selectors/image.selector';
import { MAX_UNSCORED_ATTEMPTS } from '~/server/services/crucible-theme-review-config';
import { levelsIntersecting } from '~/server/services/crucible-visibility.sql';
import { ImageIngestionStatus, MediaType } from '~/shared/utils/prisma/enums';
import { getEngineRefusal } from '~/shared/utils/remix-tier';
import { isRestrictedImage } from '~/shared/utils/restricted-image';

// Kept apart from the service (which uploads through the cover path) so the nsfw-level rollup can
// import it without joining the image service's import cycle.

export const startingImageSelect = {
  id: true,
  userId: true,
  url: true,
  type: true,
  width: true,
  height: true,
  nsfwLevel: true,
  ingestion: true,
  needsReview: true,
  tosViolation: true,
  minor: true,
  poi: true,
  acceptableMinor: true,
  blockedFor: true,
  modelRestricted: true,
} satisfies Prisma.ImageSelect;
export type StartingImage = Prisma.ImageGetPayload<{ select: typeof startingImageSelect }>;

/**
 * A starting image entrants are shown and the check compares against: rated, inside the crucible's
 * levels, not restricted by its base model, and one the remix engines accept at their strictest
 * tier (not blocked, held, minor, acceptable-minor or a real person). Read at use, because a rescan can change any of it.
 */
export const isUsableStartingImage = (image: StartingImage, crucibleNsfwLevel: number) =>
  image.type === MediaType.image &&
  image.ingestion === ImageIngestionStatus.Scanned &&
  image.nsfwLevel !== 0 &&
  image.nsfwLevel !== NsfwLevel.Blocked &&
  (image.nsfwLevel & crucibleNsfwLevel) !== 0 &&
  !isRestrictedImage(image) &&
  // The entrant's edit may run on a self-hosted engine (the required model's), and the generator
  // doesn't re-check the source, so judge it at the strictest tier.
  !getEngineRefusal(image, 'mature');

/** What the crucible's starting images rate it, as a model's showcase does: their levels OR'd. */
export const startingImagesNsfwLevel = (images: StartingImage[], crucibleNsfwLevel: number) =>
  images
    .filter((image) => isUsableStartingImage(image, crucibleNsfwLevel))
    .reduce((level, image) => level | image.nsfwLevel, 0);

/** Every starting image of each crucible, usable or not, oldest first. */
export async function getStartingImages(
  crucibleIds: number[],
  db: typeof dbRead = dbRead
): Promise<Map<number, StartingImage[]>> {
  const byCrucible = new Map<number, StartingImage[]>();
  if (!crucibleIds.length) return byCrucible;
  const rows = await db.imageConnection.findMany({
    where: {
      entityType: ImageConnectionType.CrucibleStartingImage,
      entityId: { in: crucibleIds },
      ...connectionImageExists,
    },
    select: { entityId: true, image: { select: startingImageSelect } },
    orderBy: { imageId: 'asc' },
  });
  for (const { entityId, image } of rows) {
    byCrucible.set(entityId, [...(byCrucible.get(entityId) ?? []), image]);
  }
  return byCrucible;
}

/** Recomputes `startingImageNsfwLevel`; called after a save and whenever a starting image is re-rated. */
export async function updateCrucibleStartingImageNsfwLevels(crucibleIds: number[]) {
  if (!crucibleIds.length) return;
  // primary: follows a write or a rescan that just committed.
  const crucibles = await dbWrite.crucible.findMany({
    where: { id: { in: crucibleIds } },
    select: { id: true, nsfwLevel: true, startingImageNsfwLevel: true },
  });
  const images = await getStartingImages(crucibleIds, dbWrite);
  for (const crucible of crucibles) {
    const level = startingImagesNsfwLevel(images.get(crucible.id) ?? [], crucible.nsfwLevel);
    if (level === crucible.startingImageNsfwLevel) continue;
    await dbWrite.crucible.update({
      where: { id: crucible.id },
      data: { startingImageNsfwLevel: level },
      select: { id: true },
    });
  }
}

/**
 * Entries the check still owes a verdict: image entries judges can see (as `visibleEntryImageSql`),
 * unchecked or unscored with tries left. Keep in step with `visibleEntryImageSql`, and the verdict
 * test with `startingImagePassedSql` (crucible-entry-accepted.ts).
 */
export const pendingStartingImageCheckWhere = (
  crucibles: { id: number; nsfwLevel: number }[]
): Prisma.CrucibleEntryWhereInput => ({
  OR: crucibles.map((c) => ({
    crucibleId: c.id,
    image: { nsfwLevel: { in: levelsIntersecting(c.nsfwLevel) } },
  })),
  AND: [
    { OR: [{ referenceVerdict: null }, { referenceVerdict: 'unscored' }] },
    { referenceAttempts: { lt: MAX_UNSCORED_ATTEMPTS } },
    {
      image: {
        AND: [
          {
            ...enteredImageWhere(),
            type: MediaType.image,
            ingestion: ImageIngestionStatus.Scanned,
          },
          imageNotRestrictedWhere(),
        ],
      },
    },
  ],
});

/**
 * Replaces the crucible's starting images with `imageIds`: writes for a batch `$transaction`. Not
 * `updateEntityImages`, which requires the caller's own images and at least one.
 */
export const writeStartingImageConnections = (
  tx: typeof dbWrite,
  crucibleId: number,
  imageIds: number[]
) => [
  tx.imageConnection.deleteMany({
    where: {
      entityType: ImageConnectionType.CrucibleStartingImage,
      entityId: crucibleId,
      imageId: { notIn: imageIds },
    },
  }),
  tx.imageConnection.createMany({
    data: imageIds.map((imageId) => ({
      imageId,
      entityId: crucibleId,
      entityType: ImageConnectionType.CrucibleStartingImage,
    })),
    skipDuplicates: true,
  }),
];
