import { Prisma } from '@prisma/client';
import { dbWrite } from '~/server/db/client';
import type { SetCrucibleStartingImagesSchema } from '~/server/schema/crucible.schema';
import {
  getStartingImages,
  updateCrucibleStartingImageNsfwLevels,
  writeStartingImageConnections,
} from '~/server/services/crucible-starting-image-rules';
import { resolveStartingImages } from '~/server/services/crucible.service';
import {
  throwAuthorizationError,
  throwBadRequestError,
  throwNotFoundError,
} from '~/server/utils/errorHandling';
import {
  canChooseStartingImageMode,
  STARTING_IMAGE_ENFORCE_MOD_ONLY,
  crucibleHasEnded,
  hasCrucibleStarted,
  type CrucibleStartingImageMode,
} from '~/shared/constants/crucible.constants';
import { CrucibleStatus } from '~/shared/utils/prisma/enums';

/**
 * Sets or clears a crucible's starting images and its check mode. The creator, before it starts; a
 * moderator, until it ends. A running crucible's check may log or report, never begin removing, and
 * one already removing keeps its images, so entries already judged stay judged against the same set.
 */
export async function setCrucibleStartingImages({
  id,
  images,
  mode,
  userId,
  isModerator,
}: SetCrucibleStartingImagesSchema & { userId: number; isModerator: boolean }) {
  // primary: a check guarding the write below, which repeats it so a save racing the start fails.
  const crucible = await dbWrite.crucible.findUnique({
    where: { id },
    select: {
      userId: true,
      status: true,
      startAt: true,
      endAt: true,
      nsfwLevel: true,
      contentType: true,
      startingImageMode: true,
    },
  });
  if (!crucible) throw throwNotFoundError('Crucible not found');
  if (crucible.userId !== userId && !isModerator)
    throw throwAuthorizationError('You can only edit your own crucible');
  if (crucibleHasEnded(crucible))
    throw throwBadRequestError("This crucible has ended; its starting images can't change.");
  const running = hasCrucibleStarted(crucible);
  if (running && !isModerator)
    throw throwBadRequestError("A crucible's starting images can't change once it has started.");

  const nextMode: CrucibleStartingImageMode | null = images.length ? mode : null;
  if (
    !canChooseStartingImageMode(nextMode, { isModerator, currentMode: crucible.startingImageMode })
  )
    throw throwBadRequestError(STARTING_IMAGE_ENFORCE_MOD_ONLY);
  if (running && nextMode === 'enforce')
    throw throwBadRequestError(
      "A running crucible's check can log or report misses, not start removing entries."
    );

  if (running && crucible.startingImageMode === 'enforce') {
    const current = (await getStartingImages([id], dbWrite)).get(id)?.map((i) => i.id) ?? [];
    const next = new Set(images.map((i) => i.id));
    const same = next.size === current.length && current.every((imageId) => next.has(imageId));
    if (!same)
      throw throwBadRequestError(
        "This crucible removes entries that miss its starting images, so they can't change while it runs. Switch it to report or log only first."
      );
  }

  const imageIds = images.length
    ? await resolveStartingImages({
        images,
        userId,
        isModerator,
        crucibleNsfwLevel: crucible.nsfwLevel,
        crucibleContentType: crucible.contentType,
      })
    : [];
  const now = new Date();
  const notStarted = {
    status: CrucibleStatus.Pending,
    OR: [{ startAt: null }, { startAt: { gt: now } }],
  } satisfies Prisma.CrucibleWhereInput;
  try {
    // The update goes first: when the crucible has moved since the checks above it matches nothing
    // and throws, rolling back the connection writes with it.
    await dbWrite.$transaction([
      dbWrite.crucible.update({
        where: {
          id,
          startingImageMode: crucible.startingImageMode,
          ...(!running &&
          (!isModerator || nextMode === 'enforce' || crucible.startingImageMode === 'enforce')
            ? notStarted
            : {}),
        },
        data: { startingImageMode: nextMode },
        select: { id: true },
      }),
      ...writeStartingImageConnections(dbWrite, id, imageIds),
    ]);
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025')
      throw throwBadRequestError('This crucible changed while saving. Reload and try again.');
    throw error;
  }
  await updateCrucibleStartingImageNsfwLevels([id]);
  return { imageIds, mode: nextMode };
}
